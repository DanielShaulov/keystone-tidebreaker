import RAPIER from '@dimforge/rapier3d-compat';
import {
  FIXED_DT,
  GRAVITY,
  MATERIALS,
  SETTLE_DURATION_SEC,
  SETTLE_SPEED_THRESHOLD,
} from '../core/constants';
import type {
  BodyPose,
  BlockShape,
  CollapseMetrics,
  ContactImpactEvent,
  FractureEvent,
  MaterialKind,
  OrdnanceExplosionEvent,
  OrdnanceKind,
  PhysicsStepOutput,
  Quat,
  SplashEvent,
  StageDefinition,
  TrajectoryPrediction,
  Vec3,
} from '../core/types';
import { SEA_LEVEL } from '../core/waveMath';
import { BuoyancySystem } from './BuoyancySystem';
import { OrdnanceSystem, WORLD_POS_BOUND, type ActiveProjectile } from './OrdnanceSystem';
import {
  BASE_AIR_ANG_DAMP,
  BASE_AIR_LIN_DAMP,
  CG_BLOCK,
  CG_FOUNDATION,
  StructuralGraph,
  clamp,
  rotateVecByQuat,
  type PhysicsBlockRecord,
} from './StructuralGraph';
import { predictTrajectory as runPredictTrajectory } from './TrajectoryPredictor';

const CONTACT_FORCE_IMPULSE_MIN = 350;
const BLOCK_IMPACT_SPEED_MIN = 0.45;
const IMPACT_PAIR_COOLDOWN_SEC = 0.08;
const MAX_IMPACTS_PER_STEP = 16;
const MIN_HALF_EXTENT = 0.05;
const MIN_BLOCK_SIZE = MIN_HALF_EXTENT * 2;
const MAX_BLOCK_SIZE = 200;

interface StepContactRecord {
  block1: PhysicsBlockRecord | undefined;
  block2: PhysicsBlockRecord | undefined;
  proj1: ActiveProjectile | undefined;
  proj2: ActiveProjectile | undefined;
  col1: RAPIER.Collider | null;
  col2: RAPIER.Collider | null;
  body1: RAPIER.RigidBody | null;
  body2: RAPIER.RigidBody | null;
  impulse: number;
  stressImpulse: number;
  isResting: boolean;
}

let rapierInitPromise: Promise<void> | null = null;

function isCylindricalShape(shape: BlockShape): boolean {
  return shape === 'cylinder' || shape === 'pillar' || shape === 'lantern';
}

