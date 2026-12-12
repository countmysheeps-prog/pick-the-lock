/**
 * Developer dashboard: the live readout, the on-dial predictions and the tools
 * (pause, single-event step, seed loading, replay, telemetry export, bot runs,
 * configuration comparison).
 *
 * It only reads the game and asks the shell to do things; it cannot change a rule.
 * Production builds leave it out entirely (see DEVTOOLS in main.ts).
 */
import { BOTS, botRound } from '../core/bots';
import { createConfig, GAME_VERSION, GENERATOR_VERSION, type GameConfig } from '../core/config';
import type { GameCore, Summary } from '../core/game';
import { outlook, reach, type Fate, type Outlook } from '../core/lookahead';
import { coveredDegrees } from '../core/occupancy';
import { presetById, presetConfig, PRESETS, type PresetId } from '../core/presets';
import { replay, type Recording } from '../core/replay';
import type { Estimate, SkillProfile } from '../core/skill';
import { buildTelemetry, liveSkill, type SessionInfo } from '../core/telemetry';
import type { DebugOverlay } from './render';

/** What the dashboard needs from the browser shell. */
export interface DevHost {
  game(): GameCore | null;
  recording(): Recording | null;
  session(): SessionInfo | null;
  state(): 'menu' | 'countdown' | 'playing' | 'results';
  paused(): boolean;
  replaying(): boolean;
  setPaused(paused: boolean): void;
  step(): void;
  playRecording(rec: Recording): void;
  /** The settings on the menu as a config, or null if they are invalid. */
  menuConfig(): GameConfig | null;
  presetId(): PresetId;
}

const FATE_COLOR: Record<Fate, string> = {
  comfortable: '#9fe870',
  tight: '#ffc533',
  'boost-only': '#ff9d42',
  'reverse-only': '#c59bff',
  lost: '#77808f',
};
const SIM_ROUNDS = 12;
const SIM_CAP_MS = 300_000;
/** The dial moves aside for the dashboard only when at least this much width is left for it. */
const MIN_DIAL_PX = 420;
const SKILL_REFRESH_MS = 400;

const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const num = (v: number | null, digits = 0) => (v === null || !Number.isFinite(v) ? '—' : v.toFixed(digits));
const ms = (v: number) => (Number.isFinite(v) ? `${Math.round(v)}`.padStart(5) : '    —');
const tick = () => new Promise<void>((resolve) => setTimeout(resolve));

function button(label: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.title = title;
  b.addEventListener('click', () => {
    onClick();
    b.blur(); // keep Space and Enter for the game
  });
  return b;
}

export class DevTools {
  private readonly readout = document.createElement('pre');
  private readonly output = document.createElement('pre');
  private readonly status = document.createElement('span');
  private readonly seedInput = document.createElement('input');
  private readonly pauseBtn: HTMLButtonElement;
  private readonly needsRound: HTMLButtonElement[];
  private readonly heavy: HTMLButtonElement[];
  private skill: SkillProfile | null = null;
  private skillFor: GameCore | null = null;
  private skillEvents = -1;
  private skillAt = 0;
  private busy = false;

  constructor(
    private readonly host: DevHost,
    private readonly root: HTMLElement,
  ) {
    const bar = document.createElement('div');
    bar.className = 'dev-bar';
    this.pauseBtn = button('Pause', 'Freeze the game clock (P)', () => host.setPaused(!host.paused()));
    const stepBtn = button('Step', 'While paused: advance to the next game event (.)', () => host.step());
    const replayBtn = button('Replay', 'Check the last round replays identically, then watch it', () => this.replayLast());
    const saveBtn = button('Save telemetry', 'Download the full record of this round as JSON', () => void this.exportTelemetry('save'));
    const copyBtn = button('Copy telemetry', 'Copy the full record of this round to the clipboard', () => void this.exportTelemetry('copy'));
    const simBtn = button('Run bots', 'Play bot rounds with the settings on the menu', () => void this.runBots(false));
    const cmpBtn = button('Compare', 'Run the bots on these settings and on the other rule set', () => void this.runBots(true));
    this.needsRound = [replayBtn, saveBtn, copyBtn];
    this.heavy = [simBtn, cmpBtn];

    const seedLabel = document.createElement('label');
    seedLabel.textContent = 'Seed ';
    this.seedInput.inputMode = 'numeric';
    this.seedInput.placeholder = 'random';
    this.seedInput.title = 'Seed for the next round; leave empty for a random one';
    this.seedInput.setAttribute('aria-label', 'Seed for the next round');
    seedLabel.append(this.seedInput);

    const closeBtn = button('Close', 'Hide the dashboard (`)', () => this.toggle());
    bar.append(this.pauseBtn, stepBtn, replayBtn, saveBtn, copyBtn, simBtn, cmpBtn, seedLabel, closeBtn);
    this.status.className = 'dev-status';
    this.status.setAttribute('role', 'status');
    this.readout.className = 'dev-readout';
    this.output.className = 'dev-output';
    this.output.hidden = true;
    root.append(bar, this.status, this.readout, this.output);
  }

