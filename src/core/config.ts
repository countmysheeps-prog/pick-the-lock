/**
 * GameConfiguration (V2) — the single home for every tunable value.
 * Units: degrees, degrees/second, milliseconds.
 * createConfig() returns a deep-frozen snapshot; nothing can change it during a round.
 * Every number here is provisional until tested by simulation and human play.
 */

export const CONFIG_VERSION = '2.3.0';
export const GAME_VERSION = '0.4.0';
export const GENERATOR_VERSION = 'director-2.2';

export interface CoreConfig {
  normalSpeed: number; // deg/s
  boostedSpeed: number; // deg/s
  startTimeMs: number;
  yellowWidth: number; // deg, width of a fresh yellow target
  blueWidth: number; // deg, width of a fresh blue target
  shrinkRate: number; // deg per second of the target's own age
  expireWidth: number; // a target is removed when its width reaches this
  missCooldownMs: number;
  /**
   * Optional crawl after a miss: the needle stops, then creeps back up to speed over
   * missCrawlMs, covering missCrawlLostMs less ground than it would have at full speed.
   * 0 = off (the needle keeps its speed through the cooldown). Never longer than the cooldown.
   */
  missCrawlMs: number;
  missCrawlLostMs: number;
  yellowPoints: number;
  bluePoints: number;
  blueTimeMs: number;
  maxRemainingMs: number; // visible cap on banked time; 0 = no cap
  maxSessionMs: number; // hard limit on total round length; 0 = no limit
}

/** Optional module: grades a hit by closeness to the target centre. Bonuses default to 0 (statistics only). */
export interface PrecisionConfig {
  enabled: boolean;
  perfectThreshold: number; // normalized error (0 = centre, 1 = edge)
  greatThreshold: number;
  perfectBonus: number;
  greatBonus: number;
}

/**
 * Optional module: marks a hit that only just landed. The measure is time: how many
 * milliseconds later (or earlier) the same press would have missed. Feedback only; it
 * never changes points, time or any other outcome.
 */
export interface CloseCallConfig {
  enabled: boolean;
  closeMs: number; // a hit this near an edge is a close call
  hairMs: number; // and this near is "by a hair"
}

export type PatternName = 'rapid' | 'sweep' | 'pingpong' | 'mixed' | 'choice';

/** A pattern family biases where and how quickly the next few targets appear. */
export interface PatternConfig {
  /** Travel distance is measured ahead of the needle, or behind it (ahead after the next reversal). */
  reference: 'ahead' | 'behind';
  /** Preferred travel-distance bands in degrees, cycled one per spawn. */
  bands: [number, number][];
  intervalScale: number; // multiplies the phase spawn interval
  length: [number, number]; // spawns before the next pattern is chosen
  /** Multiplies the scoring weights while this pattern runs, e.g. `choice` leans on `strategic`. */
  emphasis?: Partial<ScoringWeights>;
}

export interface ScoringWeights {
  pacing: number;
  variety: number;
  spread: number;
  strategic: number;
  boost: number;
  repetition: number; // penalty
  congestion: number; // penalty
}

export interface GenerationConfig {
  candidateCount: number;
  minSeparation: number; // deg of clear space between target edges at spawn
  minPreparationMs: number; // a new target cannot be reachable sooner than this, even boosted
  rearClearance: number; // deg kept clear behind the needle
  minArrivalWindowMs: number; // the target must still offer this hit window when the needle first arrives
  deferRetryMs: number; // wait before retrying when no valid placement exists
  refillDelayMs: number; // spawn delay when the population drops below the phase minimum
  minSpawnGapMs: number; // absolute floor between spawn attempts
  blueBagSize: number; // shuffle bag: blueBagCount blues per blueBagSize targets
  blueBagCount: number;
  temperature: number; // softmax temperature for weighted candidate selection
  historySize: number;
  weights: ScoringWeights;
  patterns: Record<PatternName, PatternConfig>;
}

