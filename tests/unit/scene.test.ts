import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_SHADOW_MAP_SIZE,
  IPHONE_18_PRO_HEIGHT,
  IPHONE_18_PRO_WIDTH,
  MAX_DPR,
} from '../../src/core/constants';

interface MockWebGL2Context {
  RENDERER: number;
  SYNC_GPU_COMMANDS_COMPLETE: number;
  SYNC_STATUS: number;
  SIGNALED: number;
  UNSIGNALED: number;
  getParameter: ReturnType<typeof vi.fn>;
  getExtension: ReturnType<typeof vi.fn>;
  fenceSync: ReturnType<typeof vi.fn>;
  getSyncParameter: ReturnType<typeof vi.fn>;
  deleteSync: ReturnType<typeof vi.fn>;
  flush: ReturnType<typeof vi.fn>;
}

const mockEnv = vi.hoisted(() => ({
  rendererString: 'Apple GPU',
  unmaskedRendererString: 'Apple GPU',
  syncStatus: 0x9118, // UNSIGNALED
  renderers: [] as Array<{
    pixelRatio: number;
    setPixelRatio: ReturnType<typeof vi.fn>;
    getPixelRatio: ReturnType<typeof vi.fn>;
    setSize: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    getContext: ReturnType<typeof vi.fn>;
    shadowMap: { enabled: boolean; type: number; needsUpdate: boolean };
    info: { autoReset: boolean; reset: ReturnType<typeof vi.fn>; render: { calls: number; triangles: number } };
    capabilities: { isWebGL2: boolean };
  }>,
  composers: [] as Array<{
    setSize: ReturnType<typeof vi.fn>;
    render: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  }>,
  gl: null as MockWebGL2Context | null,
}));

function createMockGl(): MockWebGL2Context {
  const UNMASKED_RENDERER_WEBGL = 0x9246;
  return {
    RENDERER: 0x1f01,
    SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
    SYNC_STATUS: 0x9114,
    SIGNALED: 0x9119,
    UNSIGNALED: 0x9118,
    getParameter: vi.fn((param: number) => {
      if (param === 0x1f01) return mockEnv.rendererString;
      if (param === UNMASKED_RENDERER_WEBGL) return mockEnv.unmaskedRendererString;
      return '';
    }),
    getExtension: vi.fn((name: string) =>
      name === 'WEBGL_debug_renderer_info' ? { UNMASKED_RENDERER_WEBGL } : null,
    ),
    fenceSync: vi.fn(() => ({ __sync: true })),
    getSyncParameter: vi.fn(() => mockEnv.syncStatus),
    deleteSync: vi.fn(),
    flush: vi.fn(),
  };
}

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
      render: { calls: 18, triangles: 2400 },
    };
    public pixelRatio = 1;
    public setPixelRatio = vi.fn((pr: number) => {
      this.pixelRatio = pr;
    });
    public getPixelRatio = vi.fn(() => this.pixelRatio);
    public setSize = vi.fn();
    public dispose = vi.fn();
    public getContext = vi.fn(() => mockEnv.gl);

    constructor() {
      mockEnv.renderers.push(this);
    }
  }

  class MockPMREMGenerator {
    public compileCubemapShader = vi.fn();
    public fromScene = vi.fn(() => ({
      texture: new actual.Texture(),
      dispose: vi.fn(),
    }));
    public dispose = vi.fn();
  }

  return {
    ...actual,
    WebGLRenderer: MockWebGLRenderer,
    PMREMGenerator: MockPMREMGenerator,
  };
});

vi.mock('postprocessing', () => {
  class MockEffectComposer {
    public addPass = vi.fn();
    public setSize = vi.fn();
    public render = vi.fn();
    public dispose = vi.fn();

    constructor() {
      mockEnv.composers.push(this);
    }
  }

  class MockPass {
    public dispose = vi.fn();
  }

  class MockBloomEffect {
    public luminanceMaterial = { threshold: 0.92 };
    public intensity = 0.58;
    public dispose = vi.fn();
  }

  return {
    EffectComposer: MockEffectComposer,
    RenderPass: MockPass,
    EffectPass: MockPass,
    BloomEffect: MockBloomEffect,
    ToneMappingEffect: MockPass,
    ToneMappingMode: { ACES_FILMIC: 7 },
    VignetteEffect: MockPass,
  };
});

import { SceneManager } from '../../src/render/SceneManager';

