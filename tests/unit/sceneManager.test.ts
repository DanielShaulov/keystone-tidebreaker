import * as THREE from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPHONE_18_PRO_HEIGHT, IPHONE_18_PRO_WIDTH, MAX_DPR } from '../../src/core/constants';

interface MockTargetRecord {
  generation: number;
  texture: THREE.Texture;
  dispose: ReturnType<typeof vi.fn>;
}

interface MockPmremRecord {
  generation: number;
  compileCubemapShader: ReturnType<typeof vi.fn>;
  compileEquirectangularShader: ReturnType<typeof vi.fn>;
  fromScene: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  targets: MockTargetRecord[];
}

interface MockComposerRecord {
  generation: number;
  options: Record<string, unknown>;
  addPass: ReturnType<typeof vi.fn>;
  setSize: ReturnType<typeof vi.fn>;
  render: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

const mockState = vi.hoisted(() => ({
  generation: 0,
  renderers: [] as Array<{
    setPixelRatio: ReturnType<typeof vi.fn>;
    setSize: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    info: { autoReset: boolean; reset: ReturnType<typeof vi.fn>; render: { calls: number; triangles: number } };
    shadowMap: { enabled: boolean; type: number; needsUpdate: boolean };
    toneMapping: number;
    outputColorSpace: string;
    capabilities: { isWebGL2: boolean };
  }>,
  pmrems: [] as MockPmremRecord[],
  composers: [] as MockComposerRecord[],
  bloomEffects: [] as Array<{
    luminanceMaterial: { threshold: number };
    intensity: number;
    dispose: ReturnType<typeof vi.fn>;
  }>,
  disposedAfterRestore: [] as string[],
  postRestorePhase: false,
}));

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>();

  class MockWebGLRenderer {
    public outputColorSpace = '';
    public toneMapping = 0;
    public toneMappingExposure = 1;
    public shadowMap = { enabled: false, type: 0, needsUpdate: false };
    public capabilities = { isWebGL2: true };
    public info = {
      autoReset: true,
      reset: vi.fn(),
      render: { calls: 24, triangles: 3200 },
    };
    public setPixelRatio = vi.fn();
    public setSize = vi.fn();
    public dispose = vi.fn();

    constructor() {
      mockState.renderers.push(this);
    }
  }

  class MockPMREMGenerator {
    public readonly generation = mockState.generation;
    public readonly targets: MockTargetRecord[] = [];
    public compileCubemapShader = vi.fn();
    public compileEquirectangularShader = vi.fn();
    public fromScene = vi.fn(() => {
      const gen = this.generation;
      const target: MockTargetRecord = {
        generation: gen,
        texture: new actual.Texture(),
        dispose: vi.fn(() => {
          if (mockState.postRestorePhase && gen < mockState.generation) {
            mockState.disposedAfterRestore.push(`envTarget@gen${gen}`);
          }
        }),
      };
      this.targets.push(target);
      return target;
    });
    public dispose = vi.fn(() => {
      if (mockState.postRestorePhase && this.generation < mockState.generation) {
        mockState.disposedAfterRestore.push(`pmrem@gen${this.generation}`);
      }
    });

    constructor() {
      mockState.pmrems.push(this);
    }
  }

  return {
    ...actual,
    WebGLRenderer: MockWebGLRenderer,
    PMREMGenerator: MockPMREMGenerator,
  };
});

vi.mock('postprocessing', () => {
  class MockEffectComposer {
    public readonly generation = mockState.generation;
    public readonly options: Record<string, unknown>;
    public addPass = vi.fn();
    public setSize = vi.fn();
    public render = vi.fn();
    public dispose = vi.fn(() => {
      if (mockState.postRestorePhase && this.generation < mockState.generation) {
        mockState.disposedAfterRestore.push(`composer@gen${this.generation}`);
      }
    });

    constructor(_renderer: unknown, options: Record<string, unknown> = {}) {
      this.options = options;
      mockState.composers.push(this);
    }
  }

  class MockRenderPass {
    public dispose = vi.fn();
  }

  class MockEffectPass {
    public dispose = vi.fn();
  }

  class MockBloomEffect {
    public luminanceMaterial = { threshold: 0.92 };
    public intensity = 0.58;
    public dispose = vi.fn();

    constructor(opts?: { luminanceThreshold?: number; intensity?: number }) {
      if (opts?.luminanceThreshold !== undefined) {
        this.luminanceMaterial.threshold = opts.luminanceThreshold;
      }
      if (opts?.intensity !== undefined) {
        this.intensity = opts.intensity;
      }
      mockState.bloomEffects.push(this);
    }
  }

  class MockToneMappingEffect {
    public dispose = vi.fn();
  }

  class MockVignetteEffect {
    public dispose = vi.fn();
  }

  return {
    EffectComposer: MockEffectComposer,
    RenderPass: MockRenderPass,
    EffectPass: MockEffectPass,
    BloomEffect: MockBloomEffect,
    ToneMappingEffect: MockToneMappingEffect,
    ToneMappingMode: { ACES_FILMIC: 7 },
    VignetteEffect: MockVignetteEffect,
  };
});

