import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_COLLAPSE_THRESHOLD,
  FIXED_DT,
  GRAVITY,
  IPHONE_18_PRO_HEIGHT,
  IPHONE_18_PRO_WIDTH,
  MAX_SLINGSHOT_DRAG_PX,
  MIN_SLINGSHOT_DRAG_PX,
  ORDNANCE,
  TOTAL_CAMPAIGN_STAGES,
} from '../../src/core/constants';
import { computeLaunchVelocity } from '../../src/game/GameController';
import type { SlingshotAimState } from '../../src/input/InputManager';
import { CameraRig } from '../../src/render/CameraRig';
import type {
  BlockShape,
  LightingMood,
  MaterialKind,
  OrdnanceKind,
  PhysicsStepOutput,
  StageDefinition,
  Vec3,
} from '../../src/core/types';
import {
  DEFAULT_ENDLESS_SEED,
  generateEndlessStage,
  normalizeEndlessSeed,
} from '../../src/levels/EndlessGenerator';
import {
  PROGRESSION_STORAGE_KEY,
  ProgressionStore,
  type StorageLike,
} from '../../src/levels/ProgressionStore';
import {
  CAMPAIGN_STAGES,
  computeStageFoundationRadius,
  getCampaignStage,
} from '../../src/levels/stages';
import { PhysicsWorld } from '../../src/physics/PhysicsWorld';
import { BlockBatchRenderer, disposeGeometryCache } from '../../src/render/ArchitecturalGeometry';
import { createMaterialSet, type MaterialSet } from '../../src/render/ProceduralMaterials';

function allPosesFinite(stepOut: PhysicsStepOutput): boolean {
  for (const pose of stepOut.poses) {
    if (
      !Number.isFinite(pose.position.x) ||
      !Number.isFinite(pose.position.y) ||
      !Number.isFinite(pose.position.z) ||
      !Number.isFinite(pose.rotation.x) ||
      !Number.isFinite(pose.rotation.y) ||
      !Number.isFinite(pose.rotation.z) ||
      !Number.isFinite(pose.rotation.w) ||
      !Number.isFinite(pose.linearSpeed) ||
      !Number.isFinite(pose.submergedRatio)
    ) {
      return false;
    }
  }
  return Number.isFinite(stepOut.collapseRatio);
}

/**
 * Computes an exact gravity-compensated ballistic velocity from `origin` to `target`
 * using the ordnance's real speed and gravityScale (genuine aiming, zero cheating).
 */
function aimVelocityAt(kind: OrdnanceKind, origin: Vec3, target: Vec3, speedFraction = 0.92): Vec3 {
  const spec = ORDNANCE[kind];
  const speed = spec.launchSpeedMin + (spec.launchSpeedMax - spec.launchSpeedMin) * speedFraction;
  const dx = target.x - origin.x;
  const dy = target.y - origin.y;
  const dz = target.z - origin.z;
  const horiz = Math.max(0.5, Math.hypot(dx, dz));
  const t = horiz / Math.max(speed * 0.94, 8);
  const gEff = Math.abs(GRAVITY) * spec.gravityScale;
  const vx = dx / t;
  const vz = dz / t;
  const vy = (dy + 0.5 * gEff * t * t) / t;
  const mag = Math.hypot(vx, vy, vz);
  const scale = mag > spec.launchSpeedMax ? spec.launchSpeedMax / mag : 1;
  return { x: vx * scale, y: vy * scale, z: vz * scale };
}

interface ShotPlan {
  kind: OrdnanceKind;
  origin: Vec3;
  target: Vec3;
  detonateAfterTicks?: number;
  simTicks?: number;
}

function runDemolitionSequence(
  stage: StageDefinition,
  shots: readonly ShotPlan[],
): { maxCollapse: number; finalCollapse: number; totalFractures: number; shotsFired: number } {
  const world = new PhysicsWorld();
  world.loadStage(stage);
  let elapsed = 0;
  let maxCollapse = 0;
  let finalCollapse = 0;
  let totalFractures = 0;
  let shotsFired = 0;

  try {
    // 10 idle warmup ticks
    for (let i = 0; i < 10; i++) {
      elapsed += FIXED_DT;
      world.step(FIXED_DT, elapsed);
    }

    for (const shot of shots) {
      expect(stage.allowedOrdnance).toContain(shot.kind);
      const vel = aimVelocityAt(shot.kind, shot.origin, shot.target);
      const projId = world.fireOrdnance(shot.kind, shot.origin, vel);
      expect(projId.length).toBeGreaterThan(0);
      shotsFired++;

      const ticks = shot.simTicks ?? 220;
      let detonated = false;
      for (let t = 0; t < ticks; t++) {
        elapsed += FIXED_DT;
        if (
          shot.kind === 'breach' &&
          !detonated &&
          world.hasArmedBreach() &&
          shot.detonateAfterTicks !== undefined &&
          t >= shot.detonateAfterTicks
        ) {
          world.detonateActiveBreach();
          detonated = true;
        }
        const out = world.step(FIXED_DT, elapsed);
        expect(allPosesFinite(out)).toBe(true);
        totalFractures += out.fractures.length;
        if (out.collapseRatio > maxCollapse) {
          maxCollapse = out.collapseRatio;
        }
        finalCollapse = out.collapseRatio;
        if (out.collapseRatio >= stage.collapseThreshold && t >= 45 && out.allSettled) {
          break;
        }
      }
      if (finalCollapse >= stage.collapseThreshold) {
        break;
      }
    }
  } finally {
    world.dispose();
  }

  return { maxCollapse, finalCollapse, totalFractures, shotsFired };
}

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  public getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }
  public setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  public removeItem(key: string): void {
    this.map.delete(key);
  }
}

