/**
 * IntelligentTargetDirector + PatternGenerator.
 *
 * At each spawn opportunity it inspects the playfield, samples candidate positions
 * from the free space, rejects any that break a hard rule, scores the rest and picks
 * one by weighted (softmax) sampling. If nothing valid exists it defers.
 *
 * It decides only where, when and what the next target is. It cannot touch speeds,
 * existing targets, hit detection or scoring, and it never looks at player performance.
 * The rules it is given (`ctx.phase`) are the stage's rules as adjusted by the pacing beat
 * and the density policy; the director itself knows nothing about either.
 * Cost per decision: O(candidates x targets), about 24 x 5.
 */
import { directedDistance, norm360, separation, type Direction } from './angles';
import type { GameConfig, PatternName, PhaseConfig, ScoringWeights } from './config';
import { arrival, launch, pairOrder, type NeedleNow, type PlayTarget } from './lookahead';
import type { Slowdown } from './needle';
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
  /**
   * Set while the needle is crawling after a miss. The director uses it only to keep its
   * promise that a new target can be reached: it sees where the needle will be, never why.
   */
  needleSlow: Slowdown | null;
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

export type ScoreName = keyof ScoringWeights;

/** An auditable record of how a target was chosen. */
export interface DecisionRecord {
  pattern: PatternName | 'scripted';
  patternStep: number;
  preferredDistance: number;
  candidates: number;
  rejected: number;
  /** Why candidates were rejected: the needle cannot get there in time, or the window on arrival is too small. */
  rejectedUnreachable: number;
  rejectedWindow: number;
  utility: number;
  bestUtility: number;
  /** The chosen candidate's raw scores, 0 to 1, before weighting. */
  scores: Record<ScoreName, number>;
  /** The best few candidates considered, best first. */
  shortlist: { center: number; utility: number }[];
  travelDistance: number; // directed, ahead of the needle
  normalArrivalMs: number;
  boostedArrivalMs: number;
  nextDelayMs: number; // the spawn interval chosen for the next opportunity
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
    const scored: { center: number; utility: number; travel: number; normalMs: number; boostedMs: number; scores: Record<ScoreName, number> }[] = [];
    let rejectedUnreachable = 0;
    let rejectedWindow = 0;
    // The pattern in play can lean on some scores more than others.
    const w = { ...g.weights };
    for (const key of Object.keys(pattern.emphasis ?? {}) as ScoreName[]) w[key] *= pattern.emphasis![key]!;
    const needle: NeedleNow = { angle: ctx.needleAngle, dir: ctx.dir, t: ctx.t, slow: ctx.needleSlow };
    // Arrival times are counted from where the needle is next at full speed (here, unless it is crawling).
    const atNormal = launch(needle, config.core.normalSpeed);
    const atBoost = launch(needle, config.core.boostedSpeed);
    const order = { deadline, minWindowMs: g.minArrivalWindowMs, minReactionMs: config.prediction.minReactionMs };
    for (let i = 0; i < g.candidateCount; i++) {
      const center = pointAt(free, this.positions.next());
      const shape: PlayTarget = { id: -1, type, center, spawnTime: ctx.t, initialWidth: width, shrinkRate: config.core.shrinkRate, expireTime: ctx.t + life };
      // Hard rule: a player at normal speed must be able to reach it with a usable window.
      const normal = arrival(shape, atNormal.angle, ctx.dir, config.core.normalSpeed, atNormal.t, deadline);
      if (!normal.reachable) {
        rejectedUnreachable++;
        continue;
      }
      if (normal.windowMs < g.minArrivalWindowMs) {
        rejectedWindow++;
        continue;
      }
      const boosted = arrival(shape, atBoost.angle, ctx.dir, config.core.boostedSpeed, atBoost.t, deadline);
      const travel = directedDistance(ctx.needleAngle, center, ctx.dir);
      const refDistance = directedDistance(ctx.needleAngle, center, refDir);

      const pacing = 1 - clamp01(Math.abs(refDistance - preferred) / 120);
      const variety = this.recentCenters.length ? clamp01(Math.min(...this.recentCenters.map((c) => separation(c, center))) / 90) : 0.5;
      const spread = targets.length ? clamp01(Math.min(...targets.map((x) => separation(x.center, center))) / 90) : 0.5;
      // Strategic depth: with a target already on the dial, does the order of play matter?
      // Skipped when the weight is zero, so it costs nothing where it is not wanted.
      let strategic = 0.5;
      if (targets.length && w.strategic !== 0) {
        strategic = 0;
        for (const x of targets) {
          const { ab, ba } = pairOrder(shape, x, needle, config.core, order);
          let value: number;
          if (ab !== null && ba !== null) value = 0.3 + 0.5 * clamp01(Math.abs(ab - ba) / 800); // both orders work; one is quicker
          else if (ab !== null || ba !== null) value = 0.8; // only one order collects both
          else value = arrival(x, atNormal.angle, ctx.dir, config.core.normalSpeed, atNormal.t, deadline).reachable ? 0.6 : 0; // either-or
          if (value > 0 && x.type !== type) value += 0.2; // points now, or time
          strategic = Math.max(strategic, Math.min(1, value));
        }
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
        scores: { pacing, variety, spread, strategic, boost, repetition, congestion },
        utility:
          w.pacing * pacing + w.variety * variety + w.spread * spread + w.strategic * strategic + w.boost * boost -
          w.repetition * repetition - w.congestion * congestion,
      });
    }
    if (!scored.length) return defer('unreachable');
    const rejected = rejectedUnreachable + rejectedWindow;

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
    const nextDelayMs = this.schedule.range(lo, hi) * pattern.intervalScale;
    return {
      kind: 'spawn',
      spec: { type, center: chosen.center, pattern: patternName },
      nextDelayMs,
      record: {
        pattern: patternName,
        patternStep: step,
        preferredDistance: preferred,
        candidates: g.candidateCount,
        rejected,
        rejectedUnreachable,
        rejectedWindow,
        utility: chosen.utility,
        bestUtility: best,
        scores: chosen.scores,
        shortlist: [...scored].sort((a, b) => b.utility - a.utility).slice(0, 3).map((c) => ({ center: c.center, utility: c.utility })),
        travelDistance: chosen.travel,
        normalArrivalMs: chosen.normalMs,
        boostedArrivalMs: chosen.boostedMs,
        nextDelayMs,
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
