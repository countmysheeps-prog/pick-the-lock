/**
 * TelemetryEngine — a full, explainable record of one session.
 *
 * During play the core only appends events to an in-memory log (constant time, no I/O).
 * Everything here is derived from that log afterwards, or on demand for the developer
 * dashboard, so collecting telemetry cannot disturb gameplay timing.
 *
 * buildTelemetry() is a pure function of the game: the same round always yields the
 * same record. Nothing in it identifies a person.
 */
import type { Direction } from './angles';
import { GENERATOR_VERSION, phaseIndexAt, type BeatName, type GameConfig } from './config';
import { measureDensity } from './density';
import type { DecisionRecord } from './director';
import type { Closeness, GameCore, Summary } from './game';
import { arrival, outlook, reach, type NeedleNow } from './lookahead';
import { needleAngle, slowdown, type NeedleState, type Slowdown } from './needle';
import type { RecordedInput } from './replay';
import { estimateSkill, type SkillInput, type SkillProfile } from './skill';
import { widthAt, type Target } from './targets';

export const TELEMETRY_SCHEMA = 'pick-the-lock/telemetry/1';

/** Game time between playfield samples. */
export const SAMPLE_MS = 100;
/** Bands of time remaining, in seconds, for the time-economy record. */
export const REMAINING_BANDS = [3, 5, 10, 20] as const;

export interface SessionInfo {
  id: string;
  startedAt?: string; // ISO date, supplied by the shell
  ruleSet?: string;
}

/** One primary press (spec 13.1). */
export interface InputRecord extends SkillInput {
  sessionId: string;
  t: number;
  angle: number;
  direction: Direction;
  speedMode: 'normal' | 'boosted';
  cooldownRemainingMs: number; // above zero only for a press ignored during cooldown
  targetId: number | null; // the target hit, or the one a miss was clearly meant for
  plausibleTargetIds: number[]; // for a miss: every target it could have been meant for
  angularError: number | null;
  /** For a hit: how many ms later or earlier the same press would have missed, and whether that made it a close call. */
  edgeMarginMs: number | null;
  closeness: Closeness | null;
  targetWidth: number | null;
  targetAgeMs: number | null;
  score: number;
  remainingMs: number;
  stage: number;
  stageName: string;
  beat: BeatName;
  /** For a hit: how many different targets could have been taken on this leg. */
  options: number | null;
}

/** One hold of the boost button (spec 13.1, secondary input). */
export interface BoostRecord {
  sessionId: string;
  onAt: number;
  offAt: number;
  durationMs: number;
  angleAtOn: number;
  hits: number;
  misses: number;
}

/** One target, from spawn to removal (spec 13.2). */
export interface TargetRecord {
  id: number;
  type: Target['type'];
  spawnTime: number;
  center: number;
  initialWidth: number;
  shrinkRate: number;
  expectedExpireTime: number;
  pattern: Target['pattern'];
  stage: number;
  stageName: string;
  beat: BeatName;
  needleAngleAtSpawn: number;
  needleDirAtSpawn: Direction;
  /** Time from spawn until the needle could first be over it; null = not before it expires. */
  normalReachMs: number | null;
  boostedReachMs: number | null;
  outcome: Target['state'];
  endTime: number | null;
  hitTime: number | null;
  widthAtHit: number | null;
  ageAtHitMs: number | null;
  /** Times the needle passed over it with no press. Skipping a target is not treated as a mistake. */
  crossedWithoutInput: number;
  decision: DecisionRecord | null;
}

export interface PlayfieldMetrics {
  sampleMs: number;
  samples: number;
  averagePopulation: number;
  maxPopulation: number;
  averageCoverage: number;
  maxCoverage: number;
  averageFreeDegrees: number;
  averageRemainingLifeMs: number;
  averageReachable: number;
  averageEffective: number; // live opportunities in fresh-target equivalents
  /** Share of the round with at least two different targets worth going for. */
  strategicShare: number;
  /** Share of the round in which the choice of next target changed what could be collected. */
  tradeoffShare: number;
  /** Time with nothing reachable, even boosting. */
  idleMs: number;
  longestIdleMs: number;
  spawnsPerSecond: number;
  expiriesPerSecond: number;
  patterns: Record<string, number>;
  beatsMs: Record<string, number>;
  fillPolicyMs: number;
  deferrals: Record<string, number>;
  candidatesConsidered: number;
  candidatesRejectedUnreachable: number;
  candidatesRejectedWindow: number;
}

