import RAPIER from '@dimforge/rapier3d-compat';
import { FIXED_DT, GRAVITY, ORDNANCE } from '../core/constants';
import type { OrdnanceKind, TrajectoryPrediction, Vec3 } from '../core/types';
import { SEA_LEVEL } from '../core/waveMath';
import { MAX_LAUNCH_SPEED, WORLD_POS_BOUND } from './OrdnanceSystem';
import { RAY_QUERY_GROUPS, clamp } from './StructuralGraph';

/**
 * Predicts the exact ballistic trajectory of an ordnance projectile using Rapier 0.21.0's
 * TGS-soft substep integration + implicit linear damping recurrence, raycasting segment-by-segment
 * against structural blocks and foundations (ignoring active projectiles).
 */
export function predictTrajectory(
  world: RAPIER.World,
  colliderToBlockId: ReadonlyMap<number, string>,
  kind: OrdnanceKind,
  origin: Vec3,
  velocity: Vec3,
  steps = 90,
  linearDamping = 0,
): TrajectoryPrediction {
  if (
    !Number.isFinite(origin.x) ||
    !Number.isFinite(origin.y) ||
    !Number.isFinite(origin.z) ||
    !Number.isFinite(velocity.x) ||
    !Number.isFinite(velocity.y) ||
    !Number.isFinite(velocity.z)
  ) {
    return { points: [], hitPoint: null, hitBlockId: null };
  }

  const safeSteps = Number.isFinite(steps) ? clamp(Math.floor(steps), 1, 240) : 90;
  const spec = ORDNANCE[kind];
  const dt = FIXED_DT;
  const substeps = Math.max(1, world.numSolverIterations);
  const kPos = (substeps + 1) / (2 * substeps);
  const gy = GRAVITY * spec.gravityScale;
  const safeDamping = Number.isFinite(linearDamping) && linearDamping > 0 ? linearDamping : 0;
  const damp = 1 / (1 + safeDamping * dt);

  let px = clamp(origin.x, -WORLD_POS_BOUND, WORLD_POS_BOUND);
  let py = clamp(origin.y, -WORLD_POS_BOUND, WORLD_POS_BOUND);
  let pz = clamp(origin.z, -WORLD_POS_BOUND, WORLD_POS_BOUND);
  let vx = velocity.x;
  let vy = velocity.y;
  let vz = velocity.z;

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

  const points: Vec3[] = [{ x: px, y: py, z: pz }];
  const ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 });

  for (let i = 0; i < safeSteps; i++) {
    const nx = px + vx * dt;
    const ny = py + vy * dt + kPos * gy * dt * dt;
    const nz = pz + vz * dt;

    vx *= damp;
    vy = (vy + gy * dt) * damp;
    vz *= damp;

    const dx = nx - px;
    const dy = ny - py;
    const dz = nz - pz;
    const segLen = Math.hypot(dx, dy, dz);

    if (segLen > 1e-6) {
      const invLen = 1 / segLen;
      const dirX = dx * invLen;
      const dirY = dy * invLen;
      const dirZ = dz * invLen;

      ray.origin.x = px;
      ray.origin.y = py;
      ray.origin.z = pz;
      ray.dir.x = dirX;
      ray.dir.y = dirY;
      ray.dir.z = dirZ;

      const hit = world.castRay(ray, segLen, true, undefined, RAY_QUERY_GROUPS);
      if (hit !== null) {
        const hitPoint: Vec3 = {
          x: px + dirX * hit.timeOfImpact,
          y: py + dirY * hit.timeOfImpact,
          z: pz + dirZ * hit.timeOfImpact,
        };
        const hitBlockId = colliderToBlockId.get(hit.collider.handle) ?? null;
        points.push(hitPoint);
        return { points, hitPoint, hitBlockId };
      }
    }

    if (ny <= SEA_LEVEL) {
      if (py > SEA_LEVEL) {
        const t = (py - SEA_LEVEL) / Math.max(1e-6, py - ny);
        points.push({
          x: px + dx * t,
          y: SEA_LEVEL,
          z: pz + dz * t,
        });
      }
      return { points, hitPoint: null, hitBlockId: null };
    }

    px = nx;
    py = ny;
    pz = nz;
    points.push({ x: px, y: py, z: pz });
  }

  return { points, hitPoint: null, hitBlockId: null };
}
