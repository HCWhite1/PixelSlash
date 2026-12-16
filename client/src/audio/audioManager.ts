import type { AirOrbKind } from '../../../shared/arena.js';
import { AttackKind, CursorStyleId, PickupKind } from '../../../shared/constants.js';
import type { GameSettings } from '../types.js';

interface WorldSlashChargeNodes {
  oscSaw: OscillatorNode;
  oscSquare: OscillatorNode;
  oscSub: OscillatorNode;
  lfo: OscillatorNode;
  lfoGain: GainNode;
  toneFilter: BiquadFilterNode;
  noiseSrc: AudioBufferSourceNode | null;
  noiseFilter: BiquadFilterNode | null;
  masterGain: GainNode;
}

interface LaserBeamNodes {
  oscCore: OscillatorNode;
  oscHarm: OscillatorNode;
  lfo: OscillatorNode;
  lfoGain: GainNode;
  filter: BiquadFilterNode;
  noiseSrc: AudioBufferSourceNode | null;
  masterGain: GainNode;
}

export class AudioManager {
  private settings: GameSettings;
  private ctx: AudioContext | null = null;
  private sfxMaster: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private wsChargeNodes: WorldSlashChargeNodes | null = null;
  private laserNodes: LaserBeamNodes | null = null;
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
    this.stopWorldSlashCharge();
    this.stopLaserBeam();
    this.bgm.pause();
    this.bgm.src = '';
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.sfxMaster = null;
      this.noiseBuffer = null;
    }
  }

  public playSlash(comboStep: number, cursorStyle = 0): void {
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

    this.playStyleAccent(cursorStyle, step === 2 ? 0.85 : 0.5, false);
  }

  public playFlashWave(charge: number, cursorStyle = 0): void {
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
    this.playStyleAccent(cursorStyle, 0.55 + c * 0.45, true);
  }

  public playUppercut(cursorStyle = 0): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('sawtooth', 210, 960, 0.22, 0.19, 0);
    this.playTone('triangle', 320, 1280, 0.18, 0.15, 0.03);
    this.playNoiseBurst(0.18, 800, 3200, 0.18, 'bandpass', 1.6);
    this.playStyleAccent(cursorStyle, 0.75, false);
  }

  public playSlamDive(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('sawtooth', 640, 130, 0.26, 0.16, 0);
    this.playNoiseBurst(0.24, 2000, 320, 0.18, 'bandpass', 1.2);
  }

  public playSlamImpact(intensity: number, cursorStyle = 0): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    const p = Math.max(0.25, Math.min(1, intensity));
    // Sub-bass shockwave boom
    this.playTone('sine', 125 + p * 40, 32, 0.34 + p * 0.15, 0.38 * p, 0);
    this.playTone('square', 190, 48, 0.18 + p * 0.08, 0.18 * p, 0);
    this.playNoiseBurst(0.28 + p * 0.14, 1500, 180, 0.32 * p, 'lowpass', 1.0);
    this.playStyleAccent(cursorStyle, p, true);
  }

  private playStyleAccent(cursorStyle: number, intensity: number, heavy: boolean): void {
    const amp = Math.max(0.35, Math.min(1.0, intensity));
    switch (cursorStyle) {
      case CursorStyleId.Robot: {
        // Digital quantized square-wave rail pulse + cyber servo chirp
        this.playTone('square', 920, 1480, 0.055, 0.09 * amp, 0);
        this.playTone('square', 640, 310, 0.075, 0.09 * amp, 0.032);
        if (heavy) {
          this.playTone('sawtooth', 1280, 420, 0.11, 0.08 * amp, 0.05);
        }
        break;
      }
      case CursorStyleId.Flame: {
        // Deeper roaring flame whoosh + warm ember crackle
        this.playNoiseBurst(0.18 + (heavy ? 0.12 : 0), 950, 260, 0.18 * amp, 'bandpass', 1.1);
        this.playTone('sawtooth', 195, 82, 0.16, 0.11 * amp, 0);
        if (heavy) {
          this.playNoiseBurst(0.24, 1800, 360, 0.14 * amp, 'lowpass', 1.3);
        }
        break;
      }
      case CursorStyleId.Laser: {
        // Piercing high-Q laser harmonic beam sweep
        this.playTone('sawtooth', 1900, 420, heavy ? 0.22 : 0.14, 0.13 * amp, 0);
        this.playTone('sine', 2450, 880, heavy ? 0.18 : 0.11, 0.09 * amp, 0.01);
        this.playNoiseBurst(0.11, 4800, 1400, 0.08 * amp, 'bandpass', 3.4);
        break;
      }
      case CursorStyleId.Electric: {
        // Snappy crackling high-frequency electric arc zaps + optional thunder snap
        this.playTone('square', 2600, 1400, 0.04, 0.12 * amp, 0);
        this.playTone('sawtooth', 1400, 2900, 0.045, 0.11 * amp, 0.024);
        this.playTone('square', 2200, 760, 0.05, 0.09 * amp, 0.052);
        this.playNoiseBurst(0.09, 5200, 1800, 0.15 * amp, 'highpass', 2.2);
        if (heavy) {
          this.playTone('sine', 165, 34, 0.26, 0.24 * amp, 0.01);
        }
        break;
      }
      case CursorStyleId.Katana: {
        // Crystalline metallic SHING! blade ring
        this.playTone('triangle', 2400, 2180, heavy ? 0.24 : 0.17, 0.13 * amp, 0);
        this.playTone('triangle', 3620, 3380, heavy ? 0.2 : 0.14, 0.09 * amp, 0.006);
        this.playNoiseBurst(0.08, 5600, 2400, 0.1 * amp, 'highpass', 1.8);
        break;
      }
      default:
        break;
    }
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

  public playHit(killed: boolean, damage = 24): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    const heavy = damage >= 50;
    // Ultra-crisp hitmarker tick + optional heavy body thump
    this.playTone('triangle', 1650, 1050, 0.06, heavy ? 0.36 : 0.32, 0);
    this.playTone('square', 2400, 1750, 0.045, heavy ? 0.22 : 0.18, 0.008);
    if (heavy) {
      this.playTone('sine', 220, 90, 0.1, 0.24, 0);
    }
    if (killed) {
      // Crunchy sub-drop + double high chime for unmistakable kill confirm
      this.playTone('sine', 180, 48, 0.22, 0.38, 0);
      this.playTone('square', 1046.5, 1046.5, 0.08, 0.22, 0.02); // C6
      this.playTone('triangle', 1318.51, 1760, 0.18, 0.24, 0.065); // E6 shimmer
    }
  }

  public playDamaged(damage = 25, shielded = false): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    const scale = 0.85 + Math.min(0.45, damage / 100);
    // Heavy visceral impact thump + armor crunch
    this.playTone('sine', 155, 42, 0.22, Math.min(0.48, 0.42 * scale), 0);
    this.playTone('sawtooth', 240, 68, 0.2, Math.min(0.38, 0.32 * scale), 0);
    this.playNoiseBurst(0.18, 1150, 240, Math.min(0.42, 0.36 * scale), 'lowpass', 1.1);
    if (shielded) {
      this.playTone('triangle', 1200, 420, 0.12, 0.22, 0.01);
      this.playNoiseBurst(0.09, 2800, 1400, 0.16, 'bandpass', 2.2);
    }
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

  public playBlockHit(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    // Crisp voxel chip/crack impact on partial block damage
    this.playTone('square', 460, 220, 0.055, 0.13, 0);
    this.playTone('triangle', 840, 480, 0.045, 0.09, 0.012);
    this.playNoiseBurst(0.065, 2200, 720, 0.12, 'bandpass', 2.0);
  }

  public playSurfaceImpact(kind: number): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    if (kind === AttackKind.FlashWave) {
      // Sizzling plasma scorch on wall/floor
      this.playTone('sawtooth', 760, 240, 0.09, 0.1, 0);
      this.playNoiseBurst(0.11, 3400, 900, 0.13, 'bandpass', 2.4);
    } else if (kind === AttackKind.FlashSlam || kind === AttackKind.FlashNova) {
      // Heavy metallic/concrete crunch
      this.playTone('sine', 110, 42, 0.12, 0.15, 0);
      this.playNoiseBurst(0.12, 1300, 260, 0.14, 'lowpass', 1.2);
    } else {
      // Sharp blade-on-metal spark clang
      this.playTone('triangle', 1280, 540, 0.055, 0.11, 0);
      this.playTone('square', 1860, 920, 0.04, 0.07, 0.008);
      this.playNoiseBurst(0.065, 3600, 1200, 0.11, 'highpass', 1.6);
    }
  }

  public playKillstreakFanfare(flameLevel: number): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    const lvl = Math.max(1, Math.min(4, Math.round(flameLevel)));

    // Flame ignition whoosh
    this.playNoiseBurst(0.24 + lvl * 0.06, 650 + lvl * 280, 2600 + lvl * 450, 0.14 + lvl * 0.03, 'bandpass', 1.3);

    if (lvl === 1) {
      // IGNITED: bright 3-note synth surge
      this.playTone('square', 523.25, 523.25, 0.075, 0.11, 0.0);
      this.playTone('square', 659.25, 659.25, 0.075, 0.12, 0.06);
      this.playTone('triangle', 783.99, 1046.5, 0.2, 0.16, 0.12);
    } else if (lvl === 2) {
      // BLAZING: punchy 4-note fire arpeggio + sub hit
      this.playTone('sine', 160, 58, 0.22, 0.22, 0.0);
      this.playTone('square', 587.33, 587.33, 0.07, 0.12, 0.0);
      this.playTone('square', 739.99, 739.99, 0.07, 0.12, 0.055);
      this.playTone('square', 880.0, 880.0, 0.08, 0.13, 0.11);
      this.playTone('sawtooth', 1174.66, 1174.66, 0.22, 0.15, 0.165);
    } else if (lvl === 3) {
      // INFERNO: fiery power chord climb
      this.playTone('sine', 190, 48, 0.3, 0.26, 0.0);
      this.playTone('sawtooth', 659.25, 659.25, 0.07, 0.13, 0.0);
      this.playTone('sawtooth', 783.99, 783.99, 0.07, 0.13, 0.055);
      this.playTone('sawtooth', 987.77, 987.77, 0.08, 0.14, 0.11);
      this.playTone('square', 1318.51, 1318.51, 0.11, 0.14, 0.165);
      this.playTone('triangle', 1567.98, 1318.51, 0.26, 0.18, 0.23);
    } else {
      // PLASMA OVERDRIVE: electric hyper-cyber octave fanfare!
      this.playTone('sine', 220, 42, 0.38, 0.3, 0.0);
      this.playTone('sawtooth', 523.25, 1046.5, 0.12, 0.14, 0.0);
      this.playTone('square', 783.99, 783.99, 0.07, 0.13, 0.06);
      this.playTone('square', 1046.5, 1046.5, 0.07, 0.14, 0.12);
      this.playTone('square', 1318.51, 1318.51, 0.08, 0.14, 0.18);
      this.playTone('sawtooth', 1567.98, 2093.0, 0.32, 0.18, 0.24);
      this.playTone('triangle', 2093.0, 1567.98, 0.3, 0.15, 0.3);
    }
  }

  public playKillFanfare(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    // Crisp, punchy retro-cyber C5 -> E5 -> G5 -> C6 chord stinger cutting above BGM
    this.playTone('square', 523.25, 523.25, 0.08, 0.22, 0.0);
    this.playTone('square', 659.25, 659.25, 0.08, 0.22, 0.05);
    this.playTone('square', 783.99, 783.99, 0.09, 0.24, 0.1);
    this.playTone('triangle', 1046.5, 1046.5, 0.24, 0.28, 0.15);
    this.playTone('triangle', 1567.98, 1567.98, 0.2, 0.18, 0.16);
  }

  public playRespawn(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    this.playTone('sine', 260, 780, 0.22, 0.15, 0);
    this.playTone('triangle', 520, 1040, 0.22, 0.12, 0.06);
  }

  public startWorldSlashCharge(): void {
    if (this.wsChargeNodes) return;
    const ctx = this.readySfx();
    if (!ctx || !this.sfxMaster) return;

    const now = ctx.currentTime;
    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(0.0008, now);
    masterGain.gain.linearRampToValueAtTime(0.06, now + 0.08);
    masterGain.connect(this.sfxMaster);

    const toneFilter = ctx.createBiquadFilter();
    toneFilter.type = 'lowpass';
    toneFilter.frequency.setValueAtTime(420, now);
    toneFilter.Q.setValueAtTime(4.5, now);
    toneFilter.connect(masterGain);

    const oscSaw = ctx.createOscillator();
    const sawGain = ctx.createGain();
    oscSaw.type = 'sawtooth';
    oscSaw.frequency.setValueAtTime(110, now);
    sawGain.gain.setValueAtTime(0.36, now);
    oscSaw.connect(sawGain);
    sawGain.connect(toneFilter);

    const oscSquare = ctx.createOscillator();
    const sqGain = ctx.createGain();
    oscSquare.type = 'square';
    oscSquare.frequency.setValueAtTime(165, now);
    oscSquare.detune.setValueAtTime(7, now);
    sqGain.gain.setValueAtTime(0.22, now);
    oscSquare.connect(sqGain);
    sqGain.connect(toneFilter);

    const oscSub = ctx.createOscillator();
    const subGain = ctx.createGain();
    oscSub.type = 'sine';
    oscSub.frequency.setValueAtTime(46, now);
    subGain.gain.setValueAtTime(0.45, now);
    oscSub.connect(subGain);
    subGain.connect(masterGain);

    // Shimmering LFO modulating dual oscillators
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.type = 'sine';
    lfo.frequency.setValueAtTime(5, now);
    lfoGain.gain.setValueAtTime(6, now);
    lfo.connect(lfoGain);
    lfoGain.connect(oscSaw.frequency);
    lfoGain.connect(oscSquare.frequency);

    let noiseSrc: AudioBufferSourceNode | null = null;
    let noiseFilter: BiquadFilterNode | null = null;
    if (this.noiseBuffer) {
      noiseSrc = ctx.createBufferSource();
      noiseSrc.buffer = this.noiseBuffer;
      noiseSrc.loop = true;

      noiseFilter = ctx.createBiquadFilter();
      noiseFilter.type = 'bandpass';
      noiseFilter.frequency.setValueAtTime(520, now);
      noiseFilter.Q.setValueAtTime(3.2, now);

      const noiseGain = ctx.createGain();
      noiseGain.gain.setValueAtTime(0.24, now);

      noiseSrc.connect(noiseFilter);
      noiseFilter.connect(noiseGain);
      noiseGain.connect(masterGain);
      noiseSrc.start(now);
    }

    oscSaw.start(now);
    oscSquare.start(now);
    oscSub.start(now);
    lfo.start(now);

    this.wsChargeNodes = {
      oscSaw,
      oscSquare,
      oscSub,
      lfo,
      lfoGain,
      toneFilter,
      noiseSrc,
      noiseFilter,
      masterGain,
    };
  }

  public updateWorldSlashCharge(progress: number): void {
    const p = Math.max(0, Math.min(1, progress));
    if (!this.wsChargeNodes) {
      if (p > 0.005) {
        this.startWorldSlashCharge();
      }
      if (!this.wsChargeNodes) return;
    }
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    const e = p * p;
    const nodes = this.wsChargeNodes;

    // Escalate laser harmonic pitch, filter cutoff, shimmer speed & rumble over 5 seconds
    const sawFreq = 110 * Math.pow(8.5, p);
    const sqFreq = 165 * Math.pow(8.5, p);
    const subFreq = 46 + p * 46;
    const cutoff = 420 + e * 5800;
    const lfoFreq = 5 + p * 27;
    const lfoDepth = 6 + e * 52;
    const readyBoost = p >= 0.99 ? 0.05 : 0;
    const targetGain = 0.06 + p * 0.24 + readyBoost;

    nodes.oscSaw.frequency.setTargetAtTime(sawFreq, now, 0.035);
    nodes.oscSquare.frequency.setTargetAtTime(sqFreq, now, 0.035);
    nodes.oscSub.frequency.setTargetAtTime(subFreq, now, 0.04);
    nodes.toneFilter.frequency.setTargetAtTime(cutoff, now, 0.04);
    nodes.toneFilter.Q.setTargetAtTime(4.5 + p * 5.2, now, 0.04);
    nodes.lfo.frequency.setTargetAtTime(lfoFreq, now, 0.04);
    nodes.lfoGain.gain.setTargetAtTime(lfoDepth, now, 0.04);
    if (nodes.noiseFilter) {
      nodes.noiseFilter.frequency.setTargetAtTime(520 + e * 4400, now, 0.04);
    }
    nodes.masterGain.gain.setTargetAtTime(targetGain, now, 0.04);
  }

  public stopWorldSlashCharge(): void {
    const nodes = this.wsChargeNodes;
    if (!nodes) return;
    this.wsChargeNodes = null;

    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    try {
      nodes.masterGain.gain.cancelScheduledValues(now);
      nodes.masterGain.gain.setValueAtTime(Math.max(0.001, nodes.masterGain.gain.value), now);
      nodes.masterGain.gain.exponentialRampToValueAtTime(0.0005, now + 0.055);
      const stopAt = now + 0.075;
      nodes.oscSaw.stop(stopAt);
      nodes.oscSquare.stop(stopAt);
      nodes.oscSub.stop(stopAt);
      nodes.lfo.stop(stopAt);
      if (nodes.noiseSrc) {
        nodes.noiseSrc.stop(stopAt);
      }
      window.setTimeout(() => {
        try {
          nodes.masterGain.disconnect();
        } catch {
          // Ignore disconnect errors
        }
      }, 120);
    } catch {
      // Ignore WebAudio stop errors
    }
  }

  public playWorldSlashRelease(): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    // Thunderous sub-bass drop
    this.playTone('sine', 180, 24, 0.78, 0.5, 0);
    this.playTone('triangle', 120, 32, 0.62, 0.28, 0.02);
    // Anime reality-cut resonant slice
    this.playTone('sawtooth', 2600, 140, 0.36, 0.24, 0);
    this.playTone('square', 1750, 92, 0.32, 0.16, 0.015);
    // High dimension-tear crystalline shimmer
    this.playTone('triangle', 3100, 4800, 0.42, 0.14, 0.04);
    this.playTone('sine', 2400, 980, 0.56, 0.14, 0.07);
    // Massive broadband slash burst
    this.playNoiseBurst(0.55, 5200, 160, 0.4, 'bandpass', 1.5);
    this.playNoiseBurst(0.28, 6400, 1800, 0.22, 'highpass', 1.2);
  }

  public playPickup(kind: PickupKind): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    if (kind === PickupKind.WorldSlash) {
      // Epic cosmic power-up chord
      this.playTone('sine', 130, 52, 0.34, 0.3, 0);
      this.playTone('sawtooth', 440, 440, 0.08, 0.13, 0);
      this.playTone('sawtooth', 659.25, 659.25, 0.08, 0.14, 0.06);
      this.playTone('square', 880, 880, 0.1, 0.14, 0.12);
      this.playTone('triangle', 1318.51, 1760, 0.3, 0.18, 0.18);
      this.playNoiseBurst(0.26, 1200, 4200, 0.18, 'bandpass', 1.6);
    } else {
      // Crisp cyan energy shield charge
      this.playTone('triangle', 523.25, 523.25, 0.075, 0.15, 0);
      this.playTone('triangle', 659.25, 659.25, 0.075, 0.15, 0.05);
      this.playTone('sine', 783.99, 1046.5, 0.22, 0.18, 0.1);
      this.playNoiseBurst(0.18, 2200, 4600, 0.12, 'highpass', 1.4);
    }
  }

  public playAirOrb(kind: AirOrbKind): void {
    const ctx = this.readySfx();
    if (!ctx) return;
    if (kind === 'jump') {
      this.playTone('triangle', 520, 1080, 0.12, 0.19, 0);
      this.playTone('square', 780, 1380, 0.09, 0.11, 0.02);
    } else if (kind === 'dash') {
      this.playTone('sawtooth', 640, 1680, 0.15, 0.18, 0);
      this.playTone('triangle', 980, 1960, 0.13, 0.13, 0.02);
      this.playNoiseBurst(0.16, 2600, 1100, 0.2, 'highpass', 1.3);
    } else {
      // Sky boost orb
      this.playTone('sine', 180, 72, 0.18, 0.24, 0);
      this.playTone('square', 440, 880, 0.1, 0.14, 0);
      this.playTone('sawtooth', 880, 1760, 0.2, 0.16, 0.05);
      this.playNoiseBurst(0.2, 1400, 3800, 0.18, 'bandpass', 1.4);
    }
  }

  public startLaserBeam(): void {
    if (this.laserNodes) return;
    const ctx = this.readySfx();
    if (!ctx || !this.sfxMaster) return;

    const now = ctx.currentTime;
    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(0.001, now);
    masterGain.gain.linearRampToValueAtTime(0.14, now + 0.045);
    masterGain.connect(this.sfxMaster);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1650, now);
    filter.Q.setValueAtTime(2.6, now);
    filter.connect(masterGain);

    const oscCore = ctx.createOscillator();
    oscCore.type = 'sawtooth';
    oscCore.frequency.setValueAtTime(420, now);
    const coreGain = ctx.createGain();
    coreGain.gain.setValueAtTime(0.45, now);
    oscCore.connect(coreGain);
    coreGain.connect(filter);

    const oscHarm = ctx.createOscillator();
    oscHarm.type = 'triangle';
    oscHarm.frequency.setValueAtTime(840, now);
    const harmGain = ctx.createGain();
    harmGain.gain.setValueAtTime(0.32, now);
    oscHarm.connect(harmGain);
    harmGain.connect(masterGain);

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.setValueAtTime(28, now);
    const lfoGain = ctx.createGain();
    lfoGain.gain.setValueAtTime(18, now);
    lfo.connect(lfoGain);
    lfoGain.connect(oscCore.frequency);
    lfoGain.connect(oscHarm.frequency);

    let noiseSrc: AudioBufferSourceNode | null = null;
    if (this.noiseBuffer) {
      noiseSrc = ctx.createBufferSource();
      noiseSrc.buffer = this.noiseBuffer;
      noiseSrc.loop = true;
      const nFilter = ctx.createBiquadFilter();
      nFilter.type = 'highpass';
      nFilter.frequency.setValueAtTime(2800, now);
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.22, now);
      noiseSrc.connect(nFilter);
      nFilter.connect(nGain);
      nGain.connect(masterGain);
      noiseSrc.start(now);
    }

    oscCore.start(now);
    oscHarm.start(now);
    lfo.start(now);

    this.laserNodes = {
      oscCore,
      oscHarm,
      lfo,
      lfoGain,
      filter,
      noiseSrc,
      masterGain,
    };
  }

  public stopLaserBeam(): void {
    const nodes = this.laserNodes;
    if (!nodes) return;
    this.laserNodes = null;
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    try {
      nodes.masterGain.gain.cancelScheduledValues(now);
      nodes.masterGain.gain.setValueAtTime(Math.max(0.001, nodes.masterGain.gain.value), now);
      nodes.masterGain.gain.exponentialRampToValueAtTime(0.0005, now + 0.055);
      const stopAt = now + 0.07;
      nodes.oscCore.stop(stopAt);
      nodes.oscHarm.stop(stopAt);
      nodes.lfo.stop(stopAt);
      if (nodes.noiseSrc) nodes.noiseSrc.stop(stopAt);
      window.setTimeout(() => {
        try {
          nodes.masterGain.disconnect();
        } catch {
          // Ignore
        }
      }, 110);
    } catch {
      // Ignore
    }
  }

  public playForgeCycle(): void {
    this.ensureContext();
    const ctx = this.readySfx();
    if (!ctx) return;
    // Crisp holographic mechanical ratchet click
    this.playTone('triangle', 540, 880, 0.055, 0.12, 0);
    this.playTone('square', 1080, 740, 0.04, 0.06, 0.02);
  }

  public playForgeEquip(): void {
    this.ensureContext();
    const ctx = this.readySfx();
    if (!ctx) return;
    // Magnetic lock-in chime
    this.playTone('triangle', 440, 660, 0.07, 0.14, 0);
    this.playTone('sine', 880, 1320, 0.14, 0.15, 0.05);
    this.playNoiseBurst(0.08, 3200, 1200, 0.09, 'highpass', 1.4);
  }

  public playForgeCraft(): void {
    this.ensureContext();
    const ctx = this.readySfx();
    if (!ctx) return;
    // Futuristic blacksmith anvil clang + plasma steam quench + triumph triad
    this.playTone('square', 1620, 1180, 0.24, 0.19, 0);
    this.playTone('triangle', 2440, 1860, 0.28, 0.16, 0.006);
    this.playTone('sine', 210, 62, 0.26, 0.28, 0);
    this.playNoiseBurst(0.32, 4800, 900, 0.22, 'bandpass', 1.2);
    this.playTone('sawtooth', 523.25, 523.25, 0.14, 0.12, 0.14);
    this.playTone('sawtooth', 659.25, 659.25, 0.14, 0.13, 0.2);
    this.playTone('triangle', 1046.5, 1318.5, 0.34, 0.17, 0.26);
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
