/**
 * The miss crawl, close-call feedback and the density controller switch.
 */
import { describe, expect, it } from 'vitest';
import { norm360, separation } from '../src/core/angles';
import { createConfig } from '../src/core/config';
import { measureDensity } from '../src/core/density';
import { IntelligentDirector } from '../src/core/director';
import { GameCore, type GameEvent } from '../src/core/game';
import { arrival, launch, outlook, reach, type NeedleNow, type PlayTarget } from '../src/core/lookahead';
import { CRAWL_HOLD, crawlProgress } from '../src/core/needle';
import { presetConfig, REFERENCE } from '../src/core/presets';
import { applyInput, replay } from '../src/core/replay';
import { buildTelemetry, Timeline } from '../src/core/telemetry';
import { widthAt } from '../src/core/targets';
import { botRound, scripted } from './helpers';

const cfg = createConfig();
const still = createConfig({ core: { shrinkRate: 0 } });
/** V2 speeds (180 and 360 deg/s) with the footage's crawl: 700 ms long, 600 ms of travel lost. */
const CRAWL = { missCooldownMs: 700, missCrawlMs: 700, missCrawlLostMs: 600 };
const crawl = createConfig({ core: { shrinkRate: 0, ...CRAWL } });
const kinds = (events: GameEvent[]) => events.map((e) => e.kind);
/** Timestamp at which the needle is `offset` degrees past a point `distance` degrees ahead at t = 0. */
const at = (distance: number, offset = 0, speed = 180) => ((distance + offset) / speed) * 1000;

