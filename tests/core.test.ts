import { describe, expect, it } from 'vitest';
import { directedDistance, norm360, separation, signedDelta } from '../src/core/angles';
import { createConfig, DEFAULT_CONFIG } from '../src/core/config';
import { GameCore, type GameEvent } from '../src/core/game';
import { hitWindowMs } from '../src/core/hitDetection';
import { replay, type RecordedInput } from '../src/core/replay';
import { Rng, stream } from '../src/core/rng';
import { BasicDirector, type TargetDirector } from '../src/core/targetDirector';

const cfg = createConfig();

/** Director that places targets at scripted distances ahead of the needle. */
function scripted(specs: { d: number; type?: 'yellow' | 'blue' }[]): TargetDirector {
  let i = 0;
  return {
    requestTargets(ctx) {
      if (ctx.targets.length > 0) return [];
      const s = specs[i++ % specs.length];
      return [{ type: s.type ?? 'yellow', center: norm360(ctx.needleAngle + ctx.dir * s.d), spawnDistance: s.d }];
    },
  };
}

/** Time at which the needle (at its current speed) reaches `offset` degrees past the first target's centre. */
function timeToTarget(game: GameCore, now: number, offset = 0): number {
  const target = game.targets[0];
  const d = directedDistance(game.angleAt(now), target.center, game.direction) + offset;
  return now + (d / game.speed) * 1000;
}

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
    const g = new GameCore(cfg, 1);
    expect(g.angleAt(1000)).toBeCloseTo(180);
    expect(g.angleAt(2500)).toBeCloseTo(90);
  });

  it('boost uses the constant boosted speed and preserves angular continuity', () => {
    const g = new GameCore(cfg, 1);
    const before = g.angleAt(500);
    g.setBoost(true, 500);
    expect(g.angleAt(500)).toBeCloseTo(before);
    expect(g.angleAt(1000)).toBeCloseTo(norm360(before + 180)); // 360 deg/s for 0.5 s
    const atRelease = g.angleAt(1000);
    g.setBoost(false, 1000);
    expect(g.angleAt(1000)).toBeCloseTo(atRelease);
    expect(g.angleAt(1500)).toBeCloseTo(norm360(atRelease + 90));
  });
});

describe('hits', () => {
  it('a hit scores, removes the target, spawns the next and reverses direction exactly once', () => {
    const g = new GameCore(cfg, 1, scripted([{ d: 90 }]));
    const first = g.targets[0];
    const t = timeToTarget(g, 0);
    const events = g.press(t);
    expect(events.map((e) => e.kind)).toEqual(['hit', 'spawn']);
    expect(g.direction).toBe(-1);
    expect(g.score).toBe(cfg.core.yellowPoints + cfg.precision.perfectBonus);
    expect(g.targets).toHaveLength(1);
    expect(g.targets[0].id).not.toBe(first.id);
    // Needle now travels backwards from the hit position.
    expect(g.angleAt(t + 100)).toBeCloseTo(norm360(90 - 18));
  });

  it('blue hits award points and time without resetting shrink progression', () => {
    const g = new GameCore(cfg, 1, scripted([{ d: 90, type: 'blue' }]));
    const t = timeToTarget(g, 0);
    const widthBefore = g.widthAt(t);
    const [hit] = g.press(t);
    expect(hit.kind).toBe('hit');
    expect(g.endsAt).toBe(cfg.core.startTimeMs + cfg.core.blueTimeMs);
    expect(g.remainingAt(t)).toBe(cfg.core.startTimeMs + cfg.core.blueTimeMs - t);
    expect(g.widthAt(t)).toBe(widthBefore);
    expect(g.widthAt(10_000)).toBeCloseTo(cfg.core.initialWidth - 10 * cfg.core.shrinkRate);
  });

  it('evaluates target boundaries consistently (edge inclusive, just outside misses)', () => {
    const half = cfg.core.initialWidth / 2;
    for (const [offset, expected] of [
      [-(half - 0.01), 'hit'],
      [half - 0.01, 'hit'],
      [-(half + 0.5), 'miss'],
      [half + 0.5, 'miss'],
    ] as const) {
      const c = createConfig({ core: { shrinkRate: 0 } });
      const g = new GameCore(c, 1, scripted([{ d: 90 }]));
      const [e] = g.press(timeToTarget(g, 0, offset));
      expect(e.kind).toBe(expected);
    }
  });

  it('reports signed timing error: early is negative, late is positive', () => {
    const early = new GameCore(cfg, 1, scripted([{ d: 90 }]));
    const [e1] = early.press(timeToTarget(early, 0, -5));
    expect(e1.kind === 'hit' && e1.angularError).toBeCloseTo(-5);
    const late = new GameCore(cfg, 1, scripted([{ d: 90 }]));
    const [e2] = late.press(timeToTarget(late, 0, 5));
    expect(e2.kind === 'hit' && e2.angularError).toBeCloseTo(5);
    expect(e2.kind === 'hit' && e2.timingErrorMs).toBeCloseTo((5 / 180) * 1000);
  });

  it('resolves multiple simultaneous targets deterministically', () => {
    const two: TargetDirector = {
      requestTargets: (ctx) =>
        ctx.targets.length
          ? []
          : [
              { type: 'yellow', center: 90, spawnDistance: 90 },
              { type: 'blue', center: 100, spawnDistance: 100 },
            ],
    };
    const run = () => {
      const g = new GameCore(cfg, 1, two);
      return g.press((97 / 180) * 1000)[0]; // 97 deg: inside both, nearer the blue at 100
    };
    const a = run();
    const b = run();
    expect(a).toEqual(b);
    expect(a.kind === 'hit' && a.target.type).toBe('blue');
  });
});

