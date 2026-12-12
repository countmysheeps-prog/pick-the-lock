/**
 * NeedleController — analytical needle motion.
 * The angle is a pure function of time between events; it is never integrated per frame,
 * so the frame rate cannot affect where the needle is.
 *
 * Miss crawl (optional, core.missCrawlMs > 0): after a miss the needle stops dead, then
 * creeps back up to speed. It is modelled as a slowed "travel clock" rather than a changed
 * speed, so the angle stays a closed-form function of time and no extra event is needed
 * when the crawl ends.
 */
import { norm360, type Direction } from './angles';
import type { CoreConfig } from './config';

export interface NeedleState {
  readonly angle0: number; // angle at t0
  readonly t0: number; // ms
  readonly dir: Direction;
  readonly boosted: boolean;
  /** When the miss crawl affecting this segment began, or null. */
  readonly crawlStart: number | null;
}

/** A needle that is still crawling: where its slow stretch ends. */
export interface Slowdown {
  until: number; // ms; full speed returns here
  /** Ground still to cover before then, as milliseconds of full-speed travel. */
  travelMs: number;
}

/**
 * Shape of the crawl, fitted to the needle's position in every frame of the four misses
 * in the reference footage (the fit is within half a degree): the needle stands still for
 * the first fifth of the crawl, then its distance grows as (time since it moved off)^1.5,
 * which takes it to about a quarter of full speed, and full speed snaps back at the end.
 */
export const CRAWL_HOLD = 0.2;
export const CRAWL_POWER = 1.5;

/** Share of the crawl's distance covered after a fraction u of its duration. */
export function crawlProgress(u: number): number {
  if (u <= CRAWL_HOLD) return 0;
  if (u >= 1) return 1;
  return Math.pow((u - CRAWL_HOLD) / (1 - CRAWL_HOLD), CRAWL_POWER);
}

/**
 * The travel clock for a crawl that began at `start`: needle distance is
 * speed x (clock(t) - clock(t0)). It runs with real time except during the crawl,
 * where it advances only (missCrawlMs - missCrawlLostMs) in total.
 */
function travelClock(t: number, start: number, core: CoreConfig): number {
  const since = t - start;
  if (since <= 0) return t;
  if (since >= core.missCrawlMs) return t - core.missCrawlLostMs;
  return start + (core.missCrawlMs - core.missCrawlLostMs) * crawlProgress(since / core.missCrawlMs);
}

/** Milliseconds of full-speed travel the needle makes between the start of its segment and t. */
function travelMs(n: NeedleState, t: number, core: CoreConfig): number {
  if (n.crawlStart === null) return t - n.t0;
  return travelClock(t, n.crawlStart, core) - travelClock(n.t0, n.crawlStart, core);
}

export function needleSpeed(n: NeedleState, core: CoreConfig): number {
  return n.boosted ? core.boostedSpeed : core.normalSpeed;
}

export function needleAngle(n: NeedleState, t: number, core: CoreConfig): number {
  return norm360(n.angle0 + (n.dir * needleSpeed(n, core) * travelMs(n, t, core)) / 1000);
}

/** The rest of the crawl as seen from time t, or null when the needle is at full speed. */
export function slowdown(n: NeedleState, t: number, core: CoreConfig): Slowdown | null {
  if (n.crawlStart === null) return null;
  const until = n.crawlStart + core.missCrawlMs;
  if (t >= until) return null;
  return { until, travelMs: travelClock(until, n.crawlStart, core) - travelClock(t, n.crawlStart, core) };
}

/**
 * Start a new motion segment at time t, keeping the angle continuous.
 * `crawl: true` begins a miss crawl at t; otherwise a crawl in progress carries on.
 */
export function rebase(
  n: NeedleState,
  t: number,
  core: CoreConfig,
  change: { dir?: Direction; boosted?: boolean; crawl?: boolean },
): NeedleState {
  const crawling = n.crawlStart !== null && t < n.crawlStart + core.missCrawlMs;
  return {
    angle0: needleAngle(n, t, core),
    t0: t,
    dir: change.dir ?? n.dir,
    boosted: change.boosted ?? n.boosted,
    crawlStart: change.crawl && core.missCrawlMs > 0 ? t : crawling ? n.crawlStart : null,
  };
}
