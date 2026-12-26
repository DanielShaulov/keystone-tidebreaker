import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  COLLAPSE_CAM_TIMESCALE,
  DEFAULT_COLLAPSE_THRESHOLD,
  DEFAULT_HITSTOP_SEC,
  DESKTOP_SHADOW_MAP_SIZE,
  EDGE_SAFE_MARGIN_PX,
  FIXED_DT,
  GRAVITY,
  IPHONE_18_PRO_HEIGHT,
  IPHONE_18_PRO_WIDTH,
  MATERIALS,
  MAX_DPR,
  MAX_DRAW_CALLS,
  MAX_FRAME_DT,
  MAX_SLINGSHOT_DRAG_PX,
  MAX_SPLASH_RIPPLES,
  MAX_SUBSTEPS,
  MAX_TRIANGLES,
  MIN_SLINGSHOT_DRAG_PX,
  MOBILE_SHADOW_MAP_SIZE,
  ORDNANCE,
  TARGET_DRAW_CALLS,
  TOTAL_CAMPAIGN_STAGES,
  WATER_DENSITY,
} from '../../src/core/constants';
import { GameLoop, type DocumentVisibilityTarget } from '../../src/core/GameLoop';
import type { MaterialKind, OrdnanceKind, Vec3 } from '../../src/core/types';
import {
  SEA_LEVEL,
  WAVE_COMPONENTS,
  sampleWaveDisplacement,
  sampleWaveHeight,
  sampleWaveNormal,
} from '../../src/core/waveMath';
import { InputManager } from '../../src/input/InputManager';
import { CameraRig } from '../../src/render/CameraRig';

describe('core/constants', () => {
  it('matches fixed-timestep, mobile, and GPU budget specifications', () => {
    expect(FIXED_DT).toBeCloseTo(1 / 60, 10);
    expect(MAX_FRAME_DT).toBe(0.05);
    expect(MAX_SUBSTEPS).toBe(4);
    expect(MAX_DPR).toBe(2);
    expect(MOBILE_SHADOW_MAP_SIZE).toBe(1024);
    expect(DESKTOP_SHADOW_MAP_SIZE).toBe(2048);
    expect(MAX_DRAW_CALLS).toBe(100);
    expect(TARGET_DRAW_CALLS).toBe(60);
    expect(MAX_TRIANGLES).toBe(150_000);
    expect(MAX_SPLASH_RIPPLES).toBe(16);
    expect(WATER_DENSITY).toBe(1025);
    expect(GRAVITY).toBe(-9.81);
    expect(IPHONE_18_PRO_WIDTH).toBe(402);
    expect(IPHONE_18_PRO_HEIGHT).toBe(874);
    expect(EDGE_SAFE_MARGIN_PX).toBeGreaterThanOrEqual(24);
    expect(MIN_SLINGSHOT_DRAG_PX).toBeGreaterThan(0);
    expect(MAX_SLINGSHOT_DRAG_PX).toBeGreaterThan(MIN_SLINGSHOT_DRAG_PX);
    expect(COLLAPSE_CAM_TIMESCALE).toBe(0.45);
    expect(DEFAULT_HITSTOP_SEC).toBe(0.03);
    expect(DEFAULT_COLLAPSE_THRESHOLD).toBe(0.8);
    expect(TOTAL_CAMPAIGN_STAGES).toBe(12);
  });

  it('defines valid physical properties and buoyancy ratios for all 6 materials', () => {
    const kinds: MaterialKind[] = ['limestone', 'concrete', 'steel', 'timber', 'glass', 'brass'];
    for (const kind of kinds) {
      const mat = MATERIALS[kind];
      expect(mat).toBeDefined();
      expect(mat.density).toBeGreaterThan(0);
      expect(mat.friction).toBeGreaterThan(0);
      expect(mat.friction).toBeLessThanOrEqual(1);
      expect(mat.restitution).toBeGreaterThanOrEqual(0);
      expect(mat.restitution).toBeLessThanOrEqual(1);
      expect(mat.fractureThreshold).toBeGreaterThan(0);
      expect(mat.buoyancyDensityRatio).toBeCloseTo(mat.density / WATER_DENSITY, 10);
      expect(mat.linearWaterDrag).toBeGreaterThan(0);
      expect(mat.angularWaterDrag).toBeGreaterThan(0);
    }

    // Timber floats (< 1.0); all other structural materials sink (> 1.0)
    expect(MATERIALS.timber.buoyancyDensityRatio).toBeLessThan(1);
    expect(MATERIALS.limestone.buoyancyDensityRatio).toBeGreaterThan(1);
    expect(MATERIALS.concrete.buoyancyDensityRatio).toBeGreaterThan(1);
    expect(MATERIALS.steel.buoyancyDensityRatio).toBeGreaterThan(1);
    expect(MATERIALS.glass.buoyancyDensityRatio).toBeGreaterThan(1);
    expect(MATERIALS.brass.buoyancyDensityRatio).toBeGreaterThan(1);
  });

  it('defines valid launch and detonation specs for all 4 ordnance tools', () => {
    const kinds: OrdnanceKind[] = ['slug', 'breach', 'resonance', 'vortex'];
    for (const kind of kinds) {
      const spec = ORDNANCE[kind];
      expect(spec.id).toBe(kind);
      expect(spec.label.length).toBeGreaterThan(0);
      expect(spec.launchSpeedMin).toBeGreaterThan(0);
      expect(spec.launchSpeedMax).toBeGreaterThan(spec.launchSpeedMin);
      expect(spec.radius).toBeGreaterThan(0);
      expect(spec.mass).toBeGreaterThan(0);
      expect(spec.impulseForce).toBeGreaterThan(0);
      expect(spec.explosionForce).toBeGreaterThan(0);
      expect(spec.blastRadius).toBeGreaterThan(0);
      expect(spec.gravityScale).toBeGreaterThan(0);
    }

    expect(ORDNANCE.breach.fuseTime).toBe(1.2);
    expect(ORDNANCE.resonance.restitution).toBeGreaterThan(0.85);
    expect(ORDNANCE.vortex.blastRadius).toBeGreaterThan(ORDNANCE.slug.blastRadius);
  });
});

