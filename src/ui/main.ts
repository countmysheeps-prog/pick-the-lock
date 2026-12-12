/**
 * Browser shell: input timestamps, the frame loop, menus and results.
 * Game rules live in src/core; this file only feeds it timestamped inputs and draws.
 */
import type { CoreConfig, GameConfig } from '../core/config';
import { GameCore, type GameEvent, type Summary } from '../core/game';
import { DEFAULT_PRESET, presetById, presetConfig, presetCore, PRESETS, REFERENCE, type PresetId } from '../core/presets';
import { applyInput, type RecordedInput, type Recording } from '../core/replay';
import { randomSeed, stream } from '../core/rng';
import type { SessionInfo } from '../core/telemetry';
import { Sfx } from './audio';
import { DevTools } from './dev';
import { Renderer } from './render';

/**
 * The developer dashboard is compiled out of production builds:
 * `npm run build:production` sets VITE_DEVTOOLS=off, which makes this a constant false.
 */
const DEVTOOLS = import.meta.env.VITE_DEVTOOLS !== 'off';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('stage');
const menu = $('menu');
const results = $('results');
const touchEl = $('touch');

const sfx = new Sfx();
const renderer = new Renderer(canvas, stream(0, 'cosmetic'));

// ---------- Persistence (optional: the game works without storage) ----------
const store = {
  get<T>(key: string): T | null {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  },
  set(key: string, value: unknown): void {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage unavailable */
    }
  },
};
const SETTINGS_KEY = 'ptl.settings.v2';
const DENSITY_KEY = 'ptl.density.v2';
const PRESET_KEY = 'ptl.preset.v2';
let presetId: PresetId = presetById(store.get<string>(PRESET_KEY)).id;
// Personal bests are kept per rule set and per settings. The crawl and the density switch
// are added to the key only when they differ from the plain game, so earlier bests still count.
const bestKey = (c: GameConfig) => {
  const { missCrawlMs, missCrawlLostMs, ...core } = c.core;
  const crawl = missCrawlMs > 0 ? `:crawl${missCrawlMs}/${missCrawlLostMs}` : '';
  const density = c.density.enabled ? '' : ':density-off';
  return `ptl.best.v2:${presetId === DEFAULT_PRESET ? '' : `${presetId}:`}${JSON.stringify(core)}${crawl}${density}`;
};
const num = (n: number) => n.toLocaleString('en-US');

// ---------- Settings form ----------
interface Field {
  key: keyof CoreConfig;
  label: string;
  scale: number; // stored value = shown value * scale
  step: number;
}
const FIELDS: Field[] = [
  { key: 'normalSpeed', label: 'Normal speed (°/s)', scale: 1, step: 0.5 },
  { key: 'boostedSpeed', label: 'Boosted speed (°/s)', scale: 1, step: 0.5 },
  { key: 'startTimeMs', label: 'Starting time (s)', scale: 1000, step: 1 },
  { key: 'yellowWidth', label: 'Yellow target width (°)', scale: 1, step: 0.1 },
  { key: 'blueWidth', label: 'Blue target width (°)', scale: 1, step: 0.1 },
  { key: 'shrinkRate', label: 'Target shrink rate (°/s)', scale: 1, step: 0.05 },
  { key: 'missCooldownMs', label: 'Miss cooldown (ms)', scale: 1, step: 50 },
  { key: 'yellowPoints', label: 'Yellow points', scale: 1, step: 1 },
  { key: 'bluePoints', label: 'Blue points', scale: 1, step: 1 },
  { key: 'blueTimeMs', label: 'Blue time bonus (s)', scale: 1000, step: 0.1 },
  { key: 'maxSessionMs', label: 'Round length limit (s, 0 = none)', scale: 1000, step: 10 },
];
const form = $<HTMLFormElement>('settings-form');
const errorEl = $('settings-error');
/** The crawl lasts as long as the miss cooldown and costs this share of it, as measured in the reference footage. */
const CRAWL_LOST_SHARE = REFERENCE.missLostMs / REFERENCE.missStallMs;

function addSwitch(id: string, text: string, checked: boolean, disabled = false): void {
  const label = document.createElement('label');
  label.textContent = text;
  label.htmlFor = id;
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = id;
  input.checked = checked;
  input.disabled = disabled;
  form.append(label, input);
}

