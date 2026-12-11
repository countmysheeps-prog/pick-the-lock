/**
 * PlayerSkillEstimator — describes how a session was played, for development analytics,
 * playtesting and balance work.
 *
 * It is computed from the finished (or running) session's telemetry and is never an input
 * to target generation: the production rules treat every player the same.
 *
 * Skill is not hit percentage. Each dimension is measured against the challenge actually
 * faced: precision is relative to the target's width at the press, consistency is in
 * milliseconds (independent of target size and needle speed), and separate figures are
 * kept for normal and boosted speed and for sparse and dense dials. Every estimate carries
 * its sample count and a confidence level, so a few inputs never read as a verdict.
 */

/** What the estimator needs to know about one primary press. */
export interface SkillInput {
  outcome: 'hit' | 'miss' | 'blocked';
  boosted: boolean;
  population: number; // targets on the dial at the press
  timingErrorMs: number | null; // signed; null when the intended target is unclear
  normalizedError: number | null; // 0 = centre, 1 = edge
  windowMs: number | null; // the hit window of the target aimed at
  sinceReversalMs: number; // time since the previous hit turned the needle
  choiceQuality: number | null; // 0..1 against the best available start; null when there was no choice
}

export interface SkillTotals {
  blueHit: number;
  blueExpired: number;
  yellowHit: number;
  yellowExpired: number;
  boostMs: number;
  durationMs: number;
  boostedHits: number;
  normalHits: number;
}

export type Confidence = 'none' | 'low' | 'medium' | 'high';

export interface Estimate {
  value: number | null; // long-term estimate
  recent: number | null; // short-term estimate (the last few samples dominate)
  samples: number;
  confidence: Confidence;
  meaning: string;
}

export interface ContextEstimate {
  attempts: number;
  accuracy: number | null;
  meanWindowMs: number | null; // the challenge: average hit window faced
  meanAbsTimingErrorMs: number | null;
  confidence: Confidence;
}

export interface SkillProfile {
  normalPrecision: Estimate;
  boostedPrecision: Estimate;
  timingConsistency: Estimate;
  timingBias: Estimate;
  reversalAdaptability: Estimate;
  prioritization: Estimate;
  timeManagement: Estimate;
  boostEfficiency: Estimate;
  densityHandling: Estimate;
  contexts: Record<'normalSparse' | 'normalDense' | 'boostedSparse' | 'boostedDense', ContextEstimate>;
}

export const SKILL_SETTINGS = {
  longAlpha: 0.08,
  shortAlpha: 0.3,
  quickFollowUpMs: 500, // a press this soon after a reversal tests adaptability
  denseFrom: 3, // targets on the dial that count as a dense playfield
  lowSamples: 8,
  mediumSamples: 25,
} as const;

export function confidenceOf(samples: number): Confidence {
  const s = SKILL_SETTINGS;
  return samples === 0 ? 'none' : samples < s.lowSamples ? 'low' : samples < s.mediumSamples ? 'medium' : 'high';
}

/**
 * Exponential moving average: EMA = alpha x current + (1 - alpha) x previous.
 * Until 1/alpha samples have arrived it is a plain running mean, so the first sample
 * does not anchor the estimate.
 */
export class Ema {
  value: number | null = null;
  samples = 0;
  constructor(private readonly alpha: number) {}
  add(x: number): void {
    this.samples++;
    const a = Math.max(this.alpha, 1 / this.samples);
    this.value = this.value === null ? x : a * x + (1 - a) * this.value;
  }
}

class Pair {
  readonly long = new Ema(SKILL_SETTINGS.longAlpha);
  readonly short = new Ema(SKILL_SETTINGS.shortAlpha);
  add(x: number): void {
    this.long.add(x);
    this.short.add(x);
  }
  estimate(meaning: string, map: (v: number) => number = (v) => v): Estimate {
    const n = this.long.samples;
    return {
      value: this.long.value === null ? null : map(this.long.value),
      recent: this.short.value === null ? null : map(this.short.value),
      samples: n,
      confidence: confidenceOf(n),
      meaning,
    };
  }
}

