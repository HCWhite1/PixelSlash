import type { GameSettings } from '../types.js';

export class AudioManager {
  private settings: GameSettings;
  private ctx: AudioContext | null = null;
  private sfxMaster: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private bgm: HTMLAudioElement;
  private bgmStarted = false;

  constructor(settings: GameSettings) {
    this.settings = { ...settings };
    this.bgm = new Audio('/audio/bgm.mp3');
    this.bgm.loop = true;
    this.bgm.preload = 'none';
    this.applyVolumes();
  }

  public unlockAndStart(): void {
    this.ensureContext();
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    this.startBgmIfAllowed();
  }

  public setSettings(settings: GameSettings): void {
    this.settings = { ...settings };
    this.applyVolumes();
    if (!this.settings.muted && this.settings.musicVolume > 0 && this.bgmStarted && this.bgm.paused) {
      void this.bgm.play().catch(() => {});
    }
  }

  public dispose(): void {
    this.bgm.pause();
    this.bgm.src = '';
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.sfxMaster = null;
      this.noiseBuffer = null;
    }
  }

  public playSlash(comboStep: number): void {
    const ctx = this.readySfx();
    if (!ctx || !this.sfxMaster) return;

    const now = ctx.currentTime;
    const step = Math.max(0, Math.min(2, comboStep));
    const baseFreq = step === 0 ? 440 : step === 1 ? 560 : 320;
    const endFreq = step === 2 ? 110 : 180;
    const dur = step === 2 ? 0.22 : 0.14;

    // Metallic blade swipe oscillator
    const osc = ctx.createOscillator();
    const oscGain = ctx.createGain();
    osc.type = step === 2 ? 'sawtooth' : 'triangle';
    osc.frequency.setValueAtTime(baseFreq, now);
    osc.frequency.exponentialRampToValueAtTime(endFreq, now + dur);

    oscGain.gain.setValueAtTime(0.001, now);
    oscGain.gain.linearRampToValueAtTime(step === 2 ? 0.24 : 0.18, now + 0.015);
    oscGain.gain.exponentialRampToValueAtTime(0.0008, now + dur);

    osc.connect(oscGain);
    oscGain.connect(this.sfxMaster);
    osc.start(now);
    osc.stop(now + dur + 0.02);

    // Filtered air-slice noise
    this.playNoiseBurst(
      dur,
      step === 2 ? 1200 : 2200,
      step === 2 ? 320 : 650,
      step === 2 ? 0.28 : 0.2,
      'bandpass',
      1.8
    );

    if (step === 2) {
      // Extra crisp pixel harmonic accent on Slash3 finisher
      this.playTone('square', 780, 260, 0.11, 0.11, 0.01);
    }
  }

  public playFlashWave(charge: number): void {
    const ctx = this.readySfx();
    if (!ctx || !this.sfxMaster) return;

    const c = Math.max(0, Math.min(1, charge));
    const now = ctx.currentTime;
    const dur = 0.22 + c * 0.28;

    // Laser plasma sweep
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sawtooth';
    osc1.frequency.setValueAtTime(680 + c * 520, now);
    osc1.frequency.exponentialRampToValueAtTime(120 + c * 40, now + dur);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(3200 + c * 2800, now);
    filter.frequency.exponentialRampToValueAtTime(520, now + dur);

    gain1.gain.setValueAtTime(0.001, now);
    gain1.gain.linearRampToValueAtTime(0.22 + c * 0.14, now + 0.018);
    gain1.gain.exponentialRampToValueAtTime(0.0008, now + dur);

    osc1.connect(filter);
    filter.connect(gain1);
    gain1.connect(this.sfxMaster);
    osc1.start(now);
    osc1.stop(now + dur + 0.03);

    // Hyper sub punch when charged
    if (c > 0.2) {
      this.playTone('sine', 160 + c * 60, 46, dur * 0.9, 0.25 * c, 0);
      this.playTone('square', 980, 440, dur * 0.65, 0.11 * c, 0.02);
    }

    this.playNoiseBurst(dur * 0.85, 2800, 480, 0.18 + c * 0.14, 'bandpass', 1.4);
  }

  public playUppercut(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('sawtooth', 210, 960, 0.22, 0.19, 0);
    this.playTone('triangle', 320, 1280, 0.18, 0.15, 0.03);
    this.playNoiseBurst(0.18, 800, 3200, 0.18, 'bandpass', 1.6);
  }

  public playSlamDive(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('sawtooth', 640, 130, 0.26, 0.16, 0);
    this.playNoiseBurst(0.24, 2000, 320, 0.18, 'bandpass', 1.2);
  }

  public playSlamImpact(intensity: number): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    const p = Math.max(0.25, Math.min(1, intensity));
    // Sub-bass shockwave boom
    this.playTone('sine', 125 + p * 40, 32, 0.34 + p * 0.15, 0.38 * p, 0);
    this.playTone('square', 190, 48, 0.18 + p * 0.08, 0.18 * p, 0);
    this.playNoiseBurst(0.28 + p * 0.14, 1500, 180, 0.32 * p, 'lowpass', 1.0);
  }

  public playDash(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('triangle', 340, 860, 0.11, 0.17, 0);
    this.playNoiseBurst(0.14, 2400, 900, 0.22, 'highpass', 1.2);
  }

  public playSlideBoost(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('sawtooth', 180, 520, 0.18, 0.13, 0);
    this.playNoiseBurst(0.2, 1600, 2800, 0.2, 'bandpass', 2.4);
  }

  public playWallKick(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('sine', 190, 75, 0.09, 0.22, 0);
    this.playTone('triangle', 460, 920, 0.11, 0.16, 0.01);
    this.playNoiseBurst(0.09, 1800, 700, 0.14, 'bandpass', 1.5);
  }

  public playJumpPad(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('square', 260, 520, 0.1, 0.13, 0);
    this.playTone('square', 520, 880, 0.12, 0.14, 0.06);
    this.playTone('triangle', 880, 1320, 0.15, 0.12, 0.12);
  }

  public playHit(killed: boolean): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    // Ultra-crisp hitmarker chirp
    this.playTone('triangle', 1450, 920, 0.055, 0.22, 0);
    this.playTone('square', 2100, 1600, 0.04, 0.12, 0.01);
    if (killed) {
      this.playTone('sine', 140, 52, 0.16, 0.28, 0);
      this.playTone('square', 880, 1320, 0.09, 0.15, 0.03);
      this.playTone('triangle', 1320, 1760, 0.14, 0.16, 0.08);
    }
  }

  public playDamaged(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('sawtooth', 175, 62, 0.19, 0.26, 0);
    this.playNoiseBurst(0.15, 950, 220, 0.25, 'lowpass', 1.0);
  }

  public playBlockBreak(isCore: boolean): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    if (isCore) {
      this.playTone('sine', 150, 28, 0.48, 0.42, 0);
      this.playTone('sawtooth', 320, 58, 0.34, 0.22, 0);
      this.playNoiseBurst(0.42, 2200, 140, 0.36, 'lowpass', 1.0);
      this.playTone('square', 740, 220, 0.14, 0.12, 0.05);
    } else {
      // Crisp voxel shatter blips
      this.playTone('square', 680, 340, 0.06, 0.12, 0);
      this.playTone('square', 510, 210, 0.07, 0.11, 0.03);
      this.playTone('triangle', 920, 420, 0.06, 0.1, 0.055);
      this.playNoiseBurst(0.12, 2600, 600, 0.17, 'bandpass', 1.5);
    }
  }

  public playKillFanfare(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    // Fast retro-cyber C5 -> E5 -> G5 -> C6 stinger
    this.playTone('square', 523.25, 523.25, 0.065, 0.11, 0.0);
    this.playTone('square', 659.25, 659.25, 0.065, 0.11, 0.055);
    this.playTone('square', 783.99, 783.99, 0.075, 0.12, 0.11);
    this.playTone('triangle', 1046.5, 1046.5, 0.18, 0.16, 0.165);
  }

  public playRespawn(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('sine', 260, 780, 0.22, 0.15, 0);
    this.playTone('triangle', 520, 1040, 0.22, 0.12, 0.06);
  }

  private ensureContext(): void {
    if (this.ctx) return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    try {
      this.ctx = new AudioCtx();
      this.sfxMaster = this.ctx.createGain();
      this.sfxMaster.connect(this.ctx.destination);
      this.applyVolumes();
      this.createNoiseBuffer();
    } catch {
      this.ctx = null;
    }
  }

  private createNoiseBuffer(): void {
    if (!this.ctx) return;
    const sampleRate = this.ctx.sampleRate;
    const length = Math.floor(sampleRate * 0.6);
    const buffer = this.ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this.noiseBuffer = buffer;
  }

  private startBgmIfAllowed(): void {
    this.bgmStarted = true;
    this.applyVolumes();
    if (!this.settings.muted && this.settings.musicVolume > 0 && this.bgm.paused) {
      void this.bgm.play().catch(() => {
        // Autoplay restriction or missing file — safely ignored
      });
    }
  }

  private applyVolumes(): void {
    const muted = this.settings.muted;
    const mVol = Math.max(0, Math.min(1, this.settings.musicVolume));
    const sVol = Math.max(0, Math.min(1, this.settings.sfxVolume));

    this.bgm.muted = muted;
    this.bgm.volume = muted ? 0 : mVol;

    if (this.sfxMaster && this.ctx) {
      this.sfxMaster.gain.setTargetAtTime(muted ? 0 : sVol, this.ctx.currentTime, 0.015);
    }
  }

  private readySfx(): AudioContext | null {
    if (this.settings.muted || this.settings.sfxVolume <= 0.001) return null;
    if (!this.ctx) return null;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private playTone(
    type: OscillatorType,
    startFreq: number,
    endFreq: number,
    duration: number,
    peakGain: number,
    delaySec: number
  ): void {
    if (!this.ctx || !this.sfxMaster) return;
    const t0 = this.ctx.currentTime + delaySec;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(20, startFreq), t0);
    if (endFreq !== startFreq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t0 + duration);
    }

    gain.gain.setValueAtTime(0.0008, t0);
    gain.gain.linearRampToValueAtTime(peakGain, t0 + Math.min(0.012, duration * 0.25));
    gain.gain.exponentialRampToValueAtTime(0.0008, t0 + duration);

    osc.connect(gain);
    gain.connect(this.sfxMaster);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  private playNoiseBurst(
    duration: number,
    startCutoff: number,
    endCutoff: number,
    peakGain: number,
    filterType: BiquadFilterType,
    q: number
  ): void {
    if (!this.ctx || !this.sfxMaster || !this.noiseBuffer) return;
    const t0 = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = filterType;
    filter.Q.setValueAtTime(q, t0);
    filter.frequency.setValueAtTime(Math.max(40, startCutoff), t0);
    filter.frequency.exponentialRampToValueAtTime(Math.max(40, endCutoff), t0 + duration);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.001, t0);
    gain.gain.linearRampToValueAtTime(peakGain, t0 + Math.min(0.015, duration * 0.2));
    gain.gain.exponentialRampToValueAtTime(0.0008, t0 + duration);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxMaster);
    src.start(t0);
    src.stop(t0 + duration + 0.02);
  }
}