function fillForm(core: CoreConfig, densityOn = store.get<boolean>(DENSITY_KEY) ?? true): void {
  form.innerHTML = '';
  for (const f of FIELDS) {
    const label = document.createElement('label');
    label.textContent = f.label;
    label.htmlFor = `f-${f.key}`;
    const input = document.createElement('input');
    input.type = 'number';
    input.id = `f-${f.key}`;
    input.step = String(f.step);
    input.min = '0';
    input.value = String(core[f.key] / f.scale);
    form.append(label, input);
  }
  addSwitch('f-crawl', 'Needle crawls after a miss', core.missCrawlMs > 0);
  // Only rule sets whose stages set a density band have a controller to switch.
  const hasBands = presetConfig(presetId).phases.some((p) => p.density);
  addSwitch('f-density', hasBands ? 'Density controller' : 'Density controller (not used by this rule set)', hasBands && densityOn, !hasBands);
}
function formCore(): Partial<CoreConfig> {
  const core: Partial<CoreConfig> = {};
  for (const f of FIELDS) core[f.key] = Number($<HTMLInputElement>(`f-${f.key}`).value) * f.scale;
  const crawl = $<HTMLInputElement>('f-crawl').checked;
  const cooldown = core.missCooldownMs ?? 0;
  core.missCrawlMs = crawl ? cooldown : 0;
  core.missCrawlLostMs = crawl ? Math.round(cooldown * CRAWL_LOST_SHARE) : 0;
  return core;
}
/** The density switch as shown; a rule set without bands leaves the stored choice alone. */
function formDensity(): boolean {
  const input = $<HTMLInputElement>('f-density');
  return input.disabled ? (store.get<boolean>(DENSITY_KEY) ?? true) : input.checked;
}
function formConfig(): GameConfig {
  return presetConfig(presetId, formCore(), { density: { enabled: formDensity() } });
}
function readConfig(): GameConfig | null {
  try {
    const config = formConfig();
    errorEl.textContent = '';
    store.set(SETTINGS_KEY, formCore());
    store.set(DENSITY_KEY, formDensity());
    return config;
  } catch (err) {
    errorEl.textContent = (err as Error).message.replace('Invalid configuration: ', '').split('; ').join('. ') + '.';
    $<HTMLDetailsElement>('settings').open = true;
    return null;
  }
}
fillForm({ ...presetCore(presetId), ...(store.get<Partial<CoreConfig>>(SETTINGS_KEY) ?? {}) });
form.addEventListener('submit', (e) => e.preventDefault());
form.addEventListener('input', updateBestLine);
$('reset').addEventListener('click', () => {
  fillForm(presetCore(presetId), true);
  errorEl.textContent = '';
  updateBestLine();
});

function updateBestLine(): void {
  let text = '';
  try {
    const best = store.get<number>(bestKey(formConfig()));
    if (best !== null) text = `Personal best with these settings: ${num(best)}`;
  } catch {
    /* invalid settings: no best to show */
  }
  $('best-line').textContent = text;
}

// ---------- Rule sets (presets) ----------
const presetsEl = $('presets');
function showPreset(): void {
  for (const b of Array.from(presetsEl.querySelectorAll('button'))) {
    b.setAttribute('aria-checked', String(b.dataset.preset === presetId));
    b.tabIndex = b.dataset.preset === presetId ? 0 : -1;
  }
  $('preset-note').textContent = presetById(presetId).summary;
}
/** Switching rule set loads that preset's values, replacing any edits. */
function choosePreset(id: PresetId): void {
  if (id === presetId) return;
  presetId = id;
  store.set(PRESET_KEY, id);
  const core = presetCore(id);
  fillForm(core, true);
  store.set(SETTINGS_KEY, core);
  store.set(DENSITY_KEY, true);
  errorEl.textContent = '';
  showPreset();
  updateBestLine();
}
for (const p of PRESETS) {
  const b = document.createElement('button');
  b.type = 'button';
  b.setAttribute('role', 'radio');
  b.dataset.preset = p.id;
  b.textContent = p.label;
  b.addEventListener('click', () => choosePreset(p.id));
  presetsEl.append(b);
}
presetsEl.addEventListener('keydown', (e) => {
  const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  e.preventDefault();
  const i = PRESETS.findIndex((p) => p.id === presetId);
  choosePreset(PRESETS[(i + step + PRESETS.length) % PRESETS.length].id);
  presetsEl.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
});
showPreset();
updateBestLine();