function createMockCanvas(): HTMLCanvasElement {
  return {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as HTMLCanvasElement;
}

describe('render/SceneManager adaptive software profile & CSS breachPulse stability', () => {
  let origWindow: unknown;

  beforeEach(() => {
    origWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window: unknown }).window = { devicePixelRatio: 3 };
    mockEnv.rendererString = 'Apple GPU';
    mockEnv.unmaskedRendererString = 'Apple GPU';
    mockEnv.syncStatus = 0x9118; // UNSIGNALED
    mockEnv.renderers.length = 0;
    mockEnv.composers.length = 0;
    mockEnv.gl = createMockGl();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    (globalThis as { window?: unknown }).window = origWindow;
  });

  it('caps software backing pixel budget to ~360k px while keeping hardware GPUs untouched at Math.min(dpr, 2)', () => {
    // 1. Hardware GPU (iPhone 18 Pro / Apple GPU @ 3x DPR) stays 100% untouched
    const hwCamera = new THREE.PerspectiveCamera(60, IPHONE_18_PRO_WIDTH / IPHONE_18_PRO_HEIGHT, 0.5, 450);
    const hwScene = new SceneManager({
      canvas: createMockCanvas(),
      camera: hwCamera,
      initialWidth: IPHONE_18_PRO_WIDTH,
      initialHeight: IPHONE_18_PRO_HEIGHT,
    });

    expect(hwScene.isSoftwareProfileActive()).toBe(false);
    expect(hwScene.getPixelRatio()).toBe(MAX_DPR);

    hwScene.resize(1280, 720);
    expect(hwScene.getPixelRatio()).toBe(MAX_DPR);
    expect(hwScene.isGpuBusy()).toBe(false);
    hwScene.dispose();

    // 2. Software rasterizer (SwiftShader) enforces ~360k px budget clamped to [0.5, 1]
    mockEnv.rendererString = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))';
    mockEnv.unmaskedRendererString = 'Google SwiftShader';

    const swCamera = new THREE.PerspectiveCamera(60, IPHONE_18_PRO_WIDTH / IPHONE_18_PRO_HEIGHT, 0.5, 450);
    const swScene = new SceneManager({
      canvas: createMockCanvas(),
      camera: swCamera,
      initialWidth: IPHONE_18_PRO_WIDTH,
      initialHeight: IPHONE_18_PRO_HEIGHT,
    });

    expect(swScene.isSoftwareProfileActive()).toBe(true);
    // 402 * 874 = 351,348 <= 360,000 -> exact 1.0
    expect(swScene.getPixelRatio()).toBe(1);

    // Desktop 1280 * 720 = 921,600 -> sqrt(360_000 / 921_600) = 0.625 (800x450 = 360k px)
    swScene.resize(1280, 720);
    expect(swScene.getPixelRatio()).toBeCloseTo(0.625, 6);
    expect(Math.round(1280 * swScene.getPixelRatio())).toBe(800);
    expect(Math.round(720 * swScene.getPixelRatio())).toBe(450);
    const swComposer = mockEnv.composers[mockEnv.composers.length - 1]!;
    expect(swComposer.setSize).toHaveBeenLastCalledWith(1280, 720, false);

    // Ultra-wide 2560 * 1440 = 3,686,400 -> clamped at minimum 0.5
    swScene.resize(2560, 1440);
    expect(swScene.getPixelRatio()).toBe(0.5);

    // Transition back to portrait 402 * 874 restores exact 1.0
    swScene.resize(IPHONE_18_PRO_WIDTH, IPHONE_18_PRO_HEIGHT);
    expect(swScene.getPixelRatio()).toBe(1);

    swScene.dispose();
  });

  it('keeps isGpuBusy() active across 2000ms and 10000ms SwiftShader compiles and only expires fence past 15000ms', () => {
    mockEnv.rendererString = 'Google SwiftShader';
    mockEnv.unmaskedRendererString = 'Google SwiftShader';

    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const camera = new THREE.PerspectiveCamera(60, 402 / 874, 0.5, 450);
    const sm = new SceneManager({
      canvas: createMockCanvas(),
      camera,
      initialWidth: 402,
      initialHeight: 874,
    });
    const gl = mockEnv.gl!;

    // Render submits a WebGL2 fenceSync at t=1000ms
    mockEnv.syncStatus = gl.UNSIGNALED;
    sm.render(1 / 60);
    expect(gl.fenceSync).toHaveBeenCalledTimes(1);

    // Still busy at +2000ms and +10000ms without prematurely deleting the sync fence
    nowMs = 3000;
    expect(sm.isGpuBusy()).toBe(true);
    expect(gl.deleteSync).not.toHaveBeenCalled();

    nowMs = 11_000;
    expect(sm.isGpuBusy()).toBe(true);
    expect(gl.deleteSync).not.toHaveBeenCalled();

    // Still busy at exact +15000ms boundary
    nowMs = 16_000;
    expect(sm.isGpuBusy()).toBe(true);
    expect(gl.deleteSync).not.toHaveBeenCalled();

    // Past 15000ms fallback timeout -> deletes sync fence and unblocks rendering
    nowMs = 16_001;
    expect(sm.isGpuBusy()).toBe(false);
    expect(gl.deleteSync).toHaveBeenCalledTimes(1);

    // Normal SIGNALED completion gives Viz a 250ms breathing window before unblocking
    nowMs = 20_000;
    sm.render(1 / 60);
    mockEnv.syncStatus = gl.SIGNALED;
    nowMs = 20_200;
    expect(sm.isGpuBusy()).toBe(true);
    expect(gl.deleteSync).toHaveBeenCalledTimes(2);

    nowMs = 20_400;
    expect(sm.isGpuBusy()).toBe(true);

    nowMs = 20_455;
    expect(sm.isGpuBusy()).toBe(false);

    // Urgent mode still respects UNSIGNALED fences, then unblocks immediately upon SIGNALED
    // while idle mode (urgent=false) still observes the full 250ms breathing gap
    nowMs = 21_000;
    mockEnv.syncStatus = gl.UNSIGNALED;
    sm.render(1 / 60);
    nowMs = 21_100;
    expect(sm.isGpuBusy(true)).toBe(true);

    mockEnv.syncStatus = gl.SIGNALED;
    nowMs = 21_200;
    expect(sm.isGpuBusy(true)).toBe(false);
    expect(gl.deleteSync).toHaveBeenCalledTimes(3);
    expect(sm.isGpuBusy(false)).toBe(true);

    // No pending fence: urgent=true still unblocks immediately while urgent=false waits 250ms
    nowMs = 21_245;
    expect(sm.isGpuBusy(true)).toBe(false);
    expect(sm.isGpuBusy(false)).toBe(true);

    nowMs = 21_455;
    expect(sm.isGpuBusy(false)).toBe(false);

    sm.dispose();
  });

  it('triggers dynamic slow-GPU step-down on steadyFrameCount > 1 && slowFrameStreak >= 2 and never on fast hardware frames', () => {
    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const camera = new THREE.PerspectiveCamera(60, 1280 / 720, 0.5, 450);
    const sm = new SceneManager({
      canvas: createMockCanvas(),
      camera,
      initialWidth: 1280,
      initialHeight: 720,
    });

    expect(sm.isSoftwareProfileActive()).toBe(false);
    expect(sm.sunLight.shadow.mapSize.x).toBe(DESKTOP_SHADOW_MAP_SIZE);

    // 20 fast 60Hz hardware frames (16.67ms each) must NEVER trigger step-down
    for (let i = 0; i < 20; i++) {
      nowMs += 16.67;
      sm.render(1 / 60);
    }
    expect(sm.isSoftwareProfileActive()).toBe(false);

    // Single isolated slow frame followed by normal frame resets streak
    nowMs += 500;
    sm.render(1 / 60);
    expect(sm.isSoftwareProfileActive()).toBe(false);
    nowMs += 16.67;
    sm.render(1 / 60);
    expect(sm.isSoftwareProfileActive()).toBe(false);

    // Tab pause (>= 10_000ms) is ignored and must NOT trigger step-down
    nowMs += 12_000;
    sm.render(1 / 60);
    expect(sm.isSoftwareProfileActive()).toBe(false);
    sm.dispose();

    // Fresh hardware-named headless engine (e.g. WebKit Safari software compositor):
    // Boot render(0) seeds lastRenderWallMs; Frame 1 is warm-up (steadyFrameCount=1);
    // Frame 2 is slow #1 (steadyFrameCount=2, streak=1); Frame 3 is slow #2 (streak=2 -> activates!)
    nowMs = 1000;
    const wkCamera = new THREE.PerspectiveCamera(60, 402 / 874, 0.5, 450);
    const wkScene = new SceneManager({
      canvas: createMockCanvas(),
      camera: wkCamera,
      initialWidth: 402,
      initialHeight: 874,
    });

    // Boot initial render(0) seeds lastRenderWallMs without activating software profile
    wkScene.render(0);
    expect(wkScene.isSoftwareProfileActive()).toBe(false);

    nowMs = 1016;
    wkScene.render(1 / 60); // steadyFrameCount = 1 (warm-up frame ignored)
    expect(wkScene.isSoftwareProfileActive()).toBe(false);

    nowMs = 1600;
    wkScene.render(1 / 60); // steadyFrameCount = 2, slowFrameStreak = 1
    expect(wkScene.isSoftwareProfileActive()).toBe(false);

    nowMs = 2150;
    wkScene.render(1 / 60); // steadyFrameCount = 3, slowFrameStreak = 2 -> activates!
    expect(wkScene.isSoftwareProfileActive()).toBe(true);
    expect(wkScene.sunLight.shadow.mapSize.x).toBe(512);
    expect(wkScene.getPixelRatio()).toBe(1);

    wkScene.dispose();
  });

  it('keeps @keyframes breachPulse free of transform animations so armed btn-detonate has a stable bounding rect', () => {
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

    const match = mainCss.match(/@keyframes\s+breachPulse\s*\{[\s\S]*?\n\}/);
    expect(match).not.toBeNull();
    const block = match![0];

    expect(block).not.toMatch(/\btransform\s*:/i);
    expect(block).toMatch(/box-shadow\s*:/i);
    expect(block).toMatch(/border-color\s*:/i);
  });
});
