/** Synthesised sound effects (Web Audio). Presentation only — never read by game logic. */

const SCALE = [0, 2, 4, 7, 9]; // major pentatonic, climbs with the combo

export class Sfx {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private hiss: AudioBuffer | null = null;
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

  /**
   * A burst of filtered noise: the metallic part of a sound. The noise is drawn once from a
   * fixed sequence, so nothing here touches the game's random streams.
   */
  private noise(freq: number, q: number, dur: number, gain: number, delay = 0, type: BiquadFilterType = 'bandpass'): void {
    if (!this.ctx || !this.master || this.muted) return;
    if (!this.hiss) {
      this.hiss = this.ctx.createBuffer(1, this.ctx.sampleRate, this.ctx.sampleRate);
      const data = this.hiss.getChannelData(0);
      let x = 0x9e3779b9;
      for (let i = 0; i < data.length; i++) {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        data[i] = ((x >>> 0) / 0xffffffff) * 2 - 1;
      }
    }
    const t = this.ctx.currentTime + delay;
    const src = this.ctx.createBufferSource();
    src.buffer = this.hiss;
    const filter = this.ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = freq;
    filter.Q.value = q;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter).connect(g).connect(this.master);
    src.start(t, (delay * 7919) % 0.5); // a different slice of the noise for each burst
    src.stop(t + dur + 0.02);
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
  /**
   * A hit that only just landed: a bright double "ting", like metal catching.
   * By a hair, it rings higher and longer.
   */
  closeCall(hair: boolean): void {
    this.noise(8000, 1.2, 0.05, 0.7, 0.03);
    this.noise(9000, 1.2, 0.07, 0.5, 0.115);
    this.tone(2637, 0.12, 'sine', 0.16, 0.03);
    if (hair) {
      this.tone(3520, 0.4, 'sine', 0.2, 0.115);
      this.tone(5274, 0.3, 'sine', 0.08, 0.115);
    } else {
      this.tone(3136, 0.16, 'sine', 0.12, 0.115);
    }
  }
  /** A miss: the pick clanks and rattles against the lock. Mid-range and metallic, about a third of a second. */
  miss(): void {
    this.noise(3200, 1.1, 0.06, 0.95);
    this.noise(2600, 1.4, 0.08, 0.55, 0.07);
    this.noise(3900, 1.4, 0.08, 0.4, 0.135);
    this.noise(3000, 1.4, 0.14, 0.28, 0.2);
    this.tone(1480, 0.36, 'square', 0.1, 0, 1380);
    this.tone(3050, 0.28, 'triangle', 0.14, 0, 2900);
  }
  tick(high: boolean): void {
    this.tone(high ? 880 : 440, 0.09, 'square', 0.15);
  }
  gameOver(): void {
    this.tone(392, 0.25, 'triangle', 0.35, 0, 196);
    this.tone(196, 0.5, 'triangle', 0.3, 0.22, 98);
  }
}