// ---------- Round state ----------
type Phase = 'menu' | 'countdown' | 'playing' | 'results';
let phase: Phase = 'menu';
let game: GameCore | null = null;
let recording: Recording | null = null;
let origin = 0; // performance.now() value at gameplay t = 0
let countdownStart = 0;
let lastCountdownStep = -1;
let hiddenAt: number | null = null;
let resultsShownAt = 0;
let session: SessionInfo | null = null;
/** Wall-clock time at which the game clock was frozen by the dashboard, or null when running. */
let pausedAt: number | null = null;
/** A recording being played back instead of live input. */
let playback: { inputs: RecordedInput[]; next: number } | null = null;
/** Width the open dashboard takes on the left, as last written to the page. */
let shownInset = 0;
const boostSources = new Set<string>();
const COUNTDOWN_STEP_MS = 550;
const MILESTONES = new Set([5, 10, 20, 30, 50, 75, 100]);

/** Start a round. Given a recording, play it back instead of taking live input. */
function startRound(rec?: Recording): void {
  const config = rec ? rec.config : readConfig();
  if (!config) return;
  sfx.unlock();
  const seed = rec ? rec.seed : (dev?.seed() ?? randomSeed());
  game = new GameCore(config, seed);
  recording = { config, seed, inputs: rec ? [...rec.inputs] : [] };
  playback = rec ? { inputs: rec.inputs, next: 0 } : null;
  session = {
    id: `${seed.toString(36)}-${Date.now().toString(36)}`,
    startedAt: new Date().toISOString(),
    ruleSet: rec ? session?.ruleSet : presetId,
  };
  pausedAt = null;
  renderer.reset(stream(seed, 'cosmetic'));
  renderer.handle(game.log, performance.now());
  boostSources.clear();
  phase = 'countdown';
  countdownStart = performance.now();
  lastCountdownStep = -1;
  origin = countdownStart + COUNTDOWN_STEP_MS * 3;
  menu.hidden = true;
  results.hidden = true;
  (document.activeElement as HTMLElement | null)?.blur();
}

/** Convert an event timestamp to gameplay time, applying the latency calibration. */
function gameTime(stamp: number): number {
  const latency = game?.config.input.latencyOffsetMs ?? 0;
  if (pausedAt !== null) return pausedAt - origin - latency; // the clock is frozen: a press lands now
  const now = performance.now();
  const s = Math.abs(stamp - now) < 1000 ? stamp : now; // guard against odd event clocks
  return s - origin - latency;
}

function send(input: RecordedInput): void {
  if (!game || phase !== 'playing' || playback || input.t < 0) return;
  // Record the effective time (never before the core clock) so the replay is exact.
  input = { ...input, t: Math.max(input.t, game.now) };
  recording!.inputs.push(input);
  const events =
    input.type === 'press' ? game.press(input.t) : game.setBoost(input.type === 'boostOn', input.t);
  react(events);
}

function react(events: GameEvent[]): void {
  if (!events.length) return;
  renderer.handle(events, performance.now());
  for (const e of events) {
    if (e.kind === 'hit') {
      sfx.hit(e.combo, e.grade === 'perfect', e.target.type === 'blue');
      if (e.closeness !== 'clean') sfx.closeCall(e.closeness === 'hair');
      if (MILESTONES.has(e.combo)) sfx.milestone();
    } else if (e.kind === 'miss') {
      sfx.miss();
    } else if (e.kind === 'gameover') {
      sfx.gameOver();
      showResults(game!.summary());
    }
  }
}

function primary(stamp: number): void {
  if (phase === 'playing') send({ t: gameTime(stamp), type: 'press' });
}
function boost(source: string, on: boolean, stamp: number): void {
  const was = boostSources.size > 0;
  if (on) boostSources.add(source);
  else boostSources.delete(source);
  const is = boostSources.size > 0;
  if (was !== is && phase === 'playing') send({ t: gameTime(stamp), type: is ? 'boostOn' : 'boostOff' });
}