describe('miss crawl', () => {
  it('is off by default and uses the measured values in the reference rule set', () => {
    expect(cfg.core.missCrawlMs).toBe(0);
    expect(cfg.core.missCrawlLostMs).toBe(0);
    const ref = presetConfig('reference');
    expect(ref.core.missCrawlMs).toBe(REFERENCE.missStallMs);
    expect(ref.core.missCrawlLostMs).toBe(REFERENCE.missLostMs);
    expect(ref.core.missCooldownMs).toBe(REFERENCE.missStallMs);
  });

  it('cannot outlast the cooldown or lose more travel than its own length', () => {
    expect(() => createConfig({ core: { missCooldownMs: 500, missCrawlMs: 600, missCrawlLostMs: 100 } })).toThrow(/cooldown/);
    expect(() => createConfig({ core: { missCooldownMs: 700, missCrawlMs: 600, missCrawlLostMs: 650 } })).toThrow(/own length/);
    expect(() => createConfig({ core: { missCrawlLostMs: 100 } })).toThrow(/own length/);
    expect(() => createConfig({ core: { missCooldownMs: 700, missCrawlMs: 700, missCrawlLostMs: 700 } })).not.toThrow();
  });

  it('has the measured shape: a dead stop, then a creep that keeps gathering pace', () => {
    expect(crawlProgress(0)).toBe(0);
    expect(crawlProgress(CRAWL_HOLD)).toBe(0);
    expect(crawlProgress(1)).toBe(1);
    let last = 0;
    let lastStep = 0;
    for (let u = CRAWL_HOLD; u <= 1.0001; u += 0.01) {
      const p = crawlProgress(Math.min(u, 1));
      expect(p).toBeGreaterThanOrEqual(last);
      if (u > CRAWL_HOLD + 0.02 && u < 0.995) expect(p - last).toBeGreaterThanOrEqual(lastStep - 1e-12); // accelerating
      lastStep = p - last;
      last = p;
    }
  });

  it('a miss stops the needle, which creeps, snaps back to speed and ends exactly 600 ms of travel behind', () => {
    const g = new GameCore(crawl, 1, scripted([]));
    expect(kinds(g.press(1000))).toEqual(['miss']);
    expect(g.angleAt(1000)).toBeCloseTo(180);
    expect(g.crawlingAt(1000)).toBe(true);
    expect(g.angleAt(1000 + 700 * CRAWL_HOLD)).toBeCloseTo(180); // standing still
    // Always forward, never faster than full speed, and no jump anywhere.
    let previous = g.angleAt(1000);
    for (let t = 1001; t <= 1800; t++) {
      const step = norm360(g.angleAt(t) - previous + 180) - 180;
      expect(step).toBeGreaterThanOrEqual(-1e-9);
      expect(step).toBeLessThanOrEqual(0.18 + 1e-9);
      previous = g.angleAt(t);
    }
    expect(g.angleAt(1700)).toBeCloseTo(198); // 100 ms worth of ground in 700 ms
    expect(g.crawlingAt(1699.9)).toBe(true);
    expect(g.crawlingAt(1700)).toBe(false);
    expect(g.angleAt(2200) - g.angleAt(1700)).toBeCloseTo(90); // full speed again at once
    expect(g.angleAt(3000)).toBeCloseTo(norm360(180 * 3 - 180 * 0.6));
  });

  it('without the crawl a miss leaves the path of the needle alone', () => {
    const g = new GameCore(still, 1, scripted([]));
    expect(kinds(g.press(1000))).toEqual(['miss']);
    expect(g.crawlingAt(1001)).toBe(false);
    expect(g.angleAt(1500)).toBeCloseTo(270);
    expect(g.needleAt(1200).slow).toBeNull();
  });

  it('ignores presses for as long as the needle is slow', () => {
    const g = new GameCore(crawl, 1, scripted([{ center: 300 }]));
    expect(kinds(g.press(1000))).toEqual(['miss']);
    expect(kinds(g.press(1400))).toEqual(['blocked']);
    expect(g.cooldownRemainingAt(1699)).toBeGreaterThan(0);
    expect(g.cooldownRemainingAt(1700)).toBe(0);
    // The needle is at 198 when it is released; the target (280 to 320) is reached from there at full speed.
    expect(kinds(g.press(1700 + at(300 - 198)))).toEqual(['hit']);
  });

  it('a boost change during the crawl keeps the angle continuous and scales the creep', () => {
    const plain = new GameCore(crawl, 1, scripted([]));
    plain.press(1000);
    const g = new GameCore(crawl, 1, scripted([]));
    g.press(1000);
    const before = g.angleAt(1400);
    g.setBoost(true, 1400);
    expect(g.angleAt(1400)).toBeCloseTo(before);
    expect(g.crawlingAt(1500)).toBe(true);
    // From here to the end of the crawl it covers twice the ground it would have.
    expect(g.angleAt(1700) - before).toBeCloseTo(2 * (plain.angleAt(1700) - plain.angleAt(1400)));
    expect(norm360(g.angleAt(2200) - g.angleAt(1700))).toBeCloseTo(180); // boosted speed for half a second
    g.setBoost(false, 2200);
    expect(g.needleAt(2300).slow).toBeNull();
  });

  it('a second miss starts a fresh crawl from where the needle is', () => {
    const g = new GameCore(crawl, 1, scripted([]));
    g.press(1000);
    expect(kinds(g.press(1700))).toEqual(['miss']);
    expect(g.angleAt(1700)).toBeCloseTo(198);
    expect(g.angleAt(1700 + 700 * CRAWL_HOLD)).toBeCloseTo(198);
    expect(g.angleAt(2400)).toBeCloseTo(216);
  });

  it('gives the same round at any frame rate, and replays exactly', () => {
    const ref = presetConfig('reference', { maxSessionMs: 60_000 });
    const { game, inputs } = botRound(ref, 11, { noiseMs: 90, boostChance: 0.3 });
    expect(game.summary().misses).toBeGreaterThan(5);
    const runAt = (frameMs: number) => {
      const g = new GameCore(ref, 11);
      let frame = 0;
      let i = 0;
      while (!g.over) {
        frame += frameMs;
        while (i < inputs.length && inputs[i].t <= frame) applyInput(g, inputs[i++]);
        g.advanceTo(frame);
      }
      return { log: g.log, summary: g.summary() };
    };
    const reference = { log: game.log, summary: game.summary() };
    expect(runAt(1000 / 30)).toEqual(reference);
    expect(runAt(1000 / 144)).toEqual(reference);
    expect(runAt(377)).toEqual(reference);
    const again = replay({ config: ref, seed: 11, inputs });
    expect(again.log).toEqual(game.log);
  });
});

