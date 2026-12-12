/**
 * PredictiveLookaheadEngine.
 *
 * Single step: exact arrival of the needle at a shrinking target (closed form, O(1)).
 * Multi step: a short search over "hit this, reverse, hit that" sequences, used to
 * explain a playfield (developer dashboard, telemetry) and to score strategic placement.
 *
 * Everything here is a pure function of the state it is given. It predicts what is
 * possible, never what a player will do, and it has no say over whether a press hits.
 */
import { directedDistance, norm360, type Direction } from './angles';
import type { CoreConfig, PredictionConfig } from './config';
import type { Slowdown } from './needle';
import { widthAt, type TargetType } from './targets';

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
  centerTime: number; // ms; when the needle is over the centre, within [entryTime, exitTime]
  windowMs: number; // exitTime - entryTime
  widthAtEntry: number; // deg
  marginMs: number; // expireTime - entryTime: positive = comfortable, small = demanding
}

const UNREACHABLE: Arrival = { reachable: false, entryTime: NaN, exitTime: NaN, centerTime: NaN, windowMs: 0, widthAtEntry: 0, marginMs: -Infinity };

/**
 * When will a needle at `angle`, moving in `dir` at `speed` deg/s from time `t`, overlap the target?
 * The needle travels at constant speed v; each edge of the target moves toward its centre at r/2
 * (r = shrink rate). Both are linear, so entry and exit are closed-form. Evaluates the real
 * shrinking boundaries, not just the centre. First crossing only.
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
  let centerSec: number;
  let distToFarEdge: number;
  if (d <= half0) {
    // Already inside, before the centre.
    entrySec = 0;
    centerSec = d / speed;
    distToFarEdge = d + half0;
  } else if (d >= 360 - half0) {
    // Already inside, past the centre.
    entrySec = 0;
    centerSec = 0;
    distToFarEdge = half0 - (360 - d);
  } else {
    // v·τ = (d − half0) + (r/2)·τ  — the near edge retreats as the target shrinks.
    if (speed <= r / 2) return UNREACHABLE;
    entrySec = (d - half0) / (speed - r / 2);
    centerSec = d / speed;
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
    centerTime: Math.min(Math.max(t + centerSec * 1000, entryTime), exitTime),
    windowMs: Math.max(0, exitTime - entryTime),
    widthAtEntry,
    marginMs: target.expireTime - entryTime,
  };
}

// ---------- Reachability of one target ----------

export interface NeedleNow {
  angle: number;
  dir: Direction;
  t: number;
  /** Set while the needle is crawling after a miss (see needle.ts). */
  slow?: Slowdown | null;
}

/**
 * Where constant-speed prediction can start. Normally that is here and now. A crawling
 * needle is predicted from the end of its crawl instead: nothing can be pressed before
 * then, and from there on it moves at full speed again.
 */
export function launch(needle: NeedleNow, speed: number): { angle: number; t: number } {
  const slow = needle.slow;
  if (!slow || needle.t >= slow.until) return needle;
  return { angle: norm360(needle.angle + (needle.dir * speed * slow.travelMs) / 1000), t: slow.until };
}

/**
 * What will become of a target if the player goes for it now.
 *   comfortable   reachable at normal speed with a roomy window
 *   tight         reachable at normal speed, but only a small window is left
 *   boost-only    expires before a normal-speed needle arrives; boosting gets there
 *   reverse-only  out of reach this way round, but reachable if a hit turns the needle first
 *   lost          will expire before the needle can reach it
 */
export type Fate = 'comfortable' | 'tight' | 'boost-only' | 'reverse-only' | 'lost';

export interface Reach {
  normal: Arrival;
  boosted: Arrival;
  reversed: Arrival; // normal speed, if the needle turned round now
  fate: Fate;
}

export interface ReachOptions {
  deadline?: number; // end of the round
  readyAt?: number; // the earliest moment a press is accepted (end of a miss cooldown)
  minWindowMs?: number; // a window shorter than this is not a real opportunity
}

/** Arrival counted from the moment a press is possible again; the needle keeps moving meanwhile. */
function arrivalFrom(target: ShrinkingTarget, needle: NeedleNow, dir: Direction, speed: number, o: ReachOptions): Arrival {
  const from = launch(needle, speed);
  const ready = Math.max(from.t, o.readyAt ?? from.t);
  const angle = norm360(from.angle + (dir * speed * (ready - from.t)) / 1000);
  return arrival(target, angle, dir, speed, ready, o.deadline);
}