// ---------- Results ----------
function showResults(s: Summary): void {
  phase = 'results';
  resultsShownAt = performance.now();
  const key = bestKey(game!.config);
  const previous = store.get<number>(key);
  const isBest = !playback && s.score > 0 && (previous === null || s.score > previous);
  if (isBest) store.set(key, s.score);

  const flag = $('results-flag');
  flag.textContent = playback ? 'Replay finished' : isBest && previous !== null ? 'New personal best' : "Time's up";
  flag.classList.toggle('new-best', isBest && previous !== null);
  $('r-score').textContent = num(s.score);
  $('r-best').textContent =
    previous === null ? '' : isBest ? `Previous best: ${num(previous)}` : `Personal best: ${num(previous)}`;

  const attempts = s.hits + s.misses;
  const pct = (hits: number, misses: number) => (hits + misses ? `${Math.round((hits / (hits + misses)) * 100)}%` : '—');
  const rows: [string, string][] = [
    ['Hits', String(s.hits)],
    ['Accuracy', attempts ? `${Math.round(s.accuracy * 100)}%` : '—'],
    ['Yellow', String(s.yellowHits)],
    ['Blue', String(s.blueHits)],
    ['Time played', `${(s.durationMs / 1000).toFixed(1)}s`],
    ['Time gained', `+${(s.timeGainedMs / 1000).toFixed(1)}s`],
    ['Longest streak', String(s.longestStreak)],
    ['Perfect hits', game!.config.precision.enabled ? String(s.perfect) : '—'],
    ['Close calls', !game!.config.closeCall.enabled ? '—' : s.hairHits ? `${s.closeCalls} (${s.hairHits} by a hair)` : String(s.closeCalls)],
    ['Narrowest hit', s.closestMarginMs === null ? '—' : `${s.closestMarginMs < 10 ? s.closestMarginMs.toFixed(1) : Math.round(s.closestMarginMs)} ms to spare`],
    ['Normal-speed accuracy', pct(s.normalHits, s.normalMisses)],
    ['Boosted accuracy', pct(s.boostedHits, s.boostedMisses)],
    ['Avg timing error', s.hits ? `${Math.round(s.meanAbsTimingErrorMs)} ms` : '—'],
    ['Targets expired', String(s.expiredYellow + s.expiredBlue)],
  ];
  const dl = $('r-stats');
  dl.innerHTML = '';
  for (const [k, v] of rows) {
    const div = document.createElement('div');
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = k;
    dd.textContent = v;
    div.append(dt, dd);
    dl.append(div);
  }
  const bias = s.meanSignedTimingErrorMs;
  $('r-note').textContent =
    s.hits >= 8 && Math.abs(bias) >= 8
      ? `You tend to press about ${Math.round(Math.abs(bias))} ms ${bias < 0 ? 'early' : 'late'}.`
      : '';
  results.hidden = false;
}

$('start').addEventListener('click', () => startRound());
$('again').addEventListener('click', () => startRound());
$('to-menu').addEventListener('click', () => {
  phase = 'menu';
  results.hidden = true;
  menu.hidden = false;
  $<HTMLDetailsElement>('settings').open = true;
  updateBestLine();
});

// ---------- Input ----------
const HIT_KEYS = new Set(['Space', 'Enter', 'KeyJ']);
const BOOST_KEYS = new Set(['ShiftLeft', 'ShiftRight', 'KeyK']);
const typing = (e: Event) => e.target instanceof HTMLInputElement;

window.addEventListener('keydown', (e) => {
  if (dev && e.code === 'Backquote') {
    e.preventDefault();
    dev.toggle();
    return;
  }
  if (typing(e)) return;
  if (dev?.open && !e.repeat && (e.code === 'KeyP' || e.code === 'Period')) {
    e.preventDefault();
    if (e.code === 'KeyP') setPaused(pausedAt === null);
    else step();
    return;
  }
  if (HIT_KEYS.has(e.code)) {
    e.preventDefault();
    if (e.repeat) return;
    if (phase === 'playing') primary(e.timeStamp);
    else if (phase === 'results' && performance.now() - resultsShownAt > 700) startRound();
    else if (phase === 'menu') startRound();
  } else if (BOOST_KEYS.has(e.code)) {
    e.preventDefault();
    if (!e.repeat) boost(e.code, true, e.timeStamp);
  }
});
window.addEventListener('keyup', (e) => {
  if (BOOST_KEYS.has(e.code)) boost(e.code, false, e.timeStamp);
});
canvas.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && e.button === 2) boost('mouse', true, e.timeStamp);
  else if (e.button === 0) primary(e.timeStamp);
});
window.addEventListener('pointerup', (e) => {
  if (e.pointerType === 'mouse' && e.button === 2) boost('mouse', false, e.timeStamp);
});
window.addEventListener('contextmenu', (e) => {
  if (phase === 'playing' || phase === 'countdown') e.preventDefault();
});