describe('F14 — 12 Campaign Stages, EndlessGenerator & ProgressionStore', () => {
  let materials: MaterialSet;

  beforeAll(async () => {
    await PhysicsWorld.initRapier();
    materials = createMaterialSet({ textureSize: 64 });
  });

  afterAll(() => {
    disposeGeometryCache();
    materials.dispose();
  });

  describe('Campaign metadata, shapes, materials, moods & progressive ordnance', () => {
    it('defines all 12 handcrafted architectural monuments with valid schemas', () => {
      expect(CAMPAIGN_STAGES).toHaveLength(TOTAL_CAMPAIGN_STAGES);

      const expectedNames = [
        'Watchtower',
        'Lighthouse',
        'Viaduct',
        'Glass Atrium',
        'Timber Crane Pier',
        'Twin Skybridge',
        'Art-Deco Clocktower',
        'Cantilever Observatory',
        'Steel Truss Derrick',
        'Sunken Aqueduct',
        'Monolith Prism Vault',
        'Grand Sea Citadel',
      ];
      expect(CAMPAIGN_STAGES.map((s) => s.name)).toEqual(expectedNames);

      const shapesUsed = new Set<BlockShape>();
      const materialsUsed = new Set<MaterialKind>();
      const moodCounts = new Map<LightingMood, number>();

      for (let i = 0; i < CAMPAIGN_STAGES.length; i++) {
        const stage = CAMPAIGN_STAGES[i]!;
        expect(stage.id).toBe(i + 1);
        expect(stage.subtitle.length).toBeGreaterThan(0);
        expect(stage.collapseThreshold).toBe(DEFAULT_COLLAPSE_THRESHOLD);
        expect(stage.shotBudget).toBeGreaterThanOrEqual(stage.parShots);
        expect(stage.parShots).toBeGreaterThanOrEqual(1);
        expect(stage.cameraDistance).toBeGreaterThan(10);
        expect(stage.cameraTargetY).toBeGreaterThan(0);

        moodCounts.set(stage.lightingMood, (moodCounts.get(stage.lightingMood) ?? 0) + 1);

        const ids = new Set<string>();
        let foundationCount = 0;
        let keystoneCount = 0;
        for (const block of stage.blocks) {
          expect(ids.has(block.id)).toBe(false);
          ids.add(block.id);
          expect(Number.isFinite(block.position.x)).toBe(true);
          expect(Number.isFinite(block.position.y)).toBe(true);
          expect(Number.isFinite(block.position.z)).toBe(true);
          expect(block.size.x).toBeGreaterThan(0);
          expect(block.size.y).toBeGreaterThan(0);
          expect(block.size.z).toBeGreaterThan(0);
          shapesUsed.add(block.shape);
          materialsUsed.add(block.material);
          if (block.isStaticFoundation) foundationCount++;
          if (block.isKeystone || block.shape === 'keystone') keystoneCount++;
        }

        expect(foundationCount).toBeGreaterThanOrEqual(1);
        expect(keystoneCount).toBeGreaterThanOrEqual(1);

        const radius = computeStageFoundationRadius(stage);
        expect(Number.isFinite(radius)).toBe(true);
        expect(radius).toBeGreaterThanOrEqual(3.5);
        expect(radius).toBeLessThanOrEqual(16.0);
      }

      // All 9 BlockShapes, all 6 MaterialKinds, all 4 LightingMoods (3 per mood)
      expect(shapesUsed.size).toBe(9);
      expect(materialsUsed.size).toBe(6);
      expect(moodCounts.get('golden')).toBe(3);
      expect(moodCounts.get('emerald_noon')).toBe(3);
      expect(moodCounts.get('amber_dusk')).toBe(3);
      expect(moodCounts.get('storm_break')).toBe(3);

      // Progressive ordnance unlocks
      expect(CAMPAIGN_STAGES[0]!.allowedOrdnance).toEqual(['slug']);
      expect(CAMPAIGN_STAGES[1]!.allowedOrdnance).toEqual(['slug', 'breach']);
      expect(CAMPAIGN_STAGES[3]!.allowedOrdnance).toEqual(['slug', 'breach', 'resonance']);
      for (let i = 5; i < 12; i++) {
        expect(CAMPAIGN_STAGES[i]!.allowedOrdnance).toEqual([
          'slug',
          'breach',
          'resonance',
          'vortex',
        ]);
      }

      // Stage 12 Grand Sea Citadel showcases all 9 shapes and all 6 materials
      const s12 = CAMPAIGN_STAGES[11]!;
      expect(new Set(s12.blocks.map((b) => b.shape)).size).toBe(9);
      expect(new Set(s12.blocks.map((b) => b.material)).size).toBe(6);

      // Safe clamping on getCampaignStage
      expect(getCampaignStage(-5).id).toBe(1);
      expect(getCampaignStage(999).id).toBe(12);
      expect(getCampaignStage(Number.NaN).id).toBe(1);
    });

    it('keeps GPU batch draw calls <= 36 and triangles <= 30,000 across all 12 stages', () => {
      for (const stage of CAMPAIGN_STAGES) {
        const batch = new BlockBatchRenderer(stage.blocks, materials);
        const stats = batch.getStats();
        expect(
          stats.meshCount + stats.shadowMeshCount,
          `Stage ${stage.id} (${stage.name}) draw calls`,
        ).toBeLessThanOrEqual(36);
        expect(
          stats.totalTriangles,
          `Stage ${stage.id} (${stage.name}) triangles`,
        ).toBeLessThanOrEqual(30_000);
        batch.dispose();
      }
    });
  });

  describe('Real-WASM Rest Stability (Zero Rest Fractures — All 12 Stages)', () => {
    for (const stage of CAMPAIGN_STAGES) {
      it(`Stage ${stage.id} (${stage.name}) has 0 rest fractures over 90 idle ticks and settles cleanly`, () => {
        const world = new PhysicsWorld();
        world.loadStage(stage);
        let totalFractures = 0;
        let lastOut: PhysicsStepOutput | null = null;
        const initPositions = new Map(stage.blocks.map((b) => [b.id, b.position]));

        try {
          for (let tick = 1; tick <= 120; tick++) {
            const out = world.step(FIXED_DT, tick * FIXED_DT);
            expect(allPosesFinite(out)).toBe(true);
            totalFractures += out.fractures.length;
            if (tick === 90) {
              expect(totalFractures, `Stage ${stage.id} fractures at 90 ticks`).toBe(0);
              expect(out.collapseRatio, `Stage ${stage.id} collapseRatio at 90 ticks`).toBe(0);
            }
            lastOut = out;
          }

          expect(totalFractures).toBe(0);
          expect(lastOut).not.toBeNull();
          expect(lastOut!.collapseRatio).toBe(0);
          expect(lastOut!.allSettled).toBe(true);

          let maxDrift = 0;
          for (const pose of lastOut!.poses) {
            const init = initPositions.get(pose.id);
            if (!init) continue;
            const drift = Math.hypot(
              pose.position.x - init.x,
              pose.position.y - init.y,
              pose.position.z - init.z,
            );
            if (drift > maxDrift) maxDrift = drift;
          }
          expect(maxDrift, `Stage ${stage.id} max rest drift`).toBeLessThan(0.08);
        } finally {
          world.dispose();
        }
      });
    }
  });

  describe('Real-WASM Genuine Collapsibility (>= 0.80 within shotBudget — ALL 12 Stages)', () => {
    const stageShotPlans: ReadonlyArray<{ stageIndex: number; shots: ShotPlan[] }> = [
      // 1. Watchtower (slug only, budget 4)
      {
        stageIndex: 0,
        shots: [
          { kind: 'slug', origin: { x: 0, y: 5.5, z: 22 }, target: { x: 0, y: 3.1, z: 0 } },
          { kind: 'slug', origin: { x: 0, y: 5.5, z: 22 }, target: { x: -2.2, y: 3.1, z: 0 } },
        ],
      },
      // 2. Lighthouse (slug + breach, budget 4)
      {
        stageIndex: 1,
        shots: [
          {
            kind: 'breach',
            origin: { x: 0, y: 6.5, z: 24 },
            target: { x: -1.1, y: 3.3, z: 0 },
            detonateAfterTicks: 40,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 6.5, z: 24 },
            target: { x: -2.2, y: 3.3, z: 0 },
            detonateAfterTicks: 40,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 6.5, z: 24 },
            target: { x: 2.0, y: 3.3, z: 0 },
            detonateAfterTicks: 40,
          },
        ],
      },
      // 3. Viaduct (slug + breach, budget 5)
      {
        stageIndex: 2,
        shots: [
          {
            kind: 'breach',
            origin: { x: 0, y: 6.0, z: 26 },
            target: { x: -1.9, y: 4.4, z: 0 },
            detonateAfterTicks: 45,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 6.0, z: 26 },
            target: { x: 1.9, y: 4.4, z: 0 },
            detonateAfterTicks: 45,
          },
        ],
      },
      // 4. Glass Atrium (slug, breach, resonance, budget 5)
      {
        stageIndex: 3,
        shots: [
          {
            kind: 'resonance',
            origin: { x: 0, y: 6.5, z: 24 },
            target: { x: 0, y: 3.5, z: 1.6 },
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 6.5, z: 24 },
            target: { x: -3.2, y: 3.5, z: 1.6 },
            detonateAfterTicks: 45,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 6.5, z: 24 },
            target: { x: 3.2, y: 3.5, z: 1.6 },
            detonateAfterTicks: 45,
          },
        ],
      },
      // 5. Timber Crane Pier (slug, breach, resonance, budget 5)
      {
        stageIndex: 4,
        shots: [
          {
            kind: 'breach',
            origin: { x: 0, y: 6.0, z: 24 },
            target: { x: -1.6, y: 4.3, z: 0 },
            detonateAfterTicks: 45,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 6.0, z: 24 },
            target: { x: 2.2, y: 2.4, z: 0 },
            detonateAfterTicks: 45,
          },
          {
            kind: 'slug',
            origin: { x: 0, y: 6.0, z: 24 },
            target: { x: 3.4, y: 3.4, z: 0 },
          },
        ],
      },
      // 6. Twin Skybridge (full arsenal, budget 5)
      {
        stageIndex: 5,
        shots: [
          {
            kind: 'vortex',
            origin: { x: 0, y: 8.0, z: 28 },
            target: { x: 0, y: 9.8, z: 0 },
            simTicks: 260,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 7.5, z: 28 },
            target: { x: -4.2, y: 3.4, z: 0 },
            detonateAfterTicks: 50,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 7.5, z: 28 },
            target: { x: 4.2, y: 3.4, z: 0 },
            detonateAfterTicks: 50,
          },
        ],
      },
      // 7. Art-Deco Clocktower (full arsenal, budget 5)
      {
        stageIndex: 6,
        shots: [
          {
            kind: 'breach',
            origin: { x: 0, y: 8.0, z: 27 },
            target: { x: 0, y: 3.4, z: 0 },
            detonateAfterTicks: 45,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 8.0, z: 27 },
            target: { x: -2.1, y: 3.4, z: 0 },
            detonateAfterTicks: 45,
          },
          {
            kind: 'vortex',
            origin: { x: 0, y: 8.0, z: 27 },
            target: { x: 0, y: 7.0, z: 0 },
            simTicks: 240,
          },
        ],
      },
      // 8. Cantilever Observatory (full arsenal, budget 5)
      {
        stageIndex: 7,
        shots: [
          {
            kind: 'breach',
            origin: { x: 0, y: 7.0, z: 26 },
            target: { x: -1.6, y: 3.8, z: 0 },
            detonateAfterTicks: 45,
          },
          {
            kind: 'vortex',
            origin: { x: 0, y: 7.0, z: 26 },
            target: { x: -1.6, y: 7.4, z: 0 },
            simTicks: 240,
          },
        ],
      },
      // 9. Steel Truss Derrick (full arsenal, budget 6)
      {
        stageIndex: 8,
        shots: [
          {
            kind: 'resonance',
            origin: { x: 0, y: 8.0, z: 28 },
            target: { x: 0, y: 3.3, z: 0 },
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 8.0, z: 28 },
            target: { x: 0, y: 3.3, z: 0 },
            detonateAfterTicks: 45,
          },
          {
            kind: 'vortex',
            origin: { x: 0, y: 8.0, z: 28 },
            target: { x: 0, y: 6.5, z: 0 },
            simTicks: 250,
          },
        ],
      },
      // 10. Sunken Aqueduct (full arsenal, budget 6)
      {
        stageIndex: 9,
        shots: [
          {
            kind: 'breach',
            origin: { x: 0, y: 7.0, z: 28 },
            target: { x: -1.9, y: 1.1, z: 0 },
            detonateAfterTicks: 50,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 7.0, z: 28 },
            target: { x: 1.9, y: 1.1, z: 0 },
            detonateAfterTicks: 50,
          },
          {
            kind: 'vortex',
            origin: { x: 0, y: 7.0, z: 28 },
            target: { x: 0, y: 4.5, z: 0 },
            simTicks: 250,
          },
        ],
      },
      // 11. Monolith Prism Vault (full arsenal, budget 6)
      {
        stageIndex: 10,
        shots: [
          {
            kind: 'breach',
            origin: { x: 0, y: 7.5, z: 27 },
            target: { x: -1.1, y: 3.8, z: 0 },
            detonateAfterTicks: 48,
          },
          {
            kind: 'vortex',
            origin: { x: 0, y: 7.5, z: 27 },
            target: { x: 0, y: 7.8, z: 0 },
            simTicks: 250,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 7.5, z: 27 },
            target: { x: 2.8, y: 3.8, z: 1.2 },
            detonateAfterTicks: 48,
          },
        ],
      },
      // 12. Grand Sea Citadel (full arsenal, budget 7)
      {
        stageIndex: 11,
        shots: [
          {
            kind: 'breach',
            origin: { x: 0, y: 8.5, z: 32 },
            target: { x: 0, y: 3.4, z: 0 },
            detonateAfterTicks: 52,
          },
          {
            kind: 'vortex',
            origin: { x: 0, y: 8.5, z: 32 },
            target: { x: 0, y: 7.5, z: 0 },
            simTicks: 260,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 8.5, z: 32 },
            target: { x: -4.8, y: 3.4, z: 0 },
            detonateAfterTicks: 52,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 8.5, z: 32 },
            target: { x: 4.8, y: 3.4, z: 0 },
            detonateAfterTicks: 52,
          },
        ],
      },
    ];

    for (const plan of stageShotPlans) {
      const stage = CAMPAIGN_STAGES[plan.stageIndex]!;
      it(`Stage ${stage.id} (${stage.name}) genuinely collapses >= 80% within shotBudget (${stage.shotBudget})`, () => {
        expect(plan.shots.length).toBeLessThanOrEqual(stage.shotBudget);
        const result = runDemolitionSequence(stage, plan.shots);
        expect(result.shotsFired).toBeLessThanOrEqual(stage.shotBudget);
        expect(result.totalFractures).toBeGreaterThan(0);
        expect(
          result.finalCollapse,
          `Stage ${stage.id} (${stage.name}) finalCollapse=${result.finalCollapse.toFixed(3)} fractures=${result.totalFractures}`,
        ).toBeGreaterThanOrEqual(stage.collapseThreshold);
      });
    }
  });

  describe('EndlessGenerator determinism, divergence, GPU budgets & real-WASM stability/solvability', () => {
    it('is bit-identical on identical seeds and handles edge-case seeds safely', () => {
      for (const seed of [42, 0, -7, 3.14159, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
        const a = generateEndlessStage(seed);
        const b = generateEndlessStage(seed);
        expect(a).toEqual(b);
        expect(a.isEndless).toBe(true);
        expect(a.collapseThreshold).toBe(DEFAULT_COLLAPSE_THRESHOLD);
        expect(a.allowedOrdnance).toEqual(['slug', 'breach', 'resonance', 'vortex']);
      }
      expect(normalizeEndlessSeed(undefined)).toBe(DEFAULT_ENDLESS_SEED);
      expect(normalizeEndlessSeed(Number.NaN)).toBe(DEFAULT_ENDLESS_SEED);
      expect(normalizeEndlessSeed(-0)).toBe(normalizeEndlessSeed(0));
      expect(normalizeEndlessSeed(1.5)).not.toBe(normalizeEndlessSeed(1.6));
      expect(normalizeEndlessSeed(-1)).not.toBe(normalizeEndlessSeed(1));
    });

    it('diverges monument names, moods, and geometry across different seeds', () => {
      const seeds = Array.from({ length: 24 }, (_, i) => i * 73 + 11);
      const stages = seeds.map((s) => generateEndlessStage(s));
      const names = new Set(stages.map((s) => s.name));
      const moods = new Set(stages.map((s) => s.lightingMood));
      const blockCounts = new Set(stages.map((s) => s.blocks.length));

      expect(names.size).toBeGreaterThanOrEqual(18);
      expect(moods.size).toBe(4);
      expect(blockCounts.size).toBeGreaterThanOrEqual(4);
    });

    it('maintains 0 rest fractures over 90 idle ticks and <= 36 batch draw calls across 12 diverse Endless seeds', () => {
      const seeds = [1, 2, 3, 4, 5, 42, 99, 1337, -42, 2026, 7777, 99999];
      for (const seed of seeds) {
        const stage = generateEndlessStage(seed);

        // GPU batch budget
        const batch = new BlockBatchRenderer(stage.blocks, materials);
        const stats = batch.getStats();
        expect(stats.meshCount + stats.shadowMeshCount).toBeLessThanOrEqual(36);
        expect(stats.totalTriangles).toBeLessThanOrEqual(30_000);
        batch.dispose();

        // Real-WASM rest stability
        const world = new PhysicsWorld();
        world.loadStage(stage);
        let fractures = 0;
        let lastOut: PhysicsStepOutput | null = null;
        try {
          for (let tick = 1; tick <= 95; tick++) {
            const out = world.step(FIXED_DT, tick * FIXED_DT);
            expect(allPosesFinite(out)).toBe(true);
            fractures += out.fractures.length;
            lastOut = out;
          }
          expect(fractures, `Endless seed ${seed} rest fractures`).toBe(0);
          expect(lastOut!.collapseRatio, `Endless seed ${seed} rest collapse`).toBe(0);
        } finally {
          world.dispose();
        }
      }
    });

    it('genuinely collapses Endless spires >= 80% within shotBudget across representative seeds', () => {
      for (const seed of [1, 42, 99, 1337]) {
        const stage = generateEndlessStage(seed);
        const res = runDemolitionSequence(stage, [
          {
            kind: 'breach',
            origin: { x: 0, y: 7.0, z: 26 },
            target: { x: 0, y: stage.foundationHeight + 1.4, z: 0 },
            detonateAfterTicks: 46,
          },
          {
            kind: 'breach',
            origin: { x: 0, y: 7.0, z: 26 },
            target: { x: -2.0, y: stage.foundationHeight + 1.4, z: 0 },
            detonateAfterTicks: 46,
          },
          {
            kind: 'vortex',
            origin: { x: 0, y: 7.0, z: 26 },
            target: { x: 0, y: stage.foundationHeight + 4.5, z: 0 },
            simTicks: 240,
          },
        ]);
        expect(
          res.finalCollapse,
          `Endless seed ${seed} (${stage.name}) collapse=${res.finalCollapse.toFixed(3)} fractures=${res.totalFractures}`,
        ).toBeGreaterThanOrEqual(stage.collapseThreshold);
      }
    });
  });

  describe('ProgressionStore persistence & corrupted-JSON recovery', () => {
    it('persists stage stars/scores/endless/mute and upgrades monotonically without downgrading', () => {
      const storage = new MemoryStorage();
      const store = new ProgressionStore(storage);

      expect(store.getTotalStars()).toBe(0);
      expect(store.getState().highestUnlockedStage).toBe(0);

      store.recordStageVictory(0, { stars: 2, score: 2500, collapseRatio: 0.86, shotsUsed: 2 });
      expect(store.getStageRecord(0)).toEqual({
        stars: 2,
        bestScore: 2500,
        bestCollapseRatio: 0.86,
        bestShotsUsed: 2,
      });
      expect(store.getState().highestUnlockedStage).toBe(1);

      // Worse replay must not downgrade bests; better replay upgrades selectively
      store.recordStageVictory(0, { stars: 1, score: 1800, collapseRatio: 0.81, shotsUsed: 3 });
      expect(store.getStageRecord(0)).toEqual({
        stars: 2,
        bestScore: 2500,
        bestCollapseRatio: 0.86,
        bestShotsUsed: 2,
      });

      store.recordStageVictory(0, { stars: 3, score: 4200, collapseRatio: 0.98, shotsUsed: 1 });
      expect(store.getStageRecord(0)).toEqual({
        stars: 3,
        bestScore: 4200,
        bestCollapseRatio: 0.98,
        bestShotsUsed: 1,
      });

      store.recordEndlessScore(42, 3100, 0.92);
      store.recordEndlessScore(99, 2400, 0.85); // lower score must not overwrite bestSeed/bestScore
      store.setMuted(true);

      // Reload into a brand-new ProgressionStore backed by the same storage
      const reloaded = new ProgressionStore(storage);
      expect(reloaded.getTotalStars()).toBe(3);
      expect(reloaded.getState().highestUnlockedStage).toBe(1);
      expect(reloaded.getState().endlessBestScore).toBe(3100);
      expect(reloaded.getState().endlessBestSeed).toBe(42);
      expect(reloaded.getMuted()).toBe(true);

      reloaded.reset();
      expect(reloaded.getTotalStars()).toBe(0);
      expect(storage.getItem(PROGRESSION_STORAGE_KEY)).toBeNull();
    });

    it('recovers cleanly from malformed JSON, wrong types, prototype-pollution keys, and throwing storage', () => {
      const storage = new MemoryStorage();
      for (const bad of ['{bad json', '', 'null', '[]', '42', '"hello"']) {
        storage.setItem(PROGRESSION_STORAGE_KEY, bad);
        const store = new ProgressionStore(storage);
        expect(store.getTotalStars()).toBe(0);
        expect(store.getState().highestUnlockedStage).toBe(0);
      }

      // Partial corruption + prototype pollution attempt
      storage.setItem(
        PROGRESSION_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          highestUnlockedStage: 999,
          stages: {
            '0': { stars: 99, bestScore: 1500, bestCollapseRatio: 1.5, bestShotsUsed: -3 },
            '00': { stars: 1, bestScore: 100, bestCollapseRatio: 0.5, bestShotsUsed: 4 },
            '01': { stars: 3, bestScore: 9999, bestCollapseRatio: 1, bestShotsUsed: 1 },
            '1': { stars: 'invalid', bestScore: 999 },
            '-1': { stars: 3, bestScore: 500 },
            '99': { stars: 3, bestScore: 500 },
            __proto__: { stars: 3, bestScore: 9999 },
            constructor: { stars: 3, bestScore: 9999 },
          },
          endlessBestScore: -50,
          endlessBestSeed: 'not-a-number',
          muted: 'yes',
        }),
      );
      const sanitized = new ProgressionStore(storage).getState();
      expect(sanitized.highestUnlockedStage).toBe(TOTAL_CAMPAIGN_STAGES - 1);
      expect(sanitized.stages[0]).toEqual({
        stars: 3,
        bestScore: 1500,
        bestCollapseRatio: 1,
        bestShotsUsed: 1,
      });
      expect(sanitized.stages[1]).toBeUndefined();
      expect(Object.keys(sanitized.stages)).toEqual(['0']);
      expect(sanitized.endlessBestScore).toBe(0);
      expect(sanitized.endlessBestSeed).toBeNull();
      expect(sanitized.muted).toBe(false);

      // Throwing storage (Safari Private / QuotaExceededError / SecurityError)
      const throwingStorage: StorageLike = {
        getItem() {
          throw new Error('SecurityError');
        },
        setItem() {
          throw new Error('QuotaExceededError');
        },
        removeItem() {
          throw new Error('SecurityError');
        },
      };
      const safeStore = new ProgressionStore(throwingStorage);
      expect(() =>
        safeStore.recordStageVictory(0, { stars: 3, score: 3000, collapseRatio: 0.9, shotsUsed: 1 }),
      ).not.toThrow();
      expect(safeStore.getTotalStars()).toBe(3);
      expect(() => safeStore.reset()).not.toThrow();
    });
  });

  describe('Real-WASM Portrait (402x874) Slingshot Reachability & Stage 1 Straight-Down Pulls', () => {
    function buildPortraitAim(dx: number, dy: number): SlingshotAimState {
      const maxPull = Math.min(Math.max(IPHONE_18_PRO_WIDTH, 320) * 0.42, MAX_SLINGSHOT_DRAG_PX);
      const dist = Math.hypot(dx, dy);
      const power =
        dist <= MIN_SLINGSHOT_DRAG_PX
          ? 0
          : Math.min(1, Math.max(0, (dist - MIN_SLINGSHOT_DRAG_PX) / (maxPull - MIN_SLINGSHOT_DRAG_PX)));
      const aimX = Math.min(1, Math.max(-1, -dx / maxPull));
      const aimY = Math.min(1, Math.max(-0.35, dy / maxPull));
      return {
        startX: 201,
        startY: 630,
        currentX: 201 + dx,
        currentY: 630 + dy,
        aimX,
        aimY,
        power,
        ndcX: 0,
        ndcY: -0.5,
      };
    }

    it('strikes s1_ks_base and collapses Stage 1 Watchtower on straight-down 95/110/120/135/140px portrait pulls, while extreme side drags miss cleanly', () => {
      const stage = CAMPAIGN_STAGES[0]!;
      const rig = new CameraRig(IPHONE_18_PRO_WIDTH, IPHONE_18_PRO_HEIGHT);
      rig.setFraming(stage.cameraTargetY, stage.cameraDistance, true);
      rig.resetOrbit(0.42, 0.28, true);
      const originVec = rig.getLaunchOrigin();
      const origin: Vec3 = { x: originVec.x, y: originVec.y, z: originVec.z };

      const results: Array<{
        dy: number;
        hitBlockId: string | null;
        hitY: number | null;
        fractures: number;
        maxCollapse: number;
        settled: boolean;
      }> = [];
      for (const dy of [95, 110, 120, 135, 140]) {
        const world = new PhysicsWorld();
        world.loadStage(stage);
        try {
          for (let i = 1; i <= 10; i++) {
            world.step(FIXED_DT, i * FIXED_DT);
          }
          const aim = buildPortraitAim(0, dy);
          const vel = computeLaunchVelocity('slug', origin, stage.cameraTargetY, aim);
          const pred = world.predictTrajectory('slug', origin, vel, 100);
          world.fireOrdnance('slug', origin, vel);
          let maxCollapse = 0;
          let fractures = 0;
          let settled = false;
          for (let t = 1; t <= 260; t++) {
            const out = world.step(FIXED_DT, (10 + t) * FIXED_DT);
            fractures += out.fractures.length;
            if (out.collapseRatio > maxCollapse) maxCollapse = out.collapseRatio;
            settled = out.allSettled;
          }
          results.push({
            dy,
            hitBlockId: pred.hitBlockId,
            hitY: pred.hitPoint ? pred.hitPoint.y : null,
            fractures,
            maxCollapse,
            settled,
          });
        } finally {
          world.dispose();
        }
      }
      const diag = results
        .map(
          (r) =>
            `dy=${r.dy}:hit=${r.hitBlockId}@y=${r.hitY?.toFixed(2)},frac=${r.fractures},col=${r.maxCollapse.toFixed(3)}`,
        )
        .join(' | ');
      for (const r of results) {
        expect(r.hitBlockId, `Stage 1 dy=${r.dy}px (${diag})`).toBe('s1_ks_base');
        expect(r.maxCollapse, `Stage 1 dy=${r.dy}px (${diag})`).toBeGreaterThan(0);
      }

      // Extreme side drag (aimX = +1) misses cleanly into the ocean for Defeat/Retry playability
      const worldMiss = new PhysicsWorld();
      worldMiss.loadStage(stage);
      try {
        const missAim = buildPortraitAim(-140, 40);
        const missVel = computeLaunchVelocity('slug', origin, stage.cameraTargetY, missAim);
        const predMiss = worldMiss.predictTrajectory('slug', origin, missVel, 100);
        expect(predMiss.hitBlockId).toBeNull();
      } finally {
        worldMiss.dispose();
      }
    });

    it('reaches every Story-0 base keystone across ALL 12 campaign stages and representative Endless seeds (waves 1 & 5) via real 402x874 portrait slingshot drags', () => {
      const rig = new CameraRig(IPHONE_18_PRO_WIDTH, IPHONE_18_PRO_HEIGHT);
      const yaws = [0, 0.42, -0.42, 0.9, -0.9, Math.PI];
      const pitches = [0.14, 0.28, 0.5];
      const dxs = [-120, -84, -48, -28, -16, -8, 0, 8, 16, 28, 48, 84, 120];
      const dys = [-42, -14, 24, 52, 80, 110, 138];

      const verifyStory0KeystonesReachable = (label: string, stage: StageDefinition) => {
        const keystones = stage.blocks.filter((b) => b.isKeystone || b.shape === 'keystone');
        expect(keystones.length, `${label} has keystones`).toBeGreaterThan(0);
        const minKsY = Math.min(...keystones.map((k) => k.position.y));
        const story0Keystones = keystones.filter((k) => k.position.y <= minKsY + 0.6);

        const world = new PhysicsWorld();
        world.loadStage(stage);
        try {
          for (let i = 1; i <= 5; i++) {
            world.step(FIXED_DT, i * FIXED_DT);
          }

          rig.setFraming(stage.cameraTargetY, stage.cameraDistance, true);
          const remaining = new Set(story0Keystones.map((k) => k.id));

          outer: for (const yaw of yaws) {
            for (const pitch of pitches) {
              rig.resetOrbit(yaw, pitch, true);
              const originVec = rig.getLaunchOrigin();
              const origin: Vec3 = { x: originVec.x, y: originVec.y, z: originVec.z };
              for (const kind of stage.allowedOrdnance) {
                for (const dx of dxs) {
                  for (const dy of dys) {
                    const aim = buildPortraitAim(dx, dy);
                    if (aim.power < 0.08) continue;
                    const vel = computeLaunchVelocity(kind, origin, stage.cameraTargetY, aim);
                    const pred = world.predictTrajectory(kind, origin, vel, 100);
                    if (pred.hitBlockId && remaining.has(pred.hitBlockId)) {
                      remaining.delete(pred.hitBlockId);
                      if (remaining.size === 0) break outer;
                    }
                  }
                }
              }
            }
          }

          expect(
            Array.from(remaining),
            `${label} unreachable Story-0 base keystones`,
          ).toEqual([]);
        } finally {
          world.dispose();
        }
      };

      for (const stage of CAMPAIGN_STAGES) {
        verifyStory0KeystonesReachable(`Campaign S${stage.id} (${stage.name})`, stage);
      }

      for (const seed of [1, 2, 7, 42, 99, 1337, 7777]) {
        verifyStory0KeystonesReachable(`Endless(${seed}, w1)`, generateEndlessStage(seed, 1));
      }
      for (const seed of [1, 42, 7777]) {
        verifyStory0KeystonesReachable(`Endless(${seed}, w5)`, generateEndlessStage(seed, 5));
      }
    });
  });
});
