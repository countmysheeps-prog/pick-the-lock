/**
 * ReplayEngine — a round is fully described by its config, seed and timestamped inputs.
 * Recorded timestamps are the effective ones (after clamping to the core clock), so a
 * replay needs no frame timing to reproduce the round exactly.
 */
import type { GameConfig } from './config';
import { createConfig } from './config';
import { GameCore, type GameEvent } from './game';

export type RecordedInput = { t: number; type: 'press' | 'boostOn' | 'boostOff' };

export interface Recording {
  config: GameConfig;
  seed: number;
  inputs: RecordedInput[];
}

export function applyInput(game: GameCore, input: RecordedInput): GameEvent[] {
  switch (input.type) {
    case 'press':
      return game.press(input.t);
    case 'boostOn':
      return game.setBoost(true, input.t);
    case 'boostOff':
      return game.setBoost(false, input.t);
  }
}

/** Re-run a recording from scratch. Identical recordings always produce identical games. */
export function replay(rec: Recording): GameCore {
  const game = new GameCore(createConfig(rec.config), rec.seed);
  for (const input of rec.inputs) applyInput(game, input);
  game.advanceTo(Number.MAX_SAFE_INTEGER);
  return game;
}
