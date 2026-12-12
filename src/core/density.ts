/**
 * DensityController.
 *
 * Density is not the number of targets: five slivers about to vanish are not five
 * opportunities. measureDensity() describes the dial as the player can actually use it,
 * and the controller keeps a smoothed estimate of that and switches the spawn scheduler
 * between two policies, with hysteresis so it cannot flip back and forth.
 *
 * The controller reads the playfield only. It never sees accuracy, score or any skill
 * estimate, it applies the same rule to every player, and all it can change is how soon
 * the next spawn is attempted, inside the stage's own ceilings.
 */
import type { Direction } from './angles';
import type { CoreConfig, DensityConfig } from './config';
import { arrival, launch, type NeedleNow, type ShrinkingTarget } from './lookahead';
import { coveredDegrees, freeSegments } from './occupancy';
import { widthAt, type TargetType } from './targets';

export interface DensityMetrics {
  population: number;
  blue: number;
  coverage: number; // fraction of the dial covered by the union of the targets
  freeDegrees: number;
  largestGap: number; // deg; the widest empty stretch of the dial
  evenness: number; // 1 = targets equally spaced round the dial, 0 = all in one place
  /** Targets the needle can still reach at normal speed, carrying on in its current direction. */
  reachable: number;
  reachableBoosted: number;
  /** Targets reachable at normal speed if the needle turned round now (it turns on a hit). */
  afterReversal: number;
  /**
   * Live opportunities in fresh-target equivalents: each target counts by the share of a
   * fresh target's hit window it will still offer when the needle gets there, 0 if it
   * will be gone first.
   */
  effective: number;
  meanAgeMs: number;
  meanRemainingMs: number;
}

export function measureDensity(
  targets: readonly (ShrinkingTarget & { type: TargetType })[],
  needle: NeedleNow,
  core: CoreConfig,
  deadline = Infinity,
): DensityMetrics {
  const { t } = needle;
  const arcs = targets.map((x) => ({ center: x.center, half: widthAt(x, t) / 2 }));
  const covered = coveredDegrees(arcs);
  const back: Direction = needle.dir === 1 ? -1 : 1;
  // A crawling needle is measured from where it gets back up to speed.
  const atNormal = launch(needle, core.normalSpeed);
  const atBoost = launch(needle, core.boostedSpeed);
  let reachable = 0;
  let reachableBoosted = 0;
  let afterReversal = 0;
  let effective = 0;
  let age = 0;
  let remaining = 0;
  for (const x of targets) {
    const normal = arrival(x, atNormal.angle, needle.dir, core.normalSpeed, atNormal.t, deadline);
    if (normal.reachable) {
      reachable++;
      const fresh = (x.initialWidth / core.normalSpeed) * 1000;
      effective += Math.min(1, normal.windowMs / fresh);
    }
    if (arrival(x, atBoost.angle, needle.dir, core.boostedSpeed, atBoost.t, deadline).reachable) reachableBoosted++;
    if (arrival(x, atNormal.angle, back, core.normalSpeed, atNormal.t, deadline).reachable) afterReversal++;
    age += t - x.spawnTime;
    remaining += Math.min(x.expireTime, deadline) - t;
  }
  const n = targets.length;
  return {
    population: n,
    blue: targets.filter((x) => x.type === 'blue').length,
    coverage: covered / 360,
    freeDegrees: 360 - covered,
    largestGap: n ? largestGap(arcs) : 360,
    evenness: evenness(targets.map((x) => x.center)),
    reachable,
    reachableBoosted,
    afterReversal,
    effective,
    meanAgeMs: n ? age / n : 0,
    meanRemainingMs: n ? remaining / n : 0,
  };
}

function largestGap(arcs: { center: number; half: number }[]): number {
  const free = freeSegments(arcs);
  if (!free.length) return 0;
  let best = Math.max(...free.map(([s, e]) => e - s));
  // A gap that crosses 0 degrees is stored as two segments.
  const first = free[0];
  const last = free[free.length - 1];
  if (free.length > 1 && first[0] === 0 && last[1] === 360) best = Math.max(best, first[1] - first[0] + last[1] - last[0]);
  return best;
}

/** How evenly the targets are spread: 1 = equally spaced, 0 = all in one place. */
export function evenness(centers: readonly number[]): number {
  if (centers.length < 2) return 1;
  const ideal = 360 / centers.length;
  const sorted = [...centers].sort((a, b) => a - b);
  let off = 0;
  for (let i = 0; i < sorted.length; i++) {
    const next = sorted[(i + 1) % sorted.length];
    const gap = i + 1 < sorted.length ? next - sorted[i] : 360 - sorted[i] + next;
    off += Math.abs(gap - ideal);
  }
  // The worst case (all together) is off by 2 x (360 - ideal).
  return 1 - off / (2 * (360 - ideal));
}

export type DensityPolicy = 'off' | 'fill' | 'hold';

export class DensityController {
  /** Exponentially smoothed `effective` density. */
  smoothed = 0;
  policy: DensityPolicy = 'off';
  private lastSample = 0;
  private since = 0;
  private primed = false;

  constructor(private readonly config: DensityConfig) {}

  /** Feed one measurement taken at game time t. Only called at game events, never per frame. */
  sample(t: number, effective: number): void {
    if (!this.primed) {
      this.smoothed = effective;
      this.primed = true;
    } else {
      const k = 1 - Math.exp(-Math.max(0, t - this.lastSample) / this.config.smoothingMs);
      this.smoothed += k * (effective - this.smoothed);
    }
    this.lastSample = t;
  }

  /**
   * Choose the policy for the stage's density band. Returns true when the policy changed.
   * Hysteresis: `fill` starts only below the low mark and ends only above the high mark,
   * and a policy is kept for at least minDwellMs.
   */
  decide(t: number, band: readonly [number, number] | undefined): boolean {
    const before = this.policy;
    if (!band) {
      this.policy = 'off';
    } else if (this.policy === 'off') {
      this.policy = 'hold';
      this.since = t;
    } else if (t - this.since >= this.config.minDwellMs) {
      if (this.policy === 'hold' && this.smoothed < band[0]) this.policy = 'fill';
      else if (this.policy === 'fill' && this.smoothed > band[1]) this.policy = 'hold';
      if (this.policy !== before) this.since = t;
    }
    return this.policy !== before;
  }

  /** Multiplier for the spawn interval under the current policy. */
  get intervalScale(): number {
    return this.policy === 'fill' ? this.config.fillIntervalScale : 1;
  }
}
