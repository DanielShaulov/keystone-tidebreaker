import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioEngine, MAX_AUDIO_VOICES } from '../../src/audio/AudioEngine';
import type { MaterialKind, OrdnanceKind } from '../../src/core/types';

interface MockAudioParam {
  value: number;
  setValueAtTime: ReturnType<typeof vi.fn>;
  linearRampToValueAtTime: ReturnType<typeof vi.fn>;
  exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
  setTargetAtTime: ReturnType<typeof vi.fn>;
  cancelScheduledValues: ReturnType<typeof vi.fn>;
}

interface MockSourceNode {
  buffer: AudioBuffer | null;
  loop: boolean;
  type: OscillatorType;
  frequency: MockAudioParam;
  onended: (() => void) | null;
  started: boolean;
  stopped: boolean;
  connected: boolean;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

interface MockGainNode {
  gain: MockAudioParam;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

function makeParam(initial = 0): MockAudioParam {
  const p: MockAudioParam = {
    value: initial,
    setValueAtTime: vi.fn((v: number) => {
      p.value = v;
    }),
    linearRampToValueAtTime: vi.fn((v: number) => {
      p.value = v;
    }),
    exponentialRampToValueAtTime: vi.fn((v: number) => {
      p.value = v;
    }),
    setTargetAtTime: vi.fn((v: number) => {
      p.value = v;
    }),
    cancelScheduledValues: vi.fn(),
  };
  return p;
}

function createMockAudioContext() {
  const sources: MockSourceNode[] = [];
  const gains: MockGainNode[] = [];
  const compressors: unknown[] = [];

  const mock = {
    state: 'suspended' as AudioContextState,
    currentTime: 0,
    sampleRate: 44100,
    destination: { maxChannelCount: 2 },
    resume: vi.fn(async () => {
      mock.state = 'running';
    }),
    suspend: vi.fn(async () => {
      mock.state = 'suspended';
    }),
    close: vi.fn(async () => {
      mock.state = 'closed';
    }),
    createGain: vi.fn(() => {
      const node: MockGainNode = {
        gain: makeParam(1),
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      gains.push(node);
      return node;
    }),
    createDynamicsCompressor: vi.fn(() => {
      const comp = {
        threshold: makeParam(-24),
        knee: makeParam(30),
        ratio: makeParam(12),
        attack: makeParam(0.003),
        release: makeParam(0.25),
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      compressors.push(comp);
      return comp;
    }),
    createBiquadFilter: vi.fn(() => ({
      type: 'lowpass' as BiquadFilterType,
      frequency: makeParam(350),
      Q: makeParam(1),
      connect: vi.fn(),
      disconnect: vi.fn(),
    })),
    createBuffer: vi.fn((_channels: number, length: number, sampleRate: number) => {
      const data = new Float32Array(length);
      return {
        length,
        sampleRate,
        numberOfChannels: 1,
        duration: length / sampleRate,
        getChannelData: () => data,
      } as unknown as AudioBuffer;
    }),
    createBufferSource: vi.fn(() => {
      const src: MockSourceNode = {
        buffer: null,
        loop: false,
        type: 'sine',
        frequency: makeParam(440),
        onended: null,
        started: false,
        stopped: false,
        connected: false,
        connect: vi.fn(() => {
          src.connected = true;
        }),
        disconnect: vi.fn(() => {
          src.connected = false;
        }),
        start: vi.fn(() => {
          src.started = true;
        }),
        stop: vi.fn(() => {
          src.stopped = true;
        }),
      };
      sources.push(src);
      return src;
    }),
    createOscillator: vi.fn(() => {
      const osc: MockSourceNode = {
        buffer: null,
        loop: false,
        type: 'sine',
        frequency: makeParam(440),
        onended: null,
        started: false,
        stopped: false,
        connected: false,
        connect: vi.fn(() => {
          osc.connected = true;
        }),
        disconnect: vi.fn(() => {
          osc.connected = false;
        }),
        start: vi.fn(() => {
          osc.started = true;
        }),
        stop: vi.fn(() => {
          osc.stopped = true;
        }),
      };
      sources.push(osc);
      return osc;
    }),
    _sources: sources,
    _gains: gains,
    _compressors: compressors,
    fireAllEnded(): void {
      for (const s of sources) {
        if (s.onended && !s.loop) {
          const cb = s.onended;
          s.onended = null;
          cb();
        }
      }
    },
  };

  return mock;
}

describe('F15 — Procedural Web Audio AudioEngine', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('acts as a zero-throw no-op in headless Node when AudioContext is absent', () => {
    const engine = new AudioEngine({ createContext: () => null });
    expect(engine.unlock()).toBe(false);
    expect(engine.isUnlocked()).toBe(false);
    expect(() => {
      engine.playImpact({
        position: { x: 0, y: 1, z: 0 },
        impulse: 9000,
        materialA: 'limestone',
        materialB: 'concrete',
      });
      engine.playSplash({ x: 0, z: 0, speed: 6, mass: 500, radius: 1 });
      engine.playFracture({ position: { x: 0, y: 2, z: 0 }, material: 'glass', intensity: 0.9 });
      engine.playLaunch('slug');
      engine.playExplosion({ kind: 'breach', position: { x: 0, y: 2, z: 0 }, radius: 7, strength: 68_000 });
      engine.playVictory(3);
      engine.setMuted(true);
      engine.handleVisibilityChange(true);
      engine.handleVisibilityChange(false);
      engine.dispose();
    }).not.toThrow();
    expect(engine.getActiveVoiceCount()).toBe(0);
  });

  it('unlocks synchronously, configures navigator.audioSession.type="playback", wires DynamicsCompressor, and is idempotent', () => {
    const audioSession = { type: 'auto' as string };
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { audioSession },
    });

    try {
      const mockCtx = createMockAudioContext();
      const factory = vi.fn(() => mockCtx as unknown as AudioContext);
      const engine = new AudioEngine({ createContext: factory });

      expect(audioSession.type).toBe('playback');
      expect(engine.unlock()).toBe(true);
      expect(engine.unlock()).toBe(true); // idempotent
      expect(factory).toHaveBeenCalledTimes(1);
      expect(mockCtx.resume).toHaveBeenCalled();
      expect(mockCtx._compressors).toHaveLength(1);
      expect(engine.isUnlocked()).toBe(true);

      // Ambient looped bed started without consuming transient SFX voice slots
      expect(mockCtx._sources.some((s) => s.loop && s.started)).toBe(true);
      expect(engine.getActiveVoiceCount()).toBe(0);

      engine.dispose();
    } finally {
      if (origNav) {
        Object.defineProperty(globalThis, 'navigator', origNav);
      }
    }
  });

  it('enforces strict <= 12 concurrent voices under a 40-impact storm, steals for high-priority SFX, and leaks zero voices', () => {
    const mockCtx = createMockAudioContext();
    const engine = new AudioEngine({ createContext: () => mockCtx as unknown as AudioContext });
    engine.unlock();

    const materials: MaterialKind[] = ['limestone', 'concrete', 'steel', 'timber', 'glass', 'brass'];
    for (let i = 0; i < 40; i++) {
      mockCtx.currentTime += 0.05; // step past cooldown to fill voice cap
      engine.playImpact({
        position: { x: i, y: 2, z: 0 },
        impulse: 8_000 + i * 500,
        materialA: materials[i % materials.length]!,
        materialB: 'concrete',
      });
      expect(engine.getActiveVoiceCount()).toBeLessThanOrEqual(MAX_AUDIO_VOICES);

      engine.playFracture({
        position: { x: i, y: 3, z: 0 },
        material: materials[(i + 1) % materials.length]!,
        intensity: 0.7,
      });
      expect(engine.getActiveVoiceCount()).toBeLessThanOrEqual(MAX_AUDIO_VOICES);

      engine.playSplash({ x: i, z: 0, speed: 8, mass: 600, radius: 1.2 });
      expect(engine.getActiveVoiceCount()).toBeLessThanOrEqual(MAX_AUDIO_VOICES);
    }

    // Fill all 12 voice slots with normal/low impacts
    mockCtx.fireAllEnded();
    expect(engine.getActiveVoiceCount()).toBe(0);

    for (let i = 0; i < 16; i++) {
      mockCtx.currentTime += 0.005;
      engine.playLaunch('slug'); // high priority unthrottled fills up to 12
      expect(engine.getActiveVoiceCount()).toBeLessThanOrEqual(MAX_AUDIO_VOICES);
    }
    expect(engine.getActiveVoiceCount()).toBe(MAX_AUDIO_VOICES);

    // High-priority explosion & victory steal oldest slots while staying <= 12
    const sourcesBefore = mockCtx._sources.length;
    engine.playExplosion({
      kind: 'breach',
      position: { x: 0, y: 3, z: 0 },
      radius: 7.5,
      strength: 68_000,
    });
    expect(engine.getActiveVoiceCount()).toBeLessThanOrEqual(MAX_AUDIO_VOICES);
    expect(mockCtx._sources.length).toBeGreaterThan(sourcesBefore);

    engine.playVictory(3);
    expect(engine.getActiveVoiceCount()).toBeLessThanOrEqual(MAX_AUDIO_VOICES);

    // Sweep via currentTime expiry even if onended never fired
    mockCtx.currentTime += 10.0;
    expect(engine.getActiveVoiceCount()).toBe(0);

    engine.dispose();
  });

  it('synthesizes all 6 materials, all 4 ordnance types, 1..3 stars, and clamps NaN/extreme inputs cleanly', () => {
    const mockCtx = createMockAudioContext();
    const engine = new AudioEngine({ createContext: () => mockCtx as unknown as AudioContext });
    engine.unlock();

    const materials: MaterialKind[] = ['limestone', 'concrete', 'steel', 'timber', 'glass', 'brass'];
    const ordnance: OrdnanceKind[] = ['slug', 'breach', 'resonance', 'vortex'];

    for (const mat of materials) {
      mockCtx.currentTime += 0.2;
      expect(() =>
        engine.playImpact({
          position: { x: 0, y: 2, z: 0 },
          impulse: 12_000,
          materialA: mat,
          materialB: 'limestone',
        }),
      ).not.toThrow();

      mockCtx.currentTime += 0.2;
      expect(() =>
        engine.playFracture({ position: { x: 0, y: 2, z: 0 }, material: mat, intensity: 0.9 }),
      ).not.toThrow();
    }

    for (const kind of ordnance) {
      mockCtx.currentTime += 0.5;
      expect(() => engine.playLaunch(kind)).not.toThrow();
      expect(() =>
        engine.playExplosion({
          kind,
          position: { x: 0, y: 3, z: 0 },
          radius: 5,
          strength: 50_000,
        }),
      ).not.toThrow();
    }

    // Extreme / NaN / sub-audible safety
    expect(() => {
      engine.playImpact({
        position: { x: 0, y: 0, z: 0 },
        impulse: Number.NaN,
        materialA: 'steel',
        materialB: 'glass',
      });
      engine.playImpact({
        position: { x: 0, y: 0, z: 0 },
        impulse: -50,
        materialA: 'steel',
        materialB: 'glass',
      });
      engine.playImpact({
        position: { x: 0, y: 0, z: 0 },
        impulse: 1e12,
        materialA: 'concrete',
        materialB: 'concrete',
      });
      engine.playSplash({ x: 0, z: 0, speed: Number.NaN, mass: Number.NaN, radius: 1 });
      engine.playSplash({ x: 0, z: 0, speed: 12, mass: 1200, radius: 2 });
      engine.playFracture({ position: { x: 0, y: 0, z: 0 }, material: 'timber', intensity: Number.NaN });
      engine.playVictory(1);
      engine.playVictory(2);
      engine.playVictory(3);
      engine.playVictory(0);
      engine.playVictory(99);
      engine.playVictory(Number.NaN);
    }).not.toThrow();

    engine.dispose();
  });

  it('handles mute/unmute spam, visibility suspend/resume, and idempotent disposal cleanly', () => {
    const mockCtx = createMockAudioContext();
    const engine = new AudioEngine({
      createContext: () => mockCtx as unknown as AudioContext,
      initialMuted: true,
    });

    expect(engine.isMuted()).toBe(true);
    engine.unlock();
    const masterGain = mockCtx._gains[0]!;
    expect(masterGain.gain.value).toBe(0);

    // Muted play calls allocate 0 voices
    engine.playLaunch('breach');
    expect(engine.getActiveVoiceCount()).toBe(0);

    // Rapid 20x mute toggle spam
    for (let i = 0; i < 20; i++) {
      engine.setMuted(i % 2 === 0);
    }
    expect(engine.isMuted()).toBe(false);
    expect(masterGain.gain.value).toBeGreaterThan(0);

    // Visibility change suspends and resumes cleanly
    engine.handleVisibilityChange(true);
    expect(mockCtx.suspend).toHaveBeenCalledTimes(1);
    expect(masterGain.gain.value).toBe(0);

    engine.handleVisibilityChange(false);
    expect(mockCtx.resume).toHaveBeenCalled();
    expect(masterGain.gain.value).toBeGreaterThan(0);

    // Muted + unhidden stays muted
    engine.setMuted(true);
    engine.handleVisibilityChange(true);
    engine.handleVisibilityChange(false);
    expect(masterGain.gain.value).toBe(0);

    // Dispose cleans up everything and is idempotent
    engine.setMuted(false);
    engine.playLaunch('vortex');
    expect(engine.getActiveVoiceCount()).toBe(1);

    engine.dispose();
    engine.dispose();
    expect(engine.getActiveVoiceCount()).toBe(0);
    expect(engine.isUnlocked()).toBe(false);
    expect(mockCtx.close).toHaveBeenCalledTimes(1);
    expect(engine.unlock()).toBe(false);
  });
});
