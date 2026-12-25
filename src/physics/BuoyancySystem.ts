import type RAPIER from '@dimforge/rapier3d-compat';
import { GRAVITY, WATER_DENSITY } from '../core/constants';
import type { Quat, SplashEvent, Vec3 } from '../core/types';
import { SEA_LEVEL, sampleWaveHeight, sampleWaveNormal } from '../core/waveMath';
import {
  BASE_AIR_ANG_DAMP,
  BASE_AIR_LIN_DAMP,
  clamp,
  type PhysicsBlockRecord,
} from './StructuralGraph';

export interface BuoyancyProjectileView {
  readonly body: RAPIER.RigidBody;
  readonly radius: number;
  readonly mass: number;
  attached: boolean;
  retired: boolean;
  wasSubmerged: boolean;
  timeSubmergedSec: number;
  lastSplashTimeSec: number;
}

const MAX_WAVE_CREST_MARGIN = 0.9;
const DEEP_SINK_Y = -14.0;
const DEEP_SLEEP_Y = -16.0;
const SPLASH_COOLDOWN_SEC = 0.75;
const ZERO_VEC: Vec3 = { x: 0, y: 0, z: 0 };

// 8 stratified 2x2x2 sub-voxel sign offsets
const SUBVOXEL_SX = [-0.5, 0.5, -0.5, 0.5, -0.5, 0.5, -0.5, 0.5] as const;
const SUBVOXEL_SY = [-0.5, -0.5, 0.5, 0.5, -0.5, -0.5, 0.5, 0.5] as const;
const SUBVOXEL_SZ = [-0.5, -0.5, -0.5, -0.5, 0.5, 0.5, 0.5, 0.5] as const;

export class BuoyancySystem {
  private readonly scratchPos: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchRot: Quat = { x: 0, y: 0, z: 0, w: 1 };
  private readonly scratchVel: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchNormal: Vec3 = { x: 0, y: 1, z: 0 };
  private readonly scratchForce: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchTorque: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchImpulse: Vec3 = { x: 0, y: 0, z: 0 };

  public update(
    fixedDt: number,
    elapsedTimeSec: number,
    blocks: readonly PhysicsBlockRecord[],
    projectiles: readonly BuoyancyProjectileView[],
    outSplashes: SplashEvent[],
  ): void {
    const absG = Math.abs(GRAVITY);

    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.isStaticFoundation || !b.body.isValid()) continue;

      const body = b.body;

      // Always clear persistent Rapier forces AND torques before computing this tick's fluid loads
      body.resetForces(false);
      body.resetTorques(false);

      const pos = body.translation(this.scratchPos);
      const vel = body.linvel(this.scratchVel);
      const speed = Math.hypot(vel.x, vel.y, vel.z);

      // Deep-sink terminal settling guard for heavy rubble
      if (pos.y <= DEEP_SINK_Y && b.materialSpec.buoyancyDensityRatio > 1.0) {
        b.prevSubmergedRatio = b.submergedRatio;
        b.submergedRatio = 1.0;
        b.timeInWaterSec += fixedDt;
        body.setLinearDamping(8.0);
        body.setAngularDamping(8.0);
        if (pos.y <= DEEP_SLEEP_Y || speed < 0.35) {
          body.setLinvel(ZERO_VEC, false);
          body.setAngvel(ZERO_VEC, false);
          body.sleep();
        }
        continue;
      }

      const hx = b.halfExtents.x;
      const hy = b.halfExtents.y;
      const hz = b.halfExtents.z;
      const boundR = Math.hypot(hx, hy, hz);

      // Fast dry-block early-out above maximum possible Gerstner wave crest
      if (pos.y - boundR > SEA_LEVEL + MAX_WAVE_CREST_MARGIN) {
        if (b.submergedRatio > 0) {
          body.setLinearDamping(BASE_AIR_LIN_DAMP);
          body.setAngularDamping(BASE_AIR_ANG_DAMP);
        }
        b.prevSubmergedRatio = b.submergedRatio;
        b.submergedRatio = 0;
        b.timeInWaterSec = 0;
        continue;
      }

