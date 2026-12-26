import type {
  ContactImpactEvent,
  FractureEvent,
  MaterialKind,
  OrdnanceExplosionEvent,
  OrdnanceKind,
  SplashEvent,
} from '../core/types';

export const MAX_AUDIO_VOICES = 12;

export interface AudioEngineOptions {
  /** Optional AudioContext factory for deterministic unit testing */
  createContext?: () => AudioContext | null;
  /** Initial mute state (default: false) */
  initialMuted?: boolean;
  /** Concurrent transient SFX voice cap (clamped to [1, MAX_AUDIO_VOICES], default: 12) */
  maxVoices?: number;
}

interface AudioSessionLike {
  type: 'auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';
}

interface NavigatorWithAudioSession extends Navigator {
  audioSession?: AudioSessionLike;
}

type AudioContextConstructor = new (contextOptions?: AudioContextOptions) => AudioContext;

interface WindowWithWebkitAudio {
  AudioContext?: AudioContextConstructor;
  webkitAudioContext?: AudioContextConstructor;
}

type VoicePriority = 'low' | 'normal' | 'high';

interface ActiveVoice {
  readonly id: number;
  readonly startedAt: number;
  readonly endAt: number;
  readonly priority: VoicePriority;
  readonly release: () => void;
}

interface AllocatedVoice {
  ctx: AudioContext;
  now: number;
  voiceGain: GainNode;
  registerSource: (src: AudioScheduledSourceNode) => void;
  finish: (primarySource: AudioScheduledSourceNode | null) => void;
  release: () => void;
}

interface TimeoutHandleLike {
  unref?: () => void;
}

const MASTER_ACTIVE_GAIN = 0.85;
const SFX_BUS_GAIN = 0.9;
const AMBIENT_ACTIVE_GAIN = 0.042;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function safeNum(v: number, fallback: number, min: number, max: number): number {
  return Number.isFinite(v) ? clamp(v, min, max) : fallback;
}

function resolveBrowserAudioContext(): AudioContext | null {
  try {
    const scope = globalThis as unknown as WindowWithWebkitAudio;
    const Ctor = scope.AudioContext ?? scope.webkitAudioContext;
    if (typeof Ctor !== 'function') {
      return null;
    }
    return new Ctor();
  } catch {
    return null;
  }
}

function setParamSmooth(param: AudioParam, value: number, now: number, timeConst = 0.015): void {
  const safeVal = safeNum(value, 0, -1e6, 1e6);
  const safeNow = safeNum(now, 0, 0, 1e9);
  try {
    if (typeof param.cancelScheduledValues === 'function') {
      param.cancelScheduledValues(safeNow);
    }
    if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(safeVal, safeNow, Math.max(0.001, timeConst));
      return;
    }
  } catch {
    // Fall through to direct assignment
  }
  try {
    param.value = safeVal;
  } catch {
    // Ignore read-only mock param errors
  }
}

function scheduleExpRamp(param: AudioParam, startVal: number, endVal: number, startTime: number, endTime: number): void {
  const s0 = Math.max(0.0001, safeNum(startVal, 0.001, 0.0001, 24000));
  const s1 = Math.max(0.0001, safeNum(endVal, 0.001, 0.0001, 24000));
  const t0 = safeNum(startTime, 0, 0, 1e9);
  const t1 = Math.max(t0 + 0.005, safeNum(endTime, t0 + 0.05, t0 + 0.005, 1e9));
  try {
    if (typeof param.setValueAtTime === 'function') {
      param.setValueAtTime(s0, t0);
    } else {
      param.value = s0;
    }
    if (typeof param.exponentialRampToValueAtTime === 'function') {
      param.exponentialRampToValueAtTime(s1, t1);
    } else if (typeof param.linearRampToValueAtTime === 'function') {
      param.linearRampToValueAtTime(s1, t1);
    } else {
      param.value = s1;
    }
  } catch {
    try {
      param.value = s1;
    } catch {
      // Ignore
    }
  }
}

function scheduleGainEnv(
  param: AudioParam,
  peak: number,
  startTime: number,
  attackSec: number,
  durationSec: number,
): void {
  const p = safeNum(peak, 0.2, 0.0005, 1.5);
  const t0 = safeNum(startTime, 0, 0, 1e9);
  const atk = safeNum(attackSec, 0.004, 0.001, 0.25);
  const dur = safeNum(durationSec, 0.15, atk + 0.01, 5.0);
  try {
    if (typeof param.setValueAtTime === 'function') {
      param.setValueAtTime(0.0001, t0);
    }
    if (typeof param.linearRampToValueAtTime === 'function') {
      param.linearRampToValueAtTime(p, t0 + atk);
    }
    if (typeof param.exponentialRampToValueAtTime === 'function') {
      param.exponentialRampToValueAtTime(0.0001, t0 + dur);
    } else {
      param.value = p;
    }
  } catch {
    try {
      param.value = p;
    } catch {
      // Ignore
    }
  }
}

function createNoiseBuffer(
  ctx: AudioContext,
  durationSec: number,
  color: 'white' | 'pink' | 'brown',
): AudioBuffer | null {
  try {
    const sampleRate = safeNum(ctx.sampleRate, 44100, 8000, 96000);
    const length = Math.max(1, Math.floor(sampleRate * durationSec));
    const buffer = ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);

    // Deterministic xorshift32 PRNG for clean zero-dependency procedural noise
    let state = color === 'white' ? 0x12345678 : color === 'pink' ? 0x9e3779b9 : 0x5bd1e995;
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let brown = 0;
    let maxAbs = 0.0001;

    for (let i = 0; i < length; i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      const white = ((state >>> 0) / 2147483648) - 1;

      let sample = white;
      if (color === 'pink') {
        b0 = 0.99765 * b0 + white * 0.099046;
        b1 = 0.96300 * b1 + white * 0.2965164;
        b2 = 0.57000 * b2 + white * 1.0526913;
        sample = (b0 + b1 + b2 + white * 0.1848) * 0.22;
      } else if (color === 'brown') {
        brown = (brown + 0.025 * white) / 1.025;
        sample = brown * 3.5;
      }

      data[i] = sample;
      const abs = Math.abs(sample);
      if (abs > maxAbs) {
        maxAbs = abs;
      }
    }

    if (color !== 'white' && maxAbs > 0) {
      const norm = 0.88 / maxAbs;
      for (let i = 0; i < length; i++) {
        data[i] = clamp(data[i]! * norm, -1, 1);
      }
    }

    return buffer;
  } catch {
    return null;
  }
}

