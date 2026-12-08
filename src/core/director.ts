/**
 * IntelligentTargetDirector + PatternGenerator.
 *
 * At each spawn opportunity it inspects the playfield, samples candidate positions
 * from the free space, rejects any that break a hard rule, scores the rest and picks
 * one by weighted (softmax) sampling. If nothing valid exists it defers.
 *
 * It decides only where, when and what the next target is. It cannot touch speeds,
 * existing targets, hit detection or scoring, and it never looks at player performance.
 * Cost per decision: O(candidates x targets), about 24 x 5.
 */
import { directedDistance, norm360, separation, type Direction } from './angles';
import type { GameConfig, PatternName, PhaseConfig } from './config';
import { arrival } from './lookahead';
import { coveredDegrees, freeSegments, pointAt, totalLength, type Arc } from './occupancy';
import { stream, type Rng } from './rng';
import { initialWidthOf, lifetimeMs, type TargetType } from './targets';

export interface PlayfieldTarget {
  id: number;
  type: TargetType;
  center: number;
  width: number; // current
  spawnTime: number;
  initialWidth: number;
  shrinkRate: number;
  expireTime: number;
}

export interface DirectorContext {
  t: number;
  needleAngle: number;
  dir: Direction;
  remainingMs: number;
  targets: readonly PlayfieldTarget[];
  phaseIndex: number;
  phase: PhaseConfig;
  config: GameConfig;
}

export type DeferReason = 'population' | 'coverage' | 'no-space' | 'unreachable';

export interface SpawnSpec {
  type: TargetType;
  center: number;
  pattern: PatternName | 'scripted';
}

/** An auditable record of how a target was chosen. */
export interface DecisionRecord {
  pattern: PatternName | 'scripted';
  patternStep: number;
  preferredDistance: number;
  candidates: number;
  rejected: number;
  utility: number;
  bestUtility: number;
  travelDistance: number; // directed, ahead of the needle
  normalArrivalMs: number;
  boostedArrivalMs: number;
}

export type Decision =
  | { kind: 'spawn'; spec: SpawnSpec; nextDelayMs: number; record: DecisionRecord }
  | { kind: 'defer'; reason: DeferReason; retryMs: number };

export interface TargetDirector {
  /** Must be deterministic for a given seed and sequence of calls. */
  decide(ctx: DirectorContext): Decision;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

export class IntelligentDirector implements TargetDirector {
  private readonly positions: Rng;
  private readonly types: Rng;
  private readonly patterns: Rng;
  private readonly schedule: Rng;
  private bag: TargetType[] = [];
  private pattern: PatternName | null = null;
  private patternStep = 0;
  private patternLength = 0;
  private recentCenters: number[] = [];
  private recentDistances: number[] = [];
  readonly patternHistory: PatternName[] = [];

  constructor(seed: number) {
    this.positions = stream(seed, 'targets');
    this.types = stream(seed, 'types');
    this.patterns = stream(seed, 'patterns');
    this.schedule = stream(seed, 'schedule');
  }

  get currentPattern(): PatternName | null {
    return this.pattern;
  }