      const rot = body.rotation(this.scratchRot);
      const qx = rot.x;
      const qy = rot.y;
      const qz = rot.z;
      const qw = rot.w;

      // 3x3 world rotation matrix columns from unit quaternion
      const xx = qx * qx;
      const yy = qy * qy;
      const zz = qz * qz;
      const xy = qx * qy;
      const xz = qx * qz;
      const yz = qy * qz;
      const wx = qw * qx;
      const wy = qw * qy;
      const wz = qw * qz;

      const r00 = 1 - 2 * (yy + zz);
      const r01 = 2 * (xy - wz);
      const r02 = 2 * (xz + wy);
      const r10 = 2 * (xy + wz);
      const r11 = 1 - 2 * (xx + zz);
      const r12 = 2 * (yz - wx);
      const r20 = 2 * (xz - wy);
      const r21 = 2 * (yz + wx);
      const r22 = 1 - 2 * (xx + yy);

      // Projected sub-voxel vertical half-height onto world +Y
      const subRy = Math.max(
        0.04,
        0.5 * (Math.abs(r10) * hx + Math.abs(r11) * hy + Math.abs(r12) * hz),
      );
      const invTwoSubRy = 1 / (2 * subRy);

      // Shape-exact Archimedes maximum buoyant force: F_b,max = rho_water * V * |g|
      const displacedVolume = b.mass / Math.max(1, b.materialSpec.density);
      const maxBuoyancyForce = displacedVolume * WATER_DENSITY * absG;
      const voxelMaxForce = maxBuoyancyForce * 0.125;

      let sumFrac = 0;
      let totalForceY = 0;
      let totalTorqueX = 0;
      let totalTorqueZ = 0;
      let cbX = 0;
      let cbY = 0;
      let cbZ = 0;

      for (let k = 0; k < 8; k++) {
        const sx = SUBVOXEL_SX[k]! * hx;
        const sy = SUBVOXEL_SY[k]! * hy;
        const sz = SUBVOXEL_SZ[k]! * hz;

        const ox = r00 * sx + r01 * sy + r02 * sz;
        const oy = r10 * sx + r11 * sy + r12 * sz;
        const oz = r20 * sx + r21 * sy + r22 * sz;

        const worldX = pos.x + ox;
        const worldY = pos.y + oy;
        const worldZ = pos.z + oz;

        const waveY = sampleWaveHeight(worldX, worldZ, elapsedTimeSec);
        const frac = clamp((waveY - (worldY - subRy)) * invTwoSubRy, 0, 1);
        if (frac <= 0) continue;

        sumFrac += frac;
        const fy = voxelMaxForce * frac;
        totalForceY += fy;

        // Right-handed torque r x (0, fy, 0) = (-oz * fy? Wait: cross((ox,oy,oz), (0,fy,0)) = (-oz*fy, 0, ox*fy))
        // Verify cross product:
        //   tau_x = oy * 0 - oz * fy = -oz * fy
        //   tau_y = oz * 0 - ox * 0  = 0
        //   tau_z = ox * fy - oy * 0 = +ox * fy
        totalTorqueX -= oz * fy;
        totalTorqueZ += ox * fy;

        cbX += worldX * frac;
        cbY += worldY * frac;
        cbZ += worldZ * frac;
      }

      const prevSub = b.submergedRatio;
      const nextSub = sumFrac * 0.125;
      b.prevSubmergedRatio = prevSub;
      b.submergedRatio = nextSub;

