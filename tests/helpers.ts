import type { Decision, DecisionRecord, DirectorContext, TargetDirector } from '../src/core/director';
import type { GameCore } from '../src/core/game';
import { arrival } from '../src/core/lookahead';
import type { Target, TargetType } from '../src/core/targets';

export { botRound } from '../src/core/bots';

const NO_SCORES = { pacing: 0, variety: 0, spread: 0, strategic: 0, boost: 0, repetition: 0, congestion: 0 };
const SCRIPTED: DecisionRecord = {
  pattern: 'scripted', patternStep: 0, preferredDistance: 0, candidates: 1, rejected: 0, rejectedUnreachable: 0, rejectedWindow: 0,
  utility: 0, bestUtility: 0, scores: NO_SCORES, shortlist: [], travelDistance: 0, normalArrivalMs: 0, boostedArrivalMs: 0, nextDelayMs: 0,
};

/** Director that spawns a fixed list of targets, one per opportunity, then stops. */
export function scripted(list: { center: number; type?: TargetType; nextDelayMs?: number }[]): TargetDirector & { calls: DirectorContext[] } {
  let i = 0;
  const calls: DirectorContext[] = [];
  return {
    calls,
    decide(ctx): Decision {
      calls.push(ctx);
      const s = list[i++];
      if (!s) return { kind: 'defer', reason: 'population', retryMs: 1e9 };
      return {
        kind: 'spawn',
        spec: { type: s.type ?? 'yellow', center: s.center, pattern: 'scripted' },
        nextDelayMs: s.nextDelayMs ?? 1e9,
        record: SCRIPTED,
      };
    },
  };
}

/** When the needle, continuing as it is now, will overlap the target. */
export function eta(game: GameCore, target: Target, now: number) {
  return arrival(target, game.angleAt(now), game.direction, game.speed, now, game.endsAt);
}
