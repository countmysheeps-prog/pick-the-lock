/**
 * Renderer + FeedbackController. Reads game state, never writes it.
 * All effect randomness comes from the cosmetic stream, and effect timing uses the
 * wall clock, so nothing here can influence gameplay.
 */
import { signedDelta } from '../core/angles';
import type { GameCore, GameEvent } from '../core/game';
import type { Rng } from '../core/rng';

const COL = {
  yellow: '#ffc533',
  blue: '#45b8ff',
  red: '#ff4d5e',
  close: '#ff9f5a', // a hit that nearly was not one: between the target colours and the miss red
  spark: '#ffe08a',
  text: '#e9eef7',
  muted: '#8b97ab',
  track: '#161c28',
  tick: '#2a3446',
};
const RAD = Math.PI / 180;
const FONT = "'Segoe UI', system-ui, -apple-system, Roboto, sans-serif";

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  born: number;
  life: number;
  color: string;
  size: number;
  dust?: boolean; // a soft puff: grows, drifts, ignores gravity
}
interface Popup {
  text: string;
  x: number;
  y: number;
  born: number;
  color: string;
  size: number;
  life?: number; // ms; default POPUP_MS
}
const POPUP_MS = 750;
interface Ghost {
  center: number;
  width: number;
  color: string;
  born: number;
  expired: boolean;
}

/** A close call, held on screen for a moment: the target as it was, and where the needle stopped on it. */
interface Mark {
  center: number;
  width: number;
  angle: number;
  color: string;
  hair: boolean;
  born: number;
}
const MARK_MS = 520;

/** Developer-only drawing: what the lookahead predicts, laid over the dial. */
export interface DebugOverlay {
  /** One label per target, e.g. its id and seconds of life left. */
  labels: { center: number; text: string; color: string }[];
  /** Where the needle will be over the next moment if nothing is pressed. */
  sweep: { from: number; degrees: number } | null;
  /** The best predicted route: each leg runs from one press to the next. */
  legs: { from: number; to: number; dir: 1 | -1; boosted: boolean }[];
}

export interface Frame {
  game: GameCore | null;
  t: number; // gameplay ms
  countdown: string | null;
  bottomInset: number;
  /** Space kept clear on the left (the developer dashboard), in CSS pixels. */
  leftInset?: number;
  showHud: boolean;
  banner?: string | null; // e.g. PAUSED or REPLAY
  debug?: DebugOverlay | null;
}