  get open(): boolean {
    return !this.root.hidden;
  }

  /** Width the dial should leave clear on the left, or 0 when the screen is too narrow to share. */
  get inset(): number {
    if (!this.open) return 0;
    const right = this.root.getBoundingClientRect().right + 8;
    return window.innerWidth - right >= MIN_DIAL_PX ? right : 0;
  }

  toggle(): void {
    this.root.hidden = !this.root.hidden;
  }

  /** The seed typed into the dashboard for the next round, or null for a random one. */
  seed(): number | null {
    const raw = this.seedInput.value.trim();
    if (raw === '') return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 && n <= 0xffffffff ? n : null;
  }

  private say(text: string): void {
    this.status.textContent = text;
  }

  // ---------- Tools ----------

  private replayLast(): void {
    const rec = this.host.recording();
    const game = this.host.game();
    if (!rec || !game) return this.say('No round to replay yet.');
    const again = replay(rec);
    const live = game.over ? game : null;
    const same = live ? JSON.stringify(again.summary()) === JSON.stringify(live.summary()) && again.log.length === live.log.length : null;
    this.say(
      same === null
        ? `Replaying ${rec.inputs.length} inputs from seed ${rec.seed}.`
        : same
          ? `Replay verified: identical outcome (${again.score.toLocaleString('en-US')} points, ${again.log.length} events). Now showing it.`
          : 'Replay DIFFERS from the original round. This is a bug.',
    );
    this.host.playRecording(rec);
  }