describe('misses and cooldown', () => {
  it('a miss starts the configured cooldown and resets the combo', () => {
    const g = new GameCore(cfg, 1, scripted([{ d: 180 }]));
    const [e] = g.press(100);
    expect(e.kind).toBe('miss');
    expect(g.cooldownRemainingAt(100)).toBe(cfg.core.missCooldownMs);
    expect(g.cooldownRemainingAt(100 + cfg.core.missCooldownMs)).toBe(0);
    expect(g.combo).toBe(0);
  });

  it('inputs during cooldown cannot score and do not queue', () => {
    const g = new GameCore(cfg, 1, scripted([{ d: 90 }]));
    g.press(100); // miss at 18 deg
    const onTarget = timeToTarget(g, 100); // 500 ms: still inside the 600 ms cooldown
    const [blocked] = g.press(onTarget);
    expect(blocked.kind).toBe('blocked');
    expect(g.score).toBe(0);
    expect(g.targets).toHaveLength(1);
    // After the cooldown nothing fires on its own; a fresh on-target press works.
    expect(g.advanceTo(onTarget + 1000)).toEqual([]);
    expect(g.score).toBe(0);
    const [hit] = g.press(timeToTarget(g, onTarget + 1000));
    expect(hit.kind).toBe('hit');
  });

  it('debounces repeated presses', () => {
    const g = new GameCore(cfg, 1, scripted([{ d: 180 }]));
    g.press(100);
    expect(g.press(105)).toEqual([]);
    expect(g.summary().blockedPresses).toBe(0);
  });
});

describe('shrinking', () => {
  it('shrinks at the constant configured rate and never below the minimum', () => {
    const g = new GameCore(cfg, 1);
    const { initialWidth, minWidth, shrinkRate } = cfg.core;
    expect(g.widthAt(0)).toBe(initialWidth);
    expect(g.widthAt(4000) - g.widthAt(5000)).toBeCloseTo(shrinkRate);
    expect(g.widthAt(20_000) - g.widthAt(21_000)).toBeCloseTo(shrinkRate);
    const long = new GameCore(createConfig({ core: { startTimeMs: 10_000_000 } }), 1);
    expect(long.widthAt(5_000_000)).toBe(minWidth);
  });

  it('computes effective hit windows', () => {
    expect(hitWindowMs(30, 180)).toBeCloseTo(166.7, 1);
    expect(hitWindowMs(30, 360)).toBeCloseTo(83.3, 1);
    expect(hitWindowMs(30, 540)).toBeCloseTo(55.6, 1);
  });
});

describe('game over', () => {
  it('ends when the timer expires and nothing can score afterwards', () => {
    const g = new GameCore(cfg, 1, scripted([{ d: 90 }]));
    expect(g.advanceTo(cfg.core.startTimeMs - 1)).toEqual([]);
    const [over] = g.advanceTo(cfg.core.startTimeMs);
    expect(over).toEqual({ kind: 'gameover', t: cfg.core.startTimeMs });
    expect(g.over).toBe(true);
    expect(g.press(cfg.core.startTimeMs + 10)).toEqual([]);
    expect(g.setBoost(true, cfg.core.startTimeMs + 10)).toEqual([]);
    expect(g.score).toBe(0);
  });

  it('a press at or after the end time is rejected even if no frame noticed the end yet', () => {
    const g = new GameCore(cfg, 1, scripted([{ d: 90 }]));
    const events = g.press(cfg.core.startTimeMs);
    expect(events.map((e) => e.kind)).toEqual(['gameover']);
    expect(g.summary().hits).toBe(0);
  });
});

describe('configuration', () => {
  it('snapshots are immutable: locked parameters cannot change during gameplay', () => {
    const g = new GameCore(cfg, 1);
    expect(() => {
      (g.config.core as { normalSpeed: number }).normalSpeed = 999;
    }).toThrow();
    expect(g.config.core.normalSpeed).toBe(DEFAULT_CONFIG.core.normalSpeed);
    expect(() => new GameCore({ ...DEFAULT_CONFIG }, 1)).toThrow();
  });

  it('rejects invalid configurations', () => {
    expect(() => createConfig({ core: { boostedSpeed: 100 } })).toThrow(/Boosted speed/);
    expect(() => createConfig({ core: { minWidth: 80 } })).toThrow();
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
    const centers = (cosmeticDraws: number) => {
      const cosmetic = stream(7, 'cosmetic');
      for (let i = 0; i < cosmeticDraws; i++) cosmetic.next();
      const g = new GameCore(cfg, 7);
      const out: number[] = [];
      let now = 0;
      for (let i = 0; i < 20; i++) {
        now = timeToTarget(g, now);
        g.press(now);
        out.push(g.targets[0].center);
      }
      return out;
    };
    expect(centers(0)).toEqual(centers(1000));
  });
});

