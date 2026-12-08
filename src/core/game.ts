/**
 * GameCore — the authoritative, deterministic game state.
 *
 * It is event-driven: state changes only when a timestamped input arrives or the
 * clock is advanced past the end of the round. Between events everything (needle
 * angle, target width, time remaining) is a pure function of time, so rendering
 * frame rate has no effect on outcomes. No rendering, audio or DOM code lives here.
 *
 * Time is milliseconds of elapsed gameplay, starting at 0.
 */
import type { Direction } from './angles';
import type { GameConfig } from './config';
import { grade, resolvePress, type Grade, type Target } from './hitDetection';
import { needleAngle, needleSpeed, rebase, type NeedleState } from './needle';
import { BasicDirector, type TargetDirector } from './targetDirector';

export type GameEvent =
  | { kind: 'spawn'; t: number; target: Target }
  | {
      kind: 'hit';
      t: number;
      target: Target;
      angle: number;
      angularError: number; // deg; negative = early, positive = late
      timingErrorMs: number;
      normalizedError: number;
      grade: Grade;
      points: number;
      timeAwardedMs: number;
      combo: number;
      boosted: boolean;
      width: number;
    }
  | {
      kind: 'miss';
      t: number;
      angle: number;
      nearestTargetId: number | null;
      angularError: number | null;
      normalizedError: number | null;
      cooldownUntil: number;
      boosted: boolean;
      width: number;
    }
  | { kind: 'blocked'; t: number } // press during cooldown: ignored, never queued
  | { kind: 'boost'; t: number; on: boolean }
  | { kind: 'gameover'; t: number };

export interface Stats {
  hits: number;
  yellowHits: number;
  blueHits: number;
  misses: number;
  blockedPresses: number;
  perfect: number;
  great: number;
  good: number;
  longestStreak: number;
  timeGainedMs: number;
  boostedHits: number;
  boostedMisses: number;
  sumAbsTimingErrorMs: number;
  sumSignedTimingErrorMs: number;
}

export interface Summary extends Stats {
  score: number;
  durationMs: number;
  accuracy: number; // hits / (hits + misses)
  meanAbsTimingErrorMs: number;
  meanSignedTimingErrorMs: number; // negative = tends early
  pointsPerSecond: number;
  seed: number;
  configVersion: string;
}

export class GameCore {
  readonly config: GameConfig;
  readonly seed: number;
  readonly log: GameEvent[] = [];

  private needle: NeedleState;
  private _targets: Target[] = [];
  private nextTargetId = 1;
  private _score = 0;
  private _combo = 0;
  private endTime: number;
  private _cooldownUntil = 0;
  private lastPressTime = -Infinity;
  private lastEventTime = 0;
  private _over = false;
  private readonly director: TargetDirector;
  private readonly stats: Stats = {
    hits: 0,
    yellowHits: 0,
    blueHits: 0,
    misses: 0,
    blockedPresses: 0,
    perfect: 0,
    great: 0,
    good: 0,
    longestStreak: 0,
    timeGainedMs: 0,
    boostedHits: 0,
    boostedMisses: 0,
    sumAbsTimingErrorMs: 0,
    sumSignedTimingErrorMs: 0,
  };

  /** `config` must be a snapshot from createConfig(); it is frozen and cannot change during the round. */
  constructor(config: GameConfig, seed: number, director?: TargetDirector) {
    if (!Object.isFrozen(config)) throw new Error('GameCore requires a frozen config snapshot (use createConfig)');
    this.config = config;
    this.seed = seed >>> 0;
    this.director = director ?? new BasicDirector(this.seed);
    this.needle = { angle0: 0, t0: 0, dir: 1, boosted: false };
    this.endTime = config.core.startTimeMs;
    this.spawn(0);
  }

  // ---- Pure queries (safe to call every frame at any time) ----

  angleAt(t: number): number {
    return needleAngle(this.needle, this.clampToEnd(t), this.config.core);
  }
  widthAt(t: number): number {
    const c = this.config.core;
    return Math.max(c.minWidth, c.initialWidth - (this.clampToEnd(t) / 1000) * c.shrinkRate);
  }
  remainingAt(t: number): number {
    return Math.max(0, this.endTime - t);
  }
  cooldownRemainingAt(t: number): number {
    return Math.max(0, this._cooldownUntil - t);
  }
  get targets(): readonly Target[] {
    return this._targets;
  }
  get score(): number {
    return this._score;
  }
  get combo(): number {
    return this._combo;
  }
  get direction(): Direction {
    return this.needle.dir;
  }
  get boosted(): boolean {
    return this.needle.boosted;
  }
  get speed(): number {
    return needleSpeed(this.needle, this.config.core);
  }
  get over(): boolean {
    return this._over;
  }
  get endsAt(): number {
    return this.endTime;
  }

  // ---- Inputs ----