export function reach(target: ShrinkingTarget, needle: NeedleNow, core: CoreConfig, o: ReachOptions = {}): Reach {
  const min = o.minWindowMs ?? 0;
  const normal = arrivalFrom(target, needle, needle.dir, core.normalSpeed, o);
  const boosted = arrivalFrom(target, needle, needle.dir, core.boostedSpeed, o);
  const reversed = arrivalFrom(target, needle, needle.dir === 1 ? -1 : 1, core.normalSpeed, o);
  const usable = (a: Arrival, window: number) => a.reachable && a.windowMs >= window;
  const fate: Fate = usable(normal, min)
    ? normal.windowMs >= Math.max(2 * min, 1)
      ? 'comfortable'
      : 'tight'
    : usable(boosted, min / 2)
      ? 'boost-only'
      : usable(reversed, min)
        ? 'reverse-only'
        : 'lost';
  return { normal, boosted, reversed, fate };
}

// ---------- Multi-step prediction ----------

export interface PlayTarget extends ShrinkingTarget {
  id: number;
  type: TargetType;
}

/** One hypothetical successful hit. */
export interface Step {
  id: number;
  type: TargetType;
  boosted: boolean; // speed used on the way there
  time: number; // ms; when the press would land
  angle: number; // needle angle at the press; the needle reverses from here
  windowMs: number; // usable window
  width: number; // target width at the press
}

/**
 * A planned press on `target`, for a needle leaving `angle` at time `from`.
 * The press is placed at the centre where possible, otherwise as early as it can be made.
 * Returns null if the target cannot be hit on this pass with a usable window.
 */
export function plannedHit(
  target: PlayTarget,
  angle: number,
  dir: Direction,
  speed: number,
  boosted: boolean,
  from: number,
  earliest: number,
  deadline: number,
  minWindowMs: number,
): Step | null {
  const a = arrival(target, angle, dir, speed, from, deadline);
  if (!a.reachable) return null;
  const open = Math.max(a.entryTime, earliest);
  const windowMs = a.exitTime - open;
  if (windowMs <= 0 || windowMs < minWindowMs) return null;
  const time = Math.min(Math.max(a.centerTime, open), a.exitTime);
  return {
    id: target.id,
    type: target.type,
    boosted,
    time,
    angle: norm360(angle + (dir * speed * (time - from)) / 1000),
    windowMs,
    width: widthAt(target, time),
  };
}

/** The best sequence of hits that begins with one particular target. */
export interface RouteOption {
  steps: Step[];
  hits: number;
  blue: number;
  endTime: number; // time of the last hit
  /** Every target that some explored sequence starting this way collects (including the first). */
  within: number[];
}

export interface Outlook {
  /** One entry per target that could be the next hit, best first. */
  options: RouteOption[];
  /** Different targets the player could sensibly take next. */
  alternatives: number;
  /** True when the choice of next target changes which targets can still be collected. */
  tradeoff: boolean;
  /** Time lost by taking the second-best start instead of the best, when both collect as many. */
  spreadMs: number;
  /** When the earliest possible hit would land (Infinity if nothing is reachable). */
  firstHitAt: number;
  evaluations: number;
  truncated: boolean; // the computation budget ran out
}

export interface SearchOptions extends PredictionConfig {
  deadline?: number;
  readyAt?: number;
  /** Speeds to consider on each leg. Default: both. */
  speeds?: readonly boolean[];
}

interface Node {
  steps: Step[];
  dir: Direction; // direction after the last hit
  blue: number;
}

/** More hits first, then more blue (time), then finishing sooner. */
function better(a: { steps: Step[]; blue: number }, b: { steps: Step[]; blue: number }): number {
  return (
    b.steps.length - a.steps.length ||
    b.blue - a.blue ||
    a.steps[a.steps.length - 1].time - b.steps[b.steps.length - 1].time
  );
}

/**
 * Search the next few successful hits. For every target that could be hit first, a small
 * beam search finds the best continuation: after each hit the needle reverses from where
 * it was pressed, and the remaining targets are re-evaluated at their own shrunken sizes.
 *
 * Cost: at most firstSteps + depth x beamWidth x targets x speeds arrival calculations per
 * first step, and never more than `maxEvaluations` in total.
 */
