/**
 * Simple seeded bots that play through the real game core. They exist to exercise the
 * rules and give relative balance numbers; they are far steadier than people.
 * (The full virtual-player models and Monte Carlo engine are Milestone 6.)
 */
import type { GameConfig } from './config';
import { GameCore } from './game';
import { arrival, outlook } from './lookahead';
import type { RecordedInput } from './replay';
import { Rng } from './rng';

export interface BotOptions {
  noiseMs?: number; // half-range of the uniform timing error
  boostChance?: number; // chance of holding boost for a leg
  /**
   * false (default): go for whichever target the needle reaches first.
   * true: go for the first target of the best route found by the lookahead.
   */
  plan?: boolean;
  onStep?: (g: GameCore, now: number) => void;
}

export interface BotProfile extends BotOptions {
  name: string;
}

/** The profiles used by `npm run sim` and the developer dashboard. */
export const BOTS: readonly BotProfile[] = [
  { name: 'sloppy', noiseMs: 90, boostChance: 0.1 },
  { name: 'average', noiseMs: 45, boostChance: 0.3 },
  { name: 'sharp', noiseMs: 15, boostChance: 0.6 },
  { name: 'near-perfect, always boosting', noiseMs: 4, boostChance: 1 },
];

/** Play one round. Returns the finished game and the effective inputs, ready to replay. */
export function botRound(config: GameConfig, seed: number, opts: BotOptions = {}): { game: GameCore; inputs: RecordedInput[] } {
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
    if (opts.plan) {
      const look = outlook(game.targets, { angle: game.angleAt(from), dir: game.direction, t: from }, config.core, {
        ...config.prediction,
        deadline: game.endsAt,
        speeds: [game.boosted],
      });
      const first = look.options[0] && game.targets.find((x) => x.id === look.options[0].steps[0].id);
      if (first) best = arrival(first, game.angleAt(from), game.direction, game.speed, from, game.endsAt);
    } else {
      for (const target of game.targets) {
        const a = arrival(target, game.angleAt(from), game.direction, game.speed, from, game.endsAt);
        if (a.reachable && (!best || a.entryTime < best.entryTime)) best = a;
      }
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
