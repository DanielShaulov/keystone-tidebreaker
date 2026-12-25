import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { MaterialKind } from '../../src/core/types';
import {
  createMaterialSet,
  generateMaterialTextureBuffers,
  type ProceduralMapKind,
} from '../../src/render/ProceduralMaterials';

const ALL_MATERIAL_KINDS: readonly MaterialKind[] = [
  'limestone',
  'concrete',
  'steel',
  'timber',
  'glass',
  'brass',
];

const ALL_MAP_KINDS: readonly ProceduralMapKind[] = [
  'limestone',
  'concrete',
  'steel',
  'timber',
  'brass',
  'keystone',
  'glass',
];

describe('ProceduralMaterials (F11)', () => {
  it('constructs a complete MaterialSet in headless Node with DataTexture fallback and exact getMaterial mapping', () => {
    const mats = createMaterialSet();
    try {
      for (const kind of ALL_MATERIAL_KINDS) {
        expect(mats.getMaterial(kind)).toBe(mats[kind]);
      }
      expect(mats.keystone).toBeInstanceOf(THREE.MeshStandardMaterial);
      expect(mats.keystoneEmissive).toBeInstanceOf(THREE.MeshStandardMaterial);
      expect(mats.lanternBeacon).toBeInstanceOf(THREE.MeshStandardMaterial);
      expect(mats.darkIron).toBeInstanceOf(THREE.MeshStandardMaterial);
      expect(mats.glass).toBeInstanceOf(THREE.MeshPhysicalMaterial);

      // Deduplicated texture set: 5 full (albedo+normal+rough) + keystone (3) + glass (2) = 20
      expect(mats.textures.length).toBe(20);
      expect(mats.darkIron.normalMap).toBe(mats.steel.normalMap);
      expect(mats.darkIron.roughnessMap).toBe(mats.steel.roughnessMap);

      // Headless DataTexture fallback properties
      for (const tex of mats.textures) {
        expect(tex).toBeInstanceOf(THREE.DataTexture);
        expect(tex.generateMipmaps).toBe(true);
        expect(tex.minFilter).toBe(THREE.LinearMipmapLinearFilter);
        expect(tex.magFilter).toBe(THREE.LinearFilter);
        expect(tex.wrapS).toBe(THREE.RepeatWrapping);
        expect(tex.wrapT).toBe(THREE.RepeatWrapping);
        expect(tex.flipY).toBe(true);
        expect(tex.anisotropy).toBeGreaterThanOrEqual(1);
        expect(tex.anisotropy).toBeLessThanOrEqual(4);
      }
    } finally {
      mats.dispose();
    }
  });

  it('enforces strict SRGBColorSpace on albedo maps and NoColorSpace on normal & roughness maps', () => {
    const mats = createMaterialSet();
    try {
      const texturedStd = [
        mats.limestone,
        mats.concrete,
        mats.steel,
        mats.timber,
        mats.brass,
        mats.keystone,
      ];
      for (const mat of texturedStd) {
        expect(mat.map).not.toBeNull();
        expect(mat.map!.colorSpace).toBe(THREE.SRGBColorSpace);
        expect(mat.normalMap).not.toBeNull();
        expect(mat.normalMap!.colorSpace).toBe(THREE.NoColorSpace);
        expect(mat.roughnessMap).not.toBeNull();
        expect(mat.roughnessMap!.colorSpace).toBe(THREE.NoColorSpace);
        // Baked roughness map requires material.roughness === 1.0
        expect(mat.roughness).toBe(1.0);
      }

      expect(mats.glass.normalMap!.colorSpace).toBe(THREE.NoColorSpace);
      expect(mats.glass.roughnessMap!.colorSpace).toBe(THREE.NoColorSpace);
      expect(mats.glass.roughness).toBe(1.0);
    } finally {
      mats.dispose();
    }
  });

  it('configures glass with strictly transmission = 0 and selective bloom materials above mood thresholds', () => {
    const mats = createMaterialSet();
    try {
      expect(mats.glass.transmission).toBe(0);
      expect(mats.glass.ior).toBeCloseTo(1.52, 4);
      // Three.js MeshPhysicalMaterial derives reflectivity = 2.5 * (ior - 1) / (ior + 1)
      expect(mats.glass.reflectivity).toBeCloseTo((2.5 * 0.52) / 2.52, 3);
      expect(mats.glass.specularIntensity).toBe(1.0);
      expect(mats.glass.clearcoat).toBe(1.0);
      expect(mats.glass.transparent).toBe(true);
      expect(mats.glass.depthWrite).toBe(false);
      expect(mats.glass.opacity).toBeCloseTo(0.46, 3);

      // Selective bloom targets exceed SceneManager mood thresholds [0.86..0.98]
      expect(mats.keystoneEmissive.emissiveIntensity).toBeGreaterThan(1.5);
      expect(mats.lanternBeacon.emissiveIntensity).toBeGreaterThan(2.0);

      // Structural non-emissive materials never bloom diffusely
      for (const mat of [mats.limestone, mats.concrete, mats.steel, mats.timber, mats.brass, mats.darkIron]) {
        expect(mat.emissiveIntensity).toBe(0);
      }
    } finally {
      mats.dispose();
    }
  });

  it('generates deterministic, non-constant, valid unit-normal, seamless-wrapping textures and sanitizes non-pow2 sizes', () => {
    // Non-power-of-2 and invalid sizes sanitize cleanly to power-of-2 in [32, 1024]
    const oddBuf = generateMaterialTextureBuffers('limestone', 100, 12345);
    expect(oddBuf.width).toBe(128);
    expect(oddBuf.height).toBe(128);

    const nanBuf = generateMaterialTextureBuffers('concrete', Number.NaN, Number.NaN);
    expect(nanBuf.width).toBe(64);
    expect(nanBuf.height).toBe(64);

    for (const kind of ALL_MAP_KINDS) {
      const a = generateMaterialTextureBuffers(kind, 64, 0x13572468);
      const b = generateMaterialTextureBuffers(kind, 64, 0x13572468);

      // Deterministic bit-identical output
      expect(a.albedo).toEqual(b.albedo);
      expect(a.normal).toEqual(b.normal);
      expect(a.roughness).toEqual(b.roughness);

      // Non-constant albedo & roughness variation
      let minR = 255;
      let maxR = 0;
      let minRough = 255;
      let maxRough = 0;
      const pixelCount = a.width * a.height;

      let badNormalZCount = 0;
      let badNormalLenCount = 0;

      for (let i = 0; i < pixelCount; i++) {
        const p = i * 4;
        const ar = a.albedo[p]!;
        if (ar < minR) minR = ar;
        if (ar > maxR) maxR = ar;

        const rg = a.roughness[p]!;
        if (rg < minRough) minRough = rg;
        if (rg > maxRough) maxRough = rg;

        // Tangent-space normal validity: unit length & +Z hemisphere (B >= 128)
        const nb = a.normal[p + 2]!;
        if (nb < 128) badNormalZCount++;
        const nx = (a.normal[p]! / 255) * 2 - 1;
        const ny = (a.normal[p + 1]! / 255) * 2 - 1;
        const nz = (nb / 255) * 2 - 1;
        const len = Math.hypot(nx, ny, nz);
        if (len <= 0.95 || len >= 1.05) badNormalLenCount++;
      }

      expect(badNormalZCount).toBe(0);
      expect(badNormalLenCount).toBe(0);

      expect(maxR - minR).toBeGreaterThan(4);
      expect(maxRough - minRough).toBeGreaterThan(4);

      // Periodic edge continuity: average seam delta across x=0<->size-1 and y=0<->size-1 stays small
      const size = a.width;
      let horizSeamErr = 0;
      let vertSeamErr = 0;
      for (let k = 0; k < size; k++) {
        const left = (k * size) * 4;
        const right = (k * size + (size - 1)) * 4;
        horizSeamErr += Math.abs(a.albedo[left]! - a.albedo[right]!);

        const top = k * 4;
        const bot = ((size - 1) * size + k) * 4;
        vertSeamErr += Math.abs(a.albedo[top]! - a.albedo[bot]!);
      }
      expect(horizSeamErr / size).toBeLessThan(26);
      expect(vertSeamErr / size).toBeLessThan(26);
    }
  });

  it('supports markTexturesNeedsUpdate and strictly idempotent disposal without double-disposing shared maps', () => {
    const mats = createMaterialSet({ maxAnisotropy: 16 });
    for (const tex of mats.textures) {
      expect(tex.anisotropy).toBe(4);
    }

    const versionBefore = mats.textures.map((t) => t.version);
    mats.markTexturesNeedsUpdate();
    mats.textures.forEach((t, idx) => {
      expect(t.version).toBeGreaterThan(versionBefore[idx]!);
    });

    const texSpies = mats.textures.map((t) => vi.spyOn(t, 'dispose'));
    const steelMatSpy = vi.spyOn(mats.steel, 'dispose');
    const ironMatSpy = vi.spyOn(mats.darkIron, 'dispose');

    mats.dispose();
    mats.dispose(); // second call must be a strict no-op

    for (const spy of texSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
    expect(steelMatSpy).toHaveBeenCalledTimes(1);
    expect(ironMatSpy).toHaveBeenCalledTimes(1);
  });

  it('detaches all materials and deduplicated textures cleanly on onContextLost() while preserving usability until final dispose()', () => {
    const mats = createMaterialSet();
    const allMats: THREE.Material[] = [
      mats.limestone,
      mats.concrete,
      mats.steel,
      mats.timber,
      mats.glass,
      mats.brass,
      mats.keystone,
      mats.keystoneEmissive,
      mats.lanternBeacon,
      mats.darkIron,
    ];
    const matSpies = allMats.map((m) => vi.spyOn(m, 'dispose'));
    const texSpies = mats.textures.map((t) => vi.spyOn(t, 'dispose'));
    const versionsBeforeLoss = mats.textures.map((t) => t.version);

    mats.onContextLost();

    // Every material and deduplicated texture detached once, and textures marked needsUpdate for restore
    for (const spy of matSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
    for (let i = 0; i < texSpies.length; i++) {
      expect(texSpies[i]).toHaveBeenCalledTimes(1);
      expect(mats.textures[i]!.version).toBeGreaterThan(versionsBeforeLoss[i]!);
    }

    // MaterialSet remains live and usable after context loss/restore
    const versionsBeforeRestore = mats.textures.map((t) => t.version);
    mats.markTexturesNeedsUpdate();
    for (let i = 0; i < mats.textures.length; i++) {
      expect(mats.textures[i]!.version).toBeGreaterThan(versionsBeforeRestore[i]!);
    }

    // Final dispose() still runs cleanly once, and post-dispose onContextLost() is a strict no-op
    mats.dispose();
    mats.onContextLost();
    mats.dispose();

    for (const spy of matSpies) {
      expect(spy).toHaveBeenCalledTimes(2);
    }
    for (const spy of texSpies) {
      expect(spy).toHaveBeenCalledTimes(2);
    }
  });
});
