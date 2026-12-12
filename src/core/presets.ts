/**
 * Presets — named starting points for the configuration.
 * A preset is only a set of overrides for createConfig(): the engine, its rules and its
 * determinism are identical for all of them. Core values can still be edited on top.
 */
import {
  createConfig,
  DEFAULT_CONFIG,
  type ConfigOverrides,
  type CoreConfig,
  type GameConfig,
  type PatternConfig,
  type PatternName,
  type PhaseConfig,
} from './config';

export type PresetId = 'v2' | 'reference';

export interface Preset {
  id: PresetId;
  label: string;
  summary: string; // one line for the menu
  overrides: ConfigOverrides;
}

/**
 * Measured from the reference footage: one complete 108 s run filmed at 30 fps,
 * 220 targets, 148 hits, every hit cross-checked against the on-screen score and timer.
 * See docs/ARCHITECTURE.md ("Reference footage") for how each number was obtained.
 */
export const REFERENCE = {
  needleSpeed: 127.5, // deg/s; one constant speed for the whole run (2.8 s per lap)
  targetWidth: 22.7, // deg at spawn, the same for both colours
  shrinkRate: 5.95, // deg/s, so a target is gone 3.8 s after it appears
  startTimeMs: 30_000,
  blueTimeMs: 1_500,
  pointsPerHit: 1_000, // flat: no bonus for colour, size, precision or streak
  missStallMs: 700, // after a miss the needle is red and slow for this long ...
  missLostMs: 600, // ... and ends up this much travel behind: it covers 0.1 s of ground in 0.7 s
  maxTargets: 6, // never more than six on the dial
  blueBag: [3, 10] as const, // 67 of 219 spawns were blue (31%)
  spawnIntervalStartMs: 1_500, // gap between spawns at the start of a round ...
  spawnIntervalSlopeMs: 32.3, // ... shrinking by this much per second of play (zero at ~46 s)
  refillDelayMs: 30, // once the gap has reached zero a hit is replaced within 1-2 frames
} as const;

/** The measured linear ramp, expressed as short constant-interval phases. */
const RAMP_STEP_MS = 2_000;

function referencePhases(): PhaseConfig[] {
  const r = REFERENCE;
  const common = { maxTargets: r.maxTargets, maxCoverage: 0.9, patterns: { mixed: 1 } };
  const phases: PhaseConfig[] = [];
  for (let fromMs = 0; ; fromMs += RAMP_STEP_MS) {
    const interval = Math.round(r.spawnIntervalStartMs - (r.spawnIntervalSlopeMs * (fromMs + RAMP_STEP_MS / 2)) / 1000);
    if (interval < r.refillDelayMs) {
      // From here the dial is simply kept full: a freed slot is refilled at once, so the
      // spawn timer itself is set longer than a target's life and never drives a spawn.
      phases.push({ ...common, name: 'Full dial', fromMs, minTargets: r.maxTargets, spawnIntervalMs: [5_000, 5_000] });
      return phases;
    }
    // minTargets 0: an empty dial waits for the timer, as it does in the footage.
    phases.push({ ...common, name: `Spawn every ${(interval / 1000).toFixed(2)} s`, fromMs, minTargets: 0, spawnIntervalMs: [interval, interval] });
  }
}

/** The footage shows no placement preference, so every scoring weight is zero. */
const NO_PREFERENCE = { pacing: 0, variety: 0, spread: 0, strategic: 0, boost: 0, repetition: 0, congestion: 0 };

/** Patterns must not stretch or squeeze the measured spawn rhythm. */
function unscaledPatterns(): Record<PatternName, PatternConfig> {
  const out = {} as Record<PatternName, PatternConfig>;
  for (const name of Object.keys(DEFAULT_CONFIG.generation.patterns) as PatternName[]) {
    out[name] = { ...DEFAULT_CONFIG.generation.patterns[name], intervalScale: 1 };
  }
  return out;
}

export const PRESETS: readonly Preset[] = [
  {
    id: 'v2',
    label: 'V2 default',
    summary: 'Wide targets, a fast needle, and a director that places targets in readable patterns.',
    overrides: {},
  },
  {
    id: 'reference',
    label: 'Reference footage',
    summary: 'Every value as measured from the footage: slower needle, small targets, up to six at once, placed at random.',
    overrides: {
      core: {
        normalSpeed: REFERENCE.needleSpeed,
        boostedSpeed: REFERENCE.needleSpeed * 2, // boost is never used in the footage; this keeps V2's 2x ratio
        startTimeMs: REFERENCE.startTimeMs,
        yellowWidth: REFERENCE.targetWidth,
        blueWidth: REFERENCE.targetWidth,
        shrinkRate: REFERENCE.shrinkRate,
        expireWidth: 0,
        missCooldownMs: REFERENCE.missStallMs,
        missCrawlMs: REFERENCE.missStallMs,
        missCrawlLostMs: REFERENCE.missLostMs,
        yellowPoints: REFERENCE.pointsPerHit,
        bluePoints: REFERENCE.pointsPerHit,
        blueTimeMs: REFERENCE.blueTimeMs,
      },
      generation: {
        // Placement in the footage is uniform: targets may sit flush against each other and
        // appear right next to the needle, but never overlap an existing target.
        minSeparation: 0,
        minPreparationMs: 0,
        rearClearance: 0,
        minArrivalWindowMs: 0,
        weights: NO_PREFERENCE,
        patterns: unscaledPatterns(),
        blueBagCount: REFERENCE.blueBag[0],
        blueBagSize: REFERENCE.blueBag[1],
        refillDelayMs: REFERENCE.refillDelayMs,
        minSpawnGapMs: REFERENCE.refillDelayMs,
        deferRetryMs: 50,
      },
      phases: referencePhases(),
    },
  },
];

export const DEFAULT_PRESET: PresetId = 'v2';

/** Unknown ids fall back to the default preset. */
export function presetById(id: string | null | undefined): Preset {
  return PRESETS.find((p) => p.id === id) ?? PRESETS[0];
}

/** The core values a preset starts from. */
export function presetCore(id: PresetId): CoreConfig {
  return { ...DEFAULT_CONFIG.core, ...presetById(id).overrides.core };
}

/** A frozen config for a preset, with optional core edits and module switches applied on top. */
export function presetConfig(
  id: PresetId,
  core: Partial<CoreConfig> = {},
  extra: Pick<ConfigOverrides, 'density' | 'closeCall'> = {},
): GameConfig {
  const { overrides } = presetById(id);
  return createConfig({
    ...overrides,
    core: { ...overrides.core, ...core },
    density: { ...overrides.density, ...extra.density },
    closeCall: { ...overrides.closeCall, ...extra.closeCall },
  });
}
