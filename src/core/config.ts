/**
 * GameConfiguration — the single home for every tunable value.
 * Units: degrees, degrees/second, milliseconds.
 * A deep-frozen snapshot is taken when a round begins; nothing can change it mid-round.
 */

export const CONFIG_VERSION = '1.0.0';
export const GAME_VERSION = '0.1.0';

export interface CoreConfig {
  normalSpeed: number; // deg/s
  boostedSpeed: number; // deg/s
  startTimeMs: number;
  initialWidth: number; // deg
  minWidth: number; // deg
  shrinkRate: number; // deg per second of elapsed gameplay
  missCooldownMs: number;
  yellowPoints: number;
  bluePoints: number;
  blueTimeMs: number;
}

/** Optional module: grades a hit by how close it was to the target centre. */
export interface PrecisionConfig {
  enabled: boolean;
  perfectThreshold: number; // normalized error (0 = centre, 1 = edge)
  greatThreshold: number;
  perfectBonus: number;
  greatBonus: number;
}

export interface GenerationConfig {
  simultaneousTargets: number;
  minSpawnDistance: number; // deg of travel from needle to target centre
  maxSpawnDistance: number;
  minPreparationMs: number; // minimum time before the needle can reach the target, even boosted
  minTargetGap: number; // deg of clear space between target edges
  minDistanceVariation: number; // deg; consecutive travel distances should differ by at least this
  candidateAttempts: number;
  blueBagSize: number; // shuffle bag: blueBagCount blues in every blueBagSize targets
  blueBagCount: number;
}

export interface InputConfig {
  latencyOffsetMs: number; // subtracted from input timestamps (hardware calibration)
  debounceMs: number; // repeated primary presses closer than this are ignored
}

export interface GameConfig {
  version: string;
  core: CoreConfig;
  precision: PrecisionConfig;
  generation: GenerationConfig;
  input: InputConfig;
}

/** Provisional defaults — to be tuned with playtesting and simulation (Milestone 5). */
export const DEFAULT_CONFIG: GameConfig = {
  version: CONFIG_VERSION,
  core: {
    normalSpeed: 180,
    boostedSpeed: 360,
    startTimeMs: 30_000,
    initialWidth: 40,
    minWidth: 12,
    shrinkRate: 0.5,
    missCooldownMs: 600,
    yellowPoints: 10,
    bluePoints: 10,
    blueTimeMs: 2_000,
  },
  precision: {
    enabled: true,
    perfectThreshold: 0.25,
    greatThreshold: 0.6,
    perfectBonus: 5,
    greatBonus: 2,
  },
  generation: {
    simultaneousTargets: 1,
    minSpawnDistance: 60,
    maxSpawnDistance: 300,
    minPreparationMs: 120,
    minTargetGap: 10,
    minDistanceVariation: 25,
    candidateAttempts: 24,
    blueBagSize: 5,
    blueBagCount: 1,
  },
  input: {
    latencyOffsetMs: 0,
    debounceMs: 20,
  },
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

export function validateConfig(c: GameConfig): string[] {
  const e: string[] = [];
  const { core, precision: p, generation: g, input } = c;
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
  pos(core.initialWidth, 'Initial target width');
  pos(core.minWidth, 'Minimum target width');
  if (core.minWidth > core.initialWidth) e.push('Minimum width cannot exceed initial width');
  if (core.initialWidth > 120) e.push('Initial target width cannot exceed 120 degrees');
  nonNeg(core.shrinkRate, 'Shrink rate');
  nonNeg(core.missCooldownMs, 'Miss cooldown');
  nonNeg(core.yellowPoints, 'Yellow points');
  nonNeg(core.bluePoints, 'Blue points');
  nonNeg(core.blueTimeMs, 'Blue time bonus');
  if (!(p.perfectThreshold > 0 && p.perfectThreshold <= p.greatThreshold && p.greatThreshold <= 1))
    e.push('Precision thresholds must satisfy 0 < perfect <= great <= 1');
  if (!Number.isInteger(g.simultaneousTargets) || g.simultaneousTargets < 1 || g.simultaneousTargets > 4)
    e.push('Simultaneous targets must be 1-4');
  if (g.minSpawnDistance <= core.initialWidth / 2)
    e.push('Minimum spawn distance must exceed half the initial width (no spawning under the needle)');
  if (g.maxSpawnDistance < g.minSpawnDistance || g.maxSpawnDistance > 360 - core.initialWidth)
    e.push('Maximum spawn distance must be between the minimum and 360 minus the initial width');
  if (!Number.isInteger(g.blueBagSize) || g.blueBagCount < 0 || g.blueBagCount > g.blueBagSize)
    e.push('Blue bag settings are invalid');
  nonNeg(input.debounceMs, 'Debounce');
  return e;
}

/** Merge overrides onto the defaults, validate, and return an immutable snapshot. */
export function createConfig(overrides: DeepPartial<GameConfig> = {}): GameConfig {
  const merged: GameConfig = {
    version: CONFIG_VERSION,
    core: { ...DEFAULT_CONFIG.core, ...overrides.core },
    precision: { ...DEFAULT_CONFIG.precision, ...overrides.precision },
    generation: { ...DEFAULT_CONFIG.generation, ...overrides.generation },
    input: { ...DEFAULT_CONFIG.input, ...overrides.input },
  };
  const errors = validateConfig(merged);
  if (errors.length) throw new Error(`Invalid configuration: ${errors.join('; ')}`);
  return deepFreeze(merged);
}
