/**
 * GameCore (V2) — the authoritative, deterministic game state.
 *
 * State changes only at discrete events, each processed at its exact timestamp:
 *   - internal: a target expiring, a scheduled spawn opportunity, the round ending
 *   - external: a timestamped press or boost change
 * Between events the needle angle, every target's width and the time remaining are
 * pure functions of time, so rendering frame rate cannot affect outcomes.
 *
 * Ordering when events share a timestamp:
 *   1. Round end (a press at exactly the end time does not count)
 *   2. Target expiry (a target cannot be hit at the instant it expires)
 *   3. Pacing change (a new stage or beat)
 *   4. Spawn opportunity
 *   5. Player inputs, in arrival order
 * An input stamped earlier than the core's current time is treated as happening now.
 *
 * Time is milliseconds of elapsed gameplay, starting at 0.
 */
import { signedDelta, type Direction } from './angles';
import { GAME_VERSION, GENERATOR_VERSION, type BeatName, type GameConfig, type PhaseConfig } from './config';
import { DensityController, measureDensity, type DensityMetrics, type DensityPolicy } from './density';
import { IntelligentDirector, type DecisionRecord, type DeferReason, type TargetDirector } from './director';
import type { NeedleNow } from './lookahead';
import { needleAngle, needleSpeed, rebase, slowdown, type NeedleState } from './needle';
import { PacingDirector, type SpawnRules } from './pacing';
import { initialWidthOf, lifetimeMs, widthAt, type Target } from './targets';

export type Grade = 'good' | 'great' | 'perfect';
/** How nearly a hit missed: 'hair' is the narrowest. Feedback only. */
export type Closeness = 'clean' | 'close' | 'hair';

export type GameEvent =
  | { kind: 'spawn'; t: number; target: Target; decision: DecisionRecord | null; policy: DensityPolicy }
  | { kind: 'defer'; t: number; reason: DeferReason }
  | { kind: 'expire'; t: number; target: Target }
  | { kind: 'phase'; t: number; index: number; name: string } // a new stage of the progression
  | { kind: 'beat'; t: number; beat: BeatName; stage: number; untilMs: number } // a new pacing beat
  | { kind: 'policy'; t: number; policy: DensityPolicy; smoothed: number } // the density controller changed policy
  | {
      kind: 'hit';
      t: number;
      target: Target;
      angle: number;
      dir: Direction; // direction of travel at the press, before the reversal
      angularError: number; // deg along travel; negative = early, positive = late
      timingErrorMs: number;
      normalizedError: number;
      /** How much later (or earlier) the same press would have missed, in ms at the needle's speed. */
      edgeMarginMs: number;
      /** The edge that was nearly missed: 'leading' = pressed just after the needle came onto the target. */
      edge: 'leading' | 'trailing';
      closeness: Closeness;
      grade: Grade;
      points: number;
      timeAwardedMs: number;
      combo: number;
      boosted: boolean;
      width: number; // target width at the hit
      ageMs: number; // target age at the hit
      population: number; // active targets at the moment of the press
      score: number;
      remainingMs: number;
      phase: number;
    }
  | {
      kind: 'miss';
      t: number;
      angle: number;
      dir: Direction;
      /** The target the press was probably meant for, or null when none or several were plausible. */
      intendedTargetId: number | null;
      plausibleTargetIds: number[];
      angularError: number | null; // relative to the nearest target
      normalizedError: number | null;
      cooldownUntil: number;
      boosted: boolean;
      population: number;
      score: number;
      remainingMs: number;
      phase: number;
    }
  // A press during cooldown: ignored, never queued.
  | { kind: 'blocked'; t: number; angle: number; dir: Direction; boosted: boolean; population: number; cooldownRemainingMs: number; phase: number }
  | { kind: 'boost'; t: number; on: boolean; angle: number }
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
  closeCalls: number; // hits that only just landed (includes the ones by a hair)
  hairHits: number;
  closestMarginMs: number | null; // the narrowest hit of the round
  longestStreak: number;
  timeGainedMs: number;
  normalHits: number;
  normalMisses: number;
  boostedHits: number;
  boostedMisses: number;
  spawnedYellow: number;
  spawnedBlue: number;
  expiredYellow: number;
  expiredBlue: number;
  deferrals: number;
  maxPopulation: number;
  populationMsSum: number; // integral of population over time
  boostMs: number;
  sumAbsTimingErrorMs: number;
  sumSignedTimingErrorMs: number;
  sumSqTimingErrorMs: number;
}