  /** Primary input at timestamp t. */
  press(t: number): GameEvent[] {
    const out: GameEvent[] = [];
    if (!this.accept(t, out)) return out;
    t = Math.max(t, this.lastEventTime);
    if (t - this.lastPressTime < this.config.input.debounceMs) return out;
    this.lastPressTime = t;

    if (t < this._cooldownUntil) {
      this.stats.blockedPresses++;
      return this.emit(out, { kind: 'blocked', t });
    }

    const { core, precision } = this.config;
    const angle = needleAngle(this.needle, t, core);
    const width = this.widthAt(t);
    const boosted = this.needle.boosted;
    const { hit, nearest } = resolvePress(this._targets, angle, this.needle.dir, width);
    this.lastEventTime = t;

    if (!hit || !nearest) {
      this._combo = 0;
      this._cooldownUntil = t + core.missCooldownMs;
      this.stats.misses++;
      if (boosted) this.stats.boostedMisses++;
      return this.emit(out, {
        kind: 'miss',
        t,
        angle,
        nearestTargetId: nearest?.target.id ?? null,
        angularError: nearest?.angularError ?? null,
        normalizedError: nearest?.normalizedError ?? null,
        cooldownUntil: this._cooldownUntil,
        boosted,
        width,
      });
    }

    const target = nearest.target;
    const g = grade(nearest.normalizedError, precision);
    const bonus = !precision.enabled ? 0 : g === 'perfect' ? precision.perfectBonus : g === 'great' ? precision.greatBonus : 0;
    const points = (target.type === 'blue' ? core.bluePoints : core.yellowPoints) + bonus;
    const timeAwardedMs = target.type === 'blue' ? core.blueTimeMs : 0;
    const timingErrorMs = (nearest.angularError / needleSpeed(this.needle, core)) * 1000;

    this._score += points;
    this.endTime += timeAwardedMs;
    this._combo++;
    this._targets = this._targets.filter((x) => x.id !== target.id);
    this.needle = rebase(this.needle, t, core, { dir: this.needle.dir === 1 ? -1 : 1 });

    const s = this.stats;
    s.hits++;
    if (target.type === 'blue') s.blueHits++;
    else s.yellowHits++;
    s[g]++;
    s.longestStreak = Math.max(s.longestStreak, this._combo);
    s.timeGainedMs += timeAwardedMs;
    if (boosted) s.boostedHits++;
    s.sumAbsTimingErrorMs += Math.abs(timingErrorMs);
    s.sumSignedTimingErrorMs += timingErrorMs;

    this.emit(out, {
      kind: 'hit',
      t,
      target,
      angle,
      angularError: nearest.angularError,
      timingErrorMs,
      normalizedError: nearest.normalizedError,
      grade: g,
      points,
      timeAwardedMs,
      combo: this._combo,
      boosted,
      width,
    });
    this.spawn(t, out);
    return out;
  }

  /** Secondary input: boost held (on) or released (off) at timestamp t. */
  setBoost(on: boolean, t: number): GameEvent[] {
    const out: GameEvent[] = [];
    if (!this.accept(t, out) || on === this.needle.boosted) return out;
    t = Math.max(t, this.lastEventTime);
    this.lastEventTime = t;
    this.needle = rebase(this.needle, t, this.config.core, { boosted: on });
    return this.emit(out, { kind: 'boost', t, on });
  }

  /** Advance the clock; ends the round once time has run out. */
  advanceTo(t: number): GameEvent[] {
    const out: GameEvent[] = [];
    this.accept(t, out);
    return out;
  }

  summary(): Summary {
    const s = this.stats;
    const attempts = s.hits + s.misses;
    const durationMs = this._over ? this.endTime : this.lastEventTime;
    return {
      ...s,
      score: this._score,
      durationMs,
      accuracy: attempts ? s.hits / attempts : 0,
      meanAbsTimingErrorMs: s.hits ? s.sumAbsTimingErrorMs / s.hits : 0,
      meanSignedTimingErrorMs: s.hits ? s.sumSignedTimingErrorMs / s.hits : 0,
      pointsPerSecond: durationMs ? this._score / (durationMs / 1000) : 0,
      seed: this.seed,
      configVersion: this.config.version,
    };
  }

  // ---- Internals ----

  /** False when the round is over (ending it first if t is past the end). Nothing can score after that. */
  private accept(t: number, out: GameEvent[]): boolean {
    if (this._over) return false;
    if (t >= this.endTime) {
      this._over = true;
      // Freeze the needle where it was when time ran out.
      this.needle = rebase(this.needle, this.endTime, this.config.core, {});
      this.lastEventTime = this.endTime;
      this.emit(out, { kind: 'gameover', t: this.endTime });
      return false;
    }
    return true;
  }

  private clampToEnd(t: number): number {
    return this._over ? Math.min(t, this.endTime) : t;
  }

  private spawn(t: number, out: GameEvent[] = []): void {
    const specs = this.director.requestTargets({
      t,
      needleAngle: needleAngle(this.needle, t, this.config.core),
      dir: this.needle.dir,
      width: this.widthAt(t),
      remainingMs: this.remainingAt(t),
      targets: this._targets,
      config: this.config,
    });
    for (const spec of specs) {
      const target: Target = Object.freeze({ id: this.nextTargetId++, spawnTime: t, ...spec });
      this._targets.push(target);
      this.emit(out, { kind: 'spawn', t, target });
    }
  }

  private emit(out: GameEvent[], e: GameEvent): GameEvent[] {
    this.log.push(e);
    out.push(e);
    return out;
  }
}
