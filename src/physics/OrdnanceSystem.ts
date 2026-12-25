import RAPIER from '@dimforge/rapier3d-compat';
import { ORDNANCE } from '../core/constants';
import type {
  FractureEvent,
  OrdnanceExplosionEvent,
  OrdnanceKind,
  OrdnanceSpec,
  ProjectilePose,
  Quat,
  Vec3,
} from '../core/types';
import { sampleWaveHeight } from '../core/waveMath';
import type { BuoyancyProjectileView } from './BuoyancySystem';
import {
  CG_INACTIVE,
  CG_PROJECTILE,
  clamp,
  conjQuat,
  mulQuat,
  rotateVecByQuat,
  rotateVecByQuatConj,
  type PhysicsBlockRecord,
  type StructuralGraph,
} from './StructuralGraph';

export const MAX_LAUNCH_SPEED = 120;
export const WORLD_POS_BOUND = 1000;

const VORTEX_IMPLOSION_DURATION = 0.55;
const VORTEX_MIDAIR_ARM_SEC = 1.6;
const RESONANCE_BOUNCE_COOLDOWN = 0.06;
const RESONANCE_MAX_BOUNCES = 6;
const OOB_RADIUS = 140;
const ZERO_VEC: Vec3 = { x: 0, y: 0, z: 0 };

export interface ActiveProjectile extends BuoyancyProjectileView {
  readonly id: string;
  readonly kind: OrdnanceKind;
  readonly spec: OrdnanceSpec;
  readonly collider: RAPIER.Collider;
  readonly colliderHandle: number;
  armed: boolean;
  fuseRemaining: number;
  age: number;
  prevSpeed: number;
  prevVel: Vec3;
  hasImpacted: boolean;
  timeSinceImpact: number;
  bounceCount: number;
  lastBounceTime: number;
  hostBlock: PhysicsBlockRecord | null;
  localOffset: Vec3;
  localRot: Quat;
  corePos: Vec3;
}

export class OrdnanceSystem {
  private nextId = 0;
  private projectiles: ActiveProjectile[] = [];
  private colliderToProjectile = new Map<number, ActiveProjectile>();
  private pendingExplosions: OrdnanceExplosionEvent[] = [];
  private pendingFractures: FractureEvent[] = [];

  private readonly scratchPos: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchRot: Quat = { x: 0, y: 0, z: 0, w: 1 };
  private readonly scratchVel: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchBlockPos: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchBlockVel: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchOff: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchHostRot: Quat = { x: 0, y: 0, z: 0, w: 1 };
  private readonly scratchWorldRot: Quat = { x: 0, y: 0, z: 0, w: 1 };

  public clear(): void {
    this.nextId = 0;
    this.projectiles = [];
    this.colliderToProjectile.clear();
    this.pendingExplosions = [];
    this.pendingFractures = [];
  }

  public getActiveProjectiles(): readonly ActiveProjectile[] {
    return this.projectiles;
  }

  public getActiveCount(): number {
    let count = 0;
    for (let i = 0; i < this.projectiles.length; i++) {
      if (!this.projectiles[i]!.retired) count++;
    }
    return count;
  }

  public getProjectileByColliderHandle(handle: number): ActiveProjectile | undefined {
    return this.colliderToProjectile.get(handle);
  }

  public hasArmedBreach(): boolean {
    for (let i = 0; i < this.projectiles.length; i++) {
      const p = this.projectiles[i]!;
      if (p.kind === 'breach' && p.armed && !p.retired) return true;
    }
    return false;
  }

