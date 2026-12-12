/**
 * Milestone 4 (pacing and density) and Milestone 5 (prediction and telemetry).
 */
import { describe, expect, it } from 'vitest';
import { BOTS, botRound } from '../src/core/bots';
import { createConfig, type BeatName, type PatternName } from '../src/core/config';
import { DensityController, evenness, measureDensity } from '../src/core/density';
import { GameCore, type GameEvent } from '../src/core/game';
import { outlook, pairOrder, reach, type PlayTarget } from '../src/core/lookahead';
import { PacingDirector, pacingSchedule } from '../src/core/pacing';
import { presetConfig } from '../src/core/presets';
import { replay } from '../src/core/replay';
import { Rng } from '../src/core/rng';
import { confidenceOf, Ema, estimateSkill, SKILL_SETTINGS, type SkillInput, type SkillTotals } from '../src/core/skill';
import { buildTelemetry, liveSkill, TELEMETRY_SCHEMA } from '../src/core/telemetry';
import { lifetimeMs } from '../src/core/targets';
import { diffConfig } from '../src/ui/dev';
import { scripted } from './helpers';

const cfg = createConfig();
const core = cfg.core;
const LIFE = lifetimeMs(core.yellowWidth, core); // 6666.67 ms
const T = 10_000;
const NEEDLE = { angle: 0, dir: 1 as const, t: T };

/** A yellow target `ahead` degrees in front of a needle at 0 degrees, with `leftMs` to live at time T. */
function target(id: number, ahead: number, leftMs = LIFE, type: 'yellow' | 'blue' = 'yellow'): PlayTarget {
  const spawnTime = T - (LIFE - leftMs);
  return { id, type, center: ahead, spawnTime, initialWidth: core.yellowWidth, shrinkRate: core.shrinkRate, expireTime: spawnTime + LIFE };
}

const search = { ...cfg.prediction, deadline: T + 60_000 };
const of = <K extends GameEvent['kind']>(log: readonly GameEvent[], kind: K) => log.filter((e): e is Extract<GameEvent, { kind: K }> => e.kind === kind);

