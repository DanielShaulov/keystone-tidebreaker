import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlockShape, BlockSpec, MaterialKind } from '../../src/core/types';
import { generateEndlessStage } from '../../src/levels/EndlessGenerator';
import {
  BlockBatchRenderer,
  createBlockMesh,
  disposeGeometryCache,
  getGeometryCacheSize,
  onGeometryCacheContextLost,
  pruneGeometryCache,
} from '../../src/render/ArchitecturalGeometry';
import { createMaterialSet } from '../../src/render/ProceduralMaterials';

const ALL_SHAPES: readonly BlockShape[] = [
  'box',
  'beam',
  'pillar',
  'cylinder',
  'arch',
  'truss',
  'glassPane',
  'lantern',
  'keystone',
];

const SINGLE_MATERIAL_SHAPES: readonly BlockShape[] = [
  'box',
  'beam',
  'pillar',
  'cylinder',
  'arch',
  'truss',
];

function collectMeshes(obj: THREE.Object3D): THREE.Mesh[] {
  const meshes: THREE.Mesh[] = [];
  obj.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      meshes.push(child);
    }
  });
  return meshes;
}

function getTriangleCount(obj: THREE.Object3D): number {
  let tris = 0;
  for (const mesh of collectMeshes(obj)) {
    const pos = mesh.geometry.getAttribute('position');
    if (pos) tris += Math.floor(pos.count / 3);
  }
  return tris;
}

function measureLocalBounds(obj: THREE.Object3D): THREE.Vector3 {
  const box = new THREE.Box3();
  const savedPos = obj.position.clone();
  const savedRot = obj.rotation.clone();
  obj.position.set(0, 0, 0);
  obj.rotation.set(0, 0, 0);
  obj.updateMatrixWorld(true);
  box.setFromObject(obj);
  obj.position.copy(savedPos);
  obj.rotation.copy(savedRot);
  obj.updateMatrixWorld(true);
  const size = new THREE.Vector3();
  box.getSize(size);
  return size;
}