describe('core/waveMath', () => {
  it('exports SEA_LEVEL = 0 and 4 normalized Gerstner components with safe steepness', () => {
    expect(SEA_LEVEL).toBe(0);
    expect(WAVE_COMPONENTS).toHaveLength(4);

    let totalSteepness = 0;
    for (const w of WAVE_COMPONENTS) {
      const dirLen = Math.hypot(w.dirX, w.dirZ);
      expect(dirLen).toBeCloseTo(1, 10);
      expect(w.amplitude).toBeGreaterThan(0);
      expect(w.wavelength).toBeGreaterThan(0);
      expect(w.speed).toBeGreaterThan(0);
      expect(w.steepness).toBeGreaterThan(0);
      totalSteepness += w.steepness;
    }

    expect(totalSteepness).toBeLessThanOrEqual(0.65);
  });

  it('keeps wave height bounded within [-sumAmp, +sumAmp] across space and time', () => {
    const sumAmp = WAVE_COMPONENTS.reduce((acc, w) => acc + w.amplitude, 0);
    const times = [-50, 0, 1.37, 17.5, 100_000];
    const coords = [-120, -25, -4, 0, 7.5, 32, 180];

    for (const t of times) {
      for (const x of coords) {
        for (const z of coords) {
          const h = sampleWaveHeight(x, z, t);
          expect(Number.isFinite(h)).toBe(true);
          expect(h).toBeGreaterThanOrEqual(SEA_LEVEL - sumAmp - 1e-6);
          expect(h).toBeLessThanOrEqual(SEA_LEVEL + sumAmp + 1e-6);
        }
      }
    }
  });

  it('varies height across both time and horizontal coordinates', () => {
    const t0 = sampleWaveHeight(4.5, -3.2, 0);
    const t1 = sampleWaveHeight(4.5, -3.2, 1.5);
    const t2 = sampleWaveHeight(4.5, -3.2, 3.0);
    expect(Math.abs(t1 - t0) + Math.abs(t2 - t1)).toBeGreaterThan(0.05);

    const p0 = sampleWaveHeight(0, 0, 2.0);
    const p1 = sampleWaveHeight(6.5, 4.2, 2.0);
    const p2 = sampleWaveHeight(-8.0, 9.1, 2.0);
    expect(Math.abs(p1 - p0) + Math.abs(p2 - p1)).toBeGreaterThan(0.05);
  });

  it('handles non-finite inputs safely without returning NaN', () => {
    expect(sampleWaveHeight(Number.NaN, 0, 0)).toBe(SEA_LEVEL);
    expect(sampleWaveHeight(0, Number.POSITIVE_INFINITY, 0)).toBe(SEA_LEVEL);
    expect(sampleWaveHeight(0, 0, Number.NEGATIVE_INFINITY)).toBe(SEA_LEVEL);

    const n = sampleWaveNormal(Number.NaN, 1, 2);
    expect(n).toEqual({ x: 0, y: 1, z: 0 });

    const d = sampleWaveDisplacement(Number.POSITIVE_INFINITY, 0, 0);
    expect(d).toEqual({ x: 0, y: SEA_LEVEL, z: 0 });
  });

  it('returns unit-length strictly upward normals across the ocean', () => {
    for (let ix = -2; ix <= 2; ix++) {
      for (let iz = -2; iz <= 2; iz++) {
        const n = sampleWaveNormal(ix * 7.3, iz * 6.1, 4.25);
        const len = Math.hypot(n.x, n.y, n.z);
        expect(len).toBeCloseTo(1, 6);
        expect(n.y).toBeGreaterThan(0.9);
      }
    }
  });

  it('matches analytical sampleWaveNormal against finite-difference heightfield gradient', () => {
    const eps = 1e-3;
    const t = 5.4;

    for (let ix = -2; ix <= 2; ix++) {
      for (let iz = -2; iz <= 2; iz++) {
        const x = ix * 5.2 + 0.7;
        const z = iz * 4.9 - 1.1;
        const dhdx = (sampleWaveHeight(x + eps, z, t) - sampleWaveHeight(x - eps, z, t)) / (2 * eps);
        const dhdz = (sampleWaveHeight(x, z + eps, t) - sampleWaveHeight(x, z - eps, t)) / (2 * eps);

        const fdLen = Math.hypot(-dhdx, 1, -dhdz);
        const fdX = -dhdx / fdLen;
        const fdY = 1 / fdLen;
        const fdZ = -dhdz / fdLen;

        const n = sampleWaveNormal(x, z, t);
        const dot = n.x * fdX + n.y * fdY + n.z * fdZ;
        expect(dot).toBeGreaterThan(0.9999);
      }
    }
  });

  it('agrees between CPU sampleWaveHeight inversion and parametric GPU Gerstner displacement', () => {
    const disp: Vec3 = { x: 0, y: 0, z: 0 };
    let maxErr = 0;

    for (let t = 0; t <= 12; t += 3) {
      for (let x0 = -20; x0 <= 20; x0 += 8) {
        for (let z0 = -20; z0 <= 20; z0 += 8) {
          sampleWaveDisplacement(x0, z0, t, disp);
          const sampledH = sampleWaveHeight(disp.x, disp.z, t);
          maxErr = Math.max(maxErr, Math.abs(sampledH - disp.y));
        }
      }
    }

    expect(maxErr).toBeLessThan(0.003);
  });

  it('reuses provided out Vec3 reference in sampleWaveNormal without allocating', () => {
    const out: Vec3 = { x: 0, y: 0, z: 0 };
    const returned = sampleWaveNormal(3.5, -2.5, 1.25, out);
    expect(returned).toBe(out);
    expect(Math.hypot(out.x, out.y, out.z)).toBeCloseTo(1, 6);
  });
});