describe('prediction through a crawl', () => {
  const target = (center: number, extra: Partial<PlayTarget> = {}): PlayTarget => ({
    id: 1, type: 'yellow', center, spawnTime: 0, initialWidth: 40, shrinkRate: 6, expireTime: 6666.67, ...extra,
  });

  it('starts from here and now unless the needle is crawling', () => {
    const needle: NeedleNow = { angle: 10, dir: 1, t: 500 };
    expect(launch(needle, 180)).toBe(needle);
    expect(launch({ ...needle, slow: null }, 180)).toMatchObject({ angle: 10, t: 500 });
    // Crawling until 900 with 60 ms of full-speed travel still to come: 10.8 degrees at 180, 21.6 boosted.
    const slow: NeedleNow = { ...needle, slow: { until: 900, travelMs: 60 } };
    expect(launch(slow, 180).t).toBe(900);
    expect(launch(slow, 180).angle).toBeCloseTo(20.8);
    expect(launch(slow, 360).angle).toBeCloseTo(31.6);
    expect(launch({ ...slow, dir: -1 }, 180).angle).toBeCloseTo(norm360(10 - 10.8));
    expect(launch({ ...slow, t: 900 }, 180).t).toBe(900); // over: nothing to add
  });

  it('predicts the arrival the game then delivers', () => {
    const g = new GameCore(createConfig({ core: CRAWL }), 1, scripted([{ center: 300 }]));
    g.press(1000); // a miss at 180 degrees
    const [x] = g.targets;
    const r = reach(x, g.needleAt(1100), g.config.core, { deadline: g.endsAt, readyAt: g.cooldownUntil });
    // Walk the real needle forward and find when it is first over the target.
    let entered = NaN;
    for (let t = 1100; t < 4000 && Number.isNaN(entered); t += 0.25) {
      if (separation(g.angleAt(t), x.center) <= widthAt(x, t) / 2) entered = t;
    }
    expect(r.normal.entryTime).toBeGreaterThan(g.cooldownUntil);
    expect(Math.abs(r.normal.entryTime - entered)).toBeLessThan(0.5);
    // Pressing at the predicted centre time is a hit.
    expect(kinds(g.press(r.normal.centerTime))).toEqual(['hit']);
    // Had the crawl been ignored, the prediction would have been more than half a second early.
    const naive = arrival(x, g.angleAt(1000), 1, 180, 1000, g.endsAt);
    expect(r.normal.entryTime - naive.entryTime).toBeGreaterThan(500);
  });

  it('counts a target the needle will be too slow for as out of reach', () => {
    // 150 degrees ahead with 1.1 s to live: 0.83 s away at full speed, but not after a crawl.
    const x = target(330, { spawnTime: 0, expireTime: 2100 });
    const moving: NeedleNow = { angle: 180, dir: 1, t: 1000 };
    const crawling: NeedleNow = { ...moving, slow: { until: 1700, travelMs: 100 } };
    expect(measureDensity([x], moving, cfg.core).reachable).toBe(1);
    expect(measureDensity([x], crawling, cfg.core).reachable).toBe(0);
    expect(measureDensity([x], crawling, cfg.core).reachableBoosted).toBe(1); // boost still gets there
    expect(reach(x, moving, cfg.core).fate).not.toBe('boost-only');
    expect(reach(x, crawling, cfg.core).fate).toBe('boost-only');
    expect(outlook([x], crawling, cfg.core, { ...cfg.prediction, speeds: [false] }).options).toEqual([]);
    expect(outlook([x], crawling, cfg.core, { ...cfg.prediction, speeds: [true] }).options.length).toBe(1);
  });

  it('the director is told of the crawl and places only what can still be reached', () => {
    // Targets live 2 s and a lap takes 2 s, so half a second lost decides what is reachable.
    const tight = createConfig({ core: { shrinkRate: 20, missCooldownMs: 600, missCrawlMs: 600, missCrawlLostMs: 500 } });
    const g = tight.generation;
    let crawlSpawns = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const { game, inputs } = botRound(tight, seed, { noiseMs: 110, boostChance: 0 });
      for (const e of game.log) {
        if (e.kind !== 'spawn') continue;
        // Rebuild the game as it was when this target appeared.
        const then = new GameCore(tight, seed);
        for (const input of inputs) {
          if (input.t >= e.t) break;
          applyInput(then, input);
        }
        then.advanceTo(e.t);
        if (!then.crawlingAt(e.t)) continue;
        crawlSpawns++;
        const x = then.targets.find((it) => it.id === e.target.id)!;
        // A player who only waits: is there a moment, once pressing is allowed again, with the needle on the target?
        const until = Math.min(x.expireTime, then.endsAt);
        let entered = NaN;
        let left = NaN;
        for (let t = Math.max(e.t, then.cooldownUntil); t < until; t += 1) {
          const on = separation(then.angleAt(t), x.center) <= widthAt(x, t) / 2;
          if (on && Number.isNaN(entered)) entered = t;
          if (!on && !Number.isNaN(entered)) {
            left = t;
            break;
          }
        }
        expect(Number.isNaN(entered), `seed ${seed} target ${x.id}`).toBe(false);
        const windowMs = (Number.isNaN(left) ? until : left) - entered;
        expect(windowMs).toBeGreaterThanOrEqual(g.minArrivalWindowMs - 2);
        // And the director's own figure is the real one.
        expect(Math.abs(e.t + e.decision!.normalArrivalMs - entered)).toBeLessThan(2);
      }
    }
    expect(crawlSpawns).toBeGreaterThan(20);
  });

  it('a director that ignored the crawl would place targets that cannot be reached', () => {
    // The same dial as above, asked directly: with and without the news that the needle is crawling.
    const tight = createConfig({ core: { shrinkRate: 20, missCooldownMs: 600, missCrawlMs: 600, missCrawlLostMs: 500 } });
    const ctx = { t: 1000, needleAngle: 0, dir: 1 as const, remainingMs: 20_000, targets: [], phaseIndex: 0, phase: tight.phases[0], config: tight };
    const farthest = (needleSlow: { until: number; travelMs: number } | null) => {
      let far = 0;
      for (let seed = 1; seed <= 300; seed++) {
        const d = new IntelligentDirector(seed).decide({ ...ctx, needleSlow });
        if (d.kind === 'spawn') far = Math.max(far, d.spec.center);
      }
      return far;
    };
    const free = farthest(null);
    const held = farthest({ until: 1600, travelMs: 100 });
    expect(free).toBeGreaterThan(240);
    expect(held).toBeLessThan(free - 60);
  });
});

