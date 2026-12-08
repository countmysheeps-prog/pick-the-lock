/** Circular geometry helpers. All angles in degrees. */

export type Direction = 1 | -1;

/** Wrap to [0, 360). */
export function norm360(a: number): number {
  const r = a % 360;
  return r < 0 ? r + 360 : r;
}

/** Shortest signed rotation from `from` to `to`, in (-180, 180]. */
export function signedDelta(from: number, to: number): number {
  const d = norm360(to - from);
  return d > 180 ? d - 360 : d;
}

/** Degrees the needle must travel in direction `dir` to get from `from` to `to`, in [0, 360). */
export function directedDistance(from: number, to: number, dir: Direction): number {
  return norm360((to - from) * dir);
}

/** Shortest absolute separation between two angles, in [0, 180]. */
export function separation(a: number, b: number): number {
  return Math.abs(signedDelta(a, b));
}