describe('core/GameLoop', () => {
  it('steps cleanly at steady 60Hz (1 fixed step per frame, alpha ~ 0)', () => {
    const fixedSteps: number[] = [];
    const renders: Array<{ alpha: number; frameDt: number }> = [];

    const loop = new GameLoop(
      {
        onFixedStep: (_dt, simTime) => fixedSteps.push(simTime),
        onRender: (alpha, frameDt) => renders.push({ alpha, frameDt }),
      },
      { documentTarget: null },
    );

    for (let i = 0; i < 60; i++) {
      const res = loop.tick(FIXED_DT);
      expect(res.substeps).toBe(1);
      expect(res.alpha).toBeCloseTo(0, 8);
      expect(res.frozen).toBe(false);
    }

    expect(fixedSteps).toHaveLength(60);
    expect(renders).toHaveLength(60);
    expect(loop.getSimTime()).toBeCloseTo(1.0, 8);
    loop.dispose();
  });

  it('maintains 120Hz ProMotion simulation parity with 60Hz interpolation alpha', () => {
    let steps = 0;
    const alphas: number[] = [];

    const loop = new GameLoop(
      {
        onFixedStep: () => {
          steps++;
        },
        onRender: (alpha) => {
          alphas.push(alpha);
        },
      },
      { documentTarget: null },
    );

    for (let i = 0; i < 120; i++) {
      const res = loop.tick(1 / 120);
      expect(res.alpha).toBeGreaterThanOrEqual(0);
      expect(res.alpha).toBeLessThan(1);
    }

    // 120 frames at 1/120s must equal 60 fixed steps (1.0s)
    expect(steps).toBe(60);
    expect(loop.getSimTime()).toBeCloseTo(1.0, 6);
    expect(alphas[0]).toBeCloseTo(0.5, 6);
    expect(alphas[1]).toBeCloseTo(0, 6);
    loop.dispose();
  });

  it('clamps huge frame deltas to MAX_FRAME_DT and keeps alpha in [0, 1)', () => {
    const loop = new GameLoop(
      {
        onFixedStep: () => {},
        onRender: () => {},
      },
      { documentTarget: null },
    );

    const res = loop.tick(10.0);
    expect(res.clampedDt).toBe(MAX_FRAME_DT);
    expect(res.substeps).toBeLessThanOrEqual(MAX_SUBSTEPS);
    expect(res.alpha).toBeGreaterThanOrEqual(0);
    expect(res.alpha).toBeLessThan(1);
    loop.dispose();
  });

  it('caps substeps at MAX_SUBSTEPS under elevated timeScale and prevents spiral-of-death', () => {
    let steps = 0;
    const loop = new GameLoop(
      {
        onFixedStep: () => {
          steps++;
        },
        onRender: () => {},
      },
      { documentTarget: null },
    );

    loop.setTimeScale(2.0);
    // 0.05 * 2.0 = 0.10s = 6 fixed steps requested -> capped at 4, residual flushed
    const res = loop.tick(MAX_FRAME_DT);
    expect(res.substeps).toBe(MAX_SUBSTEPS);
    expect(steps).toBe(MAX_SUBSTEPS);
    expect(res.alpha).toBeGreaterThanOrEqual(0);
    expect(res.alpha).toBeLessThan(1);
    loop.dispose();
  });

  it('handles negative, NaN, and Infinity deltas safely with zero substeps', () => {
    let steps = 0;
    const loop = new GameLoop(
      {
        onFixedStep: () => {
          steps++;
        },
        onRender: () => {},
      },
      { documentTarget: null },
    );

    for (const badDt of [-0.05, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = loop.tick(badDt);
      expect(res.clampedDt).toBe(0);
      expect(res.substeps).toBe(0);
    }

    expect(steps).toBe(0);
    loop.dispose();
  });

  it('supports Collapse Cam slow-motion timeScale while preserving unscaled render frameDt', () => {
    let steps = 0;
    const renderDts: number[] = [];

    const loop = new GameLoop(
      {
        onFixedStep: () => {
          steps++;
        },
        onRender: (_alpha, frameDt) => {
          renderDts.push(frameDt);
        },
      },
      { documentTarget: null },
    );

    loop.setTimeScale(COLLAPSE_CAM_TIMESCALE);
    for (let i = 0; i < 60; i++) {
      loop.tick(FIXED_DT);
    }

    // 60 * (1/60) * 0.45 = 0.45s -> 27 fixed steps
    expect(steps).toBe(27);
    expect(renderDts[0]).toBeCloseTo(FIXED_DT, 10);
    loop.dispose();
  });

  it('freezes physics during unscaled real-time hitstop while continuing to render', () => {
    let fixedCalls = 0;
    let renderCalls = 0;

    const loop = new GameLoop(
      {
        onFixedStep: () => {
          fixedCalls++;
        },
        onRender: () => {
          renderCalls++;
        },
      },
      { documentTarget: null },
    );

    loop.triggerHitstop(0.03);
    const r1 = loop.tick(0.02);
    expect(r1.frozen).toBe(true);
    expect(r1.substeps).toBe(0);
    expect(fixedCalls).toBe(0);
    expect(renderCalls).toBe(1);
    expect(loop.getHitstopRemaining()).toBeCloseTo(0.01, 6);

    // Remaining 0.01s consumed, leaving 0.02s -> 1 fixed step
    const r2 = loop.tick(0.03);
    expect(r2.frozen).toBe(false);
    expect(r2.substeps).toBe(1);
    expect(fixedCalls).toBe(1);
    expect(loop.getHitstopRemaining()).toBe(0);
    loop.dispose();
  });

  it('pauses on manual setPaused and mock document visibilitychange without delta spikes', () => {
    const listeners = new Map<string, Set<EventListener>>();
    const mockDoc: {
      hidden: boolean;
      addEventListener: DocumentVisibilityTarget['addEventListener'];
      removeEventListener: DocumentVisibilityTarget['removeEventListener'];
    } = {
      hidden: false,
      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        const fn = typeof listener === 'function' ? listener : listener.handleEvent.bind(listener);
        if (!listeners.has(type)) {
          listeners.set(type, new Set());
        }
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (typeof listener === 'function') {
          listeners.get(type)?.delete(listener);
        }
      },
    };

    const onVis = vi.fn();
    let steps = 0;

    const loop = new GameLoop(
      {
        onFixedStep: () => {
          steps++;
        },
        onRender: () => {},
        onVisibilityChange: onVis,
      },
      { documentTarget: mockDoc },
    );

    loop.start();
    loop.setPaused(true);
    expect(loop.isPaused()).toBe(true);
    expect(loop.tick(FIXED_DT).substeps).toBe(0);

    loop.setPaused(false);
    expect(loop.tick(FIXED_DT).substeps).toBe(1);

    // Simulate tab hidden -> visible
    mockDoc.hidden = true;
    for (const fn of listeners.get('visibilitychange') ?? []) {
      fn(new Event('visibilitychange'));
    }
    expect(onVis).toHaveBeenCalledWith(true);
    expect(loop.isPaused()).toBe(true);
    expect(loop.tick(FIXED_DT).substeps).toBe(0);

    mockDoc.hidden = false;
    for (const fn of listeners.get('visibilitychange') ?? []) {
      fn(new Event('visibilitychange'));
    }
    expect(onVis).toHaveBeenCalledWith(false);
    expect(loop.isPaused()).toBe(false);
    expect(loop.tick(FIXED_DT).substeps).toBe(1);
    expect(steps).toBe(2);

    loop.dispose();
  });

  it('supports start idempotency, stop, dispose, and resetSimulationTime', () => {
    const loop = new GameLoop(
      {
        onFixedStep: () => {},
        onRender: () => {},
      },
      { documentTarget: null },
    );

    loop.start();
    loop.start();
    expect(loop.isRunning()).toBe(true);

    loop.tick(FIXED_DT * 2);
    expect(loop.getSimTime()).toBeGreaterThan(0);

    loop.triggerHitstop(0.05);
    loop.resetSimulationTime();
    expect(loop.getSimTime()).toBe(0);
    expect(loop.getHitstopRemaining()).toBe(0);

    loop.stop();
    expect(loop.isRunning()).toBe(false);
    loop.dispose();
  });

  it('keeps renderSimTime monotonic across hitstop entry/exit and never substeps while frozen or on tick(0)', () => {
    const renderTimes: number[] = [];
    let fixedCalls = 0;

    const loop = new GameLoop(
      {
        onFixedStep: () => {
          fixedCalls++;
        },
        onRender: (_alpha, _frameDt, simTime) => {
          renderTimes.push(simTime);
        },
      },
      { documentTarget: null },
    );

    // Advance fractional accumulator, then enter hitstop -> renderSimTime must not jump backwards
    loop.tick(0.01);
    expect(fixedCalls).toBe(0);
    loop.triggerHitstop(0.03);
    const frozenRes = loop.tick(0.01);
    expect(frozenRes.frozen).toBe(true);
    expect(frozenRes.substeps).toBe(0);
    expect(fixedCalls).toBe(0);
    expect(renderTimes[1]).toBeCloseTo(renderTimes[0]!, 10);
    expect(renderTimes[1]!).toBeGreaterThanOrEqual(renderTimes[0]!);

    // Exit hitstop -> renderSimTime advances monotonically and 1 fixed step runs
    const exitRes = loop.tick(0.03);
    expect(exitRes.frozen).toBe(false);
    expect(exitRes.substeps).toBe(1);
    expect(fixedCalls).toBe(1);
    expect(renderTimes[2]!).toBeGreaterThan(renderTimes[1]!);
    loop.dispose();

    // Adversarial maxSubsteps epsilon-remainder test: neither frozen hitstop nor tick(0) may step
    let hitstopSteps = 0;
    const loop2 = new GameLoop(
      {
        onFixedStep: () => {
          hitstopSteps++;
        },
        onRender: () => {},
      },
      { documentTarget: null },
    );
    loop2.setTimeScale(4.0);
    const prime = loop2.tick((5 * FIXED_DT - 5e-10) / 4);
    expect(prime.substeps).toBe(MAX_SUBSTEPS);
    expect(prime.alpha).toBe(0);

    loop2.triggerHitstop(0.05);
    const duringHitstop = loop2.tick(0.016);
    expect(duringHitstop.frozen).toBe(true);
    expect(duringHitstop.substeps).toBe(0);

    const zeroTick = loop2.tick(0);
    expect(zeroTick.substeps).toBe(0);
    expect(hitstopSteps).toBe(MAX_SUBSTEPS);
    loop2.dispose();

    // Custom tiny fixedDt must never trigger substeps on tick(0)
    const tinyLoop = new GameLoop(
      { onFixedStep: () => {}, onRender: () => {} },
      { fixedDt: 5e-10, documentTarget: null },
    );
    expect(tinyLoop.tick(0).substeps).toBe(0);
    tinyLoop.dispose();
  });

  it('T5-A-02: halts remaining substeps and skips onRender on re-entrant setPaused, stop, or dispose inside onFixedStep', () => {
    // 1. Re-entrant setPaused(true) on substep 1 of a 3-substep (0.05s) frame
    let pauseSteps = 0;
    let pauseRenders = 0;
    let loopPause!: GameLoop;
    loopPause = new GameLoop(
      {
        onFixedStep: () => {
          pauseSteps++;
          loopPause.setPaused(true);
        },
        onRender: () => {
          pauseRenders++;
        },
      },
      { documentTarget: null },
    );
    const pauseRes = loopPause.tick(0.05);
    expect(pauseRes.substeps).toBe(1);
    expect(pauseRes.frozen).toBe(true);
    expect(pauseSteps).toBe(1);
    expect(pauseRenders).toBe(0);
    loopPause.dispose();

    // 2. Re-entrant stop() when started
    let stopSteps = 0;
    let stopRenders = 0;
    let loopStop!: GameLoop;
    loopStop = new GameLoop(
      {
        onFixedStep: () => {
          stopSteps++;
          loopStop.stop();
        },
        onRender: () => {
          stopRenders++;
        },
      },
      { documentTarget: null },
    );
    loopStop.start();
    const stopRes = loopStop.tick(0.05);
    expect(stopRes.substeps).toBe(1);
    expect(stopRes.frozen).toBe(true);
    expect(stopSteps).toBe(1);
    expect(stopRenders).toBe(0);
    loopStop.dispose();

    // 3. Re-entrant dispose() inside onFixedStep + subsequent tick/start are no-ops
    let disposeSteps = 0;
    let disposeRenders = 0;
    let loopDispose!: GameLoop;
    loopDispose = new GameLoop(
      {
        onFixedStep: () => {
          disposeSteps++;
          loopDispose.dispose();
        },
        onRender: () => {
          disposeRenders++;
        },
      },
      { documentTarget: null },
    );
    const dispRes = loopDispose.tick(0.05);
    expect(dispRes.substeps).toBe(1);
    expect(dispRes.frozen).toBe(true);
    expect(disposeSteps).toBe(1);
    expect(disposeRenders).toBe(0);
    // Subsequent start() and tick() after dispose() remain inert
    loopDispose.start();
    expect(loopDispose.isRunning()).toBe(false);
    const postDispRes = loopDispose.tick(0.05);
    expect(postDispRes.substeps).toBe(0);
    expect(postDispRes.frozen).toBe(true);
    expect(disposeSteps).toBe(1);
    expect(disposeRenders).toBe(0);
  });

  it('T5-A-02: emits onVisibilityChange(true) when start() boots in a hidden tab', () => {
    const mockDoc: DocumentVisibilityTarget = {
      hidden: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const onVis = vi.fn();
    const loop = new GameLoop(
      {
        onFixedStep: () => {},
        onRender: () => {},
        onVisibilityChange: onVis,
      },
      { documentTarget: mockDoc },
    );

    loop.start();
    expect(loop.isPaused()).toBe(true);
    expect(onVis).toHaveBeenCalledTimes(1);
    expect(onVis).toHaveBeenCalledWith(true);
    expect(loop.tick(FIXED_DT).substeps).toBe(0);

    loop.dispose();
  });

  it('T5-C2A-01: zeroes accumulator (alpha === 0) on re-entrant pause/stop/dispose, halts on re-entrant setTimeScale(0), and re-syncs visibility across stop()->start()', () => {
    // 1. Re-entrant setPaused(true) on substep 1 of 0.05s (3-substep frame) must return alpha === 0 and not burst stale substeps on resume
    let pauseSteps = 0;
    let loopPause!: GameLoop;
    loopPause = new GameLoop(
      {
        onFixedStep: () => {
          pauseSteps++;
          if (pauseSteps === 1) {
            loopPause.setPaused(true);
          }
        },
        onRender: () => {},
      },
      { documentTarget: null },
    );
    const pauseTick = loopPause.tick(0.05);
    expect(pauseTick.substeps).toBe(1);
    expect(pauseTick.alpha).toBe(0);
    expect(pauseTick.alpha).toBeLessThan(1);
    expect(pauseTick.frozen).toBe(true);

    const whilePaused = loopPause.tick(0.016);
    expect(whilePaused.substeps).toBe(0);
    expect(whilePaused.alpha).toBe(0);
    expect(whilePaused.frozen).toBe(true);

    loopPause.setPaused(false);
    const afterResume = loopPause.tick(0.004);
    expect(afterResume.substeps).toBe(0);
    expect(afterResume.alpha).toBeLessThan(1);
    expect(pauseSteps).toBe(1);
    loopPause.dispose();

    // 2. Re-entrant stop() and dispose() on substep 1 also zero accumulator (alpha === 0)
    let stopLoop!: GameLoop;
    stopLoop = new GameLoop(
      {
        onFixedStep: () => {
          stopLoop.stop();
        },
        onRender: () => {},
      },
      { documentTarget: null },
    );
    stopLoop.start();
    const stopTick = stopLoop.tick(0.05);
    expect(stopTick.substeps).toBe(1);
    expect(stopTick.alpha).toBe(0);
    expect(stopTick.frozen).toBe(true);
    stopLoop.dispose();

    let disposeLoop!: GameLoop;
    disposeLoop = new GameLoop(
      {
        onFixedStep: () => {
          disposeLoop.dispose();
        },
        onRender: () => {},
      },
      { documentTarget: null },
    );
    const dispTick = disposeLoop.tick(0.05);
    expect(dispTick.substeps).toBe(1);
    expect(dispTick.alpha).toBe(0);
    expect(dispTick.frozen).toBe(true);

    // 3. Re-entrant setTimeScale(0) on substep 1 halts remaining substeps immediately
    let scaleSteps = 0;
    let scaleRenders = 0;
    let loopScale!: GameLoop;
    loopScale = new GameLoop(
      {
        onFixedStep: () => {
          scaleSteps++;
          loopScale.setTimeScale(0);
        },
        onRender: () => {
          scaleRenders++;
        },
      },
      { documentTarget: null },
    );
    const scaleTick = loopScale.tick(0.05);
    expect(scaleSteps).toBe(1);
    expect(scaleTick.substeps).toBe(1);
    expect(scaleTick.alpha).toBe(0);
    expect(scaleTick.frozen).toBe(true);
    expect(scaleRenders).toBe(1);
    loopScale.dispose();

    // 4. start() -> hidden(true) -> stop() -> hidden=false -> start() emits onVisibilityChange(false);
    //    stop() -> start() while still hidden does NOT double-emit onVisibilityChange(true)
    const listeners = new Map<string, Set<EventListener>>();
    const mockDoc = {
      hidden: false,
      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        const fn = typeof listener === 'function' ? listener : listener.handleEvent.bind(listener);
        if (!listeners.has(type)) {
          listeners.set(type, new Set());
        }
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (typeof listener === 'function') {
          listeners.get(type)?.delete(listener);
        }
      },
    };
    const visEvents: boolean[] = [];
    const visLoop = new GameLoop(
      {
        onFixedStep: () => {},
        onRender: () => {},
        onVisibilityChange: (hidden) => visEvents.push(hidden),
      },
      { documentTarget: mockDoc },
    );

    visLoop.start();
    expect(visEvents).toEqual([]);

    mockDoc.hidden = true;
    for (const fn of listeners.get('visibilitychange') ?? []) {
      fn(new Event('visibilitychange'));
    }
    expect(visEvents).toEqual([true]);

    // Stop and restart while still hidden -> must not double-emit true
    visLoop.stop();
    visLoop.start();
    expect(visEvents).toEqual([true]);
    expect(visLoop.isPaused()).toBe(true);

    // Stop while hidden, become visible, then start -> must emit false so consumers unfreeze
    visLoop.stop();
    mockDoc.hidden = false;
    visLoop.start();
    expect(visEvents).toEqual([true, false]);
    expect(visLoop.isPaused()).toBe(false);
    visLoop.dispose();
  });
});

