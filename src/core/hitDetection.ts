/** HitDetectionEngine — pure circular geometry evaluated at the input timestamp. */
import { signedDelta, type Direction } from './angles';
import type { PrecisionConfig } from './config';

export type TargetType = 'yellow' | 'blue';
export type Grade = 'good' | 'great' | 'perfect';

export interface Target {
  readonly id: number;
  readonly type: TargetType;
  readonly center: number; // deg; never changes after spawn
  readonly spawnTime: number; // ms
  readonly spawnDistance: number; // deg of travel from the needle at spawn
}

export interface HitEvaluation {
  target: Target;
  /** Signed offset from the target centre along the direction of travel: negative = early, positive = late. */
  angularError: number;
  /** |angularError| / half width. 0 = centre, 1 = edge, > 1 = outside. */
  normalizedError: number;
}

export function evaluate(target: Target, angle: number, dir: Direction, width: number): HitEvaluation {
  const angularError = signedDelta(target.center, angle) * dir;
  return { target, angularError, normalizedError: Math.abs(angularError) / (width / 2) };
}

/**
 * The target the needle is over, or the nearest one when it is over none.
 * Ties resolve deterministically: smallest normalized error, then lowest id.
 * The edge is inclusive (normalizedError <= 1 is a hit).
 */
export function resolvePress(
  targets: readonly Target[],
  angle: number,
  dir: Direction,
  width: number,
): { hit: boolean; nearest: HitEvaluation | null } {
  let best: HitEvaluation | null = null;
  for (const t of targets) {
    const ev = evaluate(t, angle, dir, width);
    if (
      !best ||
      ev.normalizedError < best.normalizedError ||
      (ev.normalizedError === best.normalizedError && t.id < best.target.id)
    ) {
      best = ev;
    }
  }
  return { hit: !!best && best.normalizedError <= 1, nearest: best };
}

export function grade(normalizedError: number, p: PrecisionConfig): Grade {
  if (!p.enabled) return 'good';
  if (normalizedError <= p.perfectThreshold) return 'perfect';
  if (normalizedError <= p.greatThreshold) return 'great';
  return 'good';
}

/** Effective hit window in ms for a target of `width` degrees crossed at `speed` deg/s. */
export function hitWindowMs(width: number, speed: number): number {
  return (width / speed) * 1000;
}