export interface Summary extends Stats {
  score: number;
  durationMs: number;
  accuracy: number; // hits / (hits + misses)
  normalAccuracy: number;
  boostedAccuracy: number;
  meanAbsTimingErrorMs: number;
  meanSignedTimingErrorMs: number; // negative = tends early
  timingStdDevMs: number;
  pointsPerSecond: number;
  hitsPerSecond: number;
  averagePopulation: number;
  timeRecoveryRatio: number; // time awarded / time elapsed
  totalInputs: number; // every primary press, including ones ignored during cooldown
  seed: number;
  configVersion: string;
  softwareVersion: string;
  generatorVersion: string;
}

const ratio = (a: number, b: number) => (b ? a / b : 0);

export class GameCore {
  readonly config: GameConfig;
  readonly seed: number;
  readonly log: GameEvent[] = [];
  /** Every target ever created, including finished ones. */
  readonly allTargets: Target[] = [];

  private needle: NeedleState;
  private active: Target[] = [];
  private nextTargetId = 1;
  private _score = 0;
  private _combo = 0;
  private endTime: number;
  private _cooldownUntil = 0;
  private lastPressTime = -Infinity;
  private _now = 0;
  private _over = false;
  private nextSpawnTime = 0;
  private phaseIndex = -1;
  private populationSince = 0;
  private boostSince: number | null = null;
  private readonly director: TargetDirector;
  private readonly pacing: PacingDirector;
  private readonly densityControl: DensityController;
  private rules: SpawnRules;
  private readonly stats: Stats = {
    hits: 0, yellowHits: 0, blueHits: 0, misses: 0, blockedPresses: 0, perfect: 0, great: 0, good: 0,
    closeCalls: 0, hairHits: 0, closestMarginMs: null,
    longestStreak: 0, timeGainedMs: 0, normalHits: 0, normalMisses: 0, boostedHits: 0, boostedMisses: 0,
    spawnedYellow: 0, spawnedBlue: 0, expiredYellow: 0, expiredBlue: 0, deferrals: 0, maxPopulation: 0,
    populationMsSum: 0, boostMs: 0, sumAbsTimingErrorMs: 0, sumSignedTimingErrorMs: 0, sumSqTimingErrorMs: 0,
  };

  /** `config` must be a snapshot from createConfig(); it is frozen and cannot change during the round. */
  constructor(config: GameConfig, seed: number, director?: TargetDirector) {
    if (!Object.isFrozen(config)) throw new Error('GameCore requires a frozen config snapshot (use createConfig)');
    this.config = config;
    this.seed = seed >>> 0;
    this.director = director ?? new IntelligentDirector(this.seed);
    this.pacing = new PacingDirector(config, this.seed);
    this.densityControl = new DensityController(config.density);
    this.rules = this.pacing.rules();
    this.needle = { angle0: 0, t0: 0, dir: 1, boosted: false, crawlStart: null };
    this.endTime = config.core.startTimeMs;
    this.run(0, []); // the first stage, beat and spawn opportunity are all at t = 0
  }

  // ---- Pure queries (safe to call every frame; t should be >= now) ----