describe('pacing state machine', () => {
  it('the schedule of a round is a function of config and seed only', () => {
    const a = pacingSchedule(cfg, 11, 120_000);
    expect(pacingSchedule(cfg, 11, 120_000)).toEqual(a);
    expect(pacingSchedule(cfg, 12, 120_000)).not.toEqual(a);

    // Whatever the player does, the game follows that schedule to the millisecond.
    const idle = new GameCore(cfg, 11);
    idle.advanceTo(Number.MAX_SAFE_INTEGER);
    const played = botRound(cfg, 11, BOTS[3]).game;
    for (const game of [idle, played]) {
      const expected = a.filter((c) => c.beatChanged && c.t < game.now).map((c) => ({ t: c.t, beat: c.beat, stage: c.stage }));
      expect(of(game.log, 'beat').map((e) => ({ t: e.t, beat: e.beat, stage: e.stage }))).toEqual(expected);
      const stages = a.filter((c) => c.stageChanged && c.t < game.now).map((c) => ({ t: c.t, index: c.stage }));
      expect(of(game.log, 'phase').map((e) => ({ t: e.t, index: e.index }))).toEqual(stages);
    }
    expect(played.now).toBeGreaterThan(idle.now); // the two rounds really were different
  });

  it('beats keep to their durations, their permitted transitions and what the stage allows', () => {
    const seen = new Set<BeatName>();
    for (let seed = 1; seed <= 60; seed++) {
      const schedule = pacingSchedule(cfg, seed, 150_000);
      expect(schedule[0]).toMatchObject({ t: 0, stage: 0, beat: 'flow' });
      for (let i = 1; i < schedule.length; i++) {
        const prev = schedule[i - 1];
        const cur = schedule[i];
        const [lo, hi] = cfg.pacing.beats[prev.beat].durationMs;
        const lasted = cur.t - prev.t;
        seen.add(cur.beat);
        if (cur.stageChanged) {
          // A stage start cuts the running beat short and always opens with flow.
          expect(cur.t).toBe(cfg.phases[cur.stage].fromMs);
          expect(cur.beat).toBe('flow');
          expect(lasted).toBeLessThanOrEqual(hi);
        } else {
          expect(lasted).toBeGreaterThanOrEqual(lo);
          expect(lasted).toBeLessThanOrEqual(hi);
          const allowed: BeatName[] = ['flow', ...(cfg.phases[cur.stage].beats ?? [])];
          const next = cfg.pacing.beats[prev.beat].next;
          const open = allowed.filter((b) => (next[b] ?? 0) > 0);
          expect(allowed).toContain(cur.beat);
          // With no permitted transition open in this stage, the machine falls back to flow.
          if (open.length) expect(open).toContain(cur.beat);
          else expect(cur.beat).toBe('flow');
        }
      }
    }
    expect([...seen].sort()).toEqual(['breather', 'burst', 'choice', 'flow']);
  });

  it('a beat varies the rules only inside the ceilings of its stage', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const pacing = new PacingDirector(cfg, seed);
      while (pacing.nextChangeAt < 150_000) {
        pacing.step();
        const stage = cfg.phases[pacing.stage];
        const beat = cfg.pacing.beats[pacing.beat];
        const rules = pacing.rules();
        expect(rules.maxTargets).toBeLessThanOrEqual(stage.maxTargets);
        expect(rules.maxTargets).toBeGreaterThanOrEqual(1);
        expect(rules.minTargets).toBeLessThanOrEqual(rules.maxTargets);
        expect(rules.minTargets).toBeGreaterThanOrEqual(Math.min(1, stage.minTargets));
        expect(rules.maxCoverage).toBe(stage.maxCoverage);
        expect(rules.spawnIntervalMs[0]).toBeCloseTo(stage.spawnIntervalMs[0] * beat.intervalScale);
        // A beat may re-weight the stage's patterns but never bring in one the stage does not use.
        for (const name of Object.keys(rules.patterns)) expect(Object.keys(stage.patterns)).toContain(name);
      }
    }
    expect(() => createConfig({ pacing: { beats: { burst: { ...cfg.pacing.beats.burst, maxTargetsShift: 1 } } } })).toThrow();
  });

  it('the introduction and the reference rule set stay in a plain flow', () => {
    for (const c of pacingSchedule(cfg, 5, cfg.phases[1].fromMs - 1)) expect(c.beat).toBe('flow');
    const reference = presetConfig('reference');
    for (const c of pacingSchedule(reference, 5, 200_000)) expect(c.beat).toBe('flow');
    const game = botRound(createConfig({ ...reference, core: { ...reference.core, maxSessionMs: 60_000 } }), 5, BOTS[2]).game;
    expect(of(game.log, 'policy')).toEqual([]);
    expect(of(game.log, 'spawn').every((e) => e.policy === 'off')).toBe(true);
  });
});