export class AudioEngine {
  private readonly createContextFn?: () => AudioContext | null;
  private readonly maxVoices: number;

  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private sfxBus: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private ambientGain: GainNode | null = null;
  private ambientSource: AudioBufferSourceNode | null = null;
  private ambientFilter: BiquadFilterNode | null = null;
  private ambientLfo: OscillatorNode | null = null;
  private ambientLfoGain: GainNode | null = null;

  private whiteBuffer: AudioBuffer | null = null;
  private pinkBuffer: AudioBuffer | null = null;
  private brownBuffer: AudioBuffer | null = null;

  private readonly activeVoices = new Set<ActiveVoice>();
  private nextVoiceId = 1;
  private muted: boolean;
  private hidden = false;
  private unlocked = false;
  private unlockPrimeDone = false;
  private disposed = false;

  // Cooldown timestamps (ms) to prevent metallic buzzing under 40-block collapse storms
  private lastImpactMs = -Infinity;
  private lastImpactImpulse = 0;
  private lastFractureMs = -Infinity;
  private lastSplashMs = -Infinity;
  private jitterCounter = 0;

  constructor(options: AudioEngineOptions = {}) {
    this.createContextFn = options.createContext;
    this.muted = Boolean(options.initialMuted);
    this.maxVoices = safeNum(
      options.maxVoices ?? MAX_AUDIO_VOICES,
      MAX_AUDIO_VOICES,
      1,
      MAX_AUDIO_VOICES,
    );
    this.configureIosAudioSession();
  }

  public unlock(): boolean {
    if (this.disposed) {
      return false;
    }

    if (
      this.ctx &&
      (this.ctx.state as string) === 'running' &&
      this.unlocked &&
      this.unlockPrimeDone
    ) {
      return true;
    }

    this.configureIosAudioSession();

    if (this.ctx && (this.ctx.state as string) === 'closed') {
      this.cleanupAudioGraph(false);
      this.unlocked = false;
      this.unlockPrimeDone = false;
    }

    if (!this.ctx) {
      try {
        this.ctx = this.createContextFn ? this.createContextFn() : resolveBrowserAudioContext();
      } catch {
        this.ctx = null;
      }
      if (!this.ctx) {
        return false;
      }
      if ((this.ctx.state as string) === 'closed') {
        this.cleanupAudioGraph(false);
        this.unlocked = false;
        return false;
      }
      try {
        this.initAudioGraph(this.ctx);
      } catch {
        this.cleanupAudioGraph(true);
        return false;
      }
    }

    if (!this.ctx || (this.ctx.state as string) === 'closed') {
      this.cleanupAudioGraph(false);
      this.unlocked = false;
      return false;
    }

    try {
      const state = this.ctx.state as string;
      if (
        (state === 'suspended' || state === 'interrupted') &&
        typeof this.ctx.resume === 'function'
      ) {
        void Promise.resolve(this.ctx.resume()).catch(() => {});
      }
    } catch {
      // Ignore resume errors on restricted contexts
    }

    // Play a 1-sample silent prime buffer synchronously inside user gesture (WebKit iOS Safari requirement)
    if (!this.unlockPrimeDone && this.ctx && this.masterGain) {
      this.unlockPrimeDone = true;
      try {
        const primeBuf = this.ctx.createBuffer(1, 1, safeNum(this.ctx.sampleRate, 44100, 8000, 96000));
        const src = this.ctx.createBufferSource();
        src.buffer = primeBuf;
        src.connect(this.masterGain);
        src.start(0);
      } catch {
        // Ignore prime errors on minimal mocks
      }
    }

    this.unlocked = true;
    this.applyOutputGains();
    return true;
  }