describe('telemetry through a crawl', () => {
  it('rebuilds the path of the needle, crawls included', () => {
    const ref = presetConfig('reference', { maxSessionMs: 45_000 });
    const samples: { t: number; angle: number; crawling: boolean; seen: number }[] = [];
    const { game, inputs } = botRound(ref, 5, {
      noiseMs: 90,
      boostChance: 0.3,
      onStep: (g, now) => {
        for (const t of [now, now + 37, now + 180]) if (t < g.endsAt) samples.push({ t, angle: g.angleAt(t), crawling: g.crawlingAt(t), seen: g.log.length });
      },
    });
    const timeline = new Timeline(game);
    // A sample looked ahead from the game as it then was; it holds only if nothing was pressed in between.
    const moved = new Set(['hit', 'miss', 'boost']);
    let checked = 0;
    let crawling = 0;
    for (const s of samples) {
      if (game.log.slice(s.seen).some((e) => moved.has(e.kind) && e.t <= s.t)) continue;
      const n = timeline.needleAt(s.t);
      expect(separation(n.angle, s.angle)).toBeLessThan(1e-6);
      expect(n.slow != null).toBe(s.crawling);
      checked++;
      if (s.crawling) crawling++;
    }
    expect(checked).toBeGreaterThan(100);
    expect(crawling).toBeGreaterThan(5);
    const record = buildTelemetry(game, { id: 'crawl' }, inputs);
    expect(record.config.core.missCrawlMs).toBe(700);
    expect(JSON.stringify(record)).not.toMatch(/NaN|Infinity/);
  });

  it('a pass made while crawling is not counted as a chance the player let go', () => {
    // The miss is at 160 degrees; the target covers 165 to 205, so the needle creeps onto it.
    const g = new GameCore(crawl, 1, scripted([{ center: 185 }]));
    const missAt = at(160);
    expect(kinds(g.press(missAt))).toEqual(['miss']);
    g.advanceTo(3000);
    const [x] = g.allTargets;
    const crossings = new Timeline(g).crossings(x);
    // One pass before the miss never happened (the needle was short of the target), so the
    // first chance begins when pressing is possible again and ends at the far edge (205).
    expect(crossings[0].from).toBeCloseTo(missAt + 700);
    expect(crossings[0].to).toBeCloseTo(missAt + 700 + at(205 - 178));
  });
});