describe('density', () => {
  it('measures the dial as the player can use it, not as a count', () => {
    const empty = measureDensity([], NEEDLE, core);
    expect(empty).toMatchObject({ population: 0, coverage: 0, freeDegrees: 360, largestGap: 360, reachable: 0, effective: 0 });

    const fresh = measureDensity([target(1, 90)], NEEDLE, core);
    expect(fresh).toMatchObject({ population: 1, reachable: 1, reachableBoosted: 1, afterReversal: 1 });
    expect(fresh.coverage).toBeCloseTo(40 / 360);
    expect(fresh.effective).toBeGreaterThan(0.85);
    expect(fresh.effective).toBeLessThanOrEqual(1);

    // Three slivers that will be gone before the needle arrives: three targets, no opportunities.
    const dying = measureDensity([target(1, 200, 300), target(2, 220, 300), target(3, 240, 300)], NEEDLE, core);
    expect(dying.population).toBe(3);
    expect(dying.reachable).toBe(0);
    expect(dying.effective).toBe(0);

    // The end of the round takes opportunities away too.
    expect(measureDensity([target(1, 180)], NEEDLE, core, T + 500).reachable).toBe(0);
    expect(measureDensity([target(1, 90, LIFE, 'blue')], NEEDLE, core).blue).toBe(1);
  });

  it('scores an even spread 1 and a single clump 0', () => {
    expect(evenness([0, 180])).toBeCloseTo(1);
    expect(evenness([10, 130, 250])).toBeCloseTo(1);
    expect(evenness([40, 40, 40])).toBeCloseTo(0);
    expect(evenness([0, 10])).toBeLessThan(0.1);
    expect(evenness([77])).toBe(1);
  });

  it('smooths over time and switches policy with hysteresis and a minimum dwell', () => {
    const c = new DensityController({ enabled: true, smoothingMs: 1000, fillIntervalScale: 0.75, minDwellMs: 1000 });
    const band = [1, 2] as const;
    c.sample(0, 2);
    expect(c.smoothed).toBe(2);
    c.sample(1000, 0); // one time constant later: 63% of the way to the new value
    expect(c.smoothed).toBeCloseTo(2 / Math.E);
    c.sample(1000, 5); // a second sample at the same instant has no weight
    expect(c.smoothed).toBeCloseTo(2 / Math.E);

    expect(c.decide(0, undefined)).toBe(false);
    expect(c.policy).toBe('off');
    expect(c.decide(0, band)).toBe(true);
    expect(c.policy).toBe('hold');
    expect(c.intervalScale).toBe(1);

    c.smoothed = 0.5; // below the band
    expect(c.decide(600, band)).toBe(false); // too soon after the last change
    expect(c.decide(1000, band)).toBe(true);
    expect(c.policy).toBe('fill');
    expect(c.intervalScale).toBe(0.75);

    c.smoothed = 1.5; // back inside the band: not enough to stop filling
    expect(c.decide(2500, band)).toBe(false);
    expect(c.policy).toBe('fill');
    c.smoothed = 2.5;
    expect(c.decide(2600, band)).toBe(true);
    expect(c.policy).toBe('hold');
    c.smoothed = 1.5; // inside the band again: not enough to start filling
    expect(c.decide(9000, band)).toBe(false);
    expect(c.policy).toBe('hold');

    expect(c.decide(9500, undefined)).toBe(true);
    expect(c.policy).toBe('off');
  });

  it('in play the controller only ever shortens the wait for the next spawn, inside the stage ceilings', () => {
    let fills = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const game = botRound(cfg, seed, BOTS[seed % BOTS.length]).game;
      const changes = of(game.log, 'policy');
      for (let i = 1; i < changes.length; i++) {
        expect(changes[i].policy).not.toBe(changes[i - 1].policy);
        if (changes[i - 1].policy !== 'off') expect(changes[i].t - changes[i - 1].t).toBeGreaterThanOrEqual(cfg.density.minDwellMs);
      }
      let policy = 'off';
      for (const e of game.log) {
        if (e.kind === 'policy') policy = e.policy;
        if (e.kind !== 'spawn' || !e.decision) continue;
        expect(e.policy).toBe(policy);
        const stage = cfg.phases[e.target.phase];
        expect(e.policy === 'off').toBe(!stage.density);
        const scale =
          cfg.pacing.beats[e.target.beat].intervalScale *
          cfg.generation.patterns[e.target.pattern as PatternName].intervalScale *
          (e.policy === 'fill' ? cfg.density.fillIntervalScale : 1);
        if (e.policy === 'fill') fills++;
        expect(e.decision.nextDelayMs).toBeGreaterThanOrEqual(stage.spawnIntervalMs[0] * scale - 1e-6);
        expect(e.decision.nextDelayMs).toBeLessThanOrEqual(stage.spawnIntervalMs[1] * scale + 1e-6);
      }
    }
    expect(fills).toBeGreaterThan(50);
  });

  it('is sampled at game events only, so the result does not depend on how time is stepped', () => {
    const { inputs } = botRound(cfg, 9, BOTS[1]);
    const once = replay({ config: cfg, seed: 9, inputs });
    const stepped = new GameCore(cfg, 9);
    let next = 0;
    for (let t = 0; !stepped.over; t += 7) {
      while (next < inputs.length && inputs[next].t <= t) {
        const i = inputs[next++];
        if (i.type === 'press') stepped.press(i.t);
        else stepped.setBoost(i.type === 'boostOn', i.t);
      }
      stepped.advanceTo(t);
    }
    expect(of(stepped.log, 'policy')).toEqual(of(once.log, 'policy'));
    expect(stepped.smoothedDensity).toBe(once.smoothedDensity);
    expect(stepped.summary()).toEqual(once.summary());
  });
});

