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
});
