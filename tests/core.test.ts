import { describe, expect, it } from 'vitest';
import { directedDistance, norm360, separation, signedDelta } from '../src/core/angles';
import { createConfig, DEFAULT_CONFIG, phaseIndexAt } from '../src/core/config';
import { IntelligentDirector } from '../src/core/director';
import { GameCore, type GameEvent } from '../src/core/game';
import { arrival } from '../src/core/lookahead';
import { coveredDegrees, freeSegments, pointAt, totalLength, union } from '../src/core/occupancy';
import { presetConfig } from '../src/core/presets';
import { replay } from '../src/core/replay';
import { stream } from '../src/core/rng';
import { lifetimeMs, widthAt } from '../src/core/targets';
import { botRound, eta, scripted } from './helpers';

const cfg = createConfig();
const still = createConfig({ core: { shrinkRate: 0 } }); // targets that never shrink, for geometry tests
const LIFE = lifetimeMs(cfg.core.yellowWidth, cfg.core); // 6666.67 ms

/** Stage, beat and density-policy changes happen on their own clock, whatever the player does. */
const PACING = new Set(['phase', 'beat', 'policy']);

/** Timestamp at which the needle is `offset` degrees past the centre of a target `distance` degrees ahead at t = 0. */
const at = (distance: number, offset = 0, speed = 180) => ((distance + offset) / speed) * 1000;

describe('angles', () => {
  it('wraps correctly at 0 and 360', () => {
    expect(norm360(360)).toBe(0);
    expect(norm360(-1)).toBe(359);
    expect(norm360(725)).toBe(5);
    expect(signedDelta(350, 10)).toBe(20);
    expect(signedDelta(10, 350)).toBe(-20);
    expect(directedDistance(350, 10, 1)).toBe(20);
    expect(directedDistance(350, 10, -1)).toBe(340);
    expect(separation(359, 1)).toBe(2);
  });
});

describe('needle', () => {
  it('moves at the constant normal speed and wraps past 360', () => {
    const g = new GameCore(cfg, 1, scripted([]));
    expect(g.angleAt(1000)).toBeCloseTo(180);
    expect(g.angleAt(2500)).toBeCloseTo(90);
  });

  it('boost uses the constant boosted speed and preserves angular continuity', () => {
    const g = new GameCore(cfg, 1, scripted([]));
    const before = g.angleAt(500);
    g.setBoost(true, 500);
    expect(g.angleAt(500)).toBeCloseTo(before);
    expect(g.angleAt(1000)).toBeCloseTo(norm360(before + 180));
    const atRelease = g.angleAt(1000);
    g.setBoost(false, 1000);
    expect(g.angleAt(1000)).toBeCloseTo(atRelease);
    expect(g.angleAt(1500)).toBeCloseTo(norm360(atRelease + 90));
    expect(g.summary().boostMs).toBe(500);
  });

  it('a hit reverses direction exactly once', () => {
    const g = new GameCore(still, 1, scripted([{ center: 90 }]));
    const t = at(90);
    const events = g.press(t);
    expect(events.map((e) => e.kind)).toEqual(['hit']);
    expect(g.direction).toBe(-1);
    expect(g.angleAt(t + 100)).toBeCloseTo(90 - 18);
  });
});