describe('the director and the player', () => {
  it('is told about the playfield and the clock, never about how the player is doing', () => {
    const director = scripted([{ center: 90, nextDelayMs: 400 }, { center: 200, nextDelayMs: 400 }, { center: 300 }]);
    const game = new GameCore(cfg, 3, director);
    game.press(480); // a hit
    game.press(700); // a miss
    game.advanceTo(3000);
    expect(director.calls.length).toBeGreaterThan(2);
    for (const ctx of director.calls) {
      expect(Object.keys(ctx).sort()).toEqual(['config', 'dir', 'needleAngle', 'needleSlow', 'phase', 'phaseIndex', 'remainingMs', 't', 'targets']);
    }
  });

  it('places targets for decisions more deliberately in a choice pattern', () => {
    const sum: Record<string, [number, number]> = {};
    for (let seed = 1; seed <= 12; seed++) {
      for (const e of of(botRound(cfg, seed, BOTS[1]).game.log, 'spawn')) {
        if (!e.decision) continue;
        const s = (sum[e.decision.pattern] ??= [0, 0]);
        s[0] += e.decision.scores.strategic;
        s[1]++;
        expect(e.decision.shortlist.length).toBeLessThanOrEqual(3);
        expect(e.decision.utility).toBeLessThanOrEqual(e.decision.bestUtility + 1e-9);
      }
    }
    const mean = (name: string) => sum[name][0] / sum[name][1];
    for (const other of ['sweep', 'rapid', 'mixed']) expect(mean('choice')).toBeGreaterThan(mean(other));
  });
});

describe('reachability', () => {
  const o = { minWindowMs: cfg.prediction.minWindowMs };

  it('says what will become of a target', () => {
    expect(reach(target(1, 90), NEEDLE, core, o).fate).toBe('comfortable');
    // 500 ms away with about 11 degrees left on arrival: a 60 ms window.
    expect(reach(target(1, 90, 2300), NEEDLE, core, o).fate).toBe('tight');
    // Normal speed arrives to a sliver; boosting arrives while it is still usable.
    const boostOnly = reach(target(1, 300, 2500), NEEDLE, core, o);
    expect(boostOnly.fate).toBe('boost-only');
    expect(boostOnly.boosted.entryTime).toBeLessThan(boostOnly.normal.entryTime);
    // Just behind the needle and short-lived: only a reversal gets there.
    const behind = reach(target(1, 340, 1500), NEEDLE, core, o);
    expect(behind.fate).toBe('reverse-only');
    expect(behind.normal.reachable).toBe(false);
    expect(behind.reversed.reachable).toBe(true);
    expect(reach(target(1, 180, 100), NEEDLE, core, o).fate).toBe('lost');
  });

  it('counts from the moment a press is possible again', () => {
    // During a miss cooldown the needle sails past a target 45 degrees ahead.
    expect(reach(target(1, 45), NEEDLE, core, o).normal.entryTime).toBeLessThan(T + 250);
    const locked = reach(target(1, 45), NEEDLE, core, { ...o, readyAt: T + 600 });
    expect(locked.normal.entryTime).toBeGreaterThan(T + 600);
    // The end of the round is a deadline like any other.
    expect(reach(target(1, 180), NEEDLE, core, { ...o, deadline: T + 400 }).fate).toBe('lost');
  });
});