describe('close calls', () => {
  // A 40 degree target at 180 deg/s: the centre is 111.1 ms from either edge.
  const hitAt = (offset: number, config = still) => {
    const g = new GameCore(config, 1, scripted([{ center: 90 }]));
    const [e] = g.press(at(90, offset));
    if (e.kind !== 'hit') throw new Error(`expected a hit, got ${e.kind}`);
    return { e, g };
  };

  it('measures in time how nearly a hit missed', () => {
    const early = hitAt(-19).e; // 1 degree inside the edge the needle came in by
    expect(early.edgeMarginMs).toBeCloseTo(1000 / 180, 6);
    expect(early.edge).toBe('leading');
    expect(early.closeness).toBe('hair');
    const late = hitAt(17).e; // 3 degrees inside the far edge
    expect(late.edgeMarginMs).toBeCloseTo(3000 / 180, 6);
    expect(late.edge).toBe('trailing');
    expect(late.closeness).toBe('close');
    const centre = hitAt(0).e;
    expect(centre.edgeMarginMs).toBeCloseTo(20_000 / 180, 6);
    expect(centre.closeness).toBe('clean');
    expect(hitAt(-15).e.closeness).toBe('clean'); // 27.8 ms to spare
  });

  it('follows the speed of the needle: the same place on the target is a closer call when boosting', () => {
    const g = new GameCore(still, 1, scripted([{ center: 90 }]));
    g.setBoost(true, 0);
    const [e] = g.press(at(90, -18, 360)); // 2 degrees inside: 11.1 ms at normal speed, 5.6 ms boosted
    expect(e.kind === 'hit' && e.edgeMarginMs).toBeCloseTo(2000 / 360, 6);
    expect(e.kind === 'hit' && e.closeness).toBe('hair');
    expect(hitAt(-18).e.closeness).toBe('close');
  });

  it('is feedback only: points, time and streak are the same as for any other hit', () => {
    const edge = hitAt(-19);
    const centre = hitAt(0);
    expect(edge.e.points).toBe(centre.e.points);
    expect(edge.e.timeAwardedMs).toBe(centre.e.timeAwardedMs);
    expect(edge.e.combo).toBe(centre.e.combo);
    expect(edge.g.score).toBe(centre.g.score);
  });

  it('a sliver is a close call wherever it is hit', () => {
    // After 6.1 s the 40 degree target is 3.4 degrees wide: a 19 ms window.
    const g = new GameCore(cfg, 1, scripted([{ center: 18 }]));
    const [e] = g.press(6100);
    expect(e.kind === 'hit' && e.grade).toBe('perfect');
    expect(e.kind === 'hit' && e.closeness).toBe('close');
    expect(e.kind === 'hit' && e.edgeMarginMs).toBeCloseTo(((40 - 6 * 6.1) / 2 / 180) * 1000, 4);
  });

  it('is counted in the summary and the telemetry', () => {
    const g = new GameCore(still, 1, scripted([{ center: 90, nextDelayMs: 100 }, { center: 300, nextDelayMs: 100 }, { center: 200 }]));
    expect(g.summary().closestMarginMs).toBeNull();
    g.press(at(90, -19)); // by a hair; the needle turns back at 71 degrees
    const t1 = at(90, -19);
    g.press(t1 + at(71 + 60, -17)); // 300 is 131 degrees back: 3 degrees inside its far edge -> close
    const s = g.summary();
    expect(s.hits).toBe(2);
    expect(s.closeCalls).toBe(2);
    expect(s.hairHits).toBe(1);
    expect(s.closestMarginMs).toBeCloseTo(1000 / 180, 6);
    const record = buildTelemetry(g, { id: 'close' });
    expect(record.inputs.map((i) => i.closeness)).toEqual(['hair', 'close']);
    expect(record.inputs[0].edgeMarginMs).toBeCloseTo(1000 / 180, 6);
  });

  it('can be switched off, and its thresholds are checked', () => {
    const off = createConfig({ core: { shrinkRate: 0 }, closeCall: { enabled: false } });
    const { e, g } = hitAt(-19, off);
    expect(e.closeness).toBe('clean');
    expect(e.edgeMarginMs).toBeCloseTo(1000 / 180, 6); // still measured
    expect(g.summary().closeCalls).toBe(0);
    expect(() => createConfig({ closeCall: { closeMs: 5, hairMs: 8 } })).toThrow(/Close-call/);
  });
});

