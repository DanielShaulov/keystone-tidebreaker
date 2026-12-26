import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COLLAPSE_CAM_TIMESCALE,
  DEFAULT_HITSTOP_SEC,
  EDGE_SAFE_MARGIN_PX,
  FIXED_DT,
  ORDNANCE,
  TOTAL_CAMPAIGN_STAGES,
} from '../../src/core/constants';
import { GameLoop, type GameLoopCallbacks } from '../../src/core/GameLoop';
import type {
  BlockSpec,
  GameDebugState,
  OrdnanceKind,
  PhysicsStepOutput,
  StageDefinition,
} from '../../src/core/types';
import {
  GameController,
  computeLaunchVelocity,
  computeSafeAimScreenCoords,
  computeStageScore,
  type AudioEngineLike,
  type BlockBatchLike,
  type CameraRigLike,
  type GameControllerDeps,
  type HudManagerLike,
  type InputManagerLike,
  type MaterialSetLike,
  type OceanRendererLike,
  type PhysicsWorldLike,
  type SceneManagerLike,
  type VfxSystemLike,
} from '../../src/game/GameController';
import { AudioEngine } from '../../src/audio/AudioEngine';
import {
  InputManager,
  type InputCallbacks,
  type SlingshotAimState,
} from '../../src/input/InputManager';
import { generateEndlessStage } from '../../src/levels/EndlessGenerator';
import { ProgressionStore, type StorageLike } from '../../src/levels/ProgressionStore';
import { CAMPAIGN_STAGES } from '../../src/levels/stages';
import {
  BlockBatchRenderer,
  disposeGeometryCache,
  getGeometryCacheSize,
  pruneGeometryCache,
} from '../../src/render/ArchitecturalGeometry';
import { CameraRig } from '../../src/render/CameraRig';
import { createMaterialSet, type MaterialSet } from '../../src/render/ProceduralMaterials';
import { HudManager, type HudCallbacks, type HudState } from '../../src/ui/HudManager';

// ============================================================================
// Lightweight Typed Mock DOM (Zero jsdom dependency — matches core.test.ts)
// ============================================================================
class MockEvent {
  public readonly type: string;
  public target: unknown = null;
  public currentTarget: unknown = null;
  public defaultPrevented = false;
  public propagationStopped = false;

  constructor(type: string, extra?: Record<string, unknown>) {
    this.type = type;
    if (extra) {
      Object.assign(this, extra);
    }
  }

  public preventDefault(): void {
    this.defaultPrevented = true;
  }

  public stopPropagation(): void {
    this.propagationStopped = true;
  }
}

class MockElement {
  public readonly tagName: string;
  public readonly ownerDocument: MockDocument;
  public type = '';
  public className = '';
  public hidden = false;
  public textContent = '';
  public innerHTML = '';
  public style: Record<string, string> = {};
  public children: MockElement[] = [];
  public parentNode: MockElement | null = null;
  public blurred = false;
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Set<EventListener>>();
  public rect = { left: 0, top: 0, right: 402, bottom: 874, width: 402, height: 874 };

  constructor(tagName: string, ownerDocument: MockDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  public setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  public getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
  }

  public hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  public appendChild(child: MockElement): MockElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  public remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  public addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  public removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  public dispatchEvent(event: MockEvent): boolean {
    event.target = event.target ?? this;
    event.currentTarget = this;
    const set = this.listeners.get(event.type);
    if (set) {
      for (const fn of Array.from(set)) {
        fn(event as unknown as Event);
      }
    }
    return !event.defaultPrevented;
  }

  public blur(): void {
    this.blurred = true;
  }

  public getBoundingClientRect() {
    return this.rect;
  }

  public findByTestId(testId: string): MockElement | null {
    if (this.getAttribute('data-testid') === testId) {
      return this;
    }
    for (const child of this.children) {
      const found = child.findByTestId(testId);
      if (found) return found;
    }
    return null;
  }

  public findByClass(cls: string): MockElement | null {
    if (this.className.split(/\s+/).includes(cls)) {
      return this;
    }
    for (const child of this.children) {
      const found = child.findByClass(cls);
      if (found) return found;
    }
    return null;
  }
}

class MockDocument {
  public createElement(tag: string): MockElement {
    return new MockElement(tag, this);
  }
}

class MemoryStorage implements StorageLike {
  private readonly store = new Map<string, string>();
  public getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  public setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  public removeItem(key: string): void {
    this.store.delete(key);
  }
}

// ============================================================================
// Mock Subsystem Harness for GameController Tests
// ============================================================================
function createControllerHarness(options?: {
  rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  bottomDockTop?: number | null;
}) {
  const disposeOrder: string[] = [];
  const scene = new THREE.Scene();

  let capturedHudCallbacks!: HudCallbacks;
  let capturedInputCallbacks!: InputCallbacks;
  let capturedLoopCallbacks!: GameLoopCallbacks;
  let lastHudState: HudState | null = null;
  let stageSelectOpen = false;
  let mutedState = false;
  let armedBreach = false;
  let timeScale = 1.0;
  let hitstopRemaining = 0;

  let nextStepOutput: PhysicsStepOutput = {
    poses: [],
    projectilePoses: [],
    impacts: [],
    splashes: [],
    fractures: [],
    explosions: [],
    collapseRatio: 0,
    activeBodiesCount: 10,
    allSettled: true,
  };

  const createdBatches: Array<BlockBatchLike & { disposed: boolean; lostCalls: number; restoredCalls: number }> = [];

  const sceneManager: SceneManagerLike = {
    scene,
    setLightingMood: vi.fn(),
    getSunDirection: vi.fn((out?: THREE.Vector3) => (out ?? new THREE.Vector3()).set(0.5, 0.8, 0.3)),
    setShadowFocus: vi.fn(),
    render: vi.fn(),
    getRenderStats: vi.fn(() => ({ drawCalls: 42, triangles: 48_000, isWebGL2: true })),
    dispose: vi.fn(() => disposeOrder.push('sceneManager')),
  };

  const cameraRig: CameraRigLike = {
    setFraming: vi.fn(),
    resetOrbit: vi.fn(),
    orbitByDelta: vi.fn(),
    addTrauma: vi.fn(),
    setCollapseCam: vi.fn(),
    getLaunchOrigin: vi.fn((out?: THREE.Vector3) => (out ?? new THREE.Vector3()).set(0, 8, 26)),
    update: vi.fn(),
  };

  const ocean: OceanRendererLike = {
    addRipple: vi.fn(),
    setLightingMood: vi.fn(),
    setFoundationRadius: vi.fn(),
    update: vi.fn(),
    resetRipples: vi.fn(),
    dispose: vi.fn(() => disposeOrder.push('ocean')),
  };

  const vfx: VfxSystemLike = {
    emitImpact: vi.fn(),
    emitSplash: vi.fn(),
    emitFracture: vi.fn(),
    emitExplosion: vi.fn(),
    updateTrajectoryPreview: vi.fn(),
    update: vi.fn(),
    reset: vi.fn(),
    onContextLost: vi.fn(),
    onContextRestored: vi.fn(),
    dispose: vi.fn(() => disposeOrder.push('vfx')),
  };

  const materials: MaterialSetLike = {
    markTexturesNeedsUpdate: vi.fn(),
    onContextLost: vi.fn(),
    dispose: vi.fn(() => disposeOrder.push('materials')),
  };

  const physics: PhysicsWorldLike = {
    loadStage: vi.fn((_stage: StageDefinition) => {
      armedBreach = false;
    }),
    fireOrdnance: vi.fn((kind: OrdnanceKind) => {
      if (kind === 'breach') armedBreach = true;
      return 'proj_1';
    }),
    detonateActiveBreach: vi.fn(() => {
      if (!armedBreach) return false;
      armedBreach = false;
      return true;
    }),
    hasArmedBreach: vi.fn(() => armedBreach),
    predictTrajectory: vi.fn(() => ({
      points: [
        { x: 0, y: 8, z: 26 },
        { x: 0, y: 5, z: 0 },
      ],
      hitPoint: { x: 0, y: 5, z: 0 },
      hitBlockId: 's1_ks_base',
    })),
    step: vi.fn(() => nextStepOutput),
    dispose: vi.fn(() => disposeOrder.push('physics')),
  };

  const audio: AudioEngineLike = {
    unlock: vi.fn(() => true),
    playImpact: vi.fn(),
    playSplash: vi.fn(),
    playFracture: vi.fn(),
    playLaunch: vi.fn(),
    playExplosion: vi.fn(),
    playVictory: vi.fn(),
    setMuted: vi.fn((m: boolean) => {
      mutedState = m;
    }),
    isMuted: vi.fn(() => mutedState),
    handleVisibilityChange: vi.fn(),
    dispose: vi.fn(() => disposeOrder.push('audio')),
  };

  const hud: HudManagerLike = {
    update: vi.fn((state: HudState) => {
      lastHudState = state;
    }),
    showToast: vi.fn(),
    clearToast: vi.fn(),
    openStageSelect: vi.fn(() => {
      stageSelectOpen = true;
      capturedHudCallbacks.onModalToggle?.(true);
    }),
    closeStageSelect: vi.fn(() => {
      stageSelectOpen = false;
      capturedHudCallbacks.onModalToggle?.(false);
    }),
    isStageSelectOpen: vi.fn(() => stageSelectOpen),
    getBottomDockTop: vi.fn(() => options?.bottomDockTop ?? 774),
    dispose: vi.fn(() => disposeOrder.push('hud')),
  };

  const input: InputManagerLike = {
    setAimingEnabled: vi.fn(),
    update: vi.fn(),
    dispose: vi.fn(() => disposeOrder.push('input')),
  };

  const gameLoop = {
    start: vi.fn(),
    stop: vi.fn(),
    dispose: vi.fn(() => disposeOrder.push('gameLoop')),
    setPaused: vi.fn(),
    setTimeScale: vi.fn((s: number) => {
      timeScale = s;
    }),
    getTimeScale: vi.fn(() => timeScale),
    triggerHitstop: vi.fn((d: number) => {
      hitstopRemaining = Math.max(hitstopRemaining, d);
    }),
    getHitstopRemaining: vi.fn(() => hitstopRemaining),
    resetSimulationTime: vi.fn(() => {
      hitstopRemaining = 0;
    }),
  };

  const onGeometryCacheContextLostMock = vi.fn();
  const disposeGeometryCacheMock = vi.fn(() => disposeOrder.push('geometryCache'));

  const progression = new ProgressionStore(new MemoryStorage());
  const rect = options?.rect ?? { left: 0, top: 0, right: 402, bottom: 874, width: 402, height: 874 };

  const deps: GameControllerDeps = {
    canvas: { getBoundingClientRect: () => rect },
    sceneManager,
    cameraRig,
    ocean,
    vfx,
    materials,
    physics,
    audio,
    progression,
    initialViewport: { width: rect.width, height: rect.height, dpr: 2 },
    createHud: (cb) => {
      capturedHudCallbacks = cb;
      return hud;
    },
    createInput: (cb) => {
      capturedInputCallbacks = cb;
      return input;
    },
    createGameLoop: (cb) => {
      capturedLoopCallbacks = cb;
      return gameLoop;
    },
    createBlockBatch: (_blocks: readonly BlockSpec[]) => {
      const batch = {
        root: new THREE.Group(),
        disposed: false,
        lostCalls: 0,
        restoredCalls: 0,
        updateBlockTransform: vi.fn(),
        commitUpdates: vi.fn(),
        onContextLost: vi.fn(() => {
          batch.lostCalls++;
        }),
        onContextRestored: vi.fn(() => {
          batch.restoredCalls++;
        }),
        dispose: vi.fn(() => {
          batch.disposed = true;
          disposeOrder.push('blockBatch');
        }),
      };
      createdBatches.push(batch);
      return batch;
    },
    onGeometryCacheContextLost: onGeometryCacheContextLostMock,
    disposeGeometryCache: disposeGeometryCacheMock,
  };

  const controller = new GameController(deps);

  return {
    controller,
    sceneManager,
    cameraRig,
    ocean,
    vfx,
    materials,
    physics,
    audio,
    progression,
    hud,
    input,
    gameLoop,
    disposeOrder,
    createdBatches,
    onGeometryCacheContextLostMock,
    disposeGeometryCacheMock,
    getHudCallbacks: () => capturedHudCallbacks,
    getInputCallbacks: () => capturedInputCallbacks,
    getLoopCallbacks: () => capturedLoopCallbacks,
    getLastHudState: () => lastHudState,
    setNextStepOutput: (out: Partial<PhysicsStepOutput>) => {
      nextStepOutput = { ...nextStepOutput, ...out };
    },
    setArmedBreach: (armed: boolean) => {
      armedBreach = armed;
    },
    clearHitstop: () => {
      hitstopRemaining = 0;
    },
  };
}

function makeAim(overrides: Partial<SlingshotAimState> = {}): SlingshotAimState {
  return {
    startX: 201,
    startY: 660,
    currentX: 201,
    currentY: 750,
    aimX: 0,
    aimY: 0.55,
    power: 0.72,
    ndcX: 0,
    ndcY: -0.7,
    ...overrides,
  };
}