describe('short-horizon lookahead', () => {
  it('finds nothing on an empty dial and one step for one target', () => {
    const none = outlook([], NEEDLE, core, search);
    expect(none).toMatchObject({ options: [], alternatives: 0, tradeoff: false, spreadMs: 0, firstHitAt: Infinity, truncated: false });
    const one = outlook([target(7, 90)], NEEDLE, core, search);
    expect(one.options).toHaveLength(1);
    expect(one.options[0].steps.map((s) => s.id)).toEqual([7]);
    expect(one.firstHitAt).toBeCloseTo(T + 250); // boosted, at the centre
  });

  it('sees when the order of play decides what can still be collected', () => {
    // A is close and fresh. B is further on and dying: taking A first turns the needle away from B for good.
    const a = target(1, 60);
    const b = target(2, 120, 1500);
    const look = outlook([a, b], NEEDLE, core, { ...search, minWindowMs: 20, speeds: [false] });
    expect(look.alternatives).toBe(2);
    expect(look.tradeoff).toBe(true);
    expect(look.options[0].steps.map((s) => s.id)).toEqual([2, 1]);
    expect(look.options[1]).toMatchObject({ hits: 1, within: [1] });
    expect(pairOrder(a, b, NEEDLE, core, { deadline: T + 60_000, minWindowMs: 20, minReactionMs: 120 })).toMatchObject({ ab: null });
    expect(pairOrder(b, a, NEEDLE, core, { deadline: T + 60_000, minWindowMs: 20, minReactionMs: 120 }).ab).toBeCloseTo(1000, -1);

    // Two fresh targets: either order collects both, one is simply quicker.
    const calm = outlook([target(1, 60), target(2, 120)], NEEDLE, core, { ...search, speeds: [false] });
    expect(calm.tradeoff).toBe(false);
    expect(calm.options.map((x) => x.hits)).toEqual([2, 2]);
    expect(calm.spreadMs).toBeGreaterThan(0);
  });

  it('prefers more hits, then more blue, then finishing sooner', () => {
    const look = outlook([target(1, 60), target(2, 300, LIFE, 'blue')], NEEDLE, core, { ...search, lookaheadDepth: 1, speeds: [false] });
    expect(look.options[0].steps[0].id).toBe(2); // one hit either way: the blue one first, although it is further
    const yellow = outlook([target(1, 60), target(2, 300)], NEEDLE, core, { ...search, lookaheadDepth: 1, speeds: [false] });
    expect(yellow.options[0].steps[0].id).toBe(1);
  });

  it('respects the miss cooldown and the reaction time between hits', () => {
    const look = outlook([target(1, 30), target(2, 200)], NEEDLE, core, { ...search, readyAt: T + 600 });
    for (const option of look.options) {
      expect(option.steps[0].time).toBeGreaterThanOrEqual(T + 600);
      for (let i = 1; i < option.steps.length; i++) {
        expect(option.steps[i].time - option.steps[i - 1].time).toBeGreaterThanOrEqual(cfg.prediction.minReactionMs);
      }
    }
  });

  it('stays inside its computation budget', () => {
    const many = Array.from({ length: 8 }, (_, i) => target(i + 1, 20 + i * 42));
    const full = outlook(many, NEEDLE, core, search);
    expect(full.truncated).toBe(false);
    expect(full.evaluations).toBeLessThanOrEqual(cfg.prediction.maxEvaluations);
    // First steps, then depth x beam x targets x speeds for each first step.
    const bound = many.length * 2 * (1 + (search.lookaheadDepth - 1) * search.beamWidth * 2 * (1 + 0));
    expect(full.evaluations).toBeLessThanOrEqual(bound * many.length);
    const cut = outlook(many, NEEDLE, core, { ...search, maxEvaluations: 25 });
    expect(cut.evaluations).toBe(25);
    expect(cut.truncated).toBe(true);
  });

  it('the beam search agrees with an exhaustive search on small dials', () => {
    const rng = new Rng(1234);
    let same = 0;
    const scenes = 300;
    for (let i = 0; i < scenes; i++) {
      const n = 2 + Math.floor(rng.next() * 4);
      const targets = Array.from({ length: n }, (_, k) => target(k + 1, rng.range(0, 360), rng.range(600, LIFE), rng.next() < 0.2 ? 'blue' : 'yellow'));
      const needle = { angle: rng.range(0, 360), dir: (rng.next() < 0.5 ? 1 : -1) as 1 | -1, t: T };
      const base = { ...search, lookaheadDepth: 4 };
      const beam = outlook(targets, needle, core, base).options[0]?.hits ?? 0;
      const all = outlook(targets, needle, core, { ...base, beamWidth: 1e6, maxEvaluations: 1e9 }).options[0]?.hits ?? 0;
      expect(beam).toBeLessThanOrEqual(all); // the beam can only miss routes, never invent them
      expect(all - beam).toBeLessThanOrEqual(1);
      if (beam === all) same++;
    }
    expect(same / scenes).toBeGreaterThan(0.95);
  });

  it('predicts what the game then does: following the best route hits every target on it', () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const rng = new Rng(seed);
      const spots = [rng.range(20, 110), rng.range(130, 230), rng.range(250, 340)];
      const game = new GameCore(cfg, seed, scripted(spots.map((center, i) => ({ center, type: i === 1 ? ('blue' as const) : ('yellow' as const), nextDelayMs: 60 }))));
      const start = 200;
      game.advanceTo(start);
      expect(game.targets).toHaveLength(3);
      const look = outlook(game.targets, { angle: game.angleAt(start), dir: game.direction, t: start }, core, { ...cfg.prediction, deadline: game.endsAt });
      const route = look.options[0];
      expect(route.hits).toBe(3);
      let legStart = start;
      for (const step of route.steps) {
        game.setBoost(step.boosted, legStart);
        const events = game.press(step.time);
        const hit = events.find((e) => e.kind === 'hit');
        expect(hit && hit.kind === 'hit' && hit.target.id).toBe(step.id);
        expect(game.angleAt(step.time)).toBeCloseTo(step.angle, 6);
        legStart = step.time;
      }
      expect(game.summary().hits).toBe(3);
    }
  });
});