describe('target lifecycle', () => {
  it('each target ages independently and a new one starts at full width late in the game', () => {
    const g = new GameCore(cfg, 1, scripted([{ center: 90, nextDelayMs: 4000 }, { center: 250 }]));
    g.advanceTo(5000);
    const [older, newer] = g.targets;
    expect(g.widthOf(older, 5000)).toBeCloseTo(40 - 5 * 6);
    expect(g.widthOf(newer, 5000)).toBeCloseTo(40 - 1 * 6);
    expect(g.widthOf(newer, newer.spawnTime)).toBe(cfg.core.yellowWidth);
    // Constant rate for both.
    expect(g.widthOf(older, 5000) - g.widthOf(older, 6000)).toBeCloseTo(6);
    expect(g.widthOf(newer, 5000) - g.widthOf(newer, 6000)).toBeCloseTo(6);
  });

  it('width is never negative', () => {
    expect(widthAt({ initialWidth: 40, shrinkRate: 6, spawnTime: 0 }, 1e9)).toBe(0);
    expect(widthAt({ initialWidth: 40, shrinkRate: 6, spawnTime: 500 }, 0)).toBe(40);
  });

  it('expires exactly at its lifetime, as its own event and not as a miss', () => {
    const g = new GameCore(cfg, 1, scripted([{ center: 90 }]));
    expect(g.advanceTo(LIFE - 1)).toEqual([]);
    const events = g.advanceTo(LIFE + 1);
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('expire');
    expect(events[0].t).toBeCloseTo(LIFE);
    expect(g.targets).toHaveLength(0);
    const s = g.summary();
    expect(s.misses).toBe(0);
    expect(s.expiredYellow).toBe(1);
    expect(g.allTargets[0].state).toBe('expired');
    expect(g.cooldownRemainingAt(LIFE + 1)).toBe(0);
  });

  it('an expired target cannot score', () => {
    const g = new GameCore(cfg, 1, scripted([{ center: 90 }]));
    // The needle is over 90 degrees again at 6500 ms (lap 3) and 8500 ms (lap 4, after expiry).
    const [e] = g.press(8500);
    expect(e.kind).toBe('expire');
    expect(g.score).toBe(0);
    expect(g.summary().misses).toBe(1);
  });

  it('a shrinking target is judged at its width at the moment of the press', () => {
    // At 6500 ms the needle is on the centre and the target is 1 degree wide: a centre press hits.
    const centre = new GameCore(cfg, 1, scripted([{ center: 90 }]));
    expect(centre.press(6500).at(-1)!.kind).toBe('hit');
    // 3 degrees early is inside the original 40 degrees but outside the current 1 degree.
    const edge = new GameCore(cfg, 1, scripted([{ center: 90 }]));
    expect(edge.press(6500 - at(3)).at(-1)!.kind).toBe('miss');
  });

  it('target properties never change after spawning, and blue time does not reset ages', () => {
    const g = new GameCore(cfg, 1, scripted([{ center: 90, type: 'blue', nextDelayMs: 100 }, { center: 250 }]));
    g.advanceTo(200);
    const other = g.targets[1];
    const snapshot = { ...other };
    const widthBefore = g.widthOf(other, at(90));
    const [hit] = g.press(at(90));
    expect(hit.kind === 'hit' && hit.timeAwardedMs).toBe(cfg.core.blueTimeMs);
    expect(g.widthOf(other, at(90))).toBe(widthBefore);
    g.advanceTo(3000);
    expect({ ...other }).toEqual(snapshot);
  });
});