import { SceneManager } from '../../src/render/SceneManager';

function createMockCanvas() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    listeners,
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      const fn = typeof listener === 'function' ? listener : listener.handleEvent.bind(listener);
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (typeof listener === 'function') {
        listeners.get(type)?.delete(listener);
      }
    },
    dispatch(type: string, event: Event) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(event);
      }
    },
  };
}

describe('render/SceneManager', () => {
  beforeEach(() => {
    mockState.generation = 0;
    mockState.renderers.length = 0;
    mockState.pmrems.length = 0;
    mockState.composers.length = 0;
    mockState.bloomEffects.length = 0;
    mockState.disposedAfterRestore.length = 0;
    mockState.postRestorePhase = false;
  });

  it('initializes shadow camera projectionMatrix for (-22, 22, 28, -14, 2, 110) and enforces SOTA renderer settings', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window: unknown }).window = { devicePixelRatio: 3 };

    try {
      const canvas = createMockCanvas();
      const camera = new THREE.PerspectiveCamera(60, IPHONE_18_PRO_WIDTH / IPHONE_18_PRO_HEIGHT, 0.5, 450);

      const sm = new SceneManager({
        canvas: canvas as unknown as HTMLCanvasElement,
        camera,
        initialWidth: IPHONE_18_PRO_WIDTH,
        initialHeight: IPHONE_18_PRO_HEIGHT,
        initialMood: 'golden',
      });

      // Shadow frustum projectionMatrix MUST be updated in constructor (not stale default -5..5)
      const expectedShadowCam = new THREE.OrthographicCamera(-22, 22, 28, -14, 2, 110);
      expectedShadowCam.updateProjectionMatrix();
      const actualElems = sm.sunLight.shadow.camera.projectionMatrix.elements;
      const expectedElems = expectedShadowCam.projectionMatrix.elements;
      for (let i = 0; i < 16; i++) {
        expect(actualElems[i]).toBeCloseTo(expectedElems[i]!, 10);
      }

      // SOTA guardrails: capped DPR <= 2, PCFShadowMap, NoToneMapping, HalfFloatType composer, compileCubemapShader
      const renderer = mockState.renderers[0]!;
      expect(renderer.setPixelRatio).toHaveBeenCalledWith(MAX_DPR);
      expect(renderer.shadowMap.type).toBe(THREE.PCFShadowMap);
      expect(renderer.toneMapping).toBe(THREE.NoToneMapping);

      const composer = mockState.composers[0]!;
      expect(composer.options.frameBufferType).toBe(THREE.HalfFloatType);
      expect(composer.options.multisampling).toBe(0);

      const pmrem = mockState.pmrems[0]!;
      expect(pmrem.compileCubemapShader).toHaveBeenCalledTimes(1);
      expect(pmrem.compileEquirectangularShader).not.toHaveBeenCalled();

      // Mood switches must dispose previous PMREM target (no GPU texture leaks)
      sm.setLightingMood('emerald_noon');
      sm.setLightingMood('amber_dusk');
      expect(pmrem.targets).toHaveLength(3);
      expect(pmrem.targets[0]!.dispose).toHaveBeenCalledTimes(1);
      expect(pmrem.targets[1]!.dispose).toHaveBeenCalledTimes(1);
      expect(pmrem.targets[2]!.dispose).not.toHaveBeenCalled();

      // Invalid/zero resize calls must be ignored cleanly
      const setSizeCallsBefore = composer.setSize.mock.calls.length;
      sm.resize(0, 0);
      sm.resize(402, 0);
      sm.resize(-10, 500);
      sm.resize(Number.NaN, 874);
      expect(composer.setSize.mock.calls.length).toBe(setSizeCallsBefore);

      sm.dispose();
      // Idempotent second dispose
      sm.dispose();
      expect(canvas.listeners.get('webglcontextlost')?.size ?? 0).toBe(0);
      expect(canvas.listeners.get('webglcontextrestored')?.size ?? 0).toBe(0);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('detaches pre-loss GPU resources on webglcontextlost and rebuilds cleanly on webglcontextrestored without post-restore stale deletes', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window: unknown }).window = { devicePixelRatio: 3 };

    try {
      const canvas = createMockCanvas();
      const camera = new THREE.PerspectiveCamera(60, IPHONE_18_PRO_WIDTH / IPHONE_18_PRO_HEIGHT, 0.5, 450);
      const onContextLost = vi.fn();
      const onContextRestored = vi.fn();

      const sm = new SceneManager({
        canvas: canvas as unknown as HTMLCanvasElement,
        camera,
        initialWidth: IPHONE_18_PRO_WIDTH,
        initialHeight: IPHONE_18_PRO_HEIGHT,
        initialMood: 'golden',
        onContextLost,
        onContextRestored,
      });

      // Add a user mesh with geometry/material/texture so scene detachment is exercised
      const userGeo = new THREE.BoxGeometry(1, 1, 1);
      const userTex = new THREE.Texture();
      const userMat = new THREE.MeshStandardMaterial({ map: userTex });
      const geoDisposeSpy = vi.spyOn(userGeo, 'dispose');
      const matDisposeSpy = vi.spyOn(userMat, 'dispose');
      const texDisposeSpy = vi.spyOn(userTex, 'dispose');
      sm.scene.add(new THREE.Mesh(userGeo, userMat));

      const gen0Composer = mockState.composers[0]!;
      const gen0Pmrem = mockState.pmrems[0]!;
      const gen0Target = gen0Pmrem.targets[0]!;

      // 1. Trigger webglcontextlost
      const lostEvent = new Event('webglcontextlost', { cancelable: true });
      canvas.dispatch('webglcontextlost', lostEvent);

      expect(lostEvent.defaultPrevented).toBe(true);
      expect(sm.isContextLost()).toBe(true);
      expect(onContextLost).toHaveBeenCalledTimes(1);

      // Pre-loss GPU handles must be detached DURING context loss (while gl.delete* is a safe no-op)
      expect(gen0Composer.dispose).toHaveBeenCalledTimes(1);
      expect(gen0Pmrem.dispose).toHaveBeenCalledTimes(1);
      expect(gen0Target.dispose).toHaveBeenCalledTimes(1);
      expect(geoDisposeSpy).toHaveBeenCalledTimes(1);
      expect(matDisposeSpy).toHaveBeenCalledTimes(1);
      expect(texDisposeSpy).toHaveBeenCalledTimes(1);

      // Render and mood calls while lost must be safe no-ops on GPU
      sm.render(1 / 60);
      expect(gen0Composer.render).not.toHaveBeenCalled();
      sm.setLightingMood('storm_break');
      expect(gen0Pmrem.fromScene).toHaveBeenCalledTimes(1);

      // 2. Simulate restored context (new GL generation)
      mockState.generation = 1;
      mockState.postRestorePhase = true;
      canvas.dispatch('webglcontextrestored', new Event('webglcontextrestored'));

      expect(sm.isContextLost()).toBe(false);
      expect(onContextRestored).toHaveBeenCalledTimes(1);
      expect(mockState.composers).toHaveLength(2);
      expect(mockState.pmrems).toHaveLength(2);

      const gen1Composer = mockState.composers[1]!;
      const gen1Pmrem = mockState.pmrems[1]!;
      expect(gen1Composer.options.frameBufferType).toBe(THREE.HalfFloatType);
      expect(gen1Pmrem.compileCubemapShader).toHaveBeenCalledTimes(1);
      expect(gen1Pmrem.compileEquirectangularShader).not.toHaveBeenCalled();
      expect(gen1Pmrem.fromScene).toHaveBeenCalledTimes(1);
      expect(mockState.renderers[0]!.shadowMap.needsUpdate).toBe(true);
      // Mood queued while lost must be applied to rebuilt bloom effect
      expect(mockState.bloomEffects[1]!.luminanceMaterial.threshold).toBe(0.9);
      expect(mockState.bloomEffects[1]!.intensity).toBe(0.52);

      // Render & switch mood post-restore, then dispose
      sm.render(1 / 60);
      expect(gen1Composer.render).toHaveBeenCalledTimes(1);
      expect(sm.getRenderStats()).toEqual({ drawCalls: 24, triangles: 3200, isWebGL2: true });
      sm.setLightingMood('golden');
      sm.dispose();

      // ZERO pre-loss GPU resources may ever be disposed after context restoration
      expect(mockState.disposedAfterRestore).toEqual([]);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