  private async exportTelemetry(how: 'save' | 'copy'): Promise<void> {
    const game = this.host.game();
    const session = this.host.session();
    if (!game || !session) return this.say('No round to export yet.');
    const data = buildTelemetry(game, session, this.host.recording()?.inputs);
    const json = JSON.stringify(data, null, 1);
    const size = `${Math.round(json.length / 1024)} KB`;
    try {
      if (how === 'copy') {
        await navigator.clipboard.writeText(json);
        this.say(`Telemetry copied (${size}, ${data.inputs.length} inputs, ${data.targets.length} targets).`);
      } else {
        const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `pick-the-lock-${session.id}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        this.say(`Telemetry saved as ${a.download} (${size}). If nothing downloaded, use Copy telemetry.`);
      }
    } catch {
      // Embedded pages often block downloads and the clipboard. Show the record instead.
      this.output.textContent = json;
      this.output.hidden = false;
      this.say(`This page cannot ${how === 'copy' ? 'use the clipboard' : 'download files'}. The record (${size}) is shown below: select it and copy.`);
    }
  }

  private async simulate(config: GameConfig, onProgress: (done: number) => void): Promise<Summary[][]> {
    const rows: Summary[][] = [];
    let done = 0;
    for (const bot of BOTS) {
      const out: Summary[] = [];
      for (let seed = 1; seed <= SIM_ROUNDS; seed++) {
        out.push(botRound(config, seed, bot).game.summary());
        onProgress(++done);
        if (done % 3 === 0) await tick(); // let the page breathe
      }
      rows.push(out);
    }
    return rows;
  }

  private async runBots(compare: boolean): Promise<void> {
    if (this.busy) return;
    const menu = this.host.menuConfig();
    if (!menu) return this.say('The settings on the menu are not valid.');
    const id = this.host.presetId();
    const sets: { label: string; config: GameConfig }[] = [{ label: `${presetById(id).label}, as set on the menu`, config: capped(menu, SIM_CAP_MS) }];
    if (compare) {
      const other = PRESETS.find((p) => p.id !== id)!;
      sets.push({ label: other.label, config: presetConfig(other.id, { maxSessionMs: SIM_CAP_MS }) });
    }
    this.busy = true;
    const total = sets.length * BOTS.length * SIM_ROUNDS;
    try {
      const results: Summary[][][] = [];
      for (let i = 0; i < sets.length; i++) {
        results.push(await this.simulate(sets[i].config, (done) => this.say(`Running bots: ${i * BOTS.length * SIM_ROUNDS + done} of ${total} rounds`)));
      }
      const lines = [`BOTS  ${SIM_ROUNDS} rounds each, same seeds, rounds capped at ${SIM_CAP_MS / 1000} s`];
      sets.forEach((set, i) => {
        lines.push('', `${compare ? (i === 0 ? 'A' : 'B') : 'Settings'}: ${set.label}`, table(results[i]));
      });
      if (compare) lines.push('', 'DIFFERENCES  A -> B', ...diffConfig(sets[0].config, sets[1].config));
      this.output.textContent = lines.join('\n');
      this.output.hidden = false;
      this.say('Bot run finished. Bots are far steadier than people: read the numbers as relative.');
    } finally {
      this.busy = false;
    }
  }

  // ---------- Per frame ----------

  /** Refresh the readout and return what to draw on the dial. */
  frame(t: number, wallNow: number): DebugOverlay | null {
    const game = this.host.game();
    const state = this.host.state();
    const active = state === 'playing';
    this.pauseBtn.textContent = this.host.paused() ? 'Resume' : 'Pause';
    this.pauseBtn.disabled = !active;
    for (const b of this.needsRound) b.disabled = !game || state === 'countdown';
    for (const b of this.heavy) b.disabled = this.busy || (active && !this.host.paused());
    if (!game) {
      this.readout.textContent = `v${GAME_VERSION}  generator ${GENERATOR_VERSION}\nStart a round to see the game state.\nP pause   . step   \` close`;
      return null;
    }

    const c = game.config;
    const core = c.core;
    const needle = game.needleAt(t);
    const angle = needle.angle;
    // Ground the needle covers in the next second if nothing is pressed (less while it crawls).
    const aheadMs = needle.slow ? needle.slow.travelMs + Math.max(0, 1000 - (needle.slow.until - t)) : 1000;
    const look = outlook(game.targets, needle, core, { ...c.prediction, deadline: game.endsAt, readyAt: game.cooldownUntil });
    const density = game.densityAt(t);
    const rules = game.spawnRules;
    const sum = game.summary();

    // The skill estimate is the only costly part: refresh it when something was pressed.
    if (this.skillFor !== game) this.output.hidden = true; // a new round: put the last bot table away
    if (this.skillFor !== game || (game.log.length !== this.skillEvents && wallNow - this.skillAt > SKILL_REFRESH_MS)) {
      this.skill = liveSkill(game);
      this.skillFor = game;
      this.skillEvents = game.log.length;
      this.skillAt = wallNow;
    }

    const reaches = game.targets.map((x) => ({ x, r: reach(x, needle, core, { deadline: game.endsAt, readyAt: game.cooldownUntil, minWindowMs: c.prediction.minWindowMs }) }));
    this.readout.textContent = [...this.header(game, t, sum), ...this.playfield(game, t, density, rules), ...this.director(game), ...this.outlook(look, t), ...this.player(game, sum), '', ...targetRows(game, t, reaches)].join('\n');

    return {
      labels: reaches.map(({ x, r }) => ({ center: x.center, text: `#${x.id} ${((x.expireTime - t) / 1000).toFixed(1)}s`, color: FATE_COLOR[r.fate] })),
      sweep: game.over ? null : { from: angle, degrees: Math.min((game.speed * aheadMs) / 1000, 340) },
      legs: (look.options[0]?.steps ?? []).map((s, i, all) => ({
        from: i === 0 ? angle : all[i - 1].angle,
        to: s.angle,
        dir: (i % 2 === 0 ? game.direction : -game.direction) as 1 | -1,
        boosted: s.boosted,
      })),
    };
  }

  private header(game: GameCore, t: number, sum: Summary): string[] {
    const flags = [this.host.paused() ? 'PAUSED' : '', this.host.replaying() ? 'REPLAY' : '', game.over ? 'OVER' : ''].filter(Boolean).join(' ');
    return [
      `v${GAME_VERSION}  config ${game.config.version}  ${GENERATOR_VERSION}  seed ${game.seed}  ${flags}`,
      `NEEDLE     ${game.angleAt(t).toFixed(1)}°  ${game.direction === 1 ? 'clockwise' : 'anticlockwise'}  ${game.speed}°/s ${game.boosted ? '(boost)' : '(normal)'}  cooldown ${game.cooldownRemainingAt(t).toFixed(0)} ms${game.crawlingAt(t) ? '  CRAWLING' : ''}`,
      `TIME       ${(game.remainingAt(t) / 1000).toFixed(2)} s left  played ${(t / 1000).toFixed(1)} s  recovery ${sum.timeRecoveryRatio.toFixed(2)}`,
    ];
  }

  private playfield(game: GameCore, t: number, d: ReturnType<GameCore['densityAt']>, rules: GameCore['spawnRules']): string[] {
    const defers: Record<string, number> = {};
    for (const e of game.log) if (e.kind === 'defer') defers[e.reason] = (defers[e.reason] ?? 0) + 1;
    const band = !game.config.density.enabled ? 'controller switched off' : rules.density ? `band ${rules.density[0]}–${rules.density[1]}` : 'no band';
    const covered = coveredDegrees(game.targets.map((x) => ({ center: x.center, half: game.widthOf(x, t) / 2 })));
    return [
      `PACING     stage ${rules.name} (${rules.stage + 1}/${game.config.phases.length})  beat ${rules.beat}, ${Math.max(0, (game.beatEndsAt - t) / 1000).toFixed(1)} s left`,
      `           rules ${rules.minTargets}–${rules.maxTargets} targets  cover ≤${Math.round(rules.maxCoverage * 100)}%  spawn every ${Math.round(rules.spawnIntervalMs[0])}–${Math.round(rules.spawnIntervalMs[1])} ms`,
      `PLAYFIELD  ${d.population} active (${d.blue} blue)  cover ${Math.round((covered / 360) * 100)}%  free ${Math.round(d.freeDegrees)}°  widest gap ${Math.round(d.largestGap)}°`,
      `           reachable ${d.reachable} normal / ${d.reachableBoosted} boosted / ${d.afterReversal} after a reversal  avg life left ${(d.meanRemainingMs / 1000).toFixed(1)} s`,
      `DENSITY    ${d.effective.toFixed(2)} live opportunities  smoothed ${game.smoothedDensity.toFixed(2)}  ${band}  policy ${game.densityPolicy}`,
      `SCHEDULER  next spawn ${ms(game.nextSpawnAt - t)} ms  next event ${ms(game.nextEventAt - t)} ms  deferred ${JSON.stringify(defers)}`,
    ];
  }

  private director(game: GameCore): string[] {
    let last: Extract<GameCore['log'][number], { kind: 'spawn' }> | null = null;
    const recent: string[] = [];
    for (let i = game.log.length - 1; i >= 0; i--) {
      const e = game.log[i];
      if (e.kind !== 'spawn') continue;
      last ??= e;
      if (recent.length < 8) recent.unshift(`${e.target.pattern}${e.target.type === 'blue' ? '*' : ''}`);
      else break;
    }
    const d = last?.decision;
    if (!last || !d) return ['DIRECTOR   no spawn yet'];
    const s = d.scores;
    const f = (v: number) => v.toFixed(2).replace(/^0/, '');
    return [
      `DIRECTOR   ${d.pattern} step ${d.patternStep + 1}  wanted ${d.preferredDistance.toFixed(0)}° got ${d.travelDistance.toFixed(0)}°  next in ${Math.round(d.nextDelayMs)} ms`,
      `           utility ${d.utility.toFixed(2)} (best ${d.bestUtility.toFixed(2)})  pace ${f(s.pacing)} vary ${f(s.variety)} spread ${f(s.spread)} strat ${f(s.strategic)} boost ${f(s.boost)} rep ${f(s.repetition)} crowd ${f(s.congestion)}`,
      `           ${d.candidates} candidates, ${d.rejected} rejected (${d.rejectedUnreachable} unreachable, ${d.rejectedWindow} window)  best: ${d.shortlist.map((x) => `${x.center.toFixed(0)}°=${x.utility.toFixed(2)}`).join(' ')}`,
      `           recent spawns (* = blue): ${recent.join(' ')}`,
    ];
  }

  private outlook(look: Outlook, t: number): string[] {
    const best = look.options[0];
    if (!best) return ['OUTLOOK    nothing reachable'];
    const route = best.steps.map((s) => `#${s.id}${s.boosted ? 'b' : ''}`).join(' > ');
    const spread = look.alternatives < 2 ? '' : Number.isFinite(look.spreadMs) ? `  second-best start costs ${Math.round(look.spreadMs)} ms` : '  second-best start collects fewer';
    return [
      `OUTLOOK    ${look.alternatives} possible next target${look.alternatives === 1 ? '' : 's'}  trade-off ${look.tradeoff ? 'yes' : 'no'}${spread}`,
      `           best route ${route}  done in ${((best.endTime - t) / 1000).toFixed(2)} s  first hit in ${Math.round(look.firstHitAt - t)} ms${look.truncated ? '  (search budget reached)' : ''}`,
    ];
  }

  private player(game: GameCore, sum: Summary): string[] {
    const presses = game.log.filter((e) => e.kind === 'hit' || e.kind === 'miss');
    const last = presses[presses.length - 1];
    const lastText = !last
      ? '—'
      : last.kind === 'hit'
        ? `${last.timingErrorMs.toFixed(1)} ms (${last.grade}${last.closeness === 'clean' ? '' : `, ${last.closeness === 'hair' ? 'by a hair' : 'close'}`}), ${last.edgeMarginMs.toFixed(1)} ms to spare`
        : last.kind === 'miss' && last.angularError !== null
          ? `miss by ${last.angularError.toFixed(1)}°${last.intendedTargetId === null ? ' (intent unclear)' : ''}`
          : 'miss';
    const recent = presses.slice(-10);
    const recentHits = recent.filter((e) => e.kind === 'hit');
    const recentErr = recentHits.reduce((a, e) => a + (e.kind === 'hit' ? Math.abs(e.timingErrorMs) : 0), 0) / (recentHits.length || 1);
    const k = this.skill;
    const est = (e: Estimate | undefined, show: (v: number) => string) => (!e || e.value === null ? '—' : `${show(e.value)} [${e.confidence}]`);
    return [
      `PLAYER     accuracy ${pct(sum.hits + sum.misses ? sum.accuracy : null)} (normal ${pct(sum.normalHits + sum.normalMisses ? sum.normalAccuracy : null)}, boosted ${pct(sum.boostedHits + sum.boostedMisses ? sum.boostedAccuracy : null)})  last ${lastText}`,
      `           last 10: ${pct(recent.length ? recentHits.length / recent.length : null)} hit, ${num(recentHits.length ? recentErr : null)} ms off   inputs ${this.host.recording()?.inputs.length ?? 0}`,
      `           close calls ${sum.closeCalls} (${sum.hairHits} by a hair)  narrowest ${sum.closestMarginMs === null ? '—' : `${sum.closestMarginMs.toFixed(1)} ms`}`,
      `SKILL      precision normal ${est(k?.normalPrecision, (v) => v.toFixed(2))}  boosted ${est(k?.boostedPrecision, (v) => v.toFixed(2))}`,
      `           timing spread ${est(k?.timingConsistency, (v) => `${v.toFixed(0)} ms`)}  bias ${est(k?.timingBias, (v) => `${v > 0 ? '+' : ''}${v.toFixed(0)} ms`)}`,
      `           after reversal ${est(k?.reversalAdaptability, pct)}  choices ${est(k?.prioritization, (v) => v.toFixed(2))}  dense dial ${est(k?.densityHandling, pct)}`,
      `           blue collected ${est(k?.timeManagement, pct)}  boost pays x${est(k?.boostEfficiency, (v) => v.toFixed(2))}`,
    ];
  }
}

function targetRows(game: GameCore, t: number, reaches: { x: GameCore['targets'][number]; r: ReturnType<typeof reach> }[]): string[] {
  if (!reaches.length) return ['(no targets)'];
  const at = (a: { reachable: boolean; entryTime: number }) => ms(a.reachable ? a.entryTime - t : NaN);
  return [
    ' id  type    width   age  left   reach normal/boost/reversed  window  outlook',
    ...reaches.map(
      ({ x, r }) =>
        `#${String(x.id).padEnd(3)} ${x.type.padEnd(6)} ${game.widthOf(x, t).toFixed(1).padStart(5)}° ${ms(t - x.spawnTime)} ${ms(x.expireTime - t)}   ${at(r.normal)} /${at(r.boosted)} /${at(r.reversed)}        ${ms(r.normal.windowMs)}  ${r.fate}`,
    ),
  ];
}

/** The same config with bot rounds stopped at the cap, unless it already has a tighter limit. */
function capped(c: GameConfig, capMs: number): GameConfig {
  if (c.core.maxSessionMs > 0 && c.core.maxSessionMs <= capMs) return c;
  return createConfig({ ...c, core: { ...c.core, maxSessionMs: capMs } });
}

function table(rows: Summary[][]): string {
  const avg = (list: Summary[], f: (s: Summary) => number) => list.reduce((a, s) => a + f(s), 0) / list.length;
  const out = ['bot                              score  time(s)  accuracy  hits/s  recovery  targets  expired'];
  rows.forEach((list, i) => {
    const spawned = avg(list, (s) => s.spawnedYellow + s.spawnedBlue);
    out.push(
      [
        BOTS[i].name.padEnd(30),
        Math.round(avg(list, (s) => s.score)).toLocaleString('en-US').padStart(8),
        avg(list, (s) => s.durationMs / 1000).toFixed(1).padStart(8),
        `${(avg(list, (s) => s.accuracy) * 100).toFixed(0)}%`.padStart(9),
        avg(list, (s) => s.hitsPerSecond).toFixed(2).padStart(7),
        avg(list, (s) => s.timeRecoveryRatio).toFixed(2).padStart(9),
        avg(list, (s) => s.averagePopulation).toFixed(2).padStart(8),
        `${((avg(list, (s) => s.expiredYellow + s.expiredBlue) / spawned) * 100).toFixed(0)}%`.padStart(8),
      ].join(' '),
    );
  });
  return out.join('\n');
}

/** Every setting that differs between two configs, one per line. */
export function diffConfig(a: GameConfig, b: GameConfig): string[] {
  const flat = (c: GameConfig): Map<string, string> => {
    const out = new Map<string, string>();
    const walk = (value: unknown, path: string) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
      } else {
        out.set(path, JSON.stringify(value));
      }
    };
    walk({ core: c.core, precision: c.precision, generation: c.generation, pacing: c.pacing, density: c.density, prediction: c.prediction }, '');
    out.set('phases', `${c.phases.length} stages (${c.phases[0].name} … ${c.phases[c.phases.length - 1].name}), up to ${Math.max(...c.phases.map((p) => p.maxTargets))} targets`);
    return out;
  };
  const fa = flat(a);
  const fb = flat(b);
  const lines: string[] = [];
  for (const key of new Set([...fa.keys(), ...fb.keys()])) {
    if (fa.get(key) !== fb.get(key)) lines.push(`${key.padEnd(34)} ${fa.get(key) ?? '—'} -> ${fb.get(key) ?? '—'}`);
  }
  return lines.length ? lines : ['(no differences)'];
}
