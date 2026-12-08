/**
 * PredictiveLookaheadEngine (single-step) — exact arrival of the needle at a shrinking target.
 *
 * The needle travels at constant speed v; each edge of the target moves toward its
 * centre at r/2 (r = shrink rate). Both are linear, so entry and exit are closed-form.
 */
import { directedDistance, type Direction } from './angles';

export interface ShrinkingTarget {
  center: number;
  spawnTime: number;
  initialWidth: number;
  shrinkRate: number; // deg/s
  expireTime: number; // ms
}

export interface Arrival {
  reachable: boolean; // the needle overlaps the target before it expires and before `deadline`
  entryTime: number; // ms; when the needle first overlaps (NaN if unreachable)
  exitTime: number; // ms; when the overlap ends (passes the far edge, or the target expires)
  windowMs: number; // exitTime - entryTime
  widthAtEntry: number; // deg
  marginMs: number; // expireTime - entryTime: positive = comfortable, small = demanding
}

const UNREACHABLE: Arrival = { reachable: false, entryTime: NaN, exitTime: NaN, windowMs: 0, widthAtEntry: 0, marginMs: -Infinity };

/**
 * When will a needle at `angle`, moving in `dir` at `speed` deg/s from time `t`, overlap the target?
 * Evaluates the real shrinking boundaries, not just the centre. O(1).
 */
export function arrival(
  target: ShrinkingTarget,
  angle: number,
  dir: Direction,
  speed: number,
  t: number,
  deadline = Infinity,
): Arrival {
  const end = Math.min(target.expireTime, deadline);
  if (t >= end) return UNREACHABLE;
  const r = target.shrinkRate;
  const age = Math.max(0, t - target.spawnTime) / 1000;
  const half0 = Math.max(0, target.initialWidth - age * r) / 2;
  const d = directedDistance(angle, target.center, dir); // to the centre, [0, 360)

  let entrySec: number;
  let distToFarEdge: number;
  if (d <= half0) {
    // Already inside, before the centre.
    entrySec = 0;
    distToFarEdge = d + half0;
  } else if (d >= 360 - half0) {
    // Already inside, past the centre.
    entrySec = 0;
    distToFarEdge = half0 - (360 - d);
  } else {
    // v·τ = (d − half0) + (r/2)·τ  — the near edge retreats as the target shrinks.
    if (speed <= r / 2) return UNREACHABLE;
    entrySec = (d - half0) / (speed - r / 2);
    distToFarEdge = d + half0;
  }
  const entryTime = t + entrySec * 1000;
  if (entryTime >= end) return UNREACHABLE;
  // v·τ = distToFarEdge − (r/2)·τ  — the far edge approaches.
  const exitTime = Math.min(t + (distToFarEdge / (speed + r / 2)) * 1000, end);
  const widthAtEntry = Math.max(0, target.initialWidth - ((entryTime - target.spawnTime) / 1000) * r);
  return {
    reachable: true,
    entryTime,
    exitTime,
    windowMs: Math.max(0, exitTime - entryTime),
    widthAtEntry,
    marginMs: target.expireTime - entryTime,
  };
}