class Context {
  attempts = 0;
  hits = 0;
  window = 0;
  windows = 0;
  error = 0;
  errors = 0;
  add(i: SkillInput): void {
    this.attempts++;
    if (i.outcome === 'hit') this.hits++;
    if (i.windowMs !== null) {
      this.window += i.windowMs;
      this.windows++;
    }
    if (i.timingErrorMs !== null) {
      this.error += Math.abs(i.timingErrorMs);
      this.errors++;
    }
  }
  estimate(): ContextEstimate {
    return {
      attempts: this.attempts,
      accuracy: this.attempts ? this.hits / this.attempts : null,
      meanWindowMs: this.windows ? this.window / this.windows : null,
      meanAbsTimingErrorMs: this.errors ? this.error / this.errors : null,
      confidence: confidenceOf(this.attempts),
    };
  }
}

const fixed = (value: number | null, samples: number, meaning: string): Estimate => ({ value, recent: null, samples, confidence: confidenceOf(samples), meaning });

export function estimateSkill(inputs: readonly SkillInput[], totals: SkillTotals): SkillProfile {
  const s = SKILL_SETTINGS;
  const normal = new Pair();
  const boosted = new Pair();
  const error = new Pair(); // signed timing error
  const errorSq = new Pair();
  const quick = new Pair();
  const choice = new Pair();
  const dense = new Pair();
  const contexts = { normalSparse: new Context(), normalDense: new Context(), boostedSparse: new Context(), boostedDense: new Context() };

  for (const i of inputs) {
    if (i.outcome === 'blocked') continue; // ignored by the game; says nothing about aim
    const hit = i.outcome === 'hit' ? 1 : 0;
    const isDense = i.population >= s.denseFrom;
    contexts[`${i.boosted ? 'boosted' : 'normal'}${isDense ? 'Dense' : 'Sparse'}`].add(i);
    if (hit && i.normalizedError !== null) (i.boosted ? boosted : normal).add(i.normalizedError);
    if (i.timingErrorMs !== null) {
      error.add(i.timingErrorMs);
      errorSq.add(i.timingErrorMs * i.timingErrorMs);
    }
    if (i.sinceReversalMs <= s.quickFollowUpMs) quick.add(hit);
    if (i.choiceQuality !== null) choice.add(i.choiceQuality);
    if (isDense) dense.add(hit);
  }

  const spread = (sq: number | null, mean: number | null) => (sq === null || mean === null ? null : Math.sqrt(Math.max(0, sq - mean * mean)));
  const n = error.long.samples;
  const blue = totals.blueHit + totals.blueExpired;
  const normalSeconds = (totals.durationMs - totals.boostMs) / 1000;
  const boostSeconds = totals.boostMs / 1000;
  const boostRatio = boostSeconds >= 1 && normalSeconds >= 1 && totals.normalHits > 0 ? totals.boostedHits / boostSeconds / (totals.normalHits / normalSeconds) : null;
  const precision = (v: number) => 1 - v;

  return {
    normalPrecision: normal.estimate('Closeness to the centre at normal speed: 1 = dead centre, 0 = the very edge.', precision),
    boostedPrecision: boosted.estimate('Closeness to the centre while boosting: 1 = dead centre, 0 = the very edge.', precision),
    timingConsistency: {
      value: spread(errorSq.long.value, error.long.value),
      recent: spread(errorSq.short.value, error.short.value),
      samples: n,
      confidence: confidenceOf(n),
      meaning: 'Spread of timing error in milliseconds. Lower is steadier. Independent of target size and speed.',
    },
    timingBias: error.estimate('Average timing error in milliseconds. Negative = presses early, positive = late.'),
    reversalAdaptability: quick.estimate(`Share of presses that hit when made within ${s.quickFollowUpMs} ms of a reversal.`),
    prioritization: choice.estimate('When several targets were on offer: how the one taken compares with the best start the lookahead found (1 = as good).'),
    timeManagement: fixed(blue ? totals.blueHit / blue : null, blue, 'Share of blue targets collected before they expired.'),
    boostEfficiency: fixed(boostRatio, Math.round(boostSeconds), 'Hits per second while boosting divided by hits per second at normal speed. Above 1 = boosting pays.'),
    densityHandling: dense.estimate(`Share of presses that hit with ${s.denseFrom} or more targets on the dial.`),
    contexts: {
      normalSparse: contexts.normalSparse.estimate(),
      normalDense: contexts.normalDense.estimate(),
      boostedSparse: contexts.boostedSparse.estimate(),
      boostedDense: contexts.boostedDense.estimate(),
    },
  };
}
