/**
 * TargetLifecycleManager — each target has its own birth time and shrinks by its own age.
 * Geometry and reward-relevant fields are readonly from the moment a target appears.
 */
import type { CoreConfig, PatternName } from './config';

export type TargetType = 'yellow' | 'blue';
export type TargetState = 'active' | 'hit' | 'expired' | 'gameover';

export interface Target {
  readonly id: number;
  readonly type: TargetType;
  readonly center: number; // deg
  readonly spawnTime: number; // ms
  readonly initialWidth: number; // deg
  readonly shrinkRate: number; // deg/s
  readonly expireTime: number; // ms; Infinity when the shrink rate is 0
  readonly pattern: PatternName | 'scripted';
  readonly phase: number; // phase index at generation
  readonly needleAngleAtSpawn: number;
  state: TargetState;
  endTime: number | null; // when it was hit, expired or removed
}

export function initialWidthOf(type: TargetType, core: CoreConfig): number {
  return type === 'blue' ? core.blueWidth : core.yellowWidth;
}

/** Lifetime in ms of a target of this width under the configured rules. */
export function lifetimeMs(initialWidth: number, core: CoreConfig): number {
  return core.shrinkRate > 0 ? ((initialWidth - core.expireWidth) / core.shrinkRate) * 1000 : Infinity;
}

/** Width from the target's own age. Never negative. */
export function widthAt(target: Pick<Target, 'initialWidth' | 'shrinkRate' | 'spawnTime'>, t: number): number {
  return Math.max(0, target.initialWidth - (Math.max(0, t - target.spawnTime) / 1000) * target.shrinkRate);
}
