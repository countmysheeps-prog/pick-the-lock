/**
 * NeedleController — analytical needle motion.
 * The angle is a pure function of time between events; it is never integrated per frame,
 * so the frame rate cannot affect where the needle is.
 */
import { norm360, type Direction } from './angles';
import type { CoreConfig } from './config';

export interface NeedleState {
  readonly angle0: number; // angle at t0
  readonly t0: number; // ms
  readonly dir: Direction;
  readonly boosted: boolean;
}

export function needleSpeed(n: NeedleState, core: CoreConfig): number {
  return n.boosted ? core.boostedSpeed : core.normalSpeed;
}

export function needleAngle(n: NeedleState, t: number, core: CoreConfig): number {
  return norm360(n.angle0 + (n.dir * needleSpeed(n, core) * (t - n.t0)) / 1000);
}

/** Start a new motion segment at time t, keeping the angle continuous. */
export function rebase(
  n: NeedleState,
  t: number,
  core: CoreConfig,
  change: { dir?: Direction; boosted?: boolean },
): NeedleState {
  return {
    angle0: needleAngle(n, t, core),
    t0: t,
    dir: change.dir ?? n.dir,
    boosted: change.boosted ?? n.boosted,
  };
}