  angleAt(t: number): number {
    return needleAngle(this.needle, this.clampToEnd(t), this.config.core);
  }
  /** The needle as the prediction code wants it: angle, direction, and any crawl still in progress. */
  needleAt(t: number): NeedleNow {
    t = this.clampToEnd(t);
    return { angle: needleAngle(this.needle, t, this.config.core), dir: this.needle.dir, t, slow: slowdown(this.needle, t, this.config.core) };
  }
  /** True while the needle is crawling after a miss. */
  crawlingAt(t: number): boolean {
    return !this._over && slowdown(this.needle, t, this.config.core) !== null;
  }
  widthOf(target: Target, t: number): number {
    return widthAt(target, this.clampToEnd(t));
  }
  remainingAt(t: number): number {
    return Math.max(0, this.endTime - t);
  }
  cooldownRemainingAt(t: number): number {
    return Math.max(0, this._cooldownUntil - t);
  }
  /** Active targets, oldest first. */
  get targets(): readonly Target[] {
    return this.active;
  }
  get now(): number {
    return this._now;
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
  /** The current stage of the progression, as written in the config. */
  get phase(): PhaseConfig {
    return this.config.phases[Math.max(0, this.phaseIndex)];
  }
  /** The spawn rules in force: the stage as adjusted by the current pacing beat. */
  get spawnRules(): SpawnRules {
    return this.rules;
  }
  get beat(): BeatName {
    return this.rules.beat;
  }
  get beatEndsAt(): number {
    return this.pacing.beatEnd;
  }
  get densityPolicy(): DensityPolicy {
    return this.densityControl.policy;
  }
  get smoothedDensity(): number {
    return this.densityControl.smoothed;
  }
  get cooldownUntil(): number {
    return this._cooldownUntil;
  }
  /** Time of the next internal event (an expiry, a spawn opportunity or a pacing change). */
  get nextEventAt(): number {
    let next = Math.min(this.nextSpawnTime, this.pacing.nextChangeAt, this.endTime);
    for (const target of this.active) next = Math.min(next, target.expireTime);
    return next;
  }
  /** The dial as the player can use it at time t (t should be >= now). */
  densityAt(t: number): DensityMetrics {
    return measureDensity(this.active, this.needleAt(t), this.config.core, this.endTime);
  }
  get nextSpawnAt(): number {
    return this.nextSpawnTime;
  }
  get targetDirector(): TargetDirector {
    return this.director;
  }

  // ---- Inputs ----

  /** Primary input at timestamp t. */
  press(t: number): GameEvent[] {
    const out: GameEvent[] = [];
    if (!this.run(t, out)) return out;
    t = this._now;
    if (t - this.lastPressTime < this.config.input.debounceMs) return out;
    this.lastPressTime = t;

    const { core, precision } = this.config;
    const angle = needleAngle(this.needle, t, core);
    const dir = this.needle.dir;
    const boosted = this.needle.boosted;
    const population = this.active.length;

    if (t < this._cooldownUntil) {
      this.stats.blockedPresses++;
      return this.emit(out, { kind: 'blocked', t, angle, dir, boosted, population, cooldownRemainingMs: this._cooldownUntil - t, phase: this.phaseIndex });
    }

    // Evaluate every active target at its own current width. Best = smallest normalized
    // error, ties to the lowest id (the oldest target).
    let best: { target: Target; width: number; angularError: number; normalizedError: number } | null = null;
    const plausible: number[] = [];
    for (const target of this.active) {
      const width = widthAt(target, t);
      if (width <= 0) continue;
      const angularError = signedDelta(target.center, angle) * dir;
      const normalizedError = Math.abs(angularError) / (width / 2);
      if (normalizedError <= 3) plausible.push(target.id);
      if (!best || normalizedError < best.normalizedError) best = { target, width, angularError, normalizedError };
    }

    if (!best || best.normalizedError > 1) {
      this._combo = 0;
      this._cooldownUntil = t + core.missCooldownMs;
      if (core.missCrawlMs > 0) this.needle = rebase(this.needle, t, core, { crawl: true });
      this.stats.misses++;
      if (boosted) this.stats.boostedMisses++;
      else this.stats.normalMisses++;
      return this.emit(out, {
        kind: 'miss',
        t,
        angle,
        dir,
        intendedTargetId: plausible.length === 1 ? plausible[0] : null,
        plausibleTargetIds: plausible,
        angularError: best?.angularError ?? null,
        normalizedError: best?.normalizedError ?? null,
        cooldownUntil: this._cooldownUntil,
        boosted,
        population,
        score: this._score,
        remainingMs: this.endTime - t,
        phase: this.phaseIndex,
      });
    }

    const { target } = best;
    const grade: Grade = !precision.enabled
      ? 'good'
      : best.normalizedError <= precision.perfectThreshold
        ? 'perfect'
        : best.normalizedError <= precision.greatThreshold
          ? 'great'
          : 'good';
    const bonus = grade === 'perfect' ? precision.perfectBonus : grade === 'great' ? precision.greatBonus : 0;
    const points = (target.type === 'blue' ? core.bluePoints : core.yellowPoints) + (precision.enabled ? bonus : 0);
    let timeAwardedMs = 0;
    if (target.type === 'blue') {
      const extended = this.endTime + core.blueTimeMs;
      let capped = core.maxRemainingMs > 0 ? Math.min(extended, t + core.maxRemainingMs) : extended;
      if (core.maxSessionMs > 0) capped = Math.min(capped, core.maxSessionMs);
      timeAwardedMs = Math.max(0, capped - this.endTime);
    }
    const speed = needleSpeed(this.needle, core);
    const timingErrorMs = (best.angularError / speed) * 1000;
    const edgeMarginMs = ((best.width / 2 - Math.abs(best.angularError)) / speed) * 1000;
    const { closeCall } = this.config;
    const closeness: Closeness = !closeCall.enabled ? 'clean' : edgeMarginMs <= closeCall.hairMs ? 'hair' : edgeMarginMs <= closeCall.closeMs ? 'close' : 'clean';

    this._score += points;
    this.endTime += timeAwardedMs;
    this._combo++;
    this.retire(target, 'hit', t);
    this.needle = rebase(this.needle, t, core, { dir: dir === 1 ? -1 : 1 });

    const s = this.stats;
    s.hits++;
    if (target.type === 'blue') s.blueHits++;
    else s.yellowHits++;
    if (boosted) s.boostedHits++;
    else s.normalHits++;
    s[grade]++;
    if (closeness !== 'clean') s.closeCalls++;
    if (closeness === 'hair') s.hairHits++;
    s.closestMarginMs = Math.min(s.closestMarginMs ?? Infinity, edgeMarginMs);
    s.longestStreak = Math.max(s.longestStreak, this._combo);
    s.timeGainedMs += timeAwardedMs;
    s.sumAbsTimingErrorMs += Math.abs(timingErrorMs);
    s.sumSignedTimingErrorMs += timingErrorMs;
    s.sumSqTimingErrorMs += timingErrorMs * timingErrorMs;

    this.emit(out, {
      kind: 'hit',
      t,
      target,
      angle,
      dir,
      angularError: best.angularError,
      timingErrorMs,
      normalizedError: best.normalizedError,
      edgeMarginMs,
      edge: best.angularError < 0 ? 'leading' : 'trailing',
      closeness,
      grade,
      points,
      timeAwardedMs,
      combo: this._combo,
      boosted,
      width: best.width,
      ageMs: t - target.spawnTime,
      population,
      score: this._score,
      remainingMs: this.endTime - t,
      phase: this.phaseIndex,
    });
    this.sampleDensity(t);
    this.refillIfLow(t);
    return out;
  }

  /** Secondary input: boost held (on) or released (off) at timestamp t. */
  setBoost(on: boolean, t: number): GameEvent[] {
    const out: GameEvent[] = [];
    if (!this.run(t, out) || on === this.needle.boosted) return out;
    t = this._now;
    if (on) this.boostSince = t;
    else this.closeBoost(t);
    this.needle = rebase(this.needle, t, this.config.core, { boosted: on });
    return this.emit(out, { kind: 'boost', t, on, angle: this.needle.angle0 });
  }

  /** Advance the clock, processing expiries, spawns and the end of the round. */
  advanceTo(t: number): GameEvent[] {
    const out: GameEvent[] = [];
    this.run(t, out);
    return out;
  }

  summary(): Summary {
    const s = this.stats;
    const durationMs = this._now;
    const seconds = durationMs / 1000;
    const mean = ratio(s.sumSignedTimingErrorMs, s.hits);
    return {
      ...s,
      populationMsSum: s.populationMsSum + this.active.length * (this._now - this.populationSince),
      boostMs: s.boostMs + (this.boostSince !== null ? this._now - this.boostSince : 0),
      score: this._score,
      durationMs,
      accuracy: ratio(s.hits, s.hits + s.misses),
      normalAccuracy: ratio(s.normalHits, s.normalHits + s.normalMisses),
      boostedAccuracy: ratio(s.boostedHits, s.boostedHits + s.boostedMisses),
      meanAbsTimingErrorMs: ratio(s.sumAbsTimingErrorMs, s.hits),
      meanSignedTimingErrorMs: mean,
      timingStdDevMs: Math.sqrt(Math.max(0, ratio(s.sumSqTimingErrorMs, s.hits) - mean * mean)),
      pointsPerSecond: ratio(this._score, seconds),
      hitsPerSecond: ratio(s.hits, seconds),
      averagePopulation: ratio(s.populationMsSum + this.active.length * (this._now - this.populationSince), durationMs),
      timeRecoveryRatio: ratio(s.timeGainedMs, durationMs),
      totalInputs: s.hits + s.misses + s.blockedPresses,
      seed: this.seed,
      configVersion: this.config.version,
      softwareVersion: GAME_VERSION,
      generatorVersion: GENERATOR_VERSION,
    };
  }

  // ---- Internals ----

  /**
   * Process every internal event up to time t, in timestamp order, then set now = t.
   * Returns false when the round is over (ending it if t has reached the end time).
   */
  private run(t: number, out: GameEvent[]): boolean {
    if (this._over) return false;
    t = Math.max(t, this._now);
    for (;;) {
      let expiring: Target | null = null;
      for (const target of this.active) {
        if (!expiring || target.expireTime < expiring.expireTime) expiring = target;
      }
      const expireAt = expiring ? expiring.expireTime : Infinity;
      const pacingAt = this.pacing.nextChangeAt;
      const next = Math.min(expireAt, pacingAt, this.nextSpawnTime);
      if (next > t || next >= this.endTime) break;
      this._now = next;
      if (expireAt <= Math.min(pacingAt, this.nextSpawnTime)) {
        this.retire(expiring!, 'expired', next);
        if (expiring!.type === 'blue') this.stats.expiredBlue++;
        else this.stats.expiredYellow++;
        this.emit(out, { kind: 'expire', t: next, target: expiring! });
        this.sampleDensity(next);
        this.refillIfLow(next);
      } else if (pacingAt <= this.nextSpawnTime) {
        this.pacingChange(out);
      } else {
        this.spawnOpportunity(next, out);
      }
    }
    if (t >= this.endTime) {
      const end = this.endTime;
      this._now = end;
      this._over = true;
      this.needle = rebase(this.needle, end, this.config.core, {}); // freeze where time ran out
      this.closeBoost(end);
      for (const target of [...this.active]) this.retire(target, 'gameover', end);
      this.emit(out, { kind: 'gameover', t: end });
      return false;
    }
    this._now = t;
    return true;
  }

  /** A stage starts or a beat ends: exact-time events, independent of spawning and of the player. */
  private pacingChange(out: GameEvent[]): void {
    const change = this.pacing.step();
    this.rules = this.pacing.rules();
    if (change.stageChanged) {
      this.phaseIndex = change.stage;
      this.emit(out, { kind: 'phase', t: change.t, index: change.stage, name: this.config.phases[change.stage].name });
    }
    if (change.beatChanged) this.emit(out, { kind: 'beat', t: change.t, beat: change.beat, stage: change.stage, untilMs: change.untilMs });
    this.refillIfLow(change.t);
  }

  /** Feed the density controller. Called only at game events, so it cannot depend on the frame rate. */
  private sampleDensity(t: number): void {
    const m = measureDensity(this.active, this.needleAt(t), this.config.core, this.endTime);
    this.densityControl.sample(t, m.effective);
  }

  private spawnOpportunity(t: number, out: GameEvent[]): void {
    const g = this.config.generation;
    const index = this.phaseIndex;
    this.sampleDensity(t);
    if (this.densityControl.decide(t, this.config.density.enabled ? this.rules.density : undefined)) {
      this.emit(out, { kind: 'policy', t, policy: this.densityControl.policy, smoothed: this.densityControl.smoothed });
    }
    const scale = this.densityControl.intervalScale;
    const [lo, hi] = this.rules.spawnIntervalMs;
    const rules: SpawnRules = scale === 1 ? this.rules : { ...this.rules, spawnIntervalMs: [lo * scale, hi * scale] };
    const decision = this.director.decide({
      t,
      needleAngle: needleAngle(this.needle, t, this.config.core),
      dir: this.needle.dir,
      needleSlow: slowdown(this.needle, t, this.config.core),
      remainingMs: this.endTime - t,
      targets: this.active.map((x) => ({
        id: x.id,
        type: x.type,
        center: x.center,
        width: widthAt(x, t),
        spawnTime: x.spawnTime,
        initialWidth: x.initialWidth,
        shrinkRate: x.shrinkRate,
        expireTime: x.expireTime,
      })),
      phaseIndex: index,
      phase: rules,
      config: this.config,
    });
    if (decision.kind === 'defer') {
      this.stats.deferrals++;
      this.nextSpawnTime = t + Math.max(g.minSpawnGapMs, decision.retryMs);
      this.emit(out, { kind: 'defer', t, reason: decision.reason });
      return;
    }
    const { core } = this.config;
    const initialWidth = initialWidthOf(decision.spec.type, core);
    this.accumulatePopulation(t);
    const target: Target = {
      id: this.nextTargetId++,
      type: decision.spec.type,
      center: decision.spec.center,
      spawnTime: t,
      initialWidth,
      shrinkRate: core.shrinkRate,
      expireTime: t + lifetimeMs(initialWidth, core),
      pattern: decision.spec.pattern,
      phase: index,
      beat: this.rules.beat,
      needleAngleAtSpawn: needleAngle(this.needle, t, core),
      needleDirAtSpawn: this.needle.dir,
      state: 'active',
      endTime: null,
    };
    this.active.push(target);
    this.allTargets.push(target);
    if (target.type === 'blue') this.stats.spawnedBlue++;
    else this.stats.spawnedYellow++;
    this.stats.maxPopulation = Math.max(this.stats.maxPopulation, this.active.length);
    this.nextSpawnTime = t + Math.max(g.minSpawnGapMs, decision.nextDelayMs);
    this.emit(out, { kind: 'spawn', t, target, decision: decision.record, policy: this.densityControl.policy });
    this.refillIfLow(t);
  }

  private retire(target: Target, state: 'hit' | 'expired' | 'gameover', t: number): void {
    this.accumulatePopulation(t);
    target.state = state;
    target.endTime = t;
    this.active = this.active.filter((x) => x !== target);
  }

  /** Scheduler trigger: when the dial is emptier than the phase wants, bring the next spawn forward. */
  private refillIfLow(t: number): void {
    if (this.active.length < this.rules.minTargets) {
      this.nextSpawnTime = Math.min(this.nextSpawnTime, t + Math.max(this.config.generation.minSpawnGapMs, this.config.generation.refillDelayMs));
    }
  }

  private accumulatePopulation(t: number): void {
    this.stats.populationMsSum += this.active.length * (t - this.populationSince);
    this.populationSince = t;
  }

  private closeBoost(t: number): void {
    if (this.boostSince !== null) this.stats.boostMs += t - this.boostSince;
    this.boostSince = null;
  }

  private clampToEnd(t: number): number {
    return this._over ? Math.min(t, this.endTime) : t;
  }

  private emit(out: GameEvent[], e: GameEvent): GameEvent[] {
    this.log.push(e);
    out.push(e);
    return out;
  }
}
