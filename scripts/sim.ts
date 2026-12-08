/**
 * Quick balance check: runs simple seeded bots of different skill through the real
 * game core and prints averages. A precursor to the full simulation engine (Milestone 6);
 * the bots are far more consistent than people, so read the numbers as relative.
 *
 *   npm run sim              (V2 default)
 *   npm run sim -- reference (the footage-measured rule set)
 */
import type { Summary } from '../src/core/game';
import { presetById, presetConfig } from '../src/core/presets';
import { botRound } from '../tests/helpers';

// The preset id is the first argument; read it without needing Node's type definitions.
const argv = (globalThis as { process?: { argv: string[] } }).process?.argv ?? [];
const preset = presetById(argv[2]);
const config = presetConfig(preset.id, { maxSessionMs: 600_000 });
console.log(`rule set: ${preset.label}`);
const SESSIONS = 60;
const bots = [
  { name: 'sloppy', noiseMs: 90, boostChance: 0.1 },
  { name: 'average', noiseMs: 45, boostChance: 0.3 },
  { name: 'sharp', noiseMs: 15, boostChance: 0.6 },
  { name: 'near-perfect, always boosting', noiseMs: 4, boostChance: 1 },
];

console.log('bot'.padEnd(31), 'score  time(s) max(s)  accuracy  hits/s  recovery  avg pop  expired');
for (const bot of bots) {
  const rows: Summary[] = [];
  for (let seed = 1; seed <= SESSIONS; seed++) rows.push(botRound(config, seed, bot).game.summary());
  const avg = (f: (s: Summary) => number) => rows.reduce((a, s) => a + f(s), 0) / rows.length;
  const spawned = avg((s) => s.spawnedYellow + s.spawnedBlue);
  console.log(
    bot.name.padEnd(31),
    avg((s) => s.score).toFixed(0).padStart(5),
    avg((s) => s.durationMs / 1000).toFixed(1).padStart(8),
    Math.max(...rows.map((s) => s.durationMs / 1000)).toFixed(1).padStart(6),
    `${(avg((s) => s.accuracy) * 100).toFixed(0)}%`.padStart(9),
    avg((s) => s.hitsPerSecond).toFixed(2).padStart(7),
    avg((s) => s.timeRecoveryRatio).toFixed(2).padStart(9),
    avg((s) => s.averagePopulation).toFixed(2).padStart(8),
    `${((avg((s) => s.expiredYellow + s.expiredBlue) / spawned) * 100).toFixed(0)}%`.padStart(8),
  );
}