const isTouch = matchMedia('(pointer: coarse)').matches;
touchEl.hidden = !isTouch;
const btnHit = $('btn-hit');
const btnBoost = $('btn-boost');
btnHit.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  btnHit.classList.add('down');
  primary(e.timeStamp);
});
btnBoost.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  btnBoost.setPointerCapture(e.pointerId);
  btnBoost.classList.add('down');
  boost('touch', true, e.timeStamp);
});
for (const type of ['pointerup', 'pointercancel'] as const) {
  btnHit.addEventListener(type, () => btnHit.classList.remove('down'));
  btnBoost.addEventListener(type, (e) => {
    btnBoost.classList.remove('down');
    boost('touch', false, e.timeStamp);
  });
}

const releaseAll = () => {
  for (const s of [...boostSources]) boost(s, false, performance.now());
};
window.addEventListener('blur', releaseAll);
// Pause the gameplay clock while the tab is hidden.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    releaseAll();
    hiddenAt = performance.now();
  } else if (hiddenAt !== null) {
    const away = performance.now() - hiddenAt;
    if (pausedAt === null) origin += away; // a paused clock catches up when it resumes
    countdownStart += away;
    hiddenAt = null;
  }
});

// ---------- Developer tools ----------
function setPaused(paused: boolean): void {
  if (phase !== 'playing') return;
  if (paused && pausedAt === null) {
    pausedAt = performance.now();
  } else if (!paused && pausedAt !== null) {
    origin += performance.now() - pausedAt;
    pausedAt = null;
  }
}

/** While paused: move the clock to the next game event (or the next replayed input). */
function step(): void {
  if (phase !== 'playing' || pausedAt === null || !game) return;
  let next = game.nextEventAt;
  if (playback && playback.next < playback.inputs.length) next = Math.min(next, playback.inputs[playback.next].t);
  if (Number.isFinite(next)) pausedAt = origin + Math.max(next, pausedAt - origin);
}

const dev = DEVTOOLS
  ? new DevTools(
      {
        game: () => game,
        recording: () => recording,
        session: () => session,
        state: () => phase,
        paused: () => pausedAt !== null,
        replaying: () => playback !== null,
        setPaused,
        step,
        playRecording: (rec) => startRound(rec),
        menuConfig: () => {
          try {
            return formConfig();
          } catch {
            return null;
          }
        },
        presetId: () => presetId,
      },
      $('dev'),
    )
  : null;

if (dev) {
  // A way in without a keyboard. Built here, so a production build has no trace of it.
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'link';
  open.textContent = 'Developer dashboard ( ` )';
  open.addEventListener('click', () => {
    dev.toggle();
    open.blur();
  });
  $('menu').append(open);
}

const muteBtn = $('mute');
muteBtn.addEventListener('click', () => {
  sfx.muted = !sfx.muted;
  muteBtn.classList.toggle('off', sfx.muted);
  muteBtn.blur();
});

// ---------- Frame loop ----------
function frame(now: number): void {
  let countdown: string | null = null;
  if (phase === 'countdown') {
    const step = Math.floor((now - countdownStart) / COUNTDOWN_STEP_MS);
    if (step >= 3) {
      phase = 'playing';
      sfx.tick(true);
      // Boost held through the countdown takes effect from the first instant.
      if (boostSources.size > 0) send({ t: 0, type: 'boostOn' });
    } else {
      countdown = String(3 - step);
      if (step !== lastCountdownStep) sfx.tick(false);
      lastCountdownStep = step;
    }
  }
  const t = phase === 'countdown' || !game ? 0 : Math.max(0, (pausedAt ?? now) - origin);
  if (phase === 'playing' && game) {
    // A replay feeds the recorded inputs at their own timestamps; the frame rate does not matter.
    while (playback && playback.next < playback.inputs.length && playback.inputs[playback.next].t <= t) {
      react(applyInput(game, playback.inputs[playback.next++]));
    }
    if (phase === 'playing') react(game.advanceTo(t));
  }

  const debug = dev?.open ? dev.frame(t, now) : null;
  const leftInset = dev?.inset ?? 0;
  if (leftInset !== shownInset) {
    shownInset = leftInset;
    document.documentElement.style.setProperty('--dev-inset', `${leftInset}px`);
  }
  const banner = phase === 'menu' ? null : playback ? 'REPLAY' : pausedAt !== null ? 'PAUSED' : null;
  renderer.draw({ game, t, countdown, bottomInset: isTouch ? 116 : 0, leftInset, showHud: phase === 'playing' || phase === 'countdown', banner, debug }, now);
  requestAnimationFrame(frame);
}

requestAnimationFrame(frame);

// Development hook for automated browser checks; stripped from production builds.
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__ptl = { game: () => game, origin: () => origin, phase: () => phase, recording: () => recording, dev };
}