      if (nextSub > 0) {
        b.timeInWaterSec += fixedDt;

        // Clamp total upward buoyancy to prevent slingshot instabilities
        const clampedForceY = Math.min(totalForceY, 2.5 * b.mass * absG);
        const torqueScale = totalForceY > 1e-6 ? clampedForceY / totalForceY : 0;

        const invSum = 1 / Math.max(1e-6, sumFrac);
        const cobX = cbX * invSum;
        const cobY = cbY * invSum;
        const cobZ = cbZ * invSum;

        const waveYCenter = sampleWaveHeight(cobX, cobZ, elapsedTimeSec);
        const normal = sampleWaveNormal(cobX, cobZ, elapsedTimeSec, this.scratchNormal);
        const surfaceFactor = clamp(1 - Math.max(0, waveYCenter - cobY) / 3.0, 0, 1);

        const driftX = clampedForceY * normal.x * 0.35 * surfaceFactor;
        const driftZ = clampedForceY * normal.z * 0.35 * surfaceFactor;

        this.scratchForce.x = driftX;
        this.scratchForce.y = clampedForceY;
        this.scratchForce.z = driftZ;

        this.scratchTorque.x = totalTorqueX * torqueScale;
        this.scratchTorque.y = 0;
        this.scratchTorque.z = totalTorqueZ * torqueScale;

        // Wake only if meaningfully submerged and not an intact resting pier block that is already sleeping
        const shouldWake = nextSub > 0.02 && (!b.initiallyInWater || b.fractured || !body.isSleeping());
        body.addForce(this.scratchForce, shouldWake);
        body.addTorque(this.scratchTorque, shouldWake);

        // Unconditionally stable implicit hydrodynamic damping
        body.setLinearDamping(BASE_AIR_LIN_DAMP + b.materialSpec.linearWaterDrag * nextSub);
        body.setAngularDamping(BASE_AIR_ANG_DAMP + b.materialSpec.angularWaterDrag * nextSub);

        // Bounded water-entry velocity brake for high-speed plunges (strictly < 32% per tick -> zero reversal)
        if (speed > 5.0) {
          const brakeFrac = Math.min(0.32, 0.035 * speed * nextSub * fixedDt);
          const scale = -b.mass * brakeFrac;
          this.scratchImpulse.x = vel.x * scale;
          this.scratchImpulse.y = vel.y * scale;
          this.scratchImpulse.z = vel.z * scale;
          body.applyImpulse(this.scratchImpulse, false);
        }

        // Debounced water-entry SplashEvent detection
        if (
          prevSub < 0.08 &&
          nextSub >= 0.08 &&
          vel.y < -0.6 &&
          elapsedTimeSec - b.lastSplashTimeSec >= SPLASH_COOLDOWN_SEC &&
          (!b.initiallyInWater || b.fractured)
        ) {
          const entrySpeed = Math.max(-vel.y, speed * 0.45);
          if (entrySpeed >= 1.6) {
            b.lastSplashTimeSec = elapsedTimeSec;
            outSplashes.push({
              x: pos.x,
              z: pos.z,
              speed: Math.min(entrySpeed, 40),
              mass: b.mass,
              radius: clamp(Math.cbrt(displacedVolume) * 0.85, 0.35, 3.2),
            });
          }
        }
      } else {
        if (prevSub > 0) {
          body.setLinearDamping(BASE_AIR_LIN_DAMP);
          body.setAngularDamping(BASE_AIR_ANG_DAMP);
        }
        b.timeInWaterSec = 0;
      }
    }

    // Projectile ocean splash & submersion tracking
    for (let i = 0; i < projectiles.length; i++) {
      const proj = projectiles[i]!;
      if (proj.retired || proj.attached || !proj.body.isValid()) continue;

      const pos = proj.body.translation(this.scratchPos);
      const waveY = sampleWaveHeight(pos.x, pos.z, elapsedTimeSec);
      const submerged = pos.y - proj.radius < waveY;

      if (submerged) {
        proj.timeSubmergedSec += fixedDt;
        const vel = proj.body.linvel(this.scratchVel);
        const speed = Math.hypot(vel.x, vel.y, vel.z);

        if (
          !proj.wasSubmerged &&
          vel.y < -1.0 &&
          elapsedTimeSec - proj.lastSplashTimeSec >= SPLASH_COOLDOWN_SEC
        ) {
          const entrySpeed = Math.max(-vel.y, speed * 0.5);
          if (entrySpeed >= 1.5) {
            proj.lastSplashTimeSec = elapsedTimeSec;
            outSplashes.push({
              x: pos.x,
              z: pos.z,
              speed: Math.min(entrySpeed, 45),
              mass: proj.mass,
              radius: clamp(proj.radius * 1.4, 0.35, 2.5),
            });
          }
        }
      }

      proj.wasSubmerged = submerged;
    }
  }
}
