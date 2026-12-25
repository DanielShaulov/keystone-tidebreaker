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
import {
  InputManager,
  type InputCallbacks,
  type SlingshotAimState,
} from '../../src/input/InputManager';
import { generateEndlessStage } from '../../src/levels/EndlessGenerator';
import { ProgressionStore, type StorageLike } from '../../src/levels/ProgressionStore';
import { CAMPAIGN_STAGES } from '../../src/levels/stages';
import { CameraRig } from '../../src/render/CameraRig';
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
      const onAimStart = vi.fn();
      const onLaunch = vi.fn();
      const onMuteKey = vi.fn();
      const onEscapeKey = vi.fn();

      try {
        const input = new InputManager(mockCanvas as unknown as HTMLCanvasElement, {
          onOrbitDelta,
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
        expect(onAimStart).not.toHaveBeenCalled();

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
  });
});