  public fire(
    world: RAPIER.World,
    kind: OrdnanceKind,
    origin: Vec3,
    velocity: Vec3,
  ): string {
    const spec = ORDNANCE[kind];
    const ox = clamp(Number.isFinite(origin.x) ? origin.x : 0, -WORLD_POS_BOUND, WORLD_POS_BOUND);
    const oy = clamp(Number.isFinite(origin.y) ? origin.y : 5, -WORLD_POS_BOUND, WORLD_POS_BOUND);
    const oz = clamp(Number.isFinite(origin.z) ? origin.z : 20, -WORLD_POS_BOUND, WORLD_POS_BOUND);

    let vx = Number.isFinite(velocity.x) ? velocity.x : 0;
    let vy = Number.isFinite(velocity.y) ? velocity.y : 0;
    let vz = Number.isFinite(velocity.z) ? velocity.z : -spec.launchSpeedMin;

    let speed = Math.hypot(vx, vy, vz);
    if (!Number.isFinite(speed)) {
      const maxAbs = Math.max(Math.abs(vx), Math.abs(vy), Math.abs(vz));
      if (maxAbs > 0) {
        vx /= maxAbs;
        vy /= maxAbs;
        vz /= maxAbs;
        speed = Math.hypot(vx, vy, vz);
        if (speed > 0) {
          const scale = MAX_LAUNCH_SPEED / speed;
          vx *= scale;
          vy *= scale;
          vz *= scale;
        }
      } else {
        vx = 0;
        vy = 0;
        vz = 0;
      }
    } else if (speed > MAX_LAUNCH_SPEED) {
      const scale = MAX_LAUNCH_SPEED / speed;
      vx *= scale;
      vy *= scale;
      vz *= scale;
    }

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(ox, oy, oz)
      .setLinvel(vx, vy, vz)
      .setGravityScale(spec.gravityScale)
      .setCcdEnabled(true)
      .setLinearDamping(0)
      .setAngularDamping(0.05)
      .setCanSleep(false);

    const body = world.createRigidBody(bodyDesc);

    const colliderDesc = RAPIER.ColliderDesc.ball(spec.radius)
      .setMass(spec.mass)
      .setRestitution(spec.restitution)
      .setFriction(spec.friction)
      .setCollisionGroups(CG_PROJECTILE)
      .setActiveEvents(
        RAPIER.ActiveEvents.COLLISION_EVENTS | RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS,
      )
      .setContactForceEventThreshold(500);

    if (kind === 'resonance') {
      colliderDesc.setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max);
      colliderDesc.setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min);
    }

    const collider = world.createCollider(colliderDesc, body);
    const id = `proj_${++this.nextId}`;

    const proj: ActiveProjectile = {
      id,
      kind,
      spec,
      body,
      collider,
      colliderHandle: collider.handle,
      radius: spec.radius,
      mass: spec.mass,
      armed: kind === 'resonance',
      fuseRemaining: kind === 'resonance' ? spec.fuseTime : 0,
      age: 0,
      prevSpeed: Math.hypot(vx, vy, vz),
      prevVel: { x: vx, y: vy, z: vz },
      hasImpacted: false,
      timeSinceImpact: 0,
      bounceCount: 0,
      lastBounceTime: -Infinity,
      attached: false,
      retired: false,
      wasSubmerged: false,
      timeSubmergedSec: 0,
      lastSplashTimeSec: -Infinity,
      hostBlock: null,
      localOffset: { x: 0, y: 0, z: 0 },
      localRot: { x: 0, y: 0, z: 0, w: 1 },
      corePos: { x: ox, y: oy, z: oz },
    };

    this.projectiles.push(proj);
    this.colliderToProjectile.set(collider.handle, proj);
    return id;
  }

  public detonateActiveBreach(
    world: RAPIER.World,
    structuralGraph: StructuralGraph,
    blocks: readonly PhysicsBlockRecord[],
  ): boolean {
    for (let i = 0; i < this.projectiles.length; i++) {
      const proj = this.projectiles[i]!;
      if (proj.kind === 'breach' && proj.armed && !proj.retired) {
        this.syncAttachedBreachPose(proj);
        this.detonateBreach(
          world,
          proj,
          structuralGraph,
          blocks,
          this.pendingExplosions,
          this.pendingFractures,
        );
        this.pruneRetired(world);
        return true;
      }
    }
    return false;
  }

  public preStep(
    world: RAPIER.World,
    fixedDt: number,
    elapsedTimeSec: number,
    structuralGraph: StructuralGraph,
    blocks: readonly PhysicsBlockRecord[],
    outExplosions: OrdnanceExplosionEvent[],
    outFractures: FractureEvent[],
  ): void {
    // Flush any buffered events from out-of-band detonateActiveBreach() calls
    if (this.pendingExplosions.length > 0) {
      for (let i = 0; i < this.pendingExplosions.length; i++) {
        outExplosions.push(this.pendingExplosions[i]!);
      }
      this.pendingExplosions.length = 0;
    }
    if (this.pendingFractures.length > 0) {
      for (let i = 0; i < this.pendingFractures.length; i++) {
        outFractures.push(this.pendingFractures[i]!);
      }
      this.pendingFractures.length = 0;
    }

    for (let i = 0; i < this.projectiles.length; i++) {
      const proj = this.projectiles[i]!;
      if (proj.retired || !proj.body.isValid()) continue;

      proj.age += fixedDt;
      if (proj.hasImpacted) {
        proj.timeSinceImpact += fixedDt;
      }

      const vel = proj.body.linvel(this.scratchVel);
      proj.prevSpeed = Math.hypot(vel.x, vel.y, vel.z);
      proj.prevVel.x = vel.x;
      proj.prevVel.y = vel.y;
      proj.prevVel.z = vel.z;

      if (proj.kind === 'breach' && proj.armed && proj.attached) {
        this.syncAttachedBreachPose(proj);
        proj.fuseRemaining = Math.max(0, proj.fuseRemaining - fixedDt);
        if (proj.fuseRemaining <= 0) {
          this.detonateBreach(world, proj, structuralGraph, blocks, outExplosions, outFractures);
        }
      } else if (proj.kind === 'resonance') {
        proj.fuseRemaining = Math.max(0, proj.fuseRemaining - fixedDt);
      } else if (proj.kind === 'vortex') {
        if (!proj.armed) {
          const pos = proj.body.translation(this.scratchPos);
          const waveY = sampleWaveHeight(pos.x, pos.z, elapsedTimeSec);
          if (pos.y <= waveY + 0.5 || proj.age >= VORTEX_MIDAIR_ARM_SEC) {
            this.armVortex(proj, pos);
          }
        }
        if (proj.armed && !proj.retired) {
          proj.fuseRemaining = Math.max(0, proj.fuseRemaining - fixedDt);
          if (proj.fuseRemaining > 0) {
            this.applyVortexImplosionPull(proj, fixedDt, structuralGraph, blocks, outFractures);
          } else {
            this.snapVortex(world, proj, structuralGraph, blocks, outExplosions, outFractures);
          }
        }
      }
    }
  }

  public onCollision(
    proj: ActiveProjectile,
    hostBlock: PhysicsBlockRecord,
    simTime: number,
    structuralGraph: StructuralGraph,
    blocks: readonly PhysicsBlockRecord[],
    outExplosions: OrdnanceExplosionEvent[],
    outFractures: FractureEvent[],
  ): void {
    if (proj.retired || !proj.body.isValid()) return;

    const pos = proj.body.translation(this.scratchPos);
    const vel = proj.body.linvel(this.scratchVel);
    const currSpeed = Math.hypot(vel.x, vel.y, vel.z);
    const impactSpeed = Math.max(currSpeed, proj.prevSpeed);

    switch (proj.kind) {
      case 'slug': {
        if (!proj.hasImpacted) {
          proj.hasImpacted = true;
          proj.timeSinceImpact = 0;
          if (impactSpeed >= 6.0) {
            const impactPos: Vec3 = { x: pos.x, y: pos.y, z: pos.z };
            // 1. Shear structural bonds at impact site first
            structuralGraph.applyExplosionShockwave(
              impactPos,
              proj.spec.blastRadius,
              proj.spec.impulseForce,
              'slug',
              outFractures,
            );

            // 2. Transfer kinetic momentum that was absorbed by pre-fracture rigid joints
            //    directly into the struck dynamic block (blasts sheared pillars/keystones out)
            if (!hostBlock.isStaticFoundation && hostBlock.body.isValid()) {
              const pvx = proj.prevVel.x;
              const pvy = proj.prevVel.y;
              const pvz = proj.prevVel.z;
              const pSpeed = Math.hypot(pvx, pvy, pvz);
              if (pSpeed > 1.0) {
                const invP = 1 / pSpeed;
                const dirX = pvx * invP;
                const dirY = pvy * invP;
                const dirZ = pvz * invP;
                const rawJ = proj.spec.mass * pSpeed * 0.92 + proj.spec.impulseForce;
                const effJ = Math.min(rawJ, hostBlock.mass * 24.0);
                hostBlock.body.applyImpulse(
                  { x: dirX * effJ, y: dirY * effJ, z: dirZ * effJ },
                  true,
                );
                // Off-center impact lever torque so sheared columns kick out & tumble
                const hPos = hostBlock.body.translation(this.scratchBlockPos);
                const rx = impactPos.x - hPos.x;
                const ry = impactPos.y - hPos.y;
                const rz = impactPos.z - hPos.z;
                const tx = (ry * dirZ - rz * dirY) * effJ * 0.55 + -dirZ * effJ * 0.18;
                const ty = (rz * dirX - rx * dirZ) * effJ * 0.55;
                const tz = (rx * dirY - ry * dirX) * effJ * 0.55 + dirX * effJ * 0.18;
                hostBlock.body.applyTorqueImpulse({ x: tx, y: ty, z: tz }, true);
              }
            }

            // 3. Secondary localized AP spall kick within blastRadius
            this.applyRadialImpulse(
              impactPos,
              proj.spec.blastRadius,
              proj.spec.explosionForce * 0.45,
              1.4,
              0.12,
              10.0,
              blocks,
            );

            outExplosions.push({
              kind: 'slug',
              position: impactPos,
              radius: proj.spec.blastRadius,
              strength: proj.spec.explosionForce,
            });
          }
        }
        break;
      }

      case 'breach': {
        if (!proj.attached) {
          this.attachBreach(proj, hostBlock);
        }
        break;
      }

      case 'resonance': {
        if (
          proj.bounceCount < RESONANCE_MAX_BOUNCES &&
          simTime - proj.lastBounceTime >= RESONANCE_BOUNCE_COOLDOWN
        ) {
          proj.hasImpacted = true;
          proj.bounceCount++;
          proj.lastBounceTime = simTime;
          const decay = Math.pow(0.85, proj.bounceCount - 1);
          const pingPos: Vec3 = { x: pos.x, y: pos.y, z: pos.z };
          const strength = proj.spec.explosionForce * decay;
          const visualRadius = proj.spec.blastRadius * (0.7 + 0.3 * decay);

          structuralGraph.applyExplosionShockwave(
            pingPos,
            proj.spec.blastRadius,
            strength,
            'resonance',
            outFractures,
          );
          structuralGraph.applyHostResonanceShear(hostBlock, strength, pingPos, outFractures);

          this.applyRadialImpulse(
            pingPos,
            proj.spec.blastRadius,
            proj.spec.impulseForce * 0.35 * decay,
            1.35,
            0.12,
            10.0,
            blocks,
          );

          outExplosions.push({
            kind: 'resonance',
            position: pingPos,
            radius: visualRadius,
            strength,
          });

          // Preserve lively ricochet speed on bounces 1..3
          if (proj.bounceCount <= 3 && currSpeed > 0.5 && currSpeed < 10.5) {
            const boost = 10.5 / currSpeed;
            proj.body.setLinvel(
              { x: vel.x * boost, y: vel.y * boost, z: vel.z * boost },
              true,
            );
          }
        }
        break;
      }

      case 'vortex': {
        if (!proj.armed) {
          this.armVortex(proj, pos);
        }
        break;
      }
    }
  }

  public postStep(world: RAPIER.World): void {
    for (let i = 0; i < this.projectiles.length; i++) {
      const proj = this.projectiles[i]!;
      if (proj.retired) continue;

      if (!proj.body.isValid()) {
        proj.retired = true;
        continue;
      }

      // Re-sync attached Breach Charge to tick-N host pose after world.step()
      // so OOB checks and collectPoses() have zero 1-tick lag behind dynamic hosts
      if (proj.kind === 'breach' && proj.attached && proj.armed) {
        this.syncAttachedBreachPose(proj);
      }

      const pos = proj.body.translation(this.scratchPos);
      const vel = proj.body.linvel(this.scratchVel);
      const speed = Math.hypot(vel.x, vel.y, vel.z);
      const distFromOrigin = Math.hypot(pos.x, pos.y, pos.z);

      if (distFromOrigin > OOB_RADIUS || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
        proj.retired = true;
        continue;
      }

      switch (proj.kind) {
        case 'slug':
          if (
            proj.timeSinceImpact >= 1.8 ||
            (proj.hasImpacted && proj.timeSinceImpact >= 0.15 && speed < 1.0) ||
            pos.y < -6.0 ||
            proj.age > 6.0
          ) {
            proj.retired = true;
          }
          break;
        case 'breach':
          if (!proj.attached && (proj.timeSubmergedSec > 0.6 || pos.y < -8.0 || proj.age > 6.0)) {
            proj.retired = true;
          }
          break;
        case 'resonance':
          if (
            proj.bounceCount >= RESONANCE_MAX_BOUNCES ||
            proj.fuseRemaining <= 0 ||
            proj.timeSubmergedSec > 0.5 ||
            pos.y < -8.0 ||
            proj.age > 6.0
          ) {
            proj.retired = true;
          }
          break;
        case 'vortex':
          if (!proj.armed && (pos.y < -10.0 || proj.age > 7.0)) {
            proj.retired = true;
          }
          break;
      }
    }

    this.pruneRetired(world);
  }

  public collectPoses(): ProjectilePose[] {
    const poses: ProjectilePose[] = [];
    for (let i = 0; i < this.projectiles.length; i++) {
      const proj = this.projectiles[i]!;
      if (proj.retired || !proj.body.isValid()) continue;
      const pos = proj.body.translation(this.scratchPos);
      const rot = proj.body.rotation(this.scratchRot);
      poses.push({
        id: proj.id,
        kind: proj.kind,
        position: { x: pos.x, y: pos.y, z: pos.z },
        rotation: { x: rot.x, y: rot.y, z: rot.z, w: rot.w },
        armed: proj.armed,
        fuseRemaining: proj.fuseRemaining,
      });
    }
    return poses;
  }

  private attachBreach(proj: ActiveProjectile, hostBlock: PhysicsBlockRecord): void {
    proj.attached = true;
    proj.armed = true;
    proj.hasImpacted = true;
    proj.fuseRemaining = proj.spec.fuseTime;
    proj.hostBlock = hostBlock;

    const projPos = proj.body.translation(this.scratchPos);
    const projRot = proj.body.rotation(this.scratchRot);

    if (hostBlock.body.isValid()) {
      const hostPos = hostBlock.body.translation(this.scratchBlockPos);
      const hostRot = hostBlock.body.rotation();
      proj.localOffset = rotateVecByQuatConj(hostRot, {
        x: projPos.x - hostPos.x,
        y: projPos.y - hostPos.y,
        z: projPos.z - hostPos.z,
      });
      proj.localRot = mulQuat(conjQuat(hostRot), {
        x: projRot.x,
        y: projRot.y,
        z: projRot.z,
        w: projRot.w,
      });
    }

    if (proj.collider.isValid()) {
      proj.collider.setEnabled(false);
      proj.collider.setCollisionGroups(CG_INACTIVE);
    }
    proj.body.setLinvel(ZERO_VEC, false);
    proj.body.setAngvel(ZERO_VEC, false);
    proj.body.setBodyType(RAPIER.RigidBodyType.Fixed, false);
  }

  private syncAttachedBreachPose(proj: ActiveProjectile): void {
    if (!proj.attached || !proj.hostBlock || !proj.hostBlock.body.isValid() || !proj.body.isValid()) {
      return;
    }
    const hostPos = proj.hostBlock.body.translation(this.scratchBlockPos);
    const hostRot = proj.hostBlock.body.rotation(this.scratchHostRot);
    const rotatedOffset = rotateVecByQuat(hostRot, proj.localOffset, this.scratchOff);
    const worldRot = mulQuat(hostRot, proj.localRot, this.scratchWorldRot);

    proj.body.setTranslation(
      {
        x: hostPos.x + rotatedOffset.x,
        y: hostPos.y + rotatedOffset.y,
        z: hostPos.z + rotatedOffset.z,
      },
      false,
    );
    proj.body.setRotation(worldRot, false);
  }

  private detonateBreach(
    _world: RAPIER.World,
    proj: ActiveProjectile,
    structuralGraph: StructuralGraph,
    blocks: readonly PhysicsBlockRecord[],
    outExplosions: OrdnanceExplosionEvent[],
    outFractures: FractureEvent[],
  ): void {
    if (proj.retired) return;

    const pos = proj.body.isValid()
      ? proj.body.translation(this.scratchPos)
      : proj.corePos;
    const blastPos: Vec3 = { x: pos.x, y: pos.y, z: pos.z };

    // 1. Break structural bonds FIRST so blasted blocks detach cleanly before radial impulse
    structuralGraph.applyExplosionShockwave(
      blastPos,
      proj.spec.blastRadius,
      proj.spec.explosionForce,
      'breach',
      outFractures,
    );

    // 2. Apply bounded radial blast impulse with upward loft + tumbling torque
    this.applyRadialImpulse(
      blastPos,
      proj.spec.blastRadius,
      proj.spec.explosionForce,
      1.35,
      0.25,
      22.0,
      blocks,
    );

    // 3. Emit OrdnanceExplosionEvent
    outExplosions.push({
      kind: 'breach',
      position: blastPos,
      radius: proj.spec.blastRadius,
      strength: proj.spec.explosionForce,
    });

    proj.armed = false;
    proj.fuseRemaining = 0;
    proj.retired = true;
  }

  private armVortex(proj: ActiveProjectile, pos: Vec3): void {
    proj.armed = true;
    proj.attached = true;
    proj.hasImpacted = true;
    proj.fuseRemaining = VORTEX_IMPLOSION_DURATION;
    proj.corePos = { x: pos.x, y: pos.y, z: pos.z };

    if (proj.collider.isValid()) {
      proj.collider.setEnabled(false);
      proj.collider.setCollisionGroups(CG_INACTIVE);
    }
    if (proj.body.isValid()) {
      proj.body.setLinvel(ZERO_VEC, false);
      proj.body.setAngvel(ZERO_VEC, false);
      proj.body.setBodyType(RAPIER.RigidBodyType.Fixed, false);
      proj.body.setTranslation(proj.corePos, false);
    }
  }

  private applyVortexImplosionPull(
    proj: ActiveProjectile,
    fixedDt: number,
    structuralGraph: StructuralGraph,
    blocks: readonly PhysicsBlockRecord[],
    outFractures: FractureEvent[],
  ): void {
    const core = proj.corePos;
    const radius = proj.spec.blastRadius;

    // Continuously weaken structural bonds inside the implosion field
    structuralGraph.applyContinuousShear(
      core,
      radius,
      proj.spec.explosionForce * 0.85 * fixedDt,
      'vortex',
      outFractures,
    );

    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.isStaticFoundation || !b.body.isValid()) continue;

      const bPos = b.body.translation(this.scratchBlockPos);
      const dx = core.x - bPos.x;
      const dy = core.y - bPos.y;
      const dz = core.z - bPos.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist <= 0.25 || dist >= radius) continue;

      const invDist = 1 / dist;
      const dirX = dx * invDist;
      const dirY = dy * invDist;
      const dirZ = dz * invDist;

      const falloff = Math.pow(Math.max(0, 1 - dist / radius), 0.75);
      const accel = 34.0 * falloff;

      const vel = b.body.linvel(this.scratchBlockVel);
      const inwardSpeed = vel.x * dirX + vel.y * dirY + vel.z * dirZ;
      const maxInwardDv = Math.max(0, 16.0 - inwardSpeed);
      const dvIn = Math.min(accel * fixedDt, maxInwardDv);

      // Tangential horizontal swirl (0.25x) + slight vertical lift to overcome ground friction
      const horizLen = Math.hypot(dirX, dirZ);
      let swirlX = 0;
      let swirlZ = 0;
      if (horizLen > 1e-4) {
        swirlX = (-dirZ / horizLen) * accel * 0.25 * fixedDt;
        swirlZ = (dirX / horizLen) * accel * 0.25 * fixedDt;
      }
      const liftDv = vel.y < 3.0 ? Math.min(12.5 * falloff * fixedDt, 3.0 - vel.y) : 0;

      const impX = b.mass * (dirX * dvIn + swirlX);
      const impY = b.mass * (dirY * dvIn + liftDv);
      const impZ = b.mass * (dirZ * dvIn + swirlZ);

      b.body.applyImpulse({ x: impX, y: impY, z: impZ }, true);
    }
  }

  private snapVortex(
    _world: RAPIER.World,
    proj: ActiveProjectile,
    structuralGraph: StructuralGraph,
    blocks: readonly PhysicsBlockRecord[],
    outExplosions: OrdnanceExplosionEvent[],
    outFractures: FractureEvent[],
  ): void {
    if (proj.retired) return;

    const core = { x: proj.corePos.x, y: proj.corePos.y, z: proj.corePos.z };

    // 1. Final outward shockwave fracture
    structuralGraph.applyExplosionShockwave(
      core,
      proj.spec.blastRadius,
      proj.spec.explosionForce,
      'vortex',
      outFractures,
    );

    // 2. Outward snap: cancel accumulated inward radial momentum and impart decisive outward velocity
    const radius = proj.spec.blastRadius;
    const peakImpulse = proj.spec.explosionForce * 0.85;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.isStaticFoundation || !b.body.isValid()) continue;

      const bPos = b.body.translation(this.scratchBlockPos);
      const dx = bPos.x - core.x;
      const dy = bPos.y - core.y;
      const dz = bPos.z - core.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist >= radius) continue;

      let dirX = 0;
      let dirY = 1;
      let dirZ = 0;
      if (dist > 0.05) {
        const inv = 1 / dist;
        dirX = dx * inv;
        dirY = dy * inv;
        dirZ = dz * inv;
      }

      const vel = b.body.linvel(this.scratchBlockVel);
      const vRadial = vel.x * dirX + vel.y * dirY + vel.z * dirZ;
      const cancelDv = vRadial < 0 ? -vRadial : 0;

      const rawFalloff = Math.max(0, 1 - dist / radius);
      const kineticDv =
        b.mass > 1e-4 ? (peakImpulse * Math.pow(rawFalloff, 1.2)) / b.mass : 0;
      const minSnapDv = 7.5 * Math.pow(rawFalloff, 0.85);
      const outDv = Math.min(18.0, Math.max(kineticDv, minSnapDv));
      const totalRadialDv = Math.min(26.0, cancelDv + outDv);

      const effJ = b.mass * totalRadialDv;
      if (effJ <= 1) continue;

      b.body.applyImpulse(
        {
          x: b.mass * (dirX * totalRadialDv),
          y: b.mass * (dirY * totalRadialDv + 0.2 * outDv),
          z: b.mass * (dirZ * totalRadialDv),
        },
        true,
      );

      const torqueScale = clamp(effJ * 0.12, 0, b.mass * 18.0 * 0.4);
      b.body.applyTorqueImpulse(
        {
          x: -dirZ * torqueScale,
          y: (dirX - dirZ) * 0.35 * torqueScale,
          z: dirX * torqueScale,
        },
        true,
      );
    }

    // 3. Emit OrdnanceExplosionEvent
    outExplosions.push({
      kind: 'vortex',
      position: core,
      radius: proj.spec.blastRadius,
      strength: proj.spec.explosionForce,
    });

    proj.armed = false;
    proj.fuseRemaining = 0;
    proj.retired = true;
  }

  private applyRadialImpulse(
    center: Vec3,
    radius: number,
    peakImpulse: number,
    falloffExponent: number,
    upwardLoft: number,
    maxDeltaV: number,
    blocks: readonly PhysicsBlockRecord[],
  ): void {
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.isStaticFoundation || !b.body.isValid()) continue;

      const bPos = b.body.translation(this.scratchBlockPos);
      const dx = bPos.x - center.x;
      const dy = bPos.y - center.y;
      const dz = bPos.z - center.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist >= radius) continue;

      const falloff = Math.pow(Math.max(0, 1 - dist / radius), falloffExponent);
      let dirX = 0;
      let dirY = 1;
      let dirZ = 0;
      if (dist > 0.05) {
        const inv = 1 / dist;
        dirX = dx * inv;
        dirY = dy * inv + upwardLoft;
        dirZ = dz * inv;
        const norm = Math.hypot(dirX, dirY, dirZ);
        if (norm > 1e-6) {
          dirX /= norm;
          dirY /= norm;
          dirZ /= norm;
        }
      }

      const rawJ = peakImpulse * falloff;
      const effJ = Math.min(rawJ, b.mass * maxDeltaV);
      if (effJ <= 1) continue;

      b.body.applyImpulse({ x: dirX * effJ, y: dirY * effJ, z: dirZ * effJ }, true);

      // Deterministic tumbling torque proportional to blast impulse & offset
      const torqueScale = clamp(effJ * 0.12, 0, b.mass * maxDeltaV * 0.4);
      b.body.applyTorqueImpulse(
        {
          x: -dirZ * torqueScale,
          y: (dirX - dirZ) * 0.35 * torqueScale,
          z: dirX * torqueScale,
        },
        true,
      );
    }
  }

  private pruneRetired(world: RAPIER.World): void {
    let writeIdx = 0;
    for (let i = 0; i < this.projectiles.length; i++) {
      const proj = this.projectiles[i]!;
      if (proj.retired) {
        this.colliderToProjectile.delete(proj.colliderHandle);
        if (proj.body.isValid()) {
          world.removeRigidBody(proj.body);
        }
      } else {
        this.projectiles[writeIdx++] = proj;
      }
    }
    this.projectiles.length = writeIdx;
  }
}