/** A stage of the progression. Stages follow elapsed time only, so they are the same for every player. */
export interface PhaseConfig {
  name: string;
  fromMs: number; // elapsed gameplay time at which the phase begins
  minTargets: number; // below this the scheduler refills promptly; 0 = an empty dial waits for the spawn timer
  maxTargets: number; // hard population ceiling
  maxCoverage: number; // hard ceiling on the fraction of the dial covered by targets
  spawnIntervalMs: [number, number];
  patterns: Partial<Record<PatternName, number>>; // selection weights
  /** Beats the pacing machine may use in this stage, besides `flow`. Omit for flow only. */
  beats?: BeatName[];
  /**
   * Density band in live opportunities (fresh-target equivalents the needle can still reach).
   * Below the first value the scheduler fills faster; above the second it returns to the
   * normal interval. Omit to leave the density controller off for this stage.
   */
  density?: [number, number];
}

export type BeatName = 'flow' | 'burst' | 'choice' | 'breather';

/**
 * A beat is a short pacing state inside a stage. It can only vary the stage's rules
 * within the stage's own ceilings; it never touches speeds, shrinking or scoring.
 */
export interface BeatConfig {
  durationMs: [number, number]; // minimum and maximum time spent in the beat
  intervalScale: number; // multiplies the stage's spawn interval
  minTargetsShift: number; // added to the stage's refill floor
  maxTargetsShift: number; // added to the stage's ceiling; never positive
  patternBias: Partial<Record<PatternName, number>>; // multiplies the stage's pattern weights
  next: Partial<Record<BeatName, number>>; // permitted transitions and their weights
}

export interface PacingConfig {
  beats: Record<BeatName, BeatConfig>;
}

export interface DensityConfig {
  enabled: boolean; // false = the controller stays off in every stage, whatever the bands say
  smoothingMs: number; // time constant of the smoothed opportunity estimate
  fillIntervalScale: number; // spawn interval multiplier while the dial is below its band
  minDwellMs: number; // a policy is kept at least this long (with the band, this is the hysteresis)
}

export interface PredictionConfig {
  lookaheadDepth: number; // hypothetical successful hits searched ahead
  beamWidth: number; // partial routes kept per level
  maxEvaluations: number; // computation budget: arrival calculations per search
  minWindowMs: number; // a predicted hit counts only if this much of its window is usable
  minReactionMs: number; // shortest gap between two hits a person can manage
}

export interface InputConfig {
  latencyOffsetMs: number; // subtracted from input timestamps (hardware calibration)
  debounceMs: number;
}

export interface GameConfig {
  version: string;
  core: CoreConfig;
  precision: PrecisionConfig;
  closeCall: CloseCallConfig;
  generation: GenerationConfig;
  /** Transparent, predetermined progression: the same for every player. */
  phases: PhaseConfig[];
  pacing: PacingConfig;
  density: DensityConfig;
  prediction: PredictionConfig;
  input: InputConfig;
}