  public isUnlocked(): boolean {
    return (
      this.unlocked &&
      !this.disposed &&
      this.ctx !== null &&
      (this.ctx.state as string) !== 'closed'
    );
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public setMuted(muted: boolean): void {
    const next = Boolean(muted);
    this.muted = next;
    if (!this.disposed) {
      this.applyOutputGains();
    }
  }

  public handleVisibilityChange(hidden: boolean): void {
    if (this.disposed) {
      return;
    }
    this.hidden = Boolean(hidden);
    if (!this.ctx || (this.ctx.state as string) === 'closed') {
      return;
    }

    if (this.hidden) {
      this.applyOutputGains();
      try {
        if (typeof this.ctx.suspend === 'function') {
          void Promise.resolve(this.ctx.suspend()).catch(() => {});
        }
      } catch {
        // Ignore suspend errors
      }
    } else {
      try {
        if (typeof this.ctx.resume === 'function') {
          void Promise.resolve(this.ctx.resume()).catch(() => {});
        }
      } catch {
        // Ignore resume errors
      }
      this.applyOutputGains();
    }
  }

  public getActiveVoiceCount(): number {
    this.sweepExpiredVoices();
    return this.activeVoices.size;
  }

  public playImpact(ev: ContactImpactEvent): void {
    if (!this.canPlaySfx()) {
      return;
    }
    const impulse = ev && Number.isFinite(ev.impulse) ? ev.impulse : Number.NaN;
    if (!Number.isFinite(impulse) || impulse < 350) {
      return;
    }

    const nowMs = this.nowMs();
    const minInterval = impulse > this.lastImpactImpulse * 1.6 ? 15 : 35;
    if (nowMs - this.lastImpactMs < minInterval) {
      return;
    }
    this.lastImpactMs = nowMs;
    this.lastImpactImpulse = impulse;

    const intensity = clamp(Math.log1p(impulse / 1200) / 4.2, 0.08, 1);
    const primaryMat = this.selectPrimaryMaterial(ev.materialA, ev.materialB);
    const priority: VoicePriority = intensity < 0.25 ? 'low' : 'normal';

    if (primaryMat === 'steel' || primaryMat === 'brass') {
      this.synthMetallicImpact(primaryMat, intensity, priority);
    } else if (primaryMat === 'glass') {
      this.synthGlassImpact(intensity, priority);
    } else if (primaryMat === 'timber') {
      this.synthTimberImpact(intensity, priority);
    } else {
      this.synthStoneImpact(intensity, priority);
    }
  }

  public playFracture(ev: FractureEvent): void {
    if (!this.canPlaySfx()) {
      return;
    }
    const intensity = safeNum(ev?.intensity ?? 0.6, 0.6, 0.05, 1);
    const nowMs = this.nowMs();
    const minInterval = intensity >= 0.85 ? 18 : 45;
    if (nowMs - this.lastFractureMs < minInterval) {
      return;
    }
    this.lastFractureMs = nowMs;

    const mat: MaterialKind = ev?.material ?? 'limestone';
    const priority: VoicePriority = intensity >= 0.85 ? 'high' : 'normal';

    if (mat === 'glass') {
      this.synthGlassFracture(intensity, priority);
    } else if (mat === 'steel' || mat === 'brass') {
      this.synthMetalFracture(intensity, priority);
    } else if (mat === 'timber') {
      this.synthTimberFracture(intensity, priority);
    } else {
      this.synthStoneFracture(intensity, priority);
    }
  }

  public playSplash(ev: SplashEvent): void {
    if (!this.canPlaySfx()) {
      return;
    }
    const speed = ev && Number.isFinite(ev.speed) ? ev.speed : Number.NaN;
    if (!Number.isFinite(speed) || speed < 0.9) {
      return;
    }
    const nowMs = this.nowMs();
    if (nowMs - this.lastSplashMs < 55) {
      return;
    }
    this.lastSplashMs = nowMs;

    const mass = safeNum(ev?.mass ?? 200, 200, 1, 1e6);
    const energy = clamp(Math.log1p(mass / 180) * 0.55 + Math.min(speed, 30) / 30 * 0.45, 0.12, 1);
    const duration = 0.35 + energy * 0.35;
    const priority: VoicePriority = energy < 0.25 ? 'low' : 'normal';

    this.withVoice(duration, priority, ({ ctx, now, voiceGain, registerSource, finish }) => {
      // Plunge sub thump
      const plungeOsc = ctx.createOscillator();
      const plungeGain = ctx.createGain();
      plungeOsc.type = 'sine';
      scheduleExpRamp(plungeOsc.frequency, 130 + energy * 30, 44, now, now + 0.16);
      scheduleGainEnv(plungeGain.gain, 0.34 * energy, now, 0.005, 0.18);
      plungeOsc.connect(plungeGain);
      plungeGain.connect(voiceGain);
      plungeOsc.start(now);
      plungeOsc.stop(now + 0.19);
      registerSource(plungeOsc);

      // Spray noise swell
      let primary: AudioScheduledSourceNode = plungeOsc;
      if (this.whiteBuffer) {
        const spraySrc = ctx.createBufferSource();
        spraySrc.buffer = this.whiteBuffer;
        const bpf = ctx.createBiquadFilter();
        bpf.type = 'bandpass';
        bpf.Q.value = 0.9;
        scheduleExpRamp(bpf.frequency, 450, 1750, now, now + 0.09);
        scheduleExpRamp(bpf.frequency, 1750, 580, now + 0.09, now + duration);
        const sprayGain = ctx.createGain();
        scheduleGainEnv(sprayGain.gain, 0.42 * energy, now, 0.02, duration);
        spraySrc.connect(bpf);
        bpf.connect(sprayGain);
        sprayGain.connect(voiceGain);
        spraySrc.start(now, this.noiseOffset(0.4));
        spraySrc.stop(now + duration);
        registerSource(spraySrc);
        primary = spraySrc;
      }

      // Heavy debris bubble chirp
      if (mass > 400) {
        const bubbleOsc = ctx.createOscillator();
        const bubbleGain = ctx.createGain();
        bubbleOsc.type = 'sine';
        scheduleExpRamp(bubbleOsc.frequency, 240, 520, now + 0.07, now + 0.24);
        scheduleGainEnv(bubbleGain.gain, 0.18 * energy, now + 0.07, 0.01, 0.18);
        bubbleOsc.connect(bubbleGain);
        bubbleGain.connect(voiceGain);
        bubbleOsc.start(now + 0.07);
        bubbleOsc.stop(now + 0.26);
        registerSource(bubbleOsc);
      }

      finish(primary);
    });
  }

  public playLaunch(kind: OrdnanceKind): void {
    if (!this.canPlaySfx()) {
      return;
    }
    const duration = kind === 'vortex' ? 0.28 : kind === 'resonance' ? 0.25 : 0.22;
    this.withVoice(duration, 'high', ({ ctx, now, voiceGain, registerSource, finish }) => {
      const osc = ctx.createOscillator();
      const oscGain = ctx.createGain();
      let primary: AudioScheduledSourceNode = osc;

      if (kind === 'breach') {
        osc.type = 'triangle';
        scheduleExpRamp(osc.frequency, 240, 120, now, now + 0.14);
        scheduleGainEnv(oscGain.gain, 0.36, now, 0.004, 0.16);

        const latch = ctx.createOscillator();
        const latchGain = ctx.createGain();
        latch.type = 'sine';
        latch.frequency.value = 1400;
        scheduleGainEnv(latchGain.gain, 0.14, now + 0.06, 0.003, 0.07);
        latch.connect(latchGain);
        latchGain.connect(voiceGain);
        latch.start(now + 0.06);
        latch.stop(now + 0.14);
        registerSource(latch);
      } else if (kind === 'resonance') {
        osc.type = 'sine';
        scheduleExpRamp(osc.frequency, 520, 880, now, now + 0.22);
        scheduleGainEnv(oscGain.gain, 0.28, now, 0.005, 0.24);

        const overtone = ctx.createOscillator();
        const overGain = ctx.createGain();
        overtone.type = 'sine';
        overtone.frequency.value = 1040;
        scheduleGainEnv(overGain.gain, 0.16, now, 0.005, 0.2);
        overtone.connect(overGain);
        overGain.connect(voiceGain);
        overtone.start(now);
        overtone.stop(now + 0.22);
        registerSource(overtone);
      } else if (kind === 'vortex') {
        osc.type = 'sawtooth';
        const lpf = ctx.createBiquadFilter();
        lpf.type = 'lowpass';
        lpf.frequency.value = 900;
        scheduleExpRamp(osc.frequency, 360, 140, now, now + 0.13);
        scheduleExpRamp(osc.frequency, 140, 420, now + 0.13, now + 0.26);
        scheduleGainEnv(oscGain.gain, 0.26, now, 0.008, 0.27);
        osc.connect(lpf);
        lpf.connect(oscGain);
        oscGain.connect(voiceGain);
        osc.start(now);
        osc.stop(now + 0.28);
        registerSource(osc);
        finish(osc);
        return;
      } else {
        // slug rail thump + air rush
        osc.type = 'triangle';
        scheduleExpRamp(osc.frequency, 180, 52, now, now + 0.15);
        scheduleGainEnv(oscGain.gain, 0.42, now, 0.003, 0.17);

        if (this.whiteBuffer) {
          const rush = ctx.createBufferSource();
          rush.buffer = this.whiteBuffer;
          const bpf = ctx.createBiquadFilter();
          bpf.type = 'bandpass';
          bpf.frequency.value = 1100;
          bpf.Q.value = 1.4;
          const rushGain = ctx.createGain();
          scheduleGainEnv(rushGain.gain, 0.22, now, 0.006, 0.18);
          rush.connect(bpf);
          bpf.connect(rushGain);
          rushGain.connect(voiceGain);
          rush.start(now, this.noiseOffset(0.3));
          rush.stop(now + 0.2);
          registerSource(rush);
          primary = rush;
        }
      }

      osc.connect(oscGain);
      oscGain.connect(voiceGain);
      osc.start(now);
      osc.stop(now + duration);
      registerSource(osc);
      finish(primary);
    });
  }

  public playExplosion(ev: OrdnanceExplosionEvent): void {
    if (!this.canPlaySfx()) {
      return;
    }
    const kind: OrdnanceKind = ev?.kind ?? 'breach';
    const strength = safeNum(ev?.strength ?? 45_000, 45_000, 1000, 1e7);
    const scale = clamp(Math.log1p(strength / 20_000) / 2.0, 0.45, 1.0);
    const duration = kind === 'breach' ? 0.68 : kind === 'vortex' ? 0.65 : kind === 'resonance' ? 0.5 : 0.38;

    this.withVoice(duration, 'high', ({ ctx, now, voiceGain, registerSource, finish }) => {
      if (kind === 'breach') {
        const sub = ctx.createOscillator();
        const subGain = ctx.createGain();
        sub.type = 'sine';
        scheduleExpRamp(sub.frequency, 110, 26, now, now + 0.55);
        scheduleGainEnv(subGain.gain, 0.65 * scale, now, 0.004, 0.58);
        sub.connect(subGain);
        subGain.connect(voiceGain);
        sub.start(now);
        sub.stop(now + 0.6);
        registerSource(sub);

        let primary: AudioScheduledSourceNode = sub;
        if (this.brownBuffer) {
          const rumble = ctx.createBufferSource();
          rumble.buffer = this.brownBuffer;
          const lpf = ctx.createBiquadFilter();
          lpf.type = 'lowpass';
          scheduleExpRamp(lpf.frequency, 950, 120, now, now + 0.65);
          const rGain = ctx.createGain();
          scheduleGainEnv(rGain.gain, 0.55 * scale, now, 0.006, 0.66);
          rumble.connect(lpf);
          lpf.connect(rGain);
          rGain.connect(voiceGain);
          rumble.start(now, this.noiseOffset(0.5));
          rumble.stop(now + 0.68);
          registerSource(rumble);
          primary = rumble;
        }

        if (this.whiteBuffer) {
          const crack = ctx.createBufferSource();
          crack.buffer = this.whiteBuffer;
          const bpf = ctx.createBiquadFilter();
          bpf.type = 'bandpass';
          bpf.frequency.value = 1600;
          const cGain = ctx.createGain();
          scheduleGainEnv(cGain.gain, 0.38 * scale, now, 0.002, 0.065);
          crack.connect(bpf);
          bpf.connect(cGain);
          cGain.connect(voiceGain);
          crack.start(now, this.noiseOffset(0.2));
          crack.stop(now + 0.07);
          registerSource(crack);
        }

        finish(primary);
      } else if (kind === 'vortex') {
        // Inward pull (0..0.28s) -> outward snap (0.28..0.64s)
        const sweep = ctx.createOscillator();
        const sweepGain = ctx.createGain();
        sweep.type = 'sine';
        scheduleExpRamp(sweep.frequency, 75, 380, now, now + 0.28);
        scheduleExpRamp(sweep.frequency, 160, 30, now + 0.28, now + 0.62);
        scheduleGainEnv(sweepGain.gain, 0.52 * scale, now, 0.04, 0.63);
        sweep.connect(sweepGain);
        sweepGain.connect(voiceGain);
        sweep.start(now);
        sweep.stop(now + 0.64);
        registerSource(sweep);

        let primary: AudioScheduledSourceNode = sweep;
        if (this.pinkBuffer) {
          const pull = ctx.createBufferSource();
          pull.buffer = this.pinkBuffer;
          const bpf = ctx.createBiquadFilter();
          bpf.type = 'bandpass';
          bpf.Q.value = 4.0;
          scheduleExpRamp(bpf.frequency, 180, 1600, now, now + 0.28);
          const pGain = ctx.createGain();
          scheduleGainEnv(pGain.gain, 0.36 * scale, now, 0.02, 0.3);
          pull.connect(bpf);
          bpf.connect(pGain);
          pGain.connect(voiceGain);
          pull.start(now, this.noiseOffset(0.4));
          pull.stop(now + 0.31);
          registerSource(pull);
        }

        if (this.whiteBuffer) {
          const snap = ctx.createBufferSource();
          snap.buffer = this.whiteBuffer;
          const hpf = ctx.createBiquadFilter();
          hpf.type = 'highpass';
          hpf.frequency.value = 1200;
          const sGain = ctx.createGain();
          scheduleGainEnv(sGain.gain, 0.34 * scale, now + 0.28, 0.004, 0.34);
          snap.connect(hpf);
          hpf.connect(sGain);
          sGain.connect(voiceGain);
          snap.start(now + 0.28, this.noiseOffset(0.3));
          snap.stop(now + 0.65);
          registerSource(snap);
          primary = snap;
        }

        finish(primary);
      } else if (kind === 'resonance') {
        const punch = ctx.createOscillator();
        const punchGain = ctx.createGain();
        punch.type = 'sine';
        scheduleExpRamp(punch.frequency, 120, 45, now, now + 0.22);
        scheduleGainEnv(punchGain.gain, 0.38 * scale, now, 0.003, 0.25);
        punch.connect(punchGain);
        punchGain.connect(voiceGain);
        punch.start(now);
        punch.stop(now + 0.26);
        registerSource(punch);

        let primary: AudioScheduledSourceNode = punch;
        const freqs = [310, 620, 935];
        for (let i = 0; i < freqs.length; i++) {
          const bell = ctx.createOscillator();
          const bGain = ctx.createGain();
          bell.type = 'sine';
          bell.frequency.value = freqs[i]!;
          const d = 0.48 - i * 0.09;
          scheduleGainEnv(bGain.gain, (0.24 - i * 0.05) * scale, now, 0.003, d);
          bell.connect(bGain);
          bGain.connect(voiceGain);
          bell.start(now);
          bell.stop(now + d + 0.01);
          registerSource(bell);
          if (i === 0) primary = bell;
        }

        finish(primary);
      } else {
        // slug kinetic boom
        const boom = ctx.createOscillator();
        const bGain = ctx.createGain();
        boom.type = 'triangle';
        scheduleExpRamp(boom.frequency, 100, 32, now, now + 0.32);
        scheduleGainEnv(bGain.gain, 0.5 * scale, now, 0.003, 0.35);
        boom.connect(bGain);
        bGain.connect(voiceGain);
        boom.start(now);
        boom.stop(now + 0.36);
        registerSource(boom);

        let primary: AudioScheduledSourceNode = boom;
        if (this.pinkBuffer) {
          const dust = ctx.createBufferSource();
          dust.buffer = this.pinkBuffer;
          const lpf = ctx.createBiquadFilter();
          lpf.type = 'lowpass';
          scheduleExpRamp(lpf.frequency, 750, 180, now, now + 0.36);
          const dGain = ctx.createGain();
          scheduleGainEnv(dGain.gain, 0.34 * scale, now, 0.005, 0.37);
          dust.connect(lpf);
          lpf.connect(dGain);
          dGain.connect(voiceGain);
          dust.start(now, this.noiseOffset(0.4));
          dust.stop(now + 0.38);
          registerSource(dust);
          primary = dust;
        }

        finish(primary);
      }
    });
  }

  public playVictory(stars: number): void {
    if (!this.canPlaySfx()) {
      return;
    }
    const clampedStars = Math.round(safeNum(stars, 1, 1, 3));
    const notes =
      clampedStars >= 3
        ? [523.25, 659.25, 783.99, 987.77, 1174.66] // C5-E5-G5-B5-D6
        : clampedStars === 2
          ? [523.25, 659.25, 783.99, 1046.5] // C5-E5-G5-C6
          : [523.25, 659.25, 783.99]; // C5-E5-G5

    const stepSec = 0.085;
    const totalDur = notes.length * stepSec + 0.55;
    this.withVoice(totalDur, 'high', ({ ctx, now, voiceGain, registerSource, finish }) => {
      const lpf = ctx.createBiquadFilter();
      lpf.type = 'lowpass';
      lpf.frequency.value = 3600;
      lpf.connect(voiceGain);

      let lastOsc: AudioScheduledSourceNode | null = null;
      for (let i = 0; i < notes.length; i++) {
        const freq = notes[i]!;
        const start = now + i * stepSec;
        const noteDur = i === notes.length - 1 ? 0.52 : 0.3;

        const tri = ctx.createOscillator();
        const triGain = ctx.createGain();
        tri.type = 'triangle';
        tri.frequency.value = freq;
        scheduleGainEnv(triGain.gain, 0.22, start, 0.012, noteDur);
        tri.connect(triGain);
        triGain.connect(lpf);
        tri.start(start);
        tri.stop(start + noteDur + 0.02);
        registerSource(tri);
        lastOsc = tri;

        const oct = ctx.createOscillator();
        const octGain = ctx.createGain();
        oct.type = 'sine';
        oct.frequency.value = freq * 0.5;
        scheduleGainEnv(octGain.gain, 0.1, start, 0.015, noteDur);
        oct.connect(octGain);
        octGain.connect(lpf);
        oct.start(start);
        oct.stop(start + noteDur + 0.02);
        registerSource(oct);
      }

      finish(lastOsc);
    });
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unlocked = false;

    for (const voice of Array.from(this.activeVoices)) {
      voice.release();
    }
    this.activeVoices.clear();

    this.cleanupAudioGraph(true);
  }

  private safeDisconnect(node: AudioNode | null | undefined): void {
    if (!node) {
      return;
    }
    try {
      node.disconnect();
    } catch {
      // Ignore individual node disconnect errors
    }
  }

  private cleanupAudioGraph(closeCtx: boolean): void {
    for (const voice of Array.from(this.activeVoices)) {
      voice.release();
    }
    this.activeVoices.clear();

    try {
      this.ambientSource?.stop();
    } catch {
      // Ignore
    }
    try {
      this.ambientLfo?.stop();
    } catch {
      // Ignore
    }
    this.safeDisconnect(this.ambientSource);
    this.safeDisconnect(this.ambientFilter);
    this.safeDisconnect(this.ambientLfo);
    this.safeDisconnect(this.ambientLfoGain);
    this.safeDisconnect(this.ambientGain);
    this.safeDisconnect(this.sfxBus);
    this.safeDisconnect(this.compressor);
    this.safeDisconnect(this.masterGain);

    const ctxToClose = this.ctx;
    this.ctx = null;
    this.masterGain = null;
    this.sfxBus = null;
    this.compressor = null;
    this.ambientGain = null;
    this.ambientSource = null;
    this.ambientFilter = null;
    this.ambientLfo = null;
    this.ambientLfoGain = null;
    this.whiteBuffer = null;
    this.pinkBuffer = null;
    this.brownBuffer = null;
    this.lastImpactMs = -Infinity;
    this.lastImpactImpulse = 0;
    this.lastFractureMs = -Infinity;
    this.lastSplashMs = -Infinity;

    if (closeCtx && ctxToClose && typeof ctxToClose.close === 'function') {
      try {
        void Promise.resolve(ctxToClose.close()).catch(() => {});
      } catch {
        // Ignore close errors
      }
    }
  }

  private configureIosAudioSession(): void {
    try {
      const nav =
        typeof navigator !== 'undefined' ? (navigator as NavigatorWithAudioSession) : undefined;
      if (nav?.audioSession && 'type' in nav.audioSession) {
        nav.audioSession.type = 'playback';
      }
    } catch {
      // Ignore on browsers where navigator.audioSession is absent or read-only
    }
  }

  private initAudioGraph(ctx: AudioContext): void {
    const masterGain = ctx.createGain();
    masterGain.gain.value = this.muted || this.hidden ? 0 : MASTER_ACTIVE_GAIN;
    masterGain.connect(ctx.destination);
    this.masterGain = masterGain;

    let mixTarget: AudioNode = masterGain;
    if (typeof ctx.createDynamicsCompressor === 'function') {
      try {
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -14;
        comp.knee.value = 18;
        comp.ratio.value = 8;
        comp.attack.value = 0.003;
        comp.release.value = 0.18;
        comp.connect(masterGain);
        this.compressor = comp;
        mixTarget = comp;
      } catch {
        this.compressor = null;
      }
    }

    const sfxBus = ctx.createGain();
    sfxBus.gain.value = SFX_BUS_GAIN;
    sfxBus.connect(mixTarget);
    this.sfxBus = sfxBus;

    // Pre-bake noise buffers once at unlock (zero per-event AudioBuffer allocations)
    this.whiteBuffer = createNoiseBuffer(ctx, 1.5, 'white');
    this.pinkBuffer = createNoiseBuffer(ctx, 2.5, 'pink');
    this.brownBuffer = createNoiseBuffer(ctx, 2.5, 'brown');

    // Gentle coastal wind / surf ambient bed (does not consume transient SFX voice cap)
    if (this.pinkBuffer) {
      let ambientSrc: AudioBufferSourceNode | null = null;
      let filter: BiquadFilterNode | null = null;
      let ambientGain: GainNode | null = null;
      let lfo: OscillatorNode | null = null;
      let lfoGain: GainNode | null = null;
      try {
        ambientSrc = ctx.createBufferSource();
        ambientSrc.buffer = this.pinkBuffer;
        ambientSrc.loop = true;

        filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.value = 320;
        filter.Q.value = 0.72;

        ambientGain = ctx.createGain();
        ambientGain.gain.value = this.muted || this.hidden ? 0 : AMBIENT_ACTIVE_GAIN;

        lfo = ctx.createOscillator();
        lfo.type = 'sine';
        lfo.frequency.value = 0.11;

        lfoGain = ctx.createGain();
        lfoGain.gain.value = 140;

        lfo.connect(lfoGain);
        lfoGain.connect(filter.frequency);

        ambientSrc.connect(filter);
        filter.connect(ambientGain);
        ambientGain.connect(mixTarget);

        ambientSrc.start(0);
        lfo.start(0);

        this.ambientSource = ambientSrc;
        this.ambientFilter = filter;
        this.ambientGain = ambientGain;
        this.ambientLfo = lfo;
        this.ambientLfoGain = lfoGain;
      } catch {
        try {
          ambientSrc?.stop();
        } catch {
          // Ignore stop errors if node was never started
        }
        try {
          lfo?.stop();
        } catch {
          // Ignore stop errors if node was never started
        }
        this.safeDisconnect(ambientSrc);
        this.safeDisconnect(filter);
        this.safeDisconnect(lfo);
        this.safeDisconnect(lfoGain);
        this.safeDisconnect(ambientGain);
        this.ambientSource = null;
        this.ambientFilter = null;
        this.ambientGain = null;
        this.ambientLfo = null;
        this.ambientLfoGain = null;
      }
    }
  }

  private applyOutputGains(): void {
    if (!this.ctx) {
      return;
    }
    const now = safeNum(this.ctx.currentTime, 0, 0, 1e9);
    const active = !this.muted && !this.hidden;
    if (this.masterGain) {
      setParamSmooth(this.masterGain.gain, active ? MASTER_ACTIVE_GAIN : 0, now, 0.015);
    }
    if (this.ambientGain) {
      setParamSmooth(this.ambientGain.gain, active ? AMBIENT_ACTIVE_GAIN : 0, now, 0.04);
    }
  }

  private canPlaySfx(): boolean {
    return (
      !this.disposed &&
      !this.muted &&
      !this.hidden &&
      this.ctx !== null &&
      (this.ctx.state as string) !== 'closed' &&
      this.sfxBus !== null
    );
  }

  private nowMs(): number {
    if (this.ctx && Number.isFinite(this.ctx.currentTime)) {
      return this.ctx.currentTime * 1000;
    }
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  private noiseOffset(maxSec: number): number {
    this.jitterCounter = (this.jitterCounter + 1) % 13;
    return (this.jitterCounter / 13) * maxSec;
  }

  private sweepExpiredVoices(): void {
    if (!this.ctx) {
      return;
    }
    const now = safeNum(this.ctx.currentTime, 0, 0, 1e9);
    for (const voice of Array.from(this.activeVoices)) {
      if (now >= voice.endAt + 0.05) {
        voice.release();
      }
    }
  }

  private stealLowestPriorityVoice(): boolean {
    const order: VoicePriority[] = ['low', 'normal', 'high'];
    for (const targetPriority of order) {
      let oldest: ActiveVoice | null = null;
      for (const voice of this.activeVoices) {
        if (voice.priority === targetPriority) {
          if (!oldest || voice.startedAt < oldest.startedAt || voice.id < oldest.id) {
            oldest = voice;
          }
        }
      }
      if (oldest) {
        oldest.release();
        return true;
      }
    }
    return false;
  }

  private allocateVoice(
    durationSec: number,
    priority: VoicePriority,
  ): AllocatedVoice | null {
    if (!this.canPlaySfx() || !this.ctx || !this.sfxBus) {
      return null;
    }

    this.sweepExpiredVoices();

    if (this.activeVoices.size >= this.maxVoices) {
      if (priority !== 'high' || !this.stealLowestPriorityVoice()) {
        return null;
      }
    }

    const ctx = this.ctx;
    const now = safeNum(ctx.currentTime, 0, 0, 1e9);
    const dur = safeNum(durationSec, 0.25, 0.04, 4.0);
    let voiceGain: GainNode;
    try {
      voiceGain = ctx.createGain();
      voiceGain.gain.value = 1.0;
      voiceGain.connect(this.sfxBus);
    } catch {
      return null;
    }

    const sources: AudioScheduledSourceNode[] = [];
    let released = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      this.activeVoices.delete(voiceRecord);
      for (let i = 0; i < sources.length; i++) {
        const src = sources[i]!;
        src.onended = null;
        try {
          src.stop();
        } catch {
          // Already stopped
        }
        try {
          src.disconnect();
        } catch {
          // Already disconnected
        }
      }
      try {
        voiceGain.disconnect();
      } catch {
        // Ignore
      }
    };

    const voiceRecord: ActiveVoice = {
      id: this.nextVoiceId++,
      startedAt: now,
      endAt: now + dur,
      priority,
      release,
    };

    this.activeVoices.add(voiceRecord);

    fallbackTimer = setTimeout(release, Math.ceil((dur + 0.12) * 1000));
    const timerHandle = fallbackTimer as unknown as TimeoutHandleLike;
    timerHandle.unref?.();

    return {
      ctx,
      now,
      voiceGain,
      registerSource: (src) => {
        sources.push(src);
      },
      finish: (primarySource) => {
        if (primarySource) {
          primarySource.onended = release;
        }
      },
      release,
    };
  }

  private withVoice(
    durationSec: number,
    priority: VoicePriority,
    build: (voice: AllocatedVoice) => void,
  ): void {
    const voice = this.allocateVoice(durationSec, priority);
    if (!voice) {
      return;
    }
    try {
      build(voice);
    } catch {
      voice.release();
    }
  }

  private selectPrimaryMaterial(a: MaterialKind, b: MaterialKind): MaterialKind {
    if (a === 'glass' || b === 'glass') return 'glass';
    if (a === 'steel' || b === 'steel') return 'steel';
    if (a === 'brass' || b === 'brass') return 'brass';
    if (a === 'timber' || b === 'timber') return 'timber';
    return a ?? b ?? 'limestone';
  }

  private synthStoneImpact(intensity: number, priority: VoicePriority): void {
    const dur = 0.18 + intensity * 0.14;
    this.withVoice(dur, priority, ({ ctx, now, voiceGain, registerSource, finish }) => {
      const sub = ctx.createOscillator();
      const subGain = ctx.createGain();
      sub.type = 'triangle';
      scheduleExpRamp(sub.frequency, 105 + intensity * 25, 36, now, now + 0.16);
      scheduleGainEnv(subGain.gain, 0.44 * intensity, now, 0.003, dur);
      sub.connect(subGain);
      subGain.connect(voiceGain);
      sub.start(now);
      sub.stop(now + dur);
      registerSource(sub);

      let primary: AudioScheduledSourceNode = sub;
      if (this.pinkBuffer) {
        const noise = ctx.createBufferSource();
        noise.buffer = this.pinkBuffer;
        const lpf = ctx.createBiquadFilter();
        lpf.type = 'lowpass';
        lpf.frequency.value = 240 + 680 * intensity;
        lpf.Q.value = 1.2;
        const nGain = ctx.createGain();
        scheduleGainEnv(nGain.gain, 0.34 * intensity, now, 0.004, dur);
        noise.connect(lpf);
        lpf.connect(nGain);
        nGain.connect(voiceGain);
        noise.start(now, this.noiseOffset(0.5));
        noise.stop(now + dur);
        registerSource(noise);
        primary = noise;
      }

      finish(primary);
    });
  }

  private synthMetallicImpact(mat: 'steel' | 'brass', intensity: number, priority: VoicePriority): void {
    const dur = 0.42;
    this.withVoice(dur, priority, ({ ctx, now, voiceGain, registerSource, finish }) => {
      const f0 = mat === 'steel' ? 340 + (this.jitterCounter % 5) * 20 : 260 + (this.jitterCounter % 5) * 16;
      const ratios = mat === 'steel' ? [1, 2.756, 5.404] : [1, 2.04, 3.31];
      const decays = [0.42, 0.28, 0.16];
      let primary: AudioScheduledSourceNode | null = null;

      for (let i = 0; i < ratios.length; i++) {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = f0 * ratios[i]!;
        scheduleGainEnv(g.gain, (0.24 - i * 0.06) * intensity, now, 0.002, decays[i]!);
        osc.connect(g);
        g.connect(voiceGain);
        osc.start(now);
        osc.stop(now + decays[i]! + 0.01);
        registerSource(osc);
        if (i === 0) primary = osc;
      }

      if (this.whiteBuffer) {
        const click = ctx.createBufferSource();
        click.buffer = this.whiteBuffer;
        const bpf = ctx.createBiquadFilter();
        bpf.type = 'bandpass';
        bpf.frequency.value = 2400;
        const cGain = ctx.createGain();
        scheduleGainEnv(cGain.gain, 0.22 * intensity, now, 0.001, 0.028);
        click.connect(bpf);
        bpf.connect(cGain);
        cGain.connect(voiceGain);
        click.start(now, this.noiseOffset(0.2));
        click.stop(now + 0.032);
        registerSource(click);
      }

      finish(primary);
    });
  }

  private synthGlassImpact(intensity: number, priority: VoicePriority): void {
    const dur = 0.16;
    this.withVoice(dur, priority, ({ ctx, now, voiceGain, registerSource, finish }) => {
      const base = 2200 + (this.jitterCounter % 6) * 200;
      const osc1 = ctx.createOscillator();
      const g1 = ctx.createGain();
      osc1.type = 'sine';
      osc1.frequency.value = base;
      scheduleGainEnv(g1.gain, 0.22 * intensity, now, 0.002, 0.14);
      osc1.connect(g1);
      g1.connect(voiceGain);
      osc1.start(now);
      osc1.stop(now + 0.15);
      registerSource(osc1);

      const osc2 = ctx.createOscillator();
      const g2 = ctx.createGain();
      osc2.type = 'sine';
      osc2.frequency.value = base * 1.47;
      scheduleGainEnv(g2.gain, 0.16 * intensity, now, 0.002, 0.12);
      osc2.connect(g2);
      g2.connect(voiceGain);
      osc2.start(now);
      osc2.stop(now + 0.13);
      registerSource(osc2);

      if (this.whiteBuffer) {
        const ping = ctx.createBufferSource();
        ping.buffer = this.whiteBuffer;
        const hpf = ctx.createBiquadFilter();
        hpf.type = 'highpass';
        hpf.frequency.value = 3800;
        const pGain = ctx.createGain();
        scheduleGainEnv(pGain.gain, 0.24 * intensity, now, 0.001, 0.06);
        ping.connect(hpf);
        hpf.connect(pGain);
        pGain.connect(voiceGain);
        ping.start(now, this.noiseOffset(0.3));
        ping.stop(now + 0.065);
        registerSource(ping);
      }

      finish(osc1);
    });
  }

  private synthTimberImpact(intensity: number, priority: VoicePriority): void {
    const dur = 0.14;
    this.withVoice(dur, priority, ({ ctx, now, voiceGain, registerSource, finish }) => {
      const body = ctx.createOscillator();
      const bGain = ctx.createGain();
      body.type = 'sine';
      scheduleExpRamp(body.frequency, 165, 90, now, now + 0.09);
      scheduleGainEnv(bGain.gain, 0.34 * intensity, now, 0.003, 0.11);
      body.connect(bGain);
      bGain.connect(voiceGain);
      body.start(now);
      body.stop(now + 0.12);
      registerSource(body);

      let primary: AudioScheduledSourceNode = body;
      if (this.pinkBuffer) {
        const knock = ctx.createBufferSource();
        knock.buffer = this.pinkBuffer;
        const bpf = ctx.createBiquadFilter();
        bpf.type = 'bandpass';
        bpf.frequency.value = 520;
        bpf.Q.value = 3.2;
        const kGain = ctx.createGain();
        scheduleGainEnv(kGain.gain, 0.3 * intensity, now, 0.002, 0.12);
        knock.connect(bpf);
        bpf.connect(kGain);
        kGain.connect(voiceGain);
        knock.start(now, this.noiseOffset(0.3));
        knock.stop(now + 0.13);
        registerSource(knock);
        primary = knock;
      }

      finish(primary);
    });
  }

  private synthGlassFracture(intensity: number, priority: VoicePriority): void {
    const dur = 0.3;
    this.withVoice(dur, priority, ({ ctx, now, voiceGain, registerSource, finish }) => {
      let primary: AudioScheduledSourceNode | null = null;
      if (this.whiteBuffer) {
        const shatter = ctx.createBufferSource();
        shatter.buffer = this.whiteBuffer;
        const hpf = ctx.createBiquadFilter();
        hpf.type = 'highpass';
        hpf.frequency.value = 3200;
        const sGain = ctx.createGain();
        scheduleGainEnv(sGain.gain, 0.36 * intensity, now, 0.003, 0.26);
        shatter.connect(hpf);
        hpf.connect(sGain);
        sGain.connect(voiceGain);
        shatter.start(now, this.noiseOffset(0.3));
        shatter.stop(now + 0.28);
        registerSource(shatter);
        primary = shatter;
      }

      const offsets = [0, 0.022, 0.048, 0.075];
      const freqs = [2800, 3900, 4700, 5600];
      for (let i = 0; i < offsets.length; i++) {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freqs[i]!;
        const start = now + offsets[i]!;
        scheduleGainEnv(g.gain, 0.14 * intensity, start, 0.002, 0.12);
        osc.connect(g);
        g.connect(voiceGain);
        osc.start(start);
        osc.stop(start + 0.13);
        registerSource(osc);
        if (!primary) primary = osc;
      }

      finish(primary);
    });
  }

  private synthStoneFracture(intensity: number, priority: VoicePriority): void {
    const dur = 0.4;
    this.withVoice(dur, priority, ({ ctx, now, voiceGain, registerSource, finish }) => {
      const thud = ctx.createOscillator();
      const tGain = ctx.createGain();
      thud.type = 'triangle';
      scheduleExpRamp(thud.frequency, 78, 36, now, now + 0.2);
      scheduleGainEnv(tGain.gain, 0.42 * intensity, now, 0.003, 0.22);
      thud.connect(tGain);
      tGain.connect(voiceGain);
      thud.start(now);
      thud.stop(now + 0.24);
      registerSource(thud);

      let primary: AudioScheduledSourceNode = thud;
      if (this.whiteBuffer) {
        const crack = ctx.createBufferSource();
        crack.buffer = this.whiteBuffer;
        const bpf = ctx.createBiquadFilter();
        bpf.type = 'bandpass';
        bpf.frequency.value = 1400;
        const cGain = ctx.createGain();
        scheduleGainEnv(cGain.gain, 0.34 * intensity, now, 0.002, 0.048);
        crack.connect(bpf);
        bpf.connect(cGain);
        cGain.connect(voiceGain);
        crack.start(now, this.noiseOffset(0.3));
        crack.stop(now + 0.055);
        registerSource(crack);
      }

      if (this.pinkBuffer) {
        const crumble = ctx.createBufferSource();
        crumble.buffer = this.pinkBuffer;
        const bpf = ctx.createBiquadFilter();
        bpf.type = 'bandpass';
        scheduleExpRamp(bpf.frequency, 620, 250, now, now + 0.38);
        const rGain = ctx.createGain();
        scheduleGainEnv(rGain.gain, 0.38 * intensity, now, 0.008, 0.38);
        crumble.connect(bpf);
        bpf.connect(rGain);
        rGain.connect(voiceGain);
        crumble.start(now, this.noiseOffset(0.4));
        crumble.stop(now + 0.4);
        registerSource(crumble);
        primary = crumble;
      }

      finish(primary);
    });
  }

  private synthMetalFracture(intensity: number, priority: VoicePriority): void {
    const dur = 0.38;
    this.withVoice(dur, priority, ({ ctx, now, voiceGain, registerSource, finish }) => {
      let primary: AudioScheduledSourceNode | null = null;
      if (this.whiteBuffer) {
        const shear = ctx.createBufferSource();
        shear.buffer = this.whiteBuffer;
        const bpf = ctx.createBiquadFilter();
        bpf.type = 'bandpass';
        bpf.Q.value = 5.5;
        scheduleExpRamp(bpf.frequency, 1800, 900, now, now + 0.12);
        const sGain = ctx.createGain();
        scheduleGainEnv(sGain.gain, 0.3 * intensity, now, 0.002, 0.13);
        shear.connect(bpf);
        bpf.connect(sGain);
        sGain.connect(voiceGain);
        shear.start(now, this.noiseOffset(0.3));
        shear.stop(now + 0.14);
        registerSource(shear);
      }

      for (const freq of [410, 1130]) {
        const bar = ctx.createOscillator();
        const bGain = ctx.createGain();
        bar.type = 'sine';
        bar.frequency.value = freq;
        scheduleGainEnv(bGain.gain, 0.22 * intensity, now, 0.003, 0.36);
        bar.connect(bGain);
        bGain.connect(voiceGain);
        bar.start(now);
        bar.stop(now + 0.37);
        registerSource(bar);
        if (!primary) primary = bar;
      }

      finish(primary);
    });
  }

  private synthTimberFracture(intensity: number, priority: VoicePriority): void {
    const dur = 0.18;
    this.withVoice(dur, priority, ({ ctx, now, voiceGain, registerSource, finish }) => {
      const drop = ctx.createOscillator();
      const dGain = ctx.createGain();
      drop.type = 'triangle';
      scheduleExpRamp(drop.frequency, 220, 110, now, now + 0.12);
      scheduleGainEnv(dGain.gain, 0.32 * intensity, now, 0.003, 0.14);
      drop.connect(dGain);
      dGain.connect(voiceGain);
      drop.start(now);
      drop.stop(now + 0.15);
      registerSource(drop);

      let primary: AudioScheduledSourceNode = drop;
      if (this.whiteBuffer) {
        const specs = [
          { delay: 0, freq: 950 },
          { delay: 0.024, freq: 1650 },
        ];
        for (const spec of specs) {
          const crack = ctx.createBufferSource();
          crack.buffer = this.whiteBuffer;
          const bpf = ctx.createBiquadFilter();
          bpf.type = 'bandpass';
          bpf.frequency.value = spec.freq;
          bpf.Q.value = 3.5;
          const cGain = ctx.createGain();
          scheduleGainEnv(cGain.gain, 0.32 * intensity, now + spec.delay, 0.002, 0.09);
          crack.connect(bpf);
          bpf.connect(cGain);
          cGain.connect(voiceGain);
          crack.start(now + spec.delay, this.noiseOffset(0.25));
          crack.stop(now + spec.delay + 0.11);
          registerSource(crack);
          primary = crack;
        }
      }

      finish(primary);
    });
  }
}
