/**
 * Spatial occupancy on the dial: a sorted list of merged circular intervals.
 * With at most a dozen targets this is O(n log n) per query and needs nothing fancier.
 */
import { norm360 } from './angles';

export interface Arc {
  center: number;
  half: number; // half-width in degrees
}
export type Segment = [start: number, end: number]; // within [0, 360], start < end

/** Union of arcs as sorted, non-overlapping segments on [0, 360]. */
export function union(arcs: readonly Arc[]): Segment[] {
  const raw: Segment[] = [];
  for (const a of arcs) {
    if (a.half <= 0) continue;
    if (a.half >= 180) return [[0, 360]];
    const start = norm360(a.center - a.half);
    const end = start + a.half * 2;
    if (end > 360) raw.push([start, 360], [0, end - 360]);
    else raw.push([start, end]);
  }
  raw.sort((x, y) => x[0] - y[0]);
  const merged: Segment[] = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && seg[0] <= last[1]) last[1] = Math.max(last[1], seg[1]);
    else merged.push([seg[0], seg[1]]);
  }
  return merged;
}

/** Degrees of the dial covered by the union of the arcs. */
export function coveredDegrees(arcs: readonly Arc[]): number {
  return union(arcs).reduce((sum, [s, e]) => sum + (e - s), 0);
}

/** The parts of [0, 360] not covered by any arc. */
export function freeSegments(blocked: readonly Arc[]): Segment[] {
  const free: Segment[] = [];
  let cursor = 0;
  for (const [s, e] of union(blocked)) {
    if (s > cursor) free.push([cursor, s]);
    cursor = e;
  }
  if (cursor < 360) free.push([cursor, 360]);
  return free;
}

export function totalLength(segments: readonly Segment[]): number {
  return segments.reduce((sum, [s, e]) => sum + (e - s), 0);
}

/** Map u in [0, 1) to an angle spread uniformly over the segments. */
export function pointAt(segments: readonly Segment[], u: number): number {
  let remaining = u * totalLength(segments);
  for (const [s, e] of segments) {
    if (remaining < e - s) return norm360(s + remaining);
    remaining -= e - s;
  }
  const last = segments[segments.length - 1];
  return norm360(last[1]);
}
