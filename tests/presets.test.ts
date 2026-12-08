import { describe, expect, it } from 'vitest';
import { createConfig } from '../src/core/config';
import { GameCore, type GameEvent } from '../src/core/game';
import { presetById, presetConfig, presetCore, PRESETS, REFERENCE } from '../src/core/presets';
import { replay } from '../src/core/replay';
import { lifetimeMs } from '../src/core/targets';
import { botRound, eta } from './helpers';

const ref = presetConfig('reference');
const spawnsOf = (log: readonly GameEvent[]) => log.filter((e): e is Extract<GameEvent, { kind: 'spawn' }> => e.kind === 'spawn');

describe('presets', () => {
  it('every preset is a valid, frozen configuration', () => {
    for (const p of PRESETS) {
      const config = presetConfig(p.id);
      expect(Object.isFrozen(config)).toBe(true);
      expect(presetCore(p.id)).toEqual(config.core);
    }
  });

  it('the default preset is exactly the default configuration', () => {
    expect(presetConfig('v2')).toEqual(createConfig());
    expect(presetById('no-such-preset').id).toBe('v2');
    expect(presetById(null).id).toBe('v2');
  });

  it('core edits apply on top of a preset without losing its other rules', () => {
    const edited = presetConfig('reference', { startTimeMs: 45_000 });
    expect(edited.core.startTimeMs).toBe(45_000);
    expect(edited.core.normalSpeed).toBe(REFERENCE.needleSpeed);
    expect(edited.phases).toEqual(ref.phases);
    expect(edited.generation).toEqual(ref.generation);
  });
});

describe('reference footage preset', () => {
  it('carries the measured needle, target, scoring and timer values', () => {
    const c = ref.core;
    expect(c.normalSpeed).toBe(127.5);
    expect(c.yellowWidth).toBe(22.7);
    expect(c.blueWidth).toBe(22.7);
    expect(lifetimeMs(c.yellowWidth, c)).toBeCloseTo(3815, 0); // gone 3.8 s after it appears
    expect(c.startTimeMs).toBe(30_000);
    expect(c.blueTimeMs).toBe(1_500);
    expect([c.yellowPoints, c.bluePoints]).toEqual([1_000, 1_000]);
    expect(ref.phases.every((p) => p.maxTargets === 6)).toBe(true);
  });

  it('spawns on the measured ramp: about 1.5 s apart at first, closing steadily', () => {
    // Nobody plays, so early on the dial never fills and the timer alone decides.
    const g = new GameCore(ref, 3);
    g.advanceTo(18_000);
    const times = spawnsOf(g.log).map((e) => e.t);
    expect(times[0]).toBe(0);
    expect(times.length).toBeGreaterThan(12);
    for (let i = 1; i < times.length; i++) {
      const measured = REFERENCE.spawnIntervalStartMs - (REFERENCE.spawnIntervalSlopeMs * times[i - 1]) / 1000;
      expect(Math.abs(times[i] - times[i - 1] - measured)).toBeLessThan(40);
    }
  });

  it('an empty dial waits for the timer early in the round', () => {
    // Pick a round whose first target can be hit before the second one is due (1.47 s).
    let g = new GameCore(ref, 1);
    let a = eta(g, g.targets[0], 0);
    for (let seed = 2; a.exitTime > 1_200; seed++) {
      g = new GameCore(ref, seed);
      a = eta(g, g.targets[0], 0);
    }
    const events = g.press((a.entryTime + a.exitTime) / 2);
    expect(events.some((e) => e.kind === 'hit')).toBe(true);
    expect(g.targets.length).toBe(0);
    g.advanceTo(1_400);
    expect(g.targets.length).toBe(0); // no instant refill
    g.advanceTo(1_500);
    expect(g.targets.length).toBe(1);
  });

  it('keeps the dial at six once the ramp has run out, replacing a hit at once', () => {
    const long = presetConfig('reference', { startTimeMs: 80_000 });
    const g = new GameCore(long, 9);
    for (let t = 50_000; t <= 60_000; t += 500) {
      g.advanceTo(t);
      expect(g.targets.length).toBeGreaterThanOrEqual(5); // 6, or 5 for the instant between an expiry and its refill
    }
    expect(g.summary().maxPopulation).toBe(6);
    // Hit whichever target the needle reaches first.
    let now = g.now;
    let hit = false;
    for (let guard = 0; guard < 200 && !hit; guard++) {
      const windows = g.targets.map((x) => eta(g, x, now)).filter((a) => a.reachable).sort((a, b) => a.entryTime - b.entryTime);
      const pressAt = (windows[0].entryTime + windows[0].exitTime) / 2;
      if (g.nextSpawnAt < pressAt) {
        now = Math.max(now + 1, g.nextSpawnAt);
        g.advanceTo(now);
        continue;
      }
      hit = g.press(pressAt).some((e) => e.kind === 'hit');
      now = pressAt;
    }
    expect(hit).toBe(true);
    expect(g.targets.length).toBe(5);
    const after = g.advanceTo(now + REFERENCE.refillDelayMs + 1);
    expect(after.some((e) => e.kind === 'spawn')).toBe(true);
    expect(g.targets.length).toBe(6);
  });

  it('never exceeds six targets, never overlaps targets, and three in ten are blue', () => {
    let spawns = 0;
    let blues = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const { game, inputs } = botRound(presetConfig('reference', { maxSessionMs: 120_000 }), seed, { noiseMs: 25, boostChance: 0 });
      expect(game.summary().maxPopulation).toBeLessThanOrEqual(6);
      const active = new Map<number, { center: number; spawnTime: number }>();
      for (const e of game.log) {
        if (e.kind === 'hit' || e.kind === 'expire') active.delete(e.target.id);
        if (e.kind !== 'spawn') continue;
        spawns++;
        if (e.target.type === 'blue') blues++;
        for (const other of active.values()) {
          const apart = Math.abs(((e.target.center - other.center + 540) % 360) - 180);
          const otherWidth = Math.max(0, ref.core.yellowWidth - ((e.t - other.spawnTime) / 1000) * ref.core.shrinkRate);
          expect(apart - otherWidth / 2 - e.target.initialWidth / 2).toBeGreaterThanOrEqual(-1e-6);
        }
        active.set(e.target.id, e.target);
      }
      if (seed <= 5) expect(replay({ config: game.config, seed, inputs }).summary()).toEqual(game.summary());
    }
    expect(spawns).toBeGreaterThan(3000);
    expect(blues / spawns).toBeGreaterThan(0.28);
    expect(blues / spawns).toBeLessThan(0.32);
  });
});
