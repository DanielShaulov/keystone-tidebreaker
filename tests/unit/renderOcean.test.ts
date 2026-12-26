import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { MAX_SPLASH_RIPPLES } from '../../src/core/constants';
import type { LightingMood } from '../../src/core/types';
import { SEA_LEVEL, WAVE_COMPONENTS } from '../../src/core/waveMath';
import { OceanRenderer } from '../../src/render/OceanRenderer';

describe('OceanRenderer (F12)', () => {
  it('constructs a 16,800-tri radial polar mesh with Uint16 indices and strictly +Y upward CCW winding on every triangle', () => {
    const scene = new THREE.Scene();
    const ocean = new OceanRenderer(scene, 'golden');
    try {
      expect(scene.children).toContain(ocean.mesh);
      expect(ocean.mesh.castShadow).toBe(false);
      expect(ocean.mesh.receiveShadow).toBe(false);
      expect(ocean.mesh.frustumCulled).toBe(false);

      const geo = ocean.mesh.geometry;
      const pos = geo.getAttribute('position') as THREE.BufferAttribute;
      const index = geo.getIndex();
      expect(index).not.toBeNull();
      expect(index!.array).toBeInstanceOf(Uint16Array);

      expect(pos.count).toBe(8449);
      const triCount = index!.count / 3;
      expect(triCount).toBe(16_800);
      expect(triCount).toBeLessThanOrEqual(25_000);

      // Verify EVERY single triangle's geometric cross product points strictly +Y
      const a = new THREE.Vector3();
      const b = new THREE.Vector3();
      const c = new THREE.Vector3();
      const ab = new THREE.Vector3();
      const ac = new THREE.Vector3();
      const cross = new THREE.Vector3();

      let badWindingCount = 0;
      for (let t = 0; t < triCount; t++) {
        const i0 = index!.getX(t * 3);
        const i1 = index!.getX(t * 3 + 1);
        const i2 = index!.getX(t * 3 + 2);
        a.fromBufferAttribute(pos, i0);
        b.fromBufferAttribute(pos, i1);
        c.fromBufferAttribute(pos, i2);
        ab.subVectors(b, a);
        ac.subVectors(c, a);
        cross.crossVectors(ab, ac);
        if (cross.y <= 0) badWindingCount++;
      }
      expect(badWindingCount).toBe(0);
    } finally {
      ocean.dispose();
    }
  });

  it('synchronizes Gerstner wave uniforms 1:1 with WAVE_COMPONENTS and SEA_LEVEL from core/waveMath.ts', () => {
    const scene = new THREE.Scene();
    const ocean = new OceanRenderer(scene);
    try {
      const mat = ocean.mesh.material as THREE.ShaderMaterial;
      expect(mat.toneMapped).toBe(false);
      expect(mat.fog).toBe(false);
      expect(mat.transparent).toBe(false);
      expect(mat.depthWrite).toBe(true);

      expect(mat.uniforms.uSeaLevel!.value).toBe(SEA_LEVEL);
      const waveA = mat.uniforms.uWaveA!.value as THREE.Vector4[];
      const waveB = mat.uniforms.uWaveB!.value as THREE.Vector4[];
      expect(waveA.length).toBe(WAVE_COMPONENTS.length);
      expect(waveB.length).toBe(WAVE_COMPONENTS.length);

      for (let i = 0; i < WAVE_COMPONENTS.length; i++) {
        const w = WAVE_COMPONENTS[i]!;
        const k = (Math.PI * 2) / w.wavelength;
        const omega = k * w.speed;
        const horizAmp = w.steepness / k;
        const kAmp = k * w.amplitude;

        expect(waveA[i]!.x).toBeCloseTo(w.dirX, 6);
        expect(waveA[i]!.y).toBeCloseTo(w.dirZ, 6);
        expect(waveA[i]!.z).toBeCloseTo(w.amplitude, 6);
        expect(waveA[i]!.w).toBeCloseTo(k, 6);

        expect(waveB[i]!.x).toBeCloseTo(omega, 6);
        expect(waveB[i]!.y).toBeCloseTo(horizAmp, 6);
        expect(waveB[i]!.z).toBeCloseTo(kAmp, 6);
        expect(waveB[i]!.w).toBeCloseTo(w.steepness, 6);
      }
    } finally {
      ocean.dispose();
    }
  });

  it('manages 16 distinct splash ripple slots with lowest-energy eviction, resetRipples, and finite guards', () => {
    const scene = new THREE.Scene();
    const ocean = new OceanRenderer(scene);
    try {
      const mat = ocean.mesh.material as THREE.ShaderMaterial;
      const ripples = mat.uniforms.uRipples!.value as THREE.Vector4[];
      expect(ripples.length).toBe(MAX_SPLASH_RIPPLES);
      expect(new Set(ripples).size).toBe(MAX_SPLASH_RIPPLES);

      // Non-finite / non-positive inputs are safely ignored
      ocean.addRipple(Number.NaN, 0, 1.0, 1.0);
      ocean.addRipple(0, Infinity, 1.0, 1.0);
      ocean.addRipple(0, 0, 0, 1.0);
      ocean.addRipple(0, 0, -1, 1.0);
      expect(ripples.every((r) => r.w === 0)).toBe(true);

      // Fill all 16 slots (slot 3 has the lowest strength so it should be evicted by #17)
      for (let i = 0; i < MAX_SPLASH_RIPPLES; i++) {
        const strength = i === 3 ? 0.1 : 1.5;
        ocean.addRipple(i * 2, -i, strength, 10.0 + i * 0.05);
      }
      expect(ripples.every((r) => r.w > 0)).toBe(true);
      expect(ripples[3]!.w).toBeCloseTo(0.1, 5);

      // 17th ripple evicts lowest-energy slot (#3) without growing array
      ocean.addRipple(42, -17, 2.0, 11.0);
      expect(ripples.length).toBe(MAX_SPLASH_RIPPLES);
      expect(ripples[3]!.x).toBe(42);
      expect(ripples[3]!.y).toBe(-17);
      expect(ripples[3]!.z).toBe(11.0);
      expect(ripples[3]!.w).toBe(2.0);

      // Expired slot gets preferred when time advances past lifetime (4.2s)
      ocean.addRipple(99, 88, 1.2, 20.0);
      expect(ripples[0]!.x).toBe(99);
      expect(ripples[0]!.y).toBe(88);

      ocean.resetRipples();
      for (const r of ripples) {
        expect(r.w).toBe(0);
        expect(r.z).toBeLessThan(-100);
      }
    } finally {
      ocean.dispose();
    }
  });

  it('updates all 4 lighting moods, foundation radius, update(t, sunDir), and idempotent dispose cleanly', () => {
    const scene = new THREE.Scene();
    const ocean = new OceanRenderer(scene, 'golden');
    const mat = ocean.mesh.material as THREE.ShaderMaterial;

    const moods: readonly LightingMood[] = ['golden', 'emerald_noon', 'amber_dusk', 'storm_break'];
    const fogColors = new Set<number>();

    for (const mood of moods) {
      ocean.setLightingMood(mood);
      fogColors.add((mat.uniforms.uFogColor!.value as THREE.Color).getHex());
    }
    expect(fogColors.size).toBe(4);

    ocean.setFoundationRadius(10.5);
    expect(mat.uniforms.uFoundationRadius!.value).toBe(10.5);
    ocean.setFoundationRadius(999);
    expect(mat.uniforms.uFoundationRadius!.value).toBe(24.0);
    ocean.setFoundationRadius(Number.NaN);
    expect(mat.uniforms.uFoundationRadius!.value).toBe(24.0);

    // Valid & invalid sunDir handling
    ocean.update(12.5, new THREE.Vector3(3, 4, 0));
    expect(mat.uniforms.uTime!.value).toBe(12.5);
    const sunDir = mat.uniforms.uSunDir!.value as THREE.Vector3;
    expect(sunDir.x).toBeCloseTo(0.6, 5);
    expect(sunDir.y).toBeCloseTo(0.8, 5);
    expect(sunDir.z).toBeCloseTo(0, 5);

    ocean.update(Number.NaN, new THREE.Vector3(0, 0, 0));
    expect(mat.uniforms.uTime!.value).toBe(12.5);
    expect(sunDir.x).toBeCloseTo(0.6, 5);

    ocean.dispose();
    expect(scene.children).not.toContain(ocean.mesh);
    ocean.dispose(); // idempotent
  });

  it('enforces strictly ascending GLSL ES smoothstep bounds and guards against Float64/Float32 overflow in update() and addRipple()', () => {
    const scene = new THREE.Scene();
    const ocean = new OceanRenderer(scene, 'golden');
    try {
      const mat = ocean.mesh.material as THREE.ShaderMaterial;
      const combinedShader = `${mat.vertexShader}\n${mat.fragmentShader}`;

      // Parse every smoothstep(edge0, edge1, x) call and ensure edge0 < edge1 strictly
      const smoothstepRegex = /smoothstep\(\s*([^,]+?)\s*,\s*([^,]+?)\s*,/g;
      const matches = Array.from(combinedShader.matchAll(smoothstepRegex));
      expect(matches.length).toBeGreaterThanOrEqual(12);

      const evalEdge = (expr: string): number => {
        const replaced = expr.replace(/uFoundationRadius/g, '6.2').replace(/\s+/g, '');
        const parts = replaced.match(/[+-]?[^+-]+/g) ?? [];
        let sum = 0;
        for (const p of parts) {
          sum += Number(p);
        }
        return sum;
      };

      for (const m of matches) {
        const e0 = evalEdge(m[1]!);
        const e1 = evalEdge(m[2]!);
        expect(Number.isFinite(e0)).toBe(true);
        expect(Number.isFinite(e1)).toBe(true);
        expect(e0).toBeLessThan(e1);
      }

      // Extreme Float64 sunDir (1e200) must stay unit length via Math.hypot rather than overflowing lenSq -> (0,0,0)
      ocean.update(15.0, new THREE.Vector3(1e200, 1e200, 1e200));
      const sunDir = mat.uniforms.uSunDir!.value as THREE.Vector3;
      expect(sunDir.length()).toBeCloseTo(1.0, 5);
      expect(sunDir.x).toBeCloseTo(1 / Math.sqrt(3), 5);

      // Overflowing Math.hypot (1e308) and Float32-unsafe timeSec (1e40) preserve previous valid uniforms
      ocean.update(1e40, new THREE.Vector3(1e308, 1e308, 1e308));
      expect(mat.uniforms.uTime!.value).toBe(15.0);
      expect(sunDir.length()).toBeCloseTo(1.0, 5);

      // Float32-overflowing ripple coordinates/timestamps are safely rejected
      ocean.addRipple(1e40, -1e40, 1e40, 1e40);
      ocean.addRipple(2e6, 0, 1.5, 15.0);
      const ripples = mat.uniforms.uRipples!.value as THREE.Vector4[];
      expect(ripples.every((r) => r.w === 0)).toBe(true);

      // Stationary seabed bathymetry & far-field normal anti-aliasing prevent horizon/reef strobing
      expect(mat.vertexShader).toContain('varying vec2 vRestXZ;');
      expect(mat.fragmentShader).toContain('valueNoiseGrad(vRestXZ * 0.075)');
      expect(mat.fragmentShader).toContain('farWaveNormFade');
    } finally {
      ocean.dispose();
    }
  });

  it('attenuates distant behind-tower Gerstner wave bobbing via view-distance waveAtten while preserving full foreground motion', () => {
    const scene = new THREE.Scene();
    const ocean = new OceanRenderer(scene, 'golden');
    try {
      const mat = ocean.mesh.material as THREE.ShaderMaterial;
      expect(mat.vertexShader).toContain('float vViewDist = length(cameraPosition - vec3(x0, uSeaLevel, z0));');
      expect(mat.vertexShader).toContain('float waveAtten = farAtten *');
      expect(mat.vertexShader).toContain('disp.y += pA.z * s * waveAtten;');
      // Radial splash ripples remain unattenuated by behind-tower damping so tower splashes stay crisp
      expect(mat.vertexShader).toContain('disp.y += rippleHeight * farAtten;');
    } finally {
      ocean.dispose();
    }
  });
});