describe('ArchitecturalGeometry & BlockBatchRenderer (F11)', () => {
  afterEach(() => {
    disposeGeometryCache();
  });

  it('builds all 9 BlockShapes across multiple aspect ratios with <= 1e-3m bounding-box accuracy and anti-LEGO detail', () => {
    const mats = createMaterialSet();
    const aspectSizes: readonly { x: number; y: number; z: number }[] = [
      { x: 2.0, y: 2.0, z: 2.0 }, // cubic
      { x: 5.2, y: 0.65, z: 1.2 }, // wide beam
      { x: 1.1, y: 4.4, z: 1.1 }, // tall slender column/tower
      { x: 3.4, y: 0.32, z: 2.6 }, // thin slab
      { x: 3.6, y: 3.2, z: 0.9 }, // arch/window wall
    ];

    try {
      for (const shape of ALL_SHAPES) {
        for (let idx = 0; idx < aspectSizes.length; idx++) {
          const size = aspectSizes[idx]!;
          const spec: BlockSpec = {
            id: `${shape}_${idx}`,
            shape,
            material: shape === 'glassPane' ? 'glass' : shape === 'truss' ? 'steel' : 'limestone',
            position: { x: 1.5, y: 3.2, z: -2.0 },
            size,
            rotationY: 0.35,
          };

          const obj = createBlockMesh(spec, mats);
          expect(obj.name).toBe(spec.id);
          expect(obj.position.x).toBeCloseTo(1.5, 5);
          expect(obj.position.y).toBeCloseTo(3.2, 5);
          expect(obj.position.z).toBeCloseTo(-2.0, 5);
          expect(obj.rotation.y).toBeCloseTo(0.35, 5);

          // Exact 1:1 bounding-box accuracy in local frame
          const measured = measureLocalBounds(obj);
          expect(Math.abs(measured.x - size.x)).toBeLessThanOrEqual(1e-3);
          expect(Math.abs(measured.y - size.y)).toBeLessThanOrEqual(1e-3);
          expect(Math.abs(measured.z - size.z)).toBeLessThanOrEqual(1e-3);

          // Non-LEGO detail (> 12 tris) & per-block ceiling (<= 550 tris)
          const tris = getTriangleCount(obj);
          expect(tris).toBeGreaterThan(12);
          expect(tris).toBeLessThanOrEqual(550);

          // Geometry attribute hygiene: non-indexed, strictly (position, normal, uv), finite, unit normals
          for (const mesh of collectMeshes(obj)) {
            const geo = mesh.geometry;
            expect(geo.index).toBeNull();
            expect(Object.keys(geo.attributes).sort()).toEqual(['normal', 'position', 'uv']);

            const pos = geo.getAttribute('position') as THREE.BufferAttribute;
            const norm = geo.getAttribute('normal') as THREE.BufferAttribute;
            const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
            let nonFiniteAttrCount = 0;
            let badNormalCount = 0;
            for (let v = 0; v < pos.count; v++) {
              if (
                !Number.isFinite(pos.getX(v)) ||
                !Number.isFinite(pos.getY(v)) ||
                !Number.isFinite(pos.getZ(v)) ||
                !Number.isFinite(uv.getX(v)) ||
                !Number.isFinite(uv.getY(v))
              ) {
                nonFiniteAttrCount++;
              }
              const nLen = Math.hypot(norm.getX(v), norm.getY(v), norm.getZ(v));
              if (nLen <= 0.95 || nLen >= 1.05) {
                badNormalCount++;
              }
            }
            expect(nonFiniteAttrCount).toBe(0);
            expect(badNormalCount).toBe(0);
          }
        }
      }
    } finally {
      mats.dispose();
    }
  });

  it('enforces single-mesh opaque return, multi-material non-shadow glass/emissive parts, and isKeystone collar without doubling', () => {
    const mats = createMaterialSet();
    try {
      for (const shape of SINGLE_MATERIAL_SHAPES) {
        const obj = createBlockMesh(
          {
            id: `single_${shape}`,
            shape,
            material: 'concrete',
            position: { x: 0, y: 0, z: 0 },
            size: { x: 2, y: 2, z: 2 },
          },
          mats,
        );
        expect(obj).toBeInstanceOf(THREE.Mesh);
        expect(obj.castShadow).toBe(true);
        expect(obj.receiveShadow).toBe(true);
      }

      // Multi-material shapes have strictly 1 shadow-casting opaque child & non-shadow glass/emissive children
      for (const shape of ['glassPane', 'lantern', 'keystone'] as const) {
        const obj = createBlockMesh(
          {
            id: `multi_${shape}`,
            shape,
            material: 'brass',
            position: { x: 0, y: 0, z: 0 },
            size: { x: 2.2, y: 2.8, z: 2.2 },
            isKeystone: shape === 'keystone' ? true : false, // must NOT double-add collar on keystone shape
          },
          mats,
        );
        expect(obj).toBeInstanceOf(THREE.Group);
        const meshes = collectMeshes(obj);
        const shadowCasters = meshes.filter((m) => m.castShadow);
        const nonShadow = meshes.filter((m) => !m.castShadow);
        expect(shadowCasters.length).toBe(1);
        expect(nonShadow.length).toBeGreaterThanOrEqual(1);
        if (shape === 'keystone') {
          expect(meshes.length).toBe(2);
        }
      }

      // isKeystone on a non-keystone shape adds emissive collar while keeping exact bounds
      const keyPillar = createBlockMesh(
        {
          id: 'key_pillar',
          shape: 'pillar',
          material: 'limestone',
          position: { x: 0, y: 0, z: 0 },
          size: { x: 1.4, y: 4.0, z: 1.4 },
          isKeystone: true,
        },
        mats,
      );
      expect(keyPillar).toBeInstanceOf(THREE.Group);
      const kpMeshes = collectMeshes(keyPillar);
      expect(kpMeshes.length).toBe(2);
      expect(kpMeshes[0]!.material).toBe(mats.keystone);
      expect(kpMeshes[0]!.castShadow).toBe(true);
      expect(kpMeshes[1]!.material).toBe(mats.keystoneEmissive);
      expect(kpMeshes[1]!.castShadow).toBe(false);
      const bounds = measureLocalBounds(keyPillar);
      expect(Math.abs(bounds.x - 1.4)).toBeLessThanOrEqual(1e-3);
      expect(Math.abs(bounds.y - 4.0)).toBeLessThanOrEqual(1e-3);
      expect(Math.abs(bounds.z - 1.4)).toBeLessThanOrEqual(1e-3);
    } finally {
      mats.dispose();
    }
  });

  it('scales world-meter UVs with physical block dimensions and reuses/disposes cached geometries cleanly', () => {
    const mats = createMaterialSet();
    try {
      const small = createBlockMesh(
        { id: 's', shape: 'beam', material: 'timber', position: { x: 0, y: 0, z: 0 }, size: { x: 1, y: 0.6, z: 0.6 } },
        mats,
      ) as THREE.Mesh;
      const wide = createBlockMesh(
        { id: 'w', shape: 'beam', material: 'timber', position: { x: 0, y: 0, z: 0 }, size: { x: 6, y: 0.6, z: 0.6 } },
        mats,
      ) as THREE.Mesh;
      const wideDup = createBlockMesh(
        { id: 'w2', shape: 'beam', material: 'limestone', position: { x: 4, y: 0, z: 0 }, size: { x: 6, y: 0.6, z: 0.6 } },
        mats,
      ) as THREE.Mesh;

      const uvSpan = (geo: THREE.BufferGeometry): number => {
        const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
        let minU = Infinity;
        let maxU = -Infinity;
        for (let i = 0; i < uv.count; i++) {
          const u = uv.getX(i);
          if (u < minU) minU = u;
          if (u > maxU) maxU = u;
        }
        return maxU - minU;
      };

      expect(uvSpan(wide.geometry)).toBeGreaterThan(uvSpan(small.geometry) * 3.5);
      expect(wide.geometry).toBe(wideDup.geometry);
      expect(getGeometryCacheSize()).toBe(2);

      disposeGeometryCache();
      expect(getGeometryCacheSize()).toBe(0);
      disposeGeometryCache(); // idempotent
    } finally {
      mats.dispose();
    }
  });

  it('batches a 60-block Grand Sea Citadel well within draw-call and triangle budgets with zero-alloc pose updates & context-loss detach', () => {
    const mats = createMaterialSet();
    const blocks: BlockSpec[] = [];

    // 60-block Grand Sea Citadel spanning all 9 shapes & 6 materials (~12 archetypes)
    const add = (
      id: string,
      shape: BlockShape,
      material: MaterialKind,
      x: number,
      y: number,
      z: number,
      sx: number,
      sy: number,
      sz: number,
      isKeystone = false,
    ) => {
      blocks.push({
        id,
        shape,
        material,
        position: { x, y, z },
        size: { x: sx, y: sy, z: sz },
        isKeystone,
      });
    };

    // 12 foundation/wall limestone boxes
    for (let i = 0; i < 12; i++) add(`box_${i}`, 'box', 'limestone', i * 2, 1, 0, 2, 1.4, 2);
    // 10 concrete pillars
    for (let i = 0; i < 10; i++) add(`pil_${i}`, 'pillar', 'concrete', i * 2, 3.7, 0, 1.1, 4.0, 1.1);
    // 10 timber beams
    for (let i = 0; i < 10; i++) add(`beam_${i}`, 'beam', 'timber', i * 2, 6.2, 0, 4.2, 0.7, 1.1);
    // 6 limestone arches
    for (let i = 0; i < 6; i++) add(`arch_${i}`, 'arch', 'limestone', i * 3, 8.2, 0, 3.2, 3.0, 1.0);
    // 6 steel trusses
    for (let i = 0; i < 6; i++) add(`truss_${i}`, 'truss', 'steel', i * 3, 10.5, 0, 4.0, 1.2, 1.0);
    // 6 curtain-wall glass panes
    for (let i = 0; i < 6; i++) add(`glass_${i}`, 'glassPane', 'glass', i * 2, 4.0, 2, 2.0, 2.8, 0.28);
    // 4 turret cylinders
    for (let i = 0; i < 4; i++) add(`cyl_${i}`, 'cylinder', 'concrete', i * 3, 12.2, 0, 2.2, 2.4, 2.2);
    // 2 brass lighthouse lanterns
    add('lan_0', 'lantern', 'brass', -3, 15.0, 0, 2.2, 2.8, 2.2);
    add('lan_1', 'lantern', 'brass', 3, 15.0, 0, 2.2, 2.8, 2.2);
    // 2 primary keystone blocks + 2 keystone-flagged pillars
    add('key_0', 'keystone', 'brass', 0, 3.7, 2, 1.4, 1.6, 1.4, true);
    add('key_1', 'keystone', 'brass', 2, 3.7, 2, 1.4, 1.6, 1.4, true);
    add('kpil_0', 'pillar', 'limestone', -2, 3.7, 2, 1.1, 4.0, 1.1, true);
    add('kpil_1', 'pillar', 'limestone', 4, 3.7, 2, 1.1, 4.0, 1.1, true);

    expect(blocks.length).toBe(60);

    const batch = new BlockBatchRenderer(blocks, mats);
    try {
      const stats = batch.getStats();
      // Main + shadow building draw calls must stay <= 35 (leaving huge room under TARGET_DRAW_CALLS = 60)
      expect(stats.meshCount + stats.shadowMeshCount).toBeLessThanOrEqual(35);
      expect(stats.totalTriangles).toBeLessThanOrEqual(25_000);

      // Dynamic transform updates & NaN guard
      batch.updateBlockTransform('key_0', { x: 5, y: 9, z: -3 }, { x: 0, y: 0.7071, z: 0, w: 0.7071 });
      batch.updateBlockTransform('key_0', { x: Number.NaN, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });
      batch.commitUpdates();

      const instancedMeshes: THREE.InstancedMesh[] = [];
      batch.root.traverse((obj) => {
        if (obj instanceof THREE.InstancedMesh) instancedMeshes.push(obj);
      });
      expect(instancedMeshes.length).toBe(stats.meshCount);

      // Context-loss detaches every InstancedMesh via .dispose() cleanly
      const spies = instancedMeshes.map((m) => vi.spyOn(m, 'dispose'));
      batch.onContextLost();
      for (const spy of spies) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
      batch.onContextRestored();

      // Verify updated matrix has finite values (NaN update was ignored)
      const mat = new THREE.Matrix4();
      const keyMesh = instancedMeshes.find((m) => m.material === mats.keystone)!;
      keyMesh.getMatrixAt(0, mat);
      for (const el of mat.elements) {
        expect(Number.isFinite(el)).toBe(true);
      }
    } finally {
      batch.dispose();
      batch.dispose(); // idempotent
      mats.dispose();
    }
  });

  it('keeps extreme thin/tiny lanterns within <= 1e-3m bounds, all 9 shapes x isKeystone <= 550 tris, visible box keystone collars, and supports onGeometryCacheContextLost()', () => {
    const mats = createMaterialSet();
    try {
      // 1. Extreme thin/tiny lantern aspect ratios (regression for inverted clamp overshoot)
      const extremeLanternSizes = [
        { x: 0.06, y: 4.0, z: 4.0 },
        { x: 0.09, y: 0.09, z: 4.0 },
        { x: 0.05, y: 0.05, z: 0.05 },
        { x: 0.099, y: 2.0, z: 4.0 },
        { x: 2.2, y: 2.8, z: 2.2 },
      ];
      for (const size of extremeLanternSizes) {
        for (const isKeystone of [false, true]) {
          const obj = createBlockMesh(
            {
              id: `lan_${size.x}_${size.y}_${size.z}_${isKeystone}`,
              shape: 'lantern',
              material: 'brass',
              position: { x: 0, y: 0, z: 0 },
              size,
              isKeystone,
            },
            mats,
          );
          const measured = measureLocalBounds(obj);
          expect(Math.abs(measured.x - size.x)).toBeLessThanOrEqual(1e-3);
          expect(Math.abs(measured.y - size.y)).toBeLessThanOrEqual(1e-3);
          expect(Math.abs(measured.z - size.z)).toBeLessThanOrEqual(1e-3);
          expect(getTriangleCount(obj)).toBeLessThanOrEqual(550);
        }
      }

      // 2. Every shape x both isKeystone=false and isKeystone=true strictly <= 550 tris
      for (const shape of ALL_SHAPES) {
        for (const isKeystone of [false, true]) {
          const obj = createBlockMesh(
            {
              id: `tri_${shape}_${isKeystone}`,
              shape,
              material: shape === 'glassPane' ? 'glass' : 'limestone',
              position: { x: 0, y: 0, z: 0 },
              size: { x: 2.0, y: 2.4, z: 1.8 },
              isKeystone,
            },
            mats,
          );
          const tris = getTriangleCount(obj);
          expect(tris).toBeGreaterThan(12);
          expect(tris).toBeLessThanOrEqual(550);
          const measured = measureLocalBounds(obj);
          expect(Math.abs(measured.x - 2.0)).toBeLessThanOrEqual(1e-3);
          expect(Math.abs(measured.y - 2.4)).toBeLessThanOrEqual(1e-3);
          expect(Math.abs(measured.z - 1.8)).toBeLessThanOrEqual(1e-3);
        }
      }

      // 3. Box with isKeystone=true: emissive collar visibly protrudes past recessed waist (h >= 0.45) & soffit (h < 0.45)
      for (const [size, waistRatio] of [
        [{ x: 2.0, y: 1.8, z: 1.6 }, 0.96],
        [{ x: 3.4, y: 0.32, z: 2.6 }, 0.94],
      ] as const) {
        const keyBox = createBlockMesh(
          {
            id: `key_box_${size.y}`,
            shape: 'box',
            material: 'limestone',
            position: { x: 0, y: 0, z: 0 },
            size,
            isKeystone: true,
          },
          mats,
        );
        const meshes = collectMeshes(keyBox);
        expect(meshes.length).toBe(2);
        const collar = meshes.find((m) => m.material === mats.keystoneEmissive)!;
        expect(collar).toBeDefined();
        collar.geometry.computeBoundingBox();
        const collarSize = new THREE.Vector3();
        collar.geometry.boundingBox!.getSize(collarSize);
        expect(collarSize.x).toBeGreaterThan(waistRatio * size.x + 1e-3);
        expect(collarSize.z).toBeGreaterThan(waistRatio * size.z + 1e-3);
        expect(collarSize.x).toBeLessThan(size.x);
        expect(collarSize.z).toBeLessThan(size.z);

        const totalBounds = measureLocalBounds(keyBox);
        expect(Math.abs(totalBounds.x - size.x)).toBeLessThanOrEqual(1e-3);
        expect(Math.abs(totalBounds.y - size.y)).toBeLessThanOrEqual(1e-3);
        expect(Math.abs(totalBounds.z - size.z)).toBeLessThanOrEqual(1e-3);
      }

      // 4. onGeometryCacheContextLost() detaches all cached geometries without clearing the cache
      const cacheCountBefore = getGeometryCacheSize();
      expect(cacheCountBefore).toBeGreaterThan(0);

      const probed = createBlockMesh(
        {
          id: 'cache_probe',
          shape: 'arch',
          material: 'limestone',
          position: { x: 0, y: 0, z: 0 },
          size: { x: 2.0, y: 2.4, z: 1.8 },
        },
        mats,
      ) as THREE.Mesh;
      const geoSpy = vi.spyOn(probed.geometry, 'dispose');

      onGeometryCacheContextLost();

      expect(geoSpy).toHaveBeenCalledTimes(1);
      expect(getGeometryCacheSize()).toBe(cacheCountBefore);

      // Reusing cached entry returns exact same BufferGeometry with intact position array
      const probedAgain = createBlockMesh(
        {
          id: 'cache_probe_2',
          shape: 'arch',
          material: 'concrete',
          position: { x: 0, y: 0, z: 0 },
          size: { x: 2.0, y: 2.4, z: 1.8 },
        },
        mats,
      ) as THREE.Mesh;
      expect(probedAgain.geometry).toBe(probed.geometry);
      expect(probedAgain.geometry.getAttribute('position').count).toBeGreaterThan(0);
    } finally {
      mats.dispose();
    }
  });

  it('T5-C3B-03: bounds geometryCache growth across 65 Endless Spire waves via pruneGeometryCache(200) while preserving active mesh BufferAttributes', () => {
    disposeGeometryCache();
    const mats = createMaterialSet();
    let activeBatch: BlockBatchRenderer | null = null;
    try {
      // Edge-case argument sanitization checks
      expect(pruneGeometryCache(Number.POSITIVE_INFINITY)).toBe(0);
      expect(pruneGeometryCache(Number.NaN)).toBe(0);

      // Verify LRU recency: oldest untouched entry is evicted before recently hit entry
      const firstMesh = createBlockMesh(
        { id: 'lru_old', shape: 'box', material: 'limestone', position: { x: 0, y: 0, z: 0 }, size: { x: 1.11, y: 1.11, z: 1.11 } },
        mats,
      ) as THREE.Mesh;
      const secondMesh = createBlockMesh(
        { id: 'lru_keep', shape: 'box', material: 'limestone', position: { x: 0, y: 0, z: 0 }, size: { x: 2.22, y: 2.22, z: 2.22 } },
        mats,
      ) as THREE.Mesh;
      const oldDisposeSpy = vi.spyOn(firstMesh.geometry, 'dispose');
      const keepDisposeSpy = vi.spyOn(secondMesh.geometry, 'dispose');
      // Touch lru_old again so lru_keep becomes the oldest entry
      createBlockMesh(
        { id: 'lru_old_hit', shape: 'box', material: 'concrete', position: { x: 0, y: 0, z: 0 }, size: { x: 1.11, y: 1.11, z: 1.11 } },
        mats,
      );
      expect(pruneGeometryCache(1)).toBe(1);
      expect(getGeometryCacheSize()).toBe(1);
      expect(keepDisposeSpy).toHaveBeenCalledTimes(1);
      expect(oldDisposeSpy).not.toHaveBeenCalled();

      // Negative maxEntries clamps to 0 and clears cache cleanly
      expect(pruneGeometryCache(-10)).toBe(1);
      expect(getGeometryCacheSize()).toBe(0);

      let totalEvicted = 0;
      for (let i = 0; i < 65; i++) {
        const wave = generateEndlessStage(1337 + i, i + 1);
        activeBatch?.dispose();
        activeBatch = null;

        totalEvicted += pruneGeometryCache(200);
        expect(getGeometryCacheSize()).toBeLessThanOrEqual(200);

        activeBatch = new BlockBatchRenderer(wave.blocks, mats);
        activeBatch.commitUpdates();
      }

      // Over 65 distinct Endless waves (~550+ unbounded keys), pruning must have actively evicted stale entries
      expect(totalEvicted).toBeGreaterThan(250);
      expect(getGeometryCacheSize()).toBeLessThanOrEqual(230);

      // Active wave's InstancedMeshes retain valid non-empty BufferAttributes and finite instance matrices
      expect(activeBatch).not.toBeNull();
      let meshCount = 0;
      activeBatch!.root.traverse((obj) => {
        if (obj instanceof THREE.InstancedMesh) {
          meshCount++;
          const posAttr = obj.geometry.getAttribute('position');
          expect(posAttr).toBeDefined();
          expect(posAttr.count).toBeGreaterThan(0);
          expect(obj.count).toBeGreaterThan(0);
        }
      });
      expect(meshCount).toBeGreaterThan(0);

      // After disposing the final wave and pruning, cache sits strictly <= 200
      activeBatch!.dispose();
      activeBatch = null;
      pruneGeometryCache(200);
      expect(getGeometryCacheSize()).toBeLessThanOrEqual(200);
    } finally {
      activeBatch?.dispose();
      mats.dispose();
    }
  });
});
