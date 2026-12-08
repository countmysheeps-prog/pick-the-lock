/** Synthesised sound effects (Web Audio). Presentation only — never read by game logic. */

const SCALE = [0, 2, 4, 7, 9]; // major pentatonic, climbs with the combo

export class Sfx {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  muted = false;

  /** Must be called from a user gesture. */
  unlock(): void {
    try {
      if (!this.ctx) {
        this.ctx = new AudioContext();
        this.master = this.ctx.createGain();
        this.master.gain.value = 0.5;
        this.master.connect(this.ctx.destination);
      }
      void this.ctx.resume();
    } catch {
      this.ctx = null; // audio unavailable: the game plays silently
    }
  }

  private tone(freq: number, dur: number, type: OscillatorType, gain: number, delay = 0, slideTo?: number): void {
    if (!this.ctx || !this.master || this.muted) return;
    const t = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g).connect(this.master);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  private note(step: number): number {
    const octave = Math.floor(step / SCALE.length);
    return 392 * Math.pow(2, (SCALE[step % SCALE.length] + 12 * octave) / 12);
  }

  hit(combo: number, perfect: boolean, blue: boolean): void {
    const f = this.note(Math.min(combo - 1, 14));
    this.tone(f, 0.13, 'triangle', 0.5);
    this.tone(f * 2, 0.06, 'square', 0.08);
    if (perfect) this.tone(f * 3, 0.22, 'sine', 0.22, 0.02);
    if (blue) {
      this.tone(f * 1.5, 0.18, 'sine', 0.3, 0.07);
      this.tone(f * 2, 0.3, 'sine', 0.3, 0.14);
    }
  }
  milestone(): void {
    [0, 2, 4, 7].forEach((s, i) => this.tone(this.note(5 + s), 0.16, 'triangle', 0.3, i * 0.06));
  }
  miss(): void {
    this.tone(150, 0.2, 'sawtooth', 0.28, 0, 70);
  }
  tick(high: boolean): void {
    this.tone(high ? 880 : 440, 0.09, 'square', 0.15);
  }
  gameOver(): void {
    this.tone(392, 0.25, 'triangle', 0.35, 0, 196);
    this.tone(196, 0.5, 'triangle', 0.3, 0.22, 98);
  }
}
