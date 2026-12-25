import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FIXED_DT, ORDNANCE } from '../../src/core/constants';
import type {
  BlockSpec,
  ContactImpactEvent,
  FractureEvent,
  MaterialKind,
  OrdnanceExplosionEvent,
  OrdnanceKind,
  PhysicsStepOutput,
  SplashEvent,
  StageDefinition,
  Vec3,
} from '../../src/core/types';
import { SEA_LEVEL } from '../../src/core/waveMath';
import { PhysicsWorld } from '../../src/physics/PhysicsWorld';
import { computeDistanceOutsideSupportHull } from '../../src/physics/StructuralGraph';

function makeStage(
  blocks: BlockSpec[],
  overrides: Partial<StageDefinition> = {},
): StageDefinition {
  return {
    id: 1,
    name: 'Test Stage',
    subtitle: 'Physics Verification',
    lightingMood: 'golden',
    shotBudget: 5,
    parShots: 2,
    collapseThreshold: 0.8,
    allowedOrdnance: ['slug', 'breach', 'resonance', 'vortex'],
    foundationHeight: 2.0,
    cameraDistance: 28,
    cameraTargetY: 7,
    blocks,
    ...overrides,
  };
}

function stepMany(
  world: PhysicsWorld,
  ticks: number,
  startTime = 0,
): {
  last: PhysicsStepOutput;
  impacts: ContactImpactEvent[];
  splashes: SplashEvent[];
  fractures: FractureEvent[];
  explosions: OrdnanceExplosionEvent[];
  endTime: number;
} {
  const impacts: ContactImpactEvent[] = [];
  const splashes: SplashEvent[] = [];
  const fractures: FractureEvent[] = [];
  const explosions: OrdnanceExplosionEvent[] = [];
  let t = startTime;
  let last: PhysicsStepOutput = world.step(0, t);

  for (let i = 0; i < ticks; i++) {
    t += FIXED_DT;
    last = world.step(FIXED_DT, t);
    impacts.push(...last.impacts);
    splashes.push(...last.splashes);
    fractures.push(...last.fractures);
    explosions.push(...last.explosions);
  }

  return { last, impacts, splashes, fractures, explosions, endTime: t };
}

function assertAllFinite(output: PhysicsStepOutput): void {
  expect(Number.isFinite(output.collapseRatio)).toBe(true);
  expect(Number.isFinite(output.activeBodiesCount)).toBe(true);
  for (const pose of output.poses) {
    expect(Number.isFinite(pose.position.x)).toBe(true);
    expect(Number.isFinite(pose.position.y)).toBe(true);
    expect(Number.isFinite(pose.position.z)).toBe(true);
    expect(Number.isFinite(pose.rotation.x)).toBe(true);
    expect(Number.isFinite(pose.rotation.y)).toBe(true);
    expect(Number.isFinite(pose.rotation.z)).toBe(true);
    expect(Number.isFinite(pose.rotation.w)).toBe(true);
    expect(Number.isFinite(pose.linearSpeed)).toBe(true);
    expect(Number.isFinite(pose.submergedRatio)).toBe(true);
  }
  for (const p of output.projectilePoses) {
    expect(Number.isFinite(p.position.x)).toBe(true);
    expect(Number.isFinite(p.position.y)).toBe(true);
    expect(Number.isFinite(p.position.z)).toBe(true);
    expect(Number.isFinite(p.fuseRemaining)).toBe(true);
  }
}

describe('Milestone M2 — Rapier3D Physics, StructuralGraph, Buoyancy & Ordnance', () => {
  const activeWorlds: PhysicsWorld[] = [];

  function trackWorld(w = new PhysicsWorld()): PhysicsWorld {
    activeWorlds.push(w);
    return w;
  }

  beforeAll(async () => {
    await PhysicsWorld.initRapier();
  });

  afterEach(() => {
    while (activeWorlds.length > 0) {
      activeWorlds.pop()!.dispose();
    }
  });

  // Suite 1: Rapier Lifecycle & Teardown
  describe('1. Rapier Lifecycle, Teardown & Input Sanitization', () => {
    it('initRapier is idempotent across concurrent and sequential calls', async () => {
      await Promise.all([
        PhysicsWorld.initRapier(),
        PhysicsWorld.initRapier(),
        PhysicsWorld.initRapier(),
      ]);
      await PhysicsWorld.initRapier();
      expect(true).toBe(true);
    });

    it('handles 10x stage reload cycles, double dispose, and pre-load/post-dispose calls safely', () => {
      const world = trackWorld();

      // Pre-load neutral outputs
      expect(world.fireOrdnance('slug', { x: 0, y: 5, z: 10 }, { x: 0, y: 0, z: -20 })).toBe('');
      expect(world.detonateActiveBreach()).toBe(false);
      expect(world.predictTrajectory('slug', { x: 0, y: 5, z: 10 }, { x: 0, y: 0, z: -20 })).toEqual({
        points: [],
        hitPoint: null,
        hitBlockId: null,
      });
      expect(world.getCollapseMetrics()).toEqual({
        collapseRatio: 0,
        totalMass: 0,
        collapsedMass: 0,
        submergedCount: 0,
        totalCount: 0,
      });
      const preStep = world.step(FIXED_DT, FIXED_DT);
      expect(preStep.poses).toHaveLength(0);
      expect(preStep.allSettled).toBe(true);

      const stage = makeStage([
        {
          id: 'found',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1, z: 0 },
          size: { x: 10, y: 2, z: 10 },
          isStaticFoundation: true,
        },
        {
          id: 'blk',
          shape: 'box',
          material: 'limestone',
          position: { x: 0, y: 3, z: 0 },
          size: { x: 2, y: 2, z: 2 },
        },
      ]);

      for (let i = 0; i < 10; i++) {
        world.loadStage(stage);
        world.fireOrdnance('slug', { x: 0, y: 3, z: 12 }, { x: 0, y: 0, z: -30 });
        const out = world.step(FIXED_DT, FIXED_DT);
        assertAllFinite(out);
      }

      // Double dispose is idempotent
      world.dispose();
      world.dispose();

      // Post-dispose neutral outputs
      expect(world.fireOrdnance('slug', { x: 0, y: 5, z: 10 }, { x: 0, y: 0, z: -20 })).toBe('');
      expect(world.detonateActiveBreach()).toBe(false);
      expect(world.step(FIXED_DT, FIXED_DT).poses).toHaveLength(0);
      expect(world.getCollapseMetrics().totalCount).toBe(0);
    });

    it('sanitizes NaN, Infinity, and extreme velocities without throwing or poisoning state', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage([
          {
            id: 'found',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 1, z: 0 },
            size: { x: 10, y: 2, z: 10 },
            isStaticFoundation: true,
          },
          {
            id: 'b1',
            shape: 'box',
            material: 'limestone',
            position: { x: 0, y: 3, z: 0 },
            size: { x: 2, y: 2, z: 2 },
            bondStrengthMultiplier: Number.NaN,
          },
          {
            id: 'tiny_guard',
            shape: 'pillar',
            material: 'timber',
            position: { x: 3, y: 2.1, z: 0 },
            size: { x: 0.001, y: 0, z: -2 },
          },
        ]),
      );

      expect(world.fireOrdnance('slug', { x: Number.NaN, y: 3, z: 10 }, { x: 0, y: 0, z: -20 })).toBe('');
      expect(
        world.fireOrdnance('slug', { x: 0, y: 3, z: 10 }, { x: 0, y: Number.POSITIVE_INFINITY, z: -20 }),
      ).toBe('');
      expect(
        world.predictTrajectory('slug', { x: Number.NaN, y: 3, z: 10 }, { x: 0, y: 0, z: -20 }),
      ).toEqual({ points: [], hitPoint: null, hitBlockId: null });

      // Extreme finite speed clamped safely
      const extremeId = world.fireOrdnance('slug', { x: 0, y: 3, z: 25 }, { x: 0, y: 0, z: -99_999 });
      expect(extremeId).not.toBe('');

      const outNaN = world.step(Number.NaN, Number.POSITIVE_INFINITY);
      assertAllFinite(outNaN);
      const outNeg = world.step(-0.5, Number.NaN);
      assertAllFinite(outNeg);
      const res = stepMany(world, 30);
      assertAllFinite(res.last);
    });
  });

  // Suite 2: Empty & Foundation-Only Stages
  describe('2. Empty & Foundation-Only Stages', () => {
    it('handles empty blocks array cleanly and settles after 0.7s', () => {
      const world = trackWorld();
      world.loadStage(makeStage([]));

      expect(world.getCollapseMetrics()).toEqual({
        collapseRatio: 0,
        totalMass: 0,
        collapsedMass: 0,
        submergedCount: 0,
        totalCount: 0,
      });

      const res = stepMany(world, 45); // 0.75s > 0.65s
      assertAllFinite(res.last);
      expect(res.last.collapseRatio).toBe(0);
      expect(res.last.allSettled).toBe(true);
    });

    it('handles foundation-only stage with zero destructible mass and settles cleanly', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage([
          {
            id: 'found',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 1, z: 0 },
            size: { x: 14, y: 2, z: 14 },
            isStaticFoundation: true,
          },
        ]),
      );

      const metrics = world.getCollapseMetrics();
      expect(metrics.totalMass).toBe(0);
      expect(metrics.totalCount).toBe(0);
      expect(metrics.collapseRatio).toBe(0);

      const res = stepMany(world, 45);
      expect(res.last.allSettled).toBe(true);
      expect(res.fractures).toHaveLength(0);
    });
  });

  // Suite 3: Resting Stability (0% False Fracture)
  describe('3. Resting Stability (0% False Fracture)', () => {
    it('keeps a 5-story tower with rotated blocks and cantilevered balcony 100% intact for 5s', () => {
      const blocks: BlockSpec[] = [
        {
          id: 'found',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1, z: 0 },
          size: { x: 16, y: 2, z: 16 },
          isStaticFoundation: true,
        },
      ];

      // 5-story stone/concrete tower
      let y = 2.0;
      for (let floor = 0; floor < 5; floor++) {
        const pillarH = 2.6;
        const slabH = 0.7;
        blocks.push(
          {
            id: `pL_${floor}`,
            shape: 'pillar',
            material: floor === 0 ? 'concrete' : 'limestone',
            position: { x: -2.2, y: y + pillarH * 0.5, z: 0 },
            size: { x: 1.0, y: pillarH, z: 1.0 },
          },
          {
            id: `pR_${floor}`,
            shape: 'pillar',
            material: floor === 0 ? 'concrete' : 'limestone',
            position: { x: 2.2, y: y + pillarH * 0.5, z: 0 },
            size: { x: 1.0, y: pillarH, z: 1.0 },
          },
          {
            id: `slab_${floor}`,
            shape: 'beam',
            material: 'limestone',
            position: { x: 0, y: y + pillarH + slabH * 0.5, z: 0 },
            size: { x: 6.2, y: slabH, z: 2.4 },
          },
        );
        y += pillarH + slabH;
      }

      // Cantilevered balcony protruding on +X at floor 2
      blocks.push({
        id: 'cantilever_balcony',
        shape: 'beam',
        material: 'concrete',
        position: { x: 4.6, y: 2.0 + 3.3 + 2.6 + 0.35, z: 0 },
        size: { x: 3.0, y: 0.7, z: 2.0 },
      });

      // Rotated architectural blocks sitting on foundation
      blocks.push(
        {
          id: 'rot_30',
          shape: 'box',
          material: 'limestone',
          position: { x: -5.5, y: 3.0, z: 3.5 },
          size: { x: 1.8, y: 2.0, z: 1.2 },
          rotationY: Math.PI / 6,
        },
        {
          id: 'rot_60',
          shape: 'box',
          material: 'limestone',
          position: { x: -5.5, y: 4.5, z: 3.5 },
          size: { x: 1.6, y: 1.0, z: 1.1 },
          rotationY: Math.PI / 3,
        },
      );

      const initialById = new Map<string, Vec3>(blocks.map((b) => [b.id, b.position]));

      const world = trackWorld();
      world.loadStage(makeStage(blocks));

      const res = stepMany(world, 300); // 5.0s
      assertAllFinite(res.last);
      expect(res.fractures).toHaveLength(0);
      expect(res.last.collapseRatio).toBe(0);
      expect(res.last.allSettled).toBe(true);

      let maxDrift = 0;
      for (const pose of res.last.poses) {
        const init = initialById.get(pose.id)!;
        const drift = Math.hypot(
          pose.position.x - init.x,
          pose.position.y - init.y,
          pose.position.z - init.z,
        );
        if (drift > maxDrift) maxDrift = drift;
      }
      expect(maxDrift).toBeLessThan(0.05);
    });
  });

  // Suite 4: Partially Submerged Pier Baseline
  describe('4. Partially Submerged Pier Baseline', () => {
    it('starts at collapseRatio 0 with zero rest-splash spam for partially submerged timber pier', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage(
          [
            {
              id: 'seabed_plinth',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: -1.3, z: 0 },
              size: { x: 10, y: 1.0, z: 10 },
              isStaticFoundation: true,
            },
            {
              id: 'pier_piling',
              shape: 'pillar',
              material: 'timber',
              position: { x: 0, y: 0.2, z: 0 },
              size: { x: 1.4, y: 2.0, z: 1.4 },
            },
            {
              id: 'pier_deck',
              shape: 'beam',
              material: 'timber',
              position: { x: 0, y: 1.6, z: 0 },
              size: { x: 5.0, y: 0.8, z: 3.0 },
            },
          ],
          { foundationHeight: -0.8 },
        ),
      );

      expect(world.getCollapseMetrics().collapseRatio).toBe(0);
      const res = stepMany(world, 180); // 3.0s
      assertAllFinite(res.last);
      expect(res.last.collapseRatio).toBe(0);
      expect(res.splashes).toHaveLength(0);
      expect(res.fractures).toHaveLength(0);
    });
  });

  // Suite 5: Cascading Collapse & Zero Floating Blocks
  describe('5. Cascading Collapse & Zero Floating Blocks', () => {
    it('collapses a multi-story 2-pillar tower >= 80% with zero floating sleeping blocks when 1 ground pillar is sheared', () => {
      const blocks: BlockSpec[] = [
        {
          id: 'found',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1.0, z: 0 },
          size: { x: 10, y: 2.0, z: 6 },
          isStaticFoundation: true,
        },
      ];

      let y = 2.0;
      for (let floor = 0; floor < 4; floor++) {
        const pillarH = 2.6;
        const slabH = 0.8;
        blocks.push(
          {
            id: `pL_${floor}`,
            shape: 'pillar',
            material: 'limestone',
            position: { x: -2.4, y: y + pillarH * 0.5, z: 0 },
            size: { x: 0.9, y: pillarH, z: 0.9 },
          },
          {
            id: `pR_${floor}`,
            shape: 'pillar',
            material: 'limestone',
            position: { x: 2.4, y: y + pillarH * 0.5, z: 0 },
            size: { x: 0.9, y: pillarH, z: 0.9 },
          },
          {
            id: `slab_${floor}`,
            shape: 'beam',
            material: 'limestone',
            position: { x: 0, y: y + pillarH + slabH * 0.5, z: 0 },
            size: { x: 6.0, y: slabH, z: 2.2 },
          },
        );
        y += pillarH + slabH;
      }

      const world = trackWorld();
      world.loadStage(makeStage(blocks));

      // Aim Tungsten Slug directly at left ground pillar pL_0 (x=-2.4, y=3.3, z=0)
      world.fireOrdnance('slug', { x: -2.4, y: 3.3, z: 14 }, { x: 0, y: 1.2, z: -42 });

      const res = stepMany(world, 420); // 7.0s
      assertAllFinite(res.last);

      expect(res.fractures.length).toBeGreaterThanOrEqual(4);
      expect(res.last.collapseRatio).toBeGreaterThanOrEqual(0.8);

      // Verify ZERO floating sleeping blocks remained high in the air
      for (const pose of res.last.poses) {
        if (pose.id === 'found') continue;
        if (pose.sleeping) {
          expect(pose.position.y).toBeLessThan(8.5);
        }
      }
    });
  });

  // Suite 6: Keystone Cascade Sensitivity
  describe('6. Keystone Cascade Sensitivity', () => {
    it('triggers keystone unloading and collapses supported arch/span when brass keystone is struck', () => {
      const blocks: BlockSpec[] = [
        {
          id: 'found',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1.0, z: 0 },
          size: { x: 14, y: 2.0, z: 6 },
          isStaticFoundation: true,
        },
        {
          id: 'pier_L',
          shape: 'pillar',
          material: 'limestone',
          position: { x: -3.6, y: 3.5, z: 0 },
          size: { x: 1.2, y: 3.0, z: 1.6 },
        },
        {
          id: 'pier_R',
          shape: 'pillar',
          material: 'limestone',
          position: { x: 3.6, y: 3.5, z: 0 },
          size: { x: 1.2, y: 3.0, z: 1.6 },
        },
        {
          id: 'arch_L',
          shape: 'beam',
          material: 'limestone',
          position: { x: -2.4, y: 5.5, z: 0 },
          size: { x: 2.4, y: 1.0, z: 1.6 },
        },
        {
          id: 'keystone_center',
          shape: 'keystone',
          material: 'brass',
          position: { x: 0, y: 5.5, z: 0 },
          size: { x: 2.4, y: 1.0, z: 1.6 },
          isKeystone: true,
        },
        {
          id: 'arch_R',
          shape: 'beam',
          material: 'limestone',
          position: { x: 2.4, y: 5.5, z: 0 },
          size: { x: 2.4, y: 1.0, z: 1.6 },
        },
        {
          id: 'crown_mid',
          shape: 'box',
          material: 'limestone',
          position: { x: 0, y: 7.0, z: 0 },
          size: { x: 3.6, y: 2.0, z: 1.5 },
        },
        {
          id: 'crown_upper',
          shape: 'box',
          material: 'limestone',
          position: { x: 0, y: 9.0, z: 0 },
          size: { x: 3.0, y: 2.0, z: 1.5 },
        },
        {
          id: 'crown_lantern',
          shape: 'lantern',
          material: 'limestone',
          position: { x: 0, y: 10.6, z: 0 },
          size: { x: 1.8, y: 1.2, z: 1.8 },
        },
      ];

      const world = trackWorld();
      world.loadStage(makeStage(blocks));

      // First verify intact arch holds cleanly at rest
      const rest = stepMany(world, 60);
      expect(rest.fractures).toHaveLength(0);
      expect(rest.last.collapseRatio).toBe(0);

      // Strike the brass keystone directly
      world.fireOrdnance('slug', { x: 0, y: 5.5, z: 13 }, { x: 0, y: 1.0, z: -40 });
      const res = stepMany(world, 360, rest.endTime);
      assertAllFinite(res.last);

      const keystoneFracture = res.fractures.some((f) => f.material === 'brass' && f.intensity >= 0.9);
      expect(keystoneFracture).toBe(true);
      expect(res.last.collapseRatio).toBeGreaterThanOrEqual(0.75);
    });
  });

  // Suite 7: Archimedes Buoyancy — Float vs Sink
  describe('7. Archimedes Buoyancy — Float vs Sink Across All 6 Materials', () => {
    it('floats timber stably & settles while all 5 denser materials sink smoothly with zero NaN', () => {
      const materials: MaterialKind[] = [
        'timber',
        'limestone',
        'concrete',
        'steel',
        'glass',
        'brass',
      ];
      const blocks: BlockSpec[] = materials.map((mat, idx) => ({
        id: `drop_${mat}`,
        shape: 'box',
        material: mat,
        position: { x: (idx - 2.5) * 4.0, y: 6.0, z: 0 },
        size: { x: 1.6, y: 1.2, z: 1.6 },
      }));

      const world = trackWorld();
      world.loadStage(makeStage(blocks));

      const maxYById = new Map<string, number>();
      let last!: PhysicsStepOutput;
      let t = 0;

      for (let i = 0; i < 360; i++) {
        t += FIXED_DT;
        last = world.step(FIXED_DT, t);
        assertAllFinite(last);
        for (const pose of last.poses) {
          const prevMax = maxYById.get(pose.id) ?? -Infinity;
          if (pose.position.y > prevMax) maxYById.set(pose.id, pose.position.y);
        }
      }

      const poseById = new Map(last.poses.map((p) => [p.id, p]));

      // Timber floats near sea level and reaches calm floating equilibrium
      const timber = poseById.get('drop_timber')!;
      expect(timber.position.y).toBeGreaterThan(-1.2);
      expect(timber.position.y).toBeLessThan(1.2);
      expect(timber.submergedRatio).toBeGreaterThanOrEqual(0.35);
      expect(timber.submergedRatio).toBeLessThanOrEqual(0.85);
      expect(maxYById.get('drop_timber')!).toBeLessThanOrEqual(6.2);

      // All 5 heavier materials sink cleanly below -3m with zero slingshot ejection
      for (const heavyMat of ['limestone', 'concrete', 'steel', 'glass', 'brass'] as const) {
        const pose = poseById.get(`drop_${heavyMat}`)!;
        expect(pose.position.y).toBeLessThan(-3.0);
        expect(maxYById.get(`drop_${heavyMat}`)!).toBeLessThanOrEqual(6.2);
      }

      // Now verify timber-only floating scene reaches allSettled === true
      const timberOnly = trackWorld();
      timberOnly.loadStage(
        makeStage([
          {
            id: 'crate',
            shape: 'box',
            material: 'timber',
            position: { x: 0, y: 5.0, z: 0 },
            size: { x: 1.8, y: 1.2, z: 1.8 },
          },
        ]),
      );
      const settleRun = stepMany(timberOnly, 360);
      expect(settleRun.last.allSettled).toBe(true);
    });
  });

  // Suite 8: Splash Debouncing
  describe('8. Splash Debouncing & Entry Speed Scaling', () => {
    it('emits exactly 1 splash on entry for a bobbing timber block and scales speed with drop height', () => {
      const slowWorld = trackWorld();
      slowWorld.loadStage(
        makeStage([
          {
            id: 'timber_slow',
            shape: 'box',
            material: 'timber',
            position: { x: 0, y: 2.2, z: 0 },
            size: { x: 1.6, y: 1.2, z: 1.6 },
          },
        ]),
      );
      const slowRun = stepMany(slowWorld, 240); // 4.0s
      expect(slowRun.splashes).toHaveLength(1);

      const fastWorld = trackWorld();
      fastWorld.loadStage(
        makeStage([
          {
            id: 'timber_fast',
            shape: 'box',
            material: 'timber',
            position: { x: 0, y: 9.0, z: 0 },
            size: { x: 1.6, y: 1.2, z: 1.6 },
          },
        ]),
      );
      const fastRun = stepMany(fastWorld, 240);
      expect(fastRun.splashes).toHaveLength(1);
      expect(fastRun.splashes[0]!.speed).toBeGreaterThan(slowRun.splashes[0]!.speed * 1.4);
    });
  });

  // Suite 9: Ordnance 1 — Tungsten Slug + CCD
  describe('9. Ordnance 1 — Tungsten Slug & CCD vs Thin 0.25m Glass Pane', () => {
    it('hits a thin 0.25m glassPane at 46 m/s without CCD tunneling, shatters bonds, and retires', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage([
          {
            id: 'found',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 1.0, z: 0 },
            size: { x: 10, y: 2.0, z: 10 },
            isStaticFoundation: true,
          },
          {
            id: 'thin_glass',
            shape: 'glassPane',
            material: 'glass',
            position: { x: 0, y: 4.0, z: 0 },
            size: { x: 4.0, y: 4.0, z: 0.25 },
          },
        ]),
      );

      const projId = world.fireOrdnance('slug', { x: 0, y: 4.0, z: 16 }, { x: 0, y: 1.6, z: -46 });
      expect(projId).toMatch(/^proj_\d+$/);

      const res = stepMany(world, 200);
      assertAllFinite(res.last);

      expect(res.impacts.length).toBeGreaterThan(0);
      expect(res.fractures.some((f) => f.material === 'glass')).toBe(true);
      expect(res.explosions.some((e) => e.kind === 'slug')).toBe(true);
      expect(res.last.projectilePoses).toHaveLength(0);
    });
  });

  // Suite 10: Ordnance 2 — Breach Charge
  describe('10. Ordnance 2 — Breach Charge (Sticky, Auto-Fuse & Manual Detonate)', () => {
    it('sticks to a moving/falling host block and auto-detonates at 1.2s', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage([
          {
            id: 'found',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 1.0, z: 0 },
            size: { x: 12, y: 2.0, z: 12 },
            isStaticFoundation: true,
          },
          {
            id: 'host_block',
            shape: 'box',
            material: 'limestone',
            position: { x: 0, y: 9.0, z: 0 },
            size: { x: 2.6, y: 2.0, z: 2.6 },
          },
          {
            id: 'nearby_wall',
            shape: 'box',
            material: 'limestone',
            position: { x: 3.0, y: 3.0, z: 0 },
            size: { x: 1.5, y: 2.0, z: 2.0 },
          },
        ]),
      );

      // Fire breach into falling host_block
      world.fireOrdnance('breach', { x: 0, y: 9.0, z: 6.5 }, { x: 0, y: 0.5, z: -26 });

      let attachedYStart: number | null = null;
      let attachedYEnd: number | null = null;
      let sawArmed = false;
      const explosions: OrdnanceExplosionEvent[] = [];
      const fractures: FractureEvent[] = [];

      let t = 0;
      for (let i = 0; i < 140; i++) {
        t += FIXED_DT;
        const out = world.step(FIXED_DT, t);
        explosions.push(...out.explosions);
        fractures.push(...out.fractures);
        const breachPose = out.projectilePoses.find((p) => p.kind === 'breach');
        if (breachPose?.armed) {
          sawArmed = true;
          if (attachedYStart === null) attachedYStart = breachPose.position.y;
          attachedYEnd = breachPose.position.y;
        }
      }

      expect(sawArmed).toBe(true);
      expect(attachedYStart).not.toBeNull();
      expect(attachedYEnd).not.toBeNull();
      // Breach rode the falling block downward before detonation
      expect(attachedYStart! - attachedYEnd!).toBeGreaterThan(1.5);
      expect(explosions.some((e) => e.kind === 'breach')).toBe(true);
      expect(fractures.length).toBeGreaterThan(0);
    });

    it('detonateActiveBreach detonates early, returns false when none armed, and preserves events for next step', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage([
          {
            id: 'found',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 1.0, z: 0 },
            size: { x: 12, y: 2.0, z: 12 },
            isStaticFoundation: true,
          },
          {
            id: 'target_block',
            shape: 'box',
            material: 'limestone',
            position: { x: 0, y: 3.2, z: 0 },
            size: { x: 2.4, y: 2.4, z: 2.4 },
          },
        ]),
      );

      expect(world.detonateActiveBreach()).toBe(false);

      world.fireOrdnance('breach', { x: 0, y: 3.2, z: 8.0 }, { x: 0, y: 0.6, z: -26 });

      let armed = false;
      let t = 0;
      for (let i = 0; i < 40; i++) {
        t += FIXED_DT;
        const out = world.step(FIXED_DT, t);
        if (out.projectilePoses.some((p) => p.kind === 'breach' && p.armed)) {
          armed = true;
          break;
        }
      }
      expect(armed).toBe(true);
      expect(world.hasArmedBreach()).toBe(true);

      // Manual early detonation
      expect(world.detonateActiveBreach()).toBe(true);
      expect(world.hasArmedBreach()).toBe(false);
      expect(world.detonateActiveBreach()).toBe(false);

      // Next step MUST emit the preserved breach explosion & fracture events
      t += FIXED_DT;
      const nextOut = world.step(FIXED_DT, t);
      expect(nextOut.explosions.some((e) => e.kind === 'breach')).toBe(true);
      expect(nextOut.fractures.length).toBeGreaterThan(0);
    });
  });

  // Suite 11: Ordnance 3 — Resonance Impactor
  describe('11. Ordnance 3 — Resonance Impactor Multi-Bounce & Steel Shear', () => {
    it('ricochets >= 2 times inside a steel/concrete corridor and shears steel bonds', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage([
          {
            id: 'found',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 1.0, z: 0 },
            size: { x: 14, y: 2.0, z: 14 },
            isStaticFoundation: true,
          },
          {
            id: 'wall_L',
            shape: 'box',
            material: 'steel',
            position: { x: -2.4, y: 4.0, z: 0 },
            size: { x: 0.9, y: 4.0, z: 8.0 },
          },
          {
            id: 'wall_R',
            shape: 'box',
            material: 'steel',
            position: { x: 2.4, y: 4.0, z: 0 },
            size: { x: 0.9, y: 4.0, z: 8.0 },
          },
          {
            id: 'steel_roof',
            shape: 'beam',
            material: 'steel',
            position: { x: 0, y: 6.4, z: 0 },
            size: { x: 5.7, y: 0.8, z: 6.0 },
          },
        ]),
      );

      // Fire angled down the steel corridor so it pings back and forth between walls
      world.fireOrdnance('resonance', { x: -0.6, y: 3.8, z: 8.0 }, { x: 12.0, y: 1.2, z: -26.0 });

      const res = stepMany(world, 180);
      assertAllFinite(res.last);

      const resonancePings = res.explosions.filter((e) => e.kind === 'resonance');
      expect(resonancePings.length).toBeGreaterThanOrEqual(2);
      expect(res.fractures.some((f) => f.material === 'steel')).toBe(true);
    });
  });

  // Suite 12: Ordnance 4 — Vortex Imploder
  describe('12. Ordnance 4 — Vortex Imploder (Inward Pull + Outward Snap)', () => {
    it('pulls surrounding blocks inward during 0.55s implosion then snaps outward shearing bonds', () => {
      const blocks: BlockSpec[] = [
        {
          id: 'found',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1.0, z: 0 },
          size: { x: 20, y: 2.0, z: 20 },
          isStaticFoundation: true,
        },
        // Central target pillar that arms the vortex
        {
          id: 'center_post',
          shape: 'pillar',
          material: 'limestone',
          position: { x: 0, y: 3.0, z: 0 },
          size: { x: 1.0, y: 2.0, z: 1.0 },
        },
        // 4 surrounding free blocks on diagonal ring (distance ~4.95m from center_post, clear firing lane along x=0)
        {
          id: 'ring_NE',
          shape: 'box',
          material: 'timber',
          position: { x: 3.5, y: 3.1, z: -3.5 },
          size: { x: 1.2, y: 1.2, z: 1.2 },
        },
        {
          id: 'ring_NW',
          shape: 'box',
          material: 'timber',
          position: { x: -3.5, y: 3.1, z: -3.5 },
          size: { x: 1.2, y: 1.2, z: 1.2 },
        },
        {
          id: 'ring_SE',
          shape: 'box',
          material: 'timber',
          position: { x: 3.5, y: 3.1, z: 3.5 },
          size: { x: 1.2, y: 1.2, z: 1.2 },
        },
        {
          id: 'ring_SW',
          shape: 'box',
          material: 'timber',
          position: { x: -3.5, y: 3.1, z: 3.5 },
          size: { x: 1.2, y: 1.2, z: 1.2 },
        },
      ];

      const world = trackWorld();
      world.loadStage(makeStage(blocks));

      // Let ring blocks settle briefly
      const settle = stepMany(world, 30);
      const ringIds = new Set(['ring_NE', 'ring_NW', 'ring_SE', 'ring_SW']);

      const avgRingDist = (out: PhysicsStepOutput, cx: number, cz: number): number => {
        let sum = 0;
        let count = 0;
        for (const p of out.poses) {
          if (ringIds.has(p.id)) {
            sum += Math.hypot(p.position.x - cx, p.position.z - cz);
            count++;
          }
        }
        return count > 0 ? sum / count : 0;
      };

      // Fire vortex directly at center_post
      world.fireOrdnance('vortex', { x: 0, y: 3.0, z: 9.0 }, { x: 0, y: 0.7, z: -26 });

      let coreX = 0;
      let coreZ = 0;
      let armedAvgDist = -1;
      let minAvgDistBeforeSnap = Infinity;
      let snapped = false;
      const explosions: OrdnanceExplosionEvent[] = [];
      const fractures: FractureEvent[] = [];

      let t = settle.endTime;
      for (let i = 0; i < 120; i++) {
        t += FIXED_DT;
        const out = world.step(FIXED_DT, t);
        explosions.push(...out.explosions);
        fractures.push(...out.fractures);

        const vPose = out.projectilePoses.find((p) => p.kind === 'vortex' && p.armed);
        if (vPose && armedAvgDist < 0) {
          coreX = vPose.position.x;
          coreZ = vPose.position.z;
          armedAvgDist = avgRingDist(out, coreX, coreZ);
        }

        if (out.explosions.some((e) => e.kind === 'vortex')) {
          snapped = true;
          break;
        }

        if (armedAvgDist > 0) {
          const d = avgRingDist(out, coreX, coreZ);
          if (d < minAvgDistBeforeSnap) minAvgDistBeforeSnap = d;
        }
      }

      expect(armedAvgDist).toBeGreaterThan(3.0);
      expect(minAvgDistBeforeSnap).toBeLessThan(armedAvgDist - 0.6);
      expect(snapped).toBe(true);
      expect(explosions.some((e) => e.kind === 'vortex')).toBe(true);
      expect(fractures.length).toBeGreaterThan(0);
    });
  });

  // Suite 13: Projectile Non-Collision
  describe('13. Projectile Non-Collision', () => {
    it('does not collide two projectiles fired along identical trajectories in mid-air', () => {
      const world = trackWorld();
      world.loadStage(makeStage([]));

      // Fire slower projectile first, then faster projectile right behind it on the exact same line
      const idSlow = world.fireOrdnance('slug', { x: 0, y: 12, z: 20 }, { x: 0, y: 2, z: -14 });
      const idFast = world.fireOrdnance('slug', { x: 0, y: 12, z: 22 }, { x: 0, y: 2, z: -28 });

      const res = stepMany(world, 30); // Fast overtakes slow around t = 0.14s
      const pSlow = res.last.projectilePoses.find((p) => p.id === idSlow)!;
      const pFast = res.last.projectilePoses.find((p) => p.id === idFast)!;

      expect(pSlow).toBeDefined();
      expect(pFast).toBeDefined();
      // Fast cleanly overtook slow without bouncing off it (both stay strictly at x === 0)
      expect(Math.abs(pSlow.position.x)).toBeLessThan(1e-4);
      expect(Math.abs(pFast.position.x)).toBeLessThan(1e-4);
      expect(pFast.position.z).toBeLessThan(pSlow.position.z - 2.0);
      expect(res.impacts).toHaveLength(0);
    });
  });

  // Suite 14: TrajectoryPredictor Accuracy & Frame-0 Raycast
  describe('14. TrajectoryPredictor Accuracy & Frame-0 Broad-Phase Raycast', () => {
    it('hits exact target block on frame 0 (0 steps after loadStage), ignores projectiles, and clips at SEA_LEVEL on miss', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage([
          {
            id: 'target_block',
            shape: 'box',
            material: 'limestone',
            position: { x: 0, y: 6.0, z: 0 },
            size: { x: 4.0, y: 4.0, z: 2.0 },
            isStaticFoundation: true,
          },
        ]),
      );

      // Frame-0 prediction BEFORE any world.step()!
      const hitPred = world.predictTrajectory(
        'slug',
        { x: 0, y: 6.0, z: 18.0 },
        { x: 0, y: 2.5, z: -34.0 },
        90,
      );
      expect(hitPred.hitBlockId).toBe('target_block');
      expect(hitPred.hitPoint).not.toBeNull();
      expect(hitPred.hitPoint!.z).toBeCloseTo(1.0, 1);

      // Fire a projectile directly in front of the origin and verify predictTrajectory ignores it
      world.fireOrdnance('slug', { x: 0, y: 6.0, z: 12.0 }, { x: 0, y: 0, z: 0 });
      world.step(FIXED_DT, FIXED_DT);
      const predWithProj = world.predictTrajectory(
        'slug',
        { x: 0, y: 6.0, z: 18.0 },
        { x: 0, y: 2.5, z: -34.0 },
        90,
      );
      expect(predWithProj.hitBlockId).toBe('target_block');

      // Miss trajectory clips cleanly at SEA_LEVEL
      const missPred = world.predictTrajectory(
        'slug',
        { x: 18, y: 6.0, z: 18.0 },
        { x: 0, y: 2.0, z: -20.0 },
        180,
      );
      expect(missPred.hitBlockId).toBeNull();
      expect(missPred.hitPoint).toBeNull();
      expect(missPred.points.length).toBeGreaterThan(5);
      expect(missPred.points[missPred.points.length - 1]!.y).toBeCloseTo(SEA_LEVEL, 4);
    });

    it('matches actual Rapier flight positions within < 0.05m over 1.0s for all 4 ordnance tools', () => {
      const kinds: OrdnanceKind[] = ['slug', 'breach', 'resonance', 'vortex'];

      for (const kind of kinds) {
        const world = trackWorld();
        world.loadStage(makeStage([]));

        const origin: Vec3 = { x: 0, y: 18.0, z: 30.0 };
        const vel: Vec3 = { x: 3.5, y: 6.5, z: -24.0 };
        const pred = world.predictTrajectory(kind, origin, vel, 60);

        expect(pred.points).toHaveLength(61);
        expect(ORDNANCE[kind].gravityScale).toBeGreaterThan(0);

        const projId = world.fireOrdnance(kind, origin, vel);
        let maxErr = 0;
        let t = 0;

        for (let step = 1; step <= 60; step++) {
          t += FIXED_DT;
          const out = world.step(FIXED_DT, t);
          const actual = out.projectilePoses.find((p) => p.id === projId)!;
          expect(actual).toBeDefined();
          const expected = pred.points[step]!;
          const err = Math.hypot(
            actual.position.x - expected.x,
            actual.position.y - expected.y,
            actual.position.z - expected.z,
          );
          if (err > maxErr) maxErr = err;
        }

        expect(maxErr).toBeLessThan(0.05);
      }
    });
  });

  // Suite 15: ContactImpactEvent Accuracy & Debounce
  describe('15. ContactImpactEvent Surface Position Accuracy & Resting Chatter Debounce', () => {
    it('emits accurate contact-surface position (not foundation center) and suppresses resting chatter', () => {
      const world = trackWorld();
      // Wide foundation centered at (0, 1, 0), top surface at y = 2.0
      // Drop limestone block at x = 6.0 (6m offset from foundation center!)
      world.loadStage(
        makeStage([
          {
            id: 'wide_found',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 1.0, z: 0 },
            size: { x: 20, y: 2.0, z: 12 },
            isStaticFoundation: true,
          },
          {
            id: 'drop_stone',
            shape: 'box',
            material: 'limestone',
            position: { x: 6.0, y: 6.5, z: 1.5 },
            size: { x: 1.6, y: 1.6, z: 1.6 },
          },
        ]),
      );

      const impactRun = stepMany(world, 90); // 1.5s: falls ~3.7m and impacts at (6.0, 2.0, 1.5)
      expect(impactRun.impacts.length).toBeGreaterThan(0);

      const firstImpact = impactRun.impacts[0]!;
      expect(Number.isFinite(firstImpact.impulse)).toBe(true);
      expect(firstImpact.impulse).toBeGreaterThan(1000);

      const mats = new Set([firstImpact.materialA, firstImpact.materialB]);
      expect(mats.has('concrete')).toBe(true);
      expect(mats.has('limestone')).toBe(true);

      // Contact surface is at (6.0, 2.0, 1.5), NOT at foundation center (0, 1.0, 0)!
      expect(Math.abs(firstImpact.position.x - 6.0)).toBeLessThan(0.85);
      expect(Math.abs(firstImpact.position.y - 2.0)).toBeLessThan(0.2);
      expect(Math.abs(firstImpact.position.z - 1.5)).toBeLessThan(0.85);

      // Once resting on the foundation for another 2 seconds, zero chatter spam
      const restRun = stepMany(world, 120, impactRun.endTime);
      expect(restRun.impacts).toHaveLength(0);
    });
  });

  // Suite 16: Channel 4 Stability Under Cosmetic & Isolated Structural Damage
  describe('16. Channel 4 Stability — Cosmetic Damage, Cantilevered Observatory & 4-Pillar Viaduct', () => {
    it('fractures ONLY glass when shooting a roof lantern on a pavilion or a side window on a 5-story tower', () => {
      // 16a-1: 1-story limestone pavilion + decorative glass roof lantern
      const pavilionBlocks: BlockSpec[] = [
        {
          id: 'found',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1.0, z: 0 },
          size: { x: 14, y: 2.0, z: 10 },
          isStaticFoundation: true,
        },
        {
          id: 'pL',
          shape: 'pillar',
          material: 'limestone',
          position: { x: -2.2, y: 3.3, z: 0 },
          size: { x: 1.0, y: 2.6, z: 1.0 },
        },
        {
          id: 'pR',
          shape: 'pillar',
          material: 'limestone',
          position: { x: 2.2, y: 3.3, z: 0 },
          size: { x: 1.0, y: 2.6, z: 1.0 },
        },
        {
          id: 'slab',
          shape: 'beam',
          material: 'limestone',
          position: { x: 0, y: 4.95, z: 0 },
          size: { x: 6.2, y: 0.7, z: 2.4 },
        },
        {
          id: 'roof_lantern',
          shape: 'lantern',
          material: 'glass',
          position: { x: 0, y: 5.8, z: 0 },
          size: { x: 0.6, y: 1.0, z: 0.6 },
        },
      ];

      const pavWorld = trackWorld();
      pavWorld.loadStage(makeStage(pavilionBlocks));
      const pavRest = stepMany(pavWorld, 60);
      expect(pavRest.fractures).toHaveLength(0);

      // Shoot ONLY the decorative glass roof lantern (high above the slab)
      pavWorld.fireOrdnance('slug', { x: 0, y: 6.0, z: 8.0 }, { x: 0, y: 0.5, z: -28 });
      const pavHit = stepMany(pavWorld, 180, pavRest.endTime);
      assertAllFinite(pavHit.last);

      expect(pavHit.fractures.length).toBeGreaterThanOrEqual(1);
      // ZERO undamaged limestone/concrete structural bonds break
      expect(pavHit.fractures.filter((f) => f.material !== 'glass')).toEqual([]);
      for (const id of ['pL', 'pR', 'slab']) {
        const pose = pavHit.last.poses.find((p) => p.id === id)!;
        const spec = pavilionBlocks.find((b) => b.id === id)!;
        expect(
          Math.hypot(
            pose.position.x - spec.position.x,
            pose.position.y - spec.position.y,
            pose.position.z - spec.position.z,
          ),
        ).toBeLessThan(0.05);
      }

      // 16a-2: 5-story limestone/concrete tower + lateral glass side window on slab_1
      const towerBlocks: BlockSpec[] = [
        {
          id: 'found',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1.0, z: 0 },
          size: { x: 16, y: 2.0, z: 16 },
          isStaticFoundation: true,
        },
      ];
      let y = 2.0;
      for (let floor = 0; floor < 5; floor++) {
        const pillarH = 2.6;
        const slabH = 0.7;
        towerBlocks.push(
          {
            id: `pL_${floor}`,
            shape: 'pillar',
            material: floor === 0 ? 'concrete' : 'limestone',
            position: { x: -2.2, y: y + pillarH * 0.5, z: 0 },
            size: { x: 1.0, y: pillarH, z: 1.0 },
          },
          {
            id: `pR_${floor}`,
            shape: 'pillar',
            material: floor === 0 ? 'concrete' : 'limestone',
            position: { x: 2.2, y: y + pillarH * 0.5, z: 0 },
            size: { x: 1.0, y: pillarH, z: 1.0 },
          },
          {
            id: `slab_${floor}`,
            shape: 'beam',
            material: 'limestone',
            position: { x: 0, y: y + pillarH + slabH * 0.5, z: 0 },
            size: { x: 6.2, y: slabH, z: 2.4 },
          },
        );
        y += pillarH + slabH;
      }
      // Side glass window laterally attached to +X side of slab_1 (y = 2.0 + 3.3 + 2.6 + 0.35 = 8.25)
      towerBlocks.push({
        id: 'side_window',
        shape: 'glassPane',
        material: 'glass',
        position: { x: 3.35, y: 8.25, z: 0 },
        size: { x: 0.5, y: 0.7, z: 1.0 },
      });

      const towerWorld = trackWorld();
      towerWorld.loadStage(makeStage(towerBlocks));
      const towerRest = stepMany(towerWorld, 60);
      expect(towerRest.fractures).toHaveLength(0);

      // Shoot ONLY the side glass window (angled slightly +X so the slug never clips limestone slab_1)
      towerWorld.fireOrdnance('slug', { x: 3.55, y: 8.35, z: 6.0 }, { x: 1.8, y: 0.3, z: -24 });
      const towerHit = stepMany(towerWorld, 180, towerRest.endTime);
      assertAllFinite(towerHit.last);

      expect(towerHit.fractures.length).toBeGreaterThanOrEqual(1);
      expect(towerHit.fractures.filter((f) => f.material !== 'glass')).toEqual([]);
      for (const spec of towerBlocks) {
        if (spec.isStaticFoundation || spec.id === 'side_window') continue;
        const pose = towerHit.last.poses.find((p) => p.id === spec.id)!;
        expect(
          Math.hypot(
            pose.position.x - spec.position.x,
            pose.position.y - spec.position.y,
            pose.position.z - spec.position.z,
          ),
        ).toBeLessThan(0.05);
      }
    });

    it('keeps an intact steel+limestone cantilevered observatory 100% standing when ONLY a tiny skylight breaks', () => {
      const blocks: BlockSpec[] = [
        {
          id: 'plinth',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1.0, z: 0 },
          size: { x: 16, y: 2.0, z: 10 },
          isStaticFoundation: true,
        },
        {
          id: 'core',
          shape: 'box',
          material: 'concrete',
          position: { x: -2.0, y: 4.0, z: 0 },
          size: { x: 2.0, y: 4.0, z: 2.0 },
        },
        {
          id: 'arm',
          shape: 'beam',
          material: 'steel',
          position: { x: 1.5, y: 6.5, z: 0 },
          size: { x: 9.0, y: 1.0, z: 2.0 },
        },
        {
          id: 'tip_room',
          shape: 'box',
          material: 'limestone',
          position: { x: 5.0, y: 8.2, z: 0 },
          size: { x: 2.4, y: 2.4, z: 2.0 },
        },
        {
          id: 'tiny_glass',
          shape: 'glassPane',
          material: 'glass',
          position: { x: 2.5, y: 7.4, z: 0 },
          size: { x: 0.4, y: 0.8, z: 0.4 },
        },
      ];

      const world = trackWorld();
      world.loadStage(makeStage(blocks));
      const rest = stepMany(world, 120);
      expect(rest.fractures).toHaveLength(0);

      // Shoot ONLY tiny_glass (4.5m away from core-arm bond)
      world.fireOrdnance('slug', { x: 2.5, y: 7.7, z: 6.0 }, { x: 0, y: 0.3, z: -24 });
      const res = stepMany(world, 180, rest.endTime);
      assertAllFinite(res.last);

      // ONLY the glass skylight bond broke; core-arm, plinth-core, and arm-tip_room stay 100% intact!
      expect(res.fractures).toHaveLength(1);
      expect(res.fractures[0]!.material).toBe('glass');

      const armPose = res.last.poses.find((p) => p.id === 'arm')!;
      const tipPose = res.last.poses.find((p) => p.id === 'tip_room')!;
      expect(Math.abs(armPose.position.y - 6.5)).toBeLessThan(0.05);
      expect(Math.abs(tipPose.position.y - 8.2)).toBeLessThan(0.05);
    });

    it('detaches ONLY outer span when outer pillar vp_0 of a 4-pillar viaduct is destroyed while 3 intact spans remain standing', () => {
      const blocks: BlockSpec[] = [
        {
          id: 'plinth',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1.0, z: 0 },
          size: { x: 24, y: 2.0, z: 8 },
          isStaticFoundation: true,
        },
      ];

      const xs = [-7.5, -2.5, 2.5, 7.5];
      for (let i = 0; i < xs.length; i++) {
        const x = xs[i]!;
        blocks.push(
          {
            id: `vp_${i}`,
            shape: 'pillar',
            material: 'limestone',
            position: { x, y: 3.5, z: 0 },
            size: { x: 1.1, y: 3.0, z: 1.1 },
          },
          {
            id: `vd_${i}`,
            shape: 'beam',
            material: 'concrete',
            position: { x, y: 5.4, z: 0 },
            size: { x: 5.0, y: 0.8, z: 1.8 },
          },
          {
            id: `vpar_${i}`,
            shape: 'box',
            material: 'limestone',
            position: { x, y: 6.4, z: 0 },
            size: { x: 4.8, y: 1.2, z: 1.4 },
          },
        );
      }

      const world = trackWorld();
      world.loadStage(makeStage(blocks));
      const rest = stepMany(world, 60);
      expect(rest.fractures).toHaveLength(0);

      // Destroy ONLY outer pillar vp_0 at x = -7.5
      world.fireOrdnance('slug', { x: -7.5, y: 3.5, z: 10.0 }, { x: 0, y: 0.6, z: -42 });
      const res = stepMany(world, 240, rest.endTime);
      assertAllFinite(res.last);

      // Outer span vp_0 / vd_0 / vpar_0 detached & fell
      const vd0 = res.last.poses.find((p) => p.id === 'vd_0')!;
      expect(vd0.fractured).toBe(true);
      expect(vd0.position.y).toBeLessThan(4.5);

      // Remaining 3 intact spans (vp_1..3, vd_1..3, vpar_1..3) stay standing cleanly!
      for (let i = 1; i <= 3; i++) {
        for (const prefix of ['vp', 'vd', 'vpar']) {
          const id = `${prefix}_${i}`;
          const spec = blocks.find((b) => b.id === id)!;
          const pose = res.last.poses.find((p) => p.id === id)!;
          expect(
            Math.hypot(
              pose.position.x - spec.position.x,
              pose.position.y - spec.position.y,
              pose.position.z - spec.position.z,
            ),
          ).toBeLessThan(0.15);
        }
      }
    });

    it('keeps an 8-story and 12-story narrow masonry tower 100% stable at rest (< 0.05m drift, 0 fractures)', () => {
      for (const floors of [8, 12]) {
        const blocks: BlockSpec[] = [
          {
            id: 'found',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 1.0, z: 0 },
            size: { x: 14, y: 2.0, z: 14 },
            isStaticFoundation: true,
          },
        ];
        let y = 2.0;
        for (let f = 0; f < floors; f++) {
          const pillarH = 2.2;
          const slabH = 0.6;
          blocks.push(
            {
              id: `pL_${f}`,
              shape: 'pillar',
              material: f < 2 ? 'concrete' : 'limestone',
              position: { x: -1.8, y: y + pillarH * 0.5, z: 0 },
              size: { x: 0.9, y: pillarH, z: 0.9 },
            },
            {
              id: `pR_${f}`,
              shape: 'pillar',
              material: f < 2 ? 'concrete' : 'limestone',
              position: { x: 1.8, y: y + pillarH * 0.5, z: 0 },
              size: { x: 0.9, y: pillarH, z: 0.9 },
            },
            {
              id: `slab_${f}`,
              shape: 'beam',
              material: 'limestone',
              position: { x: 0, y: y + pillarH + slabH * 0.5, z: 0 },
              size: { x: 5.0, y: slabH, z: 2.0 },
            },
          );
          y += pillarH + slabH;
        }

        const world = trackWorld();
        world.loadStage(makeStage(blocks));
        const res = stepMany(world, 240);
        assertAllFinite(res.last);
        expect(res.fractures).toHaveLength(0);
        expect(res.last.collapseRatio).toBe(0);

        let maxDrift = 0;
        for (const pose of res.last.poses) {
          const spec = blocks.find((b) => b.id === pose.id)!;
          const d = Math.hypot(
            pose.position.x - spec.position.x,
            pose.position.y - spec.position.y,
            pose.position.z - spec.position.z,
          );
          if (d > maxDrift) maxDrift = d;
        }
        expect(maxDrift).toBeLessThan(0.05);
      }
    });
  });

  // Suite 17: Attached Breach Zero-Lag Synchronization
  describe('17. Attached Breach Charge Zero-Lag Pose Tracking', () => {
    it('tracks a fast-falling and spinning dynamic host block within < 0.005m and < 0.5 deg (zero 1-tick lag)', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage([
          {
            id: 'found',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 1.0, z: 0 },
            size: { x: 24, y: 2.0, z: 24 },
            isStaticFoundation: true,
          },
          // High dynamic block in free-fall that gets grazed off-center so it spins rapidly
          {
            id: 'spinning_host',
            shape: 'box',
            material: 'limestone',
            position: { x: 0, y: 24.0, z: 0 },
            size: { x: 2.6, y: 2.6, z: 2.6 },
          },
        ]),
      );

      // Step 1: off-center slug graze imparts strong lateral velocity + fast angular spin
      world.fireOrdnance('slug', { x: 1.0, y: 24.8, z: 6.0 }, { x: 0, y: 0.2, z: -36 });
      const kick = stepMany(world, 14);
      const kickedHost = kick.last.poses.find((p) => p.id === 'spinning_host')!;

      // Step 2: fire breach straight into the moving, spinning host
      world.fireOrdnance(
        'breach',
        { x: kickedHost.position.x, y: kickedHost.position.y - 0.8, z: kickedHost.position.z + 4.5 },
        { x: 0, y: -3.5, z: -34 },
      );

      let localOffset: Vec3 | null = null;
      let localRot: { x: number; y: number; z: number; w: number } | null = null;
      let firstHostPos: Vec3 | null = null;
      let firstHostRot: { x: number; y: number; z: number; w: number } | null = null;
      let lastHostPos: Vec3 | null = null;
      let maxHostRotChangeDeg = 0;
      let trackedTicks = 0;
      let maxPosErr = 0;
      let maxRotErrDeg = 0;

      const conj = (q: { x: number; y: number; z: number; w: number }) => ({
        x: -q.x,
        y: -q.y,
        z: -q.z,
        w: q.w,
      });
      const mulQ = (
        a: { x: number; y: number; z: number; w: number },
        b: { x: number; y: number; z: number; w: number },
      ) => ({
        x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
        y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
        z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
        w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
      });
      const rotV = (q: { x: number; y: number; z: number; w: number }, v: Vec3): Vec3 => {
        const tx = 2 * (q.y * v.z - q.z * v.y);
        const ty = 2 * (q.z * v.x - q.x * v.z);
        const tz = 2 * (q.x * v.y - q.y * v.x);
        return {
          x: v.x + q.w * tx + (q.y * tz - q.z * ty),
          y: v.y + q.w * ty + (q.z * tx - q.x * tz),
          z: v.z + q.w * tz + (q.x * ty - q.y * tx),
        };
      };

      let t = kick.endTime;
      for (let i = 0; i < 80; i++) {
        t += FIXED_DT;
        const out = world.step(FIXED_DT, t);
        const breach = out.projectilePoses.find((p) => p.kind === 'breach' && p.armed);
        const host = out.poses.find((p) => p.id === 'spinning_host')!;
        if (!breach) continue;

        if (!localOffset || !localRot) {
          const hConj = conj(host.rotation);
          localOffset = rotV(hConj, {
            x: breach.position.x - host.position.x,
            y: breach.position.y - host.position.y,
            z: breach.position.z - host.position.z,
          });
          localRot = mulQ(hConj, breach.rotation);
          firstHostPos = { ...host.position };
          firstHostRot = { ...host.rotation };
        } else {
          trackedTicks++;
          lastHostPos = { ...host.position };
          const hDot = Math.min(
            1,
            Math.abs(
              firstHostRot!.x * host.rotation.x +
                firstHostRot!.y * host.rotation.y +
                firstHostRot!.z * host.rotation.z +
                firstHostRot!.w * host.rotation.w,
            ),
          );
          const rotChangeDeg = (2 * Math.acos(hDot) * 180) / Math.PI;
          if (rotChangeDeg > maxHostRotChangeDeg) maxHostRotChangeDeg = rotChangeDeg;

          const worldOff = rotV(host.rotation, localOffset);
          const expectedPos = {
            x: host.position.x + worldOff.x,
            y: host.position.y + worldOff.y,
            z: host.position.z + worldOff.z,
          };
          const expectedRot = mulQ(host.rotation, localRot);

          const posErr = Math.hypot(
            breach.position.x - expectedPos.x,
            breach.position.y - expectedPos.y,
            breach.position.z - expectedPos.z,
          );
          const qDot = Math.min(
            1,
            Math.abs(
              breach.rotation.x * expectedRot.x +
                breach.rotation.y * expectedRot.y +
                breach.rotation.z * expectedRot.z +
                breach.rotation.w * expectedRot.w,
            ),
          );
          const rotErrDeg = (2 * Math.acos(qDot) * 180) / Math.PI;

          if (posErr > maxPosErr) maxPosErr = posErr;
          if (rotErrDeg > maxRotErrDeg) maxRotErrDeg = rotErrDeg;
        }
      }

      expect(trackedTicks).toBeGreaterThanOrEqual(40);
      const hostTravel = Math.hypot(
        lastHostPos!.x - firstHostPos!.x,
        lastHostPos!.y - firstHostPos!.y,
        lastHostPos!.z - firstHostPos!.z,
      );
      expect(hostTravel).toBeGreaterThan(2.0);
      expect(maxHostRotChangeDeg).toBeGreaterThan(15.0);
      expect(maxPosErr).toBeLessThan(0.005);
      expect(maxRotErrDeg).toBeLessThan(0.5);
    });
  });

  // Suite 18: Vortex Implosion + Decisive Outward Snap on Heavy Architectural Blocks
  describe('18. Vortex Outward Snap on Heavy Architectural Blocks (>= 7,000 kg)', () => {
    it('implodes then snaps heavy limestone, concrete, and steel blocks at d=5.5m and d=7.5m decisively outward', () => {
      const heavySpecs: Array<{ id: string; material: MaterialKind; size: number; dist: number; angle: number }> = [
        { id: 'stone15_55', material: 'limestone', size: 1.5, dist: 5.5, angle: 0 },
        { id: 'conc15_55', material: 'concrete', size: 1.5, dist: 5.5, angle: Math.PI * 0.5 },
        { id: 'steel12_55', material: 'steel', size: 1.2, dist: 5.5, angle: Math.PI },
        { id: 'stone20_55', material: 'limestone', size: 2.0, dist: 5.5, angle: Math.PI * 1.5 },
        { id: 'stone15_75', material: 'limestone', size: 1.5, dist: 7.5, angle: Math.PI * 0.25 },
        { id: 'conc15_75', material: 'concrete', size: 1.5, dist: 7.5, angle: Math.PI * 0.75 },
        { id: 'steel12_75', material: 'steel', size: 1.2, dist: 7.5, angle: Math.PI * 1.25 },
        { id: 'stone20_75', material: 'limestone', size: 2.0, dist: 7.5, angle: Math.PI * 1.75 },
      ];

      const blocks: BlockSpec[] = [
        {
          id: 'floor',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 0.0, z: 0 },
          size: { x: 30, y: 1.0, z: 30 },
          isStaticFoundation: true,
        },
        {
          id: 'trigger_post',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 0.8, z: 0 },
          size: { x: 0.6, y: 0.6, z: 0.6 },
          isStaticFoundation: true,
        },
      ];

      for (const h of heavySpecs) {
        blocks.push({
          id: h.id,
          shape: 'box',
          material: h.material,
          // Spawn 0.15m above floor top (0.5) so no static floor bond locks them during implosion
          position: {
            x: Math.cos(h.angle) * h.dist,
            y: 0.65 + h.size * 0.5,
            z: Math.sin(h.angle) * h.dist,
          },
          size: { x: h.size, y: h.size, z: h.size },
        });
      }

      const world = trackWorld();
      world.loadStage(makeStage(blocks, { foundationHeight: 0.5 }));
      // Verify all test blocks are genuinely >= 7,000 kg (totalMass / 8)
      expect(world.getCollapseMetrics().totalMass).toBeGreaterThan(8 * 7000);

      // Fire vortex straight down onto trigger_post
      world.fireOrdnance('vortex', { x: 0, y: 3.0, z: 0 }, { x: 0, y: -25, z: 0 });

      let core: Vec3 | null = null;
      const armedDist = new Map<string, number>();
      const minDistBeforeSnap = new Map<string, number>();
      const prevPos = new Map<string, Vec3>();
      const preSnapRadialVel = new Map<string, number>();
      const postSnapRadialVel = new Map<string, number>();

      let t = 0;
      let snapped = false;
      for (let i = 0; i < 90; i++) {
        t += FIXED_DT;
        const out = world.step(FIXED_DT, t);
        assertAllFinite(out);

        const vPose = out.projectilePoses.find((p) => p.kind === 'vortex' && p.armed);
        if (vPose && !core) {
          core = { ...vPose.position };
          for (const h of heavySpecs) {
            const p = out.poses.find((pose) => pose.id === h.id)!;
            const d = Math.hypot(p.position.x - core.x, p.position.z - core.z);
            armedDist.set(h.id, d);
            minDistBeforeSnap.set(h.id, d);
          }
        }

        const didSnap = out.explosions.some((e) => e.kind === 'vortex');
        if (core) {
          for (const h of heavySpecs) {
            const p = out.poses.find((pose) => pose.id === h.id)!;
            const dx = p.position.x - core.x;
            const dy = p.position.y - core.y;
            const dz = p.position.z - core.z;
            const dist3 = Math.hypot(dx, dy, dz);
            const prev = prevPos.get(h.id);
            if (prev && dist3 > 1e-4) {
              const vx = (p.position.x - prev.x) / FIXED_DT;
              const vy = (p.position.y - prev.y) / FIXED_DT;
              const vz = (p.position.z - prev.z) / FIXED_DT;
              const vRad = (vx * dx + vy * dy + vz * dz) / dist3;
              if (didSnap) {
                postSnapRadialVel.set(h.id, vRad);
              } else if (!snapped) {
                preSnapRadialVel.set(h.id, vRad);
              }
            }
            if (!didSnap && !snapped) {
              const dHoriz = Math.hypot(dx, dz);
              if (dHoriz < (minDistBeforeSnap.get(h.id) ?? Infinity)) {
                minDistBeforeSnap.set(h.id, dHoriz);
              }
            }
            prevPos.set(h.id, { ...p.position });
          }
        }

        if (didSnap) {
          snapped = true;
          break;
        }
      }

      expect(snapped).toBe(true);
      for (const h of heavySpecs) {
        // Pulled visibly inward during the 0.55s implosion
        expect(minDistBeforeSnap.get(h.id)!).toBeLessThan(armedDist.get(h.id)! - 0.15);
        expect(preSnapRadialVel.get(h.id)!).toBeLessThan(-1.0);
        // Snapped decisively outward on detonation (vRadialPost > 0)
        expect(postSnapRadialVel.get(h.id)!).toBeGreaterThan(1.0);
      }
    });
  });

  // Suite 19: Reload Determinism, Sanitized Metrics, f32-Safe Bounds & Empty-String Block IDs
  describe('19. Reload Determinism, Sanitized Collapse Metrics, f32-Safe Clamping & Empty-String IDs', () => {
    it('resets OrdnanceSystem nextId on reload so reloaded stages produce identical proj_1 IDs', () => {
      const stage = makeStage([
        {
          id: 'found',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1.0, z: 0 },
          size: { x: 10, y: 2.0, z: 10 },
          isStaticFoundation: true,
        },
      ]);

      const fresh = trackWorld();
      fresh.loadStage(stage);
      const freshId = fresh.fireOrdnance('slug', { x: 0, y: 6, z: 15 }, { x: 0, y: 1, z: -20 });
      const freshRes = stepMany(fresh, 5);

      const reloaded = trackWorld();
      reloaded.loadStage(stage);
      reloaded.fireOrdnance('slug', { x: 0, y: 6, z: 15 }, { x: 0, y: 1, z: -20 });
      reloaded.fireOrdnance('breach', { x: 1, y: 6, z: 15 }, { x: 0, y: 1, z: -20 });
      stepMany(reloaded, 5);

      // Reload stage cleanly
      reloaded.loadStage(stage);
      const reloadedId = reloaded.fireOrdnance('slug', { x: 0, y: 6, z: 15 }, { x: 0, y: 1, z: -20 });
      const reloadedRes = stepMany(reloaded, 5);

      expect(freshId).toBe('proj_1');
      expect(reloadedId).toBe('proj_1');
      expect(reloadedRes.last.projectilePoses[0]!.id).toBe('proj_1');
      expect(reloadedRes.last.projectilePoses).toEqual(freshRes.last.projectilePoses);
    });

    it('counts blastedOff collapse accurately even when spec.size contains NaN or Infinity', () => {
      for (const badSizeX of [Number.NaN, Number.POSITIVE_INFINITY]) {
        const world = trackWorld();
        world.loadStage(
          makeStage([
            {
              id: 'giant_plinth',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 1.0, z: 0 },
              size: { x: 100, y: 2.0, z: 100 },
              isStaticFoundation: true,
            },
            {
              id: 'flat_glass',
              shape: 'box',
              material: 'glass',
              position: { x: 0, y: 2.35, z: 0 },
              size: { x: badSizeX, y: 0.7, z: 1.0 },
            },
          ]),
        );

        // Launch well above y=2.0 plinth top so slug strikes flat_glass directly and slides it > 3m
        world.fireOrdnance('slug', { x: 0, y: 2.55, z: 5.0 }, { x: 0, y: 0.3, z: -42 });
        const res = stepMany(world, 60);
        assertAllFinite(res.last);
        expect(res.last.collapseRatio).toBe(1);
      }
    });

    it('clamps finite inputs exceeding f32::MAX (1e40) so poses and predictions remain strictly finite', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage([
          {
            id: 'far_block',
            shape: 'box',
            material: 'limestone',
            position: { x: 1e40, y: 3, z: -1e40 },
            size: { x: 1e40, y: 2, z: 2 },
          },
        ]),
      );

      const pred = world.predictTrajectory(
        'slug',
        { x: 1e40, y: 5, z: -1e40 },
        { x: 1e308, y: 0, z: -1e308 },
        30,
      );
      expect(pred.points.length).toBeGreaterThan(0);
      for (const pt of pred.points) {
        expect(Number.isFinite(pt.x)).toBe(true);
        expect(Number.isFinite(pt.y)).toBe(true);
        expect(Number.isFinite(pt.z)).toBe(true);
      }

      const projId = world.fireOrdnance(
        'slug',
        { x: 1e40, y: 5, z: 0 },
        { x: 1e308, y: 0, z: -1e308 },
      );
      expect(projId).toBe('proj_1');
      const out0 = world.step(0, 0);
      assertAllFinite(out0);
      const out1 = world.step(FIXED_DT, FIXED_DT);
      assertAllFinite(out1);
    });

    it('emits ContactImpactEvent when a block has an empty-string id ""', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage([
          {
            id: '',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 4.0, z: 0 },
            size: { x: 6.0, y: 6.0, z: 2.0 },
            isStaticFoundation: true,
          },
        ]),
      );

      world.fireOrdnance('slug', { x: 0, y: 4.0, z: 8.0 }, { x: 0, y: 0.4, z: -36 });
      const res = stepMany(world, 45);
      assertAllFinite(res.last);
      expect(res.impacts.length).toBeGreaterThanOrEqual(1);
    });
  });

  // Suite 20: 90-Block Collapsing Mixed Citadel CPU Latency (< 8.0 ms/step average)
  describe('20. 90-Block Collapsing Mixed Citadel Performance (< 8 ms/step)', () => {
    it('simulates a 90-block collapsing mixed cylinder+cuboid citadel under 8.0 ms/step average', () => {
      const blocks: BlockSpec[] = [
        {
          id: 'citadel_plinth',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 1.0, z: 0 },
          size: { x: 24, y: 2.0, z: 18 },
          isStaticFoundation: true,
        },
      ];

      // Build 3×2 grid of 4-story mixed cylinder+cuboid bays (89 dynamic blocks + 1 plinth = 90 total)
      const colXs = [-6.0, -2.0, 2.0, 6.0];
      const colZs = [-3.0, 3.0];
      let y = 2.0;
      for (let floor = 0; floor < 4; floor++) {
        const pillarH = 2.4;
        const slabH = 0.6;
        // 8 cylindrical pillars per floor = 32 pillars
        for (let xi = 0; xi < colXs.length; xi++) {
          for (let zi = 0; zi < colZs.length; zi++) {
            blocks.push({
              id: `c_p_${floor}_${xi}_${zi}`,
              shape: 'pillar',
              material: floor === 0 ? 'concrete' : 'limestone',
              position: { x: colXs[xi]!, y: y + pillarH * 0.5, z: colZs[zi]! },
              size: { x: 0.9, y: pillarH, z: 0.9 },
            });
          }
        }
        // 6 cuboid deck beams along X (3 bays × 2 rows) = 24 beams
        for (let bi = 0; bi < 3; bi++) {
          const midX = 0.5 * (colXs[bi]! + colXs[bi + 1]!);
          for (let zi = 0; zi < colZs.length; zi++) {
            blocks.push({
              id: `c_bx_${floor}_${bi}_${zi}`,
              shape: 'beam',
              material: 'limestone',
              position: { x: midX, y: y + pillarH + slabH * 0.5, z: colZs[zi]! },
              size: { x: 3.9, y: slabH, z: 1.6 },
            });
          }
        }
        // 4 cuboid cross-beams along Z = 16 cross-beams
        for (let xi = 0; xi < colXs.length; xi++) {
          blocks.push({
            id: `c_bz_${floor}_${xi}`,
            shape: 'beam',
            material: floor === 3 ? 'timber' : 'limestone',
            position: { x: colXs[xi]!, y: y + pillarH + slabH * 0.5, z: 0 },
            size: { x: 1.2, y: slabH, z: 4.3 },
          });
        }
        y += pillarH + slabH;
      }

      // Add 17 upper crown & parapet blocks (total = 1 + 32 + 24 + 16 + 17 = 90 blocks)
      // Place brass keystone atop the center north parapet pair (non-overlapping, solidly supported)
      blocks.push({
        id: 'citadel_keystone',
        shape: 'keystone',
        material: 'brass',
        position: { x: 0, y: y + 1.5, z: -3.0 },
        size: { x: 2.4, y: 1.0, z: 1.0 },
        isKeystone: true,
      });
      for (let i = 0; i < 8; i++) {
        const bx = -5.25 + i * 1.5;
        blocks.push(
          {
            id: `parapet_N_${i}`,
            shape: 'box',
            material: 'limestone',
            position: { x: bx, y: y + 0.5, z: -3.0 },
            size: { x: 1.3, y: 1.0, z: 1.0 },
          },
          {
            id: `parapet_S_${i}`,
            shape: 'box',
            material: 'limestone',
            position: { x: bx, y: y + 0.5, z: 3.0 },
            size: { x: 1.3, y: 1.0, z: 1.0 },
          },
        );
      }

      expect(blocks).toHaveLength(90);

      const world = trackWorld();
      world.loadStage(makeStage(blocks));

      // Resting stability check
      const rest = stepMany(world, 60);
      expect(rest.fractures).toHaveLength(0);

      // Trigger multi-bay collapse across the 90-block mixed citadel
      world.fireOrdnance('breach', { x: -2.0, y: 3.2, z: 10.0 }, { x: 0, y: 0.4, z: -36 });
      world.fireOrdnance('vortex', { x: 2.0, y: 3.2, z: 10.0 }, { x: 0, y: 0.4, z: -36 });
      world.fireOrdnance('slug', { x: -6.0, y: 3.2, z: 10.0 }, { x: 0, y: 0.4, z: -42 });

      const warmup = stepMany(world, 30, rest.endTime);
      world.detonateActiveBreach();

      const benchTicks = 240;
      let t = warmup.endTime;
      const t0 = performance.now();
      let last!: PhysicsStepOutput;
      for (let i = 0; i < benchTicks; i++) {
        t += FIXED_DT;
        last = world.step(FIXED_DT, t);
      }
      const elapsedMs = performance.now() - t0;
      const avgMs = elapsedMs / benchTicks;

      assertAllFinite(last);
      expect(last.collapseRatio).toBeGreaterThan(0.45);
      expect(avgMs).toBeLessThan(8.0);
    });
  });

  // Suite 21: CCD Substep Contact-Impulse Physical Momentum Bounds (Phase-Sweep Regression)
  describe('21. CCD Substep Contact-Impulse Bounds Across Starting Z Phases', () => {
    function makeThreeStoryTower(material: MaterialKind): StageDefinition {
      return makeStage(
        [
          {
            id: 'floor',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 0.5, z: 0 },
            size: { x: 20, y: 1.0, z: 20 },
            isStaticFoundation: true,
          },
          {
            id: 's1',
            shape: 'box',
            material,
            position: { x: 0, y: 2.0, z: 0 },
            size: { x: 2.0, y: 2.0, z: 2.0 },
          },
          {
            id: 's2',
            shape: 'box',
            material,
            position: { x: 0, y: 4.0, z: 0 },
            size: { x: 2.0, y: 2.0, z: 2.0 },
          },
          {
            id: 's3',
            shape: 'box',
            material,
            position: { x: 0, y: 6.0, z: 0 },
            size: { x: 2.0, y: 2.0, z: 2.0 },
          },
        ],
        { foundationHeight: 1.0 },
      );
    }

    it('keeps breach soft-sticking at 0 premature fractures and <= 15,000 N*s across 10 Z phases + 38 m/s max launch speed on steel and limestone, then shatters cleanly on detonation', () => {
      for (const material of ['steel', 'limestone'] as const) {
        const cases: Array<{ z: number; vz: number }> = [];
        for (let k = 0; k < 10; k++) {
          cases.push({ z: 3.5 + 0.06 * k, vz: -30 });
        }
        // Exact launchSpeedMax (38 m/s) repro from z = 4.5
        cases.push({ z: 4.5, vz: -38 });

        let maxImpulseSeen = 0;

        for (const c of cases) {
          const world = trackWorld();
          world.loadStage(makeThreeStoryTower(material));

          world.fireOrdnance('breach', { x: 0, y: 2.2, z: c.z }, { x: 0, y: 0.5, z: c.vz });

          let armed = false;
          let t = 0;
          let contactFractures = 0;

          for (let tick = 0; tick < 25; tick++) {
            t += FIXED_DT;
            const out = world.step(FIXED_DT, t);
            assertAllFinite(out);
            for (const imp of out.impacts) {
              if (imp.impulse > maxImpulseSeen) maxImpulseSeen = imp.impulse;
            }
            contactFractures += out.fractures.length;
            if (world.hasArmedBreach()) {
              armed = true;
              break;
            }
          }

          expect(armed).toBe(true);
          expect(contactFractures).toBe(0);

          // Manual detonation cleanly shatters the intact tower
          expect(world.detonateActiveBreach()).toBe(true);
          const detOut = world.step(FIXED_DT, t + FIXED_DT);
          assertAllFinite(detOut);
          expect(detOut.explosions.some((e) => e.kind === 'breach')).toBe(true);
          expect(detOut.fractures.length).toBeGreaterThanOrEqual(2);
        }

        expect(maxImpulseSeen).toBeGreaterThan(1000);
        expect(maxImpulseSeen).toBeLessThanOrEqual(15_000);
      }
    });

    it('keeps vortex arming at 0 premature fractures and <= 20,000 N*s across 10 Z phases at 30 m/s and 36 m/s on steel and limestone', () => {
      for (const material of ['steel', 'limestone'] as const) {
        for (const speed of [30, 36]) {
          let maxImpulseSeen = 0;

          for (let k = 0; k < 10; k++) {
            const z = 3.5 + 0.06 * k;
            const world = trackWorld();
            world.loadStage(makeThreeStoryTower(material));

            world.fireOrdnance('vortex', { x: 0, y: 2.2, z }, { x: 0, y: 0.5, z: -speed });

            let armed = false;
            let t = 0;
            let contactFractures = 0;

            for (let tick = 0; tick < 25; tick++) {
              t += FIXED_DT;
              const out = world.step(FIXED_DT, t);
              assertAllFinite(out);
              for (const imp of out.impacts) {
                if (imp.impulse > maxImpulseSeen) maxImpulseSeen = imp.impulse;
              }
              contactFractures += out.fractures.length;
              if (out.projectilePoses.some((p) => p.kind === 'vortex' && p.armed)) {
                armed = true;
                break;
              }
            }

            expect(armed).toBe(true);
            expect(contactFractures).toBe(0);
          }

          expect(maxImpulseSeen).toBeGreaterThan(1000);
          expect(maxImpulseSeen).toBeLessThanOrEqual(20_000);
        }
      }
    });

    it('bounds slug (46 m/s) and resonance (44 m/s) contact impulses strictly <= 70,000 N*s across 10 Z phases onto steel', () => {
      const specs: Array<{ kind: 'slug' | 'resonance'; speed: number }> = [
        { kind: 'slug', speed: 46 },
        { kind: 'resonance', speed: 44 },
      ];

      for (const { kind, speed } of specs) {
        let maxImpulseSeen = 0;
        let totalImpactEvents = 0;

        for (let k = 0; k < 10; k++) {
          const z = 3.5 + 0.07 * k;
          const world = trackWorld();
          world.loadStage(makeThreeStoryTower('steel'));

          world.fireOrdnance(kind, { x: 0, y: 2.2, z }, { x: 0, y: 0.5, z: -speed });

          const run = stepMany(world, 15);
          assertAllFinite(run.last);
          totalImpactEvents += run.impacts.length;
          for (const imp of run.impacts) {
            if (imp.impulse > maxImpulseSeen) maxImpulseSeen = imp.impulse;
          }
        }

        expect(totalImpactEvents).toBeGreaterThanOrEqual(10);
        expect(maxImpulseSeen).toBeGreaterThan(5_000);
        expect(maxImpulseSeen).toBeLessThanOrEqual(70_000);
      }
    });

    it('keeps breach (38 m/s) and vortex (36 m/s) soft-attach at 0 premature contact fractures across glass horizontal seams, vertical seams, and glass keystones', () => {
      const glassConfigs: Array<{ name: string; blocks: BlockSpec[]; aimX: number; aimY: number }> = [
        {
          name: '3-story glass horizontal seam',
          blocks: [
            {
              id: 'floor',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 20, y: 1.0, z: 20 },
              isStaticFoundation: true,
            },
            { id: 's1', shape: 'box', material: 'glass', position: { x: 0, y: 2.0, z: 0 }, size: { x: 2, y: 2, z: 2 } },
            { id: 's2', shape: 'box', material: 'glass', position: { x: 0, y: 4.0, z: 0 }, size: { x: 2, y: 2, z: 2 } },
            { id: 's3', shape: 'box', material: 'glass', position: { x: 0, y: 6.0, z: 0 }, size: { x: 2, y: 2, z: 2 } },
          ],
          aimX: 0,
          aimY: 3.05,
        },
        {
          name: 'side-by-side glassPane vertical seam',
          blocks: [
            {
              id: 'floor',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 20, y: 1.0, z: 20 },
              isStaticFoundation: true,
            },
            {
              id: 'gL',
              shape: 'glassPane',
              material: 'glass',
              position: { x: -1.0, y: 2.0, z: 0 },
              size: { x: 2.0, y: 2.0, z: 0.4 },
            },
            {
              id: 'gR',
              shape: 'glassPane',
              material: 'glass',
              position: { x: 1.0, y: 2.0, z: 0 },
              size: { x: 2.0, y: 2.0, z: 0.4 },
            },
          ],
          aimX: 0,
          aimY: 2.0,
        },
        {
          name: 'glass keystone tower',
          blocks: [
            {
              id: 'floor',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 20, y: 1.0, z: 20 },
              isStaticFoundation: true,
            },
            {
              id: 'k1',
              shape: 'keystone',
              material: 'glass',
              position: { x: 0, y: 2.0, z: 0 },
              size: { x: 2.0, y: 2.0, z: 2.0 },
              isKeystone: true,
            },
            { id: 'k2', shape: 'box', material: 'glass', position: { x: 0, y: 4.0, z: 0 }, size: { x: 2, y: 2, z: 2 } },
          ],
          aimX: 0,
          aimY: 2.2,
        },
      ];

      for (const cfg of glassConfigs) {
        for (const ord of ['breach', 'vortex'] as const) {
          const speed = ord === 'breach' ? 38 : 36;
          let maxImp = 0;

          for (let k = 0; k < 10; k++) {
            const z = 3.5 + 0.06 * k;
            const world = trackWorld();
            world.loadStage(makeStage(cfg.blocks, { foundationHeight: 1.0 }));
            world.fireOrdnance(ord, { x: cfg.aimX, y: cfg.aimY, z }, { x: 0, y: 0.3, z: -speed });

            let armed = false;
            let contactFractures = 0;
            let t = 0;
            for (let tick = 0; tick < 25; tick++) {
              t += FIXED_DT;
              const out = world.step(FIXED_DT, t);
              assertAllFinite(out);
              for (const imp of out.impacts) {
                if (imp.impulse > maxImp) maxImp = imp.impulse;
              }
              contactFractures += out.fractures.length;
              if (out.projectilePoses.some((p) => p.kind === ord && p.armed)) {
                armed = true;
                break;
              }
            }

            expect(armed).toBe(true);
            expect(contactFractures).toBe(0);

            // Verify detonation / implosion still shatters the glass structure decisively
            if (ord === 'breach') {
              expect(world.detonateActiveBreach()).toBe(true);
              const detOut = world.step(FIXED_DT, t + FIXED_DT);
              assertAllFinite(detOut);
              expect(detOut.fractures.length).toBeGreaterThanOrEqual(1);
            } else if (k === 0) {
              const snapRun = stepMany(world, 45, t);
              assertAllFinite(snapRun.last);
              expect(snapRun.explosions.some((e) => e.kind === 'vortex')).toBe(true);
              expect(snapRun.fractures.length).toBeGreaterThanOrEqual(1);
            }
          }

          expect(maxImp).toBeGreaterThan(1000);
          expect(maxImp).toBeLessThanOrEqual(ord === 'breach' ? 15_000 : 20_000);
        }
      }
    });
  });

  // Suite 22: CCD Substep Island Contagion (!proj Block-vs-Block Bounds) & Flush Grid Stability
  describe('22. CCD Substep Island Contagion Bounds & Resting Block-vs-Block Stability', () => {
    it('prevents CCD substep contagion on resting timber-capped steel and limestone towers across Z phases while keeping impulses physically bounded', () => {
      for (const material of ['steel', 'limestone'] as const) {
        for (const ord of ['breach', 'vortex'] as const) {
          const speed = ord === 'breach' ? 38 : 36;
          let maxImpulseSeen = 0;

          for (let k = 0; k < 20; k++) {
            const z = 3.5 + 0.025 * k;
            const world = trackWorld();
            world.loadStage(
              makeStage(
                [
                  {
                    id: 'floor',
                    shape: 'box',
                    material: 'concrete',
                    position: { x: 0, y: 0.5, z: 0 },
                    size: { x: 24, y: 1.0, z: 24 },
                    isStaticFoundation: true,
                  },
                  {
                    id: 's1',
                    shape: 'box',
                    material,
                    position: { x: 0, y: 2.0, z: 0 },
                    size: { x: 2.0, y: 2.0, z: 2.0 },
                  },
                  {
                    id: 's2',
                    shape: 'box',
                    material,
                    position: { x: 0, y: 4.0, z: 0 },
                    size: { x: 2.0, y: 2.0, z: 2.0 },
                  },
                  // Unbonded resting timber cap (spawned > CONTACT_EPS above s2, settles onto s2)
                  {
                    id: 'cap',
                    shape: 'box',
                    material: 'timber',
                    position: { x: 0, y: 6.09, z: 0 },
                    size: { x: 2.0, y: 2.0, z: 2.0 },
                  },
                ],
                { foundationHeight: 1.0 },
              ),
            );

            // Settle resting cap cleanly with 0 rest fractures
            const settle = stepMany(world, 15);
            expect(settle.fractures).toHaveLength(0);

            // Fire right at the s2 <-> cap seam where CCD substep 2 previously spiked to 458,654 N*s
            world.fireOrdnance(ord, { x: 0, y: 5.0, z }, { x: 0, y: 0.3, z: -speed });

            let t = settle.endTime;
            let armed = false;
            let prematureFracs = 0;
            for (let tick = 0; tick < 20; tick++) {
              t += FIXED_DT;
              const out = world.step(FIXED_DT, t);
              assertAllFinite(out);
              prematureFracs += out.fractures.length;
              for (const imp of out.impacts) {
                if (imp.impulse > maxImpulseSeen) maxImpulseSeen = imp.impulse;
              }
              if (out.projectilePoses.some((p) => p.kind === ord && p.armed)) {
                armed = true;
                break;
              }
            }

            expect(armed).toBe(true);
            expect(prematureFracs).toBe(0);
          }

          // Strictly bounded (never 458,654 N*s CCD contagion spike)
          expect(maxImpulseSeen).toBeLessThanOrEqual(20_000);
        }
      }
    });

    it('bounds unbonded resting glass-vs-glass impulses during vortex CCD substeps and preserves genuine falling-block fracture impulses', () => {
      // Part A: Unbonded resting glass stack hit by vortex (previously leaked 333,250 N*s spike)
      let maxGlassBlockImp = 0;
      for (let k = 0; k < 20; k++) {
        const z = 3.5 + 0.025 * k;
        const world = trackWorld();
        world.loadStage(
          makeStage(
            [
              {
                id: 'floor',
                shape: 'box',
                material: 'concrete',
                position: { x: 0, y: 0.5, z: 0 },
                size: { x: 24, y: 1.0, z: 24 },
                isStaticFoundation: true,
              },
              { id: 'g1', shape: 'box', material: 'glass', position: { x: 0, y: 2.09, z: 0 }, size: { x: 2, y: 2, z: 2 } },
              { id: 'g2', shape: 'box', material: 'glass', position: { x: 0, y: 4.18, z: 0 }, size: { x: 2, y: 2, z: 2 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const settle = stepMany(world, 15);
        world.fireOrdnance('vortex', { x: 0, y: 3.0, z }, { x: 0, y: 0.3, z: -36 });

        let t = settle.endTime;
        for (let tick = 0; tick < 15; tick++) {
          t += FIXED_DT;
          const out = world.step(FIXED_DT, t);
          assertAllFinite(out);
          for (const imp of out.impacts) {
            if (imp.materialA === 'glass' && imp.materialB === 'glass' && imp.impulse > maxGlassBlockImp) {
              maxGlassBlockImp = imp.impulse;
            }
          }
          if (out.projectilePoses.some((p) => p.kind === 'vortex' && p.armed)) break;
        }
      }
      expect(maxGlassBlockImp).toBeLessThanOrEqual(15_000);

      // Part B: Genuine falling heavy steel block onto bonded limestone tower still fractures cleanly
      const dropWorld = trackWorld();
      dropWorld.loadStage(
        makeStage(
          [
            {
              id: 'floor',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 20, y: 1.0, z: 20 },
              isStaticFoundation: true,
            },
            { id: 't1', shape: 'box', material: 'limestone', position: { x: 0, y: 2.0, z: 0 }, size: { x: 2, y: 2, z: 2 } },
            { id: 't2', shape: 'box', material: 'limestone', position: { x: 0, y: 4.0, z: 0 }, size: { x: 2, y: 2, z: 2 } },
            { id: 'drop', shape: 'box', material: 'steel', position: { x: 0, y: 11.0, z: 0 }, size: { x: 2, y: 2, z: 2 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const dropRes = stepMany(dropWorld, 120);
      assertAllFinite(dropRes.last);
      expect(dropRes.fractures.length).toBeGreaterThanOrEqual(2);
      expect(Math.max(...dropRes.impacts.map((i) => i.impulse))).toBeGreaterThan(50_000);

      // Part C: Flush 2x2 tiled grid (Wall2x2) stays 100% stable at rest (0 fractures over 180 ticks)
      for (const mat of ['glass', 'limestone'] as const) {
        const wallWorld = trackWorld();
        wallWorld.loadStage(
          makeStage(
            [
              {
                id: 'floor',
                shape: 'box',
                material: 'concrete',
                position: { x: 0, y: 0.5, z: 0 },
                size: { x: 20, y: 1.0, z: 20 },
                isStaticFoundation: true,
              },
              { id: 'bl', shape: 'box', material: mat, position: { x: -1, y: 2, z: 0 }, size: { x: 2, y: 2, z: 2 } },
              { id: 'br', shape: 'box', material: mat, position: { x: 1, y: 2, z: 0 }, size: { x: 2, y: 2, z: 2 } },
              { id: 'tl', shape: 'box', material: mat, position: { x: -1, y: 4, z: 0 }, size: { x: 2, y: 2, z: 2 } },
              { id: 'tr', shape: 'box', material: mat, position: { x: 1, y: 4, z: 0 }, size: { x: 2, y: 2, z: 2 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const wallRest = stepMany(wallWorld, 180);
        assertAllFinite(wallRest.last);
        expect(wallRest.fractures).toHaveLength(0);
      }
    });
  });

  // Suite 23: Broken Horizontal Bridge & Twin-Tower Skybridge Cantilever Collapse
  describe('23. Broken Horizontal Bridge & Skybridge Cantilever Collapse', () => {
    it('snaps and collapses the unsupported 8m stone bridge stub (B1+B2) when far pier P1 is blasted out while leaving tower C1..C4 standing', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage(
          [
            {
              id: 'fL',
              shape: 'box',
              material: 'concrete',
              position: { x: -4, y: 0.5, z: 0 },
              size: { x: 6, y: 1, z: 6 },
              isStaticFoundation: true,
            },
            {
              id: 'fR',
              shape: 'box',
              material: 'concrete',
              position: { x: 10, y: 0.5, z: 0 },
              size: { x: 4, y: 1, z: 4 },
              isStaticFoundation: true,
            },
            { id: 'C1', shape: 'box', material: 'concrete', position: { x: -4, y: 2, z: 0 }, size: { x: 4, y: 2, z: 4 } },
            { id: 'C2', shape: 'box', material: 'concrete', position: { x: -4, y: 4, z: 0 }, size: { x: 4, y: 2, z: 4 } },
            { id: 'C3', shape: 'box', material: 'concrete', position: { x: -4, y: 6, z: 0 }, size: { x: 4, y: 2, z: 4 } },
            { id: 'C4', shape: 'box', material: 'concrete', position: { x: -4, y: 8, z: 0 }, size: { x: 4, y: 2, z: 4 } },
            { id: 'B1', shape: 'beam', material: 'limestone', position: { x: 0, y: 4.0, z: 0 }, size: { x: 4, y: 1.5, z: 2.5 } },
            { id: 'B2', shape: 'beam', material: 'limestone', position: { x: 4, y: 4.0, z: 0 }, size: { x: 4, y: 1.5, z: 2.5 } },
            { id: 'B3', shape: 'beam', material: 'limestone', position: { x: 8, y: 4.0, z: 0 }, size: { x: 4, y: 1.5, z: 2.5 } },
            { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: 10, y: 2.125, z: 0 }, size: { x: 1.4, y: 2.25, z: 1.4 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );

      // Zero resting fractures over 60 ticks
      const rest = stepMany(world, 60);
      expect(rest.fractures).toHaveLength(0);

      // Blast far pier P1
      world.fireOrdnance('slug', { x: 10, y: 2.0, z: 7.0 }, { x: 0, y: 0.3, z: -46 });
      const res = stepMany(world, 360, rest.endTime);
      assertAllFinite(res.last);

      // Unsupported 8m bridge stub (B1 + B2) MUST snap and plunge into the ocean (zero floating sleeping stubs)
      const b1 = res.last.poses.find((p) => p.id === 'B1')!;
      const b2 = res.last.poses.find((p) => p.id === 'B2')!;
      const b3 = res.last.poses.find((p) => p.id === 'B3')!;
      const p1 = res.last.poses.find((p) => p.id === 'P1')!;
      expect(b1.fractured).toBe(true);
      expect(b1.position.y).toBeLessThan(0);
      expect(b2.position.y).toBeLessThan(0);
      expect(b3.position.y).toBeLessThan(2.5);
      expect(p1.position.y).toBeLessThan(0);

      // Grounded concrete core tower stays upright
      for (const [id, y] of [
        ['C1', 2],
        ['C2', 4],
        ['C3', 6],
        ['C4', 8],
      ] as const) {
        const pose = res.last.poses.find((p) => p.id === id)!;
        expect(Math.abs(pose.position.y - y)).toBeLessThan(0.1);
      }
    });

    it('snaps and collapses BOTH 4m skybridge halves (B1+B2 and B6+B7) when center span B4 is blasted out of a 14m twin-tower skybridge', () => {
      const blocks: BlockSpec[] = [
        {
          id: 'fL',
          shape: 'box',
          material: 'concrete',
          position: { x: -9, y: 0.5, z: 0 },
          size: { x: 6, y: 1, z: 6 },
          isStaticFoundation: true,
        },
        {
          id: 'fR',
          shape: 'box',
          material: 'concrete',
          position: { x: 9, y: 0.5, z: 0 },
          size: { x: 6, y: 1, z: 6 },
          isStaticFoundation: true,
        },
        { id: 'TL1', shape: 'box', material: 'concrete', position: { x: -9, y: 2.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
        { id: 'TL2', shape: 'box', material: 'concrete', position: { x: -9, y: 5.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
        { id: 'TL3', shape: 'box', material: 'concrete', position: { x: -9, y: 8.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
        { id: 'TR1', shape: 'box', material: 'concrete', position: { x: 9, y: 2.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
        { id: 'TR2', shape: 'box', material: 'concrete', position: { x: 9, y: 5.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
        { id: 'TR3', shape: 'box', material: 'concrete', position: { x: 9, y: 8.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
      ];
      const beamXs = [-6, -4, -2, 0, 2, 4, 6];
      for (let i = 0; i < beamXs.length; i++) {
        blocks.push({
          id: `B${i + 1}`,
          shape: 'beam',
          material: 'limestone',
          position: { x: beamXs[i]!, y: 5.5, z: 0 },
          size: { x: 2.0, y: 1.6, z: 2.4 },
        });
      }

      const world = trackWorld();
      world.loadStage(makeStage(blocks, { foundationHeight: 1.0 }));

      // Zero resting fractures over 60 ticks
      const rest = stepMany(world, 60);
      expect(rest.fractures).toHaveLength(0);

      // Blast center span B4
      world.fireOrdnance('slug', { x: 0, y: 5.5, z: 7.0 }, { x: 0, y: 0.3, z: -46 });
      const res = stepMany(world, 360, rest.endTime);
      assertAllFinite(res.last);

      // BOTH unsupported 4m bridge stubs (B1+B2 and B6+B7) MUST snap and fall (zero sleeping mid-air stubs)
      for (const id of ['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7']) {
        const pose = res.last.poses.find((p) => p.id === id)!;
        expect(pose.fractured).toBe(true);
        expect(pose.position.y).toBeLessThan(2.5);
      }
      expect(res.last.poses.find((p) => p.id === 'B2')!.position.y).toBeLessThan(0);
      expect(res.last.poses.find((p) => p.id === 'B6')!.position.y).toBeLessThan(0);

      // Both grounded concrete towers stay standing
      for (const id of ['TL1', 'TL2', 'TL3', 'TR1', 'TR2', 'TR3']) {
        const spec = blocks.find((b) => b.id === id)!;
        const pose = res.last.poses.find((p) => p.id === id)!;
        expect(Math.abs(pose.position.y - spec.position.y)).toBeLessThan(0.1);
      }
    });
  });

  // Suite 24: Iteration 5 Surgical Fixes — Resting Impact Gate, Cantilever Trim, Rotated Hull, Top-of-Pier Overhang & High-Q Resonance
  describe('24. Resting ContactImpactEvent Gate, Cantilever Trim Immunity, Rotated Convex Hull, Top-of-Pier Overhang & High-Q Resonance', () => {
    it('emits 0 phantom ContactImpactEvents on motionless Wall4x4 (limestone/steel) and 90-block citadel while preserving dynamic and soft-attach impacts', () => {
      // Part A: Motionless flush Wall4x4 (limestone & steel), 300 ticks, 0 shots -> 0 phantom impacts & 0 fractures
      for (const mat of ['limestone', 'steel'] as const) {
        const wallBlocks: BlockSpec[] = [
          {
            id: 'floor',
            shape: 'box',
            material: 'concrete',
            position: { x: 0, y: 0.5, z: 0 },
            size: { x: 24, y: 1.0, z: 24 },
            isStaticFoundation: true,
          },
        ];
        for (let row = 0; row < 4; row++) {
          for (let col = 0; col < 4; col++) {
            wallBlocks.push({
              id: `w_${row}_${col}`,
              shape: 'box',
              material: mat,
              position: { x: -3 + col * 2, y: 2 + row * 2, z: 0 },
              size: { x: 2, y: 2, z: 2 },
            });
          }
        }
        const world = trackWorld();
        world.loadStage(makeStage(wallBlocks, { foundationHeight: 1.0 }));
        const rest = stepMany(world, 300);
        assertAllFinite(rest.last);
        expect(rest.fractures).toHaveLength(0);
        expect(rest.impacts).toHaveLength(0);
      }

      // Part B: Motionless 90-block mixed citadel (flush 3x3 floor slabs + pillars), 120 ticks, 0 shots -> 0 phantom impacts
      const citBlocks: BlockSpec[] = [
        {
          id: 'plinth',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 0.5, z: 0 },
          size: { x: 24, y: 1.0, z: 24 },
          isStaticFoundation: true,
        },
      ];
      let cy = 1.0;
      for (let floor = 0; floor < 5; floor++) {
        // 9 pillars per floor (45 total)
        for (let xi = -1; xi <= 1; xi++) {
          for (let zi = -1; zi <= 1; zi++) {
            citBlocks.push({
              id: `p_${floor}_${xi}_${zi}`,
              shape: 'pillar',
              material: floor === 0 ? 'concrete' : 'limestone',
              position: { x: xi * 4, y: cy + 1.2, z: zi * 4 },
              size: { x: 1.0, y: 2.4, z: 1.0 },
            });
          }
        }
        // 9 flush 4x0.6x4 floor slabs per floor (45 total -> 90 dynamic blocks)
        for (let xi = -1; xi <= 1; xi++) {
          for (let zi = -1; zi <= 1; zi++) {
            citBlocks.push({
              id: `s_${floor}_${xi}_${zi}`,
              shape: 'box',
              material: floor === 4 ? 'steel' : 'concrete',
              position: { x: xi * 4, y: cy + 2.7, z: zi * 4 },
              size: { x: 4.0, y: 0.6, z: 4.0 },
            });
          }
        }
        cy += 3.0;
      }
      const citWorld = trackWorld();
      citWorld.loadStage(makeStage(citBlocks, { foundationHeight: 1.0 }));
      const citRest = stepMany(citWorld, 120);
      assertAllFinite(citRest.last);
      expect(citRest.fractures).toHaveLength(0);
      expect(citRest.impacts).toHaveLength(0);

      // Part C: Soft-attach breach/vortex hits and dynamic drops STILL emit ContactImpactEvents
      for (const ord of ['breach', 'vortex'] as const) {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              {
                id: 'floor',
                shape: 'box',
                material: 'concrete',
                position: { x: 0, y: 0.5, z: 0 },
                size: { x: 16, y: 1.0, z: 16 },
                isStaticFoundation: true,
              },
              { id: 'b1', shape: 'box', material: 'limestone', position: { x: 0, y: 2, z: 0 }, size: { x: 2, y: 2, z: 2 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        w.fireOrdnance(ord, { x: 0, y: 2.0, z: 6.0 }, { x: 0, y: 0.2, z: -30 });
        const hitRes = stepMany(w, 25);
        expect(hitRes.impacts.length).toBeGreaterThanOrEqual(1);
      }

      const dropWorld = trackWorld();
      dropWorld.loadStage(
        makeStage(
          [
            {
              id: 'floor',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 16, y: 1.0, z: 16 },
              isStaticFoundation: true,
            },
            { id: 'drop', shape: 'box', material: 'limestone', position: { x: 0, y: 6.0, z: 0 }, size: { x: 2, y: 2, z: 2 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const dropRes = stepMany(dropWorld, 90);
      expect(dropRes.impacts.length).toBeGreaterThanOrEqual(1);
    });

    it('keeps an intact concrete cantilevered observatory standing when outer decorative glass trim G1 or roof parapet R2 is shot off', () => {
      // Repro 1A: Roof parapet R2 shot off -> C1 and R1 stay 100% standing
      const world1A = trackWorld();
      world1A.loadStage(
        makeStage(
          [
            {
              id: 'fL',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 6, y: 1, z: 6 },
              isStaticFoundation: true,
            },
            { id: 'T1', shape: 'box', material: 'concrete', position: { x: 0, y: 2.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
            { id: 'T2', shape: 'box', material: 'concrete', position: { x: 0, y: 5.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
            { id: 'T3', shape: 'box', material: 'concrete', position: { x: 0, y: 8.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
            { id: 'C1', shape: 'beam', material: 'concrete', position: { x: 5.0, y: 6.0, z: 0 }, size: { x: 6.0, y: 1.2, z: 3.5 } },
            { id: 'R1', shape: 'box', material: 'concrete', position: { x: 4.0, y: 7.1, z: 0 }, size: { x: 3.0, y: 1.0, z: 0.6 } },
            { id: 'R2', shape: 'glassPane', material: 'glass', position: { x: 6.5, y: 7.1, z: 0 }, size: { x: 2.0, y: 1.0, z: 0.6 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const rest1A = stepMany(world1A, 60);
      expect(rest1A.fractures).toHaveLength(0);

      world1A.fireOrdnance('slug', { x: 7.3, y: 7.1, z: 5.0 }, { x: 0, y: 0.2, z: -18 });
      const res1A = stepMany(world1A, 240, rest1A.endTime);
      assertAllFinite(res1A.last);

      // R2 broke cleanly, zero concrete tower-anchor fractures, C1 and R1 stay intact at y ≈ 6.0 / 7.1
      expect(res1A.fractures.some((f) => f.material === 'glass')).toBe(true);
      expect(res1A.fractures.some((f) => f.material === 'concrete')).toBe(false);
      const c1A = res1A.last.poses.find((p) => p.id === 'C1')!;
      const r1A = res1A.last.poses.find((p) => p.id === 'R1')!;
      expect(Math.abs(c1A.position.y - 6.0)).toBeLessThan(0.15);
      expect(Math.abs(r1A.position.y - 7.1)).toBeLessThan(0.15);

      // Repro 1B: Outer glass trim G1 shot off -> C1 stays 100% standing
      const world1B = trackWorld();
      world1B.loadStage(
        makeStage(
          [
            {
              id: 'fL',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 6, y: 1, z: 6 },
              isStaticFoundation: true,
            },
            { id: 'T1', shape: 'box', material: 'concrete', position: { x: 0, y: 2.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
            { id: 'T2', shape: 'box', material: 'concrete', position: { x: 0, y: 5.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
            { id: 'T3', shape: 'box', material: 'concrete', position: { x: 0, y: 8.5, z: 0 }, size: { x: 4, y: 3, z: 4 } },
            { id: 'C1', shape: 'beam', material: 'concrete', position: { x: 4.5, y: 6.0, z: 0 }, size: { x: 5.0, y: 1.2, z: 3.5 } },
            { id: 'G1', shape: 'glassPane', material: 'glass', position: { x: 7.15, y: 6.0, z: 0 }, size: { x: 0.3, y: 1.2, z: 3.0 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const rest1B = stepMany(world1B, 60);
      expect(rest1B.fractures).toHaveLength(0);

      world1B.fireOrdnance('slug', { x: 7.15, y: 6.0, z: 5.0 }, { x: 0, y: 0.2, z: -18 });
      const res1B = stepMany(world1B, 240, rest1B.endTime);
      assertAllFinite(res1B.last);

      expect(res1B.fractures.some((f) => f.material === 'glass')).toBe(true);
      expect(res1B.fractures.some((f) => f.material === 'concrete')).toBe(false);
      const c1B = res1B.last.poses.find((p) => p.id === 'C1')!;
      expect(Math.abs(c1B.position.y - 6.0)).toBeLessThan(0.15);
    });

    it('collapses a 45-degree rotated twin-anchor bridge identically to 0 degrees using rotation-invariant 2D XZ convex hull support distance', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const rotPos = (lx: number, ly: number, lz: number) => ({
          x: lx * c + lz * s,
          y: ly,
          z: -lx * s + lz * c,
        });

        const world = trackWorld();
        world.loadStage(
          makeStage(
            [
              {
                id: 'TL_A',
                shape: 'box',
                material: 'concrete',
                position: rotPos(-3, 3, -4),
                size: { x: 4, y: 6, z: 2 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              {
                id: 'TL_B',
                shape: 'box',
                material: 'concrete',
                position: rotPos(-3, 3, 4),
                size: { x: 4, y: 6, z: 2 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              {
                id: 'fR',
                shape: 'box',
                material: 'concrete',
                position: rotPos(5.5, 0.5, 0),
                size: { x: 4, y: 1, z: 4 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              {
                id: 'P1',
                shape: 'pillar',
                material: 'limestone',
                position: rotPos(5.5, 2.125, 0),
                size: { x: 1.4, y: 2.25, z: 1.4 },
                rotationY: rad,
              },
              {
                id: 'B1',
                shape: 'beam',
                material: 'timber',
                position: rotPos(1.0, 4.0, 0),
                size: { x: 4.0, y: 1.5, z: 10.0 },
                rotationY: rad,
              },
              {
                id: 'B2',
                shape: 'beam',
                material: 'timber',
                position: rotPos(4.5, 4.0, 0),
                size: { x: 3.0, y: 1.5, z: 10.0 },
                rotationY: rad,
              },
            ],
            { foundationHeight: 1.0 },
          ),
        );

        const rest = stepMany(world, 60);
        expect(rest.fractures).toHaveLength(0);

        // Fire directly into P1 along rotated local -Z axis
        const p1Origin = rotPos(5.5, 2.125, 7.0);
        const p1Vel = { x: -46 * s, y: 0.3, z: -46 * c };
        world.fireOrdnance('slug', p1Origin, p1Vel);

        const res = stepMany(world, 360, rest.endTime);
        assertAllFinite(res.last);

        const b1 = res.last.poses.find((p) => p.id === 'B1')!;
        expect(b1.fractured).toBe(true);
        expect(b1.position.y).toBeLessThan(1.0);
      }
    });

    it('snaps an overhanging 8m deck D1 resting ON TOP of pier P0 when adjacent pier P1 & span D2 are blasted, while keeping intact 3-bay viaduct spans standing', () => {
      // Part A: TopPierTrap — 8m limestone deck D1 on 2m pier P0 overhangs 6m once P1/D2 are blasted
      const world = trackWorld();
      world.loadStage(
        makeStage(
          [
            {
              id: 'fL',
              shape: 'box',
              material: 'concrete',
              position: { x: -4, y: 0.5, z: 0 },
              size: { x: 5, y: 1, z: 5 },
              isStaticFoundation: true,
            },
            {
              id: 'fR',
              shape: 'box',
              material: 'concrete',
              position: { x: 6, y: 0.5, z: 0 },
              size: { x: 3, y: 1, z: 3 },
              isStaticFoundation: true,
            },
            { id: 'P0', shape: 'box', material: 'concrete', position: { x: -4, y: 2.5, z: 0 }, size: { x: 2.0, y: 3.0, z: 2.5 } },
            { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: 6, y: 2.5, z: 0 }, size: { x: 1.4, y: 3.0, z: 1.4 } },
            { id: 'D1', shape: 'beam', material: 'limestone', position: { x: -1, y: 4.75, z: 0 }, size: { x: 8.0, y: 1.5, z: 2.5 } },
            { id: 'D2', shape: 'beam', material: 'limestone', position: { x: 5, y: 4.75, z: 0 }, size: { x: 4.0, y: 1.5, z: 2.5 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );

      const rest = stepMany(world, 60);
      expect(rest.fractures).toHaveLength(0);

      world.fireOrdnance('slug', { x: 6, y: 2.5, z: 7.0 }, { x: 0, y: 0.3, z: -46 });
      const res = stepMany(world, 360, rest.endTime);
      assertAllFinite(res.last);

      const d1 = res.last.poses.find((p) => p.id === 'D1')!;
      const p1 = res.last.poses.find((p) => p.id === 'P1')!;
      expect(d1.fractured).toBe(true);
      expect(d1.position.y).toBeLessThan(1.0);
      expect(p1.position.y).toBeLessThan(0);

      // Part B: Intact 3-bay on-top-of-pier viaduct keeps S1 & S2 standing when outer P3/S3 are blasted
      const viaWorld = trackWorld();
      viaWorld.loadStage(
        makeStage(
          [
            {
              id: 'vf',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 26, y: 1, z: 6 },
              isStaticFoundation: true,
            },
            { id: 'VP0', shape: 'box', material: 'concrete', position: { x: -9, y: 2.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 2.4 } },
            { id: 'VP1', shape: 'box', material: 'concrete', position: { x: -3, y: 2.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 2.4 } },
            { id: 'VP2', shape: 'box', material: 'concrete', position: { x: 3, y: 2.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 2.4 } },
            { id: 'VP3', shape: 'pillar', material: 'limestone', position: { x: 9, y: 2.5, z: 0 }, size: { x: 1.4, y: 3.0, z: 1.4 } },
            { id: 'VS1', shape: 'beam', material: 'concrete', position: { x: -6, y: 4.75, z: 0 }, size: { x: 6.0, y: 1.5, z: 2.4 } },
            { id: 'VS2', shape: 'beam', material: 'concrete', position: { x: 0, y: 4.75, z: 0 }, size: { x: 6.0, y: 1.5, z: 2.4 } },
            { id: 'VS3', shape: 'beam', material: 'limestone', position: { x: 6, y: 4.75, z: 0 }, size: { x: 6.0, y: 1.5, z: 2.4 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const viaRest = stepMany(viaWorld, 60);
      expect(viaRest.fractures).toHaveLength(0);

      viaWorld.fireOrdnance('slug', { x: 9, y: 2.5, z: 7.0 }, { x: 0, y: 0.3, z: -46 });
      const viaRes = stepMany(viaWorld, 240, viaRest.endTime);
      assertAllFinite(viaRes.last);

      const vs1 = viaRes.last.poses.find((p) => p.id === 'VS1')!;
      const vs2 = viaRes.last.poses.find((p) => p.id === 'VS2')!;
      expect(Math.abs(vs1.position.y - 4.75)).toBeLessThan(0.15);
      expect(Math.abs(vs2.position.y - 4.75)).toBeLessThan(0.15);
    });

    it('restricts host resonance shear to high-Q materials with distance attenuation so a 20m wharf never tele-shatters far pier p3 (17.5m away)', () => {
      const allMaterials = ['timber', 'limestone', 'concrete', 'steel', 'brass', 'glass'] as const;

      for (const mat of allMaterials) {
        const world = trackWorld();
        world.loadStage(
          makeStage(
            [
              {
                id: 'found',
                shape: 'box',
                material: 'concrete',
                position: { x: 0, y: 0.5, z: 0 },
                size: { x: 26, y: 1.0, z: 8 },
                isStaticFoundation: true,
              },
              { id: 'p0', shape: 'box', material: mat, position: { x: -8, y: 2.5, z: 0 }, size: { x: 2.0, y: 3.0, z: 2.0 } },
              { id: 'p1', shape: 'box', material: mat, position: { x: -3, y: 2.5, z: 0 }, size: { x: 2.0, y: 3.0, z: 2.0 } },
              { id: 'p2', shape: 'box', material: mat, position: { x: 3, y: 2.5, z: 0 }, size: { x: 2.0, y: 3.0, z: 2.0 } },
              { id: 'p3', shape: 'box', material: mat, position: { x: 8, y: 2.5, z: 0 }, size: { x: 2.0, y: 3.0, z: 2.0 } },
              { id: 'deck', shape: 'beam', material: mat, position: { x: 0, y: 4.75, z: 0 }, size: { x: 20.0, y: 1.5, z: 2.5 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );

        const rest = stepMany(world, 30);
        expect(rest.fractures).toHaveLength(0);

        // Minimum-speed 20 m/s resonance tap on the far-left tip (x = -9.5; p3 is 17.5m away at x = +8)
        world.fireOrdnance('resonance', { x: -9.5, y: 4.75, z: 5.0 }, { x: 0, y: 0.1, z: -20 });

        let t = rest.endTime;
        let bounceTick = -1;
        const bounce1FarFractures: FractureEvent[] = [];
        const allFarFractures: FractureEvent[] = [];
        let lastOut = rest.last;
        for (let tick = 0; tick < 90; tick++) {
          t += FIXED_DT;
          const out = world.step(FIXED_DT, t);
          assertAllFinite(out);
          lastOut = out;
          if (bounceTick < 0 && out.explosions.some((e) => e.kind === 'resonance')) {
            bounceTick = tick;
          }
          for (const f of out.fractures) {
            if (f.position.x > 6.5) {
              allFarFractures.push(f);
              if (bounceTick >= 0 && tick <= bounceTick + 1) {
                bounce1FarFractures.push(f);
              }
            }
          }
        }

        expect(bounceTick).toBeGreaterThanOrEqual(0);
        // Zero infinite-range bounce-1 tele-shatter of far pier p3 (17.5m away) across ALL 6 materials
        expect(bounce1FarFractures, `${mat} bounce-1 far fractures`).toHaveLength(0);
        if (mat !== 'glass') {
          // Non-glass materials retain p1..p3 intact for the full 90 ticks (p0 only breaks near impact)
          expect(allFarFractures, `${mat} 90-tick far fractures`).toHaveLength(0);
          const p3 = lastOut.poses.find((p) => p.id === 'p3')!;
          expect(p3.fractured, `${mat} p3 fractured`).toBe(false);
          expect(Math.abs(p3.position.y - 2.5)).toBeLessThan(0.1);
        }
      }

      // Medium-range (6.5m, outside 3.5m blastRadius) acoustic conduction contrast:
      // High-Q resonant walls (steel, brass, glass) conduct shear 6.5m up to fracture the limestone cap,
      // while damped walls (concrete, limestone, timber) do not conduct resonance shear.
      for (const [wallMat, shouldBreakCap] of [
        ['steel', true],
        ['brass', true],
        ['glass', true],
        ['concrete', false],
        ['limestone', false],
        ['timber', false],
      ] as const) {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              {
                id: 'found',
                shape: 'box',
                material: 'concrete',
                position: { x: 0, y: 0.5, z: 0 },
                size: { x: 14, y: 1.0, z: 8 },
                isStaticFoundation: true,
                bondStrengthMultiplier: 4.0,
              },
              {
                id: 'wall',
                shape: 'box',
                material: wallMat,
                position: { x: 0, y: 5.0, z: 0 },
                size: { x: 2.4, y: 8.0, z: 2.4 },
              },
              {
                id: 'cap',
                shape: 'box',
                material: 'limestone',
                position: { x: 0, y: 9.5, z: 0 },
                size: { x: 2.4, y: 1.0, z: 2.4 },
              },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const r = stepMany(w, 20);
        expect(r.fractures).toHaveLength(0);
        w.fireOrdnance('resonance', { x: 0, y: 2.6, z: 5.0 }, { x: 0, y: 0.1, z: -20 });
        const hit = stepMany(w, 20, r.endTime);
        assertAllFinite(hit.last);
        const brokeCap = hit.fractures.some((f) => f.position.y > 8.5);
        expect(brokeCap, `${wallMat} wall conducting 6.5m to cap`).toBe(shouldBreakCap);
      }
    });
  });

  // Suite 25: Iteration 6 Surgical Fixes — Degenerate 2D Convex Hull, Exact Rectangular Vertical Footprints & Parallel Multi-Girder Pass 3
  describe('25. Degenerate 2D Support Hull Math, Exact Rectangular Vertical Contact Footprints & Parallel Multi-Girder Coalescing', () => {
    it('computes exact distance outside degenerate/near-collinear support hulls and maintains rotational invariance across 0..135 degrees', () => {
      // Reviewer 1 & 2 Counterexample A: Z-aligned wall with 1e-11m float drift must NOT drop extreme vertex (0, +4)
      const wallA = [
        { x: 0, z: -4 },
        { x: 0, z: 4 },
        { x: 1e-11, z: -4 },
      ];
      expect(computeDistanceOutsideSupportHull(0, 0, wallA)).toBeLessThan(1e-9);
      expect(computeDistanceOutsideSupportHull(0, 2, wallA)).toBeLessThan(1e-9);
      expect(computeDistanceOutsideSupportHull(0, 6, wallA)).toBeCloseTo(2.0, 6);
      expect(computeDistanceOutsideSupportHull(0, -6, wallA)).toBeCloseTo(2.0, 6);

      // Reviewer 2 Counterexample B: Z-aligned 3-anchor wall with 1e-11m middle drift must NOT erase z in (0, +4]
      const wallB = [
        { x: 2, z: -4 },
        { x: 2 + 1e-11, z: 0 },
        { x: 2, z: 4 },
      ];
      expect(computeDistanceOutsideSupportHull(2, 2, wallB)).toBeLessThan(1e-9);
      expect(computeDistanceOutsideSupportHull(2, -2, wallB)).toBeLessThan(1e-9);
      expect(computeDistanceOutsideSupportHull(2, 6, wallB)).toBeCloseTo(2.0, 6);

      // Reviewer 2 Counterexample C: Skinny needle triangle queried 1.9m past tip must return 1.9, NOT 0
      const needleC = [
        { x: 0, z: -5 },
        { x: 5e-10, z: 0 },
        { x: 0, z: 5 },
      ];
      expect(computeDistanceOutsideSupportHull(0, 6.9, needleC)).toBeCloseTo(1.9, 6);
      expect(computeDistanceOutsideSupportHull(0, -6.9, needleC)).toBeCloseTo(1.9, 6);
      expect(computeDistanceOutsideSupportHull(0, 0, needleC)).toBeLessThan(1e-9);

      // Reviewer 1 Counterexample D: Skinny triangle with 1.5e-10m base queried 2.0m outside must return 2.0, NOT 0
      const needleD = [
        { x: 0, z: -4 },
        { x: 1.5e-10, z: -4 },
        { x: 0, z: 4 },
      ];
      expect(computeDistanceOutsideSupportHull(0, -6.0, needleD)).toBeCloseTo(2.0, 6);
      expect(computeDistanceOutsideSupportHull(0, 6.0, needleD)).toBeCloseTo(2.0, 6);
      expect(computeDistanceOutsideSupportHull(0, 0, needleD)).toBeLessThan(1e-9);

      // Rotational invariance across 0..135 degrees for both rectangular footprint and near-collinear wall
      const baseRect = [
        { x: -0.5, z: -5 },
        { x: 0.5, z: -5 },
        { x: 0.5, z: 5 },
        { x: -0.5, z: 5 },
      ];
      for (const deg of [0, 15, 30, 45, 60, 90, 135]) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const rot = (p: { x: number; z: number }) => ({
          x: p.x * c + p.z * s,
          z: -p.x * s + p.z * c,
        });

        const rotRect = baseRect.map(rot);
        const insidePt = rot({ x: 0, z: 3.5 });
        const outsideX = rot({ x: 1.5, z: 0 }); // 1.0m outside +X face
        const outsideZ = rot({ x: 0, z: 7.0 }); // 2.0m outside +Z face
        expect(computeDistanceOutsideSupportHull(insidePt.x, insidePt.z, rotRect)).toBeLessThan(1e-9);
        expect(computeDistanceOutsideSupportHull(outsideX.x, outsideX.z, rotRect)).toBeCloseTo(1.0, 6);
        expect(computeDistanceOutsideSupportHull(outsideZ.x, outsideZ.z, rotRect)).toBeCloseTo(2.0, 6);

        const rotNeedle = needleC.map(rot);
        const tipOutside = rot({ x: 0, z: 6.9 });
        const onWall = rot({ x: 0, z: 2.0 });
        expect(computeDistanceOutsideSupportHull(tipOutside.x, tipOutside.z, rotNeedle)).toBeCloseTo(1.9, 6);
        expect(computeDistanceOutsideSupportHull(onWall.x, onWall.z, rotNeedle)).toBeLessThan(1e-8);
      }
    });

    it('uses exact rectangular vertical contact footprints so overhanging decks on thin wide abutment walls (0.8x10, 1.0x10 at 0/45 deg) collapse cleanly AND 0%-overhang wall+turret stays 100% intact', () => {
      // Direction A: Overhanging 75%-78% bridge slabs on thin wide concrete abutment walls MUST collapse
      const dirAConfigs = [
        { wallThick: 0.8, wallWidth: 10.0, deckLen: 3.6, deg: 0 },
        { wallThick: 0.8, wallWidth: 10.0, deckLen: 3.6, deg: 45 },
        { wallThick: 1.0, wallWidth: 10.0, deckLen: 4.0, deg: 0 },
        { wallThick: 1.0, wallWidth: 10.0, deckLen: 4.0, deg: 45 },
        { wallThick: 1.0, wallWidth: 8.0, deckLen: 3.6, deg: 0 },
      ] as const;

      for (const cfg of dirAConfigs) {
        const rad = (cfg.deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const rotPos = (lx: number, ly: number, lz: number) => ({
          x: lx * c + lz * s,
          y: ly,
          z: -lx * s + lz * c,
        });

        const p0X = -4.0;
        const d1X = p0X - cfg.wallThick * 0.5 + cfg.deckLen * 0.5;
        const d1Right = p0X - cfg.wallThick * 0.5 + cfg.deckLen;
        const d2Len = 3.2;
        const d2X = d1Right + d2Len * 0.5;
        const p1X = d2X + 0.7;

        const world = trackWorld();
        world.loadStage(
          makeStage(
            [
              {
                id: 'fL',
                shape: 'box',
                material: 'concrete',
                position: rotPos(p0X, 0.5, 0),
                size: { x: 4.0, y: 1.0, z: cfg.wallWidth + 2.0 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              {
                id: 'fR',
                shape: 'box',
                material: 'concrete',
                position: rotPos(p1X, 0.5, 0),
                size: { x: 3.0, y: 1.0, z: 4.0 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              {
                id: 'P0',
                shape: 'box',
                material: 'concrete',
                position: rotPos(p0X, 2.5, 0),
                size: { x: cfg.wallThick, y: 3.0, z: cfg.wallWidth },
                rotationY: rad,
              },
              {
                id: 'D1',
                shape: 'beam',
                material: 'limestone',
                position: rotPos(d1X, 4.75, 0),
                size: { x: cfg.deckLen, y: 1.5, z: cfg.wallWidth },
                rotationY: rad,
              },
              {
                id: 'D2',
                shape: 'beam',
                material: 'limestone',
                position: rotPos(d2X, 4.75, 0),
                size: { x: d2Len, y: 1.5, z: 4.0 },
                rotationY: rad,
              },
              {
                id: 'P1',
                shape: 'pillar',
                material: 'limestone',
                position: rotPos(p1X, 2.5, 0),
                size: { x: 1.2, y: 3.0, z: 1.2 },
                rotationY: rad,
              },
            ],
            { foundationHeight: 1.0 },
          ),
        );

        const rest = stepMany(world, 60);
        expect(rest.fractures, `DirA ${cfg.wallThick}x${cfg.wallWidth}@${cfg.deg} rest`).toHaveLength(0);

        const slugOrigin = rotPos(p1X, 2.5, 7.0);
        const slugVel = { x: -48 * s, y: 0.3, z: -48 * c };
        world.fireOrdnance('slug', slugOrigin, slugVel);

        const res = stepMany(world, 360, rest.endTime);
        assertAllFinite(res.last);

        const d1 = res.last.poses.find((p) => p.id === 'D1')!;
        expect(d1.fractured, `DirA ${cfg.wallThick}x${cfg.wallWidth}@${cfg.deg} D1 fractured`).toBe(true);
        // Drops >2.5m from y=4.75 (landing onto sea/plinth top y=1.0 + 0.75 = 1.75m; never frozen at 4.75m)
        expect(d1.position.y, `DirA ${cfg.wallThick}x${cfg.wallWidth}@${cfg.deg} D1 collapsed`).toBeLessThan(2.2);
      }

      // Direction B (Pass 3): 0%-overhang 1.0x10 concrete wall + flush deck + turret at z=+3.5 stays 100% standing when distant P1 is shot
      const dirBWorld = trackWorld();
      dirBWorld.loadStage(
        makeStage(
          [
            {
              id: 'fL',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 4.0, y: 1.0, z: 12.0 },
              isStaticFoundation: true,
            },
            {
              id: 'fR',
              shape: 'box',
              material: 'concrete',
              position: { x: 6.0, y: 0.5, z: 0 },
              size: { x: 3.0, y: 1.0, z: 4.0 },
              isStaticFoundation: true,
            },
            {
              id: 'P0',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 2.5, z: 0 },
              size: { x: 1.0, y: 3.0, z: 10.0 },
            },
            {
              id: 'D1',
              shape: 'beam',
              material: 'limestone',
              position: { x: 0, y: 4.75, z: 0 },
              size: { x: 1.0, y: 1.5, z: 10.0 },
            },
            {
              id: 'H_turret',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 8.5, z: 3.5 },
              size: { x: 1.0, y: 6.0, z: 2.5 },
            },
            {
              id: 'D2',
              shape: 'beam',
              material: 'timber',
              position: { x: 3.5, y: 4.75, z: 0 },
              size: { x: 6.0, y: 1.5, z: 2.5 },
            },
            {
              id: 'P1',
              shape: 'pillar',
              material: 'limestone',
              position: { x: 6.0, y: 2.5, z: 0 },
              size: { x: 1.2, y: 3.0, z: 1.2 },
            },
          ],
          { foundationHeight: 1.0 },
        ),
      );

      const restB = stepMany(dirBWorld, 60);
      expect(restB.fractures).toHaveLength(0);

      dirBWorld.fireOrdnance('slug', { x: 6.0, y: 2.5, z: 7.0 }, { x: 0, y: 0.3, z: -48 });
      const resB = stepMany(dirBWorld, 240, restB.endTime);
      assertAllFinite(resB.last);

      // Distant P1/D2 collapse cleanly, while P0 <-> D1 and fL <-> P0 suffer 0 fractures
      const p0B = resB.last.poses.find((p) => p.id === 'P0')!;
      const d1B = resB.last.poses.find((p) => p.id === 'D1')!;
      const turretB = resB.last.poses.find((p) => p.id === 'H_turret')!;
      const wallBondFractures = resB.fractures.filter(
        (f) => Math.abs(f.position.x) < 0.2 && (Math.abs(f.position.y - 4.0) < 0.4 || Math.abs(f.position.y - 1.0) < 0.4),
      );
      expect(wallBondFractures).toHaveLength(0);
      expect(p0B.fractured).toBe(false);
      expect(Math.abs(p0B.position.y - 2.5)).toBeLessThan(0.05);
      expect(Math.abs(d1B.position.y - 4.75)).toBeLessThan(0.05);
      expect(Math.abs(turretB.position.y - 8.5)).toBeLessThan(0.05);

      // Direction B (Pass 1): 0%-overhang 1.0x10 wall + turret loses a small outer downward prop P_aux at z=-5.6 -> Pass 1 sees full z=[-5,+5] wall and causes 0 false fractures
      const dirBPass1 = trackWorld();
      dirBPass1.loadStage(
        makeStage(
          [
            {
              id: 'fL',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 6.0, y: 1.0, z: 16.0 },
              isStaticFoundation: true,
            },
            {
              id: 'P0',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 2.5, z: 0 },
              size: { x: 1.0, y: 3.0, z: 10.0 },
            },
            {
              id: 'P_aux',
              shape: 'pillar',
              material: 'glass',
              position: { x: 0, y: 2.5, z: -5.6 },
              size: { x: 0.8, y: 3.0, z: 0.8 },
            },
            {
              id: 'D1',
              shape: 'beam',
              material: 'concrete',
              position: { x: 0, y: 4.75, z: -0.5 },
              size: { x: 1.0, y: 1.5, z: 11.0 },
            },
            {
              id: 'H_turret',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 8.5, z: 3.5 },
              size: { x: 1.0, y: 6.0, z: 2.5 },
            },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const restP1 = stepMany(dirBPass1, 60);
      expect(restP1.fractures).toHaveLength(0);

      dirBPass1.fireOrdnance('slug', { x: 3.5, y: 1.6, z: -5.6 }, { x: -12, y: 0.3, z: 0 });
      const resP1 = stepMany(dirBPass1, 240, restP1.endTime);
      assertAllFinite(resP1.last);

      // Only the glass prop P_aux breaks; Pass 1 sees the exact z=[-5,+5] wall footprint -> 0 concrete fractures
      expect(resP1.fractures.some((f) => f.material === 'glass')).toBe(true);
      expect(resP1.fractures.some((f) => f.material === 'concrete')).toBe(false);
      const p0P1 = resP1.last.poses.find((p) => p.id === 'P0')!;
      const d1P1 = resP1.last.poses.find((p) => p.id === 'D1')!;
      const turretP1 = resP1.last.poses.find((p) => p.id === 'H_turret')!;
      expect(p0P1.fractured).toBe(false);
      expect(Math.abs(p0P1.position.y - 2.5)).toBeLessThan(0.05);
      expect(Math.abs(d1P1.position.y - 4.75)).toBeLessThan(0.05);
      expect(Math.abs(turretP1.position.y - 8.5)).toBeLessThan(0.05);
    });

    it('coalesces parallel co-elevated twin-girder (2x0.8x8m) and triple-girder (3x0.8x8m) TopPierTrap decks in Pass 3 so ALL overhanging girders plunge off P0', () => {
      const girderConfigs = [
        { count: 2, width: 0.8, length: 8.0 },
        { count: 3, width: 0.8, length: 8.0 },
        { count: 2, width: 0.6, length: 5.5 },
        { count: 3, width: 0.6, length: 5.5 },
        { count: 3, width: 0.6, length: 8.0 },
      ] as const;

      for (const cfg of girderConfigs) {
        const totalZ = cfg.count * cfg.width;
        const p0X = -4.0;
        const d1X = -5.0 + cfg.length * 0.5;
        const d1Right = -5.0 + cfg.length;
        const d2Len = 4.0;
        const d2X = d1Right + d2Len * 0.5;
        const p1X = d2X + 1.0;

        const blocks: BlockSpec[] = [
          {
            id: 'fL',
            shape: 'box',
            material: 'concrete',
            position: { x: p0X, y: 0.5, z: 0 },
            size: { x: 5.0, y: 1.0, z: totalZ + 3.0 },
            isStaticFoundation: true,
          },
          {
            id: 'fR',
            shape: 'box',
            material: 'concrete',
            position: { x: p1X, y: 0.5, z: 0 },
            size: { x: 3.0, y: 1.0, z: 3.5 },
            isStaticFoundation: true,
          },
          {
            id: 'P0',
            shape: 'box',
            material: 'concrete',
            position: { x: p0X, y: 2.5, z: 0 },
            size: { x: 2.0, y: 3.0, z: totalZ },
          },
          {
            id: 'P1',
            shape: 'pillar',
            material: 'limestone',
            position: { x: p1X, y: 2.5, z: 0 },
            size: { x: 1.4, y: 3.0, z: 1.4 },
          },
          {
            id: 'D2',
            shape: 'beam',
            material: 'limestone',
            position: { x: d2X, y: 4.75, z: 0 },
            size: { x: d2Len, y: 1.5, z: totalZ },
          },
        ];

        const girderIds: string[] = [];
        for (let k = 0; k < cfg.count; k++) {
          const id = `D1_${k}`;
          girderIds.push(id);
          const z = -totalZ * 0.5 + cfg.width * (k + 0.5);
          blocks.push({
            id,
            shape: 'beam',
            material: 'limestone',
            position: { x: d1X, y: 4.75, z },
            size: { x: cfg.length, y: 1.5, z: cfg.width },
          });
        }

        const world = trackWorld();
        world.loadStage(makeStage(blocks, { foundationHeight: 1.0 }));

        const rest = stepMany(world, 60);
        expect(rest.fractures, `${cfg.count}x${cfg.width}x${cfg.length} rest`).toHaveLength(0);

        world.fireOrdnance('slug', { x: p1X, y: 2.5, z: 7.0 }, { x: 0, y: 0.3, z: -48 });
        const res = stepMany(world, 360, rest.endTime);
        assertAllFinite(res.last);

        // ALL parallel overhanging girders MUST snap off P0 and plunge (zero mid-air mutual levitation)
        for (const id of girderIds) {
          const g = res.last.poses.find((p) => p.id === id)!;
          expect(g.fractured, `${cfg.count}x${cfg.width}x${cfg.length} ${id} fractured`).toBe(true);
          expect(g.position.y, `${cfg.count}x${cfg.width}x${cfg.length} ${id} plunged`).toBeLessThan(1.5);
        }
      }
    });
  });

  // Suite 26: Iteration 7 Surgical Fixes — Unified Pass 3 isSelfOverhanging Coalescing & Rotated Cylinder Lateral SAT
  describe('26. Unified Pass 3 Multi-Layer / Spaced / Flanking Girder Coalescing & Rotated Cylinder Lateral Bonding', () => {
    it('coalesces spaced twin girders + shared upper roadbed (2E-1 / SinglePier & TwinPiers at 0/45 deg across steel, concrete, limestone) with zero rest fractures and complete collapse', () => {
      const rotHelper = (deg: number) => {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        return {
          rad,
          c,
          s,
          pos: (lx: number, ly: number, lz: number) => ({
            x: lx * c + lz * s,
            y: ly,
            z: -lx * s + lz * c,
          }),
        };
      };

      // Part A: 2E-1 (iter6_chal1) at 0° and 45° (limestone twin spaced girders + shared Road1)
      for (const deg of [0, 45] as const) {
        const { rad, c, s, pos } = rotHelper(deg);
        const world = trackWorld();
        world.loadStage(
          makeStage(
            [
              {
                id: 'fL',
                shape: 'box',
                material: 'concrete',
                position: pos(-4, 0.5, 0),
                size: { x: 5, y: 1, z: 5.5 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              {
                id: 'fR',
                shape: 'box',
                material: 'concrete',
                position: pos(6, 0.5, 0),
                size: { x: 3, y: 1, z: 4 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              {
                id: 'P0',
                shape: 'box',
                material: 'concrete',
                position: pos(-4, 2.5, 0),
                size: { x: 2, y: 3, z: 3.2 },
                rotationY: rad,
              },
              {
                id: 'P1',
                shape: 'pillar',
                material: 'limestone',
                position: pos(6, 2.5, 0),
                size: { x: 1.4, y: 3, z: 1.4 },
                rotationY: rad,
              },
              {
                id: 'G_L',
                shape: 'beam',
                material: 'limestone',
                position: pos(-1, 4.5, -1.0),
                size: { x: 8, y: 1, z: 0.8 },
                rotationY: rad,
              },
              {
                id: 'G_R',
                shape: 'beam',
                material: 'limestone',
                position: pos(-1, 4.5, 1.0),
                size: { x: 8, y: 1, z: 0.8 },
                rotationY: rad,
              },
              {
                id: 'Road1',
                shape: 'box',
                material: 'limestone',
                position: pos(-1, 5.4, 0),
                size: { x: 8, y: 0.8, z: 3.0 },
                rotationY: rad,
              },
              {
                id: 'D2',
                shape: 'beam',
                material: 'limestone',
                position: pos(5, 4.5, 0),
                size: { x: 4, y: 1, z: 3.0 },
                rotationY: rad,
              },
            ],
            { foundationHeight: 1.0 },
          ),
        );

        const rest = stepMany(world, 60);
        expect(rest.fractures, `2E-1@${deg} rest`).toHaveLength(0);

        world.fireOrdnance('slug', pos(6, 2.5, 7.0), { x: -48 * s, y: 0.3, z: -48 * c });
        const res = stepMany(world, 360, rest.endTime);
        assertAllFinite(res.last);

        for (const id of ['G_L', 'G_R', 'Road1']) {
          const p = res.last.poses.find((b) => b.id === id)!;
          expect(p.position.y, `2E-1@${deg} ${id} collapsed`).toBeLessThan(2.5);
        }
      }

      // Part B: iter6_chal2 SinglePier (steel/concrete/limestone @ 0°, steel @ 45°) & TwinPiers (concrete @ 0°)
      const chal2Cases: Array<{
        label: string;
        mat: 'steel' | 'concrete' | 'limestone';
        deg: number;
        twinPiers: boolean;
      }> = [
        { label: 'SinglePier 0 steel', mat: 'steel', deg: 0, twinPiers: false },
        { label: 'SinglePier 0 concrete', mat: 'concrete', deg: 0, twinPiers: false },
        { label: 'SinglePier 0 limestone', mat: 'limestone', deg: 0, twinPiers: false },
        { label: 'TwinPiers 0 concrete', mat: 'concrete', deg: 0, twinPiers: true },
        { label: 'SinglePier 45 steel', mat: 'steel', deg: 45, twinPiers: false },
      ];

      for (const tc of chal2Cases) {
        const { rad, c, s, pos } = rotHelper(tc.deg);
        const blocks: BlockSpec[] = [
          {
            id: 'fL',
            shape: 'box',
            material: 'concrete',
            position: pos(0, 0.25, 0),
            size: { x: 3.0, y: 0.5, z: 6.0 },
            rotationY: rad,
            isStaticFoundation: true,
          },
          {
            id: 'fR',
            shape: 'box',
            material: 'concrete',
            position: pos(10, 0.25, 0),
            size: { x: 3.0, y: 0.5, z: 6.0 },
            rotationY: rad,
            isStaticFoundation: true,
          },
          {
            id: 'P1',
            shape: 'box',
            material: 'limestone',
            position: pos(10, 2.5, 0),
            size: { x: 1.0, y: 4.0, z: 4.4 },
            rotationY: rad,
          },
          {
            id: 'G1_L',
            shape: 'beam',
            material: tc.mat,
            position: pos(2.75, 4.85, -1.5),
            size: { x: 6.5, y: 0.7, z: 0.8 },
            rotationY: rad,
          },
          {
            id: 'G2_L',
            shape: 'beam',
            material: tc.mat,
            position: pos(2.75, 4.85, 1.5),
            size: { x: 6.5, y: 0.7, z: 0.8 },
            rotationY: rad,
          },
          {
            id: 'G1_R',
            shape: 'beam',
            material: tc.mat,
            position: pos(8.25, 4.85, -1.5),
            size: { x: 4.5, y: 0.7, z: 0.8 },
            rotationY: rad,
          },
          {
            id: 'G2_R',
            shape: 'beam',
            material: tc.mat,
            position: pos(8.25, 4.85, 1.5),
            size: { x: 4.5, y: 0.7, z: 0.8 },
            rotationY: rad,
          },
          {
            id: 'R_L',
            shape: 'box',
            material: 'concrete',
            position: pos(2.75, 5.45, 0),
            size: { x: 6.5, y: 0.5, z: 3.8 },
            rotationY: rad,
          },
        ];

        if (tc.twinPiers) {
          blocks.push(
            {
              id: 'P0a',
              shape: 'box',
              material: 'concrete',
              position: pos(0, 2.5, -1.5),
              size: { x: 1.0, y: 4.0, z: 1.0 },
              rotationY: rad,
            },
            {
              id: 'P0b',
              shape: 'box',
              material: 'concrete',
              position: pos(0, 2.5, 1.5),
              size: { x: 1.0, y: 4.0, z: 1.0 },
              rotationY: rad,
            },
          );
        } else {
          blocks.push({
            id: 'P0',
            shape: 'box',
            material: 'concrete',
            position: pos(0, 2.5, 0),
            size: { x: 1.0, y: 4.0, z: 4.4 },
            rotationY: rad,
          });
        }

        const world = trackWorld();
        world.loadStage(makeStage(blocks, { foundationHeight: 0.5 }));
        const rest = stepMany(world, 30);
        expect(rest.fractures, `${tc.label} rest`).toHaveLength(0);

        // Detonate breach charge on P1
        world.fireOrdnance('breach', pos(10, 2.5, 5.5), { x: -24 * s, y: 0.2, z: -24 * c });
        let t = rest.endTime;
        let detonated = false;
        for (let k = 0; k < 40; k++) {
          t += FIXED_DT;
          const out = world.step(FIXED_DT, t);
          if (!detonated && out.projectilePoses.some((p) => p.kind === 'breach' && p.armed)) {
            world.detonateActiveBreach();
            detonated = true;
            break;
          }
        }
        expect(detonated, `${tc.label} breach detonated`).toBe(true);
        const res = stepMany(world, 360, t);
        assertAllFinite(res.last);

        for (const id of ['G1_L', 'G2_L', 'R_L']) {
          const p = res.last.poses.find((b) => b.id === id)!;
          expect(p.position.y, `${tc.label} ${id} plunged`).toBeLessThan(1.5);
        }
      }
    });

    it('coalesces 2-layer stacked girder + roadway decks (2G at 0/45 deg & 2E-2 road-connected twin girders) with zero rest fractures and complete collapse', () => {
      // Part A: 2G at 0° and 45° — Road1 connects laterally to Road2 on P1; lower overhanging girder G1 has lostSpanSupport=0
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const pos = (lx: number, ly: number, lz: number) => ({
          x: lx * c + lz * s,
          y: ly,
          z: -lx * s + lz * c,
        });

        const world = trackWorld();
        world.loadStage(
          makeStage(
            [
              {
                id: 'fL',
                shape: 'box',
                material: 'concrete',
                position: pos(-4, 0.5, 0),
                size: { x: 5, y: 1, z: 5 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              {
                id: 'fR',
                shape: 'box',
                material: 'concrete',
                position: pos(6, 0.5, 0),
                size: { x: 3, y: 1, z: 4 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              {
                id: 'P0',
                shape: 'box',
                material: 'concrete',
                position: pos(-4, 2.5, 0),
                size: { x: 2, y: 3, z: 2.5 },
                rotationY: rad,
              },
              {
                id: 'P1',
                shape: 'pillar',
                material: 'limestone',
                position: pos(6, 3.0, 0),
                size: { x: 1.4, y: 4.0, z: 1.4 },
                rotationY: rad,
              },
              {
                id: 'G1',
                shape: 'beam',
                material: 'limestone',
                position: pos(-1, 4.5, 0),
                size: { x: 8, y: 1.0, z: 2.0 },
                rotationY: rad,
              },
              {
                id: 'Road1',
                shape: 'box',
                material: 'limestone',
                position: pos(-1, 5.5, 0),
                size: { x: 8, y: 1.0, z: 2.5 },
                rotationY: rad,
              },
              {
                id: 'Road2',
                shape: 'beam',
                material: 'limestone',
                position: pos(5, 5.5, 0),
                size: { x: 4, y: 1.0, z: 2.5 },
                rotationY: rad,
              },
            ],
            { foundationHeight: 1.0 },
          ),
        );

        const rest = stepMany(world, 60);
        expect(rest.fractures, `2G@${deg} rest`).toHaveLength(0);

        world.fireOrdnance('slug', pos(6, 2.5, 7.0), { x: -48 * s, y: 0.3, z: -48 * c });
        const res = stepMany(world, 360, rest.endTime);
        assertAllFinite(res.last);

        const g1 = res.last.poses.find((p) => p.id === 'G1')!;
        const r1 = res.last.poses.find((p) => p.id === 'Road1')!;
        expect(g1.fractured, `2G@${deg} G1 fractured`).toBe(true);
        expect(g1.position.y, `2G@${deg} G1 collapsed`).toBeLessThan(2.5);
        expect(r1.position.y, `2G@${deg} Road1 collapsed`).toBeLessThan(3.0);
      }

      // Part B: 2E-2 — Spaced twin girders G_L/G_R (lostSpanSupport=0) carrying Road1 connected laterally to Road2 on P1
      const world2E2 = trackWorld();
      world2E2.loadStage(
        makeStage(
          [
            {
              id: 'fL',
              shape: 'box',
              material: 'concrete',
              position: { x: -4, y: 0.5, z: 0 },
              size: { x: 5, y: 1, z: 5.5 },
              isStaticFoundation: true,
            },
            {
              id: 'fR',
              shape: 'box',
              material: 'concrete',
              position: { x: 6, y: 0.5, z: 0 },
              size: { x: 3, y: 1, z: 4 },
              isStaticFoundation: true,
            },
            { id: 'P0', shape: 'box', material: 'concrete', position: { x: -4, y: 2.5, z: 0 }, size: { x: 2, y: 3, z: 3.2 } },
            { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: 6, y: 3.0, z: 0 }, size: { x: 1.4, y: 4.0, z: 1.4 } },
            { id: 'G_L', shape: 'beam', material: 'limestone', position: { x: -1, y: 4.5, z: -1.0 }, size: { x: 8, y: 1.0, z: 0.8 } },
            { id: 'G_R', shape: 'beam', material: 'limestone', position: { x: -1, y: 4.5, z: 1.0 }, size: { x: 8, y: 1.0, z: 0.8 } },
            { id: 'Road1', shape: 'box', material: 'limestone', position: { x: -1, y: 5.4, z: 0 }, size: { x: 8, y: 0.8, z: 3.0 } },
            { id: 'Road2', shape: 'beam', material: 'limestone', position: { x: 5, y: 5.4, z: 0 }, size: { x: 4, y: 0.8, z: 3.0 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const rest2E2 = stepMany(world2E2, 60);
      expect(rest2E2.fractures).toHaveLength(0);

      world2E2.fireOrdnance('slug', { x: 6, y: 2.5, z: 7.0 }, { x: 0, y: 0.3, z: -48 });
      const res2E2 = stepMany(world2E2, 360, rest2E2.endTime);
      assertAllFinite(res2E2.last);

      for (const id of ['G_L', 'G_R', 'Road1']) {
        const p = res2E2.last.poses.find((b) => b.id === id)!;
        expect(p.position.y, `2E-2 ${id} collapsed`).toBeLessThan(2.5);
      }
    });

    it('coalesces flanking parallel overhanging girders with lostSpanSupport === 0 (Counterexamples A & B: narrow central D2 and split twin side-trusses D2_0/D2_2)', () => {
      // Counterexample A (2F) at 0° and 45°: 3-girder deck + narrow central D2 touching D1_1 only
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const pos = (lx: number, ly: number, lz: number) => ({
          x: lx * c + lz * s,
          y: ly,
          z: -lx * s + lz * c,
        });

        const world = trackWorld();
        world.loadStage(
          makeStage(
            [
              {
                id: 'fL',
                shape: 'box',
                material: 'concrete',
                position: pos(-4, 0.5, 0),
                size: { x: 5, y: 1, z: 5.4 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              {
                id: 'fR',
                shape: 'box',
                material: 'concrete',
                position: pos(6, 0.5, 0),
                size: { x: 3, y: 1, z: 3.5 },
                rotationY: rad,
                isStaticFoundation: true,
              },
              { id: 'P0', shape: 'box', material: 'concrete', position: pos(-4, 2.5, 0), size: { x: 2.0, y: 3.0, z: 2.4 }, rotationY: rad },
              { id: 'P1', shape: 'pillar', material: 'limestone', position: pos(6, 2.5, 0), size: { x: 1.4, y: 3.0, z: 1.4 }, rotationY: rad },
              { id: 'D1_0', shape: 'beam', material: 'limestone', position: pos(-1, 4.75, -0.8), size: { x: 8.0, y: 1.5, z: 0.8 }, rotationY: rad },
              { id: 'D1_1', shape: 'beam', material: 'limestone', position: pos(-1, 4.75, 0.0), size: { x: 8.0, y: 1.5, z: 0.8 }, rotationY: rad },
              { id: 'D1_2', shape: 'beam', material: 'limestone', position: pos(-1, 4.75, 0.8), size: { x: 8.0, y: 1.5, z: 0.8 }, rotationY: rad },
              { id: 'D2', shape: 'beam', material: 'limestone', position: pos(5, 4.75, 0.0), size: { x: 4.0, y: 1.5, z: 0.8 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );

        const rest = stepMany(world, 60);
        expect(rest.fractures, `2F-A@${deg} rest`).toHaveLength(0);

        world.fireOrdnance('slug', pos(6, 2.5, 7.0), { x: -48 * s, y: 0.3, z: -48 * c });
        const res = stepMany(world, 360, rest.endTime);
        assertAllFinite(res.last);

        for (const id of ['D1_0', 'D1_1', 'D1_2']) {
          const g = res.last.poses.find((p) => p.id === id)!;
          expect(g.fractured, `2F-A@${deg} ${id} fractured`).toBe(true);
          expect(g.position.y, `2F-A@${deg} ${id} plunged`).toBeLessThan(1.5);
        }
      }

      // Counterexample B: 3-girder deck + split twin side-trusses D2_0 & D2_2 (center D1_1 has lostSpanSupport=0)
      const worldB = trackWorld();
      worldB.loadStage(
        makeStage(
          [
            {
              id: 'fL',
              shape: 'box',
              material: 'concrete',
              position: { x: -4, y: 0.5, z: 0 },
              size: { x: 5, y: 1, z: 5.4 },
              isStaticFoundation: true,
            },
            {
              id: 'fR',
              shape: 'box',
              material: 'concrete',
              position: { x: 6, y: 0.5, z: 0 },
              size: { x: 3, y: 1, z: 4.0 },
              isStaticFoundation: true,
            },
            { id: 'P0', shape: 'box', material: 'concrete', position: { x: -4, y: 2.5, z: 0 }, size: { x: 2.0, y: 3.0, z: 2.4 } },
            { id: 'P1', shape: 'box', material: 'limestone', position: { x: 6, y: 2.5, z: 0 }, size: { x: 1.4, y: 3.0, z: 2.4 } },
            { id: 'D1_0', shape: 'beam', material: 'limestone', position: { x: -1, y: 4.75, z: -0.8 }, size: { x: 8.0, y: 1.5, z: 0.8 } },
            { id: 'D1_1', shape: 'beam', material: 'limestone', position: { x: -1, y: 4.75, z: 0.0 }, size: { x: 8.0, y: 1.5, z: 0.8 } },
            { id: 'D1_2', shape: 'beam', material: 'limestone', position: { x: -1, y: 4.75, z: 0.8 }, size: { x: 8.0, y: 1.5, z: 0.8 } },
            { id: 'D2_0', shape: 'beam', material: 'limestone', position: { x: 5, y: 4.75, z: -0.8 }, size: { x: 4.0, y: 1.5, z: 0.8 } },
            { id: 'D2_2', shape: 'beam', material: 'limestone', position: { x: 5, y: 4.75, z: 0.8 }, size: { x: 4.0, y: 1.5, z: 0.8 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const restB = stepMany(worldB, 60);
      expect(restB.fractures).toHaveLength(0);

      worldB.fireOrdnance('slug', { x: 6, y: 2.5, z: 7.0 }, { x: 0, y: 0.3, z: -48 });
      const resB = stepMany(worldB, 360, restB.endTime);
      assertAllFinite(resB.last);

      for (const id of ['D1_0', 'D1_1', 'D1_2']) {
        const g = resB.last.poses.find((p) => p.id === id)!;
        expect(g.fractured, `2F-B ${id} fractured`).toBe(true);
        expect(g.position.y, `2F-B ${id} plunged`).toBeLessThan(1.5);
      }
    });

    it('keeps circular lateral bonding 100% invariant to rotationY (0/30/45/60/90 deg cylinder-to-box and 45 deg circle-to-circle) and guards NaN/Infinity in computeDistanceOutsideSupportHull', () => {
      // Part A: 7C — Rotated 2m CylTower + flush 0° Balcony beam stays intact at y ≈ 4.0m across all rotations
      for (const deg of [0, 30, 45, 60, 90] as const) {
        const world = trackWorld();
        world.loadStage(
          makeStage(
            [
              {
                id: 'f',
                shape: 'box',
                material: 'concrete',
                position: { x: 0, y: 0.5, z: 0 },
                size: { x: 4, y: 1, z: 4 },
                isStaticFoundation: true,
              },
              {
                id: 'CylTower',
                shape: 'cylinder',
                material: 'concrete',
                position: { x: 0, y: 3.0, z: 0 },
                size: { x: 2.0, y: 4.0, z: 2.0 },
                rotationY: (deg * Math.PI) / 180,
              },
              {
                id: 'Balcony',
                shape: 'beam',
                material: 'concrete',
                position: { x: 2.0, y: 4.0, z: 0 },
                size: { x: 2.0, y: 1.0, z: 1.5 },
                rotationY: 0,
              },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(world, 60);
        assertAllFinite(rest.last);
        expect(rest.fractures, `7C@${deg} rest`).toHaveLength(0);
        const balc = rest.last.poses.find((p) => p.id === 'Balcony')!;
        expect(Math.abs(balc.position.y - 4.0), `7C@${deg} balcony intact`).toBeLessThan(0.05);
      }

      // Part B: 6m CylCap @ 0.7 rad + flush 0° D2 beam bonds laterally and holds intact
      const capWorld = trackWorld();
      capWorld.loadStage(
        makeStage(
          [
            {
              id: 'f',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 8, y: 1, z: 8 },
              isStaticFoundation: true,
            },
            {
              id: 'CylCap',
              shape: 'cylinder',
              material: 'concrete',
              position: { x: 0, y: 2.5, z: 0 },
              size: { x: 6.0, y: 3.0, z: 6.0 },
              rotationY: 0.7,
            },
            {
              id: 'D2',
              shape: 'beam',
              material: 'concrete',
              position: { x: 4.0, y: 3.0, z: 0 },
              size: { x: 2.0, y: 1.0, z: 2.0 },
              rotationY: 0,
            },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const capRest = stepMany(capWorld, 60);
      assertAllFinite(capRest.last);
      expect(capRest.fractures).toHaveLength(0);
      expect(Math.abs(capRest.last.poses.find((p) => p.id === 'D2')!.position.y - 3.0)).toBeLessThan(0.05);

      // Part C: Circle-vs-circle tangent lateral bond at 45° diagonal (plus non-touching cylinder negative check)
      const diag = Math.SQRT2; // distance = 2.0 = rA(1) + rB(1)
      const ccWorld = trackWorld();
      ccWorld.loadStage(
        makeStage(
          [
            {
              id: 'f',
              shape: 'box',
              material: 'concrete',
              position: { x: 0, y: 0.5, z: 0 },
              size: { x: 2.2, y: 1.0, z: 2.2 },
              isStaticFoundation: true,
            },
            {
              id: 'CylA',
              shape: 'cylinder',
              material: 'concrete',
              position: { x: 0, y: 3.0, z: 0 },
              size: { x: 2.0, y: 4.0, z: 2.0 },
              rotationY: Math.PI / 4,
            },
            {
              id: 'CylB_touch',
              shape: 'cylinder',
              material: 'concrete',
              position: { x: diag, y: 4.0, z: diag },
              size: { x: 2.0, y: 1.2, z: 2.0 },
              rotationY: 0.3,
            },
            {
              id: 'CylC_gap',
              shape: 'cylinder',
              material: 'concrete',
              position: { x: -diag - 0.25, y: 4.0, z: -diag - 0.25 },
              size: { x: 2.0, y: 1.2, z: 2.0 },
              rotationY: Math.PI / 4,
            },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const ccRest = stepMany(ccWorld, 60);
      assertAllFinite(ccRest.last);
      const touchPose = ccRest.last.poses.find((p) => p.id === 'CylB_touch')!;
      const gapPose = ccRest.last.poses.find((p) => p.id === 'CylC_gap')!;
      expect(Math.abs(touchPose.position.y - 4.0)).toBeLessThan(0.05);
      expect(gapPose.position.y).toBeLessThan(1.0); // non-touching diagonal cylinder must NOT falsely bond

      // Part D: computeDistanceOutsideSupportHull returns 0 consistently for NaN/Infinity across 0, 1, 2, 3 points
      const pointSets = [
        [],
        [{ x: 1, z: 2 }],
        [
          { x: 0, z: 0 },
          { x: 4, z: 0 },
        ],
        [
          { x: 0, z: 0 },
          { x: 4, z: 0 },
          { x: 2, z: 3 },
        ],
      ] as const;
      for (const pts of pointSets) {
        expect(computeDistanceOutsideSupportHull(Number.NaN, 0, pts)).toBe(0);
        expect(computeDistanceOutsideSupportHull(0, Number.NaN, pts)).toBe(0);
        expect(computeDistanceOutsideSupportHull(Number.POSITIVE_INFINITY, 0, pts)).toBe(0);
        expect(computeDistanceOutsideSupportHull(0, Number.NEGATIVE_INFINITY, pts)).toBe(0);
      }
    });

    it('preserves non-over-collapse invariants on an intact 3-bay multi-girder viaduct and 45-degree 0%-overhang wall+turret', () => {
      // Part A: 3-bay twin-girder + shared-roadbed viaduct — blasting outer pier VP3 collapses Bay 3 only; Bays 1 & 2 stay standing
      const viaBlocks: BlockSpec[] = [
        {
          id: 'vf',
          shape: 'box',
          material: 'concrete',
          position: { x: 0, y: 0.5, z: 0 },
          size: { x: 26, y: 1, z: 6 },
          isStaticFoundation: true,
        },
        { id: 'VP0', shape: 'box', material: 'concrete', position: { x: -9, y: 2.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 3.2 } },
        { id: 'VP1', shape: 'box', material: 'concrete', position: { x: -3, y: 2.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 3.2 } },
        { id: 'VP2', shape: 'box', material: 'concrete', position: { x: 3, y: 2.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 3.2 } },
        { id: 'VP3', shape: 'pillar', material: 'limestone', position: { x: 9, y: 2.3, z: 0 }, size: { x: 1.2, y: 2.6, z: 1.2 } },
        { id: 'VP3_cap', shape: 'box', material: 'limestone', position: { x: 9, y: 3.8, z: 0 }, size: { x: 1.2, y: 0.4, z: 2.8 } },
      ];
      const bayXs = [-6, 0, 6];
      for (let b = 0; b < 3; b++) {
        const mat = b === 2 ? 'limestone' : 'concrete';
        viaBlocks.push(
          { id: `G${b + 1}_L`, shape: 'beam', material: mat, position: { x: bayXs[b]!, y: 4.5, z: -1.0 }, size: { x: 6.0, y: 1.0, z: 0.8 } },
          { id: `G${b + 1}_R`, shape: 'beam', material: mat, position: { x: bayXs[b]!, y: 4.5, z: 1.0 }, size: { x: 6.0, y: 1.0, z: 0.8 } },
          { id: `R${b + 1}`, shape: 'box', material: mat, position: { x: bayXs[b]!, y: 5.4, z: 0 }, size: { x: 6.0, y: 0.8, z: 3.0 } },
        );
      }
      const viaWorld = trackWorld();
      viaWorld.loadStage(makeStage(viaBlocks, { foundationHeight: 1.0 }));
      const viaRest = stepMany(viaWorld, 60);
      expect(viaRest.fractures).toHaveLength(0);

      viaWorld.fireOrdnance('slug', { x: 9, y: 2.3, z: 7.0 }, { x: 0, y: 0.3, z: -55 });
      const viaRes = stepMany(viaWorld, 300, viaRest.endTime);
      assertAllFinite(viaRes.last);

      for (const [id, expectedY] of [
        ['G1_L', 4.5],
        ['G1_R', 4.5],
        ['R1', 5.4],
        ['G2_L', 4.5],
        ['G2_R', 4.5],
        ['R2', 5.4],
      ] as const) {
        const pose = viaRes.last.poses.find((p) => p.id === id)!;
        expect(Math.abs(pose.position.y - expectedY), `viaduct ${id} stays standing`).toBeLessThan(0.15);
      }
      for (const [id, maxY] of [
        ['G3_L', 3.5],
        ['G3_R', 3.5],
        ['R3', 4.2],
      ] as const) {
        const pose = viaRes.last.poses.find((p) => p.id === id)!;
        expect(pose.position.y, `viaduct outer bay ${id} collapses`).toBeLessThan(maxY);
      }

      // Part B: 45° 0%-overhang wall + flush deck + turret (Dir B) suffers 0 concrete fractures when distant P1 is blasted
      const rad = Math.PI / 4;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      const pos = (lx: number, ly: number, lz: number) => ({
        x: lx * c + lz * s,
        y: ly,
        z: -lx * s + lz * c,
      });
      const dirB45 = trackWorld();
      dirB45.loadStage(
        makeStage(
          [
            {
              id: 'fL',
              shape: 'box',
              material: 'concrete',
              position: pos(0, 0.5, 0),
              size: { x: 4.0, y: 1.0, z: 12.0 },
              rotationY: rad,
              isStaticFoundation: true,
            },
            {
              id: 'fR',
              shape: 'box',
              material: 'concrete',
              position: pos(6.0, 0.5, 0),
              size: { x: 3.0, y: 1.0, z: 4.0 },
              rotationY: rad,
              isStaticFoundation: true,
            },
            { id: 'P0', shape: 'box', material: 'concrete', position: pos(0, 2.5, 0), size: { x: 1.0, y: 3.0, z: 10.0 }, rotationY: rad },
            { id: 'D1', shape: 'beam', material: 'concrete', position: pos(0, 4.75, 0), size: { x: 1.0, y: 1.5, z: 10.0 }, rotationY: rad },
            { id: 'H_turret', shape: 'box', material: 'concrete', position: pos(0, 8.5, 3.5), size: { x: 1.0, y: 6.0, z: 2.5 }, rotationY: rad },
            { id: 'D2', shape: 'beam', material: 'timber', position: pos(3.5, 4.75, 0), size: { x: 6.0, y: 1.5, z: 2.5 }, rotationY: rad },
            { id: 'P1', shape: 'pillar', material: 'limestone', position: pos(6.0, 2.5, 0), size: { x: 1.2, y: 3.0, z: 1.2 }, rotationY: rad },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const restB45 = stepMany(dirB45, 60);
      expect(restB45.fractures).toHaveLength(0);

      dirB45.fireOrdnance('slug', pos(6.0, 2.5, 7.0), { x: -48 * s, y: 0.3, z: -48 * c });
      const resB45 = stepMany(dirB45, 240, restB45.endTime);
      assertAllFinite(resB45.last);

      expect(resB45.fractures.some((f) => f.material === 'concrete')).toBe(false);
      expect(resB45.last.poses.find((p) => p.id === 'P0')!.fractured).toBe(false);
      expect(Math.abs(resB45.last.poses.find((p) => p.id === 'D1')!.position.y - 4.75)).toBeLessThan(0.05);
      expect(Math.abs(resB45.last.poses.find((p) => p.id === 'H_turret')!.position.y - 8.5)).toBeLessThan(0.05);
    });
  });

  // =========================================================================
  // 27. Iteration 8 Regression Suite — Grounded Downward Support Invariant,
  //     Effective Base Hull, Order-Independent Pass 3 & Circular Disk Hulls
  // =========================================================================
  describe('27. Grounded Downward Support, Effective Base Hull, Order-Independent Pass 3 & Cylinder Disk Footprints', () => {
    it('collapses overhanging upper decks in bottom-to-top Cross-Braced Pier and Double-Deck viaduct topologies without visitedPass3 masking', () => {
      // Part A: Cross-braced pier (P0_bot / P0_top + LowerStrut + 70% overhanging D1) in natural bottom-to-top order
      const bracedWorld = trackWorld();
      bracedWorld.loadStage(
        makeStage(
          [
            { id: 'fL', shape: 'box', material: 'concrete', position: { x: -4, y: 0.5, z: 0 }, size: { x: 5, y: 1, z: 5 }, isStaticFoundation: true },
            { id: 'fR', shape: 'box', material: 'concrete', position: { x: 6, y: 0.5, z: 0 }, size: { x: 3, y: 1, z: 4 }, isStaticFoundation: true },
            { id: 'P0_bot', shape: 'box', material: 'concrete', position: { x: -4, y: 1.75, z: 0 }, size: { x: 2.4, y: 1.5, z: 3.0 } },
            { id: 'P0_top', shape: 'box', material: 'concrete', position: { x: -4, y: 3.25, z: 0 }, size: { x: 2.4, y: 1.5, z: 3.0 } },
            { id: 'P1_bot', shape: 'pillar', material: 'limestone', position: { x: 6, y: 1.75, z: 0 }, size: { x: 1.4, y: 1.5, z: 1.4 } },
            { id: 'P1_top', shape: 'pillar', material: 'limestone', position: { x: 6, y: 3.25, z: 0 }, size: { x: 1.4, y: 1.5, z: 1.4 } },
            { id: 'LowerStrut', shape: 'beam', material: 'limestone', position: { x: 1.25, y: 3.25, z: 0 }, size: { x: 8.1, y: 0.8, z: 1.0 } },
            { id: 'D1', shape: 'beam', material: 'limestone', position: { x: -1.2, y: 4.5, z: 0 }, size: { x: 8.0, y: 1.0, z: 1.2 } },
            { id: 'D2', shape: 'beam', material: 'limestone', position: { x: 4.8, y: 4.5, z: 0 }, size: { x: 4.0, y: 1.0, z: 1.2 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const bracedRest = stepMany(bracedWorld, 60);
      expect(bracedRest.fractures).toHaveLength(0);

      bracedWorld.fireOrdnance('slug', { x: 6, y: 2.0, z: 7.0 }, { x: 0, y: 0.3, z: -50 });
      const bracedRes = stepMany(bracedWorld, 360, bracedRest.endTime);
      assertAllFinite(bracedRes.last);

      expect(Math.abs(bracedRes.last.poses.find((p) => p.id === 'P0_top')!.position.y - 3.25)).toBeLessThan(0.1);
      expect(bracedRes.last.poses.find((p) => p.id === 'D1')!.position.y, 'braced-pier D1 collapses').toBeLessThan(4.0);

      // Part B: Double-Deck viaduct (P0_bot -> LowerCap -> MidCol + LowerSpan + 75% overhanging UpperD1)
      const ddWorld = trackWorld();
      ddWorld.loadStage(
        makeStage(
          [
            { id: 'fL', shape: 'box', material: 'concrete', position: { x: -4, y: 0.5, z: 0 }, size: { x: 5, y: 1, z: 5 }, isStaticFoundation: true },
            { id: 'fR', shape: 'box', material: 'concrete', position: { x: 6, y: 0.5, z: 0 }, size: { x: 3, y: 1, z: 4 }, isStaticFoundation: true },
            { id: 'P0_bot', shape: 'box', material: 'concrete', position: { x: -4, y: 2.0, z: 0 }, size: { x: 2.4, y: 2.0, z: 3.0 } },
            { id: 'LowerCap', shape: 'box', material: 'concrete', position: { x: -4, y: 3.5, z: 0 }, size: { x: 2.4, y: 1.0, z: 3.0 } },
            { id: 'MidCol', shape: 'box', material: 'concrete', position: { x: -4, y: 5.0, z: 0 }, size: { x: 2.0, y: 2.0, z: 2.4 } },
            { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: 6, y: 3.5, z: 0 }, size: { x: 1.4, y: 5.0, z: 1.4 } },
            { id: 'LowerSpan', shape: 'beam', material: 'limestone', position: { x: 1.25, y: 3.5, z: 0 }, size: { x: 8.1, y: 0.8, z: 1.2 } },
            { id: 'UpperD1', shape: 'beam', material: 'limestone', position: { x: -1.0, y: 6.5, z: 0 }, size: { x: 8.0, y: 1.0, z: 1.2 } },
            { id: 'UpperD2', shape: 'beam', material: 'limestone', position: { x: 5.0, y: 6.5, z: 0 }, size: { x: 4.0, y: 1.0, z: 1.2 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const ddRest = stepMany(ddWorld, 60);
      expect(ddRest.fractures).toHaveLength(0);

      ddWorld.fireOrdnance('slug', { x: 6, y: 3.0, z: 7.0 }, { x: 0, y: 0.3, z: -55 });
      const ddRes = stepMany(ddWorld, 360, ddRest.endTime);
      assertAllFinite(ddRes.last);

      expect(Math.abs(ddRes.last.poses.find((p) => p.id === 'LowerCap')!.position.y - 3.5)).toBeLessThan(0.1);
      expect(Math.abs(ddRes.last.poses.find((p) => p.id === 'MidCol')!.position.y - 5.0)).toBeLessThan(0.1);
      expect(ddRes.last.poses.find((p) => p.id === 'UpperD1')!.position.y, 'double-deck UpperD1 collapses').toBeLessThan(5.5);
    });

    it('prevents non-overhanging intact viaduct bay S1 from laterally swallowing overhanging sibling D2_L', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage(
          [
            { id: 'f0', shape: 'box', material: 'concrete', position: { x: -6, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
            { id: 'f1', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
            { id: 'f2', shape: 'box', material: 'concrete', position: { x: 10, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
            { id: 'VP0', shape: 'box', material: 'concrete', position: { x: -6, y: 2.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 2.4 } },
            { id: 'VP1', shape: 'box', material: 'concrete', position: { x: 0, y: 2.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 2.4 } },
            { id: 'VP2', shape: 'pillar', material: 'limestone', position: { x: 10, y: 2.5, z: 0 }, size: { x: 1.4, y: 3.0, z: 1.4 } },
            { id: 'S1', shape: 'box', material: 'concrete', position: { x: -3.4, y: 4.75, z: 0 }, size: { x: 6.8, y: 1.5, z: 2.0 } },
            { id: 'D2_L', shape: 'beam', material: 'limestone', position: { x: 4.0, y: 4.75, z: -0.5 }, size: { x: 8.0, y: 1.5, z: 0.8 } },
            { id: 'D2_R', shape: 'beam', material: 'limestone', position: { x: 10.0, y: 4.75, z: -0.5 }, size: { x: 4.0, y: 1.5, z: 0.8 } },
            { id: 'G2_full', shape: 'beam', material: 'limestone', position: { x: 5.0, y: 4.75, z: 0.6 }, size: { x: 10.0, y: 1.5, z: 0.8 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const rest = stepMany(world, 60);
      expect(rest.fractures).toHaveLength(0);

      world.fireOrdnance('slug', { x: 10, y: 2.5, z: 7.0 }, { x: 0, y: 0.3, z: -55 });
      const res = stepMany(world, 360, rest.endTime);
      assertAllFinite(res.last);

      expect(Math.abs(res.last.poses.find((p) => p.id === 'S1')!.position.y - 4.75), 'intact S1 stays standing').toBeLessThan(0.1);
      expect(res.last.poses.find((p) => p.id === 'D2_L')!.position.y, '90%-overhanging D2_L collapses').toBeLessThan(3.0);
    });

    it('never treats vertically-unsupported underside blocks (cross-diaphragms, corbels, hanging ribs) as grounded downward supports in Pass 1 or Pass 3', () => {
      // Repro A: Cross-diaphragm X_L between twin girders under roadbed (concrete & limestone)
      for (const mat of ['concrete', 'limestone'] as const) {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: { x: 13, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.0, y: 3.5, z: 4.0 } },
              { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: 13, y: 2.55, z: 0 }, size: { x: 1.2, y: 3.1, z: 1.2 } },
              { id: 'P1_cap', shape: 'box', material: 'limestone', position: { x: 13, y: 4.3, z: 0 }, size: { x: 1.2, y: 0.4, z: 4.0 } },
              { id: 'G0_L', shape: 'beam', material: mat, position: { x: 3.25, y: 4.85, z: -1.4 }, size: { x: 6.5, y: 0.7, z: 0.6 } },
              { id: 'G1_L', shape: 'beam', material: mat, position: { x: 3.25, y: 4.85, z: 1.4 }, size: { x: 6.5, y: 0.7, z: 0.6 } },
              { id: 'X_L', shape: 'box', material: mat, position: { x: 3.5, y: 4.85, z: 0 }, size: { x: 0.8, y: 0.7, z: 2.2 } },
              { id: 'R_L', shape: 'box', material: mat, position: { x: 3.25, y: 5.45, z: 0 }, size: { x: 6.5, y: 0.5, z: 3.6 } },
              { id: 'G0_R', shape: 'beam', material: mat, position: { x: 9.75, y: 4.85, z: -1.4 }, size: { x: 6.5, y: 0.7, z: 0.6 } },
              { id: 'G1_R', shape: 'beam', material: mat, position: { x: 9.75, y: 4.85, z: 1.4 }, size: { x: 6.5, y: 0.7, z: 0.6 } },
              { id: 'R_R', shape: 'box', material: mat, position: { x: 9.75, y: 5.45, z: 0 }, size: { x: 6.5, y: 0.5, z: 3.6 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `Repro A ${mat} rest`).toHaveLength(0);

        w.fireOrdnance('slug', { x: 13, y: 2.55, z: 7.0 }, { x: 0, y: 0.3, z: -55 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'G0_L')!.position.y, `Repro A ${mat} G0_L`).toBeLessThan(3.5);
        expect(res.last.poses.find((p) => p.id === 'G1_L')!.position.y, `Repro A ${mat} G1_L`).toBeLessThan(3.5);
        expect(res.last.poses.find((p) => p.id === 'R_L')!.position.y, `Repro A ${mat} R_L`).toBeLessThan(4.0);
        expect(res.last.poses.find((p) => p.id === 'X_L')!.position.y, `Repro A ${mat} X_L`).toBeLessThan(3.5);
      }

      // Repro B: Underside corbel U_L under 6.5m steel girder at 0° and 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const pt = (lx: number, ly: number, lz: number) => ({
          x: lx * c + lz * s,
          y: ly,
          z: -lx * s + lz * c,
        });
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: pt(0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: pt(13, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: pt(0, 2.75, 0), size: { x: 1.0, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'P1', shape: 'pillar', material: 'limestone', position: pt(13, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'G0_L', shape: 'beam', material: 'steel', position: pt(3.25, 4.85, 0), size: { x: 6.5, y: 0.7, z: 1.0 }, rotationY: rad },
              { id: 'U_L', shape: 'box', material: 'steel', position: pt(3.5, 4.25, 0), size: { x: 1.2, y: 0.5, z: 1.0 }, rotationY: rad },
              { id: 'G0_R', shape: 'beam', material: 'steel', position: pt(9.75, 4.85, 0), size: { x: 6.5, y: 0.7, z: 1.0 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `Repro B ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', pt(13, 2.75, 7.0), { x: -55 * s, y: 0.3, z: -55 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'G0_L')!.position.y, `Repro B ${deg}deg G0_L`).toBeLessThan(3.5);
        expect(res.last.poses.find((p) => p.id === 'U_L')!.position.y, `Repro B ${deg}deg U_L`).toBeLessThan(3.0);
      }

      // Repro C: Pass 1 15m monolithic concrete slab + hanging underside rib HANG
      const slabBlocks: BlockSpec[] = [
        { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
        { id: 'f1', shape: 'box', material: 'concrete', position: { x: 14, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
        { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.2, y: 3.5, z: 1.6 } },
        { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: 14, y: 2.75, z: 0 }, size: { x: 1.2, y: 3.5, z: 1.2 } },
        { id: 'SLAB', shape: 'box', material: 'concrete', position: { x: 7.0, y: 4.9, z: 0 }, size: { x: 15.0, y: 0.8, z: 1.6 } },
        { id: 'HANG', shape: 'box', material: 'concrete', position: { x: 7.0, y: 4.25, z: 0 }, size: { x: 1.5, y: 0.5, z: 1.4 } },
      ];
      const wC = trackWorld();
      wC.loadStage(makeStage(slabBlocks, { foundationHeight: 1.0 }));
      const restC = stepMany(wC, 60);
      expect(restC.fractures).toHaveLength(0);

      wC.fireOrdnance('slug', { x: 14, y: 2.75, z: 7.0 }, { x: 0, y: 0.3, z: -55 });
      const resC = stepMany(wC, 360, restC.endTime);
      assertAllFinite(resC.last);
      expect(resC.last.poses.find((p) => p.id === 'SLAB')!.position.y, 'Repro C SLAB collapses').toBeLessThan(3.8);
      expect(resC.last.poses.find((p) => p.id === 'HANG')!.position.y, 'Repro C HANG collapses').toBeLessThan(3.2);

      // Control C: Blasting ONLY cosmetic hanging rib HANG leaves SLAB standing on intact P0 & P1
      const wCtrl = trackWorld();
      wCtrl.loadStage(
        makeStage(
          slabBlocks.map((b) => (b.id === 'HANG' ? { ...b, material: 'glass' as const } : b)),
          { foundationHeight: 1.0 },
        ),
      );
      const restCtrl = stepMany(wCtrl, 60);
      expect(restCtrl.fractures).toHaveLength(0);
      wCtrl.fireOrdnance('slug', { x: 7.0, y: 4.25, z: 6.0 }, { x: 0, y: 0.2, z: -40 });
      const resCtrl = stepMany(wCtrl, 180, restCtrl.endTime);
      assertAllFinite(resCtrl.last);
      expect(Math.abs(resCtrl.last.poses.find((p) => p.id === 'SLAB')!.position.y - 4.9)).toBeLessThan(0.1);
    });

    it('resolves multi-support effective base hulls (M2, M2b, M7g control) and stepped laterally-bonded overhanging girders (M5-narrow)', () => {
      const rotPt = (rad: number, lx: number, ly: number, lz: number) => {
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        return { x: lx * c + lz * s, y: ly, z: -lx * s + lz * c };
      };

      // Part A: M2 3-layer bridge (Girder on P0_L, MidBeam on Girder + P0_tall, Road1 on MidBeam) @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 0.5, 0), size: { x: 5, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 6, 0.5, 0), size: { x: 3, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0_L', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 2.5, -0.8), size: { x: 2, y: 3, z: 1.0 }, rotationY: rad },
              { id: 'P0_tall', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 3.0, 0.8), size: { x: 2, y: 4, z: 1.0 }, rotationY: rad },
              { id: 'P1', shape: 'pillar', material: 'limestone', position: rotPt(rad, 6, 3.5, 0), size: { x: 1.4, y: 5, z: 1.4 }, rotationY: rad },
              { id: 'Girder', shape: 'beam', material: 'limestone', position: rotPt(rad, -1, 4.5, -0.8), size: { x: 8, y: 1, z: 0.8 }, rotationY: rad },
              { id: 'MidBeam', shape: 'box', material: 'limestone', position: rotPt(rad, -1, 5.5, 0), size: { x: 8, y: 1, z: 2.6 }, rotationY: rad },
              { id: 'Road1', shape: 'box', material: 'limestone', position: rotPt(rad, -1, 6.5, 0), size: { x: 8, y: 1, z: 2.6 }, rotationY: rad },
              { id: 'Road2', shape: 'box', material: 'limestone', position: rotPt(rad, 5, 6.5, 0), size: { x: 4, y: 1, z: 2.6 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `M2 ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 6, 3.5, 7.0), { x: -58 * s, y: 0.3, z: -58 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'Girder')!.position.y, `M2 ${deg}deg Girder`).toBeLessThan(3.0);
        expect(res.last.poses.find((p) => p.id === 'MidBeam')!.position.y, `M2 ${deg}deg MidBeam`).toBeLessThan(4.0);
        expect(res.last.poses.find((p) => p.id === 'Road1')!.position.y, `M2 ${deg}deg Road1`).toBeLessThan(5.0);
      }

      // Part B: M2b 2-layer split roadbed resting on both overhanging girders AND central pier cap Cap0 @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 0.5, 0), size: { x: 5, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 6, 0.5, 0), size: { x: 3, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0_L', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 2.5, -1.0), size: { x: 2, y: 3, z: 0.8 }, rotationY: rad },
              { id: 'P0_R', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 2.5, 1.0), size: { x: 2, y: 3, z: 0.8 }, rotationY: rad },
              { id: 'Cap0', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 3.0, 0), size: { x: 2, y: 4, z: 0.8 }, rotationY: rad },
              { id: 'P1', shape: 'pillar', material: 'limestone', position: rotPt(rad, 6, 3.0, 0), size: { x: 1.4, y: 4, z: 1.4 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: 'limestone', position: rotPt(rad, -1, 4.5, -1.0), size: { x: 8, y: 1, z: 0.8 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: 'limestone', position: rotPt(rad, -1, 4.5, 1.0), size: { x: 8, y: 1, z: 0.8 }, rotationY: rad },
              { id: 'R_L', shape: 'box', material: 'limestone', position: rotPt(rad, -1, 5.4, -0.75), size: { x: 8, y: 0.8, z: 1.5 }, rotationY: rad },
              { id: 'R_R', shape: 'box', material: 'limestone', position: rotPt(rad, -1, 5.4, 0.75), size: { x: 8, y: 0.8, z: 1.5 }, rotationY: rad },
              { id: 'R2', shape: 'box', material: 'limestone', position: rotPt(rad, 5, 5.4, 0), size: { x: 4, y: 0.8, z: 3.0 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `M2b ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 6, 3.0, 7.0), { x: -58 * s, y: 0.3, z: -58 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        for (const id of ['G_L', 'G_R', 'R_L', 'R_R'] as const) {
          expect(res.last.poses.find((p) => p.id === id)!.position.y, `M2b ${deg}deg ${id}`).toBeLessThan(3.5);
        }
      }

      // Part C: M7g control — slab spanning overhanging G1 AND distant intact mid-pier P_mid stays standing
      const wCtrl = trackWorld();
      wCtrl.loadStage(
        makeStage(
          [
            { id: 'fL', shape: 'box', material: 'concrete', position: { x: -4, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
            { id: 'fM', shape: 'box', material: 'concrete', position: { x: 2, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
            { id: 'fR', shape: 'box', material: 'concrete', position: { x: 6, y: 0.5, z: 0 }, size: { x: 3, y: 1, z: 4 }, isStaticFoundation: true },
            { id: 'P0', shape: 'box', material: 'concrete', position: { x: -4, y: 2.5, z: -0.8 }, size: { x: 2, y: 3, z: 1.0 } },
            { id: 'P_mid', shape: 'box', material: 'concrete', position: { x: 2, y: 3.0, z: 0.8 }, size: { x: 1.8, y: 4, z: 1.0 } },
            { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: 6, y: 3.0, z: 0 }, size: { x: 1.4, y: 4, z: 1.4 } },
            { id: 'G1', shape: 'beam', material: 'limestone', position: { x: -1, y: 4.5, z: -0.8 }, size: { x: 8, y: 1, z: 0.8 } },
            { id: 'Road1', shape: 'box', material: 'concrete', position: { x: -1, y: 5.4, z: 0 }, size: { x: 8, y: 0.8, z: 2.6 } },
            { id: 'Road2', shape: 'box', material: 'limestone', position: { x: 5, y: 5.4, z: 0 }, size: { x: 4, y: 0.8, z: 2.6 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const restCtrl = stepMany(wCtrl, 60);
      expect(restCtrl.fractures).toHaveLength(0);
      wCtrl.fireOrdnance('slug', { x: 6, y: 3.0, z: 7.0 }, { x: 0, y: 0.3, z: -55 });
      const resCtrl = stepMany(wCtrl, 240, restCtrl.endTime);
      assertAllFinite(resCtrl.last);
      expect(Math.abs(resCtrl.last.poses.find((p) => p.id === 'G1')!.position.y - 4.5)).toBeLessThan(0.15);
      expect(Math.abs(resCtrl.last.poses.find((p) => p.id === 'Road1')!.position.y - 5.4)).toBeLessThan(0.15);

      // Part D: M5-narrow — stepped laterally-bonded overhanging girders (|dy| = 1.5 > max(hy)+0.25) @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 0.5, 0), size: { x: 5, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 6, 0.5, -0.175), size: { x: 3, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0_L', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 2.5, -0.25), size: { x: 2, y: 3.0, z: 0.5 }, rotationY: rad },
              { id: 'P0_R', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 3.25, 0.25), size: { x: 2, y: 4.5, z: 0.5 }, rotationY: rad },
              { id: 'P1', shape: 'pillar', material: 'limestone', position: rotPt(rad, 6, 2.5, -0.175), size: { x: 1.4, y: 3.0, z: 1.4 }, rotationY: rad },
              { id: 'G1', shape: 'beam', material: 'limestone', position: rotPt(rad, -1, 5.0, -0.175), size: { x: 8, y: 2.0, z: 0.35 }, rotationY: rad },
              { id: 'G2', shape: 'beam', material: 'limestone', position: rotPt(rad, -1, 6.5, 0.175), size: { x: 8, y: 2.0, z: 0.35 }, rotationY: rad },
              { id: 'D2', shape: 'beam', material: 'limestone', position: rotPt(rad, 5, 5.0, -0.175), size: { x: 4, y: 2.0, z: 0.35 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `M5-narrow ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 6, 2.5, 7.0), { x: -55 * s, y: 0.3, z: -55 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'G1')!.position.y, `M5-narrow ${deg}deg G1`).toBeLessThan(3.5);
        expect(res.last.poses.find((p) => p.id === 'G2')!.position.y, `M5-narrow ${deg}deg G2`).toBeLessThan(5.0);
      }
    });

    it('collapses 87.5%-overhanging outer bays on 2-bay/3-bay viaducts and enforces rotationY-invariant cylinder-on-cylinder vertical support footprints', () => {
      // Part A: 2-bay twin-girder + shared-roadbed viaduct at 0° and 45° — blasting P2 collapses Bay 2 while Bay 1 stands
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const pt = (lx: number, ly: number, lz: number) => ({
          x: lx * c + lz * s,
          y: ly,
          z: -lx * s + lz * c,
        });
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: pt(-8, 0.5, 0), size: { x: 4, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: pt(0, 0.5, 0), size: { x: 4, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'f2', shape: 'box', material: 'concrete', position: pt(7.4, 0.5, 0), size: { x: 3, y: 1, z: 3 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: pt(-8, 2.5, 0), size: { x: 2, y: 3, z: 3.2 }, rotationY: rad },
              { id: 'P1', shape: 'box', material: 'concrete', position: pt(0, 2.5, 0), size: { x: 2, y: 3, z: 3.2 }, rotationY: rad },
              { id: 'P2', shape: 'pillar', material: 'limestone', position: pt(7.4, 2.3, 0), size: { x: 1.2, y: 2.6, z: 1.2 }, rotationY: rad },
              { id: 'P2_cap', shape: 'box', material: 'limestone', position: pt(7.4, 3.8, 0), size: { x: 1.2, y: 0.4, z: 2.8 }, rotationY: rad },
              { id: 'B1_GL', shape: 'beam', material: 'concrete', position: pt(-4, 4.5, -1), size: { x: 8, y: 1, z: 0.8 }, rotationY: rad },
              { id: 'B1_GR', shape: 'beam', material: 'concrete', position: pt(-4, 4.5, 1), size: { x: 8, y: 1, z: 0.8 }, rotationY: rad },
              { id: 'B1_Rd', shape: 'box', material: 'concrete', position: pt(-4, 5.4, 0), size: { x: 8, y: 0.8, z: 3.0 }, rotationY: rad },
              { id: 'B2_GL', shape: 'beam', material: 'limestone', position: pt(4, 4.5, -1), size: { x: 8, y: 1, z: 0.8 }, rotationY: rad },
              { id: 'B2_GR', shape: 'beam', material: 'limestone', position: pt(4, 4.5, 1), size: { x: 8, y: 1, z: 0.8 }, rotationY: rad },
              { id: 'B2_Rd', shape: 'box', material: 'limestone', position: pt(4, 5.4, 0), size: { x: 8, y: 0.8, z: 3.0 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `2-bay ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', pt(7.4, 2.5, 6.0), { x: -60 * s, y: 0.3, z: -60 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'P2')!.position.y, `2-bay ${deg}deg P2 knocked off`).toBeLessThan(0);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'B1_Rd')!.position.y - 5.4), `2-bay ${deg}deg B1_Rd stands`).toBeLessThan(0.15);
        for (const [id, maxY] of [
          ['B2_GL', 3.6],
          ['B2_GR', 3.6],
          ['B2_Rd', 4.4],
        ] as const) {
          const pose = res.last.poses.find((p) => p.id === id)!;
          expect(pose.fractured, `2-bay ${deg}deg ${id} fractured`).toBe(true);
          expect(pose.position.y, `2-bay ${deg}deg ${id} collapses`).toBeLessThan(maxY);
        }
      }

      // Part B: Cylinder-on-cylinder vertical overhang (C5 R=1.0 & C5-R2 R=2.0) across ALL rotations 0°, 15°, 30°, 45°, 60°, 90°
      const cylConfigs = [
        { name: 'C5', pierD: 2.0, capD: 6.0, capX: 1.35, d2X: 5.35, p1X: 6.0 },
        { name: 'C5-R2', pierD: 4.0, capD: 7.0, capX: 2.7, d2X: 7.2, p1X: 8.0 },
      ] as const;
      for (const cfg of cylConfigs) {
        for (const deg of [0, 15, 30, 45, 60, 90] as const) {
          const rotY = (deg * Math.PI) / 180;
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 5, y: 1, z: 5 }, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: { x: cfg.p1X, y: 0.5, z: 0 }, size: { x: 3, y: 1, z: 4 }, isStaticFoundation: true },
                { id: 'CylPier', shape: 'cylinder', material: 'concrete', position: { x: 0, y: 2.5, z: 0 }, size: { x: cfg.pierD, y: 3.0, z: cfg.pierD }, rotationY: rotY },
                { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: cfg.p1X, y: 2.5, z: 0 }, size: { x: 1.4, y: 3.0, z: 1.4 } },
                { id: 'CylCap', shape: 'cylinder', material: 'limestone', position: { x: cfg.capX, y: 4.75, z: 0 }, size: { x: cfg.capD, y: 1.5, z: cfg.capD }, rotationY: 0 },
                { id: 'D2', shape: 'beam', material: 'limestone', position: { x: cfg.d2X, y: 4.75, z: 0 }, size: { x: 2.0, y: 1.5, z: 2.0 } },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${cfg.name} @ ${deg}deg rest`).toHaveLength(0);

          w.fireOrdnance('slug', { x: cfg.p1X, y: 2.5, z: 7.0 }, { x: 0, y: 0.3, z: -55 });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);

          const capPose = res.last.poses.find((p) => p.id === 'CylCap')!;
          expect(capPose.position.y, `${cfg.name} @ ${deg}deg CylCap collapses identically`).toBeLessThan(1.0);
        }
      }
    });
  });

  // =========================================================================
  // 28. Iteration 9 Regression Suite — Tension-Hanger CutBonds, Single-Pier
  //     Cosmetic Glass Immunity, Multi-Segment / Underslung Spans & Circle-on-Box
  // =========================================================================
  describe('28. Tension-Hanger CutBonds, Cosmetic Hanging Glass Immunity, Multi-Segment/Underslung Bridges & Circle-on-Box Overhang', () => {
    it('keeps doubly-supported suspended lower decks standing with zero concrete fractures when an outer bay is blasted (iter8_rev1 Finding 1)', () => {
      const world = trackWorld();
      world.loadStage(
        makeStage(
          [
            { id: 'fL', shape: 'box', material: 'concrete', position: { x: -4, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 6 }, isStaticFoundation: true },
            { id: 'fM', shape: 'box', material: 'concrete', position: { x: 4, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 6 }, isStaticFoundation: true },
            { id: 'fR', shape: 'box', material: 'concrete', position: { x: 9, y: 0.5, z: 0 }, size: { x: 3, y: 1, z: 4 }, isStaticFoundation: true },
            // Intact portal columns carrying Upper deck
            { id: 'P0_A', shape: 'box', material: 'concrete', position: { x: -4, y: 3.5, z: -1.8 }, size: { x: 1.6, y: 5.0, z: 1.0 } },
            { id: 'P0_B', shape: 'box', material: 'concrete', position: { x: -4, y: 3.5, z: 1.8 }, size: { x: 1.6, y: 5.0, z: 1.0 } },
            { id: 'P1_A', shape: 'box', material: 'concrete', position: { x: 4, y: 3.5, z: -1.8 }, size: { x: 1.6, y: 5.0, z: 1.0 } },
            { id: 'P1_B', shape: 'box', material: 'concrete', position: { x: 4, y: 3.5, z: 1.8 }, size: { x: 1.6, y: 5.0, z: 1.0 } },
            { id: 'Upper', shape: 'box', material: 'concrete', position: { x: 0, y: 6.5, z: 0 }, size: { x: 10.0, y: 1.0, z: 5.0 } },
            // Lower shelf + twin vertical tension hangers + Lower1 + outer timber bay Lower2 on P2
            { id: 'P0_shelf', shape: 'box', material: 'concrete', position: { x: -4, y: 2.0, z: 0 }, size: { x: 2.0, y: 2.0, z: 1.2 } },
            { id: 'Hanger_L', shape: 'box', material: 'concrete', position: { x: 1.5, y: 4.5, z: -1.0 }, size: { x: 1.0, y: 3.0, z: 0.8 } },
            { id: 'Hanger_R', shape: 'box', material: 'concrete', position: { x: 1.5, y: 4.5, z: 1.0 }, size: { x: 1.0, y: 3.0, z: 0.8 } },
            { id: 'Lower1', shape: 'beam', material: 'concrete', position: { x: -1.5, y: 3.5, z: 0 }, size: { x: 7.0, y: 1.0, z: 1.2 } },
            { id: 'P2', shape: 'pillar', material: 'limestone', position: { x: 9, y: 2.0, z: 0 }, size: { x: 1.4, y: 2.0, z: 1.4 } },
            { id: 'Lower2', shape: 'beam', material: 'timber', position: { x: 6.0, y: 3.5, z: 0 }, size: { x: 8.0, y: 1.0, z: 1.2 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const rest = stepMany(world, 60);
      expect(rest.fractures).toHaveLength(0);

      world.fireOrdnance('slug', { x: 9, y: 2.0, z: 7.0 }, { x: 0, y: 0.25, z: -55 });
      const res = stepMany(world, 240, rest.endTime);
      assertAllFinite(res.last);

      expect(res.last.poses.find((p) => p.id === 'P2')!.position.y, 'outer pier P2 falls').toBeLessThan(0.5);
      expect(res.last.poses.find((p) => p.id === 'Lower2')!.position.y, 'outer timber span Lower2 falls').toBeLessThan(2.0);
      expect(Math.abs(res.last.poses.find((p) => p.id === 'Upper')!.position.y - 6.5)).toBeLessThan(0.1);
      expect(Math.abs(res.last.poses.find((p) => p.id === 'Hanger_L')!.position.y - 4.5)).toBeLessThan(0.1);
      expect(Math.abs(res.last.poses.find((p) => p.id === 'Hanger_R')!.position.y - 4.5)).toBeLessThan(0.1);
      expect(Math.abs(res.last.poses.find((p) => p.id === 'Lower1')!.position.y - 3.5)).toBeLessThan(0.1);
      const concreteFracs = res.fractures.filter((f) => f.material === 'concrete');
      expect(concreteFracs, 'zero false concrete fractures on doubly-supported suspended deck').toHaveLength(0);
    });

    it('never marks single-pier cosmetic hanging glass fins (H4) or cross-panes (H4c) as span-support bonds (iter8_chal1 Bug 1)', () => {
      // Part A: H4 concrete terrace + cosmetic glass fin at 0° and 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const pt = (lx: number, ly: number, lz: number) => ({
          x: lx * c + lz * s,
          y: ly,
          z: -lx * s + lz * c,
        });
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: pt(0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: pt(0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 2.0 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: pt(2.4, 4.9, 0), size: { x: 6.4, y: 0.8, z: 2.0 }, rotationY: rad },
              { id: 'GLASS_FIN', shape: 'glassPane', material: 'glass', position: pt(1.1, 4.1, 0), size: { x: 0.6, y: 0.8, z: 0.3 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `H4 ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', pt(1.1, 4.1, 2.5), { x: -12 * s, y: 0.05, z: -12 * c });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_FIN')!.position.y, `H4 ${deg}deg glass shatters`).toBeLessThan(2.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'P0')!.position.y - 2.75), `H4 ${deg}deg P0 intact`).toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `H4 ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `H4 ${deg}deg zero concrete fractures`).toHaveLength(0);
      }

      // Part B: H4c twin cantilevered concrete beams on single pier P0 + cosmetic glass cross-pane GLASS_X
      const w4c = trackWorld();
      w4c.loadStage(
        makeStage(
          [
            { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
            { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 3.6 } },
            { id: 'G_L', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: -1.2 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
            { id: 'G_R', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: 1.2 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
            { id: 'GLASS_X', shape: 'glassPane', material: 'glass', position: { x: 3.5, y: 4.9, z: 0 }, size: { x: 0.6, y: 0.8, z: 1.6 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const rest4c = stepMany(w4c, 60);
      expect(rest4c.fractures).toHaveLength(0);

      w4c.fireOrdnance('slug', { x: 3.5, y: 7.5, z: 0 }, { x: 0, y: -12, z: 0 });
      const res4c = stepMany(w4c, 240, rest4c.endTime);
      assertAllFinite(res4c.last);

      expect(res4c.last.poses.find((p) => p.id === 'GLASS_X')!.position.y, 'H4c GLASS_X shatters').toBeLessThan(2.5);
      expect(Math.abs(res4c.last.poses.find((p) => p.id === 'P0')!.position.y - 2.75)).toBeLessThan(0.1);
      expect(Math.abs(res4c.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9)).toBeLessThan(0.1);
      expect(Math.abs(res4c.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9)).toBeLessThan(0.1);
      expect(res4c.fractures.filter((f) => f.material === 'concrete'), 'H4c zero concrete fractures').toHaveLength(0);
    });

    it('collapses 5-segment/4-segment horizontal bridges and underslung truss bridges cleanly without mid-air levitation (iter8_chal2 Bug 1)', () => {
      const rotPt = (rad: number, lx: number, ly: number, lz: number) => {
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        return { x: lx * c + lz * s, y: ly, z: -lx * s + lz * c };
      };

      // Part A: 5-segment horizontal bridge (G_L <-> MID_L <-> CENTER <-> MID_R <-> G_R) @ 0° & 45°, steel & concrete
      for (const cfg of [
        { deg: 0, mat: 'steel' as const },
        { deg: 45, mat: 'steel' as const },
        { deg: 0, mat: 'concrete' as const },
        { deg: 45, mat: 'concrete' as const },
      ]) {
        const rad = (cfg.deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 12.6, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.0, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'P1', shape: 'box', material: 'concrete', position: rotPt(rad, 12.6, 2.75, 0), size: { x: 1.0, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: cfg.mat, position: rotPt(rad, 2.0, 4.85, 0), size: { x: 5.0, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'MID_L', shape: 'beam', material: cfg.mat, position: rotPt(rad, 5.1, 4.85, 0), size: { x: 1.2, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'CENTER', shape: 'keystone', material: 'glass', position: rotPt(rad, 6.3, 4.85, 0), size: { x: 1.2, y: 0.7, z: 1.2 }, rotationY: rad, isKeystone: true },
              { id: 'MID_R', shape: 'beam', material: cfg.mat, position: rotPt(rad, 7.5, 4.85, 0), size: { x: 1.2, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: cfg.mat, position: rotPt(rad, 10.6, 4.85, 0), size: { x: 5.0, y: 0.7, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `5-seg ${cfg.mat} ${cfg.deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 6.3, 4.85, 6.0), { x: -45 * s, y: 0.2, z: -45 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        for (const id of ['G_L', 'MID_L', 'MID_R', 'G_R'] as const) {
          expect(res.last.poses.find((p) => p.id === id)!.position.y, `5-seg ${cfg.mat} ${cfg.deg}deg ${id} collapses`).toBeLessThan(2.5);
        }
      }

      // Part B: 4-segment horizontal bridge (0° limestone) pierced at P1
      const w4 = trackWorld();
      w4.loadStage(
        makeStage(
          [
            { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
            { id: 'f1', shape: 'box', material: 'concrete', position: { x: 11.4, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
            { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
            { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: 11.4, y: 2.75, z: 0 }, size: { x: 1.2, y: 3.5, z: 1.2 } },
            { id: 'G_L', shape: 'beam', material: 'limestone', position: { x: 2.0, y: 4.85, z: 0 }, size: { x: 5.0, y: 0.7, z: 1.2 } },
            { id: 'MID_L', shape: 'beam', material: 'limestone', position: { x: 5.1, y: 4.85, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
            { id: 'MID_R', shape: 'beam', material: 'limestone', position: { x: 6.3, y: 4.85, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
            { id: 'G_R', shape: 'beam', material: 'limestone', position: { x: 9.4, y: 4.85, z: 0 }, size: { x: 5.0, y: 0.7, z: 1.2 } },
          ],
          { foundationHeight: 1.0 },
        ),
      );
      const rest4 = stepMany(w4, 60);
      expect(rest4.fractures).toHaveLength(0);
      w4.fireOrdnance('slug', { x: 11.4, y: 2.75, z: 7.0 }, { x: 0, y: 0.3, z: -55 });
      const res4 = stepMany(w4, 360, rest4.endTime);
      assertAllFinite(res4.last);
      expect(res4.last.poses.find((p) => p.id === 'G_L')!.position.y, '4-seg G_L collapses').toBeLessThan(2.5);
      expect(res4.last.poses.find((p) => p.id === 'MID_L')!.position.y, '4-seg MID_L collapses').toBeLessThan(2.5);

      // Part C: Underslung truss bridge (G_L + hanging lower chords C_L <-> C_R + G_R) — Repro C-1 (0°/45° concrete) & Repro C-2 (C_L snapped off G_L)
      for (const cfg of [
        { deg: 0, mat: 'concrete' as const, hitChordDirectly: false },
        { deg: 45, mat: 'concrete' as const, hitChordDirectly: false },
        { deg: 0, mat: 'limestone' as const, hitChordDirectly: true },
      ]) {
        const rad = (cfg.deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 13.0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.0, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'P1', shape: 'pillar', material: 'limestone', position: rotPt(rad, 13.0, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: cfg.mat, position: rotPt(rad, 2.75, 4.85, 0), size: { x: 6.5, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: cfg.mat, position: rotPt(rad, 10.25, 4.85, 0), size: { x: 6.5, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'C_L', shape: 'beam', material: cfg.mat, position: rotPt(rad, 4.0, 4.2, 0), size: { x: 5.0, y: 0.6, z: 1.0 }, rotationY: rad },
              { id: 'C_R', shape: 'beam', material: cfg.mat, position: rotPt(rad, 9.0, 4.2, 0), size: { x: 5.0, y: 0.6, z: 1.0 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `Underslung ${cfg.mat} ${cfg.deg}deg rest`).toHaveLength(0);

        if (cfg.hitChordDirectly) {
          // Repro C-2: break C_L directly off G_L so G_L must still collapse via vertical isSpanSupportBond G_L <-> C_L
          w.fireOrdnance('slug', rotPt(rad, 4.0, 4.2, 6.5), { x: -60 * s, y: 0.2, z: -60 * c });
        } else {
          // Repro C-1: blast P1 so C_L <-> C_R breaks while C_L remains attached to G_L
          w.fireOrdnance('slug', rotPt(rad, 13.0, 2.75, 7.0), { x: -58 * s, y: 0.3, z: -58 * c });
        }
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'G_L')!.position.y, `Underslung ${cfg.mat} ${cfg.deg}deg (direct=${cfg.hitChordDirectly}) G_L collapses`).toBeLessThan(2.5);
        expect(res.last.poses.find((p) => p.id === 'C_L')!.position.y, `Underslung ${cfg.mat} ${cfg.deg}deg (direct=${cfg.hitChordDirectly}) C_L collapses`).toBeLessThan(2.0);
      }
    });

    it('uses exact clipped inscribed polygon for Circle-on-Box vertical footprints so diagonally overhanging BoxDeck collapses at both 0° and 45° (iter8_chal1 Bug 2)', () => {
      for (const boxDeg of [0, 45] as const) {
        for (const cylDeg of [0, 45] as const) {
          const boxRad = (boxDeg * Math.PI) / 180;
          const cylRad = (cylDeg * Math.PI) / 180;
          const c = Math.cos(boxRad);
          const s = Math.sin(boxRad);
          const bx = 1.85;
          const bz = 1.85;
          // Place D2 and P1 along BoxDeck's local +X axis from (bx, bz)
          const d2x = bx + 4.0 * c;
          const d2z = bz - 4.0 * s;
          const p1x = bx + 5.0 * c;
          const p1z = bz - 5.0 * s;

          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 5, y: 1, z: 5 }, isStaticFoundation: true },
                { id: 'f1', shape: 'box', material: 'concrete', position: { x: p1x, y: 0.5, z: p1z }, size: { x: 3, y: 1, z: 3 }, rotationY: boxRad, isStaticFoundation: true },
                { id: 'CylPier', shape: 'cylinder', material: 'concrete', position: { x: 0, y: 2.5, z: 0 }, size: { x: 4.0, y: 3.0, z: 4.0 }, rotationY: cylRad },
                { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: p1x, y: 2.5, z: p1z }, size: { x: 1.4, y: 3.0, z: 1.4 }, rotationY: boxRad },
                { id: 'BoxDeck', shape: 'box', material: 'concrete', position: { x: bx, y: 4.75, z: bz }, size: { x: 6.0, y: 1.5, z: 6.0 }, rotationY: boxRad },
                { id: 'D2', shape: 'beam', material: 'limestone', position: { x: d2x, y: 4.75, z: d2z }, size: { x: 2.0, y: 1.5, z: 2.0 }, rotationY: boxRad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `H5 box=${boxDeg} cyl=${cylDeg} rest`).toHaveLength(0);

          // Fire perpendicular to BoxDeck's local +X axis at P1
          w.fireOrdnance(
            'slug',
            { x: p1x + 7.0 * s, y: 2.5, z: p1z + 7.0 * c },
            { x: -60 * s, y: 0.3, z: -60 * c },
          );
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);

          expect(res.last.poses.find((p) => p.id === 'P1')!.position.y, `H5 box=${boxDeg} cyl=${cylDeg} P1 falls`).toBeLessThan(0);
          const deckPose = res.last.poses.find((p) => p.id === 'BoxDeck')!;
          expect(deckPose.position.y, `H5 box=${boxDeg} cyl=${cylDeg} BoxDeck collapses into ocean`).toBeLessThan(0);
        }
      }
    });
  });

  // =========================================================================
  // 29. Iteration 10 Regression Suite — Exact Menger + Multi-Pier Platform
  //     Span Support (Aqueducts/Dynamic Podiums & Equal-Parity Cosmetic Glass)
  // =========================================================================
  describe('29. Multi-Story Aqueducts, Dynamic Podium Bridges & Equal-Parity Cosmetic Glass Immunity', () => {
    it('collapses 2-story aqueduct 3-seg/5-seg (with keystone) and shared dynamic podium 3-seg & underslung bridges without mid-air levitation (iter9_rev2 Finding 1, iter9_chal2 Bug 1)', () => {
      // Part A: 2-Story Aqueduct 3-seg non-keystone upper bridge over shared dynamic LOWER_DECK
      for (const mat of ['concrete', 'steel'] as const) {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: { x: 12.6, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'LP0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.25, z: 0 }, size: { x: 1.6, y: 2.5, z: 2.0 } },
              { id: 'LP1', shape: 'box', material: 'concrete', position: { x: 12.6, y: 2.25, z: 0 }, size: { x: 1.6, y: 2.5, z: 2.0 } },
              { id: 'LOWER_DECK', shape: 'box', material: 'concrete', position: { x: 6.3, y: 4.0, z: 0 }, size: { x: 14.6, y: 1.0, z: 2.0 } },
              { id: 'UP0', shape: 'box', material: 'concrete', position: { x: 0, y: 6.25, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'UP1', shape: 'box', material: 'concrete', position: { x: 12.6, y: 6.25, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'G_L', shape: 'beam', material: mat, position: { x: 2.6, y: 8.35, z: 0 }, size: { x: 6.2, y: 0.7, z: 1.2 } },
              { id: 'CENTER', shape: 'beam', material: 'glass', position: { x: 6.3, y: 8.35, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'G_R', shape: 'beam', material: mat, position: { x: 10.0, y: 8.35, z: 0 }, size: { x: 6.2, y: 0.7, z: 1.2 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `2-story 3-seg ${mat} rest`).toHaveLength(0);

        w.fireOrdnance('slug', { x: 6.3, y: 8.35, z: 6.0 }, { x: 0, y: 0.15, z: -30 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        const gLPose = res.last.poses.find((p) => p.id === 'G_L')!;
        const gRPose = res.last.poses.find((p) => p.id === 'G_R')!;
        expect(gLPose.fractured, `2-story 3-seg ${mat} G_L fractures off UP0`).toBe(true);
        expect(gRPose.fractured, `2-story 3-seg ${mat} G_R fractures off UP1`).toBe(true);
        expect(gLPose.position.y, `2-story 3-seg ${mat} G_L collapses off 8.35m`).toBeLessThan(7.0);
        expect(gRPose.position.y, `2-story 3-seg ${mat} G_R collapses off 8.35m`).toBeLessThan(7.0);
      }

      // Part B: 2-Story Aqueduct 5-seg upper bridge WITH isKeystone: true on CENTER
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: { x: 12.6, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'LP0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.25, z: 0 }, size: { x: 1.6, y: 2.5, z: 2.0 } },
              { id: 'LP1', shape: 'box', material: 'concrete', position: { x: 12.6, y: 2.25, z: 0 }, size: { x: 1.6, y: 2.5, z: 2.0 } },
              { id: 'LOWER_DECK', shape: 'box', material: 'concrete', position: { x: 6.3, y: 4.0, z: 0 }, size: { x: 14.6, y: 1.0, z: 2.0 } },
              { id: 'UP0', shape: 'box', material: 'concrete', position: { x: 0, y: 6.25, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'UP1', shape: 'box', material: 'concrete', position: { x: 12.6, y: 6.25, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: { x: 2.0, y: 8.35, z: 0 }, size: { x: 5.0, y: 0.7, z: 1.2 } },
              { id: 'MID_L', shape: 'beam', material: 'concrete', position: { x: 5.1, y: 8.35, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'CENTER', shape: 'keystone', material: 'glass', position: { x: 6.3, y: 8.35, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 }, isKeystone: true },
              { id: 'MID_R', shape: 'beam', material: 'concrete', position: { x: 7.5, y: 8.35, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: { x: 10.6, y: 8.35, z: 0 }, size: { x: 5.0, y: 0.7, z: 1.2 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, '2-story 5-seg keystone rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 6.3, y: 8.35, z: 6.0 }, { x: 0, y: 0.2, z: -45 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        for (const id of ['G_L', 'MID_L', 'CENTER', 'MID_R', 'G_R'] as const) {
          const pose = res.last.poses.find((p) => p.id === id)!;
          expect(pose.fractured, `2-story 5-seg ${id} fractures`).toBe(true);
          expect(pose.position.y, `2-story 5-seg ${id} collapses off 8.35m`).toBeLessThan(7.0);
        }
      }

      // Part C: Shared dynamic PODIUM 3-seg bridges (concrete/steel center-shot + all-limestone zero-glass pier-blast)
      for (const cfg of [
        { name: 'concrete-center', mat: 'concrete' as const, centerMat: 'glass' as const, pierBlast: false },
        { name: 'steel-center', mat: 'steel' as const, centerMat: 'glass' as const, pierBlast: false },
        { name: 'limestone-pier-blast', mat: 'limestone' as const, centerMat: 'limestone' as const, pierBlast: true },
      ]) {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_SHARED', shape: 'box', material: 'concrete', position: { x: 6.3, y: 0.5, z: 0 }, size: { x: 16.0, y: 1.0, z: 4.0 }, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: { x: 6.3, y: 1.5, z: 0 }, size: { x: 14.6, y: 1.0, z: 2.4 } },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 3.75, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'P1', shape: 'box', material: cfg.pierBlast ? 'limestone' : 'concrete', position: { x: 12.6, y: 3.75, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'G_L', shape: 'beam', material: cfg.mat, position: { x: 2.6, y: 5.85, z: 0 }, size: { x: 6.2, y: 0.7, z: 1.2 } },
              { id: 'CENTER', shape: 'beam', material: cfg.centerMat, position: { x: 6.3, y: 5.85, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'G_R', shape: 'beam', material: cfg.mat, position: { x: 10.0, y: 5.85, z: 0 }, size: { x: 6.2, y: 0.7, z: 1.2 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `PODIUM ${cfg.name} rest`).toHaveLength(0);

        if (cfg.pierBlast) {
          w.fireOrdnance('breach', { x: 12.6, y: 3.75, z: 5.5 }, { x: 0, y: 0.2, z: -30 });
          const attach = stepMany(w, 30, rest.endTime);
          w.detonateActiveBreach();
          const res = stepMany(w, 360, attach.endTime);
          assertAllFinite(res.last);
          const gLPose = res.last.poses.find((p) => p.id === 'G_L')!;
          expect(gLPose.fractured, `PODIUM ${cfg.name} G_L fractures`).toBe(true);
          expect(gLPose.position.y, `PODIUM ${cfg.name} G_L collapses off 5.85m`).toBeLessThan(4.5);
        } else {
          w.fireOrdnance('slug', { x: 6.3, y: 5.85, z: 6.0 }, { x: 0, y: 0.15, z: -25 });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const gLPose = res.last.poses.find((p) => p.id === 'G_L')!;
          const gRPose = res.last.poses.find((p) => p.id === 'G_R')!;
          expect(gLPose.fractured, `PODIUM ${cfg.name} G_L fractures`).toBe(true);
          expect(gRPose.fractured, `PODIUM ${cfg.name} G_R fractures`).toBe(true);
          expect(gLPose.position.y, `PODIUM ${cfg.name} G_L collapses off 5.85m`).toBeLessThan(4.5);
          expect(gRPose.position.y, `PODIUM ${cfg.name} G_R collapses off 5.85m`).toBeLessThan(4.5);
        }
      }

      // Part D: Shared dynamic PODIUM underslung single-chord bridge (G_L <-> C_MID <-> G_R)
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_SHARED', shape: 'box', material: 'concrete', position: { x: 6.3, y: 0.5, z: 0 }, size: { x: 16.0, y: 1.0, z: 4.0 }, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: { x: 6.3, y: 1.5, z: 0 }, size: { x: 14.6, y: 1.0, z: 2.4 } },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 3.75, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'P1', shape: 'box', material: 'concrete', position: { x: 12.6, y: 3.75, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'G_L', shape: 'beam', material: 'steel', position: { x: 2.75, y: 5.85, z: 0 }, size: { x: 6.5, y: 0.7, z: 1.2 } },
              { id: 'G_R', shape: 'beam', material: 'steel', position: { x: 9.85, y: 5.85, z: 0 }, size: { x: 6.5, y: 0.7, z: 1.2 } },
              { id: 'C_MID', shape: 'beam', material: 'glass', position: { x: 6.3, y: 5.2, z: 0 }, size: { x: 5.0, y: 0.6, z: 1.0 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'PODIUM underslung rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 6.3, y: 5.2, z: 6.0 }, { x: 0, y: 0.15, z: -25 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);
        const gLPose = res.last.poses.find((p) => p.id === 'G_L')!;
        const gRPose = res.last.poses.find((p) => p.id === 'G_R')!;
        expect(gLPose.fractured, 'PODIUM underslung G_L fractures').toBe(true);
        expect(gRPose.fractured, 'PODIUM underslung G_R fractures').toBe(true);
        expect(gLPose.position.y, 'PODIUM underslung G_L collapses off 5.85m').toBeLessThan(4.5);
        expect(gRPose.position.y, 'PODIUM underslung G_R collapses off 5.85m').toBeLessThan(4.5);
      }
    });

    it('never triggers false concrete collapses from equal-parity single-pier or single-terrace cosmetic glass loops (H4d, H4c-4pane, H4e, H4g, H4h, wide-pier ornaments)', () => {
      const rotPt = (rad: number, lx: number, ly: number, lz: number) => {
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        return { x: lx * c + lz * s, y: ly, z: -lx * s + lz * c };
      };

      // Part A: H4d (2-pane glass skylight at 0° & 45°), 4-pane glass skylight, and glass+timber cross-brace on single pier P0
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 4.4 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -1.6), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 1.6), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'GLASS_1', shape: 'glassPane', material: 'glass', position: rotPt(rad, 3.5, 4.9, -0.6), size: { x: 0.6, y: 0.8, z: 1.2 }, rotationY: rad },
              { id: 'GLASS_2', shape: 'glassPane', material: 'glass', position: rotPt(rad, 3.5, 4.9, 0.6), size: { x: 0.6, y: 0.8, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `H4d ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 3.5, 7.5, -0.6), { x: 0, y: -12, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_1')!.position.y, `H4d ${deg}deg GLASS_1 falls`).toBeLessThan(2.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9), `H4d ${deg}deg G_L intact`).toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9), `H4d ${deg}deg G_R intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `H4d ${deg}deg zero concrete fractures`).toHaveLength(0);
      }

      // 4-pane glass skylight + glass+timber cross-brace on single pier P0
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 7 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 5.6 } },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: -2.0 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: 2.0 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'GL_1', shape: 'glassPane', material: 'glass', position: { x: 3.5, y: 4.9, z: -1.2 }, size: { x: 0.6, y: 0.8, z: 0.8 } },
              { id: 'GL_2', shape: 'beam', material: 'timber', position: { x: 3.5, y: 4.9, z: -0.4 }, size: { x: 0.6, y: 0.8, z: 0.8 } },
              { id: 'GL_3', shape: 'glassPane', material: 'glass', position: { x: 3.5, y: 4.9, z: 0.4 }, size: { x: 0.6, y: 0.8, z: 0.8 } },
              { id: 'GL_4', shape: 'glassPane', material: 'glass', position: { x: 3.5, y: 4.9, z: 1.2 }, size: { x: 0.6, y: 0.8, z: 0.8 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'H4c 4-pane glass+timber rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 3.5, y: 7.5, z: 1.2 }, { x: 0, y: -12, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GL_4')!.position.y, '4-pane GL_4 falls').toBeLessThan(2.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9)).toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9)).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), '4-pane zero concrete fractures').toHaveLength(0);
      }

      // Part B: H4e / H4-vert-2pane stacked 2-block hanging glass curtain on single pier & 3-segment pier (0° & 45°)
      for (const multiSegPier of [false, true] as const) {
        for (const deg of [0, 45] as const) {
          const rad = (deg * Math.PI) / 180;
          const c = Math.cos(rad);
          const s = Math.sin(rad);
          const pierBlocks: BlockSpec[] = multiSegPier
            ? [
                { id: 'P0_bot', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 1.75, 0), size: { x: 1.6, y: 1.5, z: 2.0 }, rotationY: rad },
                { id: 'P0_mid', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 3.0, 0), size: { x: 1.6, y: 1.0, z: 2.0 }, rotationY: rad },
                { id: 'P0_top', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 4.0, 0), size: { x: 1.6, y: 1.0, z: 2.0 }, rotationY: rad },
              ]
            : [
                { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 2.0 }, rotationY: rad },
              ];
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
                ...pierBlocks,
                { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 0), size: { x: 6.4, y: 0.8, z: 2.0 }, rotationY: rad },
                { id: 'GLASS_TOP', shape: 'glassPane', material: 'glass', position: rotPt(rad, 1.6, 4.1, 0), size: { x: 0.6, y: 0.8, z: 0.3 }, rotationY: rad },
                { id: 'GLASS_BOT', shape: 'glassPane', material: 'glass', position: rotPt(rad, 1.35, 3.3, 0), size: { x: 1.1, y: 0.8, z: 0.3 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `H4e multi=${multiSegPier} ${deg}deg rest`).toHaveLength(0);

          w.fireOrdnance('slug', rotPt(rad, 1.35, 3.3, 2.5), { x: -8 * s, y: 0.05, z: -8 * c });
          const res = stepMany(w, 240, rest.endTime);
          assertAllFinite(res.last);

          expect(res.last.poses.find((p) => p.id === 'GLASS_BOT')!.position.y, `H4e multi=${multiSegPier} ${deg}deg GLASS_BOT falls`).toBeLessThan(2.0);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `H4e multi=${multiSegPier} ${deg}deg TERRACE intact`).toBeLessThan(0.1);
          expect(res.fractures.filter((f) => f.material === 'concrete'), `H4e multi=${multiSegPier} ${deg}deg zero concrete fractures`).toHaveLength(0);
        }
      }

      // Part C: H4g side-by-side decorative GLASS_SIDE resting on same pier P0 beside cantilevered TERRACE (0° & 45°)
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 4.0 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -0.8), size: { x: 6.4, y: 0.8, z: 2.0 }, rotationY: rad },
              { id: 'GLASS_SIDE', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0, 4.9, 1.0), size: { x: 1.4, y: 0.8, z: 1.6 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `H4g ${deg}deg rest`).toHaveLength(0);

        // Fire horizontally outward along local -X to knock GLASS_SIDE off P0 without hitting TERRACE
        w.fireOrdnance('slug', rotPt(rad, 2.5, 4.9, 1.0), { x: -12 * c, y: 0.05, z: 12 * s });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_SIDE')!.position.y, `H4g ${deg}deg GLASS_SIDE falls`).toBeLessThan(3.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `H4g ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'P0')!.position.y - 2.75), `H4g ${deg}deg P0 intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `H4g ${deg}deg zero concrete fractures`).toHaveLength(0);
      }

      // Part D: H4h rooftop concrete parapet post PARA_1 + glass railing PARA_2 sitting ON TOP of cantilevered TERRACE (0° & 45°)
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 2.0 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 0), size: { x: 6.4, y: 0.8, z: 2.0 }, rotationY: rad },
              { id: 'PARA_1', shape: 'box', material: 'concrete', position: rotPt(rad, 2.8, 5.7, 0.8), size: { x: 1.2, y: 0.8, z: 0.4 }, rotationY: rad },
              { id: 'PARA_2', shape: 'glassPane', material: 'glass', position: rotPt(rad, 4.1, 5.7, 0.8), size: { x: 1.4, y: 0.8, z: 0.3 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `H4h ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 4.1, 5.7, 3.0), { x: -10 * s, y: 0.05, z: -10 * c });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'PARA_2')!.position.y, `H4h ${deg}deg PARA_2 shatters`).toBeLessThan(3.0);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `H4h ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'PARA_1')!.position.y - 5.7), `H4h ${deg}deg PARA_1 intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `H4h ${deg}deg zero concrete fractures`).toHaveLength(0);
      }

      // Part E: Wide single pier P0 carrying cantilevered TERRACE + TWO decorative glass ornaments GLASS_A & GLASS_B
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 8 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 6.4 } },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: { x: 2.4, y: 4.9, z: 0 }, size: { x: 6.4, y: 0.8, z: 2.0 } },
              { id: 'GLASS_A', shape: 'glassPane', material: 'glass', position: { x: 0, y: 4.9, z: -1.8 }, size: { x: 1.4, y: 0.8, z: 1.6 } },
              { id: 'GLASS_B', shape: 'glassPane', material: 'glass', position: { x: 0, y: 4.9, z: 1.8 }, size: { x: 1.4, y: 0.8, z: 1.6 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'wide pier 2-ornament rest').toHaveLength(0);

        // Fire horizontally along -X to knock GLASS_A off P0 cleanly
        w.fireOrdnance('slug', { x: 2.5, y: 4.9, z: -1.8 }, { x: -12, y: 0.05, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_A')!.position.y, 'GLASS_A falls').toBeLessThan(3.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), 'TERRACE intact').toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'P0')!.position.y - 2.75), 'P0 intact').toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), 'wide pier 2-ornament zero concrete fractures').toHaveLength(0);
      }
    });

    it('preserves exact Menger vertex-disjoint routing on asymmetric DoubleDeck, shared-foundation 7-segment bridges, and mixed podium+ornament topologies', () => {
      // Part A: Asymmetric DoubleDeck (LowerDeck on P0/P1, MidCol on LowerDeck, UpperCol directly on P1) carrying 3-seg upper bridge
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: { x: 12.6, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.25, z: 0 }, size: { x: 1.6, y: 2.5, z: 2.0 } },
              { id: 'P1', shape: 'box', material: 'concrete', position: { x: 12.6, y: 2.25, z: 0 }, size: { x: 2.4, y: 2.5, z: 2.0 } },
              { id: 'LowerDeck', shape: 'box', material: 'concrete', position: { x: 5.8, y: 4.0, z: 0 }, size: { x: 13.0, y: 1.0, z: 2.0 } },
              { id: 'MidCol', shape: 'box', material: 'concrete', position: { x: 0, y: 6.25, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              // UpperCol sits directly on P1 beside LowerDeck (not on LowerDeck)
              { id: 'UpperCol', shape: 'box', material: 'concrete', position: { x: 13.1, y: 5.75, z: 0 }, size: { x: 1.0, y: 4.5, z: 1.6 } },
              { id: 'UpperD1', shape: 'beam', material: 'steel', position: { x: 2.8, y: 8.35, z: 0 }, size: { x: 6.6, y: 0.7, z: 1.2 } },
              { id: 'MID', shape: 'beam', material: 'glass', position: { x: 6.7, y: 8.35, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'UpperD2', shape: 'beam', material: 'steel', position: { x: 10.45, y: 8.35, z: 0 }, size: { x: 6.3, y: 0.7, z: 1.2 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'asymmetric DoubleDeck rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 6.7, y: 8.35, z: 6.0 }, { x: 0, y: 0.15, z: -30 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        const d1Pose = res.last.poses.find((p) => p.id === 'UpperD1')!;
        const d2Pose = res.last.poses.find((p) => p.id === 'UpperD2')!;
        expect(d1Pose.fractured, 'asymmetric DoubleDeck UpperD1 fractures').toBe(true);
        expect(d2Pose.fractured, 'asymmetric DoubleDeck UpperD2 fractures').toBe(true);
        expect(d1Pose.position.y, 'asymmetric DoubleDeck UpperD1 collapses off 8.35m').toBeLessThan(7.0);
        expect(d2Pose.position.y, 'asymmetric DoubleDeck UpperD2 collapses off 8.35m').toBeLessThan(7.0);
      }

      // Part B: 7-segment horizontal bridge on a SINGLE wide static foundation f_wide (two consecutive hanging hops per side)
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f_wide', shape: 'box', material: 'concrete', position: { x: 7.5, y: 0.5, z: 0 }, size: { x: 20, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'P1', shape: 'box', material: 'concrete', position: { x: 15.0, y: 2.75, z: 0 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'G_L', shape: 'beam', material: 'steel', position: { x: 2.0, y: 4.85, z: 0 }, size: { x: 5.0, y: 0.7, z: 1.2 } },
              { id: 'M1', shape: 'beam', material: 'steel', position: { x: 5.1, y: 4.85, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'M2', shape: 'beam', material: 'steel', position: { x: 6.3, y: 4.85, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'CENTER', shape: 'beam', material: 'glass', position: { x: 7.5, y: 4.85, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'M3', shape: 'beam', material: 'steel', position: { x: 8.7, y: 4.85, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'M4', shape: 'beam', material: 'steel', position: { x: 9.9, y: 4.85, z: 0 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'G_R', shape: 'beam', material: 'steel', position: { x: 13.0, y: 4.85, z: 0 }, size: { x: 5.0, y: 0.7, z: 1.2 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, '7-seg shared static foundation rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 7.5, y: 4.85, z: 6.0 }, { x: 0, y: 0.15, z: -30 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        for (const id of ['G_L', 'M1', 'M2', 'M3', 'M4', 'G_R'] as const) {
          expect(res.last.poses.find((p) => p.id === id)!.position.y, `7-seg ${id} collapses`).toBeLessThan(3.0);
        }
      }

      // Part C: Shared dynamic PODIUM carrying BOTH an upper 2-pier bridge AND a cantilevered wing + side glass ornament directly on PODIUM
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_SHARED', shape: 'box', material: 'concrete', position: { x: 6.3, y: 0.5, z: 0 }, size: { x: 16.0, y: 1.0, z: 8.0 }, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: { x: 6.3, y: 1.5, z: 0 }, size: { x: 14.6, y: 1.0, z: 6.0 } },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 3.75, z: -1.8 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'P1', shape: 'box', material: 'concrete', position: { x: 12.6, y: 3.75, z: -1.8 }, size: { x: 1.0, y: 3.5, z: 1.6 } },
              { id: 'G_L', shape: 'beam', material: 'steel', position: { x: 2.6, y: 5.85, z: -1.8 }, size: { x: 6.2, y: 0.7, z: 1.2 } },
              { id: 'CENTER', shape: 'beam', material: 'glass', position: { x: 6.3, y: 5.85, z: -1.8 }, size: { x: 1.2, y: 0.7, z: 1.2 } },
              { id: 'G_R', shape: 'beam', material: 'steel', position: { x: 10.0, y: 5.85, z: -1.8 }, size: { x: 6.2, y: 0.7, z: 1.2 } },
              // Cantilevered terrace + cosmetic side glass resting directly on PODIUM's front edge
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: { x: 6.3, y: 2.4, z: 4.5 }, size: { x: 2.0, y: 0.8, z: 6.4 } },
              { id: 'GLASS_SIDE', shape: 'glassPane', material: 'glass', position: { x: 8.0, y: 2.4, z: 2.8 }, size: { x: 1.4, y: 0.8, z: 1.0 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'mixed PODIUM rest').toHaveLength(0);

        // First shot: gently shatter cosmetic GLASS_SIDE (12 m/s slug) -> TERRACE stays intact with 0 concrete fractures
        w.fireOrdnance('slug', { x: 8.0, y: 2.4, z: 0.0 }, { x: 0, y: 0.1, z: 12 });
        const afterGlass = stepMany(w, 180, rest.endTime);
        assertAllFinite(afterGlass.last);
        expect(afterGlass.fractures.filter((f) => f.material === 'glass').length, 'mixed PODIUM GLASS_SIDE shatters both bonds').toBeGreaterThanOrEqual(2);
        expect(afterGlass.last.poses.find((p) => p.id === 'GLASS_SIDE')!.fractured, 'mixed PODIUM GLASS_SIDE fractured').toBe(true);
        expect(Math.abs(afterGlass.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 2.4), 'mixed PODIUM TERRACE intact').toBeLessThan(0.1);
        expect(afterGlass.fractures.filter((f) => f.material === 'concrete'), 'mixed PODIUM zero concrete fractures from GLASS_SIDE').toHaveLength(0);

        // Second shot: shatter upper bridge CENTER -> upper arms G_L and G_R must collapse cleanly
        w.fireOrdnance('slug', { x: 6.3, y: 5.85, z: 4.2 }, { x: 0, y: 0.15, z: -30 });
        const afterBridge = stepMany(w, 360, afterGlass.endTime);
        assertAllFinite(afterBridge.last);
        const gLPose = afterBridge.last.poses.find((p) => p.id === 'G_L')!;
        const gRPose = afterBridge.last.poses.find((p) => p.id === 'G_R')!;
        expect(gLPose.fractured, 'mixed PODIUM G_L fractures').toBe(true);
        expect(gRPose.fractured, 'mixed PODIUM G_R fractures').toBe(true);
        expect(gLPose.position.y, 'mixed PODIUM G_L collapses off 5.85m').toBeLessThan(4.5);
        expect(gRPose.position.y, 'mixed PODIUM G_R collapses off 5.85m').toBeLessThan(4.5);
      }
    });
  });

  // =========================================================================
  // 30. Iteration 11 Regression Suite — Pier-Mediated Multi-Pier Hub Routing,
  //     Twin-Column Downward-Column Containment & Abutment/Corbel Recognition
  // =========================================================================
  describe('30. Pier-Mediated Hub Routing, Twin-Column Fin Immunity & Abutment/Corbel/Overhanging-Deck Spans', () => {
    it('prevents single-base double-dip on static cliff foundations, mixed dynamic podium wings, and corner-lantern piers while preserving upper bridge collapse (iter10_rev1 Finding 1, iter10_chal1 Bugs 2 & 3, iter10_chal2 Bugs 1B & 1C)', () => {
      const rotPt = (rad: number, lx: number, ly: number, lz: number) => {
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        return { x: lx * c + lz * s, y: ly, z: -lx * s + lz * c };
      };

      // Part A1: Static cliff/quay foundation f0 + cantilevered TERRACE + GLASS_SIDE (CASE_1A / ATK3A at 0° & 45°)
      for (const cfg of [
        { deg: 0, mat: 'concrete' as const },
        { deg: 45, mat: 'concrete' as const },
        { deg: 0, mat: 'steel' as const },
      ]) {
        const rad = (cfg.deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.25, 0), size: { x: 1.6, y: 3.5, z: 4.0 }, rotationY: rad, isStaticFoundation: true },
              { id: 'TERRACE', shape: 'box', material: cfg.mat, position: rotPt(rad, 2.4, 4.4, -0.8), size: { x: 6.4, y: 0.8, z: 2.0 }, rotationY: rad },
              { id: 'GLASS_SIDE', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0, 4.4, 1.0), size: { x: 1.4, y: 0.8, z: 1.6 }, rotationY: rad },
            ],
            { foundationHeight: 4.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `CASE_1A ${cfg.mat} ${cfg.deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 2.5, 4.4, 1.0), { x: -10 * c, y: 0.05, z: 10 * s });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_SIDE')!.fractured, `CASE_1A ${cfg.mat} ${cfg.deg}deg GLASS_SIDE fractures`).toBe(true);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.4), `CASE_1A ${cfg.mat} ${cfg.deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material !== 'glass'), `CASE_1A ${cfg.mat} ${cfg.deg}deg zero non-glass fractures`).toHaveLength(0);
      }

      // Part A2: Static cliff f0 + twin cantilevers G_L/G_R + 2-pane skylight GLASS_1/GLASS_2 (CASE_1B)
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.25, z: 0 }, size: { x: 1.6, y: 3.5, z: 4.4 }, isStaticFoundation: true },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.4, z: -1.6 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.4, z: 1.6 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'GLASS_1', shape: 'glassPane', material: 'glass', position: { x: 3.5, y: 4.4, z: -0.6 }, size: { x: 0.6, y: 0.8, z: 1.2 } },
              { id: 'GLASS_2', shape: 'glassPane', material: 'glass', position: { x: 3.5, y: 4.4, z: 0.6 }, size: { x: 0.6, y: 0.8, z: 1.2 } },
            ],
            { foundationHeight: 4.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CASE_1B rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 3.5, y: 7.0, z: -0.6 }, { x: 0, y: -12, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_1')!.position.y, 'CASE_1B GLASS_1 falls').toBeLessThan(2.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.4), 'CASE_1B G_L intact').toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.4), 'CASE_1B G_R intact').toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), 'CASE_1B zero concrete fractures').toHaveLength(0);
      }

      // Part A3: Static cliff f0 + cantilevered TERRACE + 1-pane tucked hanging fin GLASS_FIN (CASE_1C)
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.25, z: 0 }, size: { x: 1.6, y: 3.5, z: 2.0 }, isStaticFoundation: true },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: { x: 2.4, y: 4.4, z: 0 }, size: { x: 6.4, y: 0.8, z: 2.0 } },
              { id: 'GLASS_FIN', shape: 'glassPane', material: 'glass', position: { x: 1.1, y: 3.6, z: 0 }, size: { x: 0.6, y: 0.8, z: 0.3 } },
            ],
            { foundationHeight: 4.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CASE_1C rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 1.1, y: 3.6, z: 2.5 }, { x: 0, y: 0.05, z: -10 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_FIN')!.position.y, 'CASE_1C GLASS_FIN falls').toBeLessThan(2.0);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.4), 'CASE_1C TERRACE intact').toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), 'CASE_1C zero concrete fractures').toHaveLength(0);
      }

      // Part B1: Mixed dynamic PODIUM (with upper 2-pier bridge) + twin cantilevered wings T_L/T_R + 2-pane skylight (CASE_2A / ATK5)
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_SHARED', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 16.0, y: 1.0, z: 10.0 }, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: { x: 0, y: 1.5, z: 0 }, size: { x: 14.0, y: 1.0, z: 8.4 } },
              { id: 'UP_L', shape: 'box', material: 'concrete', position: { x: -4.5, y: 3.5, z: -2.6 }, size: { x: 1.6, y: 3.0, z: 1.8 } },
              { id: 'UP_R', shape: 'box', material: 'concrete', position: { x: 4.5, y: 3.5, z: -2.6 }, size: { x: 1.6, y: 3.0, z: 1.8 } },
              { id: 'BR_L', shape: 'beam', material: 'steel', position: { x: -2.7, y: 5.4, z: -2.6 }, size: { x: 4.6, y: 0.8, z: 1.4 } },
              { id: 'BR_C', shape: 'beam', material: 'glass', position: { x: 0, y: 5.4, z: -2.6 }, size: { x: 0.8, y: 0.8, z: 1.4 } },
              { id: 'BR_R', shape: 'beam', material: 'steel', position: { x: 2.7, y: 5.4, z: -2.6 }, size: { x: 4.6, y: 0.8, z: 1.4 } },
              // Cantilevered wing on PODIUM + 2-pane skylight
              { id: 'T_L', shape: 'beam', material: 'concrete', position: { x: 9.0, y: 2.4, z: 0.6 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'T_R', shape: 'beam', material: 'concrete', position: { x: 9.0, y: 2.4, z: 3.4 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'GL_1', shape: 'glassPane', material: 'glass', position: { x: 10.2, y: 2.4, z: 1.5 }, size: { x: 0.6, y: 0.8, z: 1.0 } },
              { id: 'GL_2', shape: 'glassPane', material: 'glass', position: { x: 10.2, y: 2.4, z: 2.5 }, size: { x: 0.6, y: 0.8, z: 1.0 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CASE_2A / ATK5 rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 10.2, y: 5.0, z: 1.5 }, { x: 0, y: -12, z: 0 });
        const afterGlass = stepMany(w, 180, rest.endTime);
        assertAllFinite(afterGlass.last);
        expect(afterGlass.last.poses.find((p) => p.id === 'GL_1')!.position.y, 'ATK5 GL_1 falls').toBeLessThan(1.0);
        expect(Math.abs(afterGlass.last.poses.find((p) => p.id === 'T_L')!.position.y - 2.4), 'ATK5 T_L intact').toBeLessThan(0.1);
        expect(Math.abs(afterGlass.last.poses.find((p) => p.id === 'T_R')!.position.y - 2.4), 'ATK5 T_R intact').toBeLessThan(0.1);
        expect(afterGlass.fractures.filter((f) => f.material === 'concrete'), 'ATK5 zero concrete fractures').toHaveLength(0);

        // Upper 2-pier bridge still collapses cleanly when BR_C is blasted
        w.fireOrdnance('slug', { x: 0, y: 5.4, z: 3.0 }, { x: 0, y: 0.15, z: -28 });
        const afterBridge = stepMany(w, 360, afterGlass.endTime);
        assertAllFinite(afterBridge.last);
        expect(afterBridge.last.poses.find((p) => p.id === 'BR_L')!.fractured, 'ATK5 upper BR_L fractures').toBe(true);
        expect(afterBridge.last.poses.find((p) => p.id === 'BR_R')!.fractured, 'ATK5 upper BR_R fractures').toBe(true);
        expect(afterBridge.last.poses.find((p) => p.id === 'BR_L')!.position.y, 'ATK5 upper BR_L collapses').toBeLessThan(4.5);
        expect(afterBridge.last.poses.find((p) => p.id === 'BR_R')!.position.y, 'ATK5 upper BR_R collapses').toBeLessThan(4.5);
      }

      // Part B2: Mixed dynamic PODIUM + TERRACE + GLASS_A + hanging GLASS_B (ATK6c)
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_SHARED', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 16.0, y: 1.0, z: 10.0 }, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: { x: 0, y: 1.5, z: 0 }, size: { x: 14.0, y: 1.0, z: 8.4 } },
              { id: 'UP_L', shape: 'box', material: 'concrete', position: { x: -4.5, y: 3.5, z: -2.6 }, size: { x: 1.6, y: 3.0, z: 1.8 } },
              { id: 'UP_R', shape: 'box', material: 'concrete', position: { x: 4.5, y: 3.5, z: -2.6 }, size: { x: 1.6, y: 3.0, z: 1.8 } },
              { id: 'BR_L', shape: 'beam', material: 'concrete', position: { x: -2.7, y: 5.4, z: -2.6 }, size: { x: 4.6, y: 0.8, z: 1.4 } },
              { id: 'BR_C', shape: 'beam', material: 'glass', position: { x: 0, y: 5.4, z: -2.6 }, size: { x: 0.8, y: 0.8, z: 1.4 } },
              { id: 'BR_R', shape: 'beam', material: 'concrete', position: { x: 2.7, y: 5.4, z: -2.6 }, size: { x: 4.6, y: 0.8, z: 1.4 } },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: { x: 9.0, y: 2.4, z: 1.0 }, size: { x: 6.4, y: 0.8, z: 1.6 } },
              { id: 'GLASS_A', shape: 'glassPane', material: 'glass', position: { x: 6.8, y: 2.4, z: 3.2 }, size: { x: 1.6, y: 0.8, z: 1.2 } },
              { id: 'GLASS_B', shape: 'glassPane', material: 'glass', position: { x: 7.35, y: 2.4, z: 2.2 }, size: { x: 0.6, y: 0.8, z: 0.8 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'ATK6c rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 7.35, y: 5.0, z: 2.2 }, { x: 0, y: -12, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);
        expect(res.last.poses.find((p) => p.id === 'GLASS_B')!.fractured, 'ATK6c GLASS_B fractures').toBe(true);
        expect(res.last.poses.find((p) => p.id === 'GLASS_B')!.position.y, 'ATK6c GLASS_B falls onto F_SHARED').toBeLessThan(1.8);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 2.4), 'ATK6c TERRACE intact').toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), 'ATK6c zero concrete fractures').toHaveLength(0);
      }

      // Part B3: Mixed dynamic PODIUM + cantilevered TERRACE + 2-block stacked side glass GLASS_BOT -> GLASS_TOP (ATK3B at 0° & 45°)
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_SHARED', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 16.0, y: 1.0, z: 10.0 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 1.5, 0), size: { x: 14.0, y: 1.0, z: 8.4 }, rotationY: rad },
              { id: 'UP_L', shape: 'box', material: 'concrete', position: rotPt(rad, -4.5, 3.5, -2.6), size: { x: 1.6, y: 3.0, z: 1.8 }, rotationY: rad },
              { id: 'UP_R', shape: 'box', material: 'concrete', position: rotPt(rad, 4.5, 3.5, -2.6), size: { x: 1.6, y: 3.0, z: 1.8 }, rotationY: rad },
              { id: 'BR_L', shape: 'beam', material: 'concrete', position: rotPt(rad, -2.7, 5.4, -2.6), size: { x: 4.6, y: 0.8, z: 1.4 }, rotationY: rad },
              { id: 'BR_C', shape: 'beam', material: 'glass', position: rotPt(rad, 0, 5.4, -2.6), size: { x: 0.8, y: 0.8, z: 1.4 }, rotationY: rad },
              { id: 'BR_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.7, 5.4, -2.6), size: { x: 4.6, y: 0.8, z: 1.4 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.6, 5.6), size: { x: 2.0, y: 1.2, z: 6.4 }, rotationY: rad },
              { id: 'GLASS_BOT', shape: 'glassPane', material: 'glass', position: rotPt(rad, 1.6, 2.3, 3.2), size: { x: 1.2, y: 0.6, z: 1.2 }, rotationY: rad },
              { id: 'GLASS_TOP', shape: 'glassPane', material: 'glass', position: rotPt(rad, 1.6, 2.9, 3.2), size: { x: 1.2, y: 0.6, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `ATK3B ${deg}deg rest`).toHaveLength(0);

        // Fire along local +Z parallel to TERRACE so GLASS_TOP shatters cleanly without slamming into TERRACE
        w.fireOrdnance('slug', rotPt(rad, 1.6, 2.9, 0.8), { x: 8 * s, y: 0.05, z: 8 * c });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);
        expect(res.last.poses.find((p) => p.id === 'GLASS_TOP')!.fractured, `ATK3B ${deg}deg GLASS_TOP fractures`).toBe(true);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 2.6), `ATK3B ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `ATK3B ${deg}deg zero concrete fractures`).toHaveLength(0);
      }

      // Part C: Single wide pier P0 carrying cantilevered G_L/G_R + GLASS_X + 2 decorative 2-block corner lanterns (ATK9 at 0° & 45°)
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 9 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 7.6 }, rotationY: rad },
              { id: 'POST_1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 4.9, -3.2), size: { x: 0.6, y: 0.8, z: 0.6 }, rotationY: rad },
              { id: 'LAMP_1', shape: 'lantern', material: 'brass', position: rotPt(rad, 0, 5.6, -3.2), size: { x: 0.5, y: 0.6, z: 0.5 }, rotationY: rad },
              { id: 'POST_2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 4.9, 3.2), size: { x: 0.6, y: 0.8, z: 0.6 }, rotationY: rad },
              { id: 'LAMP_2', shape: 'lantern', material: 'brass', position: rotPt(rad, 0, 5.6, 3.2), size: { x: 0.5, y: 0.6, z: 0.5 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -1.6), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 1.6), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'GLASS_X', shape: 'glassPane', material: 'glass', position: rotPt(rad, 3.5, 4.9, 0), size: { x: 0.6, y: 0.8, z: 2.4 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `ATK9 ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 3.5, 7.5, 0), { x: 0, y: -12, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);
        expect(res.last.poses.find((p) => p.id === 'GLASS_X')!.position.y, `ATK9 ${deg}deg GLASS_X falls`).toBeLessThan(2.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9), `ATK9 ${deg}deg G_L intact`).toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9), `ATK9 ${deg}deg G_R intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `ATK9 ${deg}deg zero concrete fractures`).toHaveLength(0);
      }
    });

    it('protects twin-column cantilevered terraces (single- and 2-segment columns on f0 and PODIUM) from 1-pane and 2-pane tucked hanging glass fins at 0° & 45° (iter10_rev2 Finding 2, iter10_chal1 Bug 1, iter10_chal2 Bug 1A)', () => {
      const rotPt = (rad: number, lx: number, ly: number, lz: number) => {
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        return { x: lx * c + lz * s, y: ly, z: -lx * s + lz * c };
      };

      // Part A & B: 1-pane GLASS_FIN and 2-pane GLASS_TOP <-> GLASS_BOT on BOTH static f0 and dynamic PODIUM (0° & 45°)
      for (const usePodium of [false, true] as const) {
        for (const twoPane of [false, true] as const) {
          for (const deg of [0, 45] as const) {
            const rad = (deg * Math.PI) / 180;
            const c = Math.cos(rad);
            const s = Math.sin(rad);
            const yOff = usePodium ? 1.0 : 0.0;
            const baseBlocks: BlockSpec[] = usePodium
              ? [
                  { id: 'F_BASE', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 6, y: 1, z: 7 }, rotationY: rad, isStaticFoundation: true },
                  { id: 'PODIUM', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 1.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad },
                ]
              : [
                  { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                ];
            const glassBlocks: BlockSpec[] = twoPane
              ? [
                  { id: 'GLASS_TOP', shape: 'glassPane', material: 'glass', position: rotPt(rad, 1.6, 4.1 + yOff, -1.0), size: { x: 0.6, y: 0.8, z: 0.3 }, rotationY: rad },
                  { id: 'GLASS_BOT', shape: 'glassPane', material: 'glass', position: rotPt(rad, 1.35, 3.3 + yOff, -1.0), size: { x: 1.1, y: 0.8, z: 0.3 }, rotationY: rad },
                ]
              : [
                  { id: 'GLASS_FIN', shape: 'glassPane', material: 'glass', position: rotPt(rad, 1.1, 4.1 + yOff, -1.0), size: { x: 0.6, y: 0.8, z: 0.3 }, rotationY: rad },
                ];

            const label = `TwinCol podium=${usePodium} 2pane=${twoPane} ${deg}deg`;
            const w = trackWorld();
            w.loadStage(
              makeStage(
                [
                  ...baseBlocks,
                  { id: 'P0_L', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75 + yOff, -1.0), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
                  { id: 'P0_R', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75 + yOff, 1.0), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
                  { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 4.9 + yOff, 0), size: { x: 6.4, y: 0.8, z: 3.2 }, rotationY: rad },
                  ...glassBlocks,
                ],
                { foundationHeight: 1.0 },
              ),
            );
            const rest = stepMany(w, 60);
            expect(rest.fractures, `${label} rest`).toHaveLength(0);

            const shotLx = twoPane ? 1.35 : 1.1;
            const shotLy = (twoPane ? 3.3 : 4.1) + yOff;
            w.fireOrdnance('slug', rotPt(rad, shotLx, shotLy, -3.2), { x: 8 * s, y: 0.05, z: 8 * c });
            const res = stepMany(w, 240, rest.endTime);
            assertAllFinite(res.last);

            const targetId = twoPane ? 'GLASS_BOT' : 'GLASS_FIN';
            expect(res.last.poses.find((p) => p.id === targetId)!.position.y, `${label} ${targetId} falls`).toBeLessThan(2.5 + yOff);
            expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - (4.9 + yOff)), `${label} TERRACE intact`).toBeLessThan(0.1);
            expect(Math.abs(res.last.poses.find((p) => p.id === 'P0_L')!.position.y - (2.75 + yOff)), `${label} P0_L intact`).toBeLessThan(0.1);
            expect(Math.abs(res.last.poses.find((p) => p.id === 'P0_R')!.position.y - (2.75 + yOff)), `${label} P0_R intact`).toBeLessThan(0.1);
            expect(res.fractures.filter((f) => f.material === 'concrete'), `${label} zero concrete fractures`).toHaveLength(0);
          }
        }
      }

      // Part C: 2-segment stacked twin columns (P0_L_bot -> P0_L_top, P0_R_bot -> P0_R_top) -> TERRACE + 1-pane & 2-pane fins
      for (const twoPane of [false, true] as const) {
        const glassBlocks: BlockSpec[] = twoPane
          ? [
              { id: 'GLASS_TOP', shape: 'glassPane', material: 'glass', position: { x: 1.6, y: 4.1, z: -1.0 }, size: { x: 0.6, y: 0.8, z: 0.3 } },
              { id: 'GLASS_BOT', shape: 'glassPane', material: 'glass', position: { x: 1.35, y: 3.3, z: -1.0 }, size: { x: 1.1, y: 0.8, z: 0.3 } },
            ]
          : [
              { id: 'GLASS_FIN', shape: 'glassPane', material: 'glass', position: { x: 1.1, y: 4.1, z: -1.0 }, size: { x: 0.6, y: 0.8, z: 0.3 } },
            ];
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 6 }, isStaticFoundation: true },
              { id: 'P0_L_bot', shape: 'box', material: 'concrete', position: { x: 0, y: 1.875, z: -1.0 }, size: { x: 1.6, y: 1.75, z: 1.0 } },
              { id: 'P0_L_top', shape: 'box', material: 'concrete', position: { x: 0, y: 3.625, z: -1.0 }, size: { x: 1.6, y: 1.75, z: 1.0 } },
              { id: 'P0_R_bot', shape: 'box', material: 'concrete', position: { x: 0, y: 1.875, z: 1.0 }, size: { x: 1.6, y: 1.75, z: 1.0 } },
              { id: 'P0_R_top', shape: 'box', material: 'concrete', position: { x: 0, y: 3.625, z: 1.0 }, size: { x: 1.6, y: 1.75, z: 1.0 } },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: { x: 1.6, y: 4.9, z: 0 }, size: { x: 4.8, y: 0.8, z: 3.2 } },
              ...glassBlocks,
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `2-seg TwinCol 2pane=${twoPane} rest`).toHaveLength(0);

        w.fireOrdnance('slug', { x: twoPane ? 1.35 : 1.1, y: twoPane ? 3.3 : 4.1, z: -3.2 }, { x: 0, y: 0.05, z: 8 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        const targetId = twoPane ? 'GLASS_BOT' : 'GLASS_FIN';
        expect(res.last.poses.find((p) => p.id === targetId)!.position.y, `2-seg TwinCol ${targetId} falls`).toBeLessThan(2.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `2-seg TwinCol 2pane=${twoPane} TERRACE intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `2-seg TwinCol 2pane=${twoPane} zero concrete fractures`).toHaveLength(0);
      }

      // Part D: Twin-column cantilevered TERRACE carrying 2 rooftop 2-block corner lanterns + tucked hanging GLASS_FIN
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 6 }, isStaticFoundation: true },
              { id: 'P0_L', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: -1.0 }, size: { x: 1.6, y: 3.5, z: 1.0 } },
              { id: 'P0_R', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 1.0 }, size: { x: 1.6, y: 3.5, z: 1.0 } },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: { x: 2.4, y: 4.9, z: 0 }, size: { x: 6.4, y: 0.8, z: 3.2 } },
              { id: 'POST_1', shape: 'box', material: 'concrete', position: { x: 0, y: 5.7, z: -1.1 }, size: { x: 0.6, y: 0.8, z: 0.6 } },
              { id: 'LAMP_1', shape: 'lantern', material: 'brass', position: { x: 0, y: 6.4, z: -1.1 }, size: { x: 0.5, y: 0.6, z: 0.5 } },
              { id: 'POST_2', shape: 'box', material: 'concrete', position: { x: 0, y: 5.7, z: 1.1 }, size: { x: 0.6, y: 0.8, z: 0.6 } },
              { id: 'LAMP_2', shape: 'lantern', material: 'brass', position: { x: 0, y: 6.4, z: 1.1 }, size: { x: 0.5, y: 0.6, z: 0.5 } },
              { id: 'GLASS_FIN', shape: 'glassPane', material: 'glass', position: { x: 1.1, y: 4.1, z: -1.0 }, size: { x: 0.6, y: 0.8, z: 0.3 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'TwinCol+lanterns fin rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 1.1, y: 4.1, z: -3.2 }, { x: 0, y: 0.05, z: 8 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_FIN')!.position.y, 'TwinCol+lanterns GLASS_FIN falls').toBeLessThan(2.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), 'TwinCol+lanterns TERRACE intact').toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), 'TwinCol+lanterns zero concrete fractures').toHaveLength(0);
      }
    });

    it('collapses bridges anchored to tall lateral-abutment pylons, corbeled upper piers, and 2-pier cantilevered lower decks cleanly without mid-air levitation (iter10_rev1 Finding 2, iter10_rev2 Finding 1, iter10_chal1 Bug 4, iter10_chal2 Bugs 2A & 2B)', () => {
      const rotPt = (rad: number, lx: number, ly: number, lz: number) => {
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        return { x: lx * c + lz * s, y: ly, z: -lx * s + lz * c };
      };

      // Part A1: Dynamic PODIUM with vertical UP0 + full-height laterally-tied abutment pylon UP1 (CASE_3 / ATK2 at 0° & 45°)
      for (const cfg of [
        { deg: 0, mat: 'concrete' as const },
        { deg: 45, mat: 'concrete' as const },
        { deg: 0, mat: 'steel' as const },
      ]) {
        const rad = (cfg.deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_SHARED', shape: 'box', material: 'concrete', position: rotPt(rad, 6.3, 0.5, 0), size: { x: 16.0, y: 1.0, z: 4.0 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'steel', position: rotPt(rad, 6.3, 1.5, 0), size: { x: 14.6, y: 1.0, z: 2.4 }, rotationY: rad },
              { id: 'UP0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 3.75, 0), size: { x: 1.0, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'UP1', shape: 'box', material: 'concrete', position: rotPt(rad, 12.6, 4.5, 0), size: { x: 1.0, y: 5.0, z: 1.6 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: cfg.mat, position: rotPt(rad, 2.6, 5.85, 0), size: { x: 6.2, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'CENTER', shape: 'beam', material: 'glass', position: rotPt(rad, 6.3, 5.85, 0), size: { x: 1.2, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: cfg.mat, position: rotPt(rad, 9.5, 5.85, 0), size: { x: 5.2, y: 0.7, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `PODIUM lateral pylon ${cfg.mat} ${cfg.deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 6.3, 5.85, 6.0), { x: -25 * s, y: 0.15, z: -25 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        const gLPose = res.last.poses.find((p) => p.id === 'G_L')!;
        expect(gLPose.fractured, `PODIUM lateral pylon ${cfg.mat} ${cfg.deg}deg G_L fractures`).toBe(true);
        expect(gLPose.position.y, `PODIUM lateral pylon ${cfg.mat} ${cfg.deg}deg G_L collapses off 5.85m`).toBeLessThan(4.5);
      }

      // Part A2: 2-story aqueduct LOWER_DECK with vertical UP0 + tall laterally-tied abutment pylon UP1 (CASE_3B at 0° & 45°)
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 12.6, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'LP0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.25, 0), size: { x: 1.6, y: 2.5, z: 2.0 }, rotationY: rad },
              { id: 'LP1', shape: 'box', material: 'concrete', position: rotPt(rad, 12.6, 2.25, 0), size: { x: 1.6, y: 2.5, z: 2.0 }, rotationY: rad },
              { id: 'LOWER_DECK', shape: 'box', material: 'concrete', position: rotPt(rad, 6.3, 4.0, 0), size: { x: 14.6, y: 1.0, z: 2.0 }, rotationY: rad },
              { id: 'UP0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 6.25, 0), size: { x: 1.0, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'UP1', shape: 'box', material: 'concrete', position: rotPt(rad, 12.6, 7.0, 0), size: { x: 1.0, y: 5.0, z: 1.6 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.6, 8.35, 0), size: { x: 6.2, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'CENTER', shape: 'beam', material: 'glass', position: rotPt(rad, 6.3, 8.35, 0), size: { x: 1.2, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 9.5, 8.35, 0), size: { x: 5.2, y: 0.7, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `Aqueduct lateral pylon ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 6.3, 8.35, 6.0), { x: -25 * s, y: 0.15, z: -25 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        const gLPose = res.last.poses.find((p) => p.id === 'G_L')!;
        expect(gLPose.fractured, `Aqueduct lateral pylon ${deg}deg G_L fractures`).toBe(true);
        expect(gLPose.position.y, `Aqueduct lateral pylon ${deg}deg G_L collapses off 8.35m`).toBeLessThan(7.0);
      }

      // Part B: Shared dynamic PODIUM with 0.35 m-corbeled upper pier UP_R and non-keystone center BR_C (ATK10b)
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 14, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: { x: 0, y: 1.5, z: 0 }, size: { x: 10, y: 1, z: 3 } },
              { id: 'UP_L', shape: 'box', material: 'concrete', position: { x: -4.0, y: 3.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 1.8 } },
              { id: 'UP_R', shape: 'box', material: 'steel', position: { x: 5.35, y: 3.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 1.8 } },
              { id: 'BR_L', shape: 'beam', material: 'concrete', position: { x: -2.2, y: 5.4, z: 0 }, size: { x: 5.2, y: 0.8, z: 1.8 } },
              { id: 'BR_C', shape: 'beam', material: 'glass', position: { x: 0.75, y: 5.4, z: 0 }, size: { x: 0.7, y: 0.8, z: 1.8 } },
              { id: 'BR_R', shape: 'beam', material: 'concrete', position: { x: 3.65, y: 5.4, z: 0 }, size: { x: 5.1, y: 0.8, z: 1.8 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'ATK10b corbel rest').toHaveLength(0);

        w.fireOrdnance('slug', { x: 0.75, y: 5.4, z: 6.0 }, { x: 0, y: 0.15, z: -25 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        const brLPose = res.last.poses.find((p) => p.id === 'BR_L')!;
        const brRPose = res.last.poses.find((p) => p.id === 'BR_R')!;
        expect(brLPose.fractured, 'ATK10b BR_L fractures').toBe(true);
        expect(brRPose.fractured, 'ATK10b BR_R fractures').toBe(true);
        expect(brLPose.position.y, 'ATK10b BR_L collapses off 5.4m').toBeLessThan(4.5);
        expect(brRPose.position.y, 'ATK10b BR_R collapses off 5.4m').toBeLessThan(4.5);
      }

      // Part C: 2-story aqueduct with 2-pier slightly overhanging LOWER_DECK and non-keystone center (ATK10c / ATK4 at 0° & 45°)
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, -4.0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 0.0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'LP_L', shape: 'box', material: 'steel', position: rotPt(rad, -4.0, 2.5, 0), size: { x: 1.6, y: 3.0, z: 2.0 }, rotationY: rad },
              { id: 'LP_R', shape: 'box', material: 'steel', position: rotPt(rad, 0.0, 2.5, 0), size: { x: 1.6, y: 3.0, z: 2.0 }, rotationY: rad },
              { id: 'LOWER_DECK', shape: 'box', material: 'steel', position: rotPt(rad, 1.3, 4.4, 0), size: { x: 12.2, y: 0.8, z: 2.0 }, rotationY: rad },
              { id: 'UP_L', shape: 'box', material: 'concrete', position: rotPt(rad, -3.5, 6.3, 0), size: { x: 1.6, y: 3.0, z: 1.8 }, rotationY: rad },
              { id: 'UP_R', shape: 'box', material: 'concrete', position: rotPt(rad, 5.5, 6.3, 0), size: { x: 1.6, y: 3.0, z: 1.8 }, rotationY: rad },
              { id: 'BR_L', shape: 'beam', material: 'concrete', position: rotPt(rad, -1.9, 8.2, 0), size: { x: 4.8, y: 0.8, z: 1.8 }, rotationY: rad },
              { id: 'BR_C', shape: 'beam', material: 'glass', position: rotPt(rad, 1.0, 8.2, 0), size: { x: 1.0, y: 0.8, z: 1.8 }, rotationY: rad },
              { id: 'BR_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 3.9, 8.2, 0), size: { x: 4.8, y: 0.8, z: 1.8 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `ATK10c overhanging LOWER_DECK ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 1.0, 8.2, 6.0), { x: -25 * s, y: 0.15, z: -25 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        const brLPose = res.last.poses.find((p) => p.id === 'BR_L')!;
        const brRPose = res.last.poses.find((p) => p.id === 'BR_R')!;
        expect(brLPose.fractured, `ATK10c ${deg}deg BR_L fractures`).toBe(true);
        expect(brRPose.fractured, `ATK10c ${deg}deg BR_R fractures`).toBe(true);
        expect(brLPose.position.y, `ATK10c ${deg}deg BR_L collapses off 8.2m`).toBeLessThan(7.0);
        expect(brRPose.position.y, `ATK10c ${deg}deg BR_R collapses off 8.2m`).toBeLessThan(7.0);
      }
    });
  });

  // =========================================================================
  // 31. Iteration 12 Regression Suite — Archimedes Lever-Arm & Barrier-Bounded
  //     Directional Support-Hull Contraction (All Wave 11 + Adversarial Cracks)
  // =========================================================================
  describe('31. Archimedes Lever-Arm & Directional Initial-Support-Hull Contraction (Wave 11 & Adversarial Cracks)', () => {
    const rotPt = (rad: number, lx: number, ly: number, lz: number) => {
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      return { x: lx * c + lz * s, y: ly, z: -lx * s + lz * c };
    };

    it('collapses Wave 11 false-negative bridge topologies (PROBE1 lantern pier, ATK-C2/N4B corbeled lateral pylon, N3 1-span vertical-to-lateral, N4A double opposite corbels) at 0° & 45°', () => {
      // Part A: PROBE1 — bridge pier P0 carrying 2 bridgehead corner lanterns on F_SHARED, PODIUM & AQUEDUCT @ 0° & 45°
      for (const baseKind of ['F_SHARED', 'PODIUM', 'AQUEDUCT'] as const) {
        for (const deg of [0, 45] as const) {
          const rad = (deg * Math.PI) / 180;
          const c = Math.cos(rad);
          const s = Math.sin(rad);
          const baseTopY = baseKind === 'F_SHARED' ? 1.0 : baseKind === 'PODIUM' ? 2.0 : 4.5;
          const baseBlocks: BlockSpec[] =
            baseKind === 'F_SHARED'
              ? [
                  { id: 'F_SHARED', shape: 'box', material: 'concrete', position: rotPt(rad, 6.3, 0.5, 0), size: { x: 18, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                ]
              : baseKind === 'PODIUM'
                ? [
                    { id: 'F_SHARED', shape: 'box', material: 'concrete', position: rotPt(rad, 6.3, 0.5, 0), size: { x: 18, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                    { id: 'PODIUM', shape: 'box', material: 'steel', position: rotPt(rad, 6.3, 1.5, 0), size: { x: 15.6, y: 1, z: 4.0 }, rotationY: rad },
                  ]
                : [
                    { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
                    { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 12.6, 0.5, 0), size: { x: 4, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
                    { id: 'LP0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.25, 0), size: { x: 1.8, y: 2.5, z: 3.4 }, rotationY: rad },
                    { id: 'LP1', shape: 'box', material: 'concrete', position: rotPt(rad, 12.6, 2.25, 0), size: { x: 1.8, y: 2.5, z: 3.4 }, rotationY: rad },
                    { id: 'LOWER_DECK', shape: 'box', material: 'steel', position: rotPt(rad, 6.3, 4.0, 0), size: { x: 15.6, y: 1.0, z: 3.6 }, rotationY: rad },
                  ];

          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                ...baseBlocks,
                { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, baseTopY + 1.75, 0), size: { x: 1.6, y: 3.5, z: 3.2 }, rotationY: rad },
                { id: 'P1', shape: 'box', material: 'concrete', position: rotPt(rad, 12.6, baseTopY + 1.75, 0), size: { x: 1.6, y: 3.5, z: 3.2 }, rotationY: rad },
                { id: 'POST_1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, baseTopY + 3.9, -1.2), size: { x: 0.6, y: 0.8, z: 0.6 }, rotationY: rad },
                { id: 'LAMP_1', shape: 'lantern', material: 'brass', position: rotPt(rad, 0, baseTopY + 4.6, -1.2), size: { x: 0.5, y: 0.6, z: 0.5 }, rotationY: rad },
                { id: 'POST_2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, baseTopY + 3.9, 1.2), size: { x: 0.6, y: 0.8, z: 0.6 }, rotationY: rad },
                { id: 'LAMP_2', shape: 'lantern', material: 'brass', position: rotPt(rad, 0, baseTopY + 4.6, 1.2), size: { x: 0.5, y: 0.6, z: 0.5 }, rotationY: rad },
                { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, baseTopY + 3.9, 0), size: { x: 6.4, y: 0.8, z: 1.4 }, rotationY: rad },
                { id: 'CENTER', shape: 'beam', material: 'glass', position: rotPt(rad, 6.3, baseTopY + 3.9, 0), size: { x: 1.4, y: 0.8, z: 1.4 }, rotationY: rad },
                { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 10.2, baseTopY + 3.9, 0), size: { x: 6.4, y: 0.8, z: 1.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `PROBE1 ${baseKind} ${deg}deg rest`).toHaveLength(0);

          w.fireOrdnance('slug', rotPt(rad, 6.3, baseTopY + 3.9, 6.0), { x: -28 * s, y: 0.15, z: -28 * c });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);

          expect(res.last.poses.find((p) => p.id === 'G_L')!.position.y, `PROBE1 ${baseKind} ${deg}deg G_L collapses`).toBeLessThan(baseTopY + 2.8);
          expect(res.last.poses.find((p) => p.id === 'G_R')!.position.y, `PROBE1 ${baseKind} ${deg}deg G_R collapses`).toBeLessThan(baseTopY + 2.8);
        }
      }

      // Part B: ATK-C2 / N4B — corbeled tall lateral-abutment pylon UP1 on PODIUM @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_SHARED', shape: 'box', material: 'concrete', position: rotPt(rad, 6.0, 0.5, 0), size: { x: 18, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'steel', position: rotPt(rad, 5.8, 1.5, 0), size: { x: 13.2, y: 1, z: 2.4 }, rotationY: rad },
              { id: 'UP0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 3.75, 0), size: { x: 1.0, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'UP1', shape: 'box', material: 'steel', position: rotPt(rad, 12.7, 4.5, 0), size: { x: 1.6, y: 5.0, z: 1.6 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.6, 5.85, 0), size: { x: 6.2, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'CENTER', shape: 'beam', material: 'glass', position: rotPt(rad, 6.3, 5.85, 0), size: { x: 1.2, y: 0.7, z: 1.2 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 9.4, 5.85, 0), size: { x: 5.0, y: 0.7, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `ATK-C2/N4B ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 6.3, 5.85, 6.0), { x: -25 * s, y: 0.15, z: -25 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'G_L')!.position.y, `ATK-C2/N4B ${deg}deg G_L collapses`).toBeLessThan(4.5);
      }

      // Part C: N3 — 1-span vertical-to-lateral bridge (UP0 -> DECK <-> UP1) on F_SHARED, PODIUM & LOWER_DECK @ 0° & 45°
      for (const baseKind of ['F_SHARED', 'PODIUM', 'LOWER_DECK'] as const) {
        for (const deg of [0, 45] as const) {
          const rad = (deg * Math.PI) / 180;
          const c = Math.cos(rad);
          const s = Math.sin(rad);
          const baseTopY = baseKind === 'F_SHARED' ? 1.0 : baseKind === 'PODIUM' ? 2.0 : 4.5;
          const baseBlocks: BlockSpec[] =
            baseKind === 'F_SHARED'
              ? [
                  { id: 'F_SHARED', shape: 'box', material: 'concrete', position: rotPt(rad, 3.2, 0.5, 0), size: { x: 12, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
                ]
              : baseKind === 'PODIUM'
                ? [
                    { id: 'F_SHARED', shape: 'box', material: 'concrete', position: rotPt(rad, 3.2, 0.5, 0), size: { x: 12, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
                    { id: 'PODIUM', shape: 'box', material: 'steel', position: rotPt(rad, 3.2, 1.5, 0), size: { x: 10, y: 1, z: 2.6 }, rotationY: rad },
                  ]
                : [
                    { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
                    { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 6.2, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
                    { id: 'LP0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.25, 0), size: { x: 1.6, y: 2.5, z: 2.0 }, rotationY: rad },
                    { id: 'LP1', shape: 'box', material: 'concrete', position: rotPt(rad, 6.2, 2.25, 0), size: { x: 1.6, y: 2.5, z: 2.0 }, rotationY: rad },
                    { id: 'LOWER_DECK', shape: 'box', material: 'steel', position: rotPt(rad, 3.1, 4.0, 0), size: { x: 9.0, y: 1.0, z: 2.4 }, rotationY: rad },
                  ];

          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                ...baseBlocks,
                { id: 'UP0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, baseTopY + 1.75, 0), size: { x: 1.0, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'UP1', shape: 'box', material: 'limestone', position: rotPt(rad, 6.2, baseTopY + 2.25, 0), size: { x: 1.4, y: 4.5, z: 1.6 }, rotationY: rad },
                { id: 'DECK', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.5, baseTopY + 3.9, 0), size: { x: 6.0, y: 0.8, z: 1.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `N3 ${baseKind} ${deg}deg rest`).toHaveLength(0);

          w.fireOrdnance('slug', rotPt(rad, 6.2, baseTopY + 2.25, 7.0), { x: -55 * s, y: 0.25, z: -55 * c });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);

          expect(res.last.poses.find((p) => p.id === 'DECK')!.position.y, `N3 ${baseKind} ${deg}deg DECK collapses`).toBeLessThan(baseTopY + 2.6);
        }
      }

      // Part D: N4A — double opposite corbeled piers on PODIUM @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 16, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 1.5, 0), size: { x: 10, y: 1, z: 3 }, rotationY: rad },
              { id: 'UP_L', shape: 'box', material: 'steel', position: rotPt(rad, -5.3, 3.5, 0), size: { x: 1.6, y: 3.0, z: 1.8 }, rotationY: rad },
              { id: 'UP_R', shape: 'box', material: 'steel', position: rotPt(rad, 5.3, 3.5, 0), size: { x: 1.6, y: 3.0, z: 1.8 }, rotationY: rad },
              { id: 'BR_L', shape: 'beam', material: 'concrete', position: rotPt(rad, -3.2, 5.4, 0), size: { x: 5.8, y: 0.8, z: 1.8 }, rotationY: rad },
              { id: 'BR_C', shape: 'beam', material: 'glass', position: rotPt(rad, 0, 5.4, 0), size: { x: 0.6, y: 0.8, z: 1.8 }, rotationY: rad },
              { id: 'BR_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 3.2, 5.4, 0), size: { x: 5.8, y: 0.8, z: 1.8 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `N4A ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 0, 5.4, 6.0), { x: -25 * s, y: 0.15, z: -25 * c });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'BR_L')!.position.y, `N4A ${deg}deg BR_L collapses`).toBeLessThan(4.5);
        expect(res.last.poses.find((p) => p.id === 'BR_R')!.position.y, `N4A ${deg}deg BR_R collapses`).toBeLessThan(4.5);
      }
    });

    it('keeps Wave 11 cosmetic-damage cantilevers intact with 0 concrete fractures (PROBE2/EC1/EC2/ATK-C1, PROBE3/EC3, EC6, ATK-A1 toF0/toPodium, ATK-A3, ATK-C4, N1-ROOT/TIP/ATK4, N2) at 0° & 45°', () => {
      // Part A: PROBE2 / EC1 / EC2 / ATK-C1 — 2-layer twin cantilevers + rooftop parapets + GLASS_X @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 3.6 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -1.2), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 1.2), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'PARA_L', shape: 'box', material: 'concrete', position: rotPt(rad, 3.5, 5.7, -1.2), size: { x: 1.0, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'PARA_R', shape: 'box', material: 'concrete', position: rotPt(rad, 3.5, 5.7, 1.2), size: { x: 1.0, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'GLASS_X', shape: 'glassPane', material: 'glass', position: rotPt(rad, 3.5, 5.7, 0), size: { x: 0.6, y: 0.8, z: 1.6 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `ATK-C1 ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 3.5, 8.2, 0), { x: 0, y: -12, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_X')!.position.y, `ATK-C1 ${deg}deg glass falls`).toBeLessThan(3.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9), `ATK-C1 ${deg}deg G_L intact`).toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9), `ATK-C1 ${deg}deg G_R intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `ATK-C1 ${deg}deg zero concrete fractures`).toHaveLength(0);
      }

      // Part B: PROBE3 / EC3 — terrace + rooftop parapet + inboard side lamp on P0 @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 3.6 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -0.4), size: { x: 6.4, y: 0.8, z: 2.0 }, rotationY: rad },
              { id: 'PARA', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 5.7, 0.2), size: { x: 1.6, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'POST_G', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 4.9, 1.3), size: { x: 1.2, y: 0.8, z: 1.0 }, rotationY: rad },
              { id: 'LAMP_G', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0, 5.7, 1.0), size: { x: 0.8, y: 0.8, z: 0.8 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `EC3 ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 2.5, 5.7, 1.2), { x: -10 * c, y: 0.1, z: 10 * s });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'LAMP_G')!.position.y, `EC3 ${deg}deg LAMP_G falls`).toBeLessThan(4.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `EC3 ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `EC3 ${deg}deg zero concrete fractures`).toHaveLength(0);
      }

      // Part C: EC6 — glass window between twin columns P0_L, P0_R under cantilevered TERRACE @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0_L', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, -1.2), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
              { id: 'P0_R', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 1.2), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
              { id: 'GLASS_WIN', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0, 2.75, 0), size: { x: 0.4, y: 1.6, z: 1.4 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 0), size: { x: 6.4, y: 0.8, z: 3.4 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `EC6 ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, 3.0, 2.75, 0), { x: -12 * c, y: 0.05, z: 12 * s });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_WIN')!.position.y, `EC6 ${deg}deg GLASS_WIN shatters`).toBeLessThan(2.2);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `EC6 ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `EC6 ${deg}deg zero concrete fractures`).toHaveLength(0);
      }

      // Part D: ATK-A1 — hanging 2-block glass curtain laterally touching f0 AND ATK-A1-v2a laterally touching PODIUM @ 0° & 45°
      for (const onPodium of [false, true] as const) {
        for (const deg of [0, 45] as const) {
          const rad = (deg * Math.PI) / 180;
          const c = Math.cos(rad);
          const s = Math.sin(rad);
          const yOff = onPodium ? 1.0 : 0.0;
          const baseBlocks: BlockSpec[] = onPodium
            ? [
                { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0.5, 0.5, 0), size: { x: 6.0, y: 1.0, z: 5.0 }, rotationY: rad, isStaticFoundation: true },
                { id: 'PODIUM', shape: 'box', material: 'concrete', position: rotPt(rad, 0.5, 1.5, 0), size: { x: 5.0, y: 1.0, z: 4.0 }, rotationY: rad },
              ]
            : [
                { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0.5, 0.5, 0), size: { x: 5.0, y: 1.0, z: 5.0 }, rotationY: rad, isStaticFoundation: true },
              ];
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                ...baseBlocks,
                { id: 'P0_L', shape: 'box', material: 'concrete', position: rotPt(rad, -0.5, 2.75 + yOff, -1.0), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
                { id: 'P0_R', shape: 'box', material: 'concrete', position: rotPt(rad, -0.5, 2.75 + yOff, 1.0), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
                { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 1.9, 4.9 + yOff, 0), size: { x: 6.4, y: 0.8, z: 3.2 }, rotationY: rad },
                { id: 'GLASS_TOP', shape: 'glassPane', material: 'glass', position: rotPt(rad, 3.3, 3.5 + yOff, 0), size: { x: 0.6, y: 2.0, z: 0.4 }, rotationY: rad },
                { id: 'GLASS_BOT', shape: 'glassPane', material: 'glass', position: rotPt(rad, 3.3, 1.5 + yOff, 0), size: { x: 0.6, y: 2.0, z: 0.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `ATK-A1 podium=${onPodium} ${deg}deg rest`).toHaveLength(0);

          w.fireOrdnance('slug', rotPt(rad, 3.3, 1.5 + yOff, 3.5), { x: -14 * s, y: 0.05, z: -14 * c });
          const res = stepMany(w, 240, rest.endTime);
          assertAllFinite(res.last);

          expect(res.last.poses.find((p) => p.id === 'GLASS_BOT')!.position.y, `ATK-A1 podium=${onPodium} ${deg}deg GLASS_BOT falls`).toBeLessThan(1.0 + yOff);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - (4.9 + yOff)), `ATK-A1 podium=${onPodium} ${deg}deg TERRACE intact`).toBeLessThan(0.1);
          expect(res.fractures.filter((f) => f.material === 'concrete'), `ATK-A1 podium=${onPodium} ${deg}deg zero concrete fractures`).toHaveLength(0);
        }
      }

      // Part E: ATK-A3 (side parapet curtain) & ATK-C4 (twin-col side cap) @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        // ATK-A3
        const wA3 = trackWorld();
        wA3.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0_L', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, -1.1), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
              { id: 'P0_R', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 1.1), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 0), size: { x: 6.4, y: 0.8, z: 3.2 }, rotationY: rad },
              { id: 'PARA', shape: 'box', material: 'concrete', position: rotPt(rad, 0.4, 5.7, -1.2), size: { x: 1.6, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'GLASS_UP', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0.4, 5.7, -1.9), size: { x: 0.6, y: 0.8, z: 0.6 }, rotationY: rad },
              { id: 'GLASS_DN', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0.4, 4.5, -1.9), size: { x: 0.6, y: 1.6, z: 0.6 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const restA3 = stepMany(wA3, 60);
        expect(restA3.fractures, `ATK-A3 ${deg}deg rest`).toHaveLength(0);
        wA3.fireOrdnance('slug', rotPt(rad, 2.2, 5.8, -2.1), { x: -14 * c, y: 0.4, z: 14 * s });
        const resA3 = stepMany(wA3, 240, restA3.endTime);
        assertAllFinite(resA3.last);
        expect(resA3.last.poses.find((p) => p.id === 'GLASS_UP')!.position.y, `ATK-A3 ${deg}deg GLASS_UP falls`).toBeLessThan(4.0);
        expect(Math.abs(resA3.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `ATK-A3 ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(resA3.fractures.filter((f) => f.material === 'concrete'), `ATK-A3 ${deg}deg zero concrete fractures`).toHaveLength(0);

        // ATK-C4
        const wC4 = trackWorld();
        wC4.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 7 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0_L', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, -1.55), size: { x: 1.6, y: 3.5, z: 2.1 }, rotationY: rad },
              { id: 'P0_R', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 1.0), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 0.2), size: { x: 6.4, y: 0.8, z: 2.6 }, rotationY: rad },
              { id: 'CAP_L', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 4.9, -2.35), size: { x: 1.2, y: 0.8, z: 0.5 }, rotationY: rad },
              { id: 'GLASS_GAP', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0, 4.9, -1.6), size: { x: 0.6, y: 0.8, z: 1.0 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const restC4 = stepMany(wC4, 60);
        expect(restC4.fractures, `ATK-C4 ${deg}deg rest`).toHaveLength(0);
        wC4.fireOrdnance('slug', rotPt(rad, -1.8, 5.0, -1.6), { x: 14 * c, y: 0.25, z: -14 * s });
        const resC4 = stepMany(wC4, 240, restC4.endTime);
        assertAllFinite(resC4.last);
        expect(resC4.last.poses.find((p) => p.id === 'GLASS_GAP')!.position.y, `ATK-C4 ${deg}deg GLASS_GAP falls`).toBeLessThan(4.5);
        expect(Math.abs(resC4.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `ATK-C4 ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(resC4.fractures.filter((f) => f.material === 'concrete'), `ATK-C4 ${deg}deg zero concrete fractures`).toHaveLength(0);
      }

      // Part F: N1-ROOT, N1-TIP & N1-ATK4-ROOT — rooftop glass handrail portal @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        for (const postX of [0.0, 4.8] as const) {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0_L', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, -1.0), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
                { id: 'P0_R', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 1.0), size: { x: 1.6, y: 3.5, z: 1.0 }, rotationY: rad },
                { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 0), size: { x: 6.4, y: 0.8, z: 3.2 }, rotationY: rad },
                { id: 'POST_L', shape: 'box', material: 'concrete', position: rotPt(rad, postX, 5.9, -1.1), size: { x: 0.6, y: 1.2, z: 0.6 }, rotationY: rad },
                { id: 'POST_R', shape: 'box', material: 'concrete', position: rotPt(rad, postX, 5.9, 1.1), size: { x: 0.6, y: 1.2, z: 0.6 }, rotationY: rad },
                { id: 'HANDRAIL', shape: 'glassPane', material: 'glass', position: rotPt(rad, postX, 6.2, 0), size: { x: 0.4, y: 0.5, z: 1.6 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `N1 x=${postX} ${deg}deg rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, postX, 8.6, 0), { x: 0, y: -12, z: 0 });
          const res = stepMany(w, 240, rest.endTime);
          assertAllFinite(res.last);
          expect(res.last.poses.find((p) => p.id === 'HANDRAIL')!.position.y, `N1 x=${postX} ${deg}deg HANDRAIL falls`).toBeLessThan(5.8);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `N1 x=${postX} ${deg}deg TERRACE intact`).toBeLessThan(0.1);
          expect(res.fractures.filter((f) => f.material === 'concrete'), `N1 x=${postX} ${deg}deg zero concrete fractures`).toHaveLength(0);
        }

        // N1-ATK4-ROOT on overhanging 2-pier LOWER_DECK
        const wAtk4 = trackWorld();
        wAtk4.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, -4, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'LP_L', shape: 'box', material: 'steel', position: rotPt(rad, -4, 2.5, 0), size: { x: 1.6, y: 3.0, z: 2.0 }, rotationY: rad },
              { id: 'LP_R', shape: 'box', material: 'steel', position: rotPt(rad, 0, 2.5, 0), size: { x: 1.6, y: 3.0, z: 2.0 }, rotationY: rad },
              { id: 'LOWER_DECK', shape: 'box', material: 'steel', position: rotPt(rad, 1.3, 4.4, 0), size: { x: 12.2, y: 0.8, z: 2.6 }, rotationY: rad },
              { id: 'POST_L', shape: 'box', material: 'concrete', position: rotPt(rad, -2.0, 5.4, -0.9), size: { x: 0.6, y: 1.2, z: 0.6 }, rotationY: rad },
              { id: 'POST_R', shape: 'box', material: 'concrete', position: rotPt(rad, -2.0, 5.4, 0.9), size: { x: 0.6, y: 1.2, z: 0.6 }, rotationY: rad },
              { id: 'HANDRAIL', shape: 'glassPane', material: 'glass', position: rotPt(rad, -2.0, 5.7, 0), size: { x: 0.4, y: 0.5, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const restAtk4 = stepMany(wAtk4, 60);
        expect(restAtk4.fractures, `N1-ATK4-ROOT ${deg}deg rest`).toHaveLength(0);
        wAtk4.fireOrdnance('slug', rotPt(rad, -2.0, 8.2, 0), { x: 0, y: -12, z: 0 });
        const resAtk4 = stepMany(wAtk4, 240, restAtk4.endTime);
        assertAllFinite(resAtk4.last);
        expect(resAtk4.fractures.filter((f) => f.material === 'glass').length, `N1-ATK4-ROOT ${deg}deg glass breaks`).toBeGreaterThan(0);
        expect(Math.abs(resAtk4.last.poses.find((p) => p.id === 'LOWER_DECK')!.position.y - 4.4), `N1-ATK4-ROOT ${deg}deg LOWER_DECK intact`).toBeLessThan(0.1);
        expect(resAtk4.fractures.filter((f) => f.material !== 'glass'), `N1-ATK4-ROOT ${deg}deg zero structural fractures`).toHaveLength(0);
      }

      // Part G: N2 — quay/podium + curb + back side glass behind tipping edge @ 0° & 45°
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_QUAY', shape: 'box', material: 'concrete', position: rotPt(rad, -0.4, 0.5, 0), size: { x: 6.0, y: 1.0, z: 5.0 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 2.4 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.0, 4.9, 0), size: { x: 5.6, y: 0.8, z: 2.4 }, rotationY: rad },
              { id: 'CURB', shape: 'box', material: 'concrete', position: rotPt(rad, -0.4, 5.7, 0), size: { x: 0.8, y: 0.8, z: 2.0 }, rotationY: rad },
              { id: 'GLASS_BOT', shape: 'glassPane', material: 'glass', position: rotPt(rad, -1.4, 3.15, 0), size: { x: 0.6, y: 4.3, z: 0.4 }, rotationY: rad },
              { id: 'GLASS_TOP', shape: 'glassPane', material: 'glass', position: rotPt(rad, -1.25, 5.7, 0), size: { x: 0.9, y: 0.8, z: 0.4 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `N2 ${deg}deg rest`).toHaveLength(0);

        w.fireOrdnance('slug', rotPt(rad, -1.25, 5.7, 3.2), { x: -12 * s, y: 0.05, z: -12 * c });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);

        expect(res.last.poses.find((p) => p.id === 'GLASS_TOP')!.position.y, `N2 ${deg}deg GLASS_TOP falls`).toBeLessThan(4.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `N2 ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `N2 ${deg}deg zero concrete fractures`).toHaveLength(0);
      }
    });

    it('seals all newly discovered adversarial false-positive cracks (CRACK_1b, CRACK_1c, CRACK_PODIUM_LEAK, CRACK_STAGGER dx=0.5/1.0, CRACK_14_BaseFenceTie, CRACK_LAT_1)', () => {
      // CRACK_1b: 3-story inboard shield (TOP_R is !isSelfOverhanging)
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 3.6 } },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: -1.2 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: 1.2 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'TOP_L', shape: 'box', material: 'concrete', position: { x: 0.8, y: 5.7, z: -1.2 }, size: { x: 3.2, y: 0.8, z: 0.8 } },
              { id: 'TOP_R', shape: 'box', material: 'concrete', position: { x: 0.8, y: 5.7, z: 1.2 }, size: { x: 3.2, y: 0.8, z: 0.8 } },
              { id: 'PARA_L', shape: 'box', material: 'concrete', position: { x: 2.0, y: 6.5, z: -1.2 }, size: { x: 0.8, y: 0.8, z: 0.8 } },
              { id: 'PARA_R', shape: 'box', material: 'concrete', position: { x: 2.0, y: 6.5, z: 1.2 }, size: { x: 0.8, y: 0.8, z: 0.8 } },
              { id: 'GLASS_X', shape: 'glassPane', material: 'glass', position: { x: 2.0, y: 6.5, z: 0 }, size: { x: 0.4, y: 0.6, z: 1.6 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CRACK_1b rest').toHaveLength(0);
        w.fireOrdnance('slug', { x: 4.2, y: 6.5, z: 0 }, { x: -12, y: 0.05, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);
        expect(res.last.poses.find((p) => p.id === 'GLASS_X')!.position.y, 'CRACK_1b GLASS_X falls').toBeLessThan(3.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9)).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), 'CRACK_1b zero concrete fractures').toHaveLength(0);
      }

      // CRACK_1c: Balanced counterweight T-beam sibling G_R beside overhanging G_L
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 3.6 } },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: -1.2 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: { x: 0.0, y: 4.9, z: 1.2 }, size: { x: 8.0, y: 0.8, z: 0.8 } },
              { id: 'PARA_L', shape: 'box', material: 'concrete', position: { x: 3.6, y: 5.7, z: -1.2 }, size: { x: 0.8, y: 0.8, z: 0.8 } },
              { id: 'PARA_R', shape: 'box', material: 'concrete', position: { x: 3.6, y: 5.7, z: 1.2 }, size: { x: 0.8, y: 0.8, z: 0.8 } },
              { id: 'GLASS_X', shape: 'glassPane', material: 'glass', position: { x: 3.6, y: 5.7, z: 0 }, size: { x: 0.6, y: 0.8, z: 1.6 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CRACK_1c rest').toHaveLength(0);
        w.fireOrdnance('slug', { x: 3.6, y: 8.2, z: 0 }, { x: 0, y: -12, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);
        expect(res.fractures.filter((f) => f.material === 'glass').length, 'CRACK_1c glass breaks').toBeGreaterThan(0);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9)).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), 'CRACK_1c zero concrete fractures').toHaveLength(0);
      }

      // CRACK_PODIUM_LEAK: Mixed PODIUM carrying TERRACE + side glass + unrelated far tower P_OTHER
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 5, y: 0.5, z: 0 }, size: { x: 18, y: 1, z: 5 }, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: { x: 5, y: 1.5, z: 0 }, size: { x: 16, y: 1, z: 4 } },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 3.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 2.0 } },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: { x: 2.4, y: 5.9, z: 0 }, size: { x: 6.4, y: 0.8, z: 2.0 } },
              { id: 'GLASS_A', shape: 'glassPane', material: 'glass', position: { x: 0, y: 3.75, z: 1.4 }, size: { x: 0.6, y: 3.5, z: 0.4 } },
              { id: 'GLASS_B', shape: 'glassPane', material: 'glass', position: { x: 0, y: 5.9, z: 1.3 }, size: { x: 0.6, y: 0.8, z: 0.6 } },
              { id: 'P_OTHER', shape: 'box', material: 'concrete', position: { x: 10, y: 3.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 2.0 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CRACK_PODIUM_LEAK rest').toHaveLength(0);
        w.fireOrdnance('slug', { x: 0, y: 5.9, z: 4.0 }, { x: 0, y: 0.05, z: -12 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);
        expect(res.fractures.filter((f) => f.material === 'glass').length, 'CRACK_PODIUM_LEAK glass breaks').toBeGreaterThan(0);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 5.9)).toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'P_OTHER')!.position.y - 3.75)).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), 'CRACK_PODIUM_LEAK zero concrete fractures').toHaveLength(0);
      }

      // CRACK_STAGGER (dx = 0.5 and dx = 1.0): Staggered twin parallel cantilevers on 2 distinct foundations
      for (const dx of [0.5, 1.0] as const) {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'fL', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: -1.6 }, size: { x: 4, y: 1, z: 2 }, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: { x: dx, y: 0.5, z: 1.6 }, size: { x: 4, y: 1, z: 2 }, isStaticFoundation: true },
              { id: 'P_L', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: -1.6 }, size: { x: 1.6, y: 3.5, z: 1.2 } },
              { id: 'P_R', shape: 'box', material: 'concrete', position: { x: dx, y: 2.75, z: 1.6 }, size: { x: 1.6, y: 3.5, z: 1.2 } },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: -1.6 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: { x: 2.4 + dx, y: 4.9, z: 1.6 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'GLASS_X', shape: 'glassPane', material: 'glass', position: { x: 3.5, y: 4.9, z: 0 }, size: { x: 0.6, y: 0.8, z: 2.4 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `CRACK_STAGGER dx=${dx} rest`).toHaveLength(0);
        w.fireOrdnance('slug', { x: 3.5, y: 7.5, z: 0 }, { x: 0, y: -12, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);
        expect(res.fractures.filter((f) => f.material === 'glass').length, `CRACK_STAGGER dx=${dx} glass breaks`).toBeGreaterThan(0);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9), `CRACK_STAGGER dx=${dx} G_L intact`).toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9), `CRACK_STAGGER dx=${dx} G_R intact`).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), `CRACK_STAGGER dx=${dx} zero concrete fractures`).toHaveLength(0);
      }

      // CRACK_14_BaseFenceTie: Low ground-level glass fence tying P0 to separate pillar P1
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 3, y: 0.5, z: 0 }, size: { x: 12, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 2.0 } },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: { x: 2.4, y: 4.9, z: 0 }, size: { x: 6.4, y: 0.8, z: 2.0 } },
              { id: 'P1', shape: 'box', material: 'concrete', position: { x: 6, y: 2.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 2.0 } },
              { id: 'FENCE_G', shape: 'glassPane', material: 'glass', position: { x: 3.0, y: 2.2, z: 0 }, size: { x: 4.4, y: 0.8, z: 0.4 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CRACK_14 rest').toHaveLength(0);
        w.fireOrdnance('slug', { x: 3.0, y: 2.2, z: 3.2 }, { x: 0, y: 0.05, z: -12 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);
        expect(res.fractures.filter((f) => f.material === 'glass').length, 'CRACK_14 glass breaks').toBeGreaterThan(0);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9)).toBeLessThan(0.1);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'P0')!.position.y - 2.75)).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), 'CRACK_14 zero concrete fractures').toHaveLength(0);
      }

      // CRACK_LAT_1: Multi-block grounded balustrade touching cantilevered TERRACE only at x=0
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 2, y: 0.5, z: 0 }, size: { x: 12, y: 1, z: 5 }, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: { x: 2, y: 1.5, z: 0 }, size: { x: 10, y: 1, z: 4.4 } },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 3.75, z: -0.8 }, size: { x: 1.6, y: 3.5, z: 1.6 } },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: { x: 2.4, y: 5.9, z: -0.8 }, size: { x: 6.4, y: 0.8, z: 1.6 } },
              { id: 'WALL_1', shape: 'box', material: 'concrete', position: { x: 0, y: 3.95, z: 1.0 }, size: { x: 1.6, y: 3.9, z: 0.8 } },
              { id: 'WALL_2', shape: 'box', material: 'concrete', position: { x: 1.6, y: 3.95, z: 1.0 }, size: { x: 1.6, y: 3.9, z: 0.8 } },
              { id: 'WALL_3', shape: 'box', material: 'concrete', position: { x: 3.2, y: 3.95, z: 1.0 }, size: { x: 1.6, y: 3.9, z: 0.8 } },
              { id: 'GLASS_TIE', shape: 'glassPane', material: 'glass', position: { x: 0, y: 5.7, z: 0.3 }, size: { x: 0.6, y: 0.4, z: 0.6 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CRACK_LAT_1 rest').toHaveLength(0);
        w.fireOrdnance('slug', { x: 0, y: 8.2, z: 0.3 }, { x: 0, y: -12, z: 0 });
        const res = stepMany(w, 240, rest.endTime);
        assertAllFinite(res.last);
        expect(res.fractures.filter((f) => f.material === 'glass').length, 'CRACK_LAT_1 glass breaks').toBeGreaterThan(0);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 5.9)).toBeLessThan(0.1);
        expect(res.fractures.filter((f) => f.material === 'concrete'), 'CRACK_LAT_1 zero concrete fractures').toHaveLength(0);
      }
    });

    it('collapses adversarial true-positive cracks and sequential 2-shot damage cleanly (CRACK_TRAP7, CRACK_LAT_2, CRACK_4B, SEQ_1, SEQ_5)', () => {
      // CRACK_TRAP7: Both upper piers UP_L & UP_R seated strictly past LP_R on overhanging LOWER_DECK
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: -4, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'LP_L', shape: 'box', material: 'steel', position: { x: -4, y: 2.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 2.4 } },
              { id: 'LP_R', shape: 'box', material: 'steel', position: { x: 0, y: 2.5, z: 0 }, size: { x: 1.6, y: 3.0, z: 2.4 } },
              { id: 'LOWER_DECK', shape: 'box', material: 'steel', position: { x: 3.5, y: 4.4, z: 0 }, size: { x: 16.6, y: 0.8, z: 2.4 }, bondStrengthMultiplier: 4.0 },
              { id: 'UP_L', shape: 'box', material: 'concrete', position: { x: 2.0, y: 6.3, z: 0 }, size: { x: 1.6, y: 3.0, z: 1.8 } },
              { id: 'UP_R', shape: 'box', material: 'concrete', position: { x: 10.8, y: 6.3, z: 0 }, size: { x: 1.6, y: 3.0, z: 1.8 } },
              { id: 'BR_L', shape: 'beam', material: 'concrete', position: { x: 3.6, y: 8.2, z: 0 }, size: { x: 4.8, y: 0.8, z: 1.8 } },
              { id: 'BR_C', shape: 'beam', material: 'glass', position: { x: 6.4, y: 8.2, z: 0 }, size: { x: 0.8, y: 0.8, z: 1.8 } },
              { id: 'BR_R', shape: 'beam', material: 'concrete', position: { x: 9.2, y: 8.2, z: 0 }, size: { x: 4.8, y: 0.8, z: 1.8 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CRACK_TRAP7 rest').toHaveLength(0);
        w.fireOrdnance('slug', { x: 6.4, y: 8.2, z: 6.0 }, { x: 0, y: 0.15, z: -25 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);
        expect(res.last.poses.find((p) => p.id === 'BR_L')!.position.y, 'CRACK_TRAP7 BR_L collapses').toBeLessThan(7.0);
        expect(res.last.poses.find((p) => p.id === 'BR_R')!.position.y, 'CRACK_TRAP7 BR_R collapses').toBeLessThan(7.0);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'LOWER_DECK')!.position.y - 4.4), 'CRACK_TRAP7 LOWER_DECK stays intact').toBeLessThan(0.15);
      }

      // CRACK_LAT_2: Flanking parallel girder G_L tied to spanned girder G_R -> breaking TIE collapses G_L while G_R stands
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 5 }, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: { x: 10, y: 0.5, z: 1.2 }, size: { x: 4, y: 1, z: 3 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 3.6 } },
              { id: 'P1', shape: 'box', material: 'concrete', position: { x: 10, y: 2.75, z: 1.2 }, size: { x: 1.6, y: 3.5, z: 1.6 } },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: -1.2 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: 1.2 }, size: { x: 6.4, y: 0.8, z: 0.8 } },
              { id: 'D2', shape: 'beam', material: 'concrete', position: { x: 8.2, y: 4.9, z: 1.2 }, size: { x: 5.2, y: 0.8, z: 0.8 } },
              { id: 'TIE', shape: 'glassPane', material: 'glass', position: { x: 3.5, y: 4.9, z: 0 }, size: { x: 0.6, y: 0.8, z: 1.6 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CRACK_LAT_2 rest').toHaveLength(0);
        w.fireOrdnance('slug', { x: 3.5, y: 7.5, z: 0 }, { x: 0, y: -12, z: 0 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);
        expect(res.last.poses.find((p) => p.id === 'G_L')!.position.y, 'CRACK_LAT_2 G_L collapses').toBeLessThan(3.5);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9), 'CRACK_LAT_2 G_R stays standing').toBeLessThan(0.1);
      }

      // CRACK_4B: Shared-foundation base break (P1_base <-> F_SHARED) while P1_top stays glued to DECK
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_SHARED', shape: 'box', material: 'concrete', position: { x: 5, y: 0.5, z: 0 }, size: { x: 16, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 2.0 } },
              { id: 'P1_base', shape: 'box', material: 'glass', position: { x: 10, y: 2.25, z: 0 }, size: { x: 1.2, y: 2.5, z: 1.2 } },
              { id: 'P1_top', shape: 'box', material: 'concrete', position: { x: 10, y: 4.0, z: 0 }, size: { x: 1.2, y: 1.0, z: 1.2 } },
              { id: 'DECK', shape: 'beam', material: 'concrete', position: { x: 5.0, y: 4.9, z: 0 }, size: { x: 11.6, y: 0.8, z: 1.8 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'CRACK_4B rest').toHaveLength(0);
        w.fireOrdnance('slug', { x: 10, y: 2.25, z: 5.0 }, { x: 0, y: 0.1, z: -28 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);
        const deckPose = res.last.poses.find((p) => p.id === 'DECK')!;
        expect(deckPose.fractured, 'CRACK_4B DECK shears off P0').toBe(true);
        expect(deckPose.position.y, 'CRACK_4B DECK collapses').toBeLessThan(3.8);
      }

      // SEQ_1: Sequential 2-shot damage — Shot 1 cosmetic rooftop skylight (intact), Shot 2 far pier blast (collapses)
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: { x: 0, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: { x: 10, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 4 }, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: { x: 0, y: 2.75, z: 0 }, size: { x: 1.6, y: 3.5, z: 2.0 } },
              { id: 'P1', shape: 'pillar', material: 'limestone', position: { x: 10, y: 2.75, z: 0 }, size: { x: 1.2, y: 3.5, z: 1.2 } },
              { id: 'D1', shape: 'beam', material: 'concrete', position: { x: 2.4, y: 4.9, z: 0 }, size: { x: 6.4, y: 0.8, z: 1.6 } },
              { id: 'D2', shape: 'beam', material: 'limestone', position: { x: 8.2, y: 4.9, z: 0 }, size: { x: 5.2, y: 0.8, z: 1.6 } },
              { id: 'SKY', shape: 'glassPane', material: 'glass', position: { x: 3.0, y: 5.7, z: 0 }, size: { x: 0.8, y: 0.8, z: 0.8 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'SEQ_1 rest').toHaveLength(0);

        // Shot 1: Cosmetic rooftop skylight
        w.fireOrdnance('slug', { x: 3.0, y: 5.7, z: 3.2 }, { x: 0, y: 0.05, z: -12 });
        const shot1 = stepMany(w, 180, rest.endTime);
        assertAllFinite(shot1.last);
        expect(Math.abs(shot1.last.poses.find((p) => p.id === 'D1')!.position.y - 4.9), 'SEQ_1 Shot 1 D1 intact').toBeLessThan(0.1);
        expect(shot1.fractures.filter((f) => f.material === 'concrete'), 'SEQ_1 Shot 1 zero concrete fractures').toHaveLength(0);

        // Shot 2: Blast far pier P1 -> D1 collapses cleanly
        w.fireOrdnance('slug', { x: 10, y: 2.75, z: 7.0 }, { x: 0, y: 0.3, z: -55 });
        const shot2 = stepMany(w, 360, shot1.endTime);
        assertAllFinite(shot2.last);
        expect(shot2.last.poses.find((p) => p.id === 'D1')!.position.y, 'SEQ_1 Shot 2 D1 collapses').toBeLessThan(3.0);
      }

      // SEQ_5: Suspended lower deck — cutting both tension hangers collapses Lower1 while Upper stays intact
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'fL', shape: 'box', material: 'concrete', position: { x: -4, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 6 }, isStaticFoundation: true },
              { id: 'fM', shape: 'box', material: 'concrete', position: { x: 4, y: 0.5, z: 0 }, size: { x: 4, y: 1, z: 6 }, isStaticFoundation: true },
              { id: 'P0_A', shape: 'box', material: 'concrete', position: { x: -4, y: 3.5, z: -1.8 }, size: { x: 1.6, y: 5.0, z: 1.0 } },
              { id: 'P0_B', shape: 'box', material: 'concrete', position: { x: -4, y: 3.5, z: 1.8 }, size: { x: 1.6, y: 5.0, z: 1.0 } },
              { id: 'P1_A', shape: 'box', material: 'concrete', position: { x: 4, y: 3.5, z: -1.8 }, size: { x: 1.6, y: 5.0, z: 1.0 } },
              { id: 'P1_B', shape: 'box', material: 'concrete', position: { x: 4, y: 3.5, z: 1.8 }, size: { x: 1.6, y: 5.0, z: 1.0 } },
              { id: 'Upper', shape: 'box', material: 'concrete', position: { x: 0, y: 6.5, z: 0 }, size: { x: 10.0, y: 1.0, z: 5.0 } },
              { id: 'P0_shelf', shape: 'box', material: 'concrete', position: { x: -4, y: 2.0, z: 0 }, size: { x: 2.0, y: 2.0, z: 1.2 } },
              { id: 'Hanger_L', shape: 'box', material: 'limestone', position: { x: 1.5, y: 4.5, z: -1.0 }, size: { x: 1.0, y: 3.0, z: 0.8 } },
              { id: 'Hanger_R', shape: 'box', material: 'limestone', position: { x: 1.5, y: 4.5, z: 1.0 }, size: { x: 1.0, y: 3.0, z: 0.8 } },
              { id: 'Lower1', shape: 'beam', material: 'concrete', position: { x: -1.5, y: 3.5, z: 0 }, size: { x: 7.0, y: 1.0, z: 1.2 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'SEQ_5 rest').toHaveLength(0);
        w.fireOrdnance('slug', { x: 1.5, y: 4.5, z: 6.5 }, { x: 0, y: 0.25, z: -60 });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);
        expect(res.last.poses.find((p) => p.id === 'Lower1')!.position.y, 'SEQ_5 Lower1 collapses').toBeLessThan(2.0);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'Upper')!.position.y - 6.5), 'SEQ_5 Upper stays standing').toBeLessThan(0.1);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 32. Iteration 13 Regression Suite — Tension-Hanger Symmetry, Fulcrum-Side
  //     Broken-Bond Leverage, Upward Overhang Climbing Guard, Mid-Span Buttress
  //     Contraction & 1-Hop Impact Shockwave Distance Attenuation (Wave 12)
  // -------------------------------------------------------------------------
  describe('32. Tension-Hanger B(S) Symmetry, Fulcrum Leverage, Upward Climbing Guard, Mid-Span Buttress & 1-Hop Shockwave Attenuation', () => {
    const rotPt = (rad: number, x: number, y: number, z: number) => ({
      x: x * Math.cos(rad) + z * Math.sin(rad),
      y,
      z: -x * Math.sin(rad) + z * Math.cos(rad),
    });

    it('collapses multi-hanger suspended spans when far hanger or mid-bay breaks without swallowing Upper (SUSPENDED_2BAY_MID_BREAK, BUG1A-FN, BUG1B-FN @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        // Part A: SUSPENDED_2BAY_MID_BREAK (iter12_rev1 Finding 1)
        const w2Bay = trackWorld();
        w2Bay.loadStage(
          makeStage(
            [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.5, -1.8), size: { x: 1.6, y: 5.0, z: 1.0 }, rotationY: rad },
              { id: 'P0_B', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.5, 1.8), size: { x: 1.6, y: 5.0, z: 1.0 }, rotationY: rad },
              { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 3.5, -1.8), size: { x: 1.6, y: 5.0, z: 1.0 }, rotationY: rad },
              { id: 'P1_B', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 3.5, 1.8), size: { x: 1.6, y: 5.0, z: 1.0 }, rotationY: rad },
              { id: 'Upper', shape: 'box', material: 'steel', position: rotPt(rad, 0, 6.5, 0), size: { x: 12.0, y: 1.0, z: 5.0 }, rotationY: rad },
              { id: 'P0_shelf', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 2.0, 0), size: { x: 2.0, y: 2.0, z: 1.2 }, rotationY: rad },
              { id: 'Hanger_L1', shape: 'box', material: 'concrete', position: rotPt(rad, -3.4, 4.5, -1.0), size: { x: 1.0, y: 3.0, z: 0.8 }, rotationY: rad },
              { id: 'Hanger_L2', shape: 'box', material: 'concrete', position: rotPt(rad, -3.4, 4.5, 1.0), size: { x: 1.0, y: 3.0, z: 0.8 }, rotationY: rad },
              { id: 'Lower1', shape: 'beam', material: 'steel', position: rotPt(rad, -2.0, 3.5, 0), size: { x: 8.0, y: 1.0, z: 1.2 }, rotationY: rad },
              { id: 'MID', shape: 'glassPane', material: 'glass', position: rotPt(rad, 2.4, 3.5, 0), size: { x: 0.8, y: 1.0, z: 1.2 }, rotationY: rad },
              { id: 'Lower2', shape: 'beam', material: 'concrete', position: rotPt(rad, 3.9, 3.5, 0), size: { x: 2.2, y: 1.0, z: 1.2 }, rotationY: rad },
              { id: 'Hanger_R1', shape: 'box', material: 'concrete', position: rotPt(rad, 3.9, 4.5, -1.0), size: { x: 1.0, y: 3.0, z: 0.8 }, rotationY: rad },
              { id: 'Hanger_R2', shape: 'box', material: 'concrete', position: rotPt(rad, 3.9, 4.5, 1.0), size: { x: 1.0, y: 3.0, z: 0.8 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest2Bay = stepMany(w2Bay, 60);
        expect(rest2Bay.fractures, `SUSPENDED_2BAY_MID_BREAK ${deg}deg rest`).toHaveLength(0);
        w2Bay.fireOrdnance('slug', rotPt(rad, 2.4, 3.5, 4.2), { x: -16 * s, y: 0.1, z: -16 * c });
        const res2Bay = stepMany(w2Bay, 360, rest2Bay.endTime);
        assertAllFinite(res2Bay.last);
        expect(res2Bay.last.poses.find((p) => p.id === 'Lower1')!.position.y, `SUSPENDED_2BAY_MID_BREAK ${deg}deg Lower1 collapses`).toBeLessThan(2.2);
        expect(Math.abs(res2Bay.last.poses.find((p) => p.id === 'Upper')!.position.y - 6.5), `SUSPENDED_2BAY_MID_BREAK ${deg}deg Upper stays intact`).toBeLessThan(0.1);

        // Part B: BUG1A-FN — lateral twin-hanger far cut (iter12_chal1 Defect 1A)
        const w1A = trackWorld();
        w1A.loadStage(
          makeStage(
            [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
              { id: 'P0_B', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
              { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
              { id: 'P1_B', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
              { id: 'Upper', shape: 'box', material: 'steel', position: rotPt(rad, 0, 8.5, 0), size: { x: 12.0, y: 1.0, z: 5.0 }, rotationY: rad },
              { id: 'P0_shelf', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.0, 0), size: { x: 2.0, y: 4.0, z: 1.2 }, rotationY: rad },
              { id: 'Hanger_L', shape: 'box', material: 'concrete', position: rotPt(rad, -2.5, 6.5, -1.0), size: { x: 1.0, y: 3.0, z: 0.8 }, rotationY: rad },
              { id: 'Hanger_R', shape: 'box', material: 'glass', position: rotPt(rad, 3.5, 6.5, 1.0), size: { x: 1.0, y: 3.0, z: 0.8 }, rotationY: rad },
              { id: 'Lower1', shape: 'beam', material: 'concrete', position: rotPt(rad, -0.5, 5.5, 0), size: { x: 11.0, y: 1.0, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest1A = stepMany(w1A, 60);
        expect(rest1A.fractures, `BUG1A-FN ${deg}deg rest`).toHaveLength(0);
        w1A.fireOrdnance('slug', rotPt(rad, 3.5, 6.5, 4.2), { x: -14 * s, y: 0.1, z: -14 * c });
        const res1A = stepMany(w1A, 360, rest1A.endTime);
        assertAllFinite(res1A.last);
        const lower1A = res1A.last.poses.find((p) => p.id === 'Lower1')!;
        expect(lower1A.fractured, `BUG1A-FN ${deg}deg Lower1 fractures`).toBe(true);
        expect(lower1A.position.y, `BUG1A-FN ${deg}deg Lower1 collapses`).toBeLessThan(4.3);
        expect(Math.abs(res1A.last.poses.find((p) => p.id === 'Upper')!.position.y - 8.5), `BUG1A-FN ${deg}deg Upper stays intact`).toBeLessThan(0.1);

        // Part C: BUG1B-FN — vertical twin-hanger far cut (iter12_chal1 Defect 1B)
        const w1B = trackWorld();
        w1B.loadStage(
          makeStage(
            [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
              { id: 'P0_B', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
              { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
              { id: 'P1_B', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
              { id: 'Upper', shape: 'box', material: 'steel', position: rotPt(rad, 0, 8.5, 0), size: { x: 12.0, y: 1.0, z: 5.0 }, rotationY: rad },
              { id: 'P0_shelf', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.0, 0), size: { x: 2.0, y: 4.0, z: 1.2 }, rotationY: rad },
              { id: 'Hanger_L', shape: 'box', material: 'concrete', position: rotPt(rad, -2.5, 7.0, 0), size: { x: 1.0, y: 2.0, z: 1.0 }, rotationY: rad },
              { id: 'Hanger_R', shape: 'box', material: 'glass', position: rotPt(rad, 3.5, 7.0, 0), size: { x: 1.0, y: 2.0, z: 1.0 }, rotationY: rad },
              { id: 'Lower1', shape: 'beam', material: 'concrete', position: rotPt(rad, -0.5, 5.5, 0), size: { x: 11.0, y: 1.0, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest1B = stepMany(w1B, 60);
        expect(rest1B.fractures, `BUG1B-FN ${deg}deg rest`).toHaveLength(0);
        w1B.fireOrdnance('slug', rotPt(rad, 3.5, 7.0, 4.2), { x: -14 * s, y: 0.1, z: -14 * c });
        const res1B = stepMany(w1B, 360, rest1B.endTime);
        assertAllFinite(res1B.last);
        const lower1B = res1B.last.poses.find((p) => p.id === 'Lower1')!;
        expect(lower1B.fractured, `BUG1B-FN ${deg}deg Lower1 fractures`).toBe(true);
        expect(lower1B.position.y, `BUG1B-FN ${deg}deg Lower1 collapses`).toBeLessThan(4.3);
        expect(Math.abs(res1B.last.poses.find((p) => p.id === 'Upper')!.position.y - 8.5), `BUG1B-FN ${deg}deg Upper stays intact`).toBeLessThan(0.1);
      }
    });

    it('rejects back-of-pivot cosmetic glass partitions behind tipping edge Q_0 (A1_CRACK_LAT_1_MONOLITH, A3_HORIZ_SPANNED, BUG3-FP, BUG4-FP, BUG6-FP @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        // Part A: A1_CRACK_LAT_1_MONOLITH (iter12_rev2 Finding 1A)
        const wA1 = trackWorld();
        wA1.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 2, 0.5, 0), size: { x: 12, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: rotPt(rad, 2, 1.5, 0), size: { x: 10, y: 1, z: 4.4 }, rotationY: rad },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 3.75, -0.8), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 5.9, -0.8), size: { x: 6.4, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'WALL', shape: 'box', material: 'concrete', position: rotPt(rad, 1.6, 3.95, 1.0), size: { x: 4.8, y: 3.9, z: 0.8 }, rotationY: rad },
              { id: 'GLASS_TIE', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0, 5.7, 0.3), size: { x: 0.6, y: 0.4, z: 0.6 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const restA1 = stepMany(wA1, 60);
        expect(restA1.fractures, `A1_MONOLITH ${deg}deg rest`).toHaveLength(0);
        wA1.fireOrdnance('slug', rotPt(rad, 0, 8.2, 0.3), { x: 0, y: -12, z: 0 });
        const resA1 = stepMany(wA1, 240, restA1.endTime);
        assertAllFinite(resA1.last);
        expect(resA1.fractures.filter((f) => f.material === 'glass').length, `A1_MONOLITH ${deg}deg glass breaks`).toBeGreaterThan(0);
        expect(Math.abs(resA1.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 5.9), `A1_MONOLITH ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(resA1.fractures.filter((f) => f.material === 'concrete'), `A1_MONOLITH ${deg}deg zero concrete fractures`).toHaveLength(0);

        // Part B: A3_HORIZ_SPANNED (iter12_rev2 Finding 1B)
        const wA3 = trackWorld();
        wA3.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 1.2), size: { x: 4, y: 1, z: 3 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 3.6 }, rotationY: rad },
              { id: 'P1', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 2.75, 1.2), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -1.2), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 5.0, 4.9, 1.2), size: { x: 11.6, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'PARA_L', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 6.4, -1.2), size: { x: 0.8, y: 2.2, z: 0.8 }, rotationY: rad },
              { id: 'PARA_R', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 6.4, 1.2), size: { x: 0.8, y: 2.2, z: 0.8 }, rotationY: rad },
              { id: 'GLASS_TIE', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0, 7.1, 0), size: { x: 0.5, y: 0.6, z: 1.6 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const restA3 = stepMany(wA3, 60);
        expect(restA3.fractures, `A3_HORIZ_SPANNED ${deg}deg rest`).toHaveLength(0);
        wA3.fireOrdnance('slug', rotPt(rad, -3.0, 7.1, 0), { x: 12 * c, y: 0.05, z: -12 * s });
        const resA3 = stepMany(wA3, 240, restA3.endTime);
        assertAllFinite(resA3.last);
        expect(resA3.fractures.filter((f) => f.material === 'glass').length, `A3_HORIZ_SPANNED ${deg}deg glass breaks`).toBeGreaterThan(0);
        expect(Math.abs(resA3.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9), `A3_HORIZ_SPANNED ${deg}deg G_L intact`).toBeLessThan(0.1);
        expect(resA3.fractures.filter((f) => f.material === 'concrete'), `A3_HORIZ_SPANNED ${deg}deg zero concrete fractures`).toHaveLength(0);

        // Part C: BUG3-FP (RootGlassToBridge @ x = 0.0 & x = -0.4)
        for (const gx of [0.0, -0.4] as const) {
          const wB3 = trackWorld();
          wB3.loadStage(
            makeStage(
              [
                { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
                { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 1.2), size: { x: 4, y: 1, z: 3 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 3.6 }, rotationY: rad },
                { id: 'P1', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 2.75, 1.2), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -1.2), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 1.2), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'D2', shape: 'beam', material: 'concrete', position: rotPt(rad, 8.2, 4.9, 1.2), size: { x: 5.2, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'GLASS_ROOT', shape: 'glassPane', material: 'glass', position: rotPt(rad, gx, 5.05, 0), size: { x: 0.5, y: 0.5, z: 1.6 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const restB3 = stepMany(wB3, 60);
          expect(restB3.fractures, `BUG3-FP x=${gx} ${deg}deg rest`).toHaveLength(0);
          wB3.fireOrdnance('slug', rotPt(rad, gx - 2.6, 5.05, 0), { x: 10 * c, y: 0.05, z: -10 * s });
          const resB3 = stepMany(wB3, 240, restB3.endTime);
          assertAllFinite(resB3.last);
          expect(resB3.fractures.filter((f) => f.material === 'glass').length, `BUG3-FP x=${gx} ${deg}deg glass breaks`).toBeGreaterThan(0);
          expect(Math.abs(resB3.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9), `BUG3-FP x=${gx} ${deg}deg G_L intact`).toBeLessThan(0.1);
          expect(resB3.fractures.filter((f) => f.material === 'concrete'), `BUG3-FP x=${gx} ${deg}deg zero concrete fractures`).toHaveLength(0);
        }

        // Part D: BUG4-FP (CorbeledLat1)
        const wB4 = trackWorld();
        wB4.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 2, 0.5, 0), size: { x: 12, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PODIUM', shape: 'box', material: 'concrete', position: rotPt(rad, 2, 1.5, 0), size: { x: 10, y: 1, z: 4.4 }, rotationY: rad },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 3.75, -0.8), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 5.9, -0.8), size: { x: 6.4, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'WALL_1', shape: 'box', material: 'concrete', position: rotPt(rad, -0.3, 3.75, 1.0), size: { x: 1.0, y: 3.5, z: 0.8 }, rotationY: rad },
              { id: 'CAP_1', shape: 'box', material: 'concrete', position: rotPt(rad, 0.5, 5.9, 1.0), size: { x: 2.0, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'WALL_2', shape: 'box', material: 'concrete', position: rotPt(rad, 2.3, 4.15, 1.0), size: { x: 1.6, y: 4.3, z: 0.8 }, rotationY: rad },
              { id: 'WALL_3', shape: 'box', material: 'concrete', position: rotPt(rad, 3.9, 4.15, 1.0), size: { x: 1.6, y: 4.3, z: 0.8 }, rotationY: rad },
              { id: 'GLASS_TIE', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0, 5.9, 0.3), size: { x: 0.6, y: 0.6, z: 0.6 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const restB4 = stepMany(wB4, 60);
        expect(restB4.fractures, `BUG4-FP ${deg}deg rest`).toHaveLength(0);
        wB4.fireOrdnance('slug', rotPt(rad, -2.5, 5.9, 0.3), { x: 10 * c, y: 0.05, z: -10 * s });
        const resB4 = stepMany(wB4, 240, restB4.endTime);
        assertAllFinite(resB4.last);
        expect(resB4.fractures.filter((f) => f.material === 'glass').length, `BUG4-FP ${deg}deg glass breaks`).toBeGreaterThan(0);
        expect(Math.abs(resB4.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 5.9), `BUG4-FP ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        expect(resB4.fractures.filter((f) => f.material === 'concrete'), `BUG4-FP ${deg}deg zero concrete fractures`).toHaveLength(0);

        // Part E: BUG6-FP (StaggerRoot @ dx = 2.0, 2.5)
        for (const dx of [2.0, 2.5] as const) {
          const wB6 = trackWorld();
          wB6.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, -1.6), size: { x: 4, y: 1, z: 2 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, dx, 0.5, 1.6), size: { x: 4, y: 1, z: 2 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P_L', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, -1.6), size: { x: 1.6, y: 3.5, z: 1.2 }, rotationY: rad },
                { id: 'P_R', shape: 'box', material: 'concrete', position: rotPt(rad, dx, 2.75, 1.6), size: { x: 1.6, y: 3.5, z: 1.2 }, rotationY: rad },
                { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -1.6), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 1.6), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'GLASS_X', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0.0, 5.05, 0), size: { x: 0.5, y: 0.5, z: 2.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const restB6 = stepMany(wB6, 60);
          expect(restB6.fractures, `BUG6-FP dx=${dx} ${deg}deg rest`).toHaveLength(0);
          // Fire along -X (away from P_R at x=+dx) so shattered GLASS_X debris clears P_R cleanly
          wB6.fireOrdnance('slug', rotPt(rad, 1.5, 5.05, 0), { x: -10 * c, y: 0.05, z: 10 * s });
          const resB6 = stepMany(wB6, 240, restB6.endTime);
          assertAllFinite(resB6.last);
          expect(resB6.fractures.filter((f) => f.material === 'glass').length, `BUG6-FP dx=${dx} ${deg}deg glass breaks`).toBeGreaterThan(0);
          expect(Math.abs(resB6.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9), `BUG6-FP dx=${dx} ${deg}deg G_L intact`).toBeLessThan(0.1);
          expect(Math.abs(resB6.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9), `BUG6-FP dx=${dx} ${deg}deg G_R intact`).toBeLessThan(0.1);
          expect(resB6.fractures.filter((f) => f.material === 'concrete'), `BUG6-FP dx=${dx} ${deg}deg zero concrete fractures`).toHaveLength(0);
        }
      }
    });

    it('forbids upward vertical climbing out of initially self-overhanging grounded nodes into rooftop skywalks (B1_HORIZ_WITH_SKY & BUG5-FP @ x=0.2, 3.5, 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        // Part A: B1_HORIZ_WITH_SKY (iter12_rev2 Finding 2)
        const wB1 = trackWorld();
        wB1.loadStage(
          makeStage(
            [
              { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
              { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 1.2), size: { x: 4, y: 1, z: 3 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 3.6 }, rotationY: rad },
              { id: 'P1', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 3.15, 1.2), size: { x: 1.6, y: 4.3, z: 1.6 }, rotationY: rad },
              { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -1.2), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 1.2), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'PARA_L', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 6.4, -1.2), size: { x: 0.8, y: 2.2, z: 0.8 }, rotationY: rad },
              { id: 'PARA_R', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 6.4, 1.2), size: { x: 0.8, y: 2.2, z: 0.8 }, rotationY: rad },
              { id: 'GLASS_TIE', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0, 7.1, 0), size: { x: 0.5, y: 0.6, z: 1.6 }, rotationY: rad },
              { id: 'ROOF_R', shape: 'box', material: 'concrete', position: rotPt(rad, 4.8, 5.7, 1.2), size: { x: 1.2, y: 0.8, z: 0.8 }, rotationY: rad },
              { id: 'SKY_BEAM', shape: 'beam', material: 'concrete', position: rotPt(rad, 7.6, 5.7, 1.2), size: { x: 4.4, y: 0.8, z: 0.8 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const restB1 = stepMany(wB1, 60);
        expect(restB1.fractures, `B1_HORIZ_WITH_SKY ${deg}deg rest`).toHaveLength(0);
        wB1.fireOrdnance('slug', rotPt(rad, -3.0, 7.1, 0), { x: 12 * c, y: 0.05, z: -12 * s });
        const resB1 = stepMany(wB1, 240, restB1.endTime);
        assertAllFinite(resB1.last);
        expect(resB1.fractures.filter((f) => f.material === 'glass').length, `B1_HORIZ_WITH_SKY ${deg}deg glass breaks`).toBeGreaterThan(0);
        expect(Math.abs(resB1.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9), `B1_HORIZ_WITH_SKY ${deg}deg G_L intact`).toBeLessThan(0.1);
        expect(Math.abs(resB1.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9), `B1_HORIZ_WITH_SKY ${deg}deg G_R intact`).toBeLessThan(0.1);
        expect(resB1.fractures.filter((f) => f.material === 'concrete'), `B1_HORIZ_WITH_SKY ${deg}deg zero concrete fractures`).toHaveLength(0);

        // Part B: BUG5-FP (UpwardOverhangRooftopBridge @ x = 0.2 and x = 3.5)
        for (const gx of [0.2, 3.5] as const) {
          const wB5 = trackWorld();
          wB5.loadStage(
            makeStage(
              [
                { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
                { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 1.2), size: { x: 4, y: 1, z: 3 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 3.6 }, rotationY: rad },
                { id: 'P1', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 3.55, 1.2), size: { x: 1.6, y: 5.1, z: 1.6 }, rotationY: rad },
                { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -1.2), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 1.2), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'PARA_L', shape: 'box', material: 'concrete', position: rotPt(rad, gx, 5.7, -1.2), size: { x: 0.8, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'PARA_R', shape: 'box', material: 'concrete', position: rotPt(rad, gx, 5.7, 1.2), size: { x: 0.8, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'GLASS_X', shape: 'glassPane', material: 'glass', position: rotPt(rad, gx, 5.7, 0), size: { x: 0.5, y: 0.6, z: 1.6 }, rotationY: rad },
                { id: 'POST_R', shape: 'box', material: 'concrete', position: rotPt(rad, 4.8, 5.7, 1.2), size: { x: 1.0, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'UP_SPAN', shape: 'beam', material: 'concrete', position: rotPt(rad, 7.6, 6.5, 1.2), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const restB5 = stepMany(wB5, 60);
          expect(restB5.fractures, `BUG5-FP x=${gx} ${deg}deg rest`).toHaveLength(0);
          wB5.fireOrdnance('slug', rotPt(rad, gx - 2.6, 5.7, 0), { x: 10 * c, y: 0.05, z: -10 * s });
          const resB5 = stepMany(wB5, 240, restB5.endTime);
          assertAllFinite(resB5.last);
          expect(resB5.fractures.filter((f) => f.material === 'glass').length, `BUG5-FP x=${gx} ${deg}deg glass breaks`).toBeGreaterThan(0);
          expect(Math.abs(resB5.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9), `BUG5-FP x=${gx} ${deg}deg G_L intact`).toBeLessThan(0.1);
          expect(Math.abs(resB5.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9), `BUG5-FP x=${gx} ${deg}deg G_R intact`).toBeLessThan(0.1);
          expect(resB5.fractures.filter((f) => f.material === 'concrete'), `BUG5-FP x=${gx} ${deg}deg zero concrete fractures`).toHaveLength(0);
        }
      }
    });

    it('collapses cantilevered observatory when mid-span buttress inside CoM is cleanly severed (BUG2-FN-CLEAN @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'F_SHARED', shape: 'box', material: 'concrete', position: rotPt(rad, 2, 0.5, 0), size: { x: 10, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'DECK', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 0), size: { x: 6.4, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'P1', shape: 'box', material: 'glass', position: rotPt(rad, 1.7, 3.15, 1.4), size: { x: 1.0, y: 4.3, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `BUG2-FN-CLEAN ${deg}deg rest`).toHaveLength(0);
        w.fireOrdnance('slug', rotPt(rad, -1.5, 3.15, 1.5), { x: 12 * c, y: 0.05, z: -12 * s });
        const res = stepMany(w, 360, rest.endTime);
        assertAllFinite(res.last);
        const deckPose = res.last.poses.find((p) => p.id === 'DECK')!;
        expect(deckPose.fractured, `BUG2-FN-CLEAN ${deg}deg DECK fractures off P0`).toBe(true);
        expect(deckPose.position.y, `BUG2-FN-CLEAN ${deg}deg DECK collapses`).toBeLessThan(3.8);
      }
    });

    it('attenuates 0-hop & 1-hop impact shockwaves by bond contact distance (BUG-1 & BUG-1B: 20m wharf pier/deck strikes & 3-story aqueduct on 16m dynamic podium)', () => {
      // Part A: 20m wharf pier strike on p0 across ALL 4 materials × {slug, resonance} for full 120 ticks
      // Far piers p1/p2/p3 (6–18.1m away) must remain completely intact (zero 0-hop or 1-hop tele-shatter)
      for (const cfg of [
        { mat: 'timber' as const, ord: 'slug' as const, vz: -42 },
        { mat: 'timber' as const, ord: 'resonance' as const, vz: -42 },
        { mat: 'limestone' as const, ord: 'slug' as const, vz: -42 },
        { mat: 'limestone' as const, ord: 'resonance' as const, vz: -42 },
        { mat: 'concrete' as const, ord: 'slug' as const, vz: -42 },
        { mat: 'concrete' as const, ord: 'resonance' as const, vz: -42 },
        { mat: 'steel' as const, ord: 'slug' as const, vz: -42 },
        { mat: 'steel' as const, ord: 'resonance' as const, vz: -42 },
      ]) {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f', shape: 'box', material: 'concrete', position: { x: 0, y: 0, z: 0 }, size: { x: 24, y: 2, z: 6 }, isStaticFoundation: true },
              { id: 'p0', shape: 'box', material: cfg.mat, position: { x: -9, y: 2.5, z: 0 }, size: { x: 1.2, y: 3.0, z: 1.2 } },
              { id: 'p1', shape: 'box', material: cfg.mat, position: { x: -3, y: 2.5, z: 0 }, size: { x: 1.2, y: 3.0, z: 1.2 } },
              { id: 'p2', shape: 'box', material: cfg.mat, position: { x: 3, y: 2.5, z: 0 }, size: { x: 1.2, y: 3.0, z: 1.2 } },
              { id: 'p3', shape: 'box', material: cfg.mat, position: { x: 9, y: 2.5, z: 0 }, size: { x: 1.2, y: 3.0, z: 1.2 } },
              { id: 'deck', shape: 'beam', material: cfg.mat, position: { x: 0, y: 4.5, z: 0 }, size: { x: 20.0, y: 1.0, z: 2.0 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, `Wharf20m ${cfg.mat} ${cfg.ord} rest`).toHaveLength(0);
        w.fireOrdnance(cfg.ord, { x: -9, y: 2.5, z: 8 }, { x: 0, y: 0.2, z: cfg.vz });
        const res = stepMany(w, 120, rest.endTime);
        assertAllFinite(res.last);
        const p0Pose = res.last.poses.find((p) => p.id === 'p0')!;
        const p1Pose = res.last.poses.find((p) => p.id === 'p1')!;
        const p2Pose = res.last.poses.find((p) => p.id === 'p2')!;
        const p3Pose = res.last.poses.find((p) => p.id === 'p3')!;
        const deckPose = res.last.poses.find((p) => p.id === 'deck')!;
        expect(p0Pose.fractured, `Wharf20m ${cfg.mat} ${cfg.ord} struck pier p0 fractures`).toBe(true);
        expect(p1Pose.fractured, `Wharf20m ${cfg.mat} ${cfg.ord} pier p1 (6.0m away) stays unfractured`).toBe(false);
        expect(p2Pose.fractured, `Wharf20m ${cfg.mat} ${cfg.ord} pier p2 (12.0m away) stays unfractured`).toBe(false);
        expect(p3Pose.fractured, `Wharf20m ${cfg.mat} ${cfg.ord} far pier p3 (18.1m away) stays unfractured`).toBe(false);
        expect(Math.abs(deckPose.position.y - 4.5), `Wharf20m ${cfg.mat} ${cfg.ord} deck stays supported on p1..p3`).toBeLessThan(0.15);
      }

      // Direct concrete/slug deck hit at x = -9: 0-hop attenuation keeps p1/p2/p3 intact for full 120 ticks
      {
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f', shape: 'box', material: 'concrete', position: { x: 0, y: 0, z: 0 }, size: { x: 24, y: 2, z: 6 }, isStaticFoundation: true },
              { id: 'p0', shape: 'box', material: 'concrete', position: { x: -9, y: 2.5, z: 0 }, size: { x: 1.2, y: 3.0, z: 1.2 } },
              { id: 'p1', shape: 'box', material: 'concrete', position: { x: -3, y: 2.5, z: 0 }, size: { x: 1.2, y: 3.0, z: 1.2 } },
              { id: 'p2', shape: 'box', material: 'concrete', position: { x: 3, y: 2.5, z: 0 }, size: { x: 1.2, y: 3.0, z: 1.2 } },
              { id: 'p3', shape: 'box', material: 'concrete', position: { x: 9, y: 2.5, z: 0 }, size: { x: 1.2, y: 3.0, z: 1.2 } },
              { id: 'deck', shape: 'beam', material: 'concrete', position: { x: 0, y: 4.5, z: 0 }, size: { x: 20.0, y: 1.0, z: 2.0 } },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const rest = stepMany(w, 60);
        expect(rest.fractures, 'Wharf20m concrete direct deck rest').toHaveLength(0);
        w.fireOrdnance('slug', { x: -9, y: 4.5, z: 8 }, { x: 0, y: 0.2, z: -42 });
        const res = stepMany(w, 120, rest.endTime);
        assertAllFinite(res.last);
        expect(res.last.poses.find((p) => p.id === 'p0')!.fractured, 'Wharf20m direct deck hit breaks p0--deck').toBe(true);
        expect(res.last.poses.find((p) => p.id === 'p1')!.fractured, 'Wharf20m direct deck hit keeps p1 intact').toBe(false);
        expect(res.last.poses.find((p) => p.id === 'p2')!.fractured, 'Wharf20m direct deck hit keeps p2 intact').toBe(false);
        expect(res.last.poses.find((p) => p.id === 'p3')!.fractured, 'Wharf20m direct deck hit keeps p3 intact').toBe(false);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'deck')!.position.y - 4.5), 'Wharf20m direct deck hit keeps deck standing').toBeLessThan(0.15);
      }

      // Part B: 17-block 3-story concrete aqueduct on 16m shared dynamic podium across 42/26 m/s,
      // 0/45 deg, limestone pR1, and resonance — blasting pR1 must NEVER 0-hop tele-shatter
      // f -- pod, pod -- pM1, or pod -- pL1 during the pR1 impact/scrape phase (ticks 1..20,
      // closing Wave 13 tick-17 tele-shatter) and must collapse dR1..dR3 cleanly
      for (const cfg of [
        { deg: 0, speed: 42, pR1Mat: 'concrete' as const, ord: 'slug' as const, expectRightCollapse: true },
        { deg: 45, speed: 42, pR1Mat: 'concrete' as const, ord: 'slug' as const, expectRightCollapse: true },
        { deg: 0, speed: 26, pR1Mat: 'concrete' as const, ord: 'slug' as const, expectRightCollapse: true },
        { deg: 0, speed: 26, pR1Mat: 'limestone' as const, ord: 'slug' as const, expectRightCollapse: true },
        { deg: 0, speed: 42, pR1Mat: 'concrete' as const, ord: 'resonance' as const, expectRightCollapse: false },
      ]) {
        const rad = (cfg.deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0, 0), size: { x: 24, y: 2, z: 24 }, rotationY: rad, isStaticFoundation: true },
              { id: 'pod', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 1.5, 0), size: { x: 16, y: 1, z: 2 }, rotationY: rad },
              // Story 1 piers & decks (y: piers 2..5, decks 5..5.8)
              { id: 'pL1', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.5, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pM1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 3.5, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pR1', shape: 'box', material: cfg.pR1Mat, position: rotPt(rad, 5, 3.5, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'dL1', shape: 'beam', material: 'concrete', position: rotPt(rad, -2.75, 5.4, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
              { id: 'dR1', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.75, 5.4, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
              // Story 2 piers & decks (y: piers 5.8..8.8, decks 8.8..9.6)
              { id: 'pL2', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 7.3, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pM2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.3, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pR2', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 7.3, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'dL2', shape: 'beam', material: 'concrete', position: rotPt(rad, -2.75, 9.2, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
              { id: 'dR2', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.75, 9.2, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
              // Story 3 piers & decks (y: piers 9.6..12.6, decks 12.6..13.4)
              { id: 'pL3', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 11.1, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pM3', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 11.1, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pR3', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 11.1, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'dL3', shape: 'beam', material: 'concrete', position: rotPt(rad, -2.75, 13.0, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
              { id: 'dR3', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.75, 13.0, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const tag = `Aqueduct16m ${cfg.pR1Mat} ${cfg.speed}m/s ${cfg.ord} ${cfg.deg}deg`;
        const rest = stepMany(w, 60);
        expect(rest.fractures, `${tag} rest`).toHaveLength(0);
        w.fireOrdnance(cfg.ord, rotPt(rad, 5, 3.5, 7), { x: -cfg.speed * s, y: 0.2, z: -cfg.speed * c });
        const afterScrape = stepMany(w, 20, rest.endTime);
        assertAllFinite(afterScrape.last);

        // Zero 0-hop scrape tele-shatter on f -- pod, pod -- pM1, or pod -- pL1 through tick 20
        const scrapePodBaseOrLeft = afterScrape.fractures.filter((f) => {
          const localX = f.position.x * c - f.position.z * s;
          return localX < 0.25 && f.position.y < 2.5;
        });
        expect(scrapePodBaseOrLeft, `${tag} tick-20 zero f--pod / pod--pM1 / pod--pL1 scrape tele-shatter`).toHaveLength(0);
        expect(afterScrape.last.poses.find((p) => p.id === 'pR1')!.fractured, `${tag} struck pier pR1 fractures`).toBe(true);
        expect(afterScrape.last.poses.find((p) => p.id === 'pL1')!.fractured, `${tag} far pier pL1 stays unfractured at tick 20`).toBe(false);

        const res = stepMany(w, 280, afterScrape.endTime);
        assertAllFinite(res.last);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'pod')!.position.y - 1.5), `${tag} podium stays seated on f`).toBeLessThan(0.1);
        if (cfg.expectRightCollapse) {
          expect(res.last.poses.find((p) => p.id === 'dR1')!.position.y, `${tag} dR1 collapses`).toBeLessThan(3.5);
          expect(res.last.poses.find((p) => p.id === 'dR2')!.position.y, `${tag} dR2 collapses`).toBeLessThan(5.0);
          expect(res.last.poses.find((p) => p.id === 'dR3')!.position.y, `${tag} dR3 collapses`).toBeLessThan(6.0);
        } else {
          // Resonance case: entire 300-tick run preserves f--pod, pod--pM1, pod--pL1, and dL3 intact
          const allPodBaseOrLeft = [...afterScrape.fractures, ...res.fractures].filter((f) => {
            const localX = f.position.x * c - f.position.z * s;
            return localX < 0.25 && f.position.y < 2.5;
          });
          expect(allPodBaseOrLeft, `${tag} tick-300 zero f--pod / pod--pM1 / pod--pL1 fractures`).toHaveLength(0);
          expect(res.last.poses.find((p) => p.id === 'dL3')!.position.y, `${tag} tick-300 dL3 stays intact`).toBeGreaterThan(12.6);
        }
      }

      // Part C: Twin-wing 3-story concrete aqueduct on 16m shared dynamic podium (independent left/right
      // central piers so collapsing right wing doesn't physically hammer shared pM2/pM3 at 0.25m):
      // full 300-tick run keeps pod -- pML1, pod -- pL1, and untouched 3-story left wing dL3 > 12.6m intact
      for (const cfg of [
        { deg: 0, speed: 42 },
        { deg: 45, speed: 42 },
        { deg: 0, speed: 26 },
      ]) {
        const rad = (cfg.deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const w = trackWorld();
        w.loadStage(
          makeStage(
            [
              { id: 'f', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0, 0), size: { x: 24, y: 2, z: 24 }, rotationY: rad, isStaticFoundation: true },
              { id: 'pod', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 1.5, 0), size: { x: 16, y: 1, z: 2 }, rotationY: rad },
              { id: 'pL1', shape: 'box', material: 'concrete', position: rotPt(rad, -6, 3.5, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pML1', shape: 'box', material: 'concrete', position: rotPt(rad, -1.5, 3.5, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'dL1', shape: 'beam', material: 'concrete', position: rotPt(rad, -3.75, 5.4, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
              { id: 'pL2', shape: 'box', material: 'concrete', position: rotPt(rad, -6, 7.3, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pML2', shape: 'box', material: 'concrete', position: rotPt(rad, -1.5, 7.3, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'dL2', shape: 'beam', material: 'concrete', position: rotPt(rad, -3.75, 9.2, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
              { id: 'pL3', shape: 'box', material: 'concrete', position: rotPt(rad, -6, 11.1, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pML3', shape: 'box', material: 'concrete', position: rotPt(rad, -1.5, 11.1, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'dL3', shape: 'beam', material: 'concrete', position: rotPt(rad, -3.75, 13.0, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
              { id: 'pMR1', shape: 'box', material: 'concrete', position: rotPt(rad, 1.5, 3.5, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pR1', shape: 'box', material: 'concrete', position: rotPt(rad, 6, 3.5, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'dR1', shape: 'beam', material: 'concrete', position: rotPt(rad, 3.75, 5.4, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
              { id: 'pMR2', shape: 'box', material: 'concrete', position: rotPt(rad, 1.5, 7.3, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pR2', shape: 'box', material: 'concrete', position: rotPt(rad, 6, 7.3, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'dR2', shape: 'beam', material: 'concrete', position: rotPt(rad, 3.75, 9.2, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
              { id: 'pMR3', shape: 'box', material: 'concrete', position: rotPt(rad, 1.5, 11.1, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'pR3', shape: 'box', material: 'concrete', position: rotPt(rad, 6, 11.1, 0), size: { x: 1, y: 3, z: 1 }, rotationY: rad },
              { id: 'dR3', shape: 'beam', material: 'concrete', position: rotPt(rad, 3.75, 13.0, 0), size: { x: 5.5, y: 0.8, z: 1.2 }, rotationY: rad },
            ],
            { foundationHeight: 1.0 },
          ),
        );
        const tag = `AqueductTwinWing16m ${cfg.speed}m/s ${cfg.deg}deg`;
        const rest = stepMany(w, 60);
        expect(rest.fractures, `${tag} rest`).toHaveLength(0);
        w.fireOrdnance('slug', rotPt(rad, 6, 3.5, 7), { x: -cfg.speed * s, y: 0.2, z: -cfg.speed * c });
        const afterScrape = stepMany(w, 20, rest.endTime);
        assertAllFinite(afterScrape.last);
        const scrapeBaseOrLeft = afterScrape.fractures.filter((f) => {
          const localX = f.position.x * c - f.position.z * s;
          return localX < 0.25 && f.position.y < 2.5;
        });
        expect(scrapeBaseOrLeft, `${tag} tick-20 zero f--pod / pod--pML1 / pod--pL1 tele-shatter`).toHaveLength(0);
        expect(afterScrape.last.poses.find((p) => p.id === 'pML1')!.fractured, `${tag} pML1 unfractured after scrape`).toBe(false);
        expect(afterScrape.last.poses.find((p) => p.id === 'pL1')!.fractured, `${tag} pL1 unfractured after scrape`).toBe(false);

        const res = stepMany(w, 280, afterScrape.endTime);
        assertAllFinite(res.last);
        expect(res.last.poses.find((p) => p.id === 'pL1')!.fractured, `${tag} pL1 stays unfractured at tick 300`).toBe(false);
        expect(Math.abs(res.last.poses.find((p) => p.id === 'pod')!.position.y - 1.5), `${tag} podium stays seated at tick 300`).toBeLessThan(0.1);
        expect(res.last.poses.find((p) => p.id === 'dL3')!.position.y, `${tag} untouched left wing dL3 stays intact at tick 300`).toBeGreaterThan(12.6);
        expect(res.last.poses.find((p) => p.id === 'dR1')!.position.y, `${tag} right wing dR1 collapses`).toBeLessThan(4.0);
        expect(res.last.poses.find((p) => p.id === 'dR3')!.position.y, `${tag} right wing dR3 collapses`).toBeLessThan(5.0);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 33. Iteration 14 Regression Suite — Multi-Segment Vertical Tension-Hanger
  //     Chains, 2-Story Independent-Pier Lower-Deck Cantilevers & Free-Body
  //     Broken-Bond Leverage Gate (Wave 13)
  // -------------------------------------------------------------------------
  describe('33. Multi-Segment Vertical Hangers, 2-Story Independent-Pier Cantilevers & Broken-Bond Leverage Gate', () => {
    const rotPt = (rad: number, x: number, y: number, z: number) => ({
      x: x * Math.cos(rad) + z * Math.sin(rad),
      y,
      z: -x * Math.sin(rad) + z * Math.cos(rad),
    });

    it('climbs multi-segment vertical tension-hanger chains when Upper is outside B(S) (SINGLE_HANGER_2SEG & BUG_13_1_VHANGER2_NO_HL @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        // Part A: SINGLE_HANGER_2SEG (iter13_rev2 F1 — 11m girder on 2-segment vertical hanger)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P0_B', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P1_B', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'Upper', shape: 'box', material: 'steel', position: rotPt(rad, 0, 8.5, 0), size: { x: 12.0, y: 1.0, z: 5.0 }, rotationY: rad },
                { id: 'P0_shelf', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.0, 0), size: { x: 2.0, y: 4.0, z: 1.2 }, rotationY: rad },
                { id: 'Lower1', shape: 'beam', material: 'concrete', position: rotPt(rad, -0.5, 5.5, 0), size: { x: 11.0, y: 1.0, z: 1.2 }, rotationY: rad },
                { id: 'Hanger_R_bot', shape: 'box', material: 'glass', position: rotPt(rad, 3.5, 6.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
                { id: 'Hanger_R_top', shape: 'box', material: 'concrete', position: rotPt(rad, 3.5, 7.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `SINGLE_HANGER_2SEG ${deg}deg rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 3.5, 6.5, 3.5), { x: -12 * s, y: 0.05, z: -12 * c });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const lower1 = res.last.poses.find((p) => p.id === 'Lower1')!;
          expect(lower1.fractured, `SINGLE_HANGER_2SEG ${deg}deg Lower1 fractures`).toBe(true);
          expect(lower1.position.y, `SINGLE_HANGER_2SEG ${deg}deg Lower1 collapses`).toBeLessThan(4.3);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'Upper')!.position.y - 8.5), `SINGLE_HANGER_2SEG ${deg}deg Upper intact`).toBeLessThan(0.1);
        }

        // Part B: BUG_13_1_VHANGER2_NO_HL (iter13_chal1 D1 — 8m girder on 2-segment vertical hanger, shoot HR_bot)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P0_B', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P1_B', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'Upper', shape: 'box', material: 'steel', position: rotPt(rad, 0, 8.5, 0), size: { x: 12.0, y: 1.0, z: 5.0 }, rotationY: rad },
                { id: 'P0_shelf', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.0, 0), size: { x: 2.0, y: 4.0, z: 1.2 }, rotationY: rad },
                { id: 'Lower1', shape: 'beam', material: 'concrete', position: rotPt(rad, -2.0, 5.5, 0), size: { x: 8.0, y: 1.0, z: 1.2 }, rotationY: rad },
                { id: 'HR_bot', shape: 'box', material: 'glass', position: rotPt(rad, 1.5, 6.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
                { id: 'HR_top', shape: 'box', material: 'concrete', position: rotPt(rad, 1.5, 7.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `BUG_13_1 ${deg}deg rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 1.5, 6.5, 3.5), { x: -10 * s, y: 0.05, z: -10 * c });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const lower1 = res.last.poses.find((p) => p.id === 'Lower1')!;
          expect(lower1.fractured, `BUG_13_1 ${deg}deg Lower1 fractures`).toBe(true);
          expect(lower1.position.y, `BUG_13_1 ${deg}deg Lower1 collapses`).toBeLessThan(3.5);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'Upper')!.position.y - 8.5), `BUG_13_1 ${deg}deg Upper intact`).toBeLessThan(0.1);
        }
      }
    });

    it('shears 2-story lower-deck cantilevers masked by an independent-pier upper bridge (BUG_13_2_2STORY_INDEP_PRTALL 11.6m & 6.4m @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        for (const variant of [
          { label: '11.6m', prX: 10.0, deckX: 5.0, deckW: 11.6, shotX: 6.5, plW: 1.6, expectPlunge: true },
          { label: '6.4m', prX: 4.8, deckX: 2.4, deckW: 6.4, shotX: 1.8, plW: 1.6, expectPlunge: false },
          { label: '6.4m-narrowPier', prX: 4.8, deckX: 2.4, deckW: 6.4, shotX: 1.8, plW: 0.9, expectPlunge: true },
        ] as const) {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, variant.prX, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: variant.plW, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, variant.prX, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
                { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, variant.deckX, 4.9, 0), size: { x: variant.deckW, y: 0.8, z: 1.6 }, rotationY: rad },
                { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: variant.plW, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'PR_Tall', shape: 'box', material: 'concrete', position: rotPt(rad, variant.prX, 4.9, 1.8), size: { x: 1.6, y: 7.8, z: 1.6 }, rotationY: rad },
                { id: 'UpperDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, variant.deckX, 9.2, 0.9), size: { x: variant.deckW, y: 0.8, z: 3.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `BUG_13_2 ${variant.label} ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, variant.shotX, 2.75, 0), { x: 42 * c, y: 0.2, z: -42 * s });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          expect(res.last.poses.find((p) => p.id === 'PR1')!.position.y, `${tag} PR1 blasted away`).toBeLessThan(0);
          const lowerDeck = res.last.poses.find((p) => p.id === 'LowerDeck')!;
          const pl1 = res.last.poses.find((p) => p.id === 'PL1')!;
          const pl2 = res.last.poses.find((p) => p.id === 'PL2')!;
          // Both PL1 <-> LowerDeck AND LowerDeck <-> PL2 must shear cleanly via Pass 3 mode 0
          expect(lowerDeck.fractured, `${tag} LowerDeck shears`).toBe(true);
          expect(pl1.fractured, `${tag} PL1 <-> LowerDeck shears cleanly`).toBe(true);
          expect(pl2.fractured, `${tag} LowerDeck <-> PL2 shears cleanly`).toBe(true);
          if (variant.expectPlunge) {
            expect(lowerDeck.position.y, `${tag} LowerDeck plunges without levitating`).toBeLessThan(3.8);
          }
        }
      }
    });

    it('blocks near-fulcrum broken-bond lever-arm teleportation (BUG_13_3A, BUG_13_3B, BUG_13_3C @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        // Part A: BUG_13_3A (A1_MONOLITH @ gx = 0.92, +0.12m past Q_0 = 0.80)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 2, 0.5, 0), size: { x: 12, y: 1, z: 5 }, rotationY: rad, isStaticFoundation: true },
                { id: 'PODIUM', shape: 'box', material: 'concrete', position: rotPt(rad, 2, 1.5, 0), size: { x: 10, y: 1, z: 4.4 }, rotationY: rad },
                { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 3.75, -0.8), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'TERRACE', shape: 'box', material: 'concrete', position: rotPt(rad, 2.4, 5.9, -0.8), size: { x: 6.4, y: 0.8, z: 1.6 }, rotationY: rad },
                { id: 'WALL', shape: 'box', material: 'concrete', position: rotPt(rad, 1.6, 3.95, 1.0), size: { x: 4.8, y: 3.9, z: 0.8 }, rotationY: rad },
                { id: 'GLASS_TIE', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0.92, 5.7, 0.3), size: { x: 0.6, y: 0.4, z: 0.6 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `BUG_13_3A ${deg}deg rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, -1.5, 5.7, 0.3), { x: 10 * c, y: 0.05, z: -10 * s });
          const res = stepMany(w, 240, rest.endTime);
          assertAllFinite(res.last);
          expect(res.fractures.filter((f) => f.material === 'glass').length, `BUG_13_3A ${deg}deg glass breaks`).toBeGreaterThan(0);
          expect(res.fractures.filter((f) => f.material === 'concrete'), `BUG_13_3A ${deg}deg zero concrete fractures`).toHaveLength(0);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 5.9), `BUG_13_3A ${deg}deg TERRACE intact`).toBeLessThan(0.1);
        }

        // Part B: BUG_13_3B (STAGGER @ dx = 1.7, gx = 1.0, +0.20m past Q_0 = 0.80)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, -1.6), size: { x: 4, y: 1, z: 2 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 1.7, 0.5, 1.6), size: { x: 4, y: 1, z: 2 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P_L', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, -1.6), size: { x: 1.6, y: 3.5, z: 1.2 }, rotationY: rad },
                { id: 'P_R', shape: 'box', material: 'concrete', position: rotPt(rad, 1.7, 2.75, 1.6), size: { x: 1.6, y: 3.5, z: 1.2 }, rotationY: rad },
                { id: 'G_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, -1.6), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'G_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 1.6), size: { x: 6.4, y: 0.8, z: 0.8 }, rotationY: rad },
                { id: 'GLASS_X', shape: 'glassPane', material: 'glass', position: rotPt(rad, 1.0, 5.05, 0), size: { x: 0.5, y: 0.5, z: 2.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `BUG_13_3B ${deg}deg rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, -1.5, 5.05, 0), { x: 10 * c, y: 0.05, z: -10 * s });
          const res = stepMany(w, 240, rest.endTime);
          assertAllFinite(res.last);
          expect(res.fractures.filter((f) => f.material === 'glass').length, `BUG_13_3B ${deg}deg glass breaks`).toBeGreaterThan(0);
          expect(res.fractures.filter((f) => f.material === 'concrete'), `BUG_13_3B ${deg}deg zero concrete fractures`).toHaveLength(0);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'G_L')!.position.y - 4.9), `BUG_13_3B ${deg}deg G_L intact`).toBeLessThan(0.1);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'G_R')!.position.y - 4.9), `BUG_13_3B ${deg}deg G_R intact`).toBeLessThan(0.1);
        }

        // Part C: BUG_13_3C (WIDE_ROOT_WIN w = 2.0 & w = 1.6 control @ x = 0.0 under 4-pier balanced steel Upper)
        for (const rw of [2.0, 1.6] as const) {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'f0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 9 }, rotationY: rad, isStaticFoundation: true },
                { id: 'f1', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 9 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 4.5, -3.0), size: { x: 1.6, y: 7.0, z: 1.2 }, rotationY: rad },
                { id: 'P0_B', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 4.5, 3.0), size: { x: 1.6, y: 7.0, z: 1.2 }, rotationY: rad },
                { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 4.5, -3.0), size: { x: 1.6, y: 7.0, z: 1.2 }, rotationY: rad },
                { id: 'P1_B', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 4.5, 3.0), size: { x: 1.6, y: 7.0, z: 1.2 }, rotationY: rad },
                { id: 'Upper', shape: 'box', material: 'steel', position: rotPt(rad, 5.0, 8.5, 0), size: { x: 12.0, y: 1.0, z: 7.2 }, rotationY: rad },
                { id: 'P0', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'TERRACE', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.4, 4.9, 0), size: { x: 6.4, y: 0.8, z: 1.6 }, rotationY: rad },
                { id: 'ROOT_WIN', shape: 'glassPane', material: 'glass', position: rotPt(rad, 0.0, 6.65, 0), size: { x: rw, y: 2.66, z: 0.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const rest = stepMany(w, 60);
          expect(rest.fractures, `BUG_13_3C w=${rw} ${deg}deg rest`).toHaveLength(0);
          // Centered horizontal tap at ROOT_WIN mid-height (y = 6.65)
          w.fireOrdnance('slug', rotPt(rad, 2.2, 6.72, 0), { x: -6 * c, y: 0.7, z: 6 * s });
          const res = stepMany(w, 240, rest.endTime);
          assertAllFinite(res.last);
          expect(res.fractures.filter((f) => f.material === 'glass').length, `BUG_13_3C w=${rw} ${deg}deg glass breaks`).toBeGreaterThan(0);
          expect(res.fractures.filter((f) => f.material === 'concrete'), `BUG_13_3C w=${rw} ${deg}deg zero concrete fractures`).toHaveLength(0);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'TERRACE')!.position.y - 4.9), `BUG_13_3C w=${rw} ${deg}deg TERRACE intact`).toBeLessThan(0.1);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'Upper')!.position.y - 8.5), `BUG_13_3C w=${rw} ${deg}deg Upper intact`).toBeLessThan(0.1);
        }
      }
    });

    it('reaches independent upper support across split upper bridges, lateral abutments, and overhanging upper corbels (S2_2SEG_UPPER, S2_LATERAL_ABUT_UPPER, ATK14_A2_UPPER_CORBEL @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        // Part A: S2_2SEG_UPPER / ATK14_A1_SPLIT_UPPER (11.6m & 6.4m-narrow)
        for (const variant of [
          { label: '11.6m', prX: 10.0, deckX: 5.0, deckW: 11.6, plW: 1.6, shotX: 6.5, upLX: 2.1, upRX: 7.9, upSegW: 5.8 },
          { label: '6.4m-narrow', prX: 4.8, deckX: 2.4, deckW: 6.4, plW: 0.9, shotX: 1.8, upLX: 0.8, upRX: 4.0, upSegW: 3.2 },
        ] as const) {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, variant.prX, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: variant.plW, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, variant.prX, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
                { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, variant.deckX, 4.9, 0), size: { x: variant.deckW, y: 0.8, z: 1.6 }, rotationY: rad },
                { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: variant.plW, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'PR_Tall', shape: 'box', material: 'concrete', position: rotPt(rad, variant.prX, 4.9, 1.8), size: { x: 1.6, y: 7.8, z: 1.6 }, rotationY: rad },
                { id: 'UpperDeck_L', shape: 'beam', material: 'concrete', position: rotPt(rad, variant.upLX, 9.2, 0.9), size: { x: variant.upSegW, y: 0.8, z: 3.4 }, rotationY: rad },
                { id: 'UpperDeck_R', shape: 'beam', material: 'concrete', position: rotPt(rad, variant.upRX, 9.2, 0.9), size: { x: variant.upSegW, y: 0.8, z: 3.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `S2_2SEG_UPPER ${variant.label} ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, variant.shotX, 2.75, 0), { x: 42 * c, y: 0.2, z: -42 * s });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          expect(res.last.poses.find((p) => p.id === 'PR1')!.position.y, `${tag} PR1 blasted away`).toBeLessThan(0);
          const lowerDeck = res.last.poses.find((p) => p.id === 'LowerDeck')!;
          expect(lowerDeck.fractured, `${tag} LowerDeck shears`).toBe(true);
          expect(res.last.poses.find((p) => p.id === 'PL1')!.fractured, `${tag} PL1 <-> LowerDeck shears`).toBe(true);
          expect(res.last.poses.find((p) => p.id === 'PL2')!.fractured, `${tag} LowerDeck <-> PL2 shears`).toBe(true);
          expect(lowerDeck.position.y, `${tag} LowerDeck plunges without levitating`).toBeLessThan(3.8);
        }

        // Part B: S2_LATERAL_ABUT_UPPER (upper deck laterally anchored to grounded abutment pylon PR_Abut)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10.5, 0.5, 0), size: { x: 6, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 9.6, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
                { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.8, 4.9, 0), size: { x: 11.2, y: 0.8, z: 1.6 }, rotationY: rad },
                { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'PR_Abut', shape: 'box', material: 'concrete', position: rotPt(rad, 11.4, 5.5, 1.8), size: { x: 2.0, y: 9.0, z: 1.6 }, rotationY: rad },
                { id: 'UpperDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.8, 9.2, 0.9), size: { x: 11.2, y: 0.8, z: 3.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `S2_LATERAL_ABUT_UPPER ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 6.2, 2.75, 0), { x: 42 * c, y: 0.2, z: -42 * s });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const pr1 = res.last.poses.find((p) => p.id === 'PR1')!;
          const pr1Init = rotPt(rad, 9.6, 2.75, 0);
          expect(pr1.fractured, `${tag} PR1 fractured`).toBe(true);
          expect(
            Math.hypot(pr1.position.x - pr1Init.x, pr1.position.z - pr1Init.z),
            `${tag} PR1 displaced out from under LowerDeck`,
          ).toBeGreaterThan(1.0);
          const lowerDeck = res.last.poses.find((p) => p.id === 'LowerDeck')!;
          expect(lowerDeck.fractured, `${tag} LowerDeck shears`).toBe(true);
          expect(res.last.poses.find((p) => p.id === 'PL1')!.fractured, `${tag} PL1 <-> LowerDeck shears`).toBe(true);
          expect(res.last.poses.find((p) => p.id === 'PL2')!.fractured, `${tag} LowerDeck <-> PL2 shears`).toBe(true);
          expect(lowerDeck.position.y, `${tag} LowerDeck plunges without levitating`).toBeLessThan(3.8);
        }

        // Part C: ATK14_A2_UPPER_CORBEL (upper deck resting on overhanging Corbel_R atop PR_Tall)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 10, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
                { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 5.0, 4.9, 0), size: { x: 11.6, y: 0.8, z: 1.6 }, rotationY: rad },
                { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'PR_Tall', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.6 }, rotationY: rad },
                { id: 'Corbel_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 8.8, 8.4, 1.8), size: { x: 4.0, y: 0.8, z: 1.6 }, rotationY: rad },
                { id: 'UpperDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.6, 9.2, 0.9), size: { x: 10.8, y: 0.8, z: 3.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `ATK14_A2_UPPER_CORBEL ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 6.5, 2.75, 0), { x: 42 * c, y: 0.2, z: -42 * s });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          expect(res.last.poses.find((p) => p.id === 'PR1')!.position.y, `${tag} PR1 blasted away`).toBeLessThan(0);
          const lowerDeck = res.last.poses.find((p) => p.id === 'LowerDeck')!;
          expect(lowerDeck.fractured, `${tag} LowerDeck shears`).toBe(true);
          expect(res.last.poses.find((p) => p.id === 'PL1')!.fractured, `${tag} PL1 <-> LowerDeck shears`).toBe(true);
          expect(res.last.poses.find((p) => p.id === 'PL2')!.fractured, `${tag} LowerDeck <-> PL2 shears`).toBe(true);
          expect(lowerDeck.position.y, `${tag} LowerDeck plunges without levitating`).toBeLessThan(3.8);
        }

        // Part D: Balanced 2-segment upper + intact far hanger FP control (shooting mid-span glass prop keeps LowerDeck intact)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fM', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 0), size: { x: 3, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'P_mid', shape: 'box', material: 'glass', position: rotPt(rad, 5, 2.75, 0), size: { x: 1.0, y: 3.5, z: 1.0 }, rotationY: rad },
                { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 5.0, 4.9, 0), size: { x: 11.6, y: 0.8, z: 1.6 }, rotationY: rad },
                { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'H_R', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 7.05, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
                { id: 'PR_Tall', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 4.9, 1.8), size: { x: 1.6, y: 7.8, z: 1.6 }, rotationY: rad },
                { id: 'UpperDeck_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.1, 9.2, 0.9), size: { x: 5.8, y: 0.8, z: 3.4 }, rotationY: rad },
                { id: 'UpperDeck_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 7.9, 9.2, 0.9), size: { x: 5.8, y: 0.8, z: 3.4 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `S2_BALANCED_WITH_HANGER_2SEG ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 5, 2.75, 4.0), { x: -18 * s, y: 0.05, z: -18 * c });
          const res = stepMany(w, 240, rest.endTime);
          assertAllFinite(res.last);
          expect(res.fractures.filter((f) => f.material === 'glass').length, `${tag} mid glass prop breaks`).toBeGreaterThan(0);
          expect(res.fractures.filter((f) => f.material === 'concrete'), `${tag} zero concrete fractures`).toHaveLength(0);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'LowerDeck')!.position.y - 4.9), `${tag} LowerDeck stays intact`).toBeLessThan(0.1);
        }
      }
    });

    it('traces mixed lateral+vertical and Z-offset side-saddle tension hangers (ATK14_B1_MIXED_LAT_VERT_HANGER, CTRL_SHOOT_HR_LAT, ATK14_B1_Z_SADDLE @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        // Part A: X-stepped mixed lateral+vertical tension hanger — shooting HR_bot AND shooting HR_lat
        for (const target of [
          { label: 'shoot_HR_bot', shotPos: { x: 1.5, y: 6.5, z: 3.5 }, speed: 10, hrLatMat: 'concrete' as const },
          { label: 'shoot_HR_lat', shotPos: { x: 2.5, y: 6.5, z: 3.5 }, speed: 24, hrLatMat: 'glass' as const },
        ] as const) {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P0_B', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P1_B', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'Upper', shape: 'box', material: 'steel', position: rotPt(rad, 0, 8.5, 0), size: { x: 12.0, y: 1.0, z: 5.0 }, rotationY: rad },
                { id: 'P0_shelf', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.0, 0), size: { x: 2.0, y: 4.0, z: 1.2 }, rotationY: rad },
                { id: 'Lower1', shape: 'beam', material: 'concrete', position: rotPt(rad, -2.0, 5.5, 0), size: { x: 8.0, y: 1.0, z: 1.2 }, rotationY: rad },
                { id: 'HR_bot', shape: 'box', material: 'glass', position: rotPt(rad, 1.5, 6.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
                { id: 'HR_lat', shape: 'box', material: target.hrLatMat, position: rotPt(rad, 2.5, 6.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
                { id: 'HR_top', shape: 'box', material: 'concrete', position: rotPt(rad, 2.5, 7.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `ATK14_B1_MIXED ${target.label} ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance(
            'slug',
            rotPt(rad, target.shotPos.x, target.shotPos.y, target.shotPos.z),
            { x: -target.speed * s, y: 0.05, z: -target.speed * c },
          );
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const lower1 = res.last.poses.find((p) => p.id === 'Lower1')!;
          expect(lower1.fractured, `${tag} Lower1 fractures`).toBe(true);
          expect(lower1.position.y, `${tag} Lower1 collapses`).toBeLessThan(3.8);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'Upper')!.position.y - 8.5), `${tag} Upper intact`).toBeLessThan(0.1);
        }

        // Part B: ATK14_B1_Z_SADDLE (Z-offset side-saddle tension hanger)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P0_B', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, -1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'P1_B', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.0 }, rotationY: rad },
                { id: 'Upper', shape: 'box', material: 'steel', position: rotPt(rad, 0, 8.5, 0), size: { x: 12.0, y: 1.0, z: 5.0 }, rotationY: rad },
                { id: 'P0_shelf', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.0, 0), size: { x: 2.0, y: 4.0, z: 1.2 }, rotationY: rad },
                { id: 'Lower1', shape: 'beam', material: 'concrete', position: rotPt(rad, -2.0, 5.5, 0), size: { x: 8.0, y: 1.0, z: 1.2 }, rotationY: rad },
                { id: 'HR_bot', shape: 'box', material: 'glass', position: rotPt(rad, 1.5, 6.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
                { id: 'HR_side', shape: 'box', material: 'concrete', position: rotPt(rad, 1.5, 6.5, 1.0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
                { id: 'HR_top', shape: 'box', material: 'concrete', position: rotPt(rad, 1.5, 7.5, 1.0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `ATK14_B1_Z_SADDLE ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 1.5, 6.5, -3.5), { x: 10 * s, y: 0.05, z: 10 * c });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const lower1 = res.last.poses.find((p) => p.id === 'Lower1')!;
          expect(lower1.fractured, `${tag} Lower1 fractures`).toBe(true);
          expect(lower1.position.y, `${tag} Lower1 collapses`).toBeLessThan(3.8);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'Upper')!.position.y - 8.5), `${tag} Upper intact`).toBeLessThan(0.1);
        }
      }
    });

    it('reaches independent upper support via unbiased active-bond reachability (ATK15_A3_SYMM_UPPER_L, ATK15_A1_CORBEL_CENTERED_SLAB, ATK15_A2_UPPER_COL_ON_CORBEL, P20_LEDGE_BRACKET_SAME_FLOOR, P21_2SEG_CORBEL_SAME_FLOOR, ATK15_A4_LOWER_BRACKET @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        const scenarios: Array<{
          label: string;
          shotX: number;
          blocks: BlockSpec[];
        }> = [
          {
            label: 'ATK15_A3_SYMM_UPPER_L',
            shotX: 6.5,
            blocks: [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 10, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 5.0, 4.9, 0), size: { x: 11.6, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR_Tall', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 4.9, 1.8), size: { x: 1.6, y: 7.8, z: 1.6 }, rotationY: rad },
              { id: 'UpperDeck_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 0.0, 9.2, 0.9), size: { x: 6.0, y: 0.8, z: 3.4 }, rotationY: rad },
              { id: 'UpperDeck_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 7.0, 9.2, 0.9), size: { x: 8.0, y: 0.8, z: 3.4 }, rotationY: rad },
            ],
          },
          {
            label: 'ATK15_A1_CORBEL_CENTERED_SLAB',
            shotX: 6.5,
            blocks: [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 10, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 5.0, 4.9, 0), size: { x: 11.6, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR_Tall', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 4.5, 1.8), size: { x: 1.6, y: 7.0, z: 1.6 }, rotationY: rad },
              { id: 'Corbel_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 8.5, 8.4, 1.8), size: { x: 4.6, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'UpperDeck_L', shape: 'beam', material: 'concrete', position: rotPt(rad, 2.6, 9.2, 0.9), size: { x: 6.8, y: 0.8, z: 3.4 }, rotationY: rad },
              { id: 'UpperDeck_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 9.3, 9.2, 0.9), size: { x: 6.6, y: 0.8, z: 3.4 }, rotationY: rad },
            ],
          },
          {
            label: 'ATK15_A2_UPPER_COL_ON_CORBEL',
            shotX: 6.5,
            blocks: [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 10, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 5.0, 4.9, 0), size: { x: 11.6, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR_Tall', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 3.5, 1.8), size: { x: 1.6, y: 5.0, z: 1.6 }, rotationY: rad },
              { id: 'Corbel_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 8.4, 6.4, 1.8), size: { x: 4.8, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'PR2_Abut', shape: 'box', material: 'concrete', position: rotPt(rad, 10.0, 8.4, 1.8), size: { x: 1.6, y: 3.2, z: 1.6 }, rotationY: rad },
              { id: 'UpperDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.2, 9.2, 0.9), size: { x: 10.0, y: 0.8, z: 3.4 }, rotationY: rad },
            ],
          },
          {
            label: 'P20_LEDGE_BRACKET_SAME_FLOOR',
            shotX: 6.2,
            blocks: [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10.8, 0.5, 0), size: { x: 6, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 9.6, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.8, 4.9, 0), size: { x: 11.2, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR_Abut', shape: 'box', material: 'concrete', position: rotPt(rad, 11.8, 5.5, 1.8), size: { x: 2.0, y: 9.0, z: 1.6 }, rotationY: rad },
              { id: 'LowerBracket_R', shape: 'beam', material: 'concrete', position: rotPt(rad, 9.8, 4.9, 1.8), size: { x: 2.0, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'PR2_R', shape: 'box', material: 'concrete', position: rotPt(rad, 9.8, 7.05, 1.8), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'UpperDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.8, 9.2, 0.9), size: { x: 11.2, y: 0.8, z: 3.4 }, rotationY: rad },
            ],
          },
          {
            label: 'P21_2SEG_CORBEL_SAME_FLOOR',
            shotX: 6.5,
            blocks: [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 10, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 5.0, 4.9, 0), size: { x: 11.6, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR_Short', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 2.75, 1.8), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'Corbel_R1', shape: 'beam', material: 'concrete', position: rotPt(rad, 9.6, 4.9, 1.8), size: { x: 2.4, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'Corbel_R2', shape: 'beam', material: 'concrete', position: rotPt(rad, 7.4, 4.9, 1.8), size: { x: 2.0, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'PR2_R', shape: 'box', material: 'concrete', position: rotPt(rad, 7.4, 7.05, 1.8), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'UpperDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 3.7, 9.2, 0.9), size: { x: 9.0, y: 0.8, z: 3.4 }, rotationY: rad },
            ],
          },
          {
            label: 'ATK15_A4_LOWER_BRACKET',
            shotX: 6.2,
            blocks: [
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10.5, 0.5, 0), size: { x: 6, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
              { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 9.6, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.8, 4.9, 0), size: { x: 11.2, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'PL2', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 7.05, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR_Abut', shape: 'box', material: 'concrete', position: rotPt(rad, 11.2, 4.0, 1.8), size: { x: 2.0, y: 6.0, z: 1.6 }, rotationY: rad },
              { id: 'Bracket_Low', shape: 'beam', material: 'concrete', position: rotPt(rad, 9.2, 4.0, 1.8), size: { x: 2.0, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'PR_Col', shape: 'box', material: 'concrete', position: rotPt(rad, 9.2, 6.6, 1.8), size: { x: 1.6, y: 4.4, z: 1.6 }, rotationY: rad },
              { id: 'UpperDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.6, 9.2, 0.9), size: { x: 10.8, y: 0.8, z: 3.4 }, rotationY: rad },
            ],
          },
        ];

        for (const sc of scenarios) {
          const w = trackWorld();
          w.loadStage(makeStage(sc.blocks, { foundationHeight: 1.0 }));
          const tag = `${sc.label} ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, sc.shotX, 2.75, 0), { x: 42 * c, y: 0.2, z: -42 * s });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const lowerDeck = res.last.poses.find((p) => p.id === 'LowerDeck')!;
          expect(lowerDeck.fractured, `${tag} LowerDeck shears`).toBe(true);
          expect(res.last.poses.find((p) => p.id === 'PL1')!.fractured, `${tag} PL1 <-> LowerDeck shears`).toBe(true);
          expect(res.last.poses.find((p) => p.id === 'PL2')!.fractured, `${tag} LowerDeck <-> PL2 shears`).toBe(true);
          expect(lowerDeck.position.y, `${tag} LowerDeck plunges without levitating`).toBeLessThan(3.8);
        }
      }
    });

    it('preserves balanced counterweighted 2-story cantilevers via physical back-span gravitational restoring moment (ATK15_A7_COUNTERWEIGHT_FP steel, concrete & stacked CW @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        for (const variant of [
          { label: 'steel_CW', stacked: false, cwMat: 'steel' as const, cwW: 2.0 },
          { label: 'concrete_CW', stacked: false, cwMat: 'concrete' as const, cwW: 3.0 },
          { label: 'stacked_2blk_CW', stacked: true, cwMat: 'concrete' as const, cwW: 3.0 },
        ] as const) {
          const cwBlocks: BlockSpec[] = variant.stacked
            ? [
                { id: 'CW_Bot', shape: 'box', material: variant.cwMat, position: rotPt(rad, -3.2, 6.175, 0), size: { x: variant.cwW, y: 1.75, z: 1.6 }, rotationY: rad },
                { id: 'CW_Top', shape: 'box', material: variant.cwMat, position: rotPt(rad, -3.2, 7.925, 0), size: { x: variant.cwW, y: 1.75, z: 1.6 }, rotationY: rad },
              ]
            : [
                { id: 'CW', shape: 'box', material: variant.cwMat, position: rotPt(rad, -3.2, 7.05, 0), size: { x: variant.cwW, y: 3.5, z: 1.6 }, rotationY: rad },
              ];
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fBack', shape: 'box', material: 'concrete', position: rotPt(rad, -8, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 6, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P_Back', shape: 'box', material: 'concrete', position: rotPt(rad, -8, 4.9, 0), size: { x: 1.6, y: 7.8, z: 1.6 }, rotationY: rad },
                { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 6, 2.75, 0), size: { x: 1.0, y: 3.5, z: 1.0 }, rotationY: rad },
                { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 1.6, 4.9, 0), size: { x: 11.6, y: 0.8, z: 1.6 }, rotationY: rad },
                ...cwBlocks,
                { id: 'UpperDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, -5.6, 9.2, 0), size: { x: 6.8, y: 0.8, z: 1.6 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `ATK15_A7 ${variant.label} ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 6.0, 2.75, 4.0), { x: -14 * s, y: 0.05, z: -14 * c });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          expect(res.fractures.filter((f) => f.material === 'glass').length, `${tag} decorative PR1 breaks`).toBeGreaterThan(0);
          expect(res.fractures.filter((f) => f.material === 'concrete'), `${tag} zero concrete fractures`).toHaveLength(0);
          expect(res.fractures.filter((f) => f.material === 'steel'), `${tag} zero steel fractures`).toHaveLength(0);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'LowerDeck')!.position.y - 4.9), `${tag} LowerDeck stays intact`).toBeLessThan(0.1);
        }

        // Control: physically under-counterweighted back-span cantilever still shears and collapses cleanly
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fBack', shape: 'box', material: 'concrete', position: rotPt(rad, -6, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 9, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P_Back', shape: 'box', material: 'concrete', position: rotPt(rad, -6, 4.9, 0), size: { x: 1.6, y: 7.8, z: 1.6 }, rotationY: rad },
                { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
                { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 9, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
                { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.0, 4.9, 0), size: { x: 12.0, y: 0.8, z: 1.6 }, rotationY: rad },
                { id: 'CW', shape: 'box', material: 'timber', position: rotPt(rad, -1.4, 7.05, 0), size: { x: 1.0, y: 3.5, z: 1.0 }, rotationY: rad },
                { id: 'UpperDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, -3.7, 9.2, 0), size: { x: 6.2, y: 0.8, z: 1.6 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `ATK15_A7_UNDERWEIGHT_CTRL ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 5.5, 2.75, 0), { x: 42 * c, y: 0.2, z: -42 * s });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const lowerDeck = res.last.poses.find((p) => p.id === 'LowerDeck')!;
          expect(lowerDeck.fractured, `${tag} LowerDeck shears`).toBe(true);
          expect(lowerDeck.position.y, `${tag} LowerDeck plunges`).toBeLessThan(3.8);
        }
      }
    });

    it('traces side-bolted and shear-bracket tension hangers into grounded and 2-segment overhead girders (ATK15_B1_SIDE_BOLTED_2SEG, ATK15_B1_SIDE_BRACKET_1SEG, overhanging 2-seg Upper @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        // Part A: ATK15_B1_SIDE_BOLTED_2SEG (2-segment hanger side-bolted to grounded Upper)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 0.5, 1.0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 1.0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.0, 2.0), size: { x: 1.6, y: 6.0, z: 1.6 }, rotationY: rad },
                { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.0, 2.0), size: { x: 1.6, y: 6.0, z: 1.6 }, rotationY: rad },
                { id: 'Upper', shape: 'box', material: 'steel', position: rotPt(rad, 0, 7.5, 2.0), size: { x: 12.0, y: 1.0, z: 3.0 }, rotationY: rad },
                { id: 'P0_shelf', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.0, 0), size: { x: 2.0, y: 4.0, z: 1.2 }, rotationY: rad },
                { id: 'Lower1', shape: 'beam', material: 'concrete', position: rotPt(rad, -2.0, 5.5, 0), size: { x: 8.0, y: 1.0, z: 1.2 }, rotationY: rad },
                { id: 'HR_bot', shape: 'box', material: 'glass', position: rotPt(rad, 1.5, 6.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
                { id: 'HR_top', shape: 'box', material: 'concrete', position: rotPt(rad, 1.5, 7.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `ATK15_B1_SIDE_BOLTED_2SEG ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 4.0, 6.5, 0), { x: -7 * c, y: 0.05, z: 7 * s });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const lower1 = res.last.poses.find((p) => p.id === 'Lower1')!;
          expect(lower1.fractured, `${tag} Lower1 fractures`).toBe(true);
          expect(lower1.position.y, `${tag} Lower1 collapses`).toBeLessThan(3.5);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'Upper')!.position.y - 7.5), `${tag} Upper intact`).toBeLessThan(0.1);
        }

        // Part B: ATK15_B1_SIDE_BRACKET_1SEG (1-segment shear bracket directly side-bolted to grounded Upper)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 0.5, 1.0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 1.0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.5, 2.1), size: { x: 1.6, y: 5.0, z: 1.6 }, rotationY: rad },
                { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 3.5, 2.1), size: { x: 1.6, y: 5.0, z: 1.6 }, rotationY: rad },
                { id: 'Upper', shape: 'box', material: 'steel', position: rotPt(rad, 0, 6.5, 2.1), size: { x: 12.0, y: 1.0, z: 3.0 }, rotationY: rad },
                { id: 'P0_shelf', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.0, 0), size: { x: 2.0, y: 4.0, z: 1.0 }, rotationY: rad },
                { id: 'Lower1', shape: 'beam', material: 'concrete', position: rotPt(rad, -2.0, 5.5, 0), size: { x: 8.0, y: 1.0, z: 1.0 }, rotationY: rad },
                { id: 'HR_bot', shape: 'box', material: 'glass', position: rotPt(rad, 1.5, 6.5, 0), size: { x: 1.0, y: 1.0, z: 1.2 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `ATK15_B1_SIDE_BRACKET_1SEG ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 4.0, 6.5, 0), { x: -7 * c, y: 0.05, z: 7 * s });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const lower1 = res.last.poses.find((p) => p.id === 'Lower1')!;
          expect(lower1.fractured, `${tag} Lower1 fractures`).toBe(true);
          expect(lower1.position.y, `${tag} Lower1 collapses`).toBeLessThan(3.5);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'Upper')!.position.y - 6.5), `${tag} Upper intact`).toBeLessThan(0.1);
        }

        // Part C: Side-bolted hanger into overhanging 2-segment overhead girder (Upper_R not independentlyGrounded)
        {
          const w = trackWorld();
          w.loadStage(
            makeStage(
              [
                { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 0.5, 1.0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 0.5, 1.0), size: { x: 4, y: 1, z: 6 }, rotationY: rad, isStaticFoundation: true },
                { id: 'P0_A', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 4.0, 2.0), size: { x: 1.6, y: 6.0, z: 1.6 }, rotationY: rad },
                { id: 'P1_A', shape: 'box', material: 'concrete', position: rotPt(rad, 5, 4.0, 2.0), size: { x: 1.6, y: 6.0, z: 1.6 }, rotationY: rad },
                { id: 'Upper_L', shape: 'box', material: 'steel', position: rotPt(rad, -3.0, 7.5, 2.0), size: { x: 6.0, y: 1.0, z: 3.0 }, rotationY: rad },
                { id: 'Upper_R', shape: 'box', material: 'steel', position: rotPt(rad, 3.0, 7.5, 2.0), size: { x: 6.0, y: 1.0, z: 3.0 }, rotationY: rad },
                { id: 'P0_shelf', shape: 'box', material: 'concrete', position: rotPt(rad, -5, 3.0, 0), size: { x: 2.0, y: 4.0, z: 1.2 }, rotationY: rad },
                { id: 'Lower1', shape: 'beam', material: 'concrete', position: rotPt(rad, -2.0, 5.5, 0), size: { x: 8.0, y: 1.0, z: 1.2 }, rotationY: rad },
                { id: 'HR_bot', shape: 'box', material: 'glass', position: rotPt(rad, 1.5, 6.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
                { id: 'HR_top', shape: 'box', material: 'concrete', position: rotPt(rad, 1.5, 7.5, 0), size: { x: 1.0, y: 1.0, z: 1.0 }, rotationY: rad },
              ],
              { foundationHeight: 1.0 },
            ),
          );
          const tag = `ATK15_B1_SIDE_BOLTED_OVERHANGING_UPPER2SEG ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 4.0, 6.5, 0), { x: -7 * c, y: 0.05, z: 7 * s });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const lower1 = res.last.poses.find((p) => p.id === 'Lower1')!;
          expect(lower1.fractured, `${tag} Lower1 fractures`).toBe(true);
          expect(lower1.position.y, `${tag} Lower1 collapses`).toBeLessThan(3.5);
          expect(Math.abs(res.last.poses.find((p) => p.id === 'Upper_R')!.position.y - 7.5), `${tag} Upper_R intact`).toBeLessThan(0.1);
        }
      }
    });

    it('rejects multi-support, laterally-anchored, and overhead-suspended back-span slabs as counterweights (A1_BACKSLAB_MULTI_SUPPORT_FN, A3_BACKSLAB_LATERAL_ABUT_FN, A7_BACKSLAB_SUSPENDED_FN, A7_STACKED_BACKSLAB_SUSPENDED_FN @ 0° & 45°)', () => {
      for (const deg of [0, 45] as const) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);

        const scenarios: Array<{ label: string; blocks: BlockSpec[] }> = [
          {
            label: 'A1_BACKSLAB_MULTI_SUPPORT_FN',
            blocks: [
              { id: 'fBack', shape: 'box', material: 'concrete', position: rotPt(rad, -9.2, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P_Back', shape: 'box', material: 'concrete', position: rotPt(rad, -9.2, 3.15, 0), size: { x: 1.6, y: 4.3, z: 1.6 }, rotationY: rad },
              { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 10, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.5, 4.9, 0), size: { x: 13.0, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'BackSlab', shape: 'beam', material: 'concrete', position: rotPt(rad, -5.5, 5.7, 0), size: { x: 9.0, y: 0.8, z: 1.6 }, rotationY: rad },
            ],
          },
          {
            label: 'A3_BACKSLAB_LATERAL_ABUT_FN',
            blocks: [
              { id: 'fBack', shape: 'box', material: 'concrete', position: rotPt(rad, -11.0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'Wall_Back', shape: 'box', material: 'concrete', position: rotPt(rad, -11.0, 4.0, 0), size: { x: 2.0, y: 6.0, z: 1.6 }, rotationY: rad },
              { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 10, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.5, 4.9, 0), size: { x: 13.0, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'BackSlab', shape: 'beam', material: 'concrete', position: rotPt(rad, -5.5, 5.7, 0), size: { x: 9.0, y: 0.8, z: 1.6 }, rotationY: rad },
            ],
          },
          {
            label: 'A7_BACKSLAB_SUSPENDED_FN',
            blocks: [
              { id: 'fFar', shape: 'box', material: 'concrete', position: rotPt(rad, -14.0, 0.5, 1.8), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fBack', shape: 'box', material: 'concrete', position: rotPt(rad, -9.2, 0.5, 1.8), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P_Far', shape: 'box', material: 'concrete', position: rotPt(rad, -14.0, 5.1, 1.8), size: { x: 1.6, y: 8.2, z: 1.6 }, rotationY: rad },
              { id: 'P_Back', shape: 'box', material: 'concrete', position: rotPt(rad, -9.2, 5.1, 1.8), size: { x: 1.6, y: 8.2, z: 1.6 }, rotationY: rad },
              { id: 'OverheadBeam', shape: 'beam', material: 'concrete', position: rotPt(rad, -11.6, 9.6, 0.9), size: { x: 6.4, y: 0.8, z: 3.4 }, rotationY: rad },
              { id: 'Hanger_Back', shape: 'box', material: 'concrete', position: rotPt(rad, -9.2, 7.65, 0), size: { x: 1.2, y: 3.1, z: 1.2 }, rotationY: rad },
              { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 10, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.5, 4.9, 0), size: { x: 13.0, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'BackSlab', shape: 'beam', material: 'concrete', position: rotPt(rad, -5.5, 5.7, 0), size: { x: 9.0, y: 0.8, z: 1.6 }, rotationY: rad },
            ],
          },
          {
            label: 'A7_STACKED_BACKSLAB_SUSPENDED_FN',
            blocks: [
              { id: 'fFar', shape: 'box', material: 'concrete', position: rotPt(rad, -14.0, 0.5, 1.8), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fBack', shape: 'box', material: 'concrete', position: rotPt(rad, -9.2, 0.5, 1.8), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fL', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'fR', shape: 'box', material: 'concrete', position: rotPt(rad, 10, 0.5, 0), size: { x: 4, y: 1, z: 4 }, rotationY: rad, isStaticFoundation: true },
              { id: 'P_Far', shape: 'box', material: 'concrete', position: rotPt(rad, -14.0, 5.1, 1.8), size: { x: 1.6, y: 8.2, z: 1.6 }, rotationY: rad },
              { id: 'P_Back', shape: 'box', material: 'concrete', position: rotPt(rad, -9.2, 5.1, 1.8), size: { x: 1.6, y: 8.2, z: 1.6 }, rotationY: rad },
              { id: 'OverheadBeam', shape: 'beam', material: 'concrete', position: rotPt(rad, -11.6, 9.6, 0.9), size: { x: 6.4, y: 0.8, z: 3.4 }, rotationY: rad },
              { id: 'Hanger_Back', shape: 'box', material: 'concrete', position: rotPt(rad, -9.2, 8.05, 0), size: { x: 1.2, y: 2.3, z: 1.2 }, rotationY: rad },
              { id: 'PL1', shape: 'box', material: 'concrete', position: rotPt(rad, 0, 2.75, 0), size: { x: 1.6, y: 3.5, z: 1.6 }, rotationY: rad },
              { id: 'PR1', shape: 'box', material: 'glass', position: rotPt(rad, 10, 2.75, 0), size: { x: 1.2, y: 3.5, z: 1.2 }, rotationY: rad },
              { id: 'LowerDeck', shape: 'beam', material: 'concrete', position: rotPt(rad, 4.5, 4.9, 0), size: { x: 13.0, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'Pad', shape: 'box', material: 'concrete', position: rotPt(rad, -1.5, 5.7, 0), size: { x: 1.0, y: 0.8, z: 1.6 }, rotationY: rad },
              { id: 'BackSlab', shape: 'beam', material: 'concrete', position: rotPt(rad, -5.5, 6.5, 0), size: { x: 9.0, y: 0.8, z: 1.6 }, rotationY: rad },
            ],
          },
        ];

        for (const sc of scenarios) {
          const w = trackWorld();
          w.loadStage(makeStage(sc.blocks, { foundationHeight: 1.0 }));
          const tag = `${sc.label} ${deg}deg`;
          const rest = stepMany(w, 60);
          expect(rest.fractures, `${tag} rest`).toHaveLength(0);
          w.fireOrdnance('slug', rotPt(rad, 6.5, 2.75, 0), { x: 65 * c, y: 0.2, z: -65 * s });
          const res = stepMany(w, 360, rest.endTime);
          assertAllFinite(res.last);
          const lowerDeck = res.last.poses.find((p) => p.id === 'LowerDeck')!;
          expect(lowerDeck.fractured, `${tag} LowerDeck shears`).toBe(true);
          expect(res.last.poses.find((p) => p.id === 'PL1')!.fractured, `${tag} PL1 <-> LowerDeck shears`).toBe(true);
          expect(lowerDeck.position.y, `${tag} LowerDeck plunges without levitating`).toBeLessThan(3.8);
        }
      }
    });
  });
});