describe('telemetry', () => {
  const round = botRound(cfg, 21, BOTS[1]);
  const tele = buildTelemetry(round.game, { id: 'session-1', ruleSet: 'v2' }, round.inputs);
  const sum = round.game.summary();

  it('identifies the session and can reproduce it', () => {
    expect(tele.schema).toBe(TELEMETRY_SCHEMA);
    expect(tele.session).toMatchObject({ id: 'session-1', ruleSet: 'v2', seed: 21, complete: true, softwareVersion: sum.softwareVersion, configVersion: cfg.version, generatorVersion: sum.generatorVersion });
    expect(tele.summary).toEqual(sum);
    const again = replay({ config: tele.config, seed: tele.recording!.seed, inputs: tele.recording!.inputs });
    expect(again.summary()).toEqual(tele.summary);
  });

  it('survives a round trip through JSON with every number finite', () => {
    const text = JSON.stringify(tele);
    const walk = (v: unknown, path: string): void => {
      if (typeof v === 'number') expect(Number.isFinite(v), path).toBe(true);
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    };
    walk(tele, 'telemetry');
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(JSON.parse(text))));
    expect(JSON.parse(text).inputs).toHaveLength(tele.inputs.length);
  });

  it('records every press with its context', () => {
    expect(tele.inputs).toHaveLength(sum.totalInputs);
    expect(tele.inputs.filter((i) => i.outcome === 'hit')).toHaveLength(sum.hits);
    expect(tele.inputs.filter((i) => i.outcome === 'miss')).toHaveLength(sum.misses);
    let last = -1;
    for (const i of tele.inputs) {
      expect(i.t).toBeGreaterThanOrEqual(last);
      last = i.t;
      expect(i.sessionId).toBe('session-1');
      expect(i.speedMode).toBe(i.boosted ? 'boosted' : 'normal');
      expect(i.stageName).toBe(cfg.phases[i.stage].name);
      expect(i.remainingMs).toBeGreaterThan(0);
      if (i.outcome === 'hit') {
        expect(i.targetId).not.toBeNull();
        expect(i.normalizedError!).toBeGreaterThanOrEqual(0);
        expect(i.normalizedError!).toBeLessThanOrEqual(1 + 1e-9);
        expect(i.targetWidth!).toBeGreaterThan(0);
        expect(i.options!).toBeGreaterThanOrEqual(1);
      }
      if (i.choiceQuality !== null) {
        expect(i.choiceQuality).toBeGreaterThanOrEqual(0);
        expect(i.choiceQuality).toBeLessThanOrEqual(1);
      }
    }
    const boostMs = tele.boosts.reduce((a, b) => a + b.durationMs, 0);
    expect(boostMs).toBeLessThanOrEqual(sum.durationMs);
    for (const b of tele.boosts) expect(b.offAt - b.onAt).toBeCloseTo(b.durationMs);
  });

  it('records every target from spawn to removal, with the decision that placed it', () => {
    expect(tele.targets).toHaveLength(round.game.allTargets.length);
    expect(tele.targets.filter((x) => x.outcome === 'hit')).toHaveLength(sum.hits);
    for (const x of tele.targets) {
      expect(x.decision).not.toBeNull();
      expect(x.expectedExpireTime).toBeCloseTo(x.spawnTime + LIFE);
      // Every target was reachable when it was placed: a hard rule of the director.
      expect(x.normalReachMs ?? x.boostedReachMs).not.toBeNull();
      if (x.outcome === 'hit') {
        expect(x.hitTime).toBe(x.endTime);
        expect(x.widthAtHit!).toBeGreaterThan(0);
        expect(x.ageAtHitMs).toBeCloseTo(x.hitTime! - x.spawnTime);
      } else {
        expect(x.hitTime).toBeNull();
      }
    }
    expect(tele.timeEconomy.blueSpawned).toBe(tele.targets.filter((x) => x.type === 'blue').length);
    expect(tele.timeEconomy.blueHit).toBe(tele.targets.filter((x) => x.type === 'blue' && x.outcome === 'hit').length);
    expect(tele.timeEconomy.timeGainedMs).toBe(tele.timeEconomy.blueHit * core.blueTimeMs);
    expect(tele.timeEconomy.timeGainedPerSecond).toBeCloseTo(sum.timeRecoveryRatio);
    const levels = Object.values(tele.timeEconomy.remainingLevelsMs).reduce((a, b) => a + b, 0);
    expect(levels).toBeGreaterThan(sum.durationMs - 200);
    expect(levels).toBeLessThan(sum.durationMs + 200);
  });

  it('counts passes over a target without a press, and does not call them mistakes', () => {
    // One target a quarter-turn ahead and no input: the needle laps it until it expires.
    const ignored = new GameCore(cfg, 1, scripted([{ center: 90 }]));
    ignored.advanceTo(8000);
    const untouched = buildTelemetry(ignored, { id: 'x' }).targets[0];
    expect(untouched.outcome).toBe('expired');
    expect(untouched.crossedWithoutInput).toBe(4); // at 0.5, 2.5, 4.5 and 6.5 seconds
    expect(buildTelemetry(ignored, { id: 'x' }).session.complete).toBe(false);
    expect(buildTelemetry(ignored, { id: 'x' }).recording).toBeNull();

    const taken = new GameCore(cfg, 1, scripted([{ center: 90 }]));
    taken.press(500);
    taken.advanceTo(8000);
    expect(buildTelemetry(taken, { id: 'x' }).targets[0]).toMatchObject({ outcome: 'hit', crossedWithoutInput: 0 });
  });

  it('shows the round growing from simple timing into a field of decisions', () => {
    const total = cfg.phases.map(() => ({ rounds: 0, population: 0, effective: 0, strategic: 0 }));
    for (let seed = 1; seed <= 6; seed++) {
      const { game, inputs } = botRound(cfg, seed, BOTS[2]);
      for (const s of buildTelemetry(game, { id: 't' }, inputs).stages) {
        if (s.playedMs < 3000) continue;
        const acc = total[s.index];
        acc.rounds++;
        acc.population += s.averagePopulation;
        acc.effective += s.averageEffective;
        acc.strategic += s.strategicShare;
      }
    }
    const mean = total.map((x) => ({ population: x.population / x.rounds, effective: x.effective / x.rounds, strategic: x.strategic / x.rounds }));
    expect(total.every((x) => x.rounds >= 4)).toBe(true);
    for (let i = 1; i < mean.length; i++) {
      expect(mean[i].population).toBeGreaterThan(mean[i - 1].population);
      expect(mean[i].effective).toBeGreaterThan(mean[i - 1].effective);
      expect(mean[i].strategic).toBeGreaterThanOrEqual(mean[i - 1].strategic);
    }
    expect(mean[0].strategic).toBeLessThan(0.15); // the opening is about timing alone
    expect(mean[mean.length - 1].strategic).toBeGreaterThan(0.8); // the end is nearly always a choice
  });

  it('reports pacing and playfield figures that add up', () => {
    const p = tele.playfield;
    expect(p.samples).toBe(Math.ceil(sum.durationMs / p.sampleMs));
    expect(p.maxPopulation).toBeLessThanOrEqual(Math.max(...cfg.phases.map((x) => x.maxTargets)));
    expect(p.maxCoverage).toBeLessThanOrEqual(Math.max(...cfg.phases.map((x) => x.maxCoverage)) + 1e-9);
    expect(Object.values(p.patterns).reduce((a, b) => a + b, 0)).toBe(tele.targets.length);
    const beats = Object.values(p.beatsMs).reduce((a, b) => a + b, 0);
    expect(beats).toBeCloseTo(sum.durationMs, 0);
    expect(p.fillPolicyMs).toBeGreaterThan(0);
    expect(p.fillPolicyMs).toBeLessThan(sum.durationMs);
    expect(p.tradeoffShare).toBeLessThanOrEqual(p.strategicShare);
    expect(tele.pacing[0]).toMatchObject({ t: 0, stage: 0, beat: 'flow' });
    expect(tele.stages.reduce((a, s) => a + s.playedMs, 0)).toBeCloseTo(sum.durationMs, 0);
    expect(tele.stages.reduce((a, s) => a + s.hits, 0)).toBe(sum.hits);
  });
});