describe('density controller switch', () => {
  const policies = (game: GameCore) => game.log.filter((e) => e.kind === 'policy');
  const spawnPolicies = (game: GameCore) => new Set(game.log.flatMap((e) => (e.kind === 'spawn' ? [e.policy] : [])));

  it('is on by default and can be switched off for the whole round', () => {
    expect(cfg.density.enabled).toBe(true);
    const off = createConfig({ density: { enabled: false } });
    const a = botRound(cfg, 7, { noiseMs: 45 }).game;
    const b = botRound(off, 7, { noiseMs: 45 }).game;
    expect(policies(a).length).toBeGreaterThan(0);
    expect(spawnPolicies(a).has('fill') || spawnPolicies(a).has('hold')).toBe(true);
    expect(policies(b)).toEqual([]);
    expect([...spawnPolicies(b)]).toEqual(['off']);
    expect(b.densityPolicy).toBe('off');
  });

  it('changes nothing before the first stage that has a density band', () => {
    const off = createConfig({ density: { enabled: false } });
    const firstBand = cfg.phases.find((p) => p.density)!.fromMs;
    const strip = (game: GameCore) => JSON.stringify(game.log.filter((e) => e.t < firstBand));
    expect(strip(botRound(off, 3, { noiseMs: 45 }).game)).toBe(strip(botRound(cfg, 3, { noiseMs: 45 }).game));
  });

  it('is a switch on the rule set, like the crawl', () => {
    expect(presetConfig('v2', {}, { density: { enabled: false } }).density.enabled).toBe(false);
    expect(presetConfig('v2').density.enabled).toBe(true);
    const withCrawl = presetConfig('v2', { missCrawlMs: 600, missCrawlLostMs: 514 });
    expect(withCrawl.core.missCrawlMs).toBe(600);
    // The reference rule set has no density bands, so the switch has nothing to act on there.
    expect(presetConfig('reference').phases.some((p) => p.density)).toBe(false);
  });
});