export class Renderer {
  private readonly ctx: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private cx = 0;
  private cy = 0;
  private R = 100;
  private thick = 14;
  private particles: Particle[] = [];
  private popups: Popup[] = [];
  private ghosts: Ghost[] = [];
  private marks: Mark[] = [];
  private spawnedAt = new Map<number, number>();
  private pulseAt = -1e9;
  private pulseColor = COL.yellow;
  private missAt = -1e9;
  private hairAt = -1e9;
  private timeFlashAt = -1e9;
  private comboBumpAt = -1e9;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private rng: Rng,
  ) {
    this.ctx = canvas.getContext('2d')!;
  }

  reset(rng: Rng): void {
    this.rng = rng;
    this.particles = [];
    this.popups = [];
    this.ghosts = [];
    this.marks = [];
    this.spawnedAt.clear();
  }

  private layout(bottomInset: number, leftInset: number): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.w = w;
    this.h = h;
    const top = 96;
    const availH = h - top - bottomInset - 24;
    const availW = w - leftInset;
    this.R = Math.max(60, Math.min(availW * 0.4, availH * 0.44, 300));
    this.thick = this.R * 0.14;
    this.cx = leftInset + availW / 2;
    this.cy = top + availH / 2;
  }

  private point(angle: number, radius: number): [number, number] {
    return [this.cx + Math.sin(angle * RAD) * radius, this.cy - Math.cos(angle * RAD) * radius];
  }

  /** Turn game events into visual effects. */
  handle(events: GameEvent[], now: number): void {
    for (const e of events) {
      if (e.kind === 'spawn') {
        this.spawnedAt.set(e.target.id, now);
      } else if (e.kind === 'hit') {
        const color = e.target.type === 'blue' ? COL.blue : COL.yellow;
        const [x, y] = this.point(e.target.center, this.R);
        const count = e.grade === 'perfect' ? 26 : e.grade === 'great' ? 16 : 10;
        for (let i = 0; i < count; i++) {
          const a = this.rng.range(0, Math.PI * 2);
          const s = this.rng.range(60, e.grade === 'perfect' ? 420 : 280);
          this.particles.push({
            x,
            y,
            vx: Math.cos(a) * s,
            vy: Math.sin(a) * s,
            born: now,
            life: this.rng.range(280, 620),
            color: e.grade === 'perfect' && i % 3 === 0 ? '#ffffff' : color,
            size: this.rng.range(2, 4.5),
          });
        }
        this.ghosts.push({ center: e.target.center, width: e.width, color, born: now, expired: false });
        const [px, py] = this.point(e.target.center, this.R + this.thick + 26);
        const pts = e.points.toLocaleString('en-US');
        if (e.closeness === 'clean') {
          const label = e.grade === 'good' ? `+${pts}` : `+${pts} ${e.grade.toUpperCase()}`;
          this.popups.push({ text: label, x: px, y: py, born: now, color: e.grade === 'perfect' ? '#ffffff' : color, size: e.grade === 'perfect' ? 20 : 16 });
        } else {
          this.closeCall(e, color, now);
          const hair = e.closeness === 'hair';
          this.popups.push({ text: `+${pts}`, x: px, y: py, born: now, color, size: 16 });
          this.popups.push({ text: hair ? 'BY A HAIR' : 'CLOSE', x: px, y: py - 20, born: now, color: hair ? '#ffffff' : COL.close, size: hair ? 21 : 15, life: hair ? 1100 : 850 });
        }
        if (e.timeAwardedMs > 0) {
          this.popups.push({ text: `+${(e.timeAwardedMs / 1000).toFixed(1)}s`, x: this.cx, y: this.cy - this.R * 0.3, born: now, color: COL.blue, size: 20 });
          this.timeFlashAt = now;
        }
        this.pulseAt = now;
        this.pulseColor = color;
        this.comboBumpAt = now;
        this.spawnedAt.delete(e.target.id);
      } else if (e.kind === 'expire') {
        // Quiet grey fade: visibly different from a hit, with no celebration.
        this.ghosts.push({ center: e.target.center, width: 4, color: '#5b6577', born: now, expired: true });
        this.spawnedAt.delete(e.target.id);
      } else if (e.kind === 'miss') {
        this.missAt = now;
        this.missBurst(e.angle, e.dir, now);
      }
    }
  }

  /**
   * A hit that only just landed: hold the target and the needle's position on screen for a
   * moment so the margin can be seen, and throw sparks off the edge that was clipped.
   */
  private closeCall(e: Extract<GameEvent, { kind: 'hit' }>, color: string, now: number): void {
    const hair = e.closeness === 'hair';
    this.marks.push({ center: e.target.center, width: e.width, angle: e.angle, color, hair, born: now });
    if (hair) this.hairAt = now;
    // Sparks fly along the ring, away from the target, from where the needle stopped.
    const side = signedDelta(e.target.center, e.angle) >= 0 ? 1 : -1;
    const a = e.angle * RAD;
    const [x, y] = this.point(e.angle, this.R);
    const tx = Math.cos(a) * side;
    const ty = Math.sin(a) * side;
    const count = hair ? 18 : 9;
    for (let i = 0; i < count; i++) {
      const along = this.rng.range(140, hair ? 620 : 420);
      const out = this.rng.range(-90, 150);
      this.particles.push({
        x,
        y,
        vx: tx * along + Math.sin(a) * out,
        vy: ty * along - Math.cos(a) * out,
        born: now,
        life: this.rng.range(220, hair ? 560 : 420),
        color: i % 3 === 0 ? '#ffffff' : COL.close,
        size: this.rng.range(1.5, hair ? 3.6 : 3),
      });
    }
  }

  /** A miss: the pick scrapes the lock. Sparks and a puff of dust where the needle is. */
  private missBurst(angle: number, dir: 1 | -1, now: number): void {
    const a = angle * RAD;
    const [x, y] = this.point(angle, this.R);
    for (let i = 0; i < 14; i++) {
      // Thrown forward, the way the needle was travelling, and outward.
      const along = this.rng.range(-60, 320) * dir;
      const out = this.rng.range(-120, 260);
      this.particles.push({
        x,
        y,
        vx: Math.cos(a) * along + Math.sin(a) * out,
        vy: Math.sin(a) * along - Math.cos(a) * out,
        born: now,
        life: this.rng.range(200, 460),
        color: i % 4 === 0 ? '#ffffff' : COL.spark,
        size: this.rng.range(2, 3.8),
      });
    }
    for (let i = 0; i < 6; i++) {
      const drift = this.rng.range(0, Math.PI * 2);
      const speed = this.rng.range(10, 60);
      this.particles.push({
        x: x + this.rng.range(-5, 5),
        y: y + this.rng.range(-5, 5),
        vx: Math.cos(drift) * speed,
        vy: Math.sin(drift) * speed - 40,
        born: now,
        life: this.rng.range(380, 560),
        color: 'rgba(150,160,176,0.45)',
        size: this.rng.range(5, 10),
        dust: true,
      });
    }
  }

  draw(f: Frame, now: number): void {
    this.layout(f.bottomInset, f.leftInset ?? 0);
    const { ctx, w, h } = this;
    ctx.clearRect(0, 0, w, h);

    const pulse = Math.max(0, 1 - (now - this.pulseAt) / 180);
    const missK = Math.max(0, 1 - (now - this.missAt) / 260);
    const shake = missK * 5;
    const ox = shake ? Math.sin(now / 11) * shake : 0;

    // Backdrop glow
    const glow = ctx.createRadialGradient(this.cx, this.cy, this.R * 0.2, this.cx, this.cy, this.R * 2.2);
    glow.addColorStop(0, missK > 0 ? `rgba(255,77,94,${0.2 * missK + 0.05})` : 'rgba(69,120,200,0.10)');
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(this.cx + ox, this.cy);
    const scale = 1 + pulse * 0.018;
    ctx.scale(scale, scale);
    ctx.translate(-this.cx, -this.cy);

    const { R, thick } = this;
    // Tick marks
    ctx.strokeStyle = COL.tick;
    for (let a = 0; a < 360; a += 10) {
      const major = a % 90 === 0;
      const [x1, y1] = this.point(a, R + thick * 0.5 + 8);
      const [x2, y2] = this.point(a, R + thick * 0.5 + (major ? 20 : 13));
      ctx.lineWidth = major ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
    // Track
    ctx.lineWidth = thick;
    ctx.strokeStyle = COL.track;
    ctx.beginPath();
    ctx.arc(this.cx, this.cy, R, 0, Math.PI * 2);
    ctx.stroke();
    // A miss flashes the whole dial red for a few frames.
    const missFlash = Math.max(0, 1 - (now - this.missAt) / 150);
    if (missFlash > 0) {
      ctx.globalAlpha = 0.55 * missFlash;
      ctx.strokeStyle = COL.red;
      ctx.beginPath();
      ctx.arc(this.cx, this.cy, R, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    // By a hair: a second, slower ring.
    const hairK = Math.max(0, 1 - (now - this.hairAt) / 420);
    if (hairK > 0) {
      ctx.globalAlpha = hairK * 0.7;
      ctx.lineWidth = 1.5 + hairK * 1.5;
      ctx.strokeStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(this.cx, this.cy, R + thick * 0.5 + 6 + (1 - hairK) * 34, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.lineWidth = thick;
    }
    if (pulse > 0) {
      ctx.globalAlpha = pulse * 0.5;
      ctx.lineWidth = 2;
      ctx.strokeStyle = this.pulseColor;
      ctx.beginPath();
      ctx.arc(this.cx, this.cy, R + thick * 0.5 + 4 + (1 - pulse) * 14, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    const game = f.game;
    if (game) {
      // Fading outlines of targets just hit
      this.ghosts = this.ghosts.filter((g) => now - g.born < 260);
      for (const g of this.ghosts) {
        const k = (now - g.born) / 260;
        ctx.globalAlpha = (1 - k) * 0.7;
        this.arc(g.center, g.width, R, g.expired ? thick * (1 - k) : thick * (1 + k * 1.2), g.color, 0);
      }
      ctx.globalAlpha = 1;
      // Targets: the drawn arc is exactly the hit area.
      for (const t of game.targets) {
        const width = game.widthOf(t, f.t);
        if (width <= 0) continue;
        const appear = Math.min(1, (now - (this.spawnedAt.get(t.id) ?? -1e9)) / 140);
        const color = t.type === 'blue' ? COL.blue : COL.yellow;
        ctx.globalAlpha = 0.35 + 0.65 * appear;
        this.arc(t.center, width, R, thick * (1.5 - 0.5 * appear), color, 18);
        ctx.globalAlpha = 1;
        if (width < 6) continue; // too thin for a centre notch
        // Centre notch
        const [n1x, n1y] = this.point(t.center, R - thick * 0.5);
        const [n2x, n2y] = this.point(t.center, R + thick * 0.5);
        ctx.strokeStyle = 'rgba(10,13,19,0.55)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(n1x, n1y);
        ctx.lineTo(n2x, n2y);
        ctx.stroke();
      }

      // Close calls: the target as it was hit and the needle's place on it, held for a moment.
      this.marks = this.marks.filter((m) => now - m.born < MARK_MS);
      for (const m of this.marks) {
        const k = (now - m.born) / MARK_MS;
        const fade = 1 - k * k;
        ctx.globalAlpha = fade * 0.55;
        this.arc(m.center, m.width, R, thick, m.color, 0);
        ctx.globalAlpha = fade;
        const [m1x, m1y] = this.point(m.angle, R - thick * 0.5 - 3);
        const [m2x, m2y] = this.point(m.angle, R + thick * 0.5 + 9);
        ctx.strokeStyle = m.hair ? '#ffffff' : COL.close;
        ctx.lineWidth = m.hair ? 3 : 2.5;
        ctx.beginPath();
        ctx.moveTo(m1x, m1y);
        ctx.lineTo(m2x, m2y);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // Needle
      const angle = game.angleAt(f.t);
      const cooling = game.cooldownRemainingAt(f.t) > 0 && !game.over;
      const needleColor = cooling ? COL.red : game.boosted ? '#fff2c2' : '#ffffff';
      if (game.boosted && !game.over) {
        const trail = 34;
        const steps = 10;
        for (let i = 1; i <= steps; i++) {
          const a = angle - game.direction * (trail * i) / steps;
          ctx.globalAlpha = 0.22 * (1 - i / steps);
          this.needle(a, needleColor, 3);
        }
        ctx.globalAlpha = 1;
      }
      ctx.shadowColor = needleColor;
      ctx.shadowBlur = 14;
      this.needle(angle, needleColor, 4);
      ctx.shadowBlur = 0;
      const [tx, ty] = this.point(angle, R + thick * 0.5 + 5);
      ctx.fillStyle = needleColor;
      ctx.beginPath();
      ctx.arc(tx, ty, 4, 0, Math.PI * 2);
      ctx.fill();

      // Hub: time remaining
      const remaining = game.remainingAt(f.t);
      const hubR = R * 0.44;
      ctx.fillStyle = '#0d121b';
      ctx.strokeStyle = '#222b3b';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(this.cx, this.cy, hubR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      if (cooling) {
        const k = game.cooldownRemainingAt(f.t) / game.config.core.missCooldownMs;
        ctx.strokeStyle = COL.red;
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.arc(this.cx, this.cy, hubR - 5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * k);
        ctx.stroke();
      }
      const flash = Math.max(0, 1 - (now - this.timeFlashAt) / 500);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (f.countdown) {
        ctx.fillStyle = COL.text;
        ctx.font = `800 ${hubR * 0.9}px ${FONT}`;
        ctx.fillText(f.countdown, this.cx, this.cy + 2);
      } else {
        ctx.fillStyle = flash > 0 ? COL.blue : remaining < 5000 || missK > 0 ? COL.red : COL.text;
        ctx.font = `800 ${hubR * (0.62 + flash * 0.08)}px ${FONT}`;
        ctx.fillText((remaining / 1000).toFixed(1), this.cx, this.cy - hubR * 0.04);
        ctx.fillStyle = cooling ? COL.red : COL.muted;
        ctx.font = `600 ${Math.max(9, hubR * 0.13)}px ${FONT}`;
        ctx.fillText(cooling ? 'LOCKED' : 'SECONDS', this.cx, this.cy + hubR * 0.46);
      }
    }
    ctx.restore();

    if (game && f.debug) this.debug(f.debug, game.direction);

    // Particles
    this.particles = this.particles.filter((p) => now - p.born < p.life);
    for (const p of this.particles) {
      const age = (now - p.born) / 1000;
      const k = (now - p.born) / p.life;
      const drag = Math.exp(-3 * age);
      ctx.globalAlpha = 1 - k;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      if (p.dust) ctx.arc(p.x + (p.vx * (1 - drag)) / 3, p.y + (p.vy * (1 - drag)) / 3, p.size * (0.6 + k), 0, Math.PI * 2);
      else ctx.arc(p.x + (p.vx * (1 - drag)) / 3, p.y + (p.vy * (1 - drag)) / 3 + 120 * age * age, p.size * (1 - k * 0.5), 0, Math.PI * 2);
      ctx.fill();
    }
    // Popups
    this.popups = this.popups.filter((p) => now - p.born < (p.life ?? POPUP_MS));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const p of this.popups) {
      const k = (now - p.born) / (p.life ?? POPUP_MS);
      ctx.globalAlpha = 1 - k * k;
      ctx.fillStyle = p.color;
      ctx.font = `800 ${p.size}px ${FONT}`;
      ctx.fillText(p.text, Math.max(50, Math.min(w - 50, p.x)), Math.max(16, Math.min(h - 12, p.y - k * 26)));
    }
    ctx.globalAlpha = 1;

    // Score and combo
    if (game && f.showHud) {
      ctx.fillStyle = COL.muted;
      ctx.font = `600 11px ${FONT}`;
      ctx.fillText('SCORE', this.cx, 22);
      ctx.fillStyle = COL.text;
      ctx.font = `800 ${34 + pulse * 4}px ${FONT}`;
      ctx.fillText(game.score.toLocaleString('en-US'), this.cx, 50);
      if (game.combo >= 2) {
        const bump = Math.max(0, 1 - (now - this.comboBumpAt) / 160);
        ctx.fillStyle = game.combo >= 20 ? '#ffffff' : game.combo >= 10 ? COL.yellow : COL.muted;
        ctx.font = `800 ${15 + bump * 5 + Math.min(game.combo, 20) * 0.2}px ${FONT}`;
        ctx.fillText(`${game.combo} streak`, this.cx, 80);
      }
    }
    if (f.banner) {
      ctx.fillStyle = COL.blue;
      ctx.font = `700 12px ${FONT}`;
      ctx.fillText(f.banner, this.cx, h - f.bottomInset - 18);
    }
  }

  /** Developer overlay: predicted needle path, the best route and target labels. */
  private debug(d: DebugOverlay, dir: 1 | -1): void {
    const { ctx, R, thick } = this;
    const DEV = '#9fe870';
    const sweepArc = (from: number, degrees: number, way: 1 | -1, radius: number) => {
      const a0 = (from - 90) * RAD;
      const a1 = (from + way * degrees - 90) * RAD;
      ctx.beginPath();
      ctx.arc(this.cx, this.cy, radius, a0, a1, way === -1);
      ctx.stroke();
    };
    ctx.save();
    ctx.lineCap = 'butt';
    if (d.sweep) {
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 2;
      ctx.setLineDash([3, 5]);
      sweepArc(d.sweep.from, d.sweep.degrees, dir, R - thick * 0.5 - 6);
      ctx.setLineDash([]);
    }
    // Each leg sits on its own ring, so reversals are easy to follow.
    d.legs.forEach((leg, i) => {
      const radius = R - thick * 0.5 - 14 - i * 9;
      const degrees = ((leg.to - leg.from) * leg.dir + 720) % 360;
      ctx.strokeStyle = DEV;
      ctx.globalAlpha = 0.9 - i * 0.2;
      ctx.lineWidth = leg.boosted ? 3 : 1.5;
      sweepArc(leg.from, degrees, leg.dir, radius);
      const [x, y] = this.point(leg.to, radius);
      ctx.fillStyle = DEV;
      ctx.beginPath();
      ctx.arc(x, y, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#06210a';
      ctx.font = `800 10px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), x, y + 0.5);
    });
    ctx.globalAlpha = 1;
    ctx.font = `600 10px ui-monospace, Menlo, Consolas, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const label of d.labels) {
      const [x, y] = this.point(label.center, R + thick * 0.5 + 34);
      const half = ctx.measureText(label.text).width / 2 + 4;
      ctx.fillStyle = label.color;
      ctx.fillText(label.text, Math.max(half, Math.min(this.w - half, x)), y);
    }
    ctx.restore();
  }

  private arc(center: number, width: number, radius: number, lineWidth: number, color: string, blur: number): void {
    const { ctx } = this;
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.shadowColor = color;
    ctx.shadowBlur = blur;
    ctx.beginPath();
    ctx.arc(this.cx, this.cy, radius, (center - width / 2 - 90) * RAD, (center + width / 2 - 90) * RAD);
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  private needle(angle: number, color: string, lineWidth: number): void {
    const { ctx } = this;
    const [x1, y1] = this.point(angle, this.R * 0.48);
    const [x2, y2] = this.point(angle, this.R + this.thick * 0.5 + 5);
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.lineCap = 'butt';
  }
}
