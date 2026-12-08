/**
 * TargetDirector — decides where and what the next target is. It never touches
 * speeds, widths, scoring or hit detection; it only chooses placement and type.
 *
 * Milestone 1 ships BasicDirector: constrained rejection sampling plus a shuffle bag
 * for target colour. Milestones 2-3 replace it with the candidate-scoring, pattern
 * and pacing directors behind this same interface.
 */
import { directedDistance, norm360, separation, type Direction } from './angles';
import type { GameConfig } from './config';
import type { Target, TargetType } from './hitDetection';
import { stream, type Rng } from './rng';

export interface DirectorContext {
  t: number; // ms of elapsed gameplay
  needleAngle: number;
  dir: Direction; // direction the needle is now travelling
  width: number; // current target width
  remainingMs: number;
  targets: readonly Target[]; // targets already on the dial
  config: GameConfig;
}

export interface SpawnSpec {
  type: TargetType;
  center: number;
  spawnDistance: number;
}

export interface TargetDirector {
  /** Return the targets to add right now (may be empty). Must be deterministic for a given seed and call sequence. */
  requestTargets(ctx: DirectorContext): SpawnSpec[];
}

/** Why a candidate position is not allowed, or null when it is valid. */
export function violation(
  distance: number,
  center: number,
  ctx: DirectorContext,
  placed: readonly { center: number }[],
): string | null {
  const { core, generation: g } = ctx.config;
  const half = ctx.width / 2;
  if (distance - half <= 0) return 'under-needle';
  if (((distance - half) / core.boostedSpeed) * 1000 < g.minPreparationMs) return 'no-preparation-time';
  for (const other of [...ctx.targets, ...placed]) {
    if (separation(center, other.center) < ctx.width + g.minTargetGap) return 'overlap';
  }
  return null;
}

export class BasicDirector implements TargetDirector {
  private readonly positions: Rng;
  private readonly types: Rng;
  private bag: TargetType[] = [];
  private lastDistance: number | null = null;

  constructor(seed: number) {
    this.positions = stream(seed, 'targets');
    this.types = stream(seed, 'types');
  }

  requestTargets(ctx: DirectorContext): SpawnSpec[] {
    const g = ctx.config.generation;
    const out: SpawnSpec[] = [];
    while (ctx.targets.length + out.length < g.simultaneousTargets) {
      const pos = this.pickPosition(ctx, out);
      out.push({ type: this.nextType(ctx), ...pos });
      this.lastDistance = pos.spawnDistance;
    }
    return out;
  }

  private pickPosition(ctx: DirectorContext, placed: SpawnSpec[]): { center: number; spawnDistance: number } {
    const g = ctx.config.generation;
    let fallback: { center: number; spawnDistance: number } | null = null;
    for (let i = 0; i < g.candidateAttempts; i++) {
      const spawnDistance = this.positions.range(g.minSpawnDistance, g.maxSpawnDistance);
      const center = norm360(ctx.needleAngle + ctx.dir * spawnDistance);
      if (violation(spawnDistance, center, ctx, placed)) continue;
      const candidate = { center, spawnDistance };
      fallback ??= candidate;
      // Soft rule: avoid repeating nearly the same travel distance twice in a row.
      if (this.lastDistance === null || Math.abs(spawnDistance - this.lastDistance) >= g.minDistanceVariation) {
        return candidate;
      }
    }
    if (fallback) return fallback;
    // Deterministic last resort: the point furthest from everything already on the dial.
    return this.widestGap(ctx, placed);
  }

  private widestGap(ctx: DirectorContext, placed: SpawnSpec[]): { center: number; spawnDistance: number } {
    const occupied = [ctx.needleAngle, ...ctx.targets.map((t) => t.center), ...placed.map((p) => p.center)];
    let best = norm360(ctx.needleAngle + 180);
    let bestClearance = -1;
    for (let a = 0; a < 360; a += 5) {
      const clearance = Math.min(...occupied.map((o) => separation(a, o)));
      if (clearance > bestClearance) {
        bestClearance = clearance;
        best = a;
      }
    }
    return { center: best, spawnDistance: directedDistance(ctx.needleAngle, best, ctx.dir) };
  }

  /** Shuffle bag: a fixed share of blues per bag, so droughts and floods cannot happen. */
  private nextType(ctx: DirectorContext): TargetType {
    const g = ctx.config.generation;
    if (this.bag.length === 0) {
      for (let i = 0; i < g.blueBagSize; i++) this.bag.push(i < g.blueBagCount ? 'blue' : 'yellow');
      this.types.shuffle(this.bag);
    }
    return this.bag.pop()!;
  }
}