  decide(ctx: DirectorContext): Decision {
    const { config, phase, targets } = ctx;
    const g = config.generation;
    const defer = (reason: DeferReason): Decision => ({ kind: 'defer', reason, retryMs: g.deferRetryMs });

    if (targets.length >= phase.maxTargets) return defer('population');

    const type = this.peekType(config);
    const width = initialWidthOf(type, config.core);
    const covered = coveredDegrees(targets.map((x) => ({ center: x.center, half: x.width / 2 })));
    if ((covered + width) / 360 > phase.maxCoverage) return defer('coverage');

    // Space where a new centre may go: clear of every target (plus margin) and of the needle.
    const ahead = width / 2 + (config.core.boostedSpeed * g.minPreparationMs) / 1000;
    const behind = width / 2 + g.rearClearance;
    const blocked: Arc[] = targets.map((x) => ({ center: x.center, half: x.width / 2 + width / 2 + g.minSeparation }));
    blocked.push({ center: norm360(ctx.needleAngle + (ctx.dir * (ahead - behind)) / 2), half: (ahead + behind) / 2 });
    const free = freeSegments(blocked);
    if (totalLength(free) < 1) return defer('no-space');

    // Pattern: which travel distance this spawn would like.
    if (!this.pattern || this.patternStep >= this.patternLength || !(phase.patterns[this.pattern]! > 0)) {
      this.startPattern(ctx);
    }
    const patternName = this.pattern!;
    const pattern = g.patterns[patternName];
    const band = pattern.bands[this.patternStep % pattern.bands.length];
    const preferred = this.positions.range(band[0], band[1]);
    const refDir: Direction = pattern.reference === 'ahead' ? ctx.dir : ctx.dir === 1 ? -1 : 1;

    const life = lifetimeMs(width, config.core);
    const deadline = ctx.t + ctx.remainingMs;
    const scored: { center: number; utility: number; travel: number; normalMs: number; boostedMs: number }[] = [];
    let rejected = 0;
    const w = g.weights;
    for (let i = 0; i < g.candidateCount; i++) {
      const center = pointAt(free, this.positions.next());
      const shape = { center, spawnTime: ctx.t, initialWidth: width, shrinkRate: config.core.shrinkRate, expireTime: ctx.t + life };
      // Hard rule: a player at normal speed must be able to reach it with a usable window.
      const normal = arrival(shape, ctx.needleAngle, ctx.dir, config.core.normalSpeed, ctx.t, deadline);
      if (!normal.reachable || normal.windowMs < g.minArrivalWindowMs) {
        rejected++;
        continue;
      }
      const boosted = arrival(shape, ctx.needleAngle, ctx.dir, config.core.boostedSpeed, ctx.t, deadline);
      const travel = directedDistance(ctx.needleAngle, center, ctx.dir);
      const refDistance = directedDistance(ctx.needleAngle, center, refDir);

      const pacing = 1 - clamp01(Math.abs(refDistance - preferred) / 120);
      const variety = this.recentCenters.length ? clamp01(Math.min(...this.recentCenters.map((c) => separation(c, center))) / 90) : 0.5;
      const spread = targets.length ? clamp01(Math.min(...targets.map((x) => separation(x.center, center))) / 90) : 0.5;
      // Strategic depth: arrives at a clearly different moment from what is already on the dial.
      let strategic = 0.5;
      if (targets.length) {
        const gaps = targets.map((x) => {
          const a = arrival(x, ctx.needleAngle, ctx.dir, config.core.normalSpeed, ctx.t, deadline);
          return a.reachable ? Math.abs(a.entryTime - normal.entryTime) : 1000;
        });
        strategic = clamp01(Math.min(...gaps) / 500);
      }
      const boost = clamp01((normal.entryTime - boosted.entryTime) / 600);
      const last = this.recentDistances[this.recentDistances.length - 1];
      const repetition = last !== undefined && Math.abs(travel - last) < 20 ? 1 : 0;
      const congestion = clamp01(targets.filter((x) => separation(x.center, center) < 60).length / 2);

      scored.push({
        center,
        travel,
        normalMs: normal.entryTime - ctx.t,
        boostedMs: boosted.entryTime - ctx.t,
        utility:
          w.pacing * pacing + w.variety * variety + w.spread * spread + w.strategic * strategic + w.boost * boost -
          w.repetition * repetition - w.congestion * congestion,
      });
    }
    if (!scored.length) return defer('unreachable');

    // Weighted selection: better candidates are likelier, but the best is not always chosen.
    const best = Math.max(...scored.map((s) => s.utility));
    const weights = scored.map((s) => Math.exp((s.utility - best) / g.temperature));
    let pick = this.positions.next() * weights.reduce((a, b) => a + b, 0);
    let chosen = scored[scored.length - 1];
    for (let i = 0; i < scored.length; i++) {
      pick -= weights[i];
      if (pick < 0) {
        chosen = scored[i];
        break;
      }
    }

    // Commit.
    this.bag.pop();
    const step = this.patternStep++;
    this.recentCenters.push(chosen.center);
    this.recentDistances.push(chosen.travel);
    if (this.recentCenters.length > g.historySize) this.recentCenters.shift();
    if (this.recentDistances.length > g.historySize) this.recentDistances.shift();

    const [lo, hi] = phase.spawnIntervalMs;
    return {
      kind: 'spawn',
      spec: { type, center: chosen.center, pattern: patternName },
      nextDelayMs: this.schedule.range(lo, hi) * pattern.intervalScale,
      record: {
        pattern: patternName,
        patternStep: step,
        preferredDistance: preferred,
        candidates: g.candidateCount,
        rejected,
        utility: chosen.utility,
        bestUtility: best,
        travelDistance: chosen.travel,
        normalArrivalMs: chosen.normalMs,
        boostedArrivalMs: chosen.boostedMs,
      },
    };
  }

  /** Weighted choice among the phase's patterns, never the same family twice running when another is allowed. */
  private startPattern(ctx: DirectorContext): void {
    const g = ctx.config.generation;
    const allowed = (Object.keys(ctx.phase.patterns) as PatternName[]).filter((n) => (ctx.phase.patterns[n] ?? 0) > 0 && g.patterns[n]);
    const pool = allowed.length > 1 ? allowed.filter((n) => n !== this.pattern) : allowed;
    const weights = pool.map((n) => ctx.phase.patterns[n]!);
    let pick = this.patterns.next() * weights.reduce((a, b) => a + b, 0);
    let name = pool[pool.length - 1];
    for (let i = 0; i < pool.length; i++) {
      pick -= weights[i];
      if (pick < 0) {
        name = pool[i];
        break;
      }
    }
    const [lo, hi] = g.patterns[name].length;
    this.pattern = name;
    this.patternStep = 0;
    this.patternLength = lo + this.patterns.int(hi - lo + 1);
    this.patternHistory.push(name);
    if (this.patternHistory.length > 12) this.patternHistory.shift();
  }

  /** Shuffle bag for target colour: a fixed share of blues per bag, so no droughts or floods. */
  private peekType(config: GameConfig): TargetType {
    const g = config.generation;
    if (this.bag.length === 0) {
      for (let i = 0; i < g.blueBagSize; i++) this.bag.push(i < g.blueBagCount ? 'blue' : 'yellow');
      this.types.shuffle(this.bag);
    }
    return this.bag[this.bag.length - 1];
  }
}