export interface StageMetrics {
  index: number;
  name: string;
  playedMs: number;
  averagePopulation: number;
  averageEffective: number;
  strategicShare: number;
  spawns: number;
  hits: number;
  misses: number;
  expired: number;
}

/** Blue targets and the clock (spec 12.1). */
export interface TimeEconomy {
  blueSpawned: number;
  blueHit: number;
  blueExpired: number;
  blueSpawnsPerSecond: number;
  blueHitsPerSecond: number;
  blueExpiriesPerSecond: number;
  timeGainedMs: number;
  timeGainedPerSecond: number; // the time recovery ratio
  durationMs: number;
  /** The least time left on the clock at the moment a blue hit topped it up; null with no blue hits. */
  closestCallMs: number | null;
  /** Time spent with this much left on the clock, e.g. "under 3 s". */
  remainingLevelsMs: Record<string, number>;
}

export interface Telemetry {
  schema: string;
  session: SessionInfo & { softwareVersion: string; configVersion: string; generatorVersion: string; seed: number; complete: boolean };
  config: GameConfig;
  summary: Summary;
  timeEconomy: TimeEconomy;
  playfield: PlayfieldMetrics;
  stages: StageMetrics[];
  pacing: { t: number; stage: number; beat: BeatName }[];
  inputs: InputRecord[];
  boosts: BoostRecord[];
  targets: TargetRecord[];
  skill: SkillProfile;
  /** With `config`, enough to replay the round exactly. */
  recording: { seed: number; inputs: RecordedInput[] } | null;
}

// ---------- Reconstruction ----------

/** The needle's path and the clock, rebuilt from the event log. */
export class Timeline {
  readonly segments: NeedleState[] = [{ t0: 0, angle0: 0, dir: 1, boosted: false, crawlStart: null }];
  readonly presses: number[] = [];
  readonly end: number;
  private readonly clock: { t: number; endsAt: number }[] = [];
  private readonly beats: { t: number; beat: BeatName }[] = [];

  constructor(private readonly game: GameCore) {
    const { core } = game.config;
    let dir: Direction = 1;
    let boosted = false;
    let crawlStart: number | null = null;
    let endsAt = core.startTimeMs;
    // A crawl carries into the next segment only while it is still running.
    const crawlAt = (t: number) => (crawlStart !== null && t < crawlStart + core.missCrawlMs ? crawlStart : null);
    for (const e of game.log) {
      if (e.kind === 'hit') {
        dir = e.dir === 1 ? -1 : 1;
        this.segments.push({ t0: e.t, angle0: e.angle, dir, boosted, crawlStart: crawlAt(e.t) });
        endsAt += e.timeAwardedMs;
        this.clock.push({ t: e.t, endsAt });
      } else if (e.kind === 'boost') {
        boosted = e.on;
        this.segments.push({ t0: e.t, angle0: e.angle, dir, boosted, crawlStart: crawlAt(e.t) });
      } else if (e.kind === 'miss' && core.missCrawlMs > 0) {
        crawlStart = e.t;
        this.segments.push({ t0: e.t, angle0: e.angle, dir, boosted, crawlStart });
      } else if (e.kind === 'beat') {
        this.beats.push({ t: e.t, beat: e.beat });
      }
      if (e.kind === 'hit' || e.kind === 'miss' || e.kind === 'blocked') this.presses.push(e.t);
    }
    this.end = game.now;
  }

  private speed(s: NeedleState): number {
    return s.boosted ? this.game.config.core.boostedSpeed : this.game.config.core.normalSpeed;
  }

