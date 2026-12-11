/**
 * Renderer + FeedbackController. Reads game state, never writes it.
 * All effect randomness comes from the cosmetic stream, and effect timing uses the
 * wall clock, so nothing here can influence gameplay.
 */
import type { GameCore, GameEvent } from '../core/game';
import type { Rng } from '../core/rng';

const COL = {
  yellow: '#ffc533',
  blue: '#45b8ff',
  red: '#ff4d5e',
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
}
interface Popup {
  text: string;
  x: number;
  y: number;
  born: number;
  color: string;
  size: number;
}
interface Ghost {
  center: number;
  width: number;
  color: string;
  born: number;
  expired: boolean;
}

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
  private spawnedAt = new Map<number, number>();
  private pulseAt = -1e9;
  private pulseColor = COL.yellow;
  private missAt = -1e9;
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
        const label = e.grade === 'good' ? `+${pts}` : `+${pts} ${e.grade.toUpperCase()}`;
        this.popups.push({ text: label, x: px, y: py, born: now, color: e.grade === 'perfect' ? '#ffffff' : color, size: e.grade === 'perfect' ? 20 : 16 });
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
      }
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
    glow.addColorStop(0, missK > 0 ? `rgba(255,77,94,${0.1 * missK + 0.05})` : 'rgba(69,120,200,0.10)');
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
        ctx.fillStyle = flash > 0 ? COL.blue : remaining < 5000 ? COL.red : COL.text;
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
      ctx.arc(p.x + (p.vx * (1 - drag)) / 3, p.y + (p.vy * (1 - drag)) / 3 + 120 * age * age, p.size * (1 - k * 0.5), 0, Math.PI * 2);
      ctx.fill();
    }
    // Popups
    this.popups = this.popups.filter((p) => now - p.born < 750);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const p of this.popups) {
      const k = (now - p.born) / 750;
      ctx.globalAlpha = 1 - k * k;
      ctx.fillStyle = p.color;
      ctx.font = `800 ${p.size}px ${FONT}`;
      ctx.fillText(p.text, Math.max(50, Math.min(w - 50, p.x)), Math.max(16, p.y - k * 26));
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