export const DEFAULT_CONFIG: GameConfig = {
  version: CONFIG_VERSION,
  core: {
    normalSpeed: 180,
    boostedSpeed: 360,
    startTimeMs: 30_000,
    yellowWidth: 40,
    blueWidth: 40,
    shrinkRate: 6,
    expireWidth: 0,
    missCooldownMs: 600,
    missCrawlMs: 0,
    missCrawlLostMs: 0,
    yellowPoints: 10,
    bluePoints: 10,
    blueTimeMs: 1_500,
    maxRemainingMs: 0,
    maxSessionMs: 0,
  },
  precision: {
    enabled: true,
    perfectThreshold: 0.25,
    greatThreshold: 0.6,
    perfectBonus: 0,
    greatBonus: 0,
  },
  closeCall: { enabled: true, closeMs: 20, hairMs: 8 },
  generation: {
    candidateCount: 24,
    minSeparation: 8,
    minPreparationMs: 150,
    rearClearance: 12,
    minArrivalWindowMs: 60,
    deferRetryMs: 150,
    refillDelayMs: 120,
    minSpawnGapMs: 50,
    blueBagSize: 5,
    blueBagCount: 1,
    temperature: 0.25,
    historySize: 6,
    weights: { pacing: 1.2, variety: 0.6, spread: 0.6, strategic: 0.5, boost: 0.2, repetition: 0.8, congestion: 0.6 },
    patterns: {
      rapid: { reference: 'ahead', bands: [[45, 110]], intervalScale: 0.75, length: [3, 5] },
      sweep: { reference: 'ahead', bands: [[170, 300]], intervalScale: 1.2, length: [2, 3] },
      pingpong: { reference: 'behind', bands: [[50, 130]], intervalScale: 0.9, length: [3, 4] },
      mixed: { reference: 'ahead', bands: [[45, 100], [110, 180], [190, 300]], intervalScale: 1, length: [3, 6] },
      choice: { reference: 'ahead', bands: [[130, 230]], intervalScale: 0.55, length: [2, 3], emphasis: { strategic: 4, pacing: 0.5 } },
    },
  },
  phases: [
    { name: 'Introduction', fromMs: 0, minTargets: 1, maxTargets: 2, maxCoverage: 0.25, spawnIntervalMs: [1100, 1500], patterns: { rapid: 1, mixed: 1, sweep: 1 } },
    { name: 'Establishment', fromMs: 8_000, minTargets: 1, maxTargets: 3, maxCoverage: 0.35, spawnIntervalMs: [800, 1300], patterns: { rapid: 1, mixed: 1, sweep: 1, pingpong: 1, choice: 1 }, beats: ['choice'], density: [0.7, 1.3] },
    { name: 'Developing', fromMs: 20_000, minTargets: 2, maxTargets: 4, maxCoverage: 0.45, spawnIntervalMs: [600, 1100], patterns: { rapid: 1, mixed: 1.5, sweep: 1, pingpong: 1.5, choice: 2 }, beats: ['burst', 'choice', 'breather'], density: [1.0, 1.8] },
    { name: 'Advanced', fromMs: 40_000, minTargets: 2, maxTargets: 5, maxCoverage: 0.5, spawnIntervalMs: [450, 900], patterns: { rapid: 1.5, mixed: 1.5, sweep: 1, pingpong: 1.5, choice: 2 }, beats: ['burst', 'choice', 'breather'], density: [1.3, 2.3] },
  ],
  pacing: {
    beats: {
      // Steady rhythm. Neutral: it leaves the stage's rules exactly as written.
      flow: { durationMs: [5000, 9000], intervalScale: 1, minTargetsShift: 0, maxTargetsShift: 0, patternBias: {}, next: { burst: 1, choice: 1.5, breather: 0.5 } },
      // Rapid interaction: quick spawns, short hops, a fuller dial.
      burst: { durationMs: [3000, 5000], intervalScale: 0.65, minTargetsShift: 1, maxTargetsShift: 0, patternBias: { rapid: 3, pingpong: 2, sweep: 0.25, choice: 0.5 }, next: { breather: 1.5, flow: 1 } },
      // Strategic choice: targets that make the order of play matter.
      choice: { durationMs: [4000, 7000], intervalScale: 0.85, minTargetsShift: 1, maxTargetsShift: 0, patternBias: { choice: 4, rapid: 0.5 }, next: { flow: 1.5, burst: 0.5, breather: 0.5 } },
      // Lower-density transition: slower spawns, long sweeps, one target fewer.
      breather: { durationMs: [2500, 4000], intervalScale: 1.5, minTargetsShift: -1, maxTargetsShift: -1, patternBias: { sweep: 2, mixed: 1.5, rapid: 0.5, choice: 0.25 }, next: { flow: 1.5, choice: 1, burst: 0.5 } },
    },
  },
  density: { enabled: true, smoothingMs: 1500, fillIntervalScale: 0.75, minDwellMs: 1000 },
  prediction: { lookaheadDepth: 3, beamWidth: 6, maxEvaluations: 4000, minWindowMs: 40, minReactionMs: 120 },
  input: { latencyOffsetMs: 0, debounceMs: 20 },
};

