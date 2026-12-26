import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { MaterialKind, OrdnanceKind } from '../../src/core/types';
import { sampleWaveHeight, sampleWaveNormal } from '../../src/core/waveMath';
import { VfxSystem } from '../../src/render/VfxSystem';

function getMeshTrisPerInstance(mesh: THREE.Mesh): number {
  const geo = mesh.geometry;
  if (geo.index) return Math.floor(geo.index.count / 3);
  const pos = geo.getAttribute('position');
  return pos ? Math.floor(pos.count / 3) : 0;
}

describe('VfxSystem (F13)', () => {
  it('eagerly allocates instanceColor on all 6 InstancedMeshes, starts idle at 0 draw calls, and stays <= 12,000 max triangles', () => {
    const scene = new THREE.Scene();
    const vfx = new VfxSystem(scene);
    try {
      expect(scene.children).toContain(vfx.group);
      expect(vfx.getActiveParticleCount()).toBe(0);
      expect(vfx.getActiveDrawCallCount()).toBe(0);

      const instancedMeshes: THREE.InstancedMesh[] = [];
      let regularMeshes = 0;
      let maxTotalTris = 0;

      vfx.group.traverse((child) => {
        if (child instanceof THREE.InstancedMesh) {
          instancedMeshes.push(child);
          expect(child.instanceColor).not.toBeNull();
          expect(child.count).toBe(0);
          expect(child.visible).toBe(false);
          expect(child.frustumCulled).toBe(false);
          expect(child.castShadow).toBe(false);
          expect(child.receiveShadow).toBe(false);
          maxTotalTris += getMeshTrisPerInstance(child) * child.instanceMatrix.count;
        } else if (child instanceof THREE.Mesh) {
          regularMeshes++;
          expect(child.visible).toBe(false);
          expect(child.castShadow).toBe(false);
          maxTotalTris += getMeshTrisPerInstance(child);
        }
      });

      expect(instancedMeshes.length).toBe(6);
      expect(regularMeshes).toBe(1);
      expect(maxTotalTris).toBe(11_936);
      expect(maxTotalTris).toBeLessThanOrEqual(12_000);

      // Verify feathered additive ring material & vertex colors
      const ringMesh = instancedMeshes.find((m) => m.name === 'vfx_ring')!;
      expect(ringMesh).toBeDefined();
      const ringMat = ringMesh.material as THREE.MeshBasicMaterial;
      expect(ringMat.blending).toBe(THREE.AdditiveBlending);
      expect(ringMat.vertexColors).toBe(true);
      const ringColorAttr = ringMesh.geometry.getAttribute('color') as THREE.BufferAttribute;
      expect(ringColorAttr).toBeDefined();
      expect(ringColorAttr.count).toBe(48);
    } finally {
      vfx.dispose();
    }
  });

  it('handles all material impacts, splashes, fractures, ordnance explosions (including contracting vortex), and expires back to 0 idle', () => {
    const scene = new THREE.Scene();
    const vfx = new VfxSystem(scene);
    try {
      // Sub-threshold impulse (< 250) and tiny splash (< 0.8) are ignored
      vfx.emitImpact({
        position: { x: 0, y: 3, z: 0 },
        impulse: 249,
        materialA: 'limestone',
        materialB: 'concrete',
      });
      vfx.emitSplash({ x: 0, z: 0, speed: 0.5, mass: 100, radius: 1 });
      expect(vfx.getActiveParticleCount()).toBe(0);

      // Non-finite inputs never spawn or poison matrices
      vfx.emitImpact({
        position: { x: Number.NaN, y: 3, z: 0 },
        impulse: 5000,
        materialA: 'steel',
        materialB: 'brass',
      });
      vfx.emitExplosion({
        kind: 'breach',
        position: { x: 0, y: Infinity, z: 0 },
        radius: 6,
        strength: 50_000,
      });
      expect(vfx.getActiveParticleCount()).toBe(0);

      // All 6 materials for impact & fracture
      const materials: readonly MaterialKind[] = ['limestone', 'concrete', 'steel', 'timber', 'glass', 'brass'];
      for (const mat of materials) {
        vfx.emitImpact({
          position: { x: 1, y: 4, z: -1 },
          impulse: 6500,
          materialA: mat,
          materialB: 'concrete',
        });
        vfx.emitFracture({
          position: { x: -1, y: 5, z: 1 },
          material: mat,
          intensity: 1.0,
        });
      }

      // Splash & all 4 ordnance explosions
      vfx.emitSplash({ x: 4, z: -3, speed: 9.5, mass: 800, radius: 1.4 });
      const ordnanceKinds: readonly OrdnanceKind[] = ['slug', 'breach', 'resonance', 'vortex'];
      for (const kind of ordnanceKinds) {
        vfx.emitExplosion({
          kind,
          position: { x: 0, y: 6, z: 0 },
          radius: 7.5,
          strength: 55_000,
        });
      }

      // Trajectory preview activates arcBeadMesh + reticleMesh -> max 7 draw calls
      vfx.updateTrajectoryPreview(
        [
          { x: 0, y: 2, z: 20 },
          { x: 0, y: 6, z: 10 },
          { x: 0, y: 5, z: 0 },
        ],
        { x: 0, y: 5, z: 0 },
        true,
      );

      vfx.update(1 / 60, 1.0);
      expect(vfx.getActiveParticleCount()).toBeGreaterThan(50);
      expect(vfx.getActiveDrawCallCount()).toBe(7);

      // Verify zero NaN values in any active instanceMatrix
      let nonFiniteCount = 0;
      vfx.group.traverse((child) => {
        if (child instanceof THREE.InstancedMesh && child.count > 0) {
          const arr = child.instanceMatrix.array;
          for (let i = 0; i < child.count * 16; i++) {
            if (!Number.isFinite(arr[i]!)) nonFiniteCount++;
          }
        }
      });
      expect(nonFiniteCount).toBe(0);

      // Hide trajectory preview & advance 5.0 seconds -> all transient particles expire cleanly
      vfx.updateTrajectoryPreview([], null, false);
      for (let step = 0; step < 300; step++) {
        vfx.update(1 / 60, 1.0 + step / 60);
      }
      expect(vfx.getActiveParticleCount()).toBe(0);
      expect(vfx.getActiveDrawCallCount()).toBe(0);
    } finally {
      vfx.dispose();
    }
  });

  it('caps saturated pools cleanly under 250 rapid emissions without exceeding capacities', () => {
    const scene = new THREE.Scene();
    const vfx = new VfxSystem(scene);
    try {
      for (let i = 0; i < 250; i++) {
        vfx.emitImpact({
          position: { x: (i % 7) - 3, y: 4, z: (i % 5) - 2 },
          impulse: 12_000,
          materialA: i % 2 === 0 ? 'glass' : 'steel',
          materialB: 'limestone',
        });
        if (i % 10 === 0) {
          vfx.emitExplosion({
            kind: i % 20 === 0 ? 'vortex' : 'breach',
            position: { x: 0, y: 5, z: 0 },
            radius: 8,
            strength: 60_000,
          });
          vfx.emitSplash({ x: i % 4, z: -(i % 4), speed: 12, mass: 1200, radius: 1.5 });
        }
      }

      vfx.update(1 / 60);
      // Sum of 5 particle pool capacities = 98 + 180 + 120 + 130 + 24 = 552
      expect(vfx.getActiveParticleCount()).toBeLessThanOrEqual(552);
      expect(vfx.getActiveParticleCount()).toBeGreaterThan(200);

      vfx.reset();
      expect(vfx.getActiveParticleCount()).toBe(0);
      expect(vfx.getActiveDrawCallCount()).toBe(0);
    } finally {
      vfx.dispose();
    }
  });

  it('detaches all 6 InstancedMeshes cleanly on onContextLost while preserving backing buffers and supporting idempotent dispose', () => {
    const scene = new THREE.Scene();
    const vfx = new VfxSystem(scene);

    const instancedMeshes: THREE.InstancedMesh[] = [];
    vfx.group.traverse((child) => {
      if (child instanceof THREE.InstancedMesh) {
        instancedMeshes.push(child);
      }
    });
    expect(instancedMeshes.length).toBe(6);

    vfx.emitExplosion({
      kind: 'vortex',
      position: { x: 0, y: 5, z: 0 },
      radius: 9,
      strength: 54_000,
    });
    vfx.update(1 / 60);

    const matrixVersionsBefore = instancedMeshes.map((m) => m.instanceMatrix.version);
    const colorVersionsBefore = instancedMeshes.map((m) => m.instanceColor!.version);
    const disposeSpies = instancedMeshes.map((m) => vi.spyOn(m, 'dispose'));

    vfx.onContextLost();

    instancedMeshes.forEach((mesh, idx) => {
      expect(disposeSpies[idx]).toHaveBeenCalledTimes(1);
      expect(mesh.instanceMatrix.version).toBeGreaterThan(matrixVersionsBefore[idx]!);
      expect(mesh.instanceColor!.version).toBeGreaterThan(colorVersionsBefore[idx]!);
      expect(mesh.instanceMatrix.array.length).toBeGreaterThan(0);
    });

    vfx.onContextRestored();
    vfx.update(1 / 60);
    expect(vfx.getActiveParticleCount()).toBeGreaterThan(0);

    vfx.dispose();
    expect(scene.children).not.toContain(vfx.group);
    expect(vfx.getActiveParticleCount()).toBe(0);
    expect(vfx.getActiveDrawCallCount()).toBe(0);
    for (const mesh of instancedMeshes) {
      expect(mesh.visible).toBe(false);
      expect(mesh.count).toBe(0);
    }
    vfx.dispose(); // idempotent
  });

  it('resets active pools & trajectory preview on dispose(), clamps extreme splash radii, guards Float32 overflow, and aligns foam rings to ocean slope', () => {
    const scene = new THREE.Scene();
    const vfx = new VfxSystem(scene);
    try {
      // 1. Extreme splash radii (1e12, 2e38) must clamp cleanly without Float32 Infinity/NaN
      vfx.emitSplash({ x: 3.5, z: -2.0, speed: 10, mass: 500, radius: 1e12 });
      vfx.emitSplash({ x: -3.5, z: 2.0, speed: 10, mass: 500, radius: 2e38 });

      // 2. Float32-overflowing coordinates (1e40) must be rejected across all emitters & trajectory preview
      vfx.emitImpact({
        position: { x: 1e40, y: 5, z: 0 },
        impulse: 8000,
        materialA: 'steel',
        materialB: 'limestone',
      });
      vfx.emitExplosion({
        kind: 'vortex',
        position: { x: 1e40, y: 5, z: 0 },
        radius: 8,
        strength: 50_000,
      });
      vfx.emitSplash({ x: 1e40, z: -1e40, speed: 10, mass: 500, radius: 2 });
      vfx.updateTrajectoryPreview(
        [
          { x: 0, y: 0, z: 0 },
          { x: 1e40, y: 1e40, z: 1e40 },
        ],
        { x: 1e40, y: 1e40, z: 1e40 },
        true,
      );

      vfx.update(1 / 60, 2.5);

      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const scale = new THREE.Vector3();
      const mat = new THREE.Matrix4();
      let nonFiniteMatrixValues = 0;

      vfx.group.traverse((child) => {
        if (child instanceof THREE.InstancedMesh && child.count > 0) {
          const arr = child.instanceMatrix.array;
          for (let i = 0; i < child.count * 16; i++) {
            if (!Number.isFinite(arr[i]!)) nonFiniteMatrixValues++;
          }
          if (child.name === 'vfx_ring') {
            child.getMatrixAt(0, mat);
            mat.decompose(pos, quat, scale);
            expect(scale.x).toBeLessThan(60);
            expect(scale.y).toBeCloseTo(1, 5);
            // Water foam ring tracks wave height + 0.16m and aligns its local +Y to sampleWaveNormal
            const expectedY = sampleWaveHeight(pos.x, pos.z, 2.5) + 0.16;
            expect(pos.y).toBeCloseTo(expectedY, 4);
            const expectedNormal = sampleWaveNormal(pos.x, pos.z, 2.5);
            const ringUp = new THREE.Vector3(0, 1, 0).applyQuaternion(quat);
            expect(ringUp.x).toBeCloseTo(expectedNormal.x, 4);
            expect(ringUp.y).toBeCloseTo(expectedNormal.y, 4);
            expect(ringUp.z).toBeCloseTo(expectedNormal.z, 4);
          }
        }
      });
      expect(nonFiniteMatrixValues).toBe(0);

      // 3. Activate trajectory preview too, then dispose() while active -> all counts & visibility drop to 0/false
      vfx.updateTrajectoryPreview(
        [
          { x: 0, y: 2, z: 18 },
          { x: 0, y: 5, z: 0 },
        ],
        { x: 0, y: 5, z: 0 },
        true,
      );
      vfx.update(1 / 60, 2.6);
      expect(vfx.getActiveParticleCount()).toBeGreaterThan(0);
      expect(vfx.getActiveDrawCallCount()).toBeGreaterThan(0);

      vfx.dispose();
      expect(vfx.getActiveParticleCount()).toBe(0);
      expect(vfx.getActiveDrawCallCount()).toBe(0);
      vfx.group.traverse((child) => {
        if (child instanceof THREE.InstancedMesh) {
          expect(child.visible).toBe(false);
          expect(child.count).toBe(0);
        } else if (child instanceof THREE.Mesh) {
          expect(child.visible).toBe(false);
        }
      });
    } finally {
      vfx.dispose();
    }
  });

  it('tapers trajectory preview beads small near the camera, skips near-lens samples on full arcs, and keeps HDR colors saturated below white-clip', () => {
    const scene = new THREE.Scene();
    const vfx = new VfxSystem(scene);
    try {
      const arc = Array.from({ length: 40 }, (_, i) => {
        const u = i / 39;
        return {
          x: 0,
          y: 2.0 + 4.5 * Math.sin(u * Math.PI) + u * 2.5,
          z: 25.0 * (1 - u),
        };
      });

      vfx.updateTrajectoryPreview(arc, arc[39]!, true);
      vfx.update(1 / 60, 0.5);

      let arcMesh: THREE.InstancedMesh | null = null;
      let reticleMesh: THREE.Mesh | null = null;
      vfx.group.traverse((child) => {
        if (child instanceof THREE.InstancedMesh && child.name === 'vfx_arc_bead') {
          arcMesh = child;
        } else if (child instanceof THREE.Mesh && !(child instanceof THREE.InstancedMesh) && child.name === 'vfx_reticle') {
          reticleMesh = child;
        }
      });

      expect(arcMesh).not.toBeNull();
      expect(reticleMesh).not.toBeNull();

      const beadMesh = arcMesh!;
      const hitReticle = reticleMesh!;

      // 1. Near-lens skip & discrete count
      expect(beadMesh.visible).toBe(true);
      expect(beadMesh.count).toBe(22);
      expect(beadMesh.count).toBeLessThanOrEqual(24);
      expect(beadMesh.count).toBeGreaterThan(10);

      const mat0 = new THREE.Matrix4();
      const pos0 = new THREE.Vector3();
      const quat0 = new THREE.Quaternion();
      const nearScale = new THREE.Vector3();
      beadMesh.getMatrixAt(0, mat0);
      mat0.decompose(pos0, quat0, nearScale);
      expect(pos0.z).toBeCloseTo(arc[2]!.z, 4);

      const matLast = new THREE.Matrix4();
      const posLast = new THREE.Vector3();
      const quatLast = new THREE.Quaternion();
      const farScale = new THREE.Vector3();
      beadMesh.getMatrixAt(beadMesh.count - 1, matLast);
      matLast.decompose(posLast, quatLast, farScale);
      expect(posLast.z).toBeCloseTo(arc[39]!.z, 4);

      // 2. Perspective-compensated taper (small near lens, larger at tower)
      expect(nearScale.x).toBeGreaterThanOrEqual(0.12);
      expect(nearScale.x).toBeLessThanOrEqual(0.22);
      expect(farScale.x).toBeGreaterThanOrEqual(0.85);
      expect(farScale.x).toBeLessThanOrEqual(1.15);
      expect(farScale.x).toBeGreaterThan(nearScale.x * 4.0);

      // 3. Saturated HDR gradient (no multi-channel white clip)
      const col = new THREE.Color();
      for (let i = 0; i < beadMesh.count; i++) {
        beadMesh.getColorAt(i, col);
        expect(Math.min(col.r, col.g, col.b)).toBeLessThan(0.9);
      }

      const nearCol = new THREE.Color();
      beadMesh.getColorAt(0, nearCol);
      expect(nearCol.g).toBeGreaterThan(1.2);
      expect(nearCol.b).toBeGreaterThan(1.2);
      expect(nearCol.r).toBeLessThan(0.35);

      const farCol = new THREE.Color();
      beadMesh.getColorAt(beadMesh.count - 1, farCol);
      expect(farCol.r).toBeGreaterThan(1.5);
      expect(farCol.g).toBeGreaterThan(0.75);
      expect(farCol.b).toBeLessThan(0.35);

      // 4. Reticle visibility & molten amber HDR color
      expect(hitReticle.visible).toBe(true);
      const reticleMat = hitReticle.material as THREE.MeshBasicMaterial;
      expect(reticleMat.color.r).toBeGreaterThan(1.8);
      expect(reticleMat.color.g).toBeGreaterThan(0.85);
      expect(reticleMat.color.b).toBeLessThan(0.35);
    } finally {
      vfx.dispose();
    }
  });
});