describe('skill estimation', () => {
  const totals: SkillTotals = { blueHit: 0, blueExpired: 0, yellowHit: 0, yellowExpired: 0, boostMs: 0, durationMs: 60_000, boostedHits: 0, normalHits: 0 };
  const press = (over: Partial<SkillInput> = {}): SkillInput => ({
    outcome: 'hit', boosted: false, population: 1, timingErrorMs: 0, normalizedError: 0.2, windowMs: 200, sinceReversalMs: 2000, choiceQuality: null, ...over,
  });

  it('an average starts as a plain mean and then favours recent samples', () => {
    const ema = new Ema(0.25);
    for (const x of [10, 20, 30, 40]) ema.add(x);
    expect(ema.value).toBeCloseTo(25); // four samples = 1 / alpha: still the mean
    ema.add(100);
    expect(ema.value).toBeCloseTo(0.25 * 100 + 0.75 * 25);
    expect(ema.samples).toBe(5);
  });

  it('labels how much evidence stands behind an estimate', () => {
    expect(confidenceOf(0)).toBe('none');
    expect(confidenceOf(SKILL_SETTINGS.lowSamples - 1)).toBe('low');
    expect(confidenceOf(SKILL_SETTINGS.lowSamples)).toBe('medium');
    expect(confidenceOf(SKILL_SETTINGS.mediumSamples)).toBe('high');
    const empty = estimateSkill([], totals);
    expect(empty.normalPrecision).toMatchObject({ value: null, samples: 0, confidence: 'none' });
    expect(empty.normalPrecision.meaning.length).toBeGreaterThan(10);
  });

  it('keeps boosted and normal play, and sparse and dense dials, apart', () => {
    const inputs = [
      ...Array.from({ length: 30 }, () => press({ normalizedError: 0.1 })),
      ...Array.from({ length: 10 }, () => press({ boosted: true, normalizedError: 0.6, population: 4 })),
      ...Array.from({ length: 5 }, () => press({ outcome: 'miss', boosted: true, population: 4, normalizedError: null })),
      ...Array.from({ length: 50 }, () => press({ outcome: 'blocked' })), // ignored by the game: says nothing about aim
    ];
    const skill = estimateSkill(inputs, totals);
    expect(skill.normalPrecision).toMatchObject({ samples: 30, confidence: 'high' });
    expect(skill.normalPrecision.value).toBeCloseTo(0.9); // 1 = dead centre
    expect(skill.boostedPrecision).toMatchObject({ samples: 10, confidence: 'medium' });
    expect(skill.boostedPrecision.value).toBeCloseTo(0.4);
    expect(skill.contexts.normalSparse).toMatchObject({ attempts: 30, accuracy: 1 });
    expect(skill.contexts.boostedDense.attempts).toBe(15);
    expect(skill.contexts.boostedDense.accuracy).toBeCloseTo(10 / 15);
    expect(skill.contexts.normalDense.attempts).toBe(0);
    expect(skill.contexts.boostedSparse.attempts).toBe(0);
  });

  it('the recent estimate moves faster than the long-term one', () => {
    const inputs = [...Array.from({ length: 60 }, () => press({ normalizedError: 0.1 })), ...Array.from({ length: 6 }, () => press({ normalizedError: 0.9 }))];
    const { normalPrecision } = estimateSkill(inputs, totals);
    // Sixty hits near the centre, then six near the edge.
    expect(normalPrecision.recent!).toBeLessThan(normalPrecision.value! - 0.3);
    expect(normalPrecision.value!).toBeLessThan(0.9);
  });

  it('tells a sloppy player from a sharp one, and never feeds the game', () => {
    const sloppy = liveSkill(botRound(cfg, 4, BOTS[0]).game);
    const sharp = liveSkill(botRound(cfg, 4, BOTS[3]).game);
    expect(sharp.timingConsistency.value!).toBeLessThan(sloppy.timingConsistency.value! / 3);
    expect(sharp.boostedPrecision.value!).toBeGreaterThan(sloppy.normalPrecision.value! + 0.2);
    // The estimate is computed from the finished log; computing it changes nothing in the game.
    const round = botRound(cfg, 4, BOTS[0]);
    const before = JSON.stringify(round.game.summary());
    liveSkill(round.game);
    buildTelemetry(round.game, { id: 'x' }, round.inputs);
    expect(JSON.stringify(round.game.summary())).toBe(before);
    expect(JSON.stringify(replay({ config: cfg, seed: 4, inputs: round.inputs }).summary())).toBe(before);
  });
});

describe('configuration comparison', () => {
  it('lists exactly the settings that differ', () => {
    expect(diffConfig(cfg, createConfig())).toEqual(['(no differences)']);
    const lines = diffConfig(cfg, createConfig({ core: { normalSpeed: 200 }, density: { fillIntervalScale: 0.5 } }));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^core\.normalSpeed\s+180 -> 200$/);
    expect(lines[1]).toMatch(/^density\.fillIntervalScale\s+0\.75 -> 0\.5$/);
    expect(diffConfig(cfg, presetConfig('reference')).some((l) => l.startsWith('phases'))).toBe(true);
  });
});