function ordnanceToMaterialKind(kind: OrdnanceKind): MaterialKind {
  switch (kind) {
    case 'slug':
    case 'breach':
      return 'steel';
    case 'resonance':
    case 'vortex':
      return 'brass';
  }
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

export class PhysicsWorld {
  private world: RAPIER.World | null = null;
  private eventQueue: RAPIER.EventQueue | null = null;
  private disposed = false;

  private currentStage: StageDefinition | null = null;
  private blocks: PhysicsBlockRecord[] = [];
  private colliderToBlock = new Map<number, PhysicsBlockRecord>();
  private colliderToBlockId = new Map<number, string>();
  private bodyToBlock = new Map<number, PhysicsBlockRecord>();
  private impactCooldowns = new Map<string, number>();
  private stepContactPairIndex = new Map<string, number>();
  private stepContacts: StepContactRecord[] = [];
  private stepContactCount = 0;

  private readonly structuralGraph = new StructuralGraph();
  private readonly buoyancySystem = new BuoyancySystem();
  private readonly ordnanceSystem = new OrdnanceSystem();

  private simTime = 0;
  private shotsFiredCount = 0;
  private settledAccumulatorSec = 0;

  // Reusable scratch objects (zero hot-loop allocations)
  private readonly scratchPos: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchRot: Quat = { x: 0, y: 0, z: 0, w: 1 };
  private readonly scratchVel: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchAngVel: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchPt: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchOff: Vec3 = { x: 0, y: 0, z: 0 };

  public static initRapier(): Promise<void> {
    if (!rapierInitPromise) {
      rapierInitPromise = RAPIER.init().catch((err: unknown) => {
        rapierInitPromise = null;
        throw err;
      });
    }
    return rapierInitPromise;
  }

  public constructor() {
    // World is constructed cleanly on loadStage()
  }

  public loadStage(stage: StageDefinition): void {
    this.cleanupWorld();
    this.disposed = false;
    this.currentStage = stage;

    const world = new RAPIER.World({ x: 0, y: GRAVITY, z: 0 });
    world.timestep = FIXED_DT;
    world.numSolverIterations = 5;
    world.numInternalPgsIterations = 1;
    world.maxCcdSubsteps = 2;

    const eventQueue = new RAPIER.EventQueue(true);
    this.world = world;
    this.eventQueue = eventQueue;

    const forceThreshold = CONTACT_FORCE_IMPULSE_MIN / FIXED_DT;

    for (let i = 0; i < stage.blocks.length; i++) {
      const spec = stage.blocks[i]!;
      const matSpec = MATERIALS[spec.material];
      const isStaticFoundation = Boolean(spec.isStaticFoundation);
      const isKeystone = Boolean(spec.isKeystone || spec.shape === 'keystone');

      const px = clamp(finiteOr(spec.position.x, 0), -WORLD_POS_BOUND, WORLD_POS_BOUND);
      const py = clamp(finiteOr(spec.position.y, 0), -WORLD_POS_BOUND, WORLD_POS_BOUND);
      const pz = clamp(finiteOr(spec.position.z, 0), -WORLD_POS_BOUND, WORLD_POS_BOUND);
      const rotY = finiteOr(spec.rotationY, 0);
      const initRot: Quat = {
        x: 0,
        y: Math.sin(rotY * 0.5),
        z: 0,
        w: Math.cos(rotY * 0.5),
      };

      const sx = clamp(finiteOr(spec.size.x, 1), MIN_BLOCK_SIZE, MAX_BLOCK_SIZE);
      const sy = clamp(finiteOr(spec.size.y, 1), MIN_BLOCK_SIZE, MAX_BLOCK_SIZE);
      const sz = clamp(finiteOr(spec.size.z, 1), MIN_BLOCK_SIZE, MAX_BLOCK_SIZE);

      const hx = Math.max(sx * 0.5, MIN_HALF_EXTENT);
      const hy = Math.max(sy * 0.5, MIN_HALF_EXTENT);
      const hz = Math.max(sz * 0.5, MIN_HALF_EXTENT);

      const bodyDesc = isStaticFoundation
        ? RAPIER.RigidBodyDesc.fixed()
        : RAPIER.RigidBodyDesc.dynamic()
            .setLinearDamping(BASE_AIR_LIN_DAMP)
            .setAngularDamping(BASE_AIR_ANG_DAMP)
            .setCanSleep(true);

      bodyDesc.setTranslation(px, py, pz).setRotation(initRot);
      const body = world.createRigidBody(bodyDesc);

      let colliderDesc: RAPIER.ColliderDesc;
      let storedHx = hx;
      let storedHz = hz;

      if (isCylindricalShape(spec.shape)) {
        const radius = Math.max((sx + sz) * 0.25, MIN_HALF_EXTENT);
        colliderDesc = RAPIER.ColliderDesc.cylinder(hy, radius);
        storedHx = radius;
        storedHz = radius;
      } else {
        colliderDesc = RAPIER.ColliderDesc.cuboid(hx, hy, hz);
      }

      colliderDesc
        .setDensity(matSpec.density)
        .setFriction(matSpec.friction)
        .setRestitution(matSpec.restitution)
        .setCollisionGroups(isStaticFoundation ? CG_FOUNDATION : CG_BLOCK)
        // Projectiles carry COLLISION_EVENTS, so block-vs-projectile events still fire
        // without flooding eventQueue with block-vs-block rubble collision pairs.
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(forceThreshold);

      const collider = world.createCollider(colliderDesc, body);
      const mass = isStaticFoundation ? 0 : body.mass();
      const initiallyInWater = !isStaticFoundation && py - hy < SEA_LEVEL + 0.45;

      const record: PhysicsBlockRecord = {
        index: i,
        id: spec.id,
        spec,
        materialSpec: matSpec,
        body,
        collider,
        isStaticFoundation,
        isKeystone,
        halfExtents: { x: storedHx, y: hy, z: storedHz },
        initialPosition: { x: px, y: py, z: pz },
        initialRotation: initRot,
        initiallyInWater,
        mass,
        boundingRadius: Math.hypot(storedHx, hy, storedHz),
        prevVelX: 0,
        prevVelY: 0,
        prevVelZ: 0,
        prevAngSpeed: 0,
        submergedRatio: initiallyInWater ? clamp((SEA_LEVEL - (py - hy)) / (2 * hy), 0, 1) : 0,
        prevSubmergedRatio: initiallyInWater ? clamp((SEA_LEVEL - (py - hy)) / (2 * hy), 0, 1) : 0,
        lastSplashTimeSec: -Infinity,
        timeInWaterSec: 0,
        fractured: false,
        keystoneTriggered: false,
      };

      this.blocks.push(record);
      this.colliderToBlock.set(collider.handle, record);
      this.colliderToBlockId.set(collider.handle, spec.id);
      this.bodyToBlock.set(body.handle, record);
    }

    this.structuralGraph.build(world, this.blocks);

    // Zero-dt broad-phase warm-up so predictTrajectory() hits immediately on frame 0 with zero drift
    world.timestep = 0;
    world.step();
    world.timestep = FIXED_DT;

    this.simTime = 0;
    this.shotsFiredCount = 0;
    this.settledAccumulatorSec = 0;
    this.impactCooldowns.clear();
  }

  public fireOrdnance(kind: OrdnanceKind, origin: Vec3, velocity: Vec3): string {
    if (!this.world || this.disposed) return '';
    if (
      !Number.isFinite(origin.x) ||
      !Number.isFinite(origin.y) ||
      !Number.isFinite(origin.z) ||
      !Number.isFinite(velocity.x) ||
      !Number.isFinite(velocity.y) ||
      !Number.isFinite(velocity.z)
    ) {
      return '';
    }

    const id = this.ordnanceSystem.fire(this.world, kind, origin, velocity);
    this.shotsFiredCount++;
    this.settledAccumulatorSec = 0;
    return id;
  }

  public detonateActiveBreach(): boolean {
    if (!this.world || this.disposed) return false;
    const detonated = this.ordnanceSystem.detonateActiveBreach(
      this.world,
      this.structuralGraph,
      this.blocks,
    );
    if (detonated) {
      this.settledAccumulatorSec = 0;
    }
    return detonated;
  }

  public hasArmedBreach(): boolean {
    if (!this.world || this.disposed) return false;
    return this.ordnanceSystem.hasArmedBreach();
  }

  public predictTrajectory(
    kind: OrdnanceKind,
    origin: Vec3,
    velocity: Vec3,
    steps = 90,
  ): TrajectoryPrediction {
    if (!this.world || this.disposed) {
      return { points: [], hitPoint: null, hitBlockId: null };
    }
    return runPredictTrajectory(
      this.world,
      this.colliderToBlockId,
      kind,
      origin,
      velocity,
      steps,
      0,
    );
  }

  public step(fixedDt: number, elapsedTimeSec: number): PhysicsStepOutput {
    if (!this.world || !this.eventQueue || this.disposed) {
      return {
        poses: [],
        projectilePoses: [],
        impacts: [],
        splashes: [],
        fractures: [],
        explosions: [],
        collapseRatio: 0,
        activeBodiesCount: 0,
        allSettled: true,
      };
    }

    if (!Number.isFinite(fixedDt) || fixedDt <= 0) {
      return this.buildStepOutput([], [], [], []);
    }

    const dt = clamp(fixedDt, 1 / 240, 0.05);
    const waveTime = Number.isFinite(elapsedTimeSec) ? elapsedTimeSec : this.simTime;
    this.simTime += dt;
    this.world.timestep = dt;

    const impacts: ContactImpactEvent[] = [];
    const splashes: SplashEvent[] = [];
    const fractures: FractureEvent[] = [];
    const explosions: OrdnanceExplosionEvent[] = [];

    // 1. Ordnance pre-step (flush manual detonations, track sticky breach, vortex pull/snap)
    this.ordnanceSystem.preStep(
      this.world,
      dt,
      waveTime,
      this.structuralGraph,
      this.blocks,
      explosions,
      fractures,
    );

    // 2. Buoyancy & hydrodynamic drag update (resets persistent forces & torques every step)
    this.buoyancySystem.update(
      dt,
      waveTime,
      this.blocks,
      this.ordnanceSystem.getActiveProjectiles(),
      splashes,
    );

    // Snapshot pre-step block velocities immediately before world.step() so Newtonian
    // collision bounds capture all ordnance/buoyancy impulses without hot-loop allocations
    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i]!;
      if (b.isStaticFoundation || !b.body.isValid()) {
        b.prevVelX = 0;
        b.prevVelY = 0;
        b.prevVelZ = 0;
        b.prevAngSpeed = 0;
      } else {
        const v = b.body.linvel(this.scratchVel);
        const w = b.body.angvel(this.scratchAngVel);
        b.prevVelX = v.x;
        b.prevVelY = v.y;
        b.prevVelZ = v.z;
        b.prevAngSpeed = Math.hypot(w.x, w.y, w.z);
      }
    }

    // 3. Step Rapier3D WASM simulation
    this.world.step(this.eventQueue);

    // 4. Drain collision start events -> ordnance impact hooks
    this.eventQueue.drainCollisionEvents((h1, h2, started) => {
      if (!started) return;
      const proj1 = this.ordnanceSystem.getProjectileByColliderHandle(h1);
      const proj2 = this.ordnanceSystem.getProjectileByColliderHandle(h2);
      const block1 = this.colliderToBlock.get(h1);
      const block2 = this.colliderToBlock.get(h2);

      if (proj1 && block2) {
        this.ordnanceSystem.onCollision(
          proj1,
          block2,
          this.simTime,
          this.structuralGraph,
          this.blocks,
          explosions,
          fractures,
        );
      } else if (proj2 && block1) {
        this.ordnanceSystem.onCollision(
          proj2,
          block1,
          this.simTime,
          this.structuralGraph,
          this.blocks,
          explosions,
          fractures,
        );
      }
    });

    // 5. Drain contact force events -> convert Force (N) * dt -> Impulse (N*s),
    // deduplicating same-tick multi-substep events per canonical collider pair so Rapier's
    // maxCcdSubsteps = 2 never double-accumulates stress or masks impacts behind Substep 1 cooldowns.
    // Copy ALL fields synchronously inside callback (TempContactForceEvent freed on callback return!)
    this.stepContactPairIndex.clear();
    this.stepContactCount = 0;
    const absG = Math.abs(GRAVITY);

    this.eventQueue.drainContactForceEvents((ev) => {
      const h1 = ev.collider1();
      const h2 = ev.collider2();
      const forceMag = ev.totalForceMagnitude();
      if (!Number.isFinite(forceMag) || forceMag <= 0) return;

      let impulse = forceMag * dt;
      if (!Number.isFinite(impulse) || impulse < 150) return;

      const block1 = this.colliderToBlock.get(h1);
      const block2 = this.colliderToBlock.get(h2);
      const proj1 = this.ordnanceSystem.getProjectileByColliderHandle(h1);
      const proj2 = this.ordnanceSystem.getProjectileByColliderHandle(h2);

      const col1 = block1?.collider ?? proj1?.collider;
      const col2 = block2?.collider ?? proj2?.collider;
      if (!col1 || !col2 || !col1.isValid() || !col2.isValid()) return;

      const body1 = block1?.body ?? proj1?.body;
      const body2 = block2?.body ?? proj2?.body;
      if (!body1 || !body2 || !body1.isValid() || !body2.isValid()) return;

      // Physically bound contact impulses against Rapier CCD substep force inflation:
      // When CCD resolves contact over a short remaining substep dt_sub << dt, Rapier reports
      // totalForceMagnitude() = J / dt_sub on EVERY active contact in the collision island,
      // inflating forceMag * dt by dt / dt_sub (24x-565x) on both projectile and block-vs-block pairs.
      const proj = proj1 ?? proj2;
      let isRestingBlockContact = false;

      if (proj) {
        const otherBlock = proj === proj1 ? block2 : block1;
        const pvx = proj.prevVel.x;
        const pvy = proj.prevVel.y;
        const pvz = proj.prevVel.z;
        let approachSpeed = Math.hypot(pvx, pvy, pvz);
        if (otherBlock && !otherBlock.isStaticFoundation && otherBlock.body.isValid()) {
          const preRelSpeed = Math.hypot(
            pvx - otherBlock.prevVelX,
            pvy - otherBlock.prevVelY,
            pvz - otherBlock.prevVelZ,
          );
          if (preRelSpeed > approachSpeed) {
            approachSpeed = preRelSpeed;
          }
          const bv = otherBlock.body.linvel(this.scratchVel);
          const postRelSpeed = Math.hypot(pvx - bv.x, pvy - bv.y, pvz - bv.z);
          if (postRelSpeed > approachSpeed) {
            approachSpeed = postRelSpeed;
          }
        }
        const maxPhysImpulse =
          proj.spec.mass * Math.max(approachSpeed, 1.0) * (1 + proj.spec.restitution) * 1.25;
        if (impulse > maxPhysImpulse) {
          impulse = maxPhysImpulse;
        }
      } else if (block1 && block2) {
        const mEff = block1.isStaticFoundation
          ? block2.mass
          : block2.isStaticFoundation
            ? block1.mass
            : (block1.mass * block2.mass) / Math.max(1e-6, block1.mass + block2.mass);
        const minDynMass = block1.isStaticFoundation
          ? block2.mass
          : block2.isStaticFoundation
            ? block1.mass
            : Math.min(block1.mass, block2.mass);
        const vRelPre = Math.hypot(
          block1.prevVelX - block2.prevVelX,
          block1.prevVelY - block2.prevVelY,
          block1.prevVelZ - block2.prevVelZ,
        );
        const rotTipPre =
          block1.prevAngSpeed * block1.boundingRadius +
          block2.prevAngSpeed * block2.boundingRadius;
        const closingSpeed = vRelPre + rotTipPre;
        const rest = Math.max(block1.materialSpec.restitution, block2.materialSpec.restitution);
        const collisionBound = mEff * (closingSpeed + absG * dt * 2) * (1 + rest) * 1.5;
        const weightBound = minDynMass * absG * dt * 2.5;
        const maxPhysImpulse = Math.max(collisionBound, weightBound);
        if (impulse > maxPhysImpulse) {
          impulse = maxPhysImpulse;
        }
        // Motionless resting contacts (static weight, unbonded rubble sitting on a tower,
        // or diagonal flush-grid corners) are static loads, not dynamic impact impulses.
        if (closingSpeed < BLOCK_IMPACT_SPEED_MIN) {
          isRestingBlockContact = true;
        }
      }

      // Soft-sticking Breach Charges and arming Vortex Imploders must not shatter host bonds
      // on contact before detonation or implosion begins (audio/VFX still receive capped impulse).
      const isSoftAttachContact =
        proj1?.kind === 'breach' ||
        proj2?.kind === 'breach' ||
        proj1?.kind === 'vortex' ||
        proj2?.kind === 'vortex';
      const stressImpulse = isSoftAttachContact || isRestingBlockContact ? 0 : impulse;

      const handleKey = h1 < h2 ? `${h1}|${h2}` : `${h2}|${h1}`;
      const existingIdx = this.stepContactPairIndex.get(handleKey);
      if (existingIdx !== undefined) {
        const entry = this.stepContacts[existingIdx]!;
        if (impulse > entry.impulse) entry.impulse = impulse;
        if (stressImpulse > entry.stressImpulse) entry.stressImpulse = stressImpulse;
        entry.isResting = entry.isResting && isRestingBlockContact;
      } else {
        const idx = this.stepContactCount++;
        let entry = this.stepContacts[idx];
        if (!entry) {
          entry = {
            block1: undefined,
            block2: undefined,
            proj1: undefined,
            proj2: undefined,
            col1: null,
            col2: null,
            body1: null,
            body2: null,
            impulse: 0,
            stressImpulse: 0,
            isResting: false,
          };
          this.stepContacts[idx] = entry;
        }
        entry.block1 = block1;
        entry.block2 = block2;
        entry.proj1 = proj1;
        entry.proj2 = proj2;
        entry.col1 = col1;
        entry.col2 = col2;
        entry.body1 = body1;
        entry.body2 = body2;
        entry.impulse = impulse;
        entry.stressImpulse = stressImpulse;
        entry.isResting = isRestingBlockContact;
        this.stepContactPairIndex.set(handleKey, idx);
      }
    });

    const hasFired = this.shotsFiredCount > 0;
    for (let i = 0; i < this.stepContactCount; i++) {
      const entry = this.stepContacts[i]!;
      const block1 = entry.block1;
      const block2 = entry.block2;
      const proj1 = entry.proj1;
      const proj2 = entry.proj2;
      const col1 = entry.col1;
      const col2 = entry.col2;
      const body1 = entry.body1;
      const body2 = entry.body2;
      const impulse = entry.impulse;
      const stressImpulse = entry.stressImpulse;
      const isResting = entry.isResting;

      // Clear references immediately so no WASM wrapper survives across steps
      entry.block1 = undefined;
      entry.block2 = undefined;
      entry.proj1 = undefined;
      entry.proj2 = undefined;
      entry.col1 = null;
      entry.col2 = null;
      entry.body1 = null;
      entry.body2 = null;
      entry.isResting = false;

      if (!col1 || !col2 || !col1.isValid() || !col2.isValid()) continue;
      if (!body1 || !body2 || !body1.isValid() || !body2.isValid()) continue;

      const stress1 =
        block1 !== undefined &&
        this.structuralGraph.canAcceptImpactStress(block1, stressImpulse, this.simTime, hasFired);
      const stress2 =
        block2 !== undefined &&
        this.structuralGraph.canAcceptImpactStress(block2, stressImpulse, this.simTime, hasFired);

      // Evaluate ContactImpactEvent filters BEFORE calling world.contactPair()
      let emitImpact = false;
      let pairKey = '';
      const id1 = block1?.id ?? proj1?.id;
      const id2 = block2?.id ?? proj2?.id;
      if (!isResting && impulse >= CONTACT_FORCE_IMPULSE_MIN && id1 !== undefined && id2 !== undefined) {
        const v1 = body1.linvel(this.scratchVel);
        const v2 = body2.linvel(this.scratchAngVel);
        const relSpeed = Math.hypot(v1.x - v2.x, v1.y - v2.y, v1.z - v2.z);

        const passesSpeed = !(relSpeed < 0.45 && impulse < 2500);
        const passesGrace = !(this.shotsFiredCount === 0 && this.simTime < 0.15 && relSpeed < 0.8);
        if (passesSpeed && passesGrace) {
          pairKey = id1 < id2 ? `${id1}|${id2}` : `${id2}|${id1}`;
          const lastTime = this.impactCooldowns.get(pairKey);
          if (lastTime === undefined || this.simTime - lastTime >= IMPACT_PAIR_COOLDOWN_SEC) {
            emitImpact = true;
          }
        }
      }

      if (!stress1 && !stress2 && !emitImpact) continue;

      // Lazy WASM contactPair extraction only for events that passed stress or impact gates
      const contactPos = this.extractWorldContactPosition(col1, col2);

      if (stress1) {
        this.structuralGraph.recordImpactImpulse(
          block1,
          stressImpulse,
          contactPos,
          this.simTime,
          hasFired,
        );
      }
      if (stress2) {
        this.structuralGraph.recordImpactImpulse(
          block2,
          stressImpulse,
          contactPos,
          this.simTime,
          hasFired,
        );
      }

      if (!emitImpact) continue;

      this.impactCooldowns.set(pairKey, this.simTime);

      const materialA: MaterialKind = block1
        ? block1.spec.material
        : ordnanceToMaterialKind(proj1!.kind);
      const materialB: MaterialKind = block2
        ? block2.spec.material
        : ordnanceToMaterialKind(proj2!.kind);

      impacts.push({
        position: contactPos,
        impulse,
        materialA,
        materialB,
      });
    }
    this.stepContactPairIndex.clear();
    this.stepContactCount = 0;

    if (impacts.length > MAX_IMPACTS_PER_STEP) {
      impacts.sort((a, b) => b.impulse - a.impulse);
      impacts.length = MAX_IMPACTS_PER_STEP;
    }

    // 6. Structural bond evaluation (deformation + impulse + topology cantilever/overload + keystone cascade)
    this.structuralGraph.evaluate(dt, this.simTime, this.shotsFiredCount > 0, fractures);

    // 7. Retire expired/OOB/submerged ordnance bodies
    this.ordnanceSystem.postStep(this.world);

    // 8. Evaluate settling accumulator & assemble PhysicsStepOutput
    const output = this.buildStepOutput(impacts, splashes, fractures, explosions, dt);
    return output;
  }

  public getCollapseMetrics(): CollapseMetrics {
    if (!this.world || this.disposed || !this.currentStage) {
      return {
        collapseRatio: 0,
        totalMass: 0,
        collapsedMass: 0,
        submergedCount: 0,
        totalCount: 0,
      };
    }

    const foundationHeight = clamp(
      finiteOr(this.currentStage.foundationHeight, 0),
      -WORLD_POS_BOUND,
      WORLD_POS_BOUND,
    );
    let totalMass = 0;
    let collapsedMass = 0;
    let submergedCount = 0;
    let totalCount = 0;

    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i]!;
      if (b.isStaticFoundation) continue;

      totalCount++;
      totalMass += b.mass;

      if (!b.body.isValid()) {
        collapsedMass += b.mass;
        continue;
      }

      const pos = b.body.translation(this.scratchPos);
      const rot = b.body.rotation(this.scratchRot);

      if (b.submergedRatio >= 0.25) {
        submergedCount++;
      }

      const dropY = b.initialPosition.y - pos.y;
      const initAboveFound = Math.max(0, b.initialPosition.y - foundationHeight);
      const horizDisp = Math.hypot(
        pos.x - b.initialPosition.x,
        pos.z - b.initialPosition.z,
      );
      const upDot = clamp(1 - 2 * (rot.x * rot.x + rot.z * rot.z), -1, 1);
      const tiltRad = Math.acos(upDot);

      let collapsed = false;
      if (b.initiallyInWater) {
        collapsed = b.fractured && (dropY >= 0.6 || tiltRad >= 0.55 || horizDisp >= 1.2);
      } else {
        const inOcean = b.submergedRatio >= 0.25 || pos.y <= SEA_LEVEL + 0.25;
        const fellOffPlinth = pos.y < foundationHeight - 0.15;
        const pancaked = dropY >= Math.max(1.35, initAboveFound * 0.38);
        const toppled = tiltRad >= 0.72 && (b.fractured || dropY >= 0.25 || horizDisp >= 0.45);
        const blastedOff =
          b.fractured &&
          horizDisp >= Math.max(2.6, Math.max(b.halfExtents.x * 2, b.halfExtents.z * 2) * 1.15);

        collapsed = inOcean || fellOffPlinth || pancaked || toppled || blastedOff;
      }

      if (collapsed) {
        collapsedMass += b.mass;
      }
    }

    return {
      collapseRatio: totalMass > 0 ? clamp(collapsedMass / totalMass, 0, 1) : 0,
      totalMass,
      collapsedMass,
      submergedCount,
      totalCount,
    };
  }

  public dispose(): void {
    this.cleanupWorld();
    this.disposed = true;
  }

  private buildStepOutput(
    impacts: ContactImpactEvent[],
    splashes: SplashEvent[],
    fractures: FractureEvent[],
    explosions: OrdnanceExplosionEvent[],
    dtForSettle = 0,
  ): PhysicsStepOutput {
    const poses: BodyPose[] = [];
    let activeBodiesCount = 0;
    let isQuietTick = this.ordnanceSystem.getActiveCount() === 0;

    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i]!;
      if (!b.body.isValid()) continue;

      const pos = b.body.translation(this.scratchPos);
      const rot = b.body.rotation(this.scratchRot);
      const vel = b.body.linvel(this.scratchVel);
      const angVel = b.body.angvel(this.scratchAngVel);

      const linSpeed = Math.hypot(vel.x, vel.y, vel.z);
      const angSpeed = Math.hypot(angVel.x, angVel.y, angVel.z);
      const sleeping = b.isStaticFoundation ? true : b.body.isSleeping();

      poses.push({
        id: b.id,
        position: { x: pos.x, y: pos.y, z: pos.z },
        rotation: { x: rot.x, y: rot.y, z: rot.z, w: rot.w },
        linearSpeed: linSpeed,
        submergedRatio: b.submergedRatio,
        sleeping,
        fractured: b.fractured,
      });

      if (!b.isStaticFoundation) {
        if (!sleeping) {
          activeBodiesCount++;
        }

        if (isQuietTick) {
          const isCalmFloat =
            b.materialSpec.buoyancyDensityRatio < 1.0 &&
            b.submergedRatio >= 0.25 &&
            b.timeInWaterSec >= 0.9 &&
            linSpeed <= 1.25 &&
            angSpeed <= 1.0;

          const bodyQuiet =
            sleeping ||
            (linSpeed <= SETTLE_SPEED_THRESHOLD && angSpeed <= 0.35) ||
            pos.y <= -12.0 ||
            isCalmFloat;

          if (!bodyQuiet) {
            isQuietTick = false;
          }
        }
      }
    }

    if (dtForSettle > 0) {
      if (isQuietTick) {
        this.settledAccumulatorSec += dtForSettle;
      } else {
        this.settledAccumulatorSec = 0;
      }
    }

    const metrics = this.getCollapseMetrics();
    const projectilePoses = this.ordnanceSystem.collectPoses();

    return {
      poses,
      projectilePoses,
      impacts,
      splashes,
      fractures,
      explosions,
      collapseRatio: metrics.collapseRatio,
      activeBodiesCount,
      allSettled: this.settledAccumulatorSec >= SETTLE_DURATION_SEC,
    };
  }

  private extractWorldContactPosition(
    c1: RAPIER.Collider,
    c2: RAPIER.Collider,
  ): Vec3 {
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    let count = 0;

    if (this.world) {
      this.world.contactPair(c1, c2, (manifold, flipped) => {
        const numSolver = manifold.numSolverContacts();
        for (let i = 0; i < numSolver; i++) {
          const pt = manifold.solverContactPoint(i, this.scratchPt);
          if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y) && Number.isFinite(pt.z)) {
            sumX += pt.x;
            sumY += pt.y;
            sumZ += pt.z;
            count++;
          }
        }

        if (count === 0) {
          const numContacts = manifold.numContacts();
          const refCol = flipped ? c2 : c1;
          const refPos = refCol.translation();
          const refRot = refCol.rotation();
          for (let i = 0; i < numContacts; i++) {
            const lp = manifold.localContactPoint1(i, this.scratchPt);
            if (lp) {
              const wp = rotateVecByQuat(refRot, lp, this.scratchOff);
              sumX += refPos.x + wp.x;
              sumY += refPos.y + wp.y;
              sumZ += refPos.z + wp.z;
              count++;
            }
          }
        }
      });
    }

    if (count > 0) {
      const inv = 1 / count;
      return { x: sumX * inv, y: sumY * inv, z: sumZ * inv };
    }

    const p1 = c1.translation();
    const p2 = c2.translation();
    return {
      x: 0.5 * (p1.x + p2.x),
      y: 0.5 * (p1.y + p2.y),
      z: 0.5 * (p1.z + p2.z),
    };
  }

  private cleanupWorld(): void {
    this.structuralGraph.clear();
    this.ordnanceSystem.clear();
    this.blocks = [];
    this.colliderToBlock.clear();
    this.colliderToBlockId.clear();
    this.bodyToBlock.clear();
    this.impactCooldowns.clear();
    this.stepContactPairIndex.clear();
    this.stepContacts.length = 0;
    this.stepContactCount = 0;
    this.currentStage = null;
    this.simTime = 0;
    this.shotsFiredCount = 0;
    this.settledAccumulatorSec = 0;

    if (this.eventQueue) {
      this.eventQueue.free();
      this.eventQueue = null;
    }
    if (this.world) {
      this.world.free();
      this.world = null;
    }
  }
}
