import { type GameConfig } from '../src/core/config';
import type { Decision, DirectorContext, TargetDirector } from '../src/core/director';
import { GameCore } from '../src/core/game';
import { arrival } from '../src/core/lookahead';
import type { RecordedInput } from '../src/core/replay';
import { Rng } from '../src/core/rng';
import type { Target, TargetType } from '../src/core/targets';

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
        record: { pattern: 'scripted', patternStep: 0, preferredDistance: 0, candidates: 1, rejected: 0, utility: 0, bestUtility: 0, travelDistance: 0, normalArrivalMs: 0, boostedArrivalMs: 0 },
      };
    },
  };
}

/** When the needle, continuing as it is now, will overlap the target. */
export function eta(game: GameCore, target: Target, now: number) {
  return arrival(target, game.angleAt(now), game.direction, game.speed, now, game.endsAt);
}

/**
 * A simple seeded bot: aims for whichever target it will reach first, presses near the
 * middle of the window with timing noise, and sometimes boosts. Returns the effective inputs.
 */
export function botRound(
  config: GameConfig,
  seed: number,
  opts: { noiseMs?: number; boostChance?: number; onStep?: (g: GameCore, now: number) => void } = {},
): { game: GameCore; inputs: RecordedInput[] } {
  const game = new GameCore(config, seed);
  const noise = new Rng(seed ^ 0x5bd1e995);
  const inputs: RecordedInput[] = [];
  let now = 0;
  let guard = 0;
  while (!game.over && guard++ < 20000) {
    game.advanceTo(now);
    if (game.over) break;
    opts.onStep?.(game, now);
    const wantBoost = noise.next() < (opts.boostChance ?? 0.3);
    if (wantBoost !== game.boosted) {
      inputs.push({ t: now, type: wantBoost ? 'boostOn' : 'boostOff' });
      game.setBoost(wantBoost, now);
    }
    const from = Math.max(now, now + game.cooldownRemainingAt(now));
    let best: { entryTime: number; exitTime: number } | null = null;
    for (const target of game.targets) {
      const a = arrival(target, game.angleAt(from), game.direction, game.speed, from, game.endsAt);
      if (a.reachable && (!best || a.entryTime < best.entryTime)) best = a;
    }
    if (!best) {
      now += 40;
      continue;
    }
    const n = opts.noiseMs ?? 30;
    const pressAt = Math.max(from, (best.entryTime + best.exitTime) / 2 + noise.range(-n, n));
    // New targets may appear before then; re-plan at the next spawn if it comes first.
    if (game.nextSpawnAt < pressAt - 1 && game.nextSpawnAt > now) {
      now = game.nextSpawnAt;
      continue;
    }
    now = pressAt;
    inputs.push({ t: now, type: 'press' });
    game.press(now);
  }
  game.advanceTo(Number.MAX_SAFE_INTEGER);
  return { game, inputs };
}