export function outlook(targets: readonly PlayTarget[], needle: NeedleNow, core: CoreConfig, o: SearchOptions): Outlook {
  const speeds = o.speeds ?? [false, true];
  const deadline = o.deadline ?? Infinity;
  const ready = Math.max(needle.t, o.readyAt ?? needle.t);
  let evaluations = 0;
  let truncated = false;

  const tryHit = (target: PlayTarget, angle: number, dir: Direction, boosted: boolean, from: number, earliest: number): Step | null => {
    if (evaluations >= o.maxEvaluations) {
      truncated = true;
      return null;
    }
    evaluations++;
    return plannedHit(target, angle, dir, boosted ? core.boostedSpeed : core.normalSpeed, boosted, from, earliest, deadline, o.minWindowMs);
  };

  const options: RouteOption[] = [];
  let firstHitAt = Infinity;
  const back: Direction = needle.dir === 1 ? -1 : 1;
  for (const first of targets) {
    let frontier: Node[] = [];
    for (const boosted of speeds) {
      const from = launch(needle, boosted ? core.boostedSpeed : core.normalSpeed);
      const step = tryHit(first, from.angle, needle.dir, boosted, from.t, ready);
      if (step) frontier.push({ steps: [step], dir: back, blue: first.type === 'blue' ? 1 : 0 });
    }
    if (!frontier.length) continue;
    firstHitAt = Math.min(firstHitAt, ...frontier.map((n) => n.steps[0].time));
    const within = new Set<number>([first.id]);
    let best = [...frontier].sort(better)[0];
    for (let depth = 2; depth <= o.lookaheadDepth && frontier.length; depth++) {
      const children: Node[] = [];
      for (const node of frontier) {
        const last = node.steps[node.steps.length - 1];
        for (const target of targets) {
          if (node.steps.some((s) => s.id === target.id)) continue;
          for (const boosted of speeds) {
            const step = tryHit(target, last.angle, node.dir, boosted, last.time, last.time + o.minReactionMs);
            if (!step) continue;
            within.add(target.id);
            children.push({ steps: [...node.steps, step], dir: node.dir === 1 ? -1 : 1, blue: node.blue + (target.type === 'blue' ? 1 : 0) });
          }
        }
      }
      children.sort(better);
      frontier = children.slice(0, o.beamWidth);
      if (frontier.length && better(frontier[0], best) < 0) best = frontier[0];
    }
    options.push({
      steps: best.steps,
      hits: best.steps.length,
      blue: best.blue,
      endTime: best.steps[best.steps.length - 1].time,
      within: [...within].sort((a, b) => a - b),
    });
  }
  options.sort(better);

  const everything = new Set(options.flatMap((x) => x.within));
  const tradeoff = options.length >= 2 && options.some((x) => x.within.length < everything.size);
  const spreadMs = options.length >= 2 && options[1].hits === options[0].hits ? options[1].endTime - options[0].endTime : options.length >= 2 ? Infinity : 0;
  return { options, alternatives: options.length, tradeoff, spreadMs, firstHitAt, evaluations, truncated };
}

/**
 * How much the order of play matters between two targets, at normal speed.
 * Each value is the time (ms from `needle.t`) to hit both in that order, or null when
 * the second would be gone or unusable by then.
 */
export function pairOrder(
  a: PlayTarget,
  b: PlayTarget,
  needle: NeedleNow,
  core: CoreConfig,
  o: { deadline: number; minWindowMs: number; minReactionMs: number },
): { ab: number | null; ba: number | null } {
  const v = core.normalSpeed;
  const back: Direction = needle.dir === 1 ? -1 : 1;
  const from = launch(needle, v);
  const both = (first: PlayTarget, second: PlayTarget): number | null => {
    const one = plannedHit(first, from.angle, needle.dir, v, false, from.t, from.t, o.deadline, o.minWindowMs);
    if (!one) return null;
    const two = plannedHit(second, one.angle, back, v, false, one.time, one.time + o.minReactionMs, o.deadline, o.minWindowMs);
    return two ? two.time - needle.t : null;
  };
  return { ab: both(a, b), ba: both(b, a) };
}