  /** Index of the segment in force at time t (after any event at exactly t). */
  private indexAt(t: number): number {
    let lo = 0;
    let hi = this.segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.segments[mid].t0 <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  needleAt(t: number): NeedleNow & { boosted: boolean } {
    const { core } = this.game.config;
    const s = this.segments[this.indexAt(t)];
    return { angle: needleAngle(s, t, core), dir: s.dir, t, boosted: s.boosted, slow: slowdown(s, t, core) };
  }

  /**
   * The crawl in progress at time t, if any. `before` asks about the instant just before
   * any press at exactly t (a target spawned at t was placed before that press was handled).
   */
  slowAt(t: number, before = false): Slowdown | null {
    let i = this.indexAt(t);
    if (before) while (i > 0 && this.segments[i].t0 === t) i--;
    return slowdown(this.segments[i], t, this.game.config.core);
  }

  /** When the round was due to end, as things stood at time t. */
  endsAt(t: number): number {
    let endsAt = this.game.config.core.startTimeMs;
    for (const c of this.clock) {
      if (c.t > t) break;
      endsAt = c.endsAt;
    }
    return endsAt;
  }

  /** Targets on the dial at time t, after any event at exactly t. */
  targetsAt(t: number): Target[] {
    return this.game.allTargets.filter((x) => x.spawnTime <= t && (x.endTime === null || x.endTime > t));
  }

  beatAt(t: number): BeatName {
    let beat: BeatName = 'flow';
    for (const b of this.beats) {
      if (b.t > t) break;
      beat = b.beat;
    }
    return beat;
  }

  /**
   * Every stretch of time the needle spent over a target while it was alive.
   * Stretches that run across a speed change are joined into one.
   */
  crossings(target: Target): { from: number; to: number }[] {
    const lifeEnd = target.endTime ?? this.end;
    const out: { from: number; to: number }[] = [];
    const { core } = this.game.config;
    for (let i = this.indexAt(target.spawnTime); i < this.segments.length; i++) {
      const s = this.segments[i];
      const until = Math.min(this.segments[i + 1]?.t0 ?? this.end, lifeEnd);
      let t = Math.max(s.t0, target.spawnTime);
      if (t >= lifeEnd) break;
      // Nothing can be pressed while the needle crawls, so a pass made then is not a skipped chance.
      if (s.crawlStart !== null) t = Math.max(t, s.crawlStart + core.missCrawlMs);
      while (t < until) {
        const angle = needleAngle(s, t, core);
        const a = arrival(target, angle, s.dir, this.speed(s), t, until);
        if (!a.reachable) break;
        const last = out[out.length - 1];
        if (last && a.entryTime - last.to < 1e-6) last.to = a.exitTime;
        else out.push({ from: a.entryTime, to: a.exitTime });
        if (a.exitTime >= until) break;
        t = a.exitTime + 0.01; // just past the far edge: the next pass is a lap later
      }
    }
    return out;
  }
}

const ratio = (a: number, b: number) => (b ? a / b : 0);
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

// ---------- Inputs ----------

export interface Collected {
  inputs: InputRecord[];
  boosts: BoostRecord[];
  decisions: Map<number, DecisionRecord | null>;
  deferrals: Record<string, number>;
  pacing: { t: number; stage: number; beat: BeatName }[];
  fillPolicyMs: number;
  closestCallMs: number | null;
}

/** One pass over the event log: every press with its context, every boost, and the bookkeeping. */
export function collect(game: GameCore, timeline: Timeline, sessionId: string): Collected {
  const { config } = game;
  const { core } = config;
  const byId = new Map(game.allTargets.map((x) => [x.id, x]));
  const stageName = (i: number) => config.phases[Math.max(0, i)].name;
  const speedOf = (boosted: boolean) => (boosted ? core.boostedSpeed : core.normalSpeed);

  const inputs: InputRecord[] = [];
  const boosts: BoostRecord[] = [];
  const decisions = new Map<number, DecisionRecord | null>();
  const deferrals: Record<string, number> = {};
  const pacing: Collected['pacing'] = [];
  let lastReversal = 0;
  let boostOpen: BoostRecord | null = null;
  let fillSince: number | null = null;
  let fillPolicyMs = 0;
  let closestCallMs: number | null = null;
  let score = 0;
  for (const e of game.log) {
    if (e.kind === 'spawn') {
      decisions.set(e.target.id, e.decision);
    } else if (e.kind === 'defer') {
      deferrals[e.reason] = (deferrals[e.reason] ?? 0) + 1;
    } else if (e.kind === 'beat') {
      pacing.push({ t: e.t, stage: e.stage, beat: e.beat });
    } else if (e.kind === 'policy') {
      if (fillSince !== null) fillPolicyMs += e.t - fillSince;
      fillSince = e.policy === 'fill' ? e.t : null;
    } else if (e.kind === 'boost') {
      if (e.on) {
        boostOpen = { sessionId, onAt: e.t, offAt: e.t, durationMs: 0, angleAtOn: e.angle, hits: 0, misses: 0 };
        boosts.push(boostOpen);
      } else if (boostOpen) {
        boostOpen.offAt = e.t;
        boostOpen.durationMs = e.t - boostOpen.onAt;
        boostOpen = null;
      }
    } else if (e.kind === 'hit' || e.kind === 'miss' || e.kind === 'blocked') {
      const base = {
        sessionId,
        t: e.t,
        angle: e.angle,
        direction: e.dir,
        speedMode: e.boosted ? ('boosted' as const) : ('normal' as const),
        boosted: e.boosted,
        population: e.population,
        sinceReversalMs: e.t - lastReversal,
        stage: Math.max(0, e.phase),
        stageName: stageName(e.phase),
        beat: timeline.beatAt(e.t),
      };
      if (e.kind === 'hit') {
        score = e.score;
        if (boostOpen) boostOpen.hits++;
        if (e.timeAwardedMs > 0) closestCallMs = Math.min(closestCallMs ?? Infinity, e.remainingMs - e.timeAwardedMs);
        // The choice is judged where the leg began: after the previous reversal, or when
        // this target appeared if that was later. Judging at the press would favour
        // whatever is already under the needle.
        const from = Math.max(lastReversal, e.target.spawnTime);
        const look = outlook(timeline.targetsAt(from), timeline.needleAt(from), core, { ...config.prediction, deadline: timeline.endsAt(from) });
        const best = look.options[0];
        const chosen = look.options.find((o) => o.steps[0].id === e.target.id);
        const quality =
          look.alternatives >= 2 && chosen
            ? clamp01((chosen.hits / best.hits) * Math.min(1, Math.max(best.endTime - from, 1) / Math.max(chosen.endTime - from, 1)))
            : null;
        inputs.push({
          ...base,
          outcome: 'hit',
          cooldownRemainingMs: 0,
          targetId: e.target.id,
          plausibleTargetIds: [e.target.id],
          angularError: e.angularError,
          edgeMarginMs: e.edgeMarginMs,
          closeness: e.closeness,
          timingErrorMs: e.timingErrorMs,
          normalizedError: e.normalizedError,
          targetWidth: e.width,
          targetAgeMs: e.ageMs,
          windowMs: (e.width / speedOf(e.boosted)) * 1000,
          score: e.score,
          remainingMs: e.remainingMs,
          options: look.alternatives,
          choiceQuality: quality,
        });
        lastReversal = e.t;
      } else if (e.kind === 'miss') {
        if (boostOpen) boostOpen.misses++;
        const meant = e.intendedTargetId === null ? undefined : byId.get(e.intendedTargetId);
        const width = meant ? widthAt(meant, e.t) : null;
        inputs.push({
          ...base,
          outcome: 'miss',
          cooldownRemainingMs: 0,
          targetId: e.intendedTargetId,
          plausibleTargetIds: e.plausibleTargetIds,
          angularError: e.angularError,
          edgeMarginMs: null,
          closeness: null,
          timingErrorMs: meant && e.angularError !== null ? (e.angularError / speedOf(e.boosted)) * 1000 : null,
          normalizedError: e.normalizedError,
          targetWidth: width,
          targetAgeMs: meant ? e.t - meant.spawnTime : null,
          windowMs: width === null ? null : (width / speedOf(e.boosted)) * 1000,
          score: e.score,
          remainingMs: e.remainingMs,
          options: null,
          choiceQuality: null,
        });
      } else {
        inputs.push({
          ...base,
          outcome: 'blocked',
          cooldownRemainingMs: e.cooldownRemainingMs,
          targetId: null,
          plausibleTargetIds: [],
          angularError: null,
          edgeMarginMs: null,
          closeness: null,
          timingErrorMs: null,
          normalizedError: null,
          targetWidth: null,
          targetAgeMs: null,
          windowMs: null,
          score,
          remainingMs: timeline.endsAt(e.t) - e.t,
          options: null,
          choiceQuality: null,
        });
      }
    }
  }
  if (boostOpen) {
    boostOpen.offAt = timeline.end;
    boostOpen.durationMs = timeline.end - boostOpen.onAt;
  }
  if (fillSince !== null) fillPolicyMs += timeline.end - fillSince;
  return { inputs, boosts, decisions, deferrals, pacing, fillPolicyMs, closestCallMs };
}

function skillOf(summary: Summary, inputs: readonly InputRecord[]): SkillProfile {
  return estimateSkill(inputs, {
    blueHit: summary.blueHits,
    blueExpired: summary.expiredBlue,
    yellowHit: summary.yellowHits,
    yellowExpired: summary.expiredYellow,
    boostMs: summary.boostMs,
    durationMs: summary.durationMs,
    boostedHits: summary.boostedHits,
    normalHits: summary.normalHits,
  });
}

/** The skill estimate for a round in progress, without the heavier playfield sampling. */
export function liveSkill(game: GameCore): SkillProfile {
  return skillOf(game.summary(), collect(game, new Timeline(game), 'live').inputs);
}

// ---------- Builder ----------

export function buildTelemetry(game: GameCore, info: SessionInfo, inputs?: readonly RecordedInput[]): Telemetry {
  const { config } = game;
  const { core } = config;
  const timeline = new Timeline(game);
  const summary = game.summary();
  const seconds = summary.durationMs / 1000;
  const stageName = (i: number) => config.phases[Math.max(0, i)].name;
  const collected = collect(game, timeline, info.id);
  const { inputs: inputRecords, boosts, decisions, deferrals, pacing, fillPolicyMs } = collected;

  // Targets.
  const patterns: Record<string, number> = {};
  const targets: TargetRecord[] = game.allTargets.map((x) => {
    patterns[x.pattern] = (patterns[x.pattern] ?? 0) + 1;
    const at = reach(
      x,
      { angle: x.needleAngleAtSpawn, dir: x.needleDirAtSpawn, t: x.spawnTime, slow: timeline.slowAt(x.spawnTime, true) },
      core,
      { deadline: timeline.endsAt(x.spawnTime) },
    );
    const crossed = timeline.crossings(x).filter((c) => !timeline.presses.some((p) => p >= c.from - 1e-6 && p <= c.to + 1e-6));
    const hit = x.state === 'hit';
    return {
      id: x.id,
      type: x.type,
      spawnTime: x.spawnTime,
      center: x.center,
      initialWidth: x.initialWidth,
      shrinkRate: x.shrinkRate,
      expectedExpireTime: x.expireTime,
      pattern: x.pattern,
      stage: x.phase,
      stageName: stageName(x.phase),
      beat: x.beat,
      needleAngleAtSpawn: x.needleAngleAtSpawn,
      needleDirAtSpawn: x.needleDirAtSpawn,
      normalReachMs: at.normal.reachable ? at.normal.entryTime - x.spawnTime : null,
      boostedReachMs: at.boosted.reachable ? at.boosted.entryTime - x.spawnTime : null,
      outcome: x.state,
      endTime: x.endTime,
      hitTime: hit ? x.endTime : null,
      widthAtHit: hit ? widthAt(x, x.endTime!) : null,
      ageAtHitMs: hit ? x.endTime! - x.spawnTime : null,
      crossedWithoutInput: crossed.length,
      decision: decisions.get(x.id) ?? null,
    };
  });

  // The playfield, sampled on a fixed grid of game time.
  const stageAcc = config.phases.map(() => ({ samples: 0, population: 0, effective: 0, strategic: 0 }));
  const acc = { samples: 0, population: 0, coverage: 0, maxCoverage: 0, free: 0, life: 0, lives: 0, reachable: 0, effective: 0, strategic: 0, tradeoff: 0 };
  const levels: Record<string, number> = {};
  const bandLabel = (remaining: number) => {
    for (const b of REMAINING_BANDS) if (remaining < b * 1000) return `under ${b} s`;
    return `${REMAINING_BANDS[REMAINING_BANDS.length - 1]} s or more`;
  };
  let idleMs = 0;
  let idleRun = 0;
  let longestIdleMs = 0;
  const shallow = { ...config.prediction, lookaheadDepth: Math.min(2, config.prediction.lookaheadDepth) };
  for (let t = 0; t < timeline.end; t += SAMPLE_MS) {
    const needle = timeline.needleAt(t);
    const live = timeline.targetsAt(t);
    const endsAt = timeline.endsAt(t);
    const m = measureDensity(live, needle, core, endsAt);
    const look = outlook(live, needle, core, { ...shallow, deadline: endsAt });
    acc.samples++;
    acc.population += m.population;
    acc.coverage += m.coverage;
    acc.maxCoverage = Math.max(acc.maxCoverage, m.coverage);
    acc.free += m.freeDegrees;
    if (m.population) {
      acc.life += m.meanRemainingMs;
      acc.lives++;
    }
    acc.reachable += m.reachable;
    acc.effective += m.effective;
    if (look.alternatives >= 2) acc.strategic++;
    if (look.tradeoff) acc.tradeoff++;
    if (m.reachable === 0 && m.reachableBoosted === 0) {
      idleMs += SAMPLE_MS;
      idleRun += SAMPLE_MS;
      longestIdleMs = Math.max(longestIdleMs, idleRun);
    } else {
      idleRun = 0;
    }
    const st = stageAcc[phaseIndexAt(config, t)];
    st.samples++;
    st.population += m.population;
    st.effective += m.effective;
    if (look.alternatives >= 2) st.strategic++;
    const label = bandLabel(endsAt - t);
    levels[label] = (levels[label] ?? 0) + SAMPLE_MS;
  }

  const beatsMs: Record<string, number> = {};
  pacing.forEach((p, i) => {
    const until = Math.min(pacing[i + 1]?.t ?? timeline.end, timeline.end);
    if (until > p.t) beatsMs[p.beat] = (beatsMs[p.beat] ?? 0) + until - p.t;
  });

  const stages: StageMetrics[] = config.phases.map((p, i) => ({
    index: i,
    name: p.name,
    playedMs: stageAcc[i].samples * SAMPLE_MS,
    averagePopulation: ratio(stageAcc[i].population, stageAcc[i].samples),
    averageEffective: ratio(stageAcc[i].effective, stageAcc[i].samples),
    strategicShare: ratio(stageAcc[i].strategic, stageAcc[i].samples),
    spawns: targets.filter((x) => x.stage === i).length,
    hits: inputRecords.filter((x) => x.stage === i && x.outcome === 'hit').length,
    misses: inputRecords.filter((x) => x.stage === i && x.outcome === 'miss').length,
    expired: game.allTargets.filter((x) => x.state === 'expired' && phaseIndexAt(config, x.endTime!) === i).length,
  }));

  const considered = [...decisions.values()].reduce((n, d) => n + (d?.candidates ?? 0), 0);
  const expired = summary.expiredYellow + summary.expiredBlue;
  return {
    schema: TELEMETRY_SCHEMA,
    session: {
      ...info,
      softwareVersion: summary.softwareVersion,
      configVersion: config.version,
      generatorVersion: GENERATOR_VERSION,
      seed: game.seed,
      complete: game.over,
    },
    config,
    summary,
    timeEconomy: {
      blueSpawned: summary.spawnedBlue,
      blueHit: summary.blueHits,
      blueExpired: summary.expiredBlue,
      blueSpawnsPerSecond: ratio(summary.spawnedBlue, seconds),
      blueHitsPerSecond: ratio(summary.blueHits, seconds),
      blueExpiriesPerSecond: ratio(summary.expiredBlue, seconds),
      timeGainedMs: summary.timeGainedMs,
      timeGainedPerSecond: summary.timeRecoveryRatio,
      durationMs: summary.durationMs,
      closestCallMs: collected.closestCallMs,
      remainingLevelsMs: levels,
    },
    playfield: {
      sampleMs: SAMPLE_MS,
      samples: acc.samples,
      averagePopulation: summary.averagePopulation,
      maxPopulation: summary.maxPopulation,
      averageCoverage: ratio(acc.coverage, acc.samples),
      maxCoverage: acc.maxCoverage,
      averageFreeDegrees: ratio(acc.free, acc.samples),
      averageRemainingLifeMs: ratio(acc.life, acc.lives),
      averageReachable: ratio(acc.reachable, acc.samples),
      averageEffective: ratio(acc.effective, acc.samples),
      strategicShare: ratio(acc.strategic, acc.samples),
      tradeoffShare: ratio(acc.tradeoff, acc.samples),
      idleMs,
      longestIdleMs,
      spawnsPerSecond: ratio(targets.length, seconds),
      expiriesPerSecond: ratio(expired, seconds),
      patterns,
      beatsMs,
      fillPolicyMs,
      deferrals,
      candidatesConsidered: considered,
      candidatesRejectedUnreachable: [...decisions.values()].reduce((n, d) => n + (d?.rejectedUnreachable ?? 0), 0),
      candidatesRejectedWindow: [...decisions.values()].reduce((n, d) => n + (d?.rejectedWindow ?? 0), 0),
    },
    stages,
    pacing,
    inputs: inputRecords,
    boosts,
    targets,
    skill: skillOf(summary, inputRecords),
    recording: inputs ? { seed: game.seed, inputs: [...inputs] } : null,
  };
}