describe('F16 — Scoring, Ballistic Aim, GameController, HUD & M1 Parity Regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('computeStageScore', () => {
    it('awards 1–3 stars and One-Shot Domino / Clean Sweep bonuses accurately', () => {
      const threeStarBoth = computeStageScore({
        collapseRatio: 0.96,
        shotsUsed: 1,
        shotBudget: 4,
        parShots: 1,
      });
      expect(threeStarBoth.stars).toBe(3);
      expect(threeStarBoth.oneShotDomino).toBe(true);
      expect(threeStarBoth.cleanSweep).toBe(true);
      expect(threeStarBoth.bonuses).toEqual(['One-Shot Domino', 'Clean Sweep']);
      expect(threeStarBoth.score).toBe(960 + 3 * 500 + 750 + 1500 + 1000);

      const twoStar = computeStageScore({
        collapseRatio: 0.949,
        shotsUsed: 3,
        shotBudget: 5,
        parShots: 2,
      });
      expect(twoStar.stars).toBe(2);
      expect(twoStar.oneShotDomino).toBe(false);
      expect(twoStar.cleanSweep).toBe(false);
      expect(twoStar.bonuses).toEqual([]);
      expect(twoStar.score).toBe(949 + 2 * 500);

      const oneStar = computeStageScore({
        collapseRatio: 0.82,
        shotsUsed: 5,
        shotBudget: 5,
        parShots: 2,
      });
      expect(oneStar.stars).toBe(1);
      expect(oneStar.score).toBe(820);

      // Boundary clamps
      const clamped = computeStageScore({
        collapseRatio: 5.0,
        shotsUsed: 8,
        shotBudget: 5,
        parShots: 2,
      });
      expect(clamped.stars).toBe(1);
      expect(clamped.baseScore).toBe(1000);
      expect(clamped.unusedShotsBonus).toBe(0);
    });
  });

  describe('computeLaunchVelocity', () => {
    it('stays within speed bounds, aims toward origin, and steers camera-right across 360° yaw', () => {
      const kinds: OrdnanceKind[] = ['slug', 'breach', 'resonance', 'vortex'];
      const yaws = [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2];

      for (const kind of kinds) {
        const spec = ORDNANCE[kind];
        for (const yaw of yaws) {
          const dist = 26;
          const origin = { x: Math.sin(yaw) * dist, y: 8.5, z: Math.cos(yaw) * dist };
          const forwardX = -Math.sin(yaw);
          const forwardZ = -Math.cos(yaw);
          const rightX = Math.cos(yaw);
          const rightZ = -Math.sin(yaw);

          const neutral = computeLaunchVelocity(kind, origin, 6.5, makeAim({ aimX: 0, aimY: 0.55, power: 0.7 }));
          const speed = Math.hypot(neutral.x, neutral.y, neutral.z);
          expect(speed).toBeGreaterThanOrEqual(spec.launchSpeedMin - 0.01);
          expect(speed).toBeLessThanOrEqual(spec.launchSpeedMax + 0.01);
          // Forward dot product must point strongly toward monument center
          expect(neutral.x * forwardX + neutral.z * forwardZ).toBeGreaterThan(speed * 0.7);

          // Positive aimX (pull left) must steer strictly toward camera-right
          const steeredRight = computeLaunchVelocity(kind, origin, 6.5, makeAim({ aimX: 0.8, aimY: 0.55, power: 0.7 }));
          expect(steeredRight.x * rightX + steeredRight.z * rightZ).toBeGreaterThan(3);
        }
      }

      // Extreme / NaN safety
      const safe = computeLaunchVelocity(
        'slug',
        { x: Number.NaN, y: Number.POSITIVE_INFINITY, z: 24 },
        Number.NaN,
        makeAim({ aimX: Number.NaN, aimY: 99, power: Number.NEGATIVE_INFINITY }),
      );
      expect(Number.isFinite(safe.x)).toBe(true);
      expect(Number.isFinite(safe.y)).toBe(true);
      expect(Number.isFinite(safe.z)).toBe(true);
    });
  });

  describe('GameController state machine, Collapse Cam, guards, debug API & lifecycle', () => {
    it('drives title -> aiming -> simulating -> victory, persists progress, and guards double-clicks', () => {
      const h = createControllerHarness();
      const debug = h.controller.getDebugApi();

      // Starts in 'title'
      expect(debug.getState().phase).toBe('title');
      expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(false);

      // Firing while in title is blocked
      h.getInputCallbacks().onLaunch?.(makeAim());
      expect(h.physics.fireOrdnance).not.toHaveBeenCalled();

      // Start game -> aiming
      h.controller.startGame();
      expect(debug.getState().phase).toBe('aiming');
      expect(h.audio.unlock).toHaveBeenCalled();
      expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(true);

      // Ordnance restriction on Stage 1 (only 'slug' allowed)
      expect(h.controller.selectOrdnance('vortex')).toBe(false);
      expect(debug.getState().selectedOrdnance).toBe('slug');

      // Micro-drag cancels without spending a shot
      h.getInputCallbacks().onAimMove?.(makeAim({ power: 0.03 }));
      expect(h.vfx.updateTrajectoryPreview).toHaveBeenLastCalledWith([], null, false);
      h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.03 }));
      expect(debug.getState().shotsUsed).toBe(0);
      expect(debug.getState().phase).toBe('aiming');

      // Valid aim shows trajectory preview
      h.getInputCallbacks().onAimMove?.(makeAim({ power: 0.75 }));
      expect(h.vfx.updateTrajectoryPreview).toHaveBeenLastCalledWith(
        expect.any(Array),
        expect.objectContaining({ y: 5 }),
        true,
      );

      // Launch transitions aiming -> simulating
      h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.75 }));
      expect(debug.getState().phase).toBe('simulating');
      expect(debug.getState().shotsUsed).toBe(1);
      expect(debug.getState().shotsRemaining).toBe(CAMPAIGN_STAGES[0]!.shotBudget - 1);
      expect(h.audio.playLaunch).toHaveBeenCalledWith('slug');

      // Chain-fracture burst triggers Collapse Cam, hitstop, trauma, and event fanout
      h.setNextStepOutput({
        impacts: [
          { position: { x: 0, y: 3, z: 0 }, impulse: 18_000, materialA: 'limestone', materialB: 'concrete' },
        ],
        splashes: [{ x: 2, z: 1, speed: 9, mass: 600, radius: 1.5 }],
        fractures: [
          { position: { x: 0, y: 3, z: 0 }, material: 'brass', intensity: 1.0 },
          { position: { x: -1, y: 4, z: 0 }, material: 'limestone', intensity: 0.9 },
          { position: { x: 1, y: 4, z: 0 }, material: 'limestone', intensity: 0.85 },
        ],
        explosions: [{ kind: 'breach', position: { x: 0, y: 3, z: 0 }, radius: 7.5, strength: 68_000 }],
        collapseRatio: 0.96,
        activeBodiesCount: 12,
        allSettled: true,
        projectilePoses: [],
      });

      h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.5);
      expect(h.audio.playImpact).toHaveBeenCalledTimes(1);
      expect(h.audio.playSplash).toHaveBeenCalledTimes(1);
      expect(h.ocean.addRipple).toHaveBeenCalledTimes(1);
      expect(h.audio.playFracture).toHaveBeenCalledTimes(3);
      expect(h.audio.playExplosion).toHaveBeenCalledTimes(1);
      expect(h.gameLoop.triggerHitstop).toHaveBeenCalledWith(DEFAULT_HITSTOP_SEC);
      expect(h.gameLoop.setTimeScale).toHaveBeenCalledWith(COLLAPSE_CAM_TIMESCALE);
      expect(h.cameraRig.setCollapseCam).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ x: 0 }),
      );

      // Render tick settles victory immediately (>= 0.95 & allSettled)
      h.getLoopCallbacks().onRender(0.5, 0.016, 0.508);
      const vState = debug.getState();
      expect(vState.phase).toBe('victory');
      expect(vState.stars).toBe(3);
      expect(vState.score).toBeGreaterThan(3000);
      expect(h.audio.playVictory).toHaveBeenCalledWith(3);
      expect(h.progression.getStageRecord(0)?.stars).toBe(3);

      // Double-click nextStage advances exactly ONCE (stageIndex 0 -> 1, NOT 2)
      h.controller.nextStage();
      h.controller.nextStage();
      expect(debug.getState().stageIndex).toBe(1);
      expect(debug.getState().phase).toBe('aiming');
    });

    it('resets cleanly and idempotently when onReset is triggered (including double-tap) from phase === victory', () => {
      const h = createControllerHarness();
      const debug = h.controller.getDebugApi();
      h.controller.startGame();

      // Drive Stage 1 to immediate victory (mirrors T1_HUD_04, T1_PHYS_04, T2_HUD_02)
      h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
      h.setNextStepOutput({
        collapseRatio: 1.0,
        activeBodiesCount: 0,
        allSettled: true,
        projectilePoses: [],
        impacts: [],
        splashes: [],
        fractures: [],
        explosions: [],
      });
      h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.5);
      h.getLoopCallbacks().onRender(0.5, 0.016, 0.516);
      expect(debug.getState().phase).toBe('victory');
      expect(h.getLastHudState()?.phase).toBe('victory');

      const loadCallsBefore = vi.mocked(h.physics.loadStage).mock.calls.length;

      // Tap 1 on top-bar btn-reset during victory immediately dismisses overlay & resets stage
      h.getHudCallbacks().onReset();
      const st1 = debug.getState();
      expect(st1.phase).toBe('aiming');
      expect(st1.shotsUsed).toBe(0);
      expect(st1.shotsRemaining).toBe(CAMPAIGN_STAGES[0]!.shotBudget);
      expect(st1.collapseRatio).toBe(0);
      expect(st1.stars).toBe(0);
      expect(st1.score).toBe(0);
      expect(st1.allSettled).toBe(true);
      expect(h.getLastHudState()?.phase).toBe('aiming');
      expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(true);

      // Tap 2 (50ms double-reset in T2_HUD_02) is 100% idempotent with zero leaked BlockBatch instances
      h.getHudCallbacks().onReset();
      const st2 = debug.getState();
      expect(st2.phase).toBe('aiming');
      expect(st2.shotsUsed).toBe(0);
      expect(st2.shotsRemaining).toBe(CAMPAIGN_STAGES[0]!.shotBudget);
      expect(st2.collapseRatio).toBe(0);
      expect(h.physics.loadStage).toHaveBeenCalledTimes(loadCallsBefore + 2);
      const liveBatches = h.createdBatches.filter((b) => !b.disposed);
      expect(liveBatches).toHaveLength(1);
    });

    it('transitions to defeat when shots are exhausted without reaching threshold (and supports timeout fallback)', () => {
      const h = createControllerHarness();
      const debug = h.controller.getDebugApi();
      debug.loadStage(0);

      const budget = CAMPAIGN_STAGES[0]!.shotBudget;
      for (let i = 0; i < budget; i++) {
        h.getInputCallbacks().onLaunch?.(makeAim());
        h.setNextStepOutput({
          collapseRatio: 0.25,
          projectilePoses: [],
          allSettled: false, // simulate floating timber never settling
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, (i + 1) * 0.5);
        // Advance real time past timeout fallback
        for (let f = 0; f < 80; f++) {
          h.getLoopCallbacks().onRender(0.5, 0.1, (i + 1) * 0.5 + f * 0.1);
        }
      }

      expect(debug.getState().shotsRemaining).toBe(0);
      expect(debug.getState().phase).toBe('defeat');

      // Detonate when unarmed is a safe no-op
      h.setArmedBreach(false);
      expect(h.controller.detonateBreach()).toBe(false);

      // Rapid 10x resetStage keeps clean aiming state and disposes prior batch each time
      const batchesBefore = h.createdBatches.length;
      for (let i = 0; i < 10; i++) {
        h.controller.resetStage();
      }
      expect(debug.getState().phase).toBe('aiming');
      expect(debug.getState().shotsRemaining).toBe(budget);
      expect(h.createdBatches.length).toBe(batchesBefore + 10);
      expect(h.createdBatches[batchesBefore]!.disposed).toBe(true);
    });

    it('satisfies the exact 21-field window.__GAME_DEBUG__ contract, OOB stage clamping, and 5-viewport safe aim coords', () => {
      const h = createControllerHarness();
      const debug = h.controller.getDebugApi();

      const state: GameDebugState = debug.getState();
      const requiredKeys: Array<keyof GameDebugState> = [
        'phase',
        'stageIndex',
        'stageName',
        'totalStages',
        'isEndless',
        'shotsRemaining',
        'shotsUsed',
        'parShots',
        'selectedOrdnance',
        'collapseRatio',
        'collapseThreshold',
        'stars',
        'score',
        'muted',
        'drawCalls',
        'triangles',
        'isWebGL2',
        'activeBodiesCount',
        'allSettled',
        'hasArmedBreach',
        'viewport',
      ];
      expect(Object.keys(state).sort()).toEqual(requiredKeys.slice().sort());
      expect(state.totalStages).toBe(TOTAL_CAMPAIGN_STAGES);

      // OOB & NaN clamping
      debug.loadStage(-5);
      expect(debug.getState().stageIndex).toBe(0);
      expect(debug.getState().phase).toBe('aiming');

      debug.loadStage(999);
      expect(debug.getState().stageIndex).toBe(11);
      expect(debug.getState().stageName).toBe('Grand Sea Citadel');

      debug.loadStage(Number.NaN);
      expect(debug.getState().stageIndex).toBe(0);

      // Endless mode determinism + divergence
      debug.loadStage('endless', 42);
      const e42 = debug.getState();
      expect(e42.isEndless).toBe(true);
      expect(e42.phase).toBe('aiming');

      debug.loadStage('endless', 99);
      const e99 = debug.getState();
      expect(e99.isEndless).toBe(true);
      expect(e99.stageName).not.toBe(e42.stageName);

      // Safe aim coords across all 5 target viewports
      const viewports = [
        { w: 402, h: 874, dockTop: 774 },
        { w: 402, h: 720, dockTop: 620 },
        { w: 320, h: 568, dockTop: 494 },
        { w: 874, h: 402, dockTop: 333 },
        { w: 1280, h: 720, dockTop: 636 },
      ];
      for (const vp of viewports) {
        const coords = computeSafeAimScreenCoords(
          { left: 0, top: 0, right: vp.w, bottom: vp.h, width: vp.w, height: vp.h },
          vp.dockTop,
        );
        expect(coords.slingshotOriginX).toBeGreaterThanOrEqual(EDGE_SAFE_MARGIN_PX);
        expect(coords.slingshotOriginX).toBeLessThanOrEqual(vp.w - EDGE_SAFE_MARGIN_PX);
        expect(coords.slingshotOriginY).toBeGreaterThanOrEqual(vp.h * 0.62);
        expect(coords.slingshotOriginY).toBeLessThan(vp.dockTop);
      }
    });

    it('wires M3 §3 webglcontextlost/restored lifecycle and idempotent ordered teardown', () => {
      const h = createControllerHarness();
      const batch = h.createdBatches[0]!;

      h.controller.handleContextLost();
      expect(h.gameLoop.setPaused).toHaveBeenCalledWith(true);
      expect(h.materials.onContextLost).toHaveBeenCalledTimes(1);
      expect(h.onGeometryCacheContextLostMock).toHaveBeenCalledTimes(1);
      expect(batch.lostCalls).toBe(1);
      expect(h.vfx.onContextLost).toHaveBeenCalledTimes(1);

      h.controller.handleContextRestored();
      expect(h.materials.markTexturesNeedsUpdate).toHaveBeenCalledTimes(1);
      expect(batch.restoredCalls).toBe(1);
      expect(h.vfx.onContextRestored).toHaveBeenCalledTimes(1);
      expect(h.gameLoop.setPaused).toHaveBeenLastCalledWith(false);
      expect(h.sceneManager.render).toHaveBeenCalledWith(0);

      // Idempotent ordered dispose
      h.controller.dispose();
      h.controller.dispose();
      expect(h.disposeOrder).toEqual([
        'gameLoop',
        'input',
        'hud',
        'audio',
        'physics',
        'blockBatch',
        'vfx',
        'ocean',
        'geometryCache',
        'materials',
        'sceneManager',
      ]);
    });

    it('preserves exact Endless seed parity with generateEndlessStage(42) across load, resetStage(), and retryStage()', () => {
      const h = createControllerHarness();
      const debug = h.controller.getDebugApi();
      const expected = generateEndlessStage(42, 1);

      const loadedStages: StageDefinition[] = [];
      vi.mocked(h.physics.loadStage).mockImplementation((stage) => {
        loadedStages.push(stage);
      });

      debug.loadStage('endless', 42);
      const loaded = loadedStages[loadedStages.length - 1]!;
      expect(debug.getState().isEndless).toBe(true);
      expect(debug.getState().stageName).toBe(expected.name);
      expect(loaded).toEqual(expected);
      expect(h.getLastHudState()?.endlessSeed).toBe(expected.seed);

      // resetStage() and retryStage() must preserve the exact same stageName, seed, and block layout
      h.controller.resetStage();
      const afterReset = loadedStages[loadedStages.length - 1]!;
      expect(debug.getState().stageName).toBe(expected.name);
      expect(afterReset).toEqual(expected);
      expect(h.getLastHudState()?.endlessSeed).toBe(expected.seed);

      h.controller.retryStage();
      const afterRetry = loadedStages[loadedStages.length - 1]!;
      expect(debug.getState().stageName).toBe(expected.name);
      expect(afterRetry).toEqual(expected);
      expect(h.getLastHudState()?.endlessSeed).toBe(expected.seed);

      // Next wave advances deterministically from rawSeed + 1 (= 43, wave 2)
      h.setNextStepOutput({ collapseRatio: 0.96, allSettled: true, projectilePoses: [] });
      h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.2);
      h.getLoopCallbacks().onRender(0.5, 0.016, 0.208);
      expect(debug.getState().phase).toBe('victory');
      h.controller.nextStage();
      const expectedNext = generateEndlessStage(43, 2);
      expect(debug.getState().stageName).toBe(expectedNext.name);
      expect(loadedStages[loadedStages.length - 1]).toEqual(expectedNext);
    });

    it('avoids redundant HUD pushes on idle/steady 60Hz ticks, cancels mid-drag on reset, resets victory grace on rebound, and gates render on GPU backpressure', () => {
      const h = createControllerHarness();
      const debug = h.controller.getDebugApi();
      debug.loadStage(0);

      // Reset must disable aiming BEFORE re-enabling so an in-progress drag releases pointer capture
      vi.mocked(h.input.setAimingEnabled).mockClear();
      h.controller.resetStage();
      expect(vi.mocked(h.input.setAimingEnabled).mock.calls).toEqual([[false], [true]]);

      // Idle / steady 60Hz physics steps must trigger 0 hud.update() calls
      vi.mocked(h.hud.update).mockClear();
      for (let i = 0; i < 60; i++) {
        h.getLoopCallbacks().onFixedStep(FIXED_DT, (i + 1) * FIXED_DT);
      }
      expect(h.hud.update).not.toHaveBeenCalled();

      // Victory grace timer resets cleanly if collapseRatio rebounds below threshold
      h.setNextStepOutput({ collapseRatio: 0.82, allSettled: false, projectilePoses: [] });
      h.getLoopCallbacks().onFixedStep(FIXED_DT, 2.0);
      expect(h.hud.update).toHaveBeenCalledTimes(1);
      h.getLoopCallbacks().onRender(0.5, 0.08, 2.08);
      h.getLoopCallbacks().onRender(0.5, 0.08, 2.16);
      // Rebound below 0.80 resets grace window
      h.setNextStepOutput({ collapseRatio: 0.72, allSettled: false, projectilePoses: [] });
      h.getLoopCallbacks().onFixedStep(FIXED_DT, 2.2);
      h.getLoopCallbacks().onRender(0.5, 0.08, 2.28);
      expect(debug.getState().phase).toBe('aiming');

      // GPU backpressure skips redundant sceneManager.render() while still updating camera/VFX/ocean
      let gpuBusy = true;
      h.sceneManager.isGpuBusy = vi.fn(() => gpuBusy);
      h.sceneManager.getPixelRatio = vi.fn(() => 1);
      vi.mocked(h.sceneManager.render).mockClear();
      vi.mocked(h.cameraRig.update).mockClear();

      h.getLoopCallbacks().onRender(0.5, 0.016, 2.3);
      expect(h.cameraRig.update).toHaveBeenCalledTimes(1);
      expect(h.sceneManager.render).not.toHaveBeenCalled();
      expect(debug.getState().viewport.dpr).toBe(1);

      gpuBusy = false;
      h.getLoopCallbacks().onRender(0.5, 0.016, 2.32);
      expect(h.sceneManager.render).toHaveBeenCalledTimes(1);
    });

    it('T5-A-01: enforces visibility, context-loss, and modal lifecycle guards across restore, reset, detonate, aim, orbitEnd, and startGame', () => {
      // 1. hide -> handleContextLost() -> handleContextRestored() -> show
      const h1 = createControllerHarness();
      h1.controller.renderInitialFrame();
      h1.controller.startGame();
      vi.mocked(h1.sceneManager.render).mockClear();
      vi.mocked(h1.input.setAimingEnabled).mockClear();

      h1.getLoopCallbacks().onVisibilityChange?.(true);
      h1.controller.handleContextLost();
      h1.controller.handleContextRestored();
      // Must NOT render while hidden, and aiming stays disabled until visible
      expect(h1.sceneManager.render).toHaveBeenCalledTimes(0);
      expect(h1.input.setAimingEnabled).not.toHaveBeenCalledWith(true);

      // Returning to foreground flushes restored dirty frame and re-enables aiming
      h1.getLoopCallbacks().onVisibilityChange?.(false);
      expect(h1.sceneManager.render).toHaveBeenCalledTimes(1);
      expect(h1.input.setAimingEnabled).toHaveBeenLastCalledWith(true);

      // 2. detonateBreach / resetStage / loadCampaignStage / closeStageSelect / onAimMove / onOrbitEnd while contextLostPaused or visibilityPaused
      const h2 = createControllerHarness();
      h2.sceneManager.isSoftwareProfileActive = vi.fn(() => true);
      h2.controller.renderInitialFrame();
      h2.controller.loadCampaignStage(1, 'aiming');
      h2.controller.selectOrdnance('breach');
      h2.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
      expect(h2.controller.getDebugState().phase).toBe('simulating');
      expect(h2.physics.hasArmedBreach()).toBe(true);

      h2.controller.handleContextLost();
      vi.mocked(h2.sceneManager.render).mockClear();
      vi.mocked(h2.input.setAimingEnabled).mockClear();
      vi.mocked(h2.vfx.updateTrajectoryPreview).mockClear();

      // detonateBreach blocked while contextLostPaused
      expect(h2.controller.detonateBreach()).toBe(false);
      // resetStage, loadCampaignStage, modal close, aim move, orbit end must NOT render or re-enable aiming while lost
      h2.controller.resetStage();
      h2.controller.loadCampaignStage(0, 'aiming');
      h2.hud.openStageSelect();
      h2.hud.closeStageSelect();
      h2.getInputCallbacks().onAimMove?.(makeAim({ power: 0.8 }));
      h2.getInputCallbacks().onOrbitEnd?.();
      expect(h2.sceneManager.render).toHaveBeenCalledTimes(0);
      expect(h2.input.setAimingEnabled).not.toHaveBeenCalledWith(true);
      expect(
        vi.mocked(h2.vfx.updateTrajectoryPreview).mock.calls.some((args) => args[2] === true),
      ).toBe(false);

      // Same guards while visibilityPaused (context restored, tab hidden)
      h2.controller.handleContextRestored();
      h2.getLoopCallbacks().onVisibilityChange?.(true);
      vi.mocked(h2.sceneManager.render).mockClear();
      vi.mocked(h2.input.setAimingEnabled).mockClear();
      h2.controller.loadCampaignStage(1, 'aiming');
      h2.hud.openStageSelect();
      h2.hud.closeStageSelect();
      h2.getInputCallbacks().onAimMove?.(makeAim({ power: 0.8 }));
      h2.getInputCallbacks().onOrbitEnd?.();
      expect(h2.sceneManager.render).toHaveBeenCalledTimes(0);
      expect(h2.input.setAimingEnabled).not.toHaveBeenCalledWith(true);

      // Returning visible flushes dirty frame and re-enables aiming
      h2.getLoopCallbacks().onVisibilityChange?.(false);
      expect(h2.sceneManager.render).toHaveBeenCalledTimes(1);
      expect(h2.input.setAimingEnabled).toHaveBeenLastCalledWith(true);

      // detonateBreach also blocked when not simulating (e.g. aiming)
      h2.setArmedBreach(true);
      expect(h2.controller.detonateBreach()).toBe(false);

      // 3. startGame() while Stage Select modal is open from 'title' keeps aiming disabled until modal closes
      const h3 = createControllerHarness();
      h3.controller.renderInitialFrame();
      h3.hud.openStageSelect();
      vi.mocked(h3.input.setAimingEnabled).mockClear();
      h3.controller.startGame();
      expect(h3.controller.getDebugState().phase).toBe('aiming');
      expect(h3.input.setAimingEnabled).toHaveBeenLastCalledWith(false);
      h3.hud.closeStageSelect();
      expect(h3.input.setAimingEnabled).toHaveBeenLastCalledWith(true);
    });

    it('T5-B-02: blocks KeyR (onResetKey) and Digit1-Digit4 (onSelectOrdnanceSlot) while Stage Select modal is open or in non-gameplay phases', () => {
      const h = createControllerHarness();
      h.controller.renderInitialFrame();

      // In 'title' phase: Digit1-4 and KeyR must be no-ops
      const loadsOnTitle = vi.mocked(h.physics.loadStage).mock.calls.length;
      h.getInputCallbacks().onSelectOrdnanceSlot?.(1);
      h.getInputCallbacks().onResetKey?.();
      expect(vi.mocked(h.physics.loadStage).mock.calls.length).toBe(loadsOnTitle);

      // Load Stage 2 (allows 'slug' and 'breach'), open Stage Select modal
      h.controller.loadCampaignStage(1, 'aiming');
      expect(h.controller.getDebugState().selectedOrdnance).toBe('slug');
      h.hud.openStageSelect();
      const loadsBeforeModalKeys = vi.mocked(h.physics.loadStage).mock.calls.length;

      h.getInputCallbacks().onSelectOrdnanceSlot?.(1);
      h.getInputCallbacks().onResetKey?.();
      expect(h.controller.getDebugState().selectedOrdnance).toBe('slug');
      expect(vi.mocked(h.physics.loadStage).mock.calls.length).toBe(loadsBeforeModalKeys);
      expect(h.hud.isStageSelectOpen()).toBe(true);

      // Close modal -> Digit2 switches to 'breach', KeyR resets stage
      h.hud.closeStageSelect();
      h.getInputCallbacks().onSelectOrdnanceSlot?.(1);
      expect(h.controller.getDebugState().selectedOrdnance).toBe('breach');
      h.getInputCallbacks().onResetKey?.();
      expect(vi.mocked(h.physics.loadStage).mock.calls.length).toBe(loadsBeforeModalKeys + 1);

      // Drive to victory -> Digit2 ignored in victory phase
      h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
      h.setNextStepOutput({ collapseRatio: 1.0, allSettled: true, projectilePoses: [] });
      h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.5);
      h.getLoopCallbacks().onRender(0.5, 0.016, 0.516);
      expect(h.controller.getDebugState().phase).toBe('victory');
      h.getInputCallbacks().onSelectOrdnanceSlot?.(1);
      expect(h.controller.getDebugState().selectedOrdnance).toBe('slug');
    });
  });

  describe('HudManager semantic controls, visibility exclusivity, restrictions & isolation', () => {
    function makeHudState(overrides: Partial<HudState> = {}): HudState {
      return {
        phase: 'aiming',
        stageIndex: 0,
        stageName: 'Watchtower',
        stageSubtitle: 'Coastal Limestone Keep',
        totalStages: 12,
        isEndless: false,
        endlessSeed: 1337,
        shotsRemaining: 4,
        shotsUsed: 0,
        parShots: 1,
        selectedOrdnance: 'slug',
        allowedOrdnance: ['slug'],
        collapseRatio: 0,
        collapseThreshold: 0.8,
        stars: 0,
        score: 0,
        bonuses: [],
        muted: false,
        hasArmedBreach: false,
        collapseCamActive: false,
        stages: CAMPAIGN_STAGES.map((s, idx) => ({
          index: idx,
          id: s.id,
          name: s.name,
          subtitle: s.subtitle,
          bestStars: idx === 0 ? 3 : 0,
          bestScore: idx === 0 ? 4000 : 0,
          unlocked: idx <= 1,
        })),
        endlessBestScore: 2500,
        ...overrides,
      };
    }

    it('creates all semantic controls, enforces phase visibility exclusivity, and never sets HTML disabled on Detonate or locked ordnance', () => {
      const doc = new MockDocument();
      const root = doc.createElement('div');
      const callbacks: HudCallbacks = {
        onUserGesture: vi.fn(),
        onPlay: vi.fn(),
        onReset: vi.fn(),
        onToggleMute: vi.fn(),
        onSelectOrdnance: vi.fn(),
        onDetonate: vi.fn(),
        onSelectStage: vi.fn(),
        onSelectEndless: vi.fn(),
        onNextStage: vi.fn(),
        onReplay: vi.fn(),
        onRetry: vi.fn(),
        onModalToggle: vi.fn(),
      };

      const hud = new HudManager(root as unknown as HTMLElement, callbacks);
      hud.update(makeHudState({ phase: 'title' }));

      // Verify full semantic control inventory
      const requiredTestIds = [
        'overlay-title',
        'btn-play',
        'btn-title-stages',
        'hud-stage',
        'hud-collapse',
        'hud-shots',
        'hud-score',
        'btn-stages',
        'btn-mute',
        'btn-reset',
        'ordnance-slug',
        'ordnance-breach',
        'ordnance-resonance',
        'ordnance-vortex',
        'btn-detonate',
        'overlay-victory',
        'btn-next',
        'btn-replay',
        'btn-victory-stages',
        'overlay-defeat',
        'btn-retry',
        'btn-defeat-stages',
        'modal-stages',
        'btn-close-stages',
        'btn-endless',
        'hud-toast',
        ...Array.from({ length: 12 }, (_, i) => `stage-btn-${i + 1}`),
      ];
      for (const id of requiredTestIds) {
        expect(root.findByTestId(id), `Missing testid ${id}`).not.toBeNull();
      }

      // Title exclusivity
      const topBar = root.findByClass('hud-top')!;
      const bottomWrap = root.findByClass('hud-bottom')!;
      expect(root.findByTestId('overlay-title')!.hidden).toBe(false);
      expect(topBar.hidden).toBe(true);
      expect(bottomWrap.hidden).toBe(true);

      // Gesture isolation & synchronous onUserGesture on pointerdown
      const playBtn = root.findByTestId('btn-play')!;
      const pdEvent = new MockEvent('pointerdown');
      playBtn.dispatchEvent(pdEvent);
      expect(pdEvent.propagationStopped).toBe(true);
      expect(callbacks.onUserGesture).toHaveBeenCalledTimes(1);

      const clickEvent = new MockEvent('click');
      playBtn.dispatchEvent(clickEvent);
      expect(playBtn.blurred).toBe(true);
      expect(callbacks.onPlay).toHaveBeenCalledTimes(1);

      // Aiming visibility + locked ordnance & safe Detonate (no HTML disabled attr!)
      hud.update(makeHudState({ phase: 'aiming', allowedOrdnance: ['slug'], hasArmedBreach: false }));
      expect(root.findByTestId('overlay-title')!.hidden).toBe(true);
      expect(topBar.hidden).toBe(false);
      expect(bottomWrap.hidden).toBe(false);

      const vortexBtn = root.findByTestId('ordnance-vortex')!;
      expect(vortexBtn.getAttribute('disabled')).toBeNull();
      expect(vortexBtn.getAttribute('aria-disabled')).toBeNull();
      expect(vortexBtn.getAttribute('data-allowed')).toBe('false');
      vortexBtn.dispatchEvent(new MockEvent('click'));
      expect(callbacks.onSelectOrdnance).not.toHaveBeenCalled();

      const detonateBtn = root.findByTestId('btn-detonate')!;
      expect(detonateBtn.getAttribute('disabled')).toBeNull();
      expect(detonateBtn.getAttribute('aria-disabled')).toBeNull();
      expect(detonateBtn.getAttribute('data-armed')).toBe('false');
      detonateBtn.dispatchEvent(new MockEvent('click'));
      expect(callbacks.onDetonate).toHaveBeenCalledTimes(1);

      // getBottomDockTop() returns finite dock top when visible
      const dockEl = root.findByClass('hud-dock')!;
      dockEl.rect = { left: 24, top: 774, right: 378, bottom: 840, width: 354, height: 66 };
      expect(hud.getBottomDockTop()).toBe(774);

      // Victory hides bottom dock and shows victory overlay
      hud.update(makeHudState({ phase: 'victory', stars: 3, score: 4200, bonuses: ['One-Shot Domino'] }));
      expect(bottomWrap.hidden).toBe(true);
      expect(root.findByTestId('overlay-victory')!.hidden).toBe(false);
      expect(root.findByTestId('overlay-defeat')!.hidden).toBe(true);
      expect(hud.getBottomDockTop()).toBeNull();

      // Stage select modal lifecycle (all 12 stages clickable)
      hud.openStageSelect();
      expect(hud.isStageSelectOpen()).toBe(true);
      expect(callbacks.onModalToggle).toHaveBeenLastCalledWith(true);
      const stage12Btn = root.findByTestId('stage-btn-12')!;
      stage12Btn.dispatchEvent(new MockEvent('click'));
      expect(callbacks.onSelectStage).toHaveBeenCalledWith(11);
      expect(hud.isStageSelectOpen()).toBe(false);

      // Toast & clean dispose (also resets stageSelectOpen if open)
      hud.showToast('Clean Sweep', 1200);
      expect(root.findByTestId('hud-toast')!.hidden).toBe(false);
      hud.openStageSelect();
      expect(hud.isStageSelectOpen()).toBe(true);
      hud.dispose();
      expect(hud.isStageSelectOpen()).toBe(false);
      expect(root.children).toHaveLength(0);
    });

    it('keeps .hud-top stacked above .hud-overlay-result and below .hud-modal-stages while hidden on title', () => {
      const nodeProcess = (
        globalThis as {
          process?: {
            getBuiltinModule?: (
              id: string,
            ) => { readFileSync: (path: URL, encoding: 'utf8') => string } | undefined;
          };
        }
      ).process;
      const fsMod = nodeProcess?.getBuiltinModule?.('node:fs');
      expect(fsMod).toBeDefined();

      const cssUrl = new URL('../../src/styles/main.css', import.meta.url);
      const mainCss = fsMod!.readFileSync(cssUrl, 'utf8');

      const readZIndex = (selectorRe: RegExp, label: string): number => {
        const blockMatch = mainCss.match(selectorRe);
        expect(blockMatch, `Missing CSS block for ${label}`).not.toBeNull();
        const zMatch = blockMatch![0].match(/z-index\s*:\s*(\d+)\s*;/);
        expect(zMatch, `Missing z-index in ${label}`).not.toBeNull();
        return Number(zMatch![1]);
      };

      const zCanvas = readZIndex(/#game-canvas\s*\{[^}]*\}/, '#game-canvas');
      const zHudRoot = readZIndex(/#hud-root\s*\{[^}]*\}/, '#hud-root');
      const zBottom = readZIndex(/\.hud-bottom\s*\{[^}]*\}/, '.hud-bottom');
      const zToast = readZIndex(/\.hud-toast-layer\s*\{[^}]*\}/, '.hud-toast-layer');
      const zOverlay = readZIndex(/\.hud-overlay\s*\{[^}]*\}/, '.hud-overlay');
      const zTop = readZIndex(/\.hud-top\s*\{[^}]*\}/, '.hud-top');
      const zStagesModal = readZIndex(/\.hud-modal-stages\s*\{[^}]*\}/, '.hud-modal-stages');

      expect(zCanvas).toBeLessThan(zHudRoot);
      expect(zBottom).toBeLessThan(zToast);
      expect(zToast).toBeLessThan(zOverlay);
      expect(zOverlay).toBeLessThan(zTop);
      expect(zTop).toBeLessThan(zStagesModal);

      // .hud-overlay-result must not override z-index above .hud-top and must reserve top clearance
      const resultBlock = mainCss.match(/\.hud-overlay-result\s*\{[^}]*\}/);
      expect(resultBlock).not.toBeNull();
      expect(resultBlock![0]).not.toMatch(/z-index\s*:/);
      expect(resultBlock![0]).toMatch(/padding-top\s*:\s*calc\(var\(--hud-top\)\s*\+\s*84px\)/);

      // .hud-top container remains pointer-events: none so only .hud-btn controls intercept taps
      const topBlock = mainCss.match(/\.hud-top\s*\{[^}]*\}/);
      expect(topBlock![0]).toMatch(/pointer-events\s*:\s*none\s*;/);

      // Verify HudManager hides .hud-top on title, keeps it active on victory/defeat, and lets btn-reset/btn-stages fire
      const doc = new MockDocument();
      const root = doc.createElement('div');
      const callbacks: HudCallbacks = {
        onUserGesture: vi.fn(),
        onPlay: vi.fn(),
        onReset: vi.fn(),
        onToggleMute: vi.fn(),
        onSelectOrdnance: vi.fn(),
        onDetonate: vi.fn(),
        onSelectStage: vi.fn(),
        onSelectEndless: vi.fn(),
        onNextStage: vi.fn(),
        onReplay: vi.fn(),
        onRetry: vi.fn(),
        onModalToggle: vi.fn(),
      };
      const hud = new HudManager(root as unknown as HTMLElement, callbacks);
      const topBar = root.findByClass('hud-top')!;

      hud.update(makeHudState({ phase: 'title' }));
      expect(topBar.hidden).toBe(true);

      hud.update(makeHudState({ phase: 'victory', stars: 3, score: 5750, collapseRatio: 1 }));
      expect(topBar.hidden).toBe(false);
      root.findByTestId('btn-reset')!.dispatchEvent(new MockEvent('click'));
      expect(callbacks.onReset).toHaveBeenCalledTimes(1);

      root.findByTestId('btn-stages')!.dispatchEvent(new MockEvent('click'));
      expect(hud.isStageSelectOpen()).toBe(true);
      expect(root.findByTestId('modal-stages')!.hidden).toBe(false);

      hud.dispose();
    });

    it('T5-B-04: renders stage names via textContent without writing innerHTML and sanitizes non-finite collapseRatio/collapseThreshold without DOM thrashing', () => {
      const doc = new MockDocument();
      const root = doc.createElement('div');
      const callbacks: HudCallbacks = {
        onUserGesture: vi.fn(),
        onPlay: vi.fn(),
        onReset: vi.fn(),
        onToggleMute: vi.fn(),
        onSelectOrdnance: vi.fn(),
        onDetonate: vi.fn(),
        onSelectStage: vi.fn(),
        onSelectEndless: vi.fn(),
        onNextStage: vi.fn(),
        onReplay: vi.fn(),
        onRetry: vi.fn(),
        onModalToggle: vi.fn(),
      };
      const hud = new HudManager(root as unknown as HTMLElement, callbacks);
      const xssPayload = '<img src=x onerror=alert(1)>';
      const stageBtn1 = root.findByTestId('stage-btn-1')!;
      let innerHtmlWrites = 0;
      let innerHtmlBacking = stageBtn1.innerHTML;
      Object.defineProperty(stageBtn1, 'innerHTML', {
        configurable: true,
        get: () => innerHtmlBacking,
        set: (v: string) => {
          innerHtmlWrites++;
          innerHtmlBacking = v;
        },
      });

      const stages = makeHudState().stages.map((s, idx) =>
        idx === 0 ? { ...s, name: xssPayload, bestStars: Number.NaN } : s,
      );
      hud.update(
        makeHudState({
          stages,
          collapseRatio: Number.NaN,
          collapseThreshold: Number.NaN,
        }),
      );

      // Zero innerHTML writes on stage item buttons; markup rendered literally in name span textContent
      expect(innerHtmlWrites).toBe(0);
      expect(stageBtn1.findByClass('hud-stage-item-name')!.textContent).toBe(xssPayload);
      expect(stageBtn1.findByClass('hud-stage-item-stars')!.textContent).toBe('☆☆☆');

      // Non-finite collapseRatio sanitizes to 0% and threshold to 80% with stable dirty-checking (0 DOM thrash)
      const collapsePctEl = root.findByClass('hud-collapse-pct')!;
      const collapseFillEl = root.findByClass('hud-collapse-fill')!;
      const thresholdEl = root.findByClass('hud-collapse-threshold')!;
      expect(collapsePctEl.textContent).toBe('0%');
      expect(collapseFillEl.style.width).toBe('0%');
      expect(thresholdEl.style.left).toBe('80%');

      let pctWrites = 0;
      let pctBacking = collapsePctEl.textContent;
      Object.defineProperty(collapsePctEl, 'textContent', {
        configurable: true,
        get: () => pctBacking,
        set: (v: string) => {
          pctWrites++;
          pctBacking = v;
        },
      });

      // Repeated updates with NaN / Infinity / -Infinity must NOT thrash DOM
      hud.update(makeHudState({ stages, collapseRatio: Number.NaN, collapseThreshold: Number.NaN }));
      hud.update(makeHudState({ stages, collapseRatio: Number.POSITIVE_INFINITY }));
      hud.update(makeHudState({ stages, collapseRatio: Number.NEGATIVE_INFINITY }));
      expect(pctWrites).toBe(0);
      expect(collapsePctEl.textContent).toBe('0%');

      hud.dispose();
    });

    it('T5-C2B-03: sanitizes non-finite stageIndex, totalStages, shotsRemaining, score, stars, endlessBestScore, and stage summaries with zero DOM thrashing', () => {
      const doc = new MockDocument();
      const root = doc.createElement('div');
      const callbacks: HudCallbacks = {
        onUserGesture: vi.fn(),
        onPlay: vi.fn(),
        onReset: vi.fn(),
        onToggleMute: vi.fn(),
        onSelectOrdnance: vi.fn(),
        onDetonate: vi.fn(),
        onSelectStage: vi.fn(),
        onSelectEndless: vi.fn(),
        onNextStage: vi.fn(),
        onReplay: vi.fn(),
        onRetry: vi.fn(),
        onModalToggle: vi.fn(),
      };
      const hud = new HudManager(root as unknown as HTMLElement, callbacks);

      const nanStages = makeHudState().stages.map((s, idx) =>
        idx === 0 ? { ...s, id: Number.NaN, bestStars: Number.POSITIVE_INFINITY } : s,
      );
      const nanState = makeHudState({
        phase: 'victory',
        stageIndex: Number.NaN,
        totalStages: Number.NaN,
        shotsRemaining: Number.NaN,
        score: Number.NaN,
        stars: Number.NaN,
        endlessBestScore: Number.NaN,
        stages: nanStages,
      });

      hud.update(nanState);

      const stageText = root.findByClass('hud-stage-text')!;
      const shotsPill = root.findByTestId('hud-shots')!;
      const scorePill = root.findByTestId('hud-score')!;
      const victoryScore = root.findByTestId('victory-score')!;
      const victoryStars = root.findByTestId('victory-stars')!;
      const endlessBest = root.findByTestId('btn-endless')!.children[1]!;
      const stageBtn1 = root.findByTestId('stage-btn-1')!;
      const stage1IdSpan = stageBtn1.children[0]!.children[0]!;
      const stage1StarsSpan = stageBtn1.findByClass('hud-stage-item-stars')!;

      expect(stageText.textContent).toBe('1 · Watchtower');
      expect(shotsPill.textContent).toBe('Shots 0');
      expect(scorePill.textContent).toBe('0 · ★0');
      expect(victoryScore.textContent).toBe('Score 0');
      expect(victoryStars.textContent).toBe('☆☆☆');
      expect(endlessBest.textContent).toBe('Best 0');
      expect(stage1IdSpan.textContent).toBe('#1');
      expect(stage1StarsSpan.textContent).toBe('☆☆☆');

      // Watch textContent writes across repeated identical NaN & ±Infinity updates -> 0 redundant writes
      const watched = [stageText, shotsPill, scorePill, victoryScore, victoryStars, endlessBest];
      let redundantWrites = 0;
      for (const el of watched) {
        let backing = el.textContent;
        Object.defineProperty(el, 'textContent', {
          configurable: true,
          get: () => backing,
          set: (v: string) => {
            redundantWrites++;
            backing = v;
          },
        });
      }

      for (let i = 0; i < 5; i++) {
        hud.update(nanState);
      }
      hud.update(
        makeHudState({
          phase: 'victory',
          stageIndex: Number.POSITIVE_INFINITY,
          totalStages: Number.NEGATIVE_INFINITY,
          shotsRemaining: Number.NEGATIVE_INFINITY,
          score: Number.POSITIVE_INFINITY,
          stars: Number.NEGATIVE_INFINITY,
          endlessBestScore: Number.POSITIVE_INFINITY,
          stages: nanStages,
        }),
      );
      expect(redundantWrites).toBe(0);
      for (const el of watched) {
        expect(el.textContent).not.toContain('NaN');
        expect(el.textContent).not.toContain('Infinity');
      }

      hud.dispose();
    });
  });

  describe('Surgical M1 §6 regression tests (InputManager, GameLoop, CameraRig)', () => {
    it('InputManager orbits on upper-62% left-mouse drag (WebKit/desktop parity), handles KeyM/Escape, and releases pointer capture on dispose()', () => {
      const listeners = new Map<string, Set<EventListener>>();
      const winListeners = new Map<string, Set<EventListener>>();
      const captured = new Set<number>();

      const mockCanvas = {
        addEventListener: (type: string, fn: EventListener) => {
          let s = listeners.get(type);
          if (!s) {
            s = new Set();
            listeners.set(type, s);
          }
          s.add(fn);
        },
        removeEventListener: (type: string, fn: EventListener) => listeners.get(type)?.delete(fn),
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 402, bottom: 874, width: 402, height: 874 }),
        setPointerCapture: vi.fn((id: number) => captured.add(id)),
        hasPointerCapture: vi.fn((id: number) => captured.has(id)),
        releasePointerCapture: vi.fn((id: number) => captured.delete(id)),
      };

      const origWin = globalThis.window;
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          innerWidth: 402,
          innerHeight: 874,
          addEventListener: (type: string, fn: EventListener) => {
            let s = winListeners.get(type);
            if (!s) {
              s = new Set();
              winListeners.set(type, s);
            }
            s.add(fn);
          },
          removeEventListener: (type: string, fn: EventListener) => winListeners.get(type)?.delete(fn),
        },
      });

      const onOrbitDelta = vi.fn();
      const onOrbitEnd = vi.fn();
      const onAimStart = vi.fn();
      const onLaunch = vi.fn();
      const onMuteKey = vi.fn();
      const onEscapeKey = vi.fn();

      try {
        const input = new InputManager(mockCanvas as unknown as HTMLCanvasElement, {
          onOrbitDelta,
          onOrbitEnd,
          onAimStart,
          onLaunch,
          onMuteKey,
          onEscapeKey,
        });

        const dispatchCanvas = (type: string, ev: Record<string, unknown>) => {
          for (const fn of Array.from(listeners.get(type) ?? [])) {
            fn(ev as unknown as Event);
          }
        };
        const dispatchWin = (type: string, ev: Record<string, unknown>) => {
          for (const fn of Array.from(winListeners.get(type) ?? [])) {
            fn(ev as unknown as Event);
          }
        };

        // Upper 62% left-mouse drag (y=260 < 0.62*874=541.88) -> ORBIT, NOT slingshot
        dispatchCanvas('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 200, clientY: 260 });
        dispatchCanvas('pointermove', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 280, clientY: 260 });
        dispatchCanvas('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 280, clientY: 260 });
        expect(onOrbitDelta).toHaveBeenCalled();
        expect(onOrbitEnd).toHaveBeenCalledTimes(1);
        expect(onAimStart).not.toHaveBeenCalled();

        // Keyboard orbit release triggers onOrbitEnd once all orbit keys are released
        dispatchWin('keydown', { code: 'ArrowRight', repeat: false, target: null, preventDefault: vi.fn() });
        dispatchWin('keydown', { code: 'KeyD', repeat: false, target: null, preventDefault: vi.fn() });
        dispatchWin('keyup', { code: 'ArrowRight' });
        expect(onOrbitEnd).toHaveBeenCalledTimes(1);
        dispatchWin('keyup', { code: 'KeyD' });
        expect(onOrbitEnd).toHaveBeenCalledTimes(2);

        // Lower 38% left-mouse drag (y=640 >= 541.88) -> SLINGSHOT launch
        dispatchCanvas('pointerdown', { pointerId: 2, pointerType: 'mouse', button: 0, clientX: 200, clientY: 640 });
        dispatchCanvas('pointermove', { pointerId: 2, pointerType: 'mouse', button: 0, clientX: 200, clientY: 740 });
        dispatchCanvas('pointerup', { pointerId: 2, pointerType: 'mouse', button: 0, clientX: 200, clientY: 740 });
        expect(onAimStart).toHaveBeenCalledTimes(1);
        expect(onLaunch).toHaveBeenCalledTimes(1);

        // KeyM and Escape callbacks
        dispatchWin('keydown', { code: 'KeyM', repeat: false, target: null, preventDefault: vi.fn() });
        dispatchWin('keydown', { code: 'Escape', repeat: false, target: null, preventDefault: vi.fn() });
        expect(onMuteKey).toHaveBeenCalledTimes(1);
        expect(onEscapeKey).toHaveBeenCalledTimes(1);

        // Dispose mid-drag releases active pointer capture
        dispatchCanvas('pointerdown', { pointerId: 9, pointerType: 'mouse', button: 0, clientX: 200, clientY: 640 });
        expect(captured.has(9)).toBe(true);
        input.dispose();
        expect(mockCanvas.releasePointerCapture).toHaveBeenCalledWith(9);
        expect(captured.has(9)).toBe(false);
      } finally {
        Object.defineProperty(globalThis, 'window', { configurable: true, value: origWin });
      }
    });

    it('GameLoop freezes immediately on same-frame re-entrant hitstop while preserving monotonic renderSimTime', () => {
      let stepCount = 0;
      const renderSimTimes: number[] = [];
      let loop!: GameLoop;

      loop = new GameLoop(
        {
          onFixedStep: () => {
            stepCount++;
            if (stepCount === 1) {
              loop.triggerHitstop(0.03);
            }
          },
          onRender: (_alpha, _dt, simTime) => {
            renderSimTimes.push(simTime);
          },
        },
        { documentTarget: null },
      );

      // 0.05s frame would normally execute 3 substeps; re-entrant hitstop breaks after substep 1
      const res1 = loop.tick(0.05);
      expect(res1.substeps).toBe(1);
      expect(res1.alpha).toBe(0);
      expect(res1.frozen).toBe(true);

      // Next 0.02s frame remains frozen inside hitstop with non-decreasing renderSimTime
      const res2 = loop.tick(0.02);
      expect(res2.substeps).toBe(0);
      expect(res2.frozen).toBe(true);
      expect(renderSimTimes[1]!).toBeGreaterThanOrEqual(renderSimTimes[0]!);

      loop.dispose();
    });

    it('CameraRig smoothly damps mid-blend collapseFocus transitions without single-frame jump', () => {
      const rig = new CameraRig(402, 874);
      rig.setCollapseCam(true, { x: 0, y: 4, z: 0 });
      for (let i = 0; i < 40; i++) {
        rig.update(0.016);
      }
      const before = rig.getTarget();

      // Switch collapseFocus to a distant point while collapseBlend > 0.5
      rig.setCollapseCam(true, { x: 10, y: 10, z: -8 });
      rig.update(0.016);
      const after = rig.getTarget();

      const singleFrameStep = before.distanceTo(after);
      expect(singleFrameStep).toBeLessThan(0.5);
    });

    it('CameraRig snaps Collapse Cam blend, focus, and trauma to zero on stage load/reset so getLaunchOrigin matches baseline', () => {
      const rig = new CameraRig(402, 874);
      rig.setFraming(6.2, 23, true);
      rig.resetOrbit(0.42, 0.28, true);
      const baselineOrigin = rig.getLaunchOrigin().clone();
      const baselineDist = rig.getEffectiveDistance();

      // Simulate active Collapse Cam zoom + displaced debris focus + impact trauma
      rig.setCollapseCam(true, { x: 4.5, y: 2.0, z: -3.5 });
      rig.addTrauma(0.8);
      for (let i = 0; i < 40; i++) {
        rig.update(0.016);
      }
      expect(rig.getEffectiveDistance()).toBeGreaterThan(baselineDist * 1.1);
      expect(rig.getLaunchOrigin().distanceTo(baselineOrigin)).toBeGreaterThan(1.0);

      // Snap-resetting Collapse Cam & orbit must restore exact launch origin & zero trauma immediately
      rig.setCollapseCam(false, undefined, true);
      rig.setFraming(6.2, 23, true);
      rig.resetOrbit(0.42, 0.28, true);
      expect(rig.getTrauma()).toBe(0);
      expect(rig.getEffectiveDistance()).toBeCloseTo(baselineDist, 5);
      expect(rig.getLaunchOrigin().distanceTo(baselineOrigin)).toBeLessThan(1e-4);
    });

    it('GameController clears stale toasts, snaps Collapse Cam, and flushes post-boot renders on reset and aim cancel', () => {
      const h = createControllerHarness();
      h.controller.renderInitialFrame();
      h.controller.startGame();

      vi.mocked(h.sceneManager.render).mockClear();
      vi.mocked(h.hud.clearToast!).mockClear();
      vi.mocked(h.cameraRig.setCollapseCam).mockClear();

      // Stage reset flushes render immediately, clears stale toast, and snaps Collapse Cam
      h.controller.resetStage();
      expect(h.hud.clearToast).toHaveBeenCalledTimes(1);
      expect(h.cameraRig.setCollapseCam).toHaveBeenCalledWith(false, undefined, true);
      expect(h.sceneManager.render).toHaveBeenCalledWith(0);

      // Aim preview appear & cancel transitions flush immediate renders (not on repeated move ticks)
      const busySpy = vi.fn((_urgent?: boolean) => false);
      h.sceneManager.isGpuBusy = busySpy;
      vi.mocked(h.sceneManager.render).mockClear();
      h.getInputCallbacks().onAimMove?.(makeAim({ power: 0.75 }));
      expect(h.sceneManager.render).toHaveBeenCalledTimes(1);
      h.getInputCallbacks().onAimMove?.(makeAim({ power: 0.8 }));
      expect(h.sceneManager.render).toHaveBeenCalledTimes(1);
      h.getLoopCallbacks().onRender(0.5, 0.016, 0.05);
      expect(busySpy).toHaveBeenLastCalledWith(true);
      expect(h.sceneManager.render).toHaveBeenCalledTimes(2);
      h.getInputCallbacks().onAimCancel?.();
      expect(h.sceneManager.render).toHaveBeenCalledTimes(3);

      // Orbit input passes urgent=true to isGpuBusy during the 350ms damping window, then false
      h.getInputCallbacks().onOrbitDelta?.(0.3, 0);
      h.getLoopCallbacks().onRender(0.5, 0.05, 0.1);
      expect(busySpy).toHaveBeenLastCalledWith(true);
      for (let i = 0; i < 8; i++) {
        h.getLoopCallbacks().onRender(0.5, 0.05, 0.15 + i * 0.05);
      }
      expect(busySpy).toHaveBeenLastCalledWith(false);
    });

    it('GameController preserves orbitRenderUrgentSec across GPU-busy skipped frames and keeps urgent=true while camera yaw/pitch differ from last rendered pose', () => {
      const h = createControllerHarness();
      let currentYaw = 0.42;
      let currentPitch = 0.28;
      let targetYaw = 0.42;
      h.cameraRig.getYaw = vi.fn(() => currentYaw);
      h.cameraRig.getPitch = vi.fn(() => currentPitch);
      vi.mocked(h.cameraRig.orbitByDelta).mockImplementation((dx) => {
        targetYaw -= dx;
      });
      vi.mocked(h.cameraRig.update).mockImplementation((dt) => {
        if (dt > 0) {
          const damp = 1 - Math.exp(-10 * dt);
          currentYaw += (targetYaw - currentYaw) * damp;
        }
      });

      h.controller.renderInitialFrame();
      h.controller.startGame();

      let gpuBusy = true;
      const busyCalls: boolean[] = [];
      h.sceneManager.isGpuBusy = vi.fn((urgent = false) => {
        busyCalls.push(urgent);
        return gpuBusy;
      });
      vi.mocked(h.sceneManager.render).mockClear();

      // Trigger orbit drag while GPU is busy for > 0.5s (exceeding the 0.35s urgent window)
      h.getInputCallbacks().onOrbitDelta?.(-1.2, 0);
      for (let i = 0; i < 10; i++) {
        h.getLoopCallbacks().onRender(0.5, 0.06, 0.1 + i * 0.06);
      }
      // Every skipped GPU-busy tick must still pass urgent=true without draining orbitRenderUrgentSec
      expect(busyCalls).toHaveLength(10);
      expect(busyCalls.every((v) => v === true)).toBe(true);
      expect(h.sceneManager.render).not.toHaveBeenCalled();

      // GPU clears -> immediately renders updated yaw pose
      gpuBusy = false;
      h.getLoopCallbacks().onRender(0.5, 0.06, 0.7);
      expect(busyCalls[busyCalls.length - 1]).toBe(true);
      expect(h.sceneManager.render).toHaveBeenCalledTimes(1);

      // Even after orbitRenderUrgentSec finishes draining on rendered frames, if yaw/pitch
      // diverge from the last rendered pose (> 0.004 rad), handleRender stays urgent=true
      for (let i = 0; i < 8; i++) {
        h.getLoopCallbacks().onRender(0.5, 0.05, 0.75 + i * 0.05);
      }
      // Now camera has fully settled (|currentYaw - lastRenderedYaw| <= 0.004) and urgent window drained
      currentYaw = targetYaw;
      h.getLoopCallbacks().onRender(0.5, 0.05, 1.2);
      h.getLoopCallbacks().onRender(0.5, 0.05, 1.25);
      expect(busyCalls[busyCalls.length - 1]).toBe(false);

      // A tiny residual damping step (> 0.004 rad) immediately re-asserts urgent=true until rendered
      currentPitch = 0.32;
      h.getLoopCallbacks().onRender(0.5, 0.016, 1.27);
      expect(busyCalls[busyCalls.length - 1]).toBe(true);
      h.getLoopCallbacks().onRender(0.5, 0.016, 1.29);
      expect(busyCalls[busyCalls.length - 1]).toBe(false);

      // onOrbitEnd stays asynchronous on hardware GPUs, and flushes settled pose on software profiles
      vi.mocked(h.sceneManager.render).mockClear();
      h.sceneManager.isSoftwareProfileActive = vi.fn(() => false);
      h.getInputCallbacks().onOrbitEnd?.();
      expect(h.sceneManager.render).not.toHaveBeenCalled();

      h.sceneManager.isSoftwareProfileActive = vi.fn(() => true);
      h.getInputCallbacks().onOrbitEnd?.();
      expect(h.sceneManager.render).toHaveBeenCalledWith(0);
    });

    it('GameController resolves stalled software-renderer turns via wall-clock fallback', () => {
      let nowMs = 10_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        h.sceneManager.isSoftwareProfileActive = vi.fn(() => true);
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        expect(debug.getState().phase).toBe('simulating');

        // Projectile retired, collapse settled at 0.585, buoyant debris still active (allSettled=false)
        h.setNextStepOutput({
          collapseRatio: 0.585,
          projectilePoses: [],
          activeBodiesCount: 15,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.5);

        // Simulate low-FPS WebKit where 5s of wall time yields only ~1.3s of clamped realDt
        for (let i = 0; i < 26; i++) {
          nowMs += 200;
          h.getLoopCallbacks().onRender(0.5, 0.05, 0.5 + i * 0.05);
        }

        expect(debug.getState().phase).toBe('aiming');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('GameController does not prematurely cut off an active 60Hz hardware collapse before natural settle or sim cap', () => {
      let nowMs = 20_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        h.sceneManager.isSoftwareProfileActive = vi.fn(() => false);
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        const stepDt = 1 / 60;
        const stepWallMs = 16.7;

        // 1. Mid-stage shot (shotsRemaining > 0): actively progressing collapse stays in 'simulating' past 1.5s/2.2s/4.5s
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.82 }));
        expect(debug.getState().phase).toBe('simulating');
        expect(debug.getState().shotsRemaining).toBeGreaterThan(0);

        let simTime = 0;
        let ratio = 0.08;
        for (let frame = 1; frame <= 330; frame++) {
          // Every 0.5s (30 frames), advance collapseRatio by +0.02 so collapseQuiet stays false
          if (frame % 30 === 1) {
            ratio = Math.min(0.72, ratio + 0.02);
            h.setNextStepOutput({
              collapseRatio: ratio,
              projectilePoses: [],
              activeBodiesCount: 22,
              allSettled: false,
              impacts: [],
              splashes: [],
              fractures: [],
              explosions: [],
            });
            h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          }
          nowMs += stepWallMs;
          simTime += stepDt;
          h.getLoopCallbacks().onRender(0.5, stepDt, simTime);

          if (frame === 96 || frame === 150 || frame === 276 || frame === 330) {
            expect(debug.getState().phase).toBe('simulating');
          }
        }

        // Advance past the 6.5s natural sim cap -> transitions cleanly to 'aiming'
        for (let frame = 0; frame < 70; frame++) {
          nowMs += stepWallMs;
          simTime += stepDt;
          h.getLoopCallbacks().onRender(0.5, stepDt, simTime);
        }
        expect(debug.getState().phase).toBe('aiming');

        // 2. Final shot (shotsRemaining === 0): actively progressing collapse does NOT prematurely declare 'defeat' before 7.5s cap
        while (debug.getState().shotsRemaining > 1) {
          h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.6 }));
          h.setNextStepOutput({
            collapseRatio: ratio,
            projectilePoses: [],
            activeBodiesCount: 0,
            allSettled: true,
            impacts: [],
            splashes: [],
            fractures: [],
            explosions: [],
          });
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += stepWallMs;
          simTime += stepDt;
          h.getLoopCallbacks().onRender(0.5, stepDt, simTime);
          expect(debug.getState().phase).toBe('aiming');
        }

        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.82 }));
        expect(debug.getState().phase).toBe('simulating');
        expect(debug.getState().shotsRemaining).toBe(0);

        let finalRatio = ratio;
        for (let frame = 1; frame <= 420; frame++) {
          // 420 frames = 7.0s of active collapse on final shot
          if (frame % 30 === 1) {
            finalRatio = Math.min(0.76, finalRatio + 0.006);
            h.setNextStepOutput({
              collapseRatio: finalRatio,
              projectilePoses: [],
              activeBodiesCount: 14,
              allSettled: false,
              impacts: [],
              splashes: [],
              fractures: [],
              explosions: [],
            });
            h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          }
          nowMs += stepWallMs;
          simTime += stepDt;
          h.getLoopCallbacks().onRender(0.5, stepDt, simTime);

          if (frame === 126 || frame === 270 || frame === 420) {
            expect(debug.getState().phase).toBe('simulating');
          }
        }

        // Advance past the 7.5s final-shot sim cap -> transitions cleanly to 'defeat'
        for (let frame = 0; frame < 40; frame++) {
          nowMs += stepWallMs;
          simTime += stepDt;
          h.getLoopCallbacks().onRender(0.5, stepDt, simTime);
        }
        expect(debug.getState().phase).toBe('defeat');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('GameController excludes document.hidden and webglcontextlost pause intervals from wall-clock fallback on final shot', () => {
      let nowMs = 30_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        h.sceneManager.isSoftwareProfileActive = vi.fn(() => false);
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        const stepDt = 1 / 60;
        const stepWallMs = 16.7;
        let simTime = 0;

        // Exhaust shots down to the final shot
        while (debug.getState().shotsRemaining > 1) {
          h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.6 }));
          h.setNextStepOutput({
            collapseRatio: 0.2,
            projectilePoses: [],
            activeBodiesCount: 0,
            allSettled: true,
            impacts: [],
            splashes: [],
            fractures: [],
            explosions: [],
          });
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += stepWallMs;
          simTime += stepDt;
          h.getLoopCallbacks().onRender(0.5, stepDt, simTime);
          expect(debug.getState().phase).toBe('aiming');
        }

        // Fire final shot (shotsRemaining === 0)
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.85 }));
        expect(debug.getState().phase).toBe('simulating');
        expect(debug.getState().shotsRemaining).toBe(0);

        // Advance to shotSimElapsedSec = 2.1s (126 frames @ 60Hz) during active collapse
        let ratio = 0.22;
        for (let frame = 1; frame <= 126; frame++) {
          if (frame % 25 === 1) {
            ratio += 0.04;
            h.setNextStepOutput({
              collapseRatio: ratio,
              projectilePoses: [],
              activeBodiesCount: 18,
              allSettled: false,
              impacts: [],
              splashes: [],
              fractures: [],
              explosions: [],
            });
            h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          }
          nowMs += stepWallMs;
          simTime += stepDt;
          h.getLoopCallbacks().onRender(0.5, stepDt, simTime);
        }
        expect(debug.getState().phase).toBe('simulating');

        // 1. Pause via document.hidden for 10,000ms, then resume and step a frame
        h.getLoopCallbacks().onVisibilityChange?.(true);
        nowMs += 10_000;
        h.getLoopCallbacks().onVisibilityChange?.(false);
        nowMs += stepWallMs;
        simTime += stepDt;
        h.getLoopCallbacks().onRender(0.5, stepDt, simTime);
        expect(debug.getState().phase).toBe('simulating');

        // 2. Pause via webglcontextlost for 10,000ms, then restore and step a frame
        h.controller.handleContextLost();
        nowMs += 10_000;
        h.controller.handleContextRestored();
        nowMs += stepWallMs;
        simTime += stepDt;
        h.getLoopCallbacks().onRender(0.5, stepDt, simTime);
        expect(debug.getState().phase).toBe('simulating');

        // 3. Overlapping pause: hidden -> +5s -> contextLost -> +5s -> visible -> +5s -> contextRestored
        h.getLoopCallbacks().onVisibilityChange?.(true);
        nowMs += 5_000;
        h.controller.handleContextLost();
        nowMs += 5_000;
        h.getLoopCallbacks().onVisibilityChange?.(false);
        nowMs += 5_000;
        h.controller.handleContextRestored();
        nowMs += stepWallMs;
        simTime += stepDt;
        h.getLoopCallbacks().onRender(0.5, stepDt, simTime);
        expect(debug.getState().phase).toBe('simulating');

        // 4. Subsequent collapse reaching threshold still awards victory rather than bogus defeat
        h.setNextStepOutput({
          collapseRatio: 0.96,
          projectilePoses: [],
          activeBodiesCount: 0,
          allSettled: true,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
        nowMs += stepWallMs;
        simTime += stepDt;
        h.getLoopCallbacks().onRender(0.5, stepDt, simTime);
        expect(debug.getState().phase).toBe('victory');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('HudManager.clearToast hides active toast immediately and cancels pending timeout', () => {
      vi.useFakeTimers();
      try {
        const doc = new MockDocument();
        const root = doc.createElement('div');
        const hud = new HudManager(root as unknown as HTMLElement, {
          onPlay: vi.fn(),
          onReset: vi.fn(),
          onToggleMute: vi.fn(),
          onSelectOrdnance: vi.fn(),
          onDetonate: vi.fn(),
          onSelectStage: vi.fn(),
          onSelectEndless: vi.fn(),
          onNextStage: vi.fn(),
          onReplay: vi.fn(),
          onRetry: vi.fn(),
        });
        const toast = root.findByTestId('hud-toast')!;
        hud.showToast('One-Shot Domino', 500);
        expect(toast.hidden).toBe(false);
        expect(toast.textContent).toBe('One-Shot Domino');

        hud.clearToast();
        expect(toast.hidden).toBe(true);
        expect(toast.textContent).toBe('');

        // Confirm the original 500ms setTimeout was cancelled and cannot hide a subsequent toast
        hud.showToast('Second Toast', 2000);
        vi.advanceTimersByTime(600);
        expect(toast.hidden).toBe(false);
        expect(toast.textContent).toBe('Second Toast');

        vi.advanceTimersByTime(1500);
        expect(toast.hidden).toBe(true);
        hud.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it('flushes a post-resize frame immediately on changed viewport dimensions, ignores no-op setViewport, and flushes dirty resize immediately on visibility resume even behind a busy software fence', () => {
      const h = createControllerHarness();
      h.controller.renderInitialFrame();
      h.controller.startGame();

      const busyCalls: boolean[] = [];
      let blockUrgentFence = false;
      h.sceneManager.isGpuBusy = vi.fn((urgent = false) => {
        busyCalls.push(urgent);
        // Simulate active pre-resize GPU fence / idle breathing gap
        return blockUrgentFence ? true : !urgent;
      });
      vi.mocked(h.sceneManager.render).mockClear();

      // Steady frame without resize -> idle (urgent = false) skipped during breathing gap
      h.getLoopCallbacks().onRender(0.5, 0.016, 1.0);
      expect(busyCalls).toEqual([false]);
      expect(h.sceneManager.render).not.toHaveBeenCalled();

      // No-op setViewport with identical dimensions/dpr does not trigger a render
      h.controller.setViewport({ width: 402, height: 874, dpr: 2 });
      expect(h.sceneManager.render).not.toHaveBeenCalled();
      h.getLoopCallbacks().onRender(0.5, 0.016, 1.016);
      expect(busyCalls).toEqual([false, false]);
      expect(h.sceneManager.render).not.toHaveBeenCalled();

      // Genuine active viewport resize (402x874 -> 402x720) immediately flushes the cleared backbuffer
      h.controller.setViewport({ width: 402, height: 720, dpr: 1 });
      expect(h.sceneManager.render).toHaveBeenCalledTimes(1);
      expect(h.sceneManager.render).toHaveBeenLastCalledWith(0);

      // Resize while hidden defers repaint while hidden, then flushes render(0) immediately on resume
      // even when isGpuBusy(true) returns true (UNSIGNALED pre-hide SwiftShader fence)
      blockUrgentFence = true;
      h.getLoopCallbacks().onVisibilityChange?.(true);
      h.controller.setViewport({ width: 874, height: 402, dpr: 1 });
      expect(h.sceneManager.render).toHaveBeenCalledTimes(1);

      h.getLoopCallbacks().onVisibilityChange?.(false);
      expect(h.sceneManager.render).toHaveBeenCalledTimes(2);
      expect(h.sceneManager.render).toHaveBeenLastCalledWith(0);

      // renderDirty and cameraPoseDirty were cleared by the resume flush -> next steady rAF is non-urgent
      h.getLoopCallbacks().onRender(0.5, 0.016, 1.032);
      expect(busyCalls).toEqual([false, false, false]);
      expect(h.sceneManager.render).toHaveBeenCalledTimes(2);
    });

    it('cancels active slingshot drag and blocks launches during webglcontextlost and hidden visibilitychange, re-enabling on resume', () => {
      const h = createControllerHarness();
      h.controller.renderInitialFrame();
      h.controller.startGame();
      const debug = h.controller.getDebugApi();

      const aim = {
        startX: 201,
        startY: 640,
        currentX: 201,
        currentY: 755,
        aimX: 0,
        aimY: 0.82,
        power: 0.8,
        ndcX: 0,
        ndcY: -0.7,
      };

      // Begin drag -> context loss must cancel preview, disable aiming, and block release launch
      h.getInputCallbacks().onAimMove?.(aim);
      vi.mocked(h.vfx.updateTrajectoryPreview).mockClear();
      vi.mocked(h.sceneManager.render).mockClear();
      h.controller.handleContextLost();
      expect(h.vfx.updateTrajectoryPreview).toHaveBeenCalledWith([], null, false);
      expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(false);
      expect(h.sceneManager.render).not.toHaveBeenCalled();

      h.getInputCallbacks().onLaunch?.(aim);
      expect(debug.getState().shotsUsed).toBe(0);
      expect(debug.getState().phase).toBe('aiming');

      h.controller.handleContextRestored();
      expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(true);

      // Hidden tab must also cancel preview, disable aiming, and block release launch until visible
      h.getInputCallbacks().onAimMove?.(aim);
      vi.mocked(h.vfx.updateTrajectoryPreview).mockClear();
      vi.mocked(h.sceneManager.render).mockClear();
      h.getLoopCallbacks().onVisibilityChange?.(true);
      expect(h.vfx.updateTrajectoryPreview).toHaveBeenCalledWith([], null, false);
      expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(false);
      expect(h.sceneManager.render).not.toHaveBeenCalled();

      h.getInputCallbacks().onLaunch?.(aim);
      expect(debug.getState().shotsUsed).toBe(0);

      h.getLoopCallbacks().onVisibilityChange?.(false);
      expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(true);
    });

    it('advances shotSimElapsedSec in scaled physics time during Collapse Cam slow-mo and hitstop rather than realDt', () => {
      let nowMs = 50_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        expect(debug.getState().phase).toBe('simulating');

        // Trigger Collapse Cam (0.45x slow-mo + 30ms hitstop) with settled partial collapse (0.20)
        h.setNextStepOutput({
          collapseRatio: 0.2,
          projectilePoses: [],
          activeBodiesCount: 10,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [
            { position: { x: 0, y: 4, z: 0 }, material: 'brass', intensity: 1.0 },
            { position: { x: -1, y: 4, z: 0 }, material: 'limestone', intensity: 0.9 },
            { position: { x: 1, y: 4, z: 0 }, material: 'limestone', intensity: 0.9 },
          ],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.2);
        expect(h.gameLoop.getTimeScale()).toBe(COLLAPSE_CAM_TIMESCALE);
        expect(h.gameLoop.getHitstopRemaining()).toBe(DEFAULT_HITSTOP_SEC);

        // During active hitstop, even many real-time frames must advance 0 sim time -> never exits
        h.setNextStepOutput({ fractures: [] });
        for (let i = 0; i < 60; i++) {
          nowMs += 16.7;
          h.getLoopCallbacks().onRender(0.5, 0.05, 0.2);
        }
        expect(debug.getState().phase).toBe('simulating');

        // Clear hitstop and hold Collapse Cam at 0.45x slow-mo: 1.6s of realDt is only 0.72s of simDt
        // (plus subsequent ramp-up). After 2.5s realDt total under 0.45x (simDt = 1.125s < 2.2s),
        // turn must still be in 'simulating' instead of exiting at 2.2s real time!
        h.clearHitstop();
        h.gameLoop.setTimeScale(COLLAPSE_CAM_TIMESCALE);
        let simTime = 0.2;
        for (let i = 0; i < 50; i++) {
          // Keep Collapse Cam scale pinned to 0.45x to isolate slow-mo scaling
          h.gameLoop.setTimeScale(COLLAPSE_CAM_TIMESCALE);
          nowMs += 50;
          simTime += 0.05 * COLLAPSE_CAM_TIMESCALE;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        // 50 * 0.05 = 2.5s realDt, but only 1.125s physics sim time (< 2.2s threshold)
        expect(debug.getState().phase).toBe('simulating');

        // Once normal 1.0x physics sim time accumulates past 2.2s with quiet collapse -> exits cleanly
        h.gameLoop.setTimeScale(1.0);
        for (let i = 0; i < 30; i++) {
          nowMs += 50;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        expect(debug.getState().phase).toBe('aiming');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('keeps simulating while a struck structure is actively toppling above sea level (both mid-stage and final shot) until blocks cross the collapse datum', () => {
      let nowMs = 60_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        h.sceneManager.isSoftwareProfileActive = vi.fn(() => true);
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        const dynamicBlockId = CAMPAIGN_STAGES[0]!.blocks.find((b) => !b.isStaticFoundation)!.id;

        // 1. Mid-stage shot (shotsRemaining > 0): Watchtower keystone hit -> activeBodiesCount=15, collapseRatio=0.0
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        expect(debug.getState().phase).toBe('simulating');
        expect(debug.getState().shotsRemaining).toBeGreaterThan(0);

        h.setNextStepOutput({
          poses: [
            {
              id: dynamicBlockId,
              position: { x: 0.4, y: 6.2, z: 0 },
              rotation: { x: 0, y: 0, z: 0.15, w: 0.988 },
              linearSpeed: 0.85,
              submergedRatio: 0,
              sleeping: false,
              fractured: true,
            },
          ],
          projectilePoses: [],
          activeBodiesCount: 15,
          allSettled: false,
          collapseRatio: 0.0,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });

        // Simulate 5.0s wall time / 2.5s sim time of mid-air leaning (past both 2.2s sim and 4.5s wall!)
        let simTime = 0.5;
        for (let i = 0; i < 50; i++) {
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 100;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        expect(debug.getState().phase).toBe('simulating');

        // Falling blocks finally cross collapse datum and reach victory
        h.setNextStepOutput({
          poses: [
            {
              id: dynamicBlockId,
              position: { x: 2.5, y: -1.2, z: 0 },
              rotation: { x: 0, y: 0, z: 0.7, w: 0.714 },
              linearSpeed: 3.2,
              submergedRatio: 0.9,
              sleeping: false,
              fractured: true,
            },
          ],
          collapseRatio: 0.96,
          activeBodiesCount: 15,
          allSettled: false,
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
        nowMs += 100;
        simTime += 0.05;
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('victory');

        // 2. Final shot (shotsRemaining === 0): active toppling at collapseRatio=0.0 must NOT prematurely declare 'defeat'
        debug.loadStage(0);
        while (debug.getState().shotsRemaining > 1) {
          h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.5 }));
          h.setNextStepOutput({
            poses: [],
            projectilePoses: [],
            activeBodiesCount: 0,
            allSettled: true,
            collapseRatio: 0,
          });
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 50;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
          expect(debug.getState().phase).toBe('aiming');
        }

        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.8 }));
        expect(debug.getState().shotsRemaining).toBe(0);
        expect(debug.getState().phase).toBe('simulating');

        h.setNextStepOutput({
          poses: [],
          projectilePoses: [],
          activeBodiesCount: 12,
          allSettled: false,
          collapseRatio: 0.0,
        });
        // Past 4.0s sim AND 6.5s wall (the collapseQuiet defeat thresholds) while still < 7.5s / 10.5s hard cap
        for (let i = 0; i < 90; i++) {
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 80; // 7.2s wall time
          simTime += 0.05; // 4.5s sim time
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        expect(debug.getState().phase).toBe('simulating');

        // Late plunge reaches victory instead of bogus defeat
        h.setNextStepOutput({ collapseRatio: 0.96, allSettled: false });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
        nowMs += 50;
        simTime += 0.05;
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('victory');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('still exits promptly on wide ocean misses and post-collapse bobbing buoyant debris', () => {
      let nowMs = 70_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        const dynamicBlockId = CAMPAIGN_STAGES[0]!.blocks.find((b) => !b.isStaticFoundation)!.id;

        // 1. Wide ocean miss (activeBodiesCount === 0, allSettled === true) exits immediately
        h.getInputCallbacks().onLaunch?.(makeAim({ aimX: -0.95, power: 0.5 }));
        h.setNextStepOutput({
          poses: [],
          projectilePoses: [],
          activeBodiesCount: 0,
          allSettled: true,
          collapseRatio: 0,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.5);
        nowMs += 16.7;
        h.getLoopCallbacks().onRender(0.5, FIXED_DT, 0.52);
        expect(debug.getState().phase).toBe('aiming');

        // 2. Post-collapse bobbing buoyant debris (collapseRatio >= 0.05, submergedRatio >= 0.25, allSettled === false)
        // still exits cleanly via collapseQuiet at ~2.2s sim time without stalling
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.72 }));
        h.setNextStepOutput({
          poses: [
            {
              id: dynamicBlockId,
              position: { x: 4.0, y: -0.2, z: 2.0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              linearSpeed: 0.9,
              submergedRatio: 0.65, // bobbing in water, NOT above-water toppling
              sleeping: false,
              fractured: true,
            },
          ],
          projectilePoses: [],
          activeBodiesCount: 5,
          allSettled: false,
          collapseRatio: 0.18,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 1.0);

        let simTime = 1.0;
        for (let i = 0; i < 46; i++) {
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 50;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        // 46 * 0.05 = 2.3s sim time >= 2.2s -> exited promptly despite bobbing submerged timber
        expect(debug.getState().phase).toBe('aiming');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('still enforces hard safety ceilings if active above-water bodies jitter forever without settling', () => {
      let nowMs = 80_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        const dynamicBlockId = CAMPAIGN_STAGES[0]!.blocks.find((b) => !b.isStaticFoundation)!.id;

        // 1. Mid-stage shot hard ceiling (6.5s sim time)
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.75 }));
        h.setNextStepOutput({
          poses: [
            {
              id: dynamicBlockId,
              position: { x: 0, y: 5, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              linearSpeed: 0.5,
              submergedRatio: 0,
              sleeping: false,
              fractured: false,
            },
          ],
          projectilePoses: [],
          activeBodiesCount: 8,
          allSettled: false,
          collapseRatio: 0,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });

        let simTime = 0;
        for (let i = 0; i < 135; i++) {
          // 135 * 0.05 = 6.75s sim time >= 6.5s hard ceiling
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 50;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        expect(debug.getState().phase).toBe('aiming');

        // 2. Final shot hard wall-clock ceiling (10.5s wall time with slow software-rendered frames)
        while (debug.getState().shotsRemaining > 1) {
          h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.5 }));
          h.setNextStepOutput({
            poses: [],
            projectilePoses: [],
            activeBodiesCount: 0,
            allSettled: true,
            collapseRatio: 0,
          });
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 50;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }

        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.75 }));
        expect(debug.getState().shotsRemaining).toBe(0);
        h.setNextStepOutput({
          poses: [],
          projectilePoses: [],
          activeBodiesCount: 8,
          allSettled: false,
          collapseRatio: 0,
        });

        for (let i = 0; i < 55; i++) {
          // 55 * 200ms = 11.0s wall time >= 10.5s, 55 * 0.05 = 2.75s sim >= 2.0s
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 200;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        expect(debug.getState().phase).toBe('defeat');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('keeps low-FPS (5 FPS) active pre-collapse topple simulating past 9.0s/10.5s into victory while still enforcing 22.0s/26.0s bounded ceilings', () => {
      let nowMs = 90_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        h.sceneManager.isSoftwareProfileActive = vi.fn(() => true);
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        const dynamicBlockId = CAMPAIGN_STAGES[0]!.blocks.find((b) => !b.isStaticFoundation)!.id;
        const activeToppleStep = {
          poses: [
            {
              id: dynamicBlockId,
              position: { x: 0.5, y: 5.5, z: -0.6 },
              rotation: { x: 0.12, y: 0, z: 0.1, w: 0.987 },
              linearSpeed: 0.9,
              submergedRatio: 0,
              sleeping: false,
              fractured: true,
            },
          ],
          projectilePoses: [],
          activeBodiesCount: 15,
          allSettled: false,
          collapseRatio: 0.0,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        };

        // 1. Mid-stage shot at 5 FPS (200ms wall / 0.05s sim per frame): stays simulating past 9.0s & 14.0s wall, then wins on 0.96
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        expect(debug.getState().shotsRemaining).toBeGreaterThan(0);
        h.setNextStepOutput(activeToppleStep);

        let simTime = 0;
        for (let i = 0; i < 72; i++) {
          // 72 * 200ms = 14.4s wall (> 9.0s), 72 * 0.05 = 3.6s sim (< 6.5s)
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 200;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        expect(debug.getState().phase).toBe('simulating');

        h.setNextStepOutput({
          ...activeToppleStep,
          collapseRatio: 0.96,
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
        nowMs += 200;
        simTime += 0.05;
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('victory');

        // 2. Mid-stage bounded 22.0s absolute ceiling if active topple never crosses collapse datum
        debug.loadStage(0);
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        h.setNextStepOutput(activeToppleStep);
        for (let i = 0; i < 112; i++) {
          // 112 * 200ms = 22.4s wall (>= 22.0s), 112 * 0.05 = 5.6s sim (< 6.5s)
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 200;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        expect(debug.getState().phase).toBe('aiming');

        // 3. Final shot at 5 FPS: stays simulating past 10.5s & 15.0s wall (no bogus defeat), then wins on 0.96
        debug.loadStage(0);
        while (debug.getState().shotsRemaining > 1) {
          h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.5 }));
          h.setNextStepOutput({
            poses: [],
            projectilePoses: [],
            activeBodiesCount: 0,
            allSettled: true,
            collapseRatio: 0,
          });
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 50;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        expect(debug.getState().shotsRemaining).toBe(0);
        h.setNextStepOutput(activeToppleStep);

        for (let i = 0; i < 76; i++) {
          // 76 * 200ms = 15.2s wall (> 10.5s), 76 * 0.05 = 3.8s sim (< 7.5s)
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 200;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        expect(debug.getState().phase).toBe('simulating');

        h.setNextStepOutput({
          ...activeToppleStep,
          collapseRatio: 0.96,
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
        nowMs += 200;
        simTime += 0.05;
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('victory');

        // 4. Final shot bounded 26.0s absolute ceiling if active topple never crosses collapse datum
        debug.loadStage(0);
        while (debug.getState().shotsRemaining > 1) {
          h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.5 }));
          h.setNextStepOutput({
            poses: [],
            projectilePoses: [],
            activeBodiesCount: 0,
            allSettled: true,
            collapseRatio: 0,
          });
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 50;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        expect(debug.getState().shotsRemaining).toBe(0);
        h.setNextStepOutput(activeToppleStep);

        for (let i = 0; i < 132; i++) {
          // 132 * 200ms = 26.4s wall (>= 26.0s), 132 * 0.05 = 6.6s sim (< 7.5s)
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 200;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        expect(debug.getState().phase).toBe('defeat');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('requires scaled shotSimElapsedSec >= 1.5s before exiting at wallElapsedSec >= 9.0s during Collapse Cam slow-mo', () => {
      let nowMs = 110_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        h.sceneManager.isSoftwareProfileActive = vi.fn(() => true);
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        h.setNextStepOutput({
          poses: [],
          projectilePoses: [],
          activeBodiesCount: 15,
          allSettled: false,
          collapseRatio: 0.0,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });

        // Pin 0.45x slow-mo at low FPS: 32 frames * 300ms = 9.6s wall, frameElapsed = 1.6s >= 1.5s,
        // but scaled shotSimElapsedSec = 32 * 0.05 * 0.45 = 0.72s < 1.5s -> must stay 'simulating'
        let simTime = 0;
        for (let i = 0; i < 32; i++) {
          h.gameLoop.setTimeScale(COLLAPSE_CAM_TIMESCALE);
          h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
          nowMs += 300;
          simTime += 0.05 * COLLAPSE_CAM_TIMESCALE;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        }
        expect(debug.getState().phase).toBe('simulating');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('uses shorter Collapse Cam duration (0.25s) and faster ramp (3.6/s) on software profile while preserving 1.65s / 1.8/s hardware pacing', () => {
      const burstOutput = {
        collapseRatio: 0.25,
        projectilePoses: [],
        activeBodiesCount: 10,
        allSettled: false,
        impacts: [],
        splashes: [],
        fractures: [
          { position: { x: 0, y: 4, z: 0 }, material: 'brass' as const, intensity: 1.0 },
          { position: { x: -1, y: 4, z: 0 }, material: 'limestone' as const, intensity: 0.95 },
          { position: { x: 1, y: 4, z: 0 }, material: 'limestone' as const, intensity: 0.95 },
        ],
        explosions: [],
      };

      // Software profile: triggers Collapse Cam, exits slow-mo hold after 0.25s realDt, ramps at 3.6/s
      const sw = createControllerHarness();
      sw.sceneManager.isSoftwareProfileActive = vi.fn(() => true);
      sw.controller.getDebugApi().loadStage(0);
      sw.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
      sw.setNextStepOutput(burstOutput);
      sw.getLoopCallbacks().onFixedStep(FIXED_DT, 0.2);
      expect(sw.gameLoop.getTimeScale()).toBe(COLLAPSE_CAM_TIMESCALE);
      expect(sw.cameraRig.setCollapseCam).toHaveBeenCalledWith(true, expect.any(Object));
      sw.clearHitstop();

      // Advance 0.25s realDt (5 * 0.05s) -> Collapse Cam deactivates and starts ramping at 3.6/s
      let swSim = 0.2;
      for (let i = 0; i < 5; i++) {
        swSim += 0.05 * sw.gameLoop.getTimeScale();
        sw.getLoopCallbacks().onRender(0.5, 0.05, swSim);
      }
      expect(sw.cameraRig.setCollapseCam).toHaveBeenLastCalledWith(false);
      // On the 5th frame (after deactivation), timeScale ramps by 0.05 * 3.6 = 0.18 -> 0.63
      expect(sw.gameLoop.getTimeScale()).toBeCloseTo(COLLAPSE_CAM_TIMESCALE + 0.05 * 3.6, 5);
      // 3 more frames (0.15s * 3.6 = 0.54) reaches full 1.0
      for (let i = 0; i < 3; i++) {
        swSim += 0.05 * sw.gameLoop.getTimeScale();
        sw.getLoopCallbacks().onRender(0.5, 0.05, swSim);
      }
      expect(sw.gameLoop.getTimeScale()).toBe(1.0);

      // Hardware profile: preserves full 1.65s slow-mo hold and 1.8/s ramp untouched
      const hw = createControllerHarness();
      hw.sceneManager.isSoftwareProfileActive = vi.fn(() => false);
      hw.controller.getDebugApi().loadStage(0);
      hw.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
      hw.setNextStepOutput(burstOutput);
      hw.getLoopCallbacks().onFixedStep(FIXED_DT, 0.2);
      expect(hw.gameLoop.getTimeScale()).toBe(COLLAPSE_CAM_TIMESCALE);
      hw.clearHitstop();

      // After 0.50s realDt (10 * 0.05s < 1.65s), hardware Collapse Cam is STILL active at 0.45x
      let hwSim = 0.2;
      for (let i = 0; i < 10; i++) {
        hwSim += 0.05 * hw.gameLoop.getTimeScale();
        hw.getLoopCallbacks().onRender(0.5, 0.05, hwSim);
      }
      expect(hw.gameLoop.getTimeScale()).toBe(COLLAPSE_CAM_TIMESCALE);

      // Complete 1.65s total (23 more frames of 0.05s = 1.15s) -> deactivates and ramps by 0.05 * 1.8 = 0.09
      for (let i = 0; i < 23; i++) {
        hwSim += 0.05 * hw.gameLoop.getTimeScale();
        hw.getLoopCallbacks().onRender(0.5, 0.05, hwSim);
      }
      expect(hw.cameraRig.setCollapseCam).toHaveBeenLastCalledWith(false);
      expect(hw.gameLoop.getTimeScale()).toBeCloseTo(COLLAPSE_CAM_TIMESCALE + 0.05 * 1.8, 5);
    });

    it('finalizes victory promptly on software profile at 5 FPS (<= 4 frames / <= 0.8s wall) when collapseRatio is 0.82 and not yet settled', () => {
      let nowMs = 120_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        h.sceneManager.isSoftwareProfileActive = vi.fn(() => true);
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        expect(debug.getState().phase).toBe('simulating');

        h.setNextStepOutput({
          collapseRatio: 0.82,
          projectilePoses: [],
          activeBodiesCount: 12,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.5);

        const startWallMs = nowMs;
        let simTime = 0.5;
        let framesToVictory = -1;
        let wallMsToVictory = -1;

        for (let f = 1; f <= 4; f++) {
          nowMs += 200;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
          if (f === 1) {
            expect(debug.getState().phase).toBe('simulating');
          }
          if (framesToVictory < 0 && debug.getState().phase === 'victory') {
            framesToVictory = f;
            wallMsToVictory = nowMs - startWallMs;
          }
        }

        expect(debug.getState().phase).toBe('victory');
        expect(framesToVictory).toBeGreaterThanOrEqual(2);
        expect(framesToVictory).toBeLessThanOrEqual(4);
        expect(wallMsToVictory).toBeLessThanOrEqual(800);
        expect(h.audio.playVictory).toHaveBeenCalledTimes(1);
        expect(h.progression.getStageRecord(0)?.stars).toBeGreaterThanOrEqual(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('preserves full 1.0s cinematic victory grace on hardware profile at 60 FPS for collapseRatio 0.82', () => {
      let nowMs = 130_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        h.sceneManager.isSoftwareProfileActive = vi.fn(() => false);
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        expect(debug.getState().phase).toBe('simulating');

        h.setNextStepOutput({
          collapseRatio: 0.82,
          projectilePoses: [],
          activeBodiesCount: 10,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.5);

        // Initial render on the same tick starts grace at nowMs = 130_000
        let simTime = 0.5;
        h.getLoopCallbacks().onRender(0.5, 1 / 60, simTime);
        expect(debug.getState().phase).toBe('simulating');

        const stepDt = 1 / 60;
        const stepWallMs = 16.67;
        for (let frame = 1; frame <= 61; frame++) {
          nowMs += stepWallMs;
          simTime += stepDt;
          h.getLoopCallbacks().onRender(0.5, stepDt, simTime);
          if (frame === 12 || frame === 30 || frame === 54) {
            expect(debug.getState().phase).toBe('simulating');
          }
        }

        expect(debug.getState().phase).toBe('victory');
        expect(h.audio.playVictory).toHaveBeenCalledTimes(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('completes hardware 1.0s victory grace in wall-clock time at 5 FPS while excluding document.hidden and webglcontextlost pauses and resetting on rebound', () => {
      let nowMs = 140_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        h.sceneManager.isSoftwareProfileActive = vi.fn(() => false);
        const debug = h.controller.getDebugApi();
        debug.loadStage(0);

        // Part A: Simulating phase at 5 FPS with document.hidden + overlapping webglcontextlost pauses
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        expect(debug.getState().phase).toBe('simulating');

        h.setNextStepOutput({
          collapseRatio: 0.82,
          projectilePoses: [],
          activeBodiesCount: 12,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        let simTime = 0.5;
        h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('simulating');

        // Advance 2 frames -> 400ms active wall, 0.10s realDt
        for (let i = 0; i < 2; i++) {
          nowMs += 200;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
          expect(debug.getState().phase).toBe('simulating');
        }

        // Pause 1 (document.hidden for +10s)
        h.getLoopCallbacks().onVisibilityChange?.(true);
        nowMs += 10_000;
        h.getLoopCallbacks().onVisibilityChange?.(false);

        // 1 frame -> 600ms active wall, 10.6s raw wall
        nowMs += 200;
        simTime += 0.05;
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('simulating');

        // Pause 2 (overlapping document.hidden + webglcontextlost for +9s)
        h.getLoopCallbacks().onVisibilityChange?.(true);
        nowMs += 3_000;
        h.controller.handleContextLost();
        nowMs += 3_000;
        h.getLoopCallbacks().onVisibilityChange?.(false);
        nowMs += 3_000;
        h.controller.handleContextRestored();

        // 1 frame -> 800ms active wall, 19.8s raw wall
        nowMs += 200;
        simTime += 0.05;
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('simulating');

        // 1 more frame -> 1000ms active wall (only 0.25s clamped realDt, NOT 4.0s / 20 frames!)
        nowMs += 200;
        simTime += 0.05;
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('victory');

        // Part B: Late-cascading aiming phase (shotWallStartMs === null) pause exclusion & rebound reset
        debug.loadStage(0);
        expect(debug.getState().phase).toBe('aiming');

        h.setNextStepOutput({
          collapseRatio: 0.82,
          projectilePoses: [],
          activeBodiesCount: 12,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        simTime = 1.0;
        h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('aiming');

        // Advance 3 frames -> 600ms active wall
        for (let i = 0; i < 3; i++) {
          nowMs += 200;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
          expect(debug.getState().phase).toBe('aiming');
        }

        // Pause in aiming phase for +5s -> must NOT advance victory grace
        h.getLoopCallbacks().onVisibilityChange?.(true);
        nowMs += 5_000;
        h.getLoopCallbacks().onVisibilityChange?.(false);

        // 1 frame -> 800ms active wall
        nowMs += 200;
        simTime += 0.05;
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('aiming');

        // Rebound below threshold (0.82 -> 0.72) resets both victoryGraceSec and victoryGraceStartWallMs
        h.setNextStepOutput({
          collapseRatio: 0.72,
          projectilePoses: [],
          activeBodiesCount: 12,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        nowMs += 200;
        simTime += 0.05;
        h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('aiming');

        // Re-enter threshold (0.72 -> 0.82) after +2s -> must start a fresh 1.0s grace window
        h.setNextStepOutput({
          collapseRatio: 0.82,
          projectilePoses: [],
          activeBodiesCount: 12,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        nowMs += 2_000;
        simTime += 0.05;
        h.getLoopCallbacks().onFixedStep(FIXED_DT, simTime);
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('aiming');

        // Advance 4 frames (800ms) -> still aiming; 5th frame (1000ms) -> victory
        for (let i = 0; i < 4; i++) {
          nowMs += 200;
          simTime += 0.05;
          h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
          expect(debug.getState().phase).toBe('aiming');
        }
        nowMs += 200;
        simTime += 0.05;
        h.getLoopCallbacks().onRender(0.5, 0.05, simTime);
        expect(debug.getState().phase).toBe('victory');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('T5-C2A-02: blocks aiming and Shot 2 launch during late-cascade victoryGrace in aiming phase (preserving 3 stars & 4600 pts), and cleanly re-enables aiming on rebound', () => {
      let nowMs = 200_000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
      try {
        const h = createControllerHarness();
        h.sceneManager.isSoftwareProfileActive = vi.fn(() => false);
        const debug = h.controller.getDebugApi();
        debug.loadStage(0); // Stage 1 Watchtower: parShots=1, shotBudget=4, collapseThreshold=0.80

        // Shot 1 settles into 'aiming' at collapseRatio = 0.78 (shotsUsed = 1)
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        expect(debug.getState().shotsUsed).toBe(1);
        h.setNextStepOutput({
          collapseRatio: 0.78,
          projectilePoses: [],
          activeBodiesCount: 0,
          allSettled: true,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.5);
        h.getLoopCallbacks().onRender(0.5, 0.05, 0.5);
        expect(debug.getState().phase).toBe('aiming');
        expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(true);

        // Late cascade pushes collapseRatio = 0.85 while still in 'aiming' (allSettled = false)
        h.setNextStepOutput({
          collapseRatio: 0.85,
          projectilePoses: [],
          activeBodiesCount: 6,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 0.6);
        expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(false);
        h.getLoopCallbacks().onRender(0.5, 0.05, 0.6);
        expect(debug.getState().phase).toBe('aiming');

        // Player releasing Shot 2 during victoryGrace must be blocked
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.82 }));
        expect(debug.getState().shotsUsed).toBe(1);
        expect(debug.getState().phase).toBe('aiming');

        // Complete 1.0s victoryGrace -> victory preserves 3 stars, score 4600, shotsUsed 1
        nowMs += 1_100;
        h.getLoopCallbacks().onRender(0.5, 0.05, 1.7);
        const finalState = debug.getState();
        expect(finalState.phase).toBe('victory');
        expect(finalState.shotsUsed).toBe(1);
        expect(finalState.stars).toBe(3);
        expect(finalState.score).toBe(4600);

        // Part B: Rebound 0.85 -> 0.72 during 'aiming' resets victoryGrace and re-enables aiming
        debug.loadStage(0);
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.78 }));
        h.setNextStepOutput({
          collapseRatio: 0.78,
          projectilePoses: [],
          activeBodiesCount: 0,
          allSettled: true,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 2.0);
        h.getLoopCallbacks().onRender(0.5, 0.05, 2.0);
        expect(debug.getState().phase).toBe('aiming');

        // Cross threshold -> disables aiming
        h.setNextStepOutput({
          collapseRatio: 0.85,
          projectilePoses: [],
          activeBodiesCount: 4,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 2.1);
        h.getLoopCallbacks().onRender(0.5, 0.05, 2.1);
        expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(false);

        // Rebound below threshold (0.85 -> 0.72) -> resets grace and re-enables aiming
        h.setNextStepOutput({
          collapseRatio: 0.72,
          projectilePoses: [],
          activeBodiesCount: 4,
          allSettled: false,
          impacts: [],
          splashes: [],
          fractures: [],
          explosions: [],
        });
        nowMs += 200;
        h.getLoopCallbacks().onFixedStep(FIXED_DT, 2.2);
        expect(h.input.setAimingEnabled).toHaveBeenLastCalledWith(true);
        h.getLoopCallbacks().onRender(0.5, 0.05, 2.2);

        // Follow-up shot now succeeds cleanly
        h.getInputCallbacks().onLaunch?.(makeAim({ power: 0.82 }));
        expect(debug.getState().shotsUsed).toBe(2);
        expect(debug.getState().phase).toBe('simulating');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('T5-C2B-01: subsequent canvas pointerdown after iOS Safari audio interruption invokes audio.unlock() and resumes AudioContext to running', () => {
      const listeners = new Map<string, Set<EventListener>>();
      const winListeners = new Map<string, Set<EventListener>>();
      const mockCanvas = {
        addEventListener: (type: string, fn: EventListener) => {
          let s = listeners.get(type);
          if (!s) {
            s = new Set();
            listeners.set(type, s);
          }
          s.add(fn);
        },
        removeEventListener: (type: string, fn: EventListener) => listeners.get(type)?.delete(fn),
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 402, bottom: 874, width: 402, height: 874 }),
        setPointerCapture: vi.fn(),
        hasPointerCapture: vi.fn(() => false),
        releasePointerCapture: vi.fn(),
      };

      const origWin = globalThis.window;
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          innerWidth: 402,
          innerHeight: 874,
          addEventListener: (type: string, fn: EventListener) => {
            let s = winListeners.get(type);
            if (!s) {
              s = new Set();
              winListeners.set(type, s);
            }
            s.add(fn);
          },
          removeEventListener: (type: string, fn: EventListener) => winListeners.get(type)?.delete(fn),
        },
      });

      const makeParam = () => ({
        value: 1,
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
        setTargetAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
      });
      const mockAudioCtx = {
        state: 'suspended' as AudioContextState,
        currentTime: 0,
        sampleRate: 44100,
        destination: {},
        resume: vi.fn(async () => {
          mockAudioCtx.state = 'running';
        }),
        suspend: vi.fn(async () => {
          mockAudioCtx.state = 'suspended';
        }),
        close: vi.fn(async () => {
          mockAudioCtx.state = 'closed';
        }),
        createGain: vi.fn(() => ({ gain: makeParam(), connect: vi.fn(), disconnect: vi.fn() })),
        createDynamicsCompressor: vi.fn(() => ({
          threshold: makeParam(),
          knee: makeParam(),
          ratio: makeParam(),
          attack: makeParam(),
          release: makeParam(),
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
        createBiquadFilter: vi.fn(() => ({
          type: 'lowpass',
          frequency: makeParam(),
          Q: makeParam(),
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
        createBuffer: vi.fn((_c: number, len: number, sr: number) => ({
          length: len,
          sampleRate: sr,
          numberOfChannels: 1,
          duration: len / sr,
          getChannelData: () => new Float32Array(len),
        })),
        createBufferSource: vi.fn(() => ({
          buffer: null,
          loop: false,
          onended: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        })),
        createOscillator: vi.fn(() => ({
          type: 'sine',
          frequency: makeParam(),
          onended: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        })),
      };

      const realAudio = new AudioEngine({
        createContext: () => mockAudioCtx as unknown as AudioContext,
      });
      const unlockSpy = vi.spyOn(realAudio, 'unlock');

      const base = createControllerHarness();
      const ctrl = new GameController({
        canvas: mockCanvas,
        sceneManager: base.sceneManager,
        cameraRig: base.cameraRig,
        ocean: base.ocean,
        vfx: base.vfx,
        materials: base.materials,
        physics: base.physics,
        audio: realAudio,
        progression: base.progression,
        initialViewport: { width: 402, height: 874, dpr: 2 },
        createHud: () => base.hud,
        createInput: (cbs: InputCallbacks) => {
          return new InputManager(mockCanvas as unknown as HTMLCanvasElement, cbs);
        },
        createGameLoop: () => base.gameLoop,
        createBlockBatch: () => ({
          root: new THREE.Group(),
          updateBlockTransform: vi.fn(),
          commitUpdates: vi.fn(),
          onContextLost: vi.fn(),
          onContextRestored: vi.fn(),
          dispose: vi.fn(),
        }),
      });

      try {
        const dispatchCanvas = (type: string, ev: Record<string, unknown>) => {
          for (const fn of Array.from(listeners.get(type) ?? [])) {
            fn(ev as unknown as Event);
          }
        };

        // 1st canvas touch unlocks audio to running
        dispatchCanvas('pointerdown', {
          pointerId: 1,
          pointerType: 'touch',
          button: 0,
          clientX: 200,
          clientY: 700,
        });
        dispatchCanvas('pointerup', {
          pointerId: 1,
          pointerType: 'touch',
          button: 0,
          clientX: 200,
          clientY: 700,
        });
        expect(mockAudioCtx.state).toBe('running');
        expect(unlockSpy).toHaveBeenCalledTimes(1);

        // Simulate iOS Safari audio interruption (call/Siri/route change)
        mockAudioCtx.state = 'interrupted' as AudioContextState;
        mockAudioCtx.resume.mockClear();
        unlockSpy.mockClear();

        // Subsequent canvas touch must re-invoke audio.unlock() and resume to running
        dispatchCanvas('pointerdown', {
          pointerId: 2,
          pointerType: 'touch',
          button: 0,
          clientX: 200,
          clientY: 700,
        });
        expect(unlockSpy).toHaveBeenCalledTimes(1);
        expect(mockAudioCtx.resume).toHaveBeenCalledTimes(1);
        expect(mockAudioCtx.state).toBe('running');
      } finally {
        ctrl.dispose();
        realAudio.dispose();
        Object.defineProperty(globalThis, 'window', { configurable: true, value: origWin });
      }
    });

    it('T5-C3B-03: loadEndlessStage invokes pruneGeometryCache(200) at the safe zero-live-mesh boundary and bounds real geometryCache across 65 Endless Spire waves', () => {
      disposeGeometryCache();
      const mats = createMaterialSet();
      const callOrder: string[] = [];
      let liveBatches = 0;
      const base = createControllerHarness();
      const pruneSpy = vi.fn((maxEntries?: number) => {
        // Must strictly execute at zero-live-mesh boundary (after activeBlockBatch.dispose() and before createBlockBatch)
        expect(liveBatches).toBe(0);
        callOrder.push(`prune:${maxEntries}`);
        return pruneGeometryCache(maxEntries);
      });

      const ctrl = new GameController({
        canvas: {
          getBoundingClientRect: () => ({
            left: 0,
            top: 0,
            right: 402,
            bottom: 874,
            width: 402,
            height: 874,
          }),
        },
        sceneManager: base.sceneManager,
        cameraRig: base.cameraRig,
        ocean: base.ocean,
        vfx: base.vfx,
        materials: mats,
        physics: base.physics,
        audio: base.audio,
        progression: base.progression,
        initialViewport: { width: 402, height: 874, dpr: 2 },
        createHud: () => base.hud,
        createInput: () => base.input,
        createGameLoop: () => base.gameLoop,
        pruneGeometryCache: pruneSpy,
        createBlockBatch: (blocks, materialSet) => {
          callOrder.push('create');
          const batch = new BlockBatchRenderer(blocks, materialSet as MaterialSet);
          liveBatches++;
          const origDispose = batch.dispose.bind(batch);
          let batchDisposed = false;
          batch.dispose = () => {
            if (!batchDisposed) {
              batchDisposed = true;
              liveBatches--;
              callOrder.push('dispose');
            }
            origDispose();
          };
          return batch;
        },
      });

      try {
        for (let i = 0; i < 65; i++) {
          ctrl.loadEndlessStage(1337 + i, i + 1, 'aiming');
          expect(getGeometryCacheSize()).toBeLessThanOrEqual(230);
        }

        // Initial boot + 65 Endless loads = 66 stage switches, each invoking pruneGeometryCache(200)
        expect(pruneSpy).toHaveBeenCalledTimes(66);
        expect(pruneSpy).toHaveBeenLastCalledWith(200);
        // After the initial boot (prune -> create), every subsequent switch follows dispose -> prune:200 -> create
        expect(callOrder.slice(0, 5)).toEqual([
          'prune:200',
          'create',
          'dispose',
          'prune:200',
          'create',
        ]);

        // Active scene still has live InstancedMeshes for wave 65 with intact BufferAttributes
        let activeInstancedCount = 0;
        base.sceneManager.scene.traverse((obj) => {
          if (obj instanceof THREE.InstancedMesh) {
            activeInstancedCount++;
            expect(obj.geometry.getAttribute('position')?.count ?? 0).toBeGreaterThan(0);
          }
        });
        expect(activeInstancedCount).toBeGreaterThan(0);
      } finally {
        ctrl.dispose();
        base.controller.dispose();
        disposeGeometryCache();
      }
    });
  });
});