/** A bot with seeded timing noise, used to exercise whole rounds. */
function botInputs(seed: number, noiseDeg: number, boostChance = 0.3): RecordedInput[] {
  const g = new GameCore(cfg, seed);
  const noise = new Rng(seed ^ 0xabcdef);
  const inputs: RecordedInput[] = [];
  let now = 0;
  const send = (input: RecordedInput) => {
    inputs.push(input);
    if (input.type === 'press') g.press(input.t);
    else g.setBoost(input.type === 'boostOn', input.t);
  };
  while (!g.over && inputs.length < 5000) {
    const boost = noise.next() < boostChance;
    if (boost !== g.boosted) send({ t: now, type: boost ? 'boostOn' : 'boostOff' });
    now = Math.max(now, g.cooldownRemainingAt(now) + now);
    now = timeToTarget(g, now, noise.range(-noiseDeg, noiseDeg));
    send({ t: now, type: 'press' });
  }
  return inputs;
}

describe('determinism and replay', () => {
  it('identical seeds and inputs reproduce identical outcomes', () => {
    const inputs = botInputs(123, 18);
    const a = replay({ config: cfg, seed: 123, inputs });
    const b = replay({ config: cfg, seed: 123, inputs });
    expect(a.log).toEqual(b.log);
    expect(a.summary()).toEqual(b.summary());
    expect(a.summary().hits).toBeGreaterThan(10);
    expect(a.summary().misses).toBeGreaterThan(0);
  });

  it('outcomes are identical at 30, 60 and 120 FPS and with frame drops', () => {
    const inputs = botInputs(99, 15);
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
    const at30 = runAt(() => 1000 / 30);
    const at60 = runAt(() => 1000 / 60);
    const at120 = runAt(() => 1000 / 120);
    const choppy = runAt((n) => (n % 37 === 0 ? 400 : 1000 / 60));
    expect(at60).toEqual(at30);
    expect(at120).toEqual(at30);
    expect(choppy).toEqual(at30);
  });
});

describe('target generation', () => {
  it('obeys all placement constraints across thousands of spawns and many seeds', () => {
    let spawns = 0;
    let blues = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const g = new GameCore(cfg, seed);
      const check = (e: GameEvent, needleAngle: number, t: number) => {
        if (e.kind !== 'spawn') return;
        spawns++;
        if (e.target.type === 'blue') blues++;
        const width = g.widthAt(t);
        const d = directedDistance(needleAngle, e.target.center, g.direction);
        expect(d).toBeCloseTo(e.target.spawnDistance, 6);
        expect(d).toBeGreaterThanOrEqual(cfg.generation.minSpawnDistance);
        expect(d).toBeLessThanOrEqual(cfg.generation.maxSpawnDistance);
        // Not under the needle, and reachable no sooner than the preparation time even when boosted.
        expect(((d - width / 2) / cfg.core.boostedSpeed) * 1000).toBeGreaterThanOrEqual(cfg.generation.minPreparationMs);
        expect(e.target.center).toBeGreaterThanOrEqual(0);
        expect(e.target.center).toBeLessThan(360);
      };
      g.log.forEach((e) => check(e, 0, 0));
      let now = 0;
      while (!g.over) {
        now = timeToTarget(g, now);
        const presented = g.targets[0];
        const events = g.press(now);
        const angle = g.angleAt(now);
        events.forEach((e) => check(e, angle, now));
        // A presented target never relocates: the hit target is the one we aimed at, where we saw it.
        const hit = events.find((e) => e.kind === 'hit');
        if (hit && hit.kind === 'hit') expect(hit.target).toBe(presented);
      }
    }
    expect(spawns).toBeGreaterThan(5000);
    const blueShare = blues / spawns;
    expect(blueShare).toBeGreaterThan(0.17);
    expect(blueShare).toBeLessThan(0.23);
  });

  it('keeps simultaneous targets from overlapping', () => {
    const c = createConfig({ generation: { simultaneousTargets: 3 } });
    for (let seed = 1; seed <= 50; seed++) {
      const g = new GameCore(c, seed);
      let now = 0;
      for (let i = 0; i < 40 && !g.over; i++) {
        const width = g.widthAt(now);
        const ts = g.targets;
        expect(ts).toHaveLength(3);
        for (let a = 0; a < ts.length; a++)
          for (let b = a + 1; b < ts.length; b++)
            expect(separation(ts[a].center, ts[b].center)).toBeGreaterThanOrEqual(width);
        now = timeToTarget(g, now);
        g.press(now);
      }
    }
  });

  it('the same seed generates the same targets', () => {
    const ctx = { t: 0, needleAngle: 0, dir: 1 as const, width: 40, remainingMs: 30000, targets: [], config: cfg };
    expect(new BasicDirector(5).requestTargets(ctx)).toEqual(new BasicDirector(5).requestTargets(ctx));
  });
});