describe('render/CameraRig', () => {
  it('adapts FOV and effective distance between portrait (402x874) and desktop (1280x720)', () => {
    const rig = new CameraRig(IPHONE_18_PRO_WIDTH, IPHONE_18_PRO_HEIGHT);
    const portraitFov = rig.camera.fov;
    const portraitDist = rig.getEffectiveDistance();
    expect(rig.getAspect()).toBeCloseTo(402 / 874, 4);
    expect(portraitFov).toBeCloseTo(60, 0);
    expect(rig.getDistanceScale()).toBeCloseTo(1.38, 2);

    rig.resize(1280, 720);
    const desktopFov = rig.camera.fov;
    const desktopDist = rig.getEffectiveDistance();
    expect(rig.getAspect()).toBeCloseTo(1280 / 720, 4);
    expect(desktopFov).toBeCloseTo(48, 4);
    expect(rig.getDistanceScale()).toBeCloseTo(1.0, 4);

    expect(portraitFov).toBeGreaterThan(desktopFov);
    expect(portraitDist).toBeGreaterThan(desktopDist);
  });

  it('updates look target and camera distance via setFraming and spring update', () => {
    const rig = new CameraRig(1280, 720);
    rig.setFraming(9.0, 34.0);

    for (let i = 0; i < 60; i++) {
      rig.update(FIXED_DT);
    }

    expect(rig.getTarget().y).toBeCloseTo(9.0, 1);
    expect(rig.getEffectiveDistance()).toBeCloseTo(34.0, 1);
  });

  it('supports continuous 360-degree yaw orbit and clamps pitch safely above sea level', () => {
    const rig = new CameraRig(402, 874);
    const startYaw = rig.getYaw();

    // Rotate more than 360 degrees
    for (let i = 0; i < 8; i++) {
      rig.orbitByDelta(-Math.PI / 3, 0);
    }
    rig.orbitByDelta(0, 10.0); // attempt zenith flip
    for (let i = 0; i < 60; i++) {
      rig.update(FIXED_DT);
    }
    expect(rig.getYaw() - startYaw).toBeGreaterThan(Math.PI * 2);
    expect(rig.getPitch()).toBeLessThanOrEqual(0.78 + 1e-4);

    // Attempt dipping underwater
    rig.orbitByDelta(0, -10.0);
    for (let i = 0; i < 60; i++) {
      rig.update(FIXED_DT);
    }
    expect(rig.getPitch()).toBeGreaterThanOrEqual(0.14 - 1e-4);
    expect(rig.camera.position.y).toBeGreaterThan(1.0);
  });

  it('applies deterministic trauma shake that decays smoothly to zero', () => {
    const rig = new CameraRig(402, 874);
    rig.setFraming(5.5, 26, true);
    rig.update(0);
    const baseline = rig.camera.position.clone();

    rig.addTrauma(0.8);
    rig.update(FIXED_DT);
    const shaken = rig.camera.position.clone();
    expect(shaken.distanceTo(baseline)).toBeGreaterThan(0.01);

    for (let i = 0; i < 90; i++) {
      rig.update(FIXED_DT);
    }
    expect(rig.getTrauma()).toBe(0);
    expect(rig.camera.position.distanceTo(baseline)).toBeLessThan(1e-4);
  });

  it('pulls back smoothly on Collapse Cam activation and restores normal framing on deactivation', () => {
    const rig = new CameraRig(402, 874);
    rig.setFraming(5.5, 26, true);
    const normalDistance = rig.getEffectiveDistance();

    rig.setCollapseCam(true, { x: 2, y: 3, z: -1 });
    for (let i = 0; i < 60; i++) {
      rig.update(FIXED_DT);
    }
    const collapseDistance = rig.getEffectiveDistance();
    expect(collapseDistance).toBeGreaterThan(normalDistance * 1.15);

    rig.setCollapseCam(false);
    for (let i = 0; i < 90; i++) {
      rig.update(FIXED_DT);
    }
    expect(rig.getEffectiveDistance()).toBeCloseTo(normalDistance, 1);
  });

  it('returns finite unit aim rays and forward launch origins with zero NaN on edge dt', () => {
    const rig = new CameraRig(402, 874);
    rig.update(0);
    rig.update(0.05);

    const outOrigin = new THREE.Vector3();
    const outDir = new THREE.Vector3();
    const ray = rig.getAimRay(0, 0, outOrigin, outDir);
    expect(ray.origin).toBe(outOrigin);
    expect(ray.direction).toBe(outDir);
    expect(ray.direction.length()).toBeCloseTo(1, 6);
    expect(Number.isFinite(ray.origin.x)).toBe(true);
    expect(Number.isFinite(ray.direction.z)).toBe(true);

    const launchOut = new THREE.Vector3();
    const launch = rig.getLaunchOrigin(launchOut);
    expect(launch).toBe(launchOut);
    expect(Number.isFinite(launch.x)).toBe(true);
    expect(Number.isFinite(launch.y)).toBe(true);
    expect(Number.isFinite(launch.z)).toBe(true);
    expect(launch.distanceTo(rig.camera.position)).toBeGreaterThan(2.5);
  });

  it('blends smoothly out of Collapse Cam on setCollapseCam(false) without single-frame teleport', () => {
    const rig = new CameraRig(IPHONE_18_PRO_WIDTH, IPHONE_18_PRO_HEIGHT);
    rig.setFraming(5.5, 26, true);
    rig.setCollapseCam(true, { x: 8, y: 2, z: -6 });
    for (let i = 0; i < 90; i++) {
      rig.update(FIXED_DT);
    }

    const beforeTarget = rig.getTarget();
    const beforePos = rig.camera.position.clone();

    rig.setCollapseCam(false);
    rig.update(FIXED_DT);

    const afterOneFrameTarget = rig.getTarget();
    const afterOneFramePos = rig.camera.position.clone();
    expect(afterOneFrameTarget.distanceTo(beforeTarget)).toBeLessThan(0.5);
    expect(afterOneFramePos.distanceTo(beforePos)).toBeLessThan(0.5);

    // Eventually converges cleanly back to neutral target
    for (let i = 0; i < 360; i++) {
      rig.update(FIXED_DT);
    }
    const settledTarget = rig.getTarget();
    expect(settledTarget.x).toBeCloseTo(0, 3);
    expect(settledTarget.z).toBeCloseTo(0, 3);
  });

  it('sanitizes invalid constructor dimensions and ignores <= 0 transient resize calls', () => {
    const badDims: Array<[number, number]> = [
      [Number.NaN, 874],
      [402, Number.NaN],
      [Number.POSITIVE_INFINITY, 874],
      [402, Number.POSITIVE_INFINITY],
      [0, 0],
      [-402, 874],
    ];

    for (const [w, h] of badDims) {
      const rig = new CameraRig(w, h);
      expect(Number.isFinite(rig.getAspect())).toBe(true);
      expect(rig.getAspect()).toBeGreaterThan(0);
      expect(Number.isFinite(rig.camera.fov)).toBe(true);
      expect(Number.isFinite(rig.camera.position.x)).toBe(true);
      expect(rig.camera.projectionMatrix.elements.every((el) => Number.isFinite(el))).toBe(true);
    }

    // Transient 0-size Safari layout frames must preserve valid portrait framing
    const portraitRig = new CameraRig(IPHONE_18_PRO_WIDTH, IPHONE_18_PRO_HEIGHT);
    const expectedAspect = portraitRig.getAspect();
    const expectedFov = portraitRig.camera.fov;
    const expectedScale = portraitRig.getDistanceScale();

    portraitRig.resize(0, 0);
    portraitRig.resize(402, 0);
    portraitRig.resize(0, 874);
    portraitRig.resize(-10, 500);
    portraitRig.resize(Number.NaN, 874);

    expect(portraitRig.getAspect()).toBeCloseTo(expectedAspect, 10);
    expect(portraitRig.camera.fov).toBeCloseTo(expectedFov, 10);
    expect(portraitRig.getDistanceScale()).toBeCloseTo(expectedScale, 10);
  });

  it('preserves portrait getLaunchOrigin bit-exact across 402x874, 402x720, and 320x568 while lowering landscape 1280x720 origin safely above sea level', () => {
    const computeExpectedOrigin = (rig: CameraRig, upOffset: number): THREE.Vector3 => {
      rig.camera.updateMatrixWorld();
      const forward = new THREE.Vector3();
      rig.camera.getWorldDirection(forward);
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(rig.camera.quaternion).normalize();
      return rig.camera.position
        .clone()
        .addScaledVector(forward, 3.2)
        .addScaledVector(up, upOffset);
    };

    // All portrait viewports (aspect < 1.0) keep the exact -1.35 up offset bit-for-bit
    const portraitViewports: Array<[number, number]> = [
      [402, 874],
      [402, 720],
      [320, 568],
    ];
    for (const [w, h] of portraitViewports) {
      const rig = new CameraRig(w, h);
      rig.setFraming(6.2, 23, true);
      rig.resetOrbit(0.42, 0.28, true);
      const actual = rig.getLaunchOrigin();
      const expected = computeExpectedOrigin(rig, -1.35);
      expect(actual.x).toBe(expected.x);
      expect(actual.y).toBe(expected.y);
      expect(actual.z).toBe(expected.z);
    }

    // Desktop landscape (1280x720, aspect >= 1.0) applies the -3.2 up offset and remains safe even at MIN_PITCH (0.14)
    const desktopRig = new CameraRig(1280, 720);
    desktopRig.setFraming(6.2, 23, true);
    desktopRig.resetOrbit(0.42, 0.28, true);
    const desktopOrigin = desktopRig.getLaunchOrigin();
    const expectedDesktop = computeExpectedOrigin(desktopRig, -3.2);
    expect(desktopOrigin.x).toBeCloseTo(expectedDesktop.x, 10);
    expect(desktopOrigin.y).toBeCloseTo(expectedDesktop.y, 10);
    expect(desktopOrigin.z).toBeCloseTo(expectedDesktop.z, 10);
    expect(desktopOrigin.distanceTo(desktopRig.camera.position)).toBeGreaterThan(2.5);
    expect(desktopOrigin.y).toBeGreaterThan(4.0);

    // Even at minimum clamped pitch (0.14 rad), launch origin remains safely above sea level (> 4.0m)
    desktopRig.resetOrbit(0.42, 0.14, true);
    const lowPitchOrigin = desktopRig.getLaunchOrigin();
    expect(lowPitchOrigin.distanceTo(desktopRig.camera.position)).toBeGreaterThan(2.5);
    expect(lowPitchOrigin.y).toBeGreaterThan(4.0);
  });
});