describe('spawn scheduler', () => {
  it('spawns targets without any player input, alongside existing ones', () => {
    const g = new GameCore(cfg, 3);
    const events = g.advanceTo(4000);
    expect(g.log.filter((e) => e.kind === 'spawn').length).toBeGreaterThanOrEqual(2);
    expect(g.summary().maxPopulation).toBeGreaterThanOrEqual(2);
    expect(events.some((e) => e.kind === 'hit')).toBe(false);
  });

  it('defers instead of exceeding the population ceiling, and never deadlocks', () => {
    const g = new GameCore(cfg, 3);
    g.advanceTo(7000); // still in the introduction: at most 2 targets
    expect(g.summary().maxPopulation).toBeLessThanOrEqual(cfg.phases[0].maxTargets);
    expect(g.log.some((e) => e.kind === 'defer' && e.reason === 'population')).toBe(true);
    g.advanceTo(1e9);
    expect(g.over).toBe(true);
    // Once targets expire, spawning resumes.
    expect(g.log.filter((e) => e.kind === 'spawn').length).toBeGreaterThan(6);
  });

  it('refills promptly when the dial falls below the phase minimum', () => {
    const g = new GameCore(cfg, 5);
    const target = g.targets[0];
    const a = eta(g, target, 0);
    g.advanceTo(a.entryTime);
    const before = g.targets.length;
    const t = (a.entryTime + a.exitTime) / 2;
    expect(g.press(t).some((e) => e.kind === 'hit')).toBe(true);
    if (before === 1) {
      g.advanceTo(t + cfg.generation.refillDelayMs + 1);
      expect(g.targets.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('survives a dial with no room: defers and keeps running', () => {
    const crowded = createConfig({
      core: { yellowWidth: 110, blueWidth: 110, shrinkRate: 1 },
      phases: [{ name: 'Crowded', fromMs: 0, minTargets: 3, maxTargets: 10, maxCoverage: 0.9, spawnIntervalMs: [60, 80], patterns: { rapid: 1 } }],
    });
    const g = new GameCore(crowded, 9);
    g.advanceTo(1e9);
    expect(g.over).toBe(true);
    const reasons = new Set(g.log.flatMap((e) => (e.kind === 'defer' ? [e.reason] : [])));
    expect(reasons.size).toBeGreaterThan(0);
    expect(g.summary().maxPopulation).toBeLessThanOrEqual(3);
  });
});

describe('hit detection', () => {
  it('evaluates boundaries consistently (edge inclusive, just outside misses)', () => {
    const half = still.core.yellowWidth / 2;
    for (const [offset, expected] of [
      [-(half - 0.01), 'hit'],
      [half - 0.01, 'hit'],
      [-(half + 0.5), 'miss'],
      [half + 0.5, 'miss'],
    ] as const) {
      const g = new GameCore(still, 1, scripted([{ center: 90 }]));
      expect(g.press(at(90, offset))[0].kind).toBe(expected);
    }
  });

  it('reports signed timing error: early is negative, late is positive', () => {
    const early = new GameCore(still, 1, scripted([{ center: 90 }]));
    const [e1] = early.press(at(90, -5));
    expect(e1.kind === 'hit' && e1.angularError).toBeCloseTo(-5);
    const late = new GameCore(still, 1, scripted([{ center: 90 }]));
    const [e2] = late.press(at(90, 5));
    expect(e2.kind === 'hit' && e2.angularError).toBeCloseTo(5);
    expect(e2.kind === 'hit' && e2.timingErrorMs).toBeCloseTo((5 / 180) * 1000);
  });

  it('with overlapping targets, the one hit nearest its centre wins', () => {
    const g = new GameCore(still, 1, scripted([{ center: 90, nextDelayMs: 10 }, { center: 100, type: 'blue' }]));
    const e = g.press(at(97)).at(-1)!;
    expect(e.kind === 'hit' && e.target.type).toBe('blue');
  });

  it('a miss starts the cooldown, resets the streak and records uncertainty about the intended target', () => {
    const g = new GameCore(still, 1, scripted([{ center: 90, nextDelayMs: 10 }, { center: 140 }]));
    const alone = g.press(at(40)).at(-1)!; // 30 degrees outside one target, far from the other
    expect(alone.kind === 'miss' && alone.intendedTargetId).toBe(1);
    expect(g.cooldownRemainingAt(at(40))).toBe(still.core.missCooldownMs);
    expect(g.combo).toBe(0);

    const g2 = new GameCore(still, 1, scripted([{ center: 90, nextDelayMs: 10 }, { center: 140 }]));
    const between = g2.press(at(115)).at(-1)!; // midway: either could have been meant
    expect(between.kind === 'miss' && between.intendedTargetId).toBeNull();
    expect(between.kind === 'miss' && between.plausibleTargetIds).toEqual([1, 2]);
  });

  it('inputs during cooldown cannot score and do not queue', () => {
    const g = new GameCore(still, 1, scripted([{ center: 90 }]));
    g.press(100); // miss
    const [blocked] = g.press(at(90)); // on target at 500 ms, inside the 600 ms cooldown
    expect(blocked.kind).toBe('blocked');
    expect(g.score).toBe(0);
    expect(g.advanceTo(2000)).toEqual([]); // nothing fires later on its own
    expect(g.score).toBe(0);
    expect(g.press(at(90) + 2000)[0].kind).toBe('hit'); // one lap later
  });

  it('debounces repeated presses', () => {
    const g = new GameCore(still, 1, scripted([{ center: 180 }]));
    g.press(100);
    expect(g.press(105)).toEqual([]);
    expect(g.summary().blockedPresses).toBe(0);
  });
});

describe('simultaneous events', () => {
  it('a press at the exact instant a target expires is a miss', () => {
    const short = createConfig({ core: { yellowWidth: 30, shrinkRate: 10 } }); // lifetime 3000 ms
    const g = new GameCore(short, 1, scripted([{ center: 180 }]));
    const events = g.press(3000); // needle is exactly on the centre at 3000 ms
    expect(events.map((e) => e.kind)).toEqual(['expire', 'miss']);
  });

  it('a press at or after the end time is rejected', () => {
    const g = new GameCore(still, 1, scripted([{ center: 90 }]));
    // Stage changes on the way there may retry spawning; none of that is a player event.
    const events = g.press(still.core.startTimeMs).filter((e) => e.kind !== 'defer' && !PACING.has(e.kind));
    expect(events.map((e) => e.kind)).toEqual(['gameover']);
    expect(g.press(still.core.startTimeMs + 5)).toEqual([]);
    expect(g.setBoost(true, still.core.startTimeMs + 5)).toEqual([]);
    expect(g.summary().hits).toBe(0);
    expect(g.allTargets[0].state).toBe('gameover');
  });

  it('an input stamped before the core clock is treated as happening now', () => {
    const g = new GameCore(still, 1, scripted([{ center: 90 }]));
    g.advanceTo(at(90));
    const [e] = g.press(at(90) - 30);
    expect(e.kind === 'hit' && e.t).toBe(at(90));
  });
});

describe('time economy', () => {
  it('blue hits award points and time; the countdown is exact', () => {
    const g = new GameCore(still, 1, scripted([{ center: 90, type: 'blue' }]));
    const t = at(90);
    g.press(t);
    expect(g.score).toBe(still.core.bluePoints);
    expect(g.endsAt).toBe(still.core.startTimeMs + still.core.blueTimeMs);
    expect(g.remainingAt(t)).toBe(still.core.startTimeMs + still.core.blueTimeMs - t);
    expect(g.advanceTo(g.endsAt - 1).filter((e) => e.kind !== 'defer' && !PACING.has(e.kind))).toEqual([]);
    expect(g.advanceTo(g.endsAt).map((e) => e.kind)).toEqual(['gameover']);
    expect(g.summary().timeRecoveryRatio).toBeCloseTo(still.core.blueTimeMs / g.endsAt);
  });

  it('respects the session limit when enabled', () => {
    const limited = createConfig({ core: { shrinkRate: 0, startTimeMs: 10_000, maxSessionMs: 10_500 } });
    const g = new GameCore(limited, 1, scripted([{ center: 90, type: 'blue' }]));
    const hit = g.press(at(90))[0];
    expect(hit.kind === 'hit' && hit.timeAwardedMs).toBe(500);
    expect(g.endsAt).toBe(10_500);
  });

  it('respects the time bank cap when enabled', () => {
    const capped = createConfig({ core: { shrinkRate: 0, startTimeMs: 10_000, maxRemainingMs: 10_000 } });
    const g = new GameCore(capped, 1, scripted([{ center: 90, type: 'blue' }]));
    const t = at(90); // 500 ms in: 9500 ms left, so only 500 ms of the bonus fits under the cap
    const [hit] = g.press(t);
    expect(hit.kind === 'hit' && hit.timeAwardedMs).toBe(500);
    expect(g.remainingAt(t)).toBe(10_000);
  });
});

describe('configuration', () => {
  it('snapshots are immutable: locked parameters cannot change during gameplay', () => {
    const g = new GameCore(cfg, 1);
    expect(() => {
      (g.config.core as { normalSpeed: number }).normalSpeed = 999;
    }).toThrow();
    expect(() => {
      (g.config.phases[0] as { maxTargets: number }).maxTargets = 99;
    }).toThrow();
    expect(() => new GameCore({ ...DEFAULT_CONFIG }, 1)).toThrow();
  });

  it('rejects invalid configurations', () => {
    expect(() => createConfig({ core: { boostedSpeed: 100 } })).toThrow(/Boosted speed/);
    expect(() => createConfig({ core: { yellowWidth: 0 } })).toThrow();
    expect(() => createConfig({ phases: [] })).toThrow();
  });

  it('phases follow elapsed time only', () => {
    expect(phaseIndexAt(cfg, 0)).toBe(0);
    expect(phaseIndexAt(cfg, 7999)).toBe(0);
    expect(phaseIndexAt(cfg, 8000)).toBe(1);
    expect(phaseIndexAt(cfg, 1e9)).toBe(cfg.phases.length - 1);
  });
});

describe('occupancy', () => {
  it('merges arcs, including across the zero boundary', () => {
    expect(union([{ center: 0, half: 10 }])).toEqual([[0, 10], [350, 360]]);
    expect(coveredDegrees([{ center: 0, half: 10 }, { center: 15, half: 10 }])).toBeCloseTo(35);
    expect(coveredDegrees([{ center: 90, half: 20 }, { center: 90, half: 5 }])).toBeCloseTo(40);
    expect(coveredDegrees([{ center: 10, half: 200 }])).toBe(360);
  });

  it('free space is the complement and sampling stays inside it', () => {
    const blocked = [{ center: 0, half: 30 }, { center: 180, half: 45 }];
    const free = freeSegments(blocked);
    expect(totalLength(free)).toBeCloseTo(360 - 60 - 90);
    for (let i = 0; i < 200; i++) {
      const a = pointAt(free, i / 200);
      expect(separation(a, 0)).toBeGreaterThanOrEqual(30 - 1e-9);
      expect(separation(a, 180)).toBeGreaterThanOrEqual(45 - 1e-9);
    }
  });
});

describe('lookahead', () => {
  const target = { center: 200, spawnTime: 0, initialWidth: 40, shrinkRate: 6, expireTime: LIFE };

  it('entry and exit times land exactly on the shrinking edges', () => {
    for (const speed of [180, 360]) {
      for (const dir of [1, -1] as const) {
        const a = arrival(target, 10, dir, speed, 300);
        expect(a.reachable).toBe(true);
        for (const [time, sign] of [[a.entryTime, -1], [a.exitTime, 1]] as const) {
          const angle = norm360(10 + (dir * speed * (time - 300)) / 1000);
          const half = widthAt(target, time) / 2;
          expect(signedDelta(target.center, angle) * dir).toBeCloseTo(sign * half, 6);
        }
        expect(a.windowMs).toBeLessThan((40 / speed) * 1000); // shrinking narrows the window
        expect(a.marginMs).toBeCloseTo(LIFE - a.entryTime);
      }
    }
  });

  it('boost arrives sooner; a dying target can be reachable only with boost, or not at all', () => {
    const late = 5000;
    const normal = arrival(target, 250, 1, 180, late); // 310 degrees of travel: 1.7 s, past expiry
    const boosted = arrival(target, 250, 1, 360, late);
    expect(normal.reachable).toBe(false);
    expect(boosted.reachable).toBe(true);
    expect(boosted.widthAtEntry).toBeLessThan(6);
    expect(arrival(target, 250, 1, 360, LIFE).reachable).toBe(false);
    expect(arrival(target, 10, 1, 180, 0, 500).reachable).toBe(false); // game ends first
  });

  it('reports an immediate window when the needle is already inside', () => {
    const a = arrival(target, 205, 1, 180, 0);
    expect(a.entryTime).toBe(0);
    expect(a.windowMs).toBeGreaterThan(0);
  });
});

describe('randomness', () => {
  it('streams are reproducible and independent', () => {
    const a = stream(42, 'targets');
    const b = stream(42, 'targets');
    expect([a.next(), a.next(), a.next()]).toEqual([b.next(), b.next(), b.next()]);
    expect(stream(42, 'targets').next()).not.toBe(stream(42, 'cosmetic').next());
    expect(stream(42, 'targets').next()).not.toBe(stream(43, 'targets').next());
  });

  it('cosmetic draws cannot influence gameplay generation', () => {
    const spawns = (cosmeticDraws: number) => {
      const cosmetic = stream(7, 'cosmetic');
      for (let i = 0; i < cosmeticDraws; i++) cosmetic.next();
      const g = new GameCore(cfg, 7);
      g.advanceTo(1e9);
      return g.allTargets.map((t) => [t.center, t.type, t.spawnTime]);
    };
    expect(spawns(0)).toEqual(spawns(1000));
  });
});

describe('determinism and replay', () => {
  it('identical seeds and inputs reproduce identical outcomes', () => {
    const { game, inputs } = botRound(cfg, 123, { noiseMs: 80 });
    const a = replay({ config: cfg, seed: 123, inputs });
    const b = replay({ config: cfg, seed: 123, inputs });
    expect(a.log).toEqual(game.log);
    expect(b.log).toEqual(game.log);
    expect(a.summary()).toEqual(game.summary());
    expect(game.summary().hits).toBeGreaterThan(10);
    expect(game.summary().misses).toBeGreaterThan(0);
  });

  it('outcomes are identical at 30, 60 and 120 FPS and with frame drops', () => {
    const { game, inputs } = botRound(cfg, 99, { noiseMs: 45 });
    const runAt = (frameMs: (i: number) => number) => {
      const g = new GameCore(cfg, 99);
      let frame = 0;
      let i = 0;
      let n = 0;
      while (!g.over) {
        frame += frameMs(n++);
        // Inputs are delivered before the frame that follows them, as in a browser.
        while (i < inputs.length && inputs[i].t <= frame) {
          const input = inputs[i++];
          if (input.type === 'press') g.press(input.t);
          else g.setBoost(input.type === 'boostOn', input.t);
        }
        g.advanceTo(frame);
      }
      return { log: g.log, summary: g.summary() };
    };
    const reference = { log: game.log, summary: game.summary() };
    expect(runAt(() => 1000 / 30)).toEqual(reference);
    expect(runAt(() => 1000 / 60)).toEqual(reference);
    expect(runAt(() => 1000 / 120)).toEqual(reference);
    expect(runAt((n) => (n % 37 === 0 ? 400 : 1000 / 60))).toEqual(reference);
  });

  it('the same seed generates the same first decision', () => {
    const ctx = { t: 0, needleAngle: 0, dir: 1 as const, needleSlow: null, remainingMs: 30000, targets: [], phaseIndex: 0, phase: cfg.phases[0], config: cfg };
    expect(new IntelligentDirector(5).decide(ctx)).toEqual(new IntelligentDirector(5).decide(ctx));
  });
});

/** Check every hard generation rule at the moment of each spawn. */
function auditSpawns(config: typeof cfg, game: GameCore): { spawns: number; blues: number; patterns: Set<string> } {
  const g = config.generation;
  const active = new Map<number, Extract<GameEvent, { kind: 'spawn' }>['target']>();
  let spawns = 0;
  let blues = 0;
  const patterns = new Set<string>();
  for (const e of game.log) {
    if (e.kind === 'hit' || e.kind === 'expire') active.delete(e.target.id);
    if (e.kind !== 'spawn') continue;
    const target = e.target;
    const phase = config.phases[target.phase];
    spawns++;
    if (target.type === 'blue') blues++;
    patterns.add(target.pattern);
    expect(target.center).toBeGreaterThanOrEqual(0);
    expect(target.center).toBeLessThan(360);
    expect(target.phase).toBe(phaseIndexAt(config, e.t));
    // Population and coverage ceilings. A beat may lower the stage's ceiling, never raise it.
    const ceiling = Math.max(1, Math.min(phase.maxTargets, phase.maxTargets + config.pacing.beats[target.beat].maxTargetsShift));
    expect(active.size + 1).toBeLessThanOrEqual(ceiling);
    const arcs = [...active.values(), target].map((x) => ({ center: x.center, half: widthAt(x, e.t) / 2 }));
    expect(coveredDegrees(arcs) / 360).toBeLessThanOrEqual(phase.maxCoverage + 1e-9);
    // Separation from every other target.
    for (const other of active.values()) {
      const gap = separation(other.center, target.center) - widthAt(other, e.t) / 2 - target.initialWidth / 2;
      expect(gap).toBeGreaterThanOrEqual(g.minSeparation - 1e-6);
    }
    // Never under the needle; preparation time holds even at boosted speed, in either direction.
    for (const dir of [1, -1] as const) {
      const soonest = arrival(target, target.needleAngleAtSpawn, dir, config.core.boostedSpeed, e.t);
      expect(soonest.entryTime - e.t).toBeGreaterThan(0);
    }
    const d = e.decision!;
    expect(d.boostedArrivalMs).toBeGreaterThanOrEqual(g.minPreparationMs - 1e-6);
    // Reachable at normal speed with a usable window.
    expect(d.normalArrivalMs).toBeLessThan(lifetimeMs(target.initialWidth, config.core));
    active.set(target.id, target);
  }
  return { spawns, blues, patterns };
}

describe('procedural generation', () => {
  it('respects every hard constraint across hundreds of sessions', () => {
    let spawns = 0;
    let blues = 0;
    const patterns = new Set<string>();
    const long = createConfig({ core: { startTimeMs: 60_000 } });
    for (let seed = 1; seed <= 200; seed++) {
      const { game } = botRound(long, seed, { noiseMs: seed % 3 === 0 ? 80 : 25, boostChance: (seed % 5) / 5 });
      const r = auditSpawns(long, game);
      spawns += r.spawns;
      blues += r.blues;
      r.patterns.forEach((p) => patterns.add(p));
      // Positions never move, and every target ends in a definite state.
      for (const t of game.allTargets) expect(t.state).not.toBe('active');
    }
    expect(spawns).toBeGreaterThan(8000);
    expect(blues / spawns).toBeGreaterThan(0.17);
    expect(blues / spawns).toBeLessThan(0.23);
    expect([...patterns].sort()).toEqual(['choice', 'mixed', 'pingpong', 'rapid', 'sweep']);
  }, 60_000);

  it('the playfield grows from single targets into a multi-target field', () => {
    const long = createConfig({ core: { startTimeMs: 90_000 } });
    const g = new GameCore(long, 11);
    g.advanceTo(7_900);
    const early = g.summary().maxPopulation;
    g.advanceTo(89_000);
    expect(early).toBeLessThanOrEqual(2);
    expect(g.summary().maxPopulation).toBeGreaterThanOrEqual(4);
    expect(g.log.filter((e) => e.kind === 'phase').map((e) => e.kind === 'phase' && e.name)).toEqual(long.phases.map((p) => p.name));
  });
});

describe('stress', () => {
  const extremes = {
    'very narrow targets': createConfig({ core: { yellowWidth: 6, blueWidth: 6, shrinkRate: 1 } }),
    'very high boost speed': createConfig({ core: { boostedSpeed: 1440 } }),
    'very frequent expiry': createConfig({ core: { shrinkRate: 40 } }),
    'very high density': createConfig({
      core: { yellowWidth: 20, blueWidth: 20, shrinkRate: 2, maxSessionMs: 45_000 },
      phases: [{ name: 'Dense', fromMs: 0, minTargets: 6, maxTargets: 12, maxCoverage: 0.8, spawnIntervalMs: [60, 120], patterns: { rapid: 1, choice: 1 } }],
    }),
    'frequent cooldowns': createConfig({ core: { missCooldownMs: 1500 } }),
    'long expert session': createConfig({ core: { startTimeMs: 300_000 } }),
    'the reference footage preset': presetConfig('reference', { maxSessionMs: 90_000 }),
  };
  for (const [name, config] of Object.entries(extremes)) {
    it(`stays valid and deterministic with ${name}`, () => {
      for (let seed = 1; seed <= 12; seed++) {
        const noisy = name === 'frequent cooldowns';
        const { game, inputs } = botRound(config, seed, { noiseMs: noisy ? 150 : 20, boostChance: 0.5 });
        expect(game.over).toBe(true);
        auditSpawns(config, game);
        expect(replay({ config, seed, inputs }).summary()).toEqual(game.summary());
      }
    }, 60_000);
  }
});