export type ConfigOverrides = {
  core?: Partial<CoreConfig>;
  precision?: Partial<PrecisionConfig>;
  closeCall?: Partial<CloseCallConfig>;
  generation?: Partial<GenerationConfig>;
  phases?: PhaseConfig[];
  pacing?: { beats?: Partial<Record<BeatName, BeatConfig>> };
  density?: Partial<DensityConfig>;
  prediction?: Partial<PredictionConfig>;
  input?: Partial<InputConfig>;
};

export const BEAT_NAMES: readonly BeatName[] = ['flow', 'burst', 'choice', 'breather'];

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

export function validateConfig(c: GameConfig): string[] {
  const e: string[] = [];
  const { core, precision: p, generation: g } = c;
  const pos = (v: number, name: string) => {
    if (!Number.isFinite(v) || v <= 0) e.push(`${name} must be a positive number`);
  };
  const nonNeg = (v: number, name: string) => {
    if (!Number.isFinite(v) || v < 0) e.push(`${name} must be zero or more`);
  };
  pos(core.normalSpeed, 'Normal speed');
  pos(core.boostedSpeed, 'Boosted speed');
  if (core.boostedSpeed <= core.normalSpeed) e.push('Boosted speed must be greater than normal speed');
  pos(core.startTimeMs, 'Starting time');
  for (const [w, name] of [[core.yellowWidth, 'Yellow width'], [core.blueWidth, 'Blue width']] as const) {
    pos(w, name);
    if (w > 120) e.push(`${name} cannot exceed 120 degrees`);
    if (w <= core.expireWidth) e.push(`${name} must be greater than the expiry width`);
  }
  nonNeg(core.shrinkRate, 'Shrink rate');
  if (core.shrinkRate >= core.normalSpeed) e.push('Shrink rate must be far below the needle speed');
  nonNeg(core.expireWidth, 'Expiry width');
  nonNeg(core.missCooldownMs, 'Miss cooldown');
  nonNeg(core.missCrawlMs, 'Miss crawl time');
  nonNeg(core.missCrawlLostMs, 'Travel lost in the miss crawl');
  // Inputs are locked for the whole crawl, so nothing can be hit, and no boost can be wasted, while the needle is slow.
  if (core.missCrawlMs > core.missCooldownMs) e.push('The miss crawl cannot last longer than the miss cooldown');
  if (core.missCrawlLostMs > core.missCrawlMs) e.push('The miss crawl cannot lose more travel than its own length');
  nonNeg(core.yellowPoints, 'Yellow points');
  nonNeg(core.bluePoints, 'Blue points');
  nonNeg(core.blueTimeMs, 'Blue time bonus');
  nonNeg(core.maxRemainingMs, 'Time bank cap');
  nonNeg(core.maxSessionMs, 'Session limit');
  if (core.maxSessionMs > 0 && core.maxSessionMs < core.startTimeMs) e.push('Session limit cannot be shorter than the starting time');
  if (!(p.perfectThreshold > 0 && p.perfectThreshold <= p.greatThreshold && p.greatThreshold <= 1))
    e.push('Precision thresholds must satisfy 0 < perfect <= great <= 1');
  if (!(c.closeCall.hairMs >= 0 && c.closeCall.closeMs >= c.closeCall.hairMs)) e.push('Close-call thresholds must satisfy 0 <= hair <= close');
  if (!Number.isInteger(g.candidateCount) || g.candidateCount < 1) e.push('Candidate count must be at least 1');
  if (!Number.isInteger(g.blueBagSize) || g.blueBagSize < 1 || g.blueBagCount < 0 || g.blueBagCount > g.blueBagSize)
    e.push('Blue bag settings are invalid');
  pos(g.temperature, 'Selection temperature');
  pos(g.deferRetryMs, 'Defer retry delay');
  pos(g.minSpawnGapMs, 'Minimum spawn gap');
  if (!c.phases.length || c.phases[0].fromMs !== 0) e.push('The first phase must start at 0');
  c.phases.forEach((ph, i) => {
    if (i > 0 && ph.fromMs <= c.phases[i - 1].fromMs) e.push('Phases must start in increasing order');
    if (ph.minTargets < 0 || ph.maxTargets < 1 || ph.maxTargets < ph.minTargets || ph.maxTargets > 12) e.push(`Phase ${ph.name}: invalid population limits`);
    if (!(ph.maxCoverage > 0 && ph.maxCoverage <= 0.9)) e.push(`Phase ${ph.name}: coverage ceiling must be between 0 and 0.9`);
    if (ph.spawnIntervalMs[0] <= 0 || ph.spawnIntervalMs[1] < ph.spawnIntervalMs[0]) e.push(`Phase ${ph.name}: invalid spawn interval`);
    const names = Object.keys(ph.patterns) as PatternName[];
    if (!names.some((n) => (ph.patterns[n] ?? 0) > 0 && g.patterns[n])) e.push(`Phase ${ph.name}: needs at least one pattern`);
    if (ph.beats?.some((b) => !BEAT_NAMES.includes(b))) e.push(`Phase ${ph.name}: unknown beat`);
    if (ph.density && !(ph.density[0] >= 0 && ph.density[1] > ph.density[0])) e.push(`Phase ${ph.name}: the density band must rise from low to high`);
  });
  for (const name of BEAT_NAMES) {
    const b = c.pacing.beats[name];
    if (!b) {
      e.push(`Beat ${name} is missing`);
      continue;
    }
    if (!(b.durationMs[0] > 0 && b.durationMs[1] >= b.durationMs[0])) e.push(`Beat ${name}: invalid duration`);
    pos(b.intervalScale, `Beat ${name} interval scale`);
    if (!Number.isInteger(b.minTargetsShift) || !Number.isInteger(b.maxTargetsShift) || b.maxTargetsShift > 0)
      e.push(`Beat ${name}: population shifts must be whole numbers and cannot raise the ceiling`);
    if (Object.keys(b.next).some((n) => !BEAT_NAMES.includes(n as BeatName))) e.push(`Beat ${name}: unknown transition`);
  }
  pos(c.density.smoothingMs, 'Density smoothing time');
  if (!(c.density.fillIntervalScale > 0 && c.density.fillIntervalScale <= 1)) e.push('Density fill scale must be between 0 and 1');
  nonNeg(c.density.minDwellMs, 'Density dwell time');
  const pr = c.prediction;
  if (!Number.isInteger(pr.lookaheadDepth) || pr.lookaheadDepth < 1 || pr.lookaheadDepth > 4) e.push('Lookahead depth must be 1 to 4');
  if (!Number.isInteger(pr.beamWidth) || pr.beamWidth < 1) e.push('Beam width must be at least 1');
  if (!Number.isInteger(pr.maxEvaluations) || pr.maxEvaluations < 1) e.push('Lookahead budget must be at least 1');
  nonNeg(pr.minWindowMs, 'Lookahead minimum window');
  nonNeg(pr.minReactionMs, 'Lookahead reaction time');
  return e;
}