describe('input/InputManager', () => {
  interface MockListenerTarget {
    listeners: Map<string, Set<EventListener>>;
    addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
    dispatch(type: string, event?: Record<string, unknown>): void;
  }

  function createMockTarget(): MockListenerTarget {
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
      dispatch(type: string, event: Record<string, unknown> = {}) {
        for (const fn of [...(listeners.get(type) ?? [])]) {
          fn(event as unknown as Event);
        }
      },
    };
  }

  function createMockEnvironment() {
    const mockWindow = {
      ...createMockTarget(),
      innerWidth: IPHONE_18_PRO_WIDTH,
      innerHeight: IPHONE_18_PRO_HEIGHT,
    };
    const capturedPointers = new Set<number>();
    const mockCanvas = {
      ...createMockTarget(),
      capturedPointers,
      getBoundingClientRect: () =>
        ({
          left: 0,
          top: 0,
          width: IPHONE_18_PRO_WIDTH,
          height: IPHONE_18_PRO_HEIGHT,
          right: IPHONE_18_PRO_WIDTH,
          bottom: IPHONE_18_PRO_HEIGHT,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect,
      setPointerCapture: (id: number) => {
        capturedPointers.add(id);
      },
      hasPointerCapture: (id: number) => capturedPointers.has(id),
      releasePointerCapture: (id: number) => {
        capturedPointers.delete(id);
      },
    };
    return { mockWindow, mockCanvas };
  }

  it('cancels active slingshot drag on window blur and unblocks subsequent pointerdown', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const { mockWindow, mockCanvas } = createMockEnvironment();
    (globalThis as { window: unknown }).window = mockWindow;

    try {
      const onAimStart = vi.fn();
      const onAimCancel = vi.fn();
      const onLaunch = vi.fn();

      const input = new InputManager(mockCanvas as unknown as HTMLCanvasElement, {
        onAimStart,
        onAimCancel,
        onLaunch,
      });

      // Begin touch slingshot drag in lower zone (y = 700 > 0.62 * 874)
      mockCanvas.dispatch('pointerdown', {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 700,
      });
      expect(onAimStart).toHaveBeenCalledTimes(1);
      expect(mockCanvas.capturedPointers.has(1)).toBe(true);

      // OS interrupts with window blur (e.g. Control Center / notification) without pointerup
      mockWindow.dispatch('blur');
      expect(onAimCancel).toHaveBeenCalledTimes(1);
      expect(mockCanvas.capturedPointers.has(1)).toBe(false);

      // Subsequent touch with a new incrementing pointerId must NOT be wedged
      mockCanvas.dispatch('pointerdown', {
        pointerId: 2,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 700,
      });
      mockCanvas.dispatch('pointermove', {
        pointerId: 2,
        pointerType: 'touch',
        clientX: 160,
        clientY: 800,
      });
      mockCanvas.dispatch('pointerup', {
        pointerId: 2,
        pointerType: 'touch',
        clientX: 160,
        clientY: 800,
      });

      expect(onAimStart).toHaveBeenCalledTimes(2);
      expect(onLaunch).toHaveBeenCalledTimes(1);
      input.dispose();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('releases pointer capture when setAimingEnabled(false) is called mid-drag', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const { mockWindow, mockCanvas } = createMockEnvironment();
    (globalThis as { window: unknown }).window = mockWindow;

    try {
      const onAimCancel = vi.fn();
      const input = new InputManager(mockCanvas as unknown as HTMLCanvasElement, {
        onAimCancel,
      });

      mockCanvas.dispatch('pointerdown', {
        pointerId: 7,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 720,
      });
      expect(mockCanvas.capturedPointers.has(7)).toBe(true);

      input.setAimingEnabled(false);
      expect(mockCanvas.capturedPointers.has(7)).toBe(false);
      expect(onAimCancel).toHaveBeenCalledTimes(1);
      input.dispose();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('releases active orbit drag on window blur without firing onAimCancel and unblocks subsequent input', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const { mockWindow, mockCanvas } = createMockEnvironment();
    (globalThis as { window: unknown }).window = mockWindow;

    try {
      const onOrbitDelta = vi.fn();
      const onAimCancel = vi.fn();

      const input = new InputManager(mockCanvas as unknown as HTMLCanvasElement, {
        onOrbitDelta,
        onAimCancel,
      });

      // Begin touch orbit drag in upper zone (y = 260 < 0.62 * 874)
      mockCanvas.dispatch('pointerdown', {
        pointerId: 11,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 260,
      });
      expect(mockCanvas.capturedPointers.has(11)).toBe(true);

      // Window blur must release pointer 11 without invoking onAimCancel
      mockWindow.dispatch('blur');
      expect(mockCanvas.capturedPointers.has(11)).toBe(false);
      expect(onAimCancel).not.toHaveBeenCalled();

      // Next touch orbit with new pointerId must work cleanly
      mockCanvas.dispatch('pointerdown', {
        pointerId: 12,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 260,
      });
      mockCanvas.dispatch('pointermove', {
        pointerId: 12,
        pointerType: 'touch',
        clientX: 280,
        clientY: 260,
      });
      mockCanvas.dispatch('pointerup', {
        pointerId: 12,
        pointerType: 'touch',
        clientX: 280,
        clientY: 260,
      });

      expect(onOrbitDelta).toHaveBeenCalledTimes(1);
      expect(mockCanvas.capturedPointers.has(12)).toBe(false);
      input.dispose();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('T5-B-01: clears orbit drag and held keys on document visibilitychange(hidden=true) and unblocks subsequent touches', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const { mockWindow, mockCanvas } = createMockEnvironment();
    const mockDocument = {
      ...createMockTarget(),
      hidden: false,
    };
    (globalThis as { window: unknown }).window = mockWindow;
    (globalThis as { document: unknown }).document = mockDocument;

    try {
      const onOrbitDelta = vi.fn();
      const onAimStart = vi.fn();
      const onAimCancel = vi.fn();
      const onLaunch = vi.fn();

      const input = new InputManager(mockCanvas as unknown as HTMLCanvasElement, {
        onOrbitDelta,
        onAimStart,
        onAimCancel,
        onLaunch,
      });

      // Begin touch orbit drag in upper zone + hold ArrowLeft orbit key
      mockCanvas.dispatch('pointerdown', {
        pointerId: 30,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 240,
      });
      mockWindow.dispatch('keydown', { code: 'ArrowLeft', repeat: false, target: null });
      expect(mockCanvas.capturedPointers.has(30)).toBe(true);

      // Hide tab without firing window blur or pointercancel
      mockDocument.hidden = true;
      mockDocument.dispatch('visibilitychange');
      expect(mockCanvas.capturedPointers.has(30)).toBe(false);
      expect(onAimCancel).not.toHaveBeenCalled();

      // Return to foreground: heldKeys must NOT keep spinning camera, and new pointerId must launch
      mockDocument.hidden = false;
      mockDocument.dispatch('visibilitychange');
      input.update(0.016);
      expect(onOrbitDelta).not.toHaveBeenCalled();

      mockCanvas.dispatch('pointerdown', {
        pointerId: 31,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 700,
      });
      mockCanvas.dispatch('pointermove', {
        pointerId: 31,
        pointerType: 'touch',
        clientX: 200,
        clientY: 800,
      });
      mockCanvas.dispatch('pointerup', {
        pointerId: 31,
        pointerType: 'touch',
        clientX: 200,
        clientY: 800,
      });
      expect(onAimStart).toHaveBeenCalledTimes(1);
      expect(onLaunch).toHaveBeenCalledTimes(1);

      input.dispose();
      const remainingCanvas = Array.from(mockCanvas.listeners.values()).reduce((s, set) => s + set.size, 0);
      const remainingWindow = Array.from(mockWindow.listeners.values()).reduce((s, set) => s + set.size, 0);
      const remainingDoc = Array.from(mockDocument.listeners.values()).reduce((s, set) => s + set.size, 0);
      expect(remainingCanvas).toBe(0);
      expect(remainingWindow).toBe(0);
      expect(remainingDoc).toBe(0);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });

  it('T5-B-01: recovers cleanly from lostpointercapture mid-slingshot and mid-orbit', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const { mockWindow, mockCanvas } = createMockEnvironment();
    (globalThis as { window: unknown }).window = mockWindow;

    try {
      const onAimStart = vi.fn();
      const onAimCancel = vi.fn();
      const onOrbitDelta = vi.fn();

      const input = new InputManager(mockCanvas as unknown as HTMLCanvasElement, {
        onAimStart,
        onAimCancel,
        onOrbitDelta,
      });

      // 1. lostpointercapture mid-slingshot cancels aim and unblocks next pointerId
      mockCanvas.dispatch('pointerdown', {
        pointerId: 40,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 700,
      });
      expect(onAimStart).toHaveBeenCalledTimes(1);
      mockCanvas.capturedPointers.delete(40);
      mockCanvas.dispatch('lostpointercapture', { pointerId: 40 });
      expect(onAimCancel).toHaveBeenCalledTimes(1);

      // 2. lostpointercapture mid-orbit unblocks without firing onAimCancel
      mockCanvas.dispatch('pointerdown', {
        pointerId: 41,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 240,
      });
      mockCanvas.capturedPointers.delete(41);
      mockCanvas.dispatch('lostpointercapture', { pointerId: 41 });
      expect(onAimCancel).toHaveBeenCalledTimes(1);

      // Subsequent touch drag works cleanly
      mockCanvas.dispatch('pointerdown', {
        pointerId: 42,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 240,
      });
      mockCanvas.dispatch('pointermove', {
        pointerId: 42,
        pointerType: 'touch',
        clientX: 270,
        clientY: 240,
      });
      mockCanvas.dispatch('pointerup', {
        pointerId: 42,
        pointerType: 'touch',
        clientX: 270,
        clientY: 240,
      });
      expect(onOrbitDelta).toHaveBeenCalledTimes(1);

      input.dispose();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('T5-B-02: Escape cancels active slingshot drag so subsequent pointerup does NOT launch', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const { mockWindow, mockCanvas } = createMockEnvironment();
    (globalThis as { window: unknown }).window = mockWindow;

    try {
      const onAimStart = vi.fn();
      const onAimCancel = vi.fn();
      const onLaunch = vi.fn();
      const onEscapeKey = vi.fn();

      const input = new InputManager(mockCanvas as unknown as HTMLCanvasElement, {
        onAimStart,
        onAimCancel,
        onLaunch,
        onEscapeKey,
      });

      mockCanvas.dispatch('pointerdown', {
        pointerId: 50,
        pointerType: 'mouse',
        button: 0,
        clientX: 200,
        clientY: 700,
      });
      mockCanvas.dispatch('pointermove', {
        pointerId: 50,
        pointerType: 'mouse',
        button: 0,
        clientX: 200,
        clientY: 800,
      });
      expect(onAimStart).toHaveBeenCalledTimes(1);

      mockWindow.dispatch('keydown', { code: 'Escape', repeat: false, target: null });
      expect(onAimCancel).toHaveBeenCalledTimes(1);
      expect(onEscapeKey).not.toHaveBeenCalled();
      expect(mockCanvas.capturedPointers.has(50)).toBe(false);

      // Releasing pointer after Escape must NOT launch
      mockCanvas.dispatch('pointerup', {
        pointerId: 50,
        pointerType: 'mouse',
        button: 0,
        clientX: 200,
        clientY: 800,
      });
      expect(onLaunch).not.toHaveBeenCalled();

      // Escape when NOT dragging still delegates to onEscapeKey
      mockWindow.dispatch('keydown', { code: 'Escape', repeat: false, target: null });
      expect(onEscapeKey).toHaveBeenCalledTimes(1);

      input.dispose();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('T5-C2B-01: invokes onUserGesture on every pointerdown (even with active pointer) while onFirstGesture fires strictly once', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const { mockWindow, mockCanvas } = createMockEnvironment();
    (globalThis as { window: unknown }).window = mockWindow;

    try {
      const onFirstGesture = vi.fn();
      const onUserGesture = vi.fn();

      const input = new InputManager(mockCanvas as unknown as HTMLCanvasElement, {
        onFirstGesture,
        onUserGesture,
      });

      mockCanvas.dispatch('pointerdown', {
        pointerId: 60,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 700,
      });
      // Second concurrent touch while pointer 60 is still active
      mockCanvas.dispatch('pointerdown', {
        pointerId: 61,
        pointerType: 'touch',
        button: 0,
        clientX: 220,
        clientY: 680,
      });
      mockCanvas.dispatch('pointerup', {
        pointerId: 60,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 700,
      });
      // Subsequent touch gesture after release
      mockCanvas.dispatch('pointerdown', {
        pointerId: 62,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 260,
      });

      expect(onFirstGesture).toHaveBeenCalledTimes(1);
      expect(onUserGesture).toHaveBeenCalledTimes(3);

      input.dispose();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('T5-C3B-02: ignores Ctrl/Meta/Alt modified keydown chords so browser shortcuts never hijack ordnance, mute, reset, or stick orbit keys', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const { mockWindow, mockCanvas } = createMockEnvironment();
    (globalThis as { window: unknown }).window = mockWindow;

    try {
      const onOrbitDelta = vi.fn();
      const onSelectOrdnanceSlot = vi.fn();
      const onActionKey = vi.fn();
      const onResetKey = vi.fn();
      const onMuteKey = vi.fn();
      const onEscapeKey = vi.fn();
      const onAimCancel = vi.fn();

      const input = new InputManager(mockCanvas as unknown as HTMLCanvasElement, {
        onOrbitDelta,
        onSelectOrdnanceSlot,
        onActionKey,
        onResetKey,
        onMuteKey,
        onEscapeKey,
        onAimCancel,
      });

      const codes = [
        'KeyA',
        'KeyD',
        'KeyW',
        'KeyS',
        'ArrowLeft',
        'ArrowRight',
        'ArrowUp',
        'ArrowDown',
        'Digit1',
        'Digit2',
        'Digit3',
        'Digit4',
        'KeyR',
        'KeyM',
        'Space',
        'Escape',
      ];
      const modifiers = [
        { metaKey: true, ctrlKey: false, altKey: false },
        { metaKey: false, ctrlKey: true, altKey: false },
        { metaKey: false, ctrlKey: false, altKey: true },
      ];

      for (const mod of modifiers) {
        for (const code of codes) {
          const preventDefault = vi.fn();
          mockWindow.dispatch('keydown', {
            code,
            repeat: false,
            target: null,
            preventDefault,
            ...mod,
          });
          expect(preventDefault).not.toHaveBeenCalled();
        }
      }

      input.update(0.016);
      expect(onOrbitDelta).not.toHaveBeenCalled();
      expect(onSelectOrdnanceSlot).not.toHaveBeenCalled();
      expect(onActionKey).not.toHaveBeenCalled();
      expect(onResetKey).not.toHaveBeenCalled();
      expect(onMuteKey).not.toHaveBeenCalled();
      expect(onEscapeKey).not.toHaveBeenCalled();
      expect(onAimCancel).not.toHaveBeenCalled();

      // Unmodified keys (and Shift-modified keys) still work normally
      mockWindow.dispatch('keydown', { code: 'KeyD', repeat: false, shiftKey: true, target: null });
      input.update(0.016);
      expect(onOrbitDelta).toHaveBeenCalledTimes(1);
      mockWindow.dispatch('keyup', { code: 'KeyD' });

      const spacePreventDefault = vi.fn();
      mockWindow.dispatch('keydown', { code: 'Digit2', repeat: false, target: null });
      mockWindow.dispatch('keydown', { code: 'KeyR', repeat: false, target: null });
      mockWindow.dispatch('keydown', { code: 'KeyM', repeat: false, target: null });
      mockWindow.dispatch('keydown', {
        code: 'Space',
        repeat: false,
        target: null,
        preventDefault: spacePreventDefault,
      });
      mockWindow.dispatch('keydown', { code: 'Escape', repeat: false, target: null });

      expect(onSelectOrdnanceSlot).toHaveBeenCalledWith(1);
      expect(onResetKey).toHaveBeenCalledTimes(1);
      expect(onMuteKey).toHaveBeenCalledTimes(1);
      expect(onActionKey).toHaveBeenCalledTimes(1);
      expect(spacePreventDefault).toHaveBeenCalledTimes(1);
      expect(onEscapeKey).toHaveBeenCalledTimes(1);

      input.dispose();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
