/**
 * PacingDirector — a two-level state machine for the shape of a round.
 *
 *   Stage  the progression table (Introduction, Establishment, ...). Entered at fixed
 *          elapsed times. Sets the hard ceilings.
 *   Beat   a short state inside a stage (flow, burst, choice, breather). Lasts between its
 *          minimum and maximum duration, then hands over to a permitted next beat.
 *          A beat can only vary the stage's rules inside the stage's ceilings.
 *
 * Every transition depends on elapsed time and the seed alone. The machine never looks at
 * the playfield or the player, so the whole schedule of a round is fixed before the first
 * press and is the same for anyone playing that seed.
 */
import { phaseIndexAt, type BeatName, type GameConfig, type PatternName, type PhaseConfig } from './config';
import { stream, type Rng } from './rng';

/** The spawn rules in force: a stage's rules as adjusted by the current beat. */
export interface SpawnRules extends PhaseConfig {
  stage: number;
  beat: BeatName;
}

export interface PacingChange {
  t: number;
  stage: number;
  beat: BeatName;
  stageChanged: boolean;
  beatChanged: boolean;
  untilMs: number; // when this beat is due to end
}

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

export class PacingDirector {
  private readonly rng: Rng;
  private current: SpawnRules | null = null;
  stage = -1;
  beat: BeatName = 'flow';
  beatStart = 0;
  beatEnd = 0;
  /** Game time of the next stage start or beat end. The game treats it as an event. */
  nextChangeAt = 0;

  constructor(
    private readonly config: GameConfig,
    seed: number,
  ) {
    this.rng = stream(seed, 'pacing');
  }

  /** Apply the change that is due at nextChangeAt. */
  step(): PacingChange {
    const t = this.nextChangeAt;
    const stage = phaseIndexAt(this.config, t);
    const stageChanged = stage !== this.stage;
    const before = this.stage < 0 ? null : this.beat;
    this.stage = stage;
    // A new stage always opens with a flow beat; otherwise the beat hands over.
    this.beat = stageChanged ? 'flow' : this.pickNext();
    const [lo, hi] = this.config.pacing.beats[this.beat].durationMs;
    this.beatStart = t;
    this.beatEnd = t + this.rng.range(lo, hi);
    const nextStage = this.config.phases[stage + 1]?.fromMs ?? Infinity;
    this.nextChangeAt = Math.min(this.beatEnd, nextStage);
    this.current = null;
    return { t, stage, beat: this.beat, stageChanged, beatChanged: this.beat !== before, untilMs: this.nextChangeAt };
  }

  /** Weighted choice among the transitions the current beat permits and the stage allows. */
  private pickNext(): BeatName {
    const allowed = new Set<BeatName>(['flow', ...(this.config.phases[this.stage].beats ?? [])]);
    const next = this.config.pacing.beats[this.beat].next;
    const pool = (Object.keys(next) as BeatName[]).filter((n) => allowed.has(n) && (next[n] ?? 0) > 0);
    let pick = this.rng.next() * pool.reduce((sum, n) => sum + next[n]!, 0);
    for (const n of pool) {
      pick -= next[n]!;
      if (pick < 0) return n;
    }
    return pool[pool.length - 1] ?? 'flow';
  }

  /** The stage's rules as adjusted by the current beat. */
  rules(): SpawnRules {
    if (this.current) return this.current;
    const s = this.config.phases[Math.max(0, this.stage)];
    const b = this.config.pacing.beats[this.beat];
    const maxTargets = clamp(s.maxTargets + b.maxTargetsShift, 1, s.maxTargets);
    // A beat may lower the refill floor, but never empties a dial the stage keeps occupied.
    const minTargets = clamp(s.minTargets + b.minTargetsShift, Math.min(1, s.minTargets), maxTargets);
    const patterns: Partial<Record<PatternName, number>> = {};
    for (const name of Object.keys(s.patterns) as PatternName[]) {
      const w = (s.patterns[name] ?? 0) * (b.patternBias[name] ?? 1);
      if (w > 0) patterns[name] = w;
    }
    this.current = {
      ...s,
      minTargets,
      maxTargets,
      spawnIntervalMs: [s.spawnIntervalMs[0] * b.intervalScale, s.spawnIntervalMs[1] * b.intervalScale],
      patterns: Object.keys(patterns).length ? patterns : s.patterns,
      stage: Math.max(0, this.stage),
      beat: this.beat,
    };
    return this.current;
  }
}

/** The complete pacing schedule of a round up to `untilMs`: a function of config and seed only. */
export function pacingSchedule(config: GameConfig, seed: number, untilMs: number): PacingChange[] {
  const pacing = new PacingDirector(config, seed);
  const out: PacingChange[] = [];
  while (pacing.nextChangeAt <= untilMs) out.push(pacing.step());
  return out;
}