/** Merge overrides onto the defaults, validate, and return an immutable snapshot. */
export function createConfig(o: ConfigOverrides = {}): GameConfig {
  const merged: GameConfig = structuredClone({
    version: CONFIG_VERSION,
    core: { ...DEFAULT_CONFIG.core, ...o.core },
    precision: { ...DEFAULT_CONFIG.precision, ...o.precision },
    closeCall: { ...DEFAULT_CONFIG.closeCall, ...o.closeCall },
    generation: { ...DEFAULT_CONFIG.generation, ...o.generation },
    phases: o.phases ?? DEFAULT_CONFIG.phases,
    pacing: { beats: { ...DEFAULT_CONFIG.pacing.beats, ...o.pacing?.beats } },
    density: { ...DEFAULT_CONFIG.density, ...o.density },
    prediction: { ...DEFAULT_CONFIG.prediction, ...o.prediction },
    input: { ...DEFAULT_CONFIG.input, ...o.input },
  });
  const errors = validateConfig(merged);
  if (errors.length) throw new Error(`Invalid configuration: ${errors.join('; ')}`);
  return deepFreeze(merged);
}

export function phaseIndexAt(config: GameConfig, t: number): number {
  let i = 0;
  while (i + 1 < config.phases.length && config.phases[i + 1].fromMs <= t) i++;
  return i;
}
