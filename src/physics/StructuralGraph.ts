import RAPIER from '@dimforge/rapier3d-compat';
import { GRAVITY } from '../core/constants';
import type {
  BlockShape,
  BlockSpec,
  FractureEvent,
  MaterialKind,
  MaterialSpec,
  OrdnanceKind,
  Quat,
  Vec3,
} from '../core/types';

// Sign-bit-safe 32-bit Rapier InteractionGroups: (membership16 << 16) | filter16
export const GROUP_FOUNDATION = 0x0001;
export const GROUP_BLOCK = 0x0002;
export const GROUP_PROJECTILE = 0x0004;
export const GROUP_INACTIVE = 0x0008;

export const CG_FOUNDATION = (GROUP_FOUNDATION << 16) | (GROUP_BLOCK | GROUP_PROJECTILE);
export const CG_BLOCK = (GROUP_BLOCK << 16) | (GROUP_FOUNDATION | GROUP_BLOCK | GROUP_PROJECTILE);
export const CG_PROJECTILE = (GROUP_PROJECTILE << 16) | (GROUP_FOUNDATION | GROUP_BLOCK);
export const CG_INACTIVE = (GROUP_INACTIVE << 16) | 0x0000;

// Raycast query group: hits foundations & structural blocks only (ignores projectiles & inactive colliders)
export const RAY_QUERY_GROUPS =
  ((GROUP_FOUNDATION | GROUP_BLOCK | GROUP_PROJECTILE) << 16) | (GROUP_FOUNDATION | GROUP_BLOCK);

export const BASE_AIR_LIN_DAMP = 0.04;
export const BASE_AIR_ANG_DAMP = 0.06;

export interface PhysicsBlockRecord {
  readonly index: number;
  readonly id: string;
  readonly spec: BlockSpec;
  readonly materialSpec: MaterialSpec;
  readonly body: RAPIER.RigidBody;
  readonly collider: RAPIER.Collider;
  readonly isStaticFoundation: boolean;
  readonly isKeystone: boolean;
  readonly halfExtents: Vec3;
  readonly initialPosition: Vec3;
  readonly initialRotation: Quat;
  readonly initiallyInWater: boolean;
  readonly mass: number;
  readonly boundingRadius: number;
  // Mutable simulation state updated each fixed step
  prevVelX: number;
  prevVelY: number;
  prevVelZ: number;
  prevAngSpeed: number;
  submergedRatio: number;
  prevSubmergedRatio: number;
  lastSplashTimeSec: number;
  timeInWaterSec: number;
  fractured: boolean;
  keystoneTriggered: boolean;
}

export type BondKind = 'vertical' | 'lateral';

export interface BondRecord {
  readonly id: number;
  readonly blockA: PhysicsBlockRecord;
  readonly blockB: PhysicsBlockRecord;
  readonly kind: BondKind;
  readonly joint: RAPIER.ImpulseJoint;
  readonly localAnchorA: Vec3;
  readonly localAnchorB: Vec3;
  readonly localFrameA: Quat;
  readonly localFrameB: Quat;
  readonly faceSpan: number;
  readonly supportBasisBlockIndex: number;
  readonly supportMinU: number;
  readonly supportMaxU: number;
  readonly supportMinW: number;
  readonly supportMaxW: number;
  readonly baseThreshold: number;
  thresholdMultiplier: number;
  stress: number;
  broken: boolean;
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function conjQuat(q: Quat): Quat {
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w };
}

export function mulQuat(a: Quat, b: Quat, out?: Quat): Quat {
  const rx = a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y;
  const ry = a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x;
  const rz = a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w;
  const rw = a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z;
  if (out) {
    out.x = rx;
    out.y = ry;
    out.z = rz;
    out.w = rw;
    return out;
  }
  return { x: rx, y: ry, z: rz, w: rw };
}

export function rotateVecByQuat(q: Quat, v: Vec3, out?: Vec3): Vec3 {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  const rx = v.x + q.w * tx + (q.y * tz - q.z * ty);
  const ry = v.y + q.w * ty + (q.z * tx - q.x * tz);
  const rz = v.z + q.w * tz + (q.x * ty - q.y * tx);
  if (out) {
    out.x = rx;
    out.y = ry;
    out.z = rz;
    return out;
  }
  return { x: rx, y: ry, z: rz };
}

export function rotateVecByQuatConj(q: Quat, v: Vec3, out?: Vec3): Vec3 {
  const qx = -q.x;
  const qy = -q.y;
  const qz = -q.z;
  const qw = q.w;
  const tx = 2 * (qy * v.z - qz * v.y);
  const ty = 2 * (qz * v.x - qx * v.z);
  const tz = 2 * (qx * v.y - qy * v.x);
  const rx = v.x + qw * tx + (qy * tz - qz * ty);
  const ry = v.y + qw * ty + (qz * tx - qx * tz);
  const rz = v.z + qw * tz + (qx * ty - qy * tx);
  if (out) {
    out.x = rx;
    out.y = ry;
    out.z = rz;
    return out;
  }
  return { x: rx, y: ry, z: rz };
}

export interface Vec2 {
  x: number;
  z: number;
}

interface Obb2D {
  cx: number;
  cz: number;
  hx: number;
  hz: number;
  ux: number;
  uz: number;
  wx: number;
  wz: number;
  radius: number;
  circular: boolean;
}

const CONTACT_EPS = 0.08;
const IMPULSE_STRESS_FLOOR = 1200;
const SPAWN_GRACE_SEC = 0.15;
const SEP_DEADZONE = 0.006;
const ANG_DEADZONE = 0.012;
const STRESS_DECAY_RATE = 3.5;
const MAX_RESONANCE_CONDUCTION_DIST = 9.0;

function isCircularShape(shape: BlockShape): boolean {
  return shape === 'cylinder' || shape === 'pillar' || shape === 'lantern';
}

function buildObb2D(block: PhysicsBlockRecord): Obb2D {
  const rotY = Number.isFinite(block.spec.rotationY) ? (block.spec.rotationY as number) : 0;
  const c = Math.cos(rotY);
  const s = Math.sin(rotY);
  const circular = isCircularShape(block.spec.shape);
  const radius = circular
    ? Math.max((block.halfExtents.x + block.halfExtents.z) * 0.5, 0.05)
    : Math.hypot(block.halfExtents.x, block.halfExtents.z);
  return {
    cx: block.initialPosition.x,
    cz: block.initialPosition.z,
    hx: circular ? radius : block.halfExtents.x,
    hz: circular ? radius : block.halfExtents.z,
    // Right-handed Y-up quaternion basis: local +X = (cos, 0, -sin), local +Z = (sin, 0, cos)
    ux: c,
    uz: -s,
    wx: s,
    wz: c,
    radius,
    circular,
  };
}

function circleToObbDistance(circle: Obb2D, obb: Obb2D): number {
  const dx = circle.cx - obb.cx;
  const dz = circle.cz - obb.cz;
  const localX = clamp(dx * obb.ux + dz * obb.uz, -obb.hx, obb.hx);
  const localZ = clamp(dx * obb.wx + dz * obb.wz, -obb.hz, obb.hz);
  const closestX = obb.cx + obb.ux * localX + obb.wx * localZ;
  const closestZ = obb.cz + obb.uz * localX + obb.wz * localZ;
  return Math.hypot(circle.cx - closestX, circle.cz - closestZ) - circle.radius;
}

function clipPolygonHalfPlane(
  poly: Vec2[],
  nx: number,
  nz: number,
  maxDot: number,
): Vec2[] {
  if (poly.length === 0) return [];
  const out: Vec2[] = [];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % n]!;
    const da = a.x * nx + a.z * nz - maxDot;
    const db = b.x * nx + b.z * nz - maxDot;
    const aIn = da <= 1e-6;
    const bIn = db <= 1e-6;
    if (aIn && bIn) {
      out.push(b);
    } else if (aIn && !bIn) {
      const denom = da - db;
      const t = Math.abs(denom) > 1e-9 ? clamp(da / denom, 0, 1) : 0;
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
    } else if (!aIn && bIn) {
      const denom = da - db;
      const t = Math.abs(denom) > 1e-9 ? clamp(da / denom, 0, 1) : 0;
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
      out.push(b);
    }
  }
  return out;
}

interface VerticalOverlapResult {
  x: number;
  z: number;
  area: number;
  basisBlockIndex: number;
  minU: number;
  maxU: number;
  minW: number;
  maxW: number;
}

function projectPolyBounds(
  poly: readonly Vec2[],
  ox: number,
  oz: number,
  basis: { ux: number; uz: number; wx: number; wz: number },
): { minU: number; maxU: number; minW: number; maxW: number; rectArea: number } {
  let minU = Infinity;
  let maxU = -Infinity;
  let minW = Infinity;
  let maxW = -Infinity;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!;
    const dx = p.x - ox;
    const dz = p.z - oz;
    const u = dx * basis.ux + dz * basis.uz;
    const w = dx * basis.wx + dz * basis.wz;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (w < minW) minW = w;
    if (w > maxW) maxW = w;
  }
  return {
    minU,
    maxU,
    minW,
    maxW,
    rectArea: Math.max(0, maxU - minU) * Math.max(0, maxW - minW),
  };
}

function computeDiskIntersectionArea(rA: number, rB: number, d: number): number {
  const minR = Math.min(rA, rB);
  const maxR = Math.max(rA, rB);
  if (d + minR <= maxR) {
    return Math.PI * minR * minR;
  }
  if (d >= rA + rB) {
    return 0;
  }
  const cosA = clamp((d * d + rA * rA - rB * rB) / (2 * d * rA), -1, 1);
  const cosB = clamp((d * d + rB * rB - rA * rA) / (2 * d * rB), -1, 1);
  const term = Math.max(0, (-d + rA + rB) * (d + rA - rB) * (d - rA + rB) * (d + rA + rB));
  return rA * rA * Math.acos(cosA) + rB * rB * Math.acos(cosB) - 0.5 * Math.sqrt(term);
}

function computeVerticalOverlap(
  blockA: PhysicsBlockRecord,
  blockB: PhysicsBlockRecord,
  obbA: Obb2D,
  obbB: Obb2D,
): VerticalOverlapResult {
  const lowerIsA = blockA.initialPosition.y <= blockB.initialPosition.y;
  const lowerBlock = lowerIsA ? blockA : blockB;
  const upperBlock = lowerIsA ? blockB : blockA;
  const lowerObb = lowerIsA ? obbA : obbB;
  const upperObb = lowerIsA ? obbB : obbA;

  // Align any circular block's clipping square to the non-circular partner (or world center-to-center
  // axis when both are circular) so cylinder rotationY never distorts the contact footprint.
  let refUx: number;
  let refUz: number;
  let refWx: number;
  let refWz: number;
  if (obbA.circular && !obbB.circular) {
    refUx = obbB.ux;
    refUz = obbB.uz;
    refWx = obbB.wx;
    refWz = obbB.wz;
  } else if (obbB.circular && !obbA.circular) {
    refUx = obbA.ux;
    refUz = obbA.uz;
    refWx = obbA.wx;
    refWz = obbA.wz;
  } else if (obbA.circular && obbB.circular) {
    const dx = obbB.cx - obbA.cx;
    const dz = obbB.cz - obbA.cz;
    const d = Math.hypot(dx, dz);
    if (d > 1e-6) {
      refUx = dx / d;
      refUz = dz / d;
    } else {
      refUx = 1;
      refUz = 0;
    }
    refWx = -refUz;
    refWz = refUx;
  } else {
    refUx = lowerObb.ux;
    refUz = lowerObb.uz;
    refWx = lowerObb.wx;
    refWz = lowerObb.wz;
  }

  const aUx = obbA.circular ? refUx : obbA.ux;
  const aUz = obbA.circular ? refUz : obbA.uz;
  const aWx = obbA.circular ? refWx : obbA.wx;
  const aWz = obbA.circular ? refWz : obbA.wz;

  const bUx = obbB.circular ? refUx : obbB.ux;
  const bUz = obbB.circular ? refUz : obbB.uz;
  const bWx = obbB.circular ? refWx : obbB.wx;
  const bWz = obbB.circular ? refWz : obbB.wz;

  // 4 CCW corners of OBB A in XZ plane
  let poly: Vec2[] = [
    { x: obbA.cx - aUx * obbA.hx - aWx * obbA.hz, z: obbA.cz - aUz * obbA.hx - aWz * obbA.hz },
    { x: obbA.cx + aUx * obbA.hx - aWx * obbA.hz, z: obbA.cz + aUz * obbA.hx - aWz * obbA.hz },
    { x: obbA.cx + aUx * obbA.hx + aWx * obbA.hz, z: obbA.cz + aUz * obbA.hx + aWz * obbA.hz },
    { x: obbA.cx - aUx * obbA.hx + aWx * obbA.hz, z: obbA.cz - aUz * obbA.hx + aWz * obbA.hz },
  ];

  // Clip against OBB B's 4 half-planes
  const buDot = obbB.cx * bUx + obbB.cz * bUz;
  const bwDot = obbB.cx * bWx + obbB.cz * bWz;
  poly = clipPolygonHalfPlane(poly, bUx, bUz, buDot + obbB.hx);
  poly = clipPolygonHalfPlane(poly, -bUx, -bUz, -buDot + obbB.hx);
  poly = clipPolygonHalfPlane(poly, bWx, bWz, bwDot + obbB.hz);
  poly = clipPolygonHalfPlane(poly, -bWx, -bWz, -bwDot + obbB.hz);

  if (poly.length >= 3) {
    const rx = poly[0]!.x;
    const rz = poly[0]!.z;
    let doubleArea = 0;
    let cx = 0;
    let cz = 0;
    for (let i = 0; i < poly.length; i++) {
      const p0 = poly[i]!;
      const p1 = poly[(i + 1) % poly.length]!;
      const x0 = p0.x - rx;
      const z0 = p0.z - rz;
      const x1 = p1.x - rx;
      const z1 = p1.z - rz;
      const cross = x0 * z1 - x1 * z0;
      doubleArea += cross;
      cx += (x0 + x1) * cross;
      cz += (z0 + z1) * cross;
    }
    const area = Math.abs(doubleArea) * 0.5;
    if (area > 1e-4) {
      const inv = 1 / (3 * doubleArea);
      const ox = rx + cx * inv;
      const oz = rz + cz * inv;
      let cappedArea = area;
      if (obbA.circular && obbB.circular) {
        const diskArea = computeDiskIntersectionArea(
          obbA.radius,
          obbB.radius,
          Math.hypot(obbB.cx - obbA.cx, obbB.cz - obbA.cz),
        );
        if (diskArea > 1e-4) {
          cappedArea = diskArea;
        } else {
          cappedArea = Math.min(cappedArea, Math.PI * obbA.radius * obbA.radius, Math.PI * obbB.radius * obbB.radius);
        }
      } else {
        if (obbA.circular) cappedArea = Math.min(cappedArea, Math.PI * obbA.radius * obbA.radius);
        if (obbB.circular) cappedArea = Math.min(cappedArea, Math.PI * obbB.radius * obbB.radius);
      }

      let basisBlock = lowerBlock;
      let bounds: { minU: number; maxU: number; minW: number; maxW: number; rectArea: number };
      if (obbA.circular && obbB.circular) {
        bounds = projectPolyBounds(poly, ox, oz, { ux: refUx, uz: refUz, wx: refWx, wz: refWz });
      } else if (lowerObb.circular && !upperObb.circular) {
        basisBlock = upperBlock;
        bounds = projectPolyBounds(poly, ox, oz, upperObb);
      } else {
        bounds = projectPolyBounds(poly, ox, oz, lowerObb);
        if (!lowerObb.circular && !upperObb.circular) {
          const upperBounds = projectPolyBounds(poly, ox, oz, upperObb);
          if (upperBounds.rectArea < bounds.rectArea - 1e-3) {
            basisBlock = upperBlock;
            bounds = upperBounds;
          }
        }
      }

      return {
        x: ox,
        z: oz,
        area: cappedArea,
        basisBlockIndex: basisBlock.index,
        minU: bounds.minU,
        maxU: bounds.maxU,
        minW: bounds.minW,
        maxW: bounds.maxW,
      };
    }
  }

  // Degenerate fallback: midpoint of mutually clamped centers
  const dxAB = obbB.cx - obbA.cx;
  const dzAB = obbB.cz - obbA.cz;
  const clAx =
    obbA.cx +
    aUx * clamp(dxAB * aUx + dzAB * aUz, -obbA.hx, obbA.hx) +
    aWx * clamp(dxAB * aWx + dzAB * aWz, -obbA.hz, obbA.hz);
  const clAz =
    obbA.cz +
    aUz * clamp(dxAB * aUx + dzAB * aUz, -obbA.hx, obbA.hx) +
    aWz * clamp(dxAB * aWx + dzAB * aWz, -obbA.hz, obbA.hz);
  const dxBA = obbA.cx - obbB.cx;
  const dzBA = obbA.cz - obbB.cz;
  const clBx =
    obbB.cx +
    bUx * clamp(dxBA * bUx + dzBA * bUz, -obbB.hx, obbB.hx) +
    bWx * clamp(dxBA * bWx + dzBA * bWz, -obbB.hz, obbB.hz);
  const clBz =
    obbB.cz +
    bUz * clamp(dxBA * bUx + dzBA * bUz, -obbB.hx, obbB.hx) +
    bWz * clamp(dxBA * bWx + dzBA * bWz, -obbB.hz, obbB.hz);
  const fallbackArea = Math.min(obbA.hx * obbA.hz, obbB.hx * obbB.hz);
  const fallbackHalf = Math.max(0.15, Math.sqrt(Math.max(0.04, fallbackArea)) * 0.5);
  return {
    x: 0.5 * (clAx + clBx),
    z: 0.5 * (clAz + clBz),
    area: fallbackArea,
    basisBlockIndex: lowerBlock.index,
    minU: -fallbackHalf,
    maxU: fallbackHalf,
    minW: -fallbackHalf,
    maxW: fallbackHalf,
  };
}

interface SupportHullOverhang {
  deltaOut: number;
  closestX: number;
  closestZ: number;
}

function pointToSegmentClosest2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): SupportHullOverhang {
  const abx = bx - ax;
  const abz = bz - az;
  const lenSq = abx * abx + abz * abz;
  if (lenSq <= 1e-12) {
    return {
      deltaOut: Math.hypot(px - ax, pz - az),
      closestX: ax,
      closestZ: az,
    };
  }
  const t = clamp(((px - ax) * abx + (pz - az) * abz) / lenSq, 0, 1);
  const cx = ax + abx * t;
  const cz = az + abz * t;
  return {
    deltaOut: Math.hypot(px - cx, pz - cz),
    closestX: cx,
    closestZ: cz,
  };
}

function cross2D(o: Vec2, a: Vec2, b: Vec2): number {
  return (a.x - o.x) * (b.z - o.z) - (a.z - o.z) * (b.x - o.x);
}

/**
 * Rotation-invariant 2D XZ overhang distance and exact closest point on the convex hull of `points`.
 * Returns `deltaOut = 0` with `(closestX, closestZ) = (px, pz)` if `(px, pz)` lies inside or on the hull.
 */
function computeSupportHullOverhang(
  px: number,
  pz: number,
  points: readonly Vec2[],
): SupportHullOverhang {
  if (!Number.isFinite(px) || !Number.isFinite(pz)) {
    return { deltaOut: 0, closestX: 0, closestZ: 0 };
  }
  const count = points.length;
  if (count === 0) {
    return { deltaOut: 0, closestX: px, closestZ: pz };
  }
  if (count === 1) {
    const p0 = points[0]!;
    return {
      deltaOut: Math.hypot(px - p0.x, pz - p0.z),
      closestX: p0.x,
      closestZ: p0.z,
    };
  }
  if (count === 2) {
    const p0 = points[0]!;
    const p1 = points[1]!;
    return pointToSegmentClosest2D(px, pz, p0.x, p0.z, p1.x, p1.z);
  }

  const sorted = points.slice().sort((a, b) => (a.x !== b.x ? a.x - b.x : a.z - b.z));
  const unique: Vec2[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const prev = unique[unique.length - 1]!;
    const curr = sorted[i]!;
    if (Math.abs(curr.x - prev.x) > 1e-9 || Math.abs(curr.z - prev.z) > 1e-9) {
      unique.push(curr);
    }
  }

  if (unique.length === 1) {
    const p0 = unique[0]!;
    return {
      deltaOut: Math.hypot(px - p0.x, pz - p0.z),
      closestX: p0.x,
      closestZ: p0.z,
    };
  }
  if (unique.length === 2) {
    const p0 = unique[0]!;
    const p1 = unique[1]!;
    return pointToSegmentClosest2D(px, pz, p0.x, p0.z, p1.x, p1.z);
  }

  // Andrew's 2D monotone chain convex hull (CCW order, strict <= 0 pop preserves all extreme vertices)
  const lower: Vec2[] = [];
  for (let i = 0; i < unique.length; i++) {
    const p = unique[i]!;
    while (
      lower.length >= 2 &&
      cross2D(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0
    ) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: Vec2[] = [];
  for (let i = unique.length - 1; i >= 0; i--) {
    const p = unique[i]!;
    while (
      upper.length >= 2 &&
      cross2D(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0
    ) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);

  if (hull.length === 1) {
    const p0 = hull[0]!;
    return {
      deltaOut: Math.hypot(px - p0.x, pz - p0.z),
      closestX: p0.x,
      closestZ: p0.z,
    };
  }
  if (hull.length === 2) {
    const p0 = hull[0]!;
    const p1 = hull[1]!;
    return pointToSegmentClosest2D(px, pz, p0.x, p0.z, p1.x, p1.z);
  }

  // Compute signed double area anchored at hull[0] to guard degenerate/sliver hulls
  const o = hull[0]!;
  let doubleArea = 0;
  for (let i = 1; i + 1 < hull.length; i++) {
    doubleArea += cross2D(o, hull[i]!, hull[i + 1]!);
  }

  if (Math.abs(doubleArea) > 1e-9) {
    let inside = true;
    for (let i = 0; i < hull.length; i++) {
      const a = hull[i]!;
      const b = hull[(i + 1) % hull.length]!;
      const cross = (b.x - a.x) * (pz - a.z) - (b.z - a.z) * (px - a.x);
      if (cross < 0) {
        inside = false;
        break;
      }
    }
    if (inside) {
      return { deltaOut: 0, closestX: px, closestZ: pz };
    }
  }

  let best: SupportHullOverhang = { deltaOut: Infinity, closestX: px, closestZ: pz };
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    const cand = pointToSegmentClosest2D(px, pz, a.x, a.z, b.x, b.z);
    if (cand.deltaOut < best.deltaOut) {
      best = cand;
    }
  }
  return best;
}

/**
 * Rotation-invariant 2D XZ distance from (px, pz) outside the convex hull of `points`.
 * Returns 0 if (px, pz) lies inside or on the boundary of the support hull.
 */
export function computeDistanceOutsideSupportHull(
  px: number,
  pz: number,
  points: readonly Vec2[],
): number {
  return computeSupportHullOverhang(px, pz, points).deltaOut;
}

function getOrdnanceMaterialMultiplier(kind: OrdnanceKind, material: MaterialKind): number {
  switch (kind) {
    case 'resonance':
      if (material === 'glass') return 2.8;
      if (material === 'steel' || material === 'brass') return 2.4;
      if (material === 'limestone' || material === 'concrete') return 1.35;
      return 1.1;
    case 'breach':
      if (material === 'glass' || material === 'timber') return 1.6;
      return 1.25;
    case 'vortex':
      if (material === 'glass') return 1.5;
      return 1.15;
    case 'slug':
      if (material === 'glass' || material === 'limestone') return 1.8;
      return 1.35;
  }
}

export class StructuralGraph {
  private world: RAPIER.World | null = null;
  private blocks: PhysicsBlockRecord[] = [];
  private bonds: BondRecord[] = [];
  private bondsByBlock: BondRecord[][] = [];
  private initialNeighborsByBlock: number[][] = [];
  private initialDownwardSupportCount: number[] = [];
  private initialNonUpwardSupportCount: Int32Array = new Int32Array(0);
  private initialCantileverCompId: Int32Array = new Int32Array(0);
  private initialComponentCutBondCount: number[] = [];
  private activeBondCountByBlock: Int32Array = new Int32Array(0);
  private hasAnyBrokenBond = false;
  private topologyDirty = false;
  private groundedDepth: Int32Array = new Int32Array(0);
  private verticallySupported: Uint8Array = new Uint8Array(0);
  private initialVerticallySupported: Uint8Array = new Uint8Array(0);
  private initialSelfOverhanging: Uint8Array = new Uint8Array(0);
  private selfOverhangingCache: Int8Array = new Int8Array(0);
  private independentlyGrounded: Uint8Array = new Uint8Array(0);

  // Reusable scratch objects (zero hot-loop GC)
  private readonly scratchPosA: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchPosB: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchRotA: Quat = { x: 0, y: 0, z: 0, w: 1 };
  private readonly scratchRotB: Quat = { x: 0, y: 0, z: 0, w: 1 };
  private readonly scratchOffA: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchOffB: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchWfA: Quat = { x: 0, y: 0, z: 0, w: 1 };
  private readonly scratchWfB: Quat = { x: 0, y: 0, z: 0, w: 1 };
  private readonly scratchSelfDownBonds: BondRecord[] = [];
  private readonly scratchSelfSupportPoints: Vec2[] = [];
  private barrierStamp: Int32Array = new Int32Array(0);
  private farStamp: Int32Array = new Int32Array(0);
  private upwardHangerStamp: Int32Array = new Int32Array(0);
  private scratchBfsQueue: Int32Array = new Int32Array(0);
  private barrierStampCounter = 0;
  private farStampCounter = 0;
  private upwardHangerStampCounter = 0;
  private readonly scratchInitCutPoints: Vec2[] = [];
  private readonly scratchBrokenBondPoints: Vec2[] = [];
  private readonly scratchSingleBond: BondRecord[] = [];
  private readonly scratchFarSupportBonds: BondRecord[] = [];
  private readonly scratchFarPoints: Vec2[] = [];
  private readonly scratchUnionPoints: Vec2[] = [];

  public clear(): void {
    this.world = null;
    this.blocks = [];
    this.bonds = [];
    this.bondsByBlock = [];
    this.initialNeighborsByBlock = [];
    this.initialDownwardSupportCount = [];
    this.initialNonUpwardSupportCount = new Int32Array(0);
    this.initialCantileverCompId = new Int32Array(0);
    this.initialComponentCutBondCount = [];
    this.activeBondCountByBlock = new Int32Array(0);
    this.hasAnyBrokenBond = false;
    this.topologyDirty = false;
    this.groundedDepth = new Int32Array(0);
    this.verticallySupported = new Uint8Array(0);
    this.initialVerticallySupported = new Uint8Array(0);
    this.initialSelfOverhanging = new Uint8Array(0);
    this.selfOverhangingCache = new Int8Array(0);
    this.independentlyGrounded = new Uint8Array(0);
    this.scratchSelfDownBonds.length = 0;
    this.scratchSelfSupportPoints.length = 0;
    this.barrierStamp = new Int32Array(0);
    this.farStamp = new Int32Array(0);
    this.upwardHangerStamp = new Int32Array(0);
    this.scratchBfsQueue = new Int32Array(0);
    this.barrierStampCounter = 0;
    this.farStampCounter = 0;
    this.upwardHangerStampCounter = 0;
    this.scratchInitCutPoints.length = 0;
    this.scratchBrokenBondPoints.length = 0;
    this.scratchSingleBond.length = 0;
    this.scratchFarSupportBonds.length = 0;
    this.scratchFarPoints.length = 0;
    this.scratchUnionPoints.length = 0;
  }

  public getBondCount(): number {
    return this.bonds.length;
  }

  public getActiveBondCount(): number {
    let count = 0;
    for (let i = 0; i < this.bonds.length; i++) {
      if (!this.bonds[i]!.broken) count++;
    }
    return count;
  }

  public canAcceptImpactStress(
    block: PhysicsBlockRecord,
    impulse: number,
    simTime: number,
    hasFiredShot: boolean,
  ): boolean {
    if (block.isStaticFoundation) return false;
    if (!Number.isFinite(impulse) || impulse < IMPULSE_STRESS_FLOOR) return false;
    if (!hasFiredShot && simTime < SPAWN_GRACE_SEC) return false;
    return (this.activeBondCountByBlock[block.index] ?? 0) > 0;
  }

  public build(world: RAPIER.World, blocks: PhysicsBlockRecord[]): void {
    this.clear();
    this.world = world;
    this.blocks = blocks;
    const n = blocks.length;
    this.bondsByBlock = Array.from({ length: n }, () => []);
    this.initialNeighborsByBlock = Array.from({ length: n }, () => []);
    this.initialDownwardSupportCount = new Array<number>(n).fill(0);
    this.initialNonUpwardSupportCount = new Int32Array(n);
    this.initialCantileverCompId = new Int32Array(n).fill(-1);
    this.initialComponentCutBondCount = [];
    this.activeBondCountByBlock = new Int32Array(n);
    this.groundedDepth = new Int32Array(n).fill(-1);
    this.verticallySupported = new Uint8Array(n);
    this.initialVerticallySupported = new Uint8Array(n);
    this.initialSelfOverhanging = new Uint8Array(n);
    this.selfOverhangingCache = new Int8Array(n).fill(-1);
    this.independentlyGrounded = new Uint8Array(n);
    this.barrierStamp = new Int32Array(n);
    this.farStamp = new Int32Array(n);
    this.upwardHangerStamp = new Int32Array(n);
    this.scratchBfsQueue = new Int32Array(n);
    this.barrierStampCounter = 0;
    this.farStampCounter = 0;
    this.upwardHangerStampCounter = 0;

    if (n < 2) return;

    const obbs: Obb2D[] = new Array<Obb2D>(n);
    for (let i = 0; i < n; i++) {
      obbs[i] = buildObb2D(blocks[i]!);
    }

    let nextBondId = 1;

    for (let i = 0; i < n; i++) {
      const a = blocks[i]!;
      const obbA = obbs[i]!;
      for (let j = i + 1; j < n; j++) {
        const b = blocks[j]!;
        if (a.isStaticFoundation && b.isStaticFoundation) continue;

        const dy = b.initialPosition.y - a.initialPosition.y;
        const yGap = Math.abs(dy) - (a.halfExtents.y + b.halfExtents.y);
        if (yGap > CONTACT_EPS) continue;

        const obbB = obbs[j]!;
        const dx = obbB.cx - obbA.cx;
        const dz = obbB.cz - obbA.cz;

        // Align circular SAT proxies so cylinder/pillar/lantern bonding is 100% invariant to rotationY
        let aUx = obbA.ux;
        let aUz = obbA.uz;
        let aWx = obbA.wx;
        let aWz = obbA.wz;
        let bUx = obbB.ux;
        let bUz = obbB.uz;
        let bWx = obbB.wx;
        let bWz = obbB.wz;
        if (obbA.circular && obbB.circular) {
          const centerDist = Math.hypot(dx, dz);
          if (centerDist > 1e-6) {
            aUx = dx / centerDist;
            aUz = dz / centerDist;
          } else {
            aUx = 1;
            aUz = 0;
          }
          aWx = -aUz;
          aWz = aUx;
          bUx = aUx;
          bUz = aUz;
          bWx = aWx;
          bWz = aWz;
        } else if (obbA.circular) {
          aUx = obbB.ux;
          aUz = obbB.uz;
          aWx = obbB.wx;
          aWz = obbB.wz;
        } else if (obbB.circular) {
          bUx = obbA.ux;
          bUz = obbA.uz;
          bWx = obbA.wx;
          bWz = obbA.wz;
        }

        // 2D XZ OBB SAT across candidate axes (2 shared axes when circular-aligned, 4 for box-box)
        const axesX = [aUx, aWx, bUx, bWx];
        const axesZ = [aUz, aWz, bUz, bWz];
        const axisCount = obbA.circular || obbB.circular ? 2 : 4;
        let maxHorizGap = -Infinity;
        let bestAxisX = 1;
        let bestAxisZ = 0;
        let separated = false;

        for (let k = 0; k < axisCount; k++) {
          const lx = axesX[k]!;
          const lz = axesZ[k]!;
          const dist = Math.abs(dx * lx + dz * lz);
          const rA = obbA.hx * Math.abs(aUx * lx + aUz * lz) + obbA.hz * Math.abs(aWx * lx + aWz * lz);
          const rB = obbB.hx * Math.abs(bUx * lx + bUz * lz) + obbB.hz * Math.abs(bWx * lx + bWz * lz);
          const gap = dist - (rA + rB);
          if (gap > CONTACT_EPS) {
            separated = true;
            break;
          }
          if (gap > maxHorizGap) {
            maxHorizGap = gap;
            bestAxisX = lx;
            bestAxisZ = lz;
          }
        }
        if (separated) continue;

        // Cylinder/pillar/lantern corner rejection
        if (obbA.circular || obbB.circular) {
          let circDist: number;
          if (obbA.circular && obbB.circular) {
            circDist = Math.hypot(dx, dz) - (obbA.radius + obbB.radius);
          } else if (obbA.circular) {
            circDist = circleToObbDistance(obbA, obbB);
          } else {
            circDist = circleToObbDistance(obbB, obbA);
          }
          if (circDist > CONTACT_EPS) continue;
        }

        const minDim = Math.min(obbA.hx * 2, obbA.hz * 2, obbB.hx * 2, obbB.hz * 2);
        const minOverlap = Math.min(0.12, 0.25 * minDim);

        let kind: BondKind | null = null;
        let anchorX = 0;
        let anchorY = 0;
        let anchorZ = 0;
        let faceSpan = 0.5;
        let supportBasisBlockIndex = a.initialPosition.y <= b.initialPosition.y ? a.index : b.index;
        let supportMinU = 0;
        let supportMaxU = 0;
        let supportMinW = 0;
        let supportMaxW = 0;

        // Type 1: Vertical support bond
        if (yGap >= -0.15 && yGap <= CONTACT_EPS && maxHorizGap <= -minOverlap) {
          kind = 'vertical';
          if (dy >= 0) {
            anchorY = 0.5 * (a.initialPosition.y + a.halfExtents.y + (b.initialPosition.y - b.halfExtents.y));
          } else {
            anchorY = 0.5 * (a.initialPosition.y - a.halfExtents.y + (b.initialPosition.y + b.halfExtents.y));
          }
          const overlap = computeVerticalOverlap(a, b, obbA, obbB);
          anchorX = overlap.x;
          anchorZ = overlap.z;
          faceSpan = Math.max(0.3, Math.sqrt(Math.max(0.04, overlap.area)));
          supportBasisBlockIndex = overlap.basisBlockIndex;
          supportMinU = overlap.minU;
          supportMaxU = overlap.maxU;
          supportMinW = overlap.minW;
          supportMaxW = overlap.maxW;
        } else {
          // Type 2: Lateral side-by-side bond
          const minY = Math.max(a.initialPosition.y - a.halfExtents.y, b.initialPosition.y - b.halfExtents.y);
          const maxY = Math.min(a.initialPosition.y + a.halfExtents.y, b.initialPosition.y + b.halfExtents.y);
          const overlapY = maxY - minY;
          const minVertOverlap = Math.min(0.15, 0.25 * Math.min(a.halfExtents.y * 2, b.halfExtents.y * 2));
          if (overlapY >= minVertOverlap && maxHorizGap >= -0.15 && maxHorizGap <= CONTACT_EPS) {
            const perpX = -bestAxisZ;
            const perpZ = bestAxisX;
            const perpRA =
              obbA.hx * Math.abs(aUx * perpX + aUz * perpZ) +
              obbA.hz * Math.abs(aWx * perpX + aWz * perpZ);
            const perpRB =
              obbB.hx * Math.abs(bUx * perpX + bUz * perpZ) +
              obbB.hz * Math.abs(bWx * perpX + bWz * perpZ);
            const distP = dx * perpX + dz * perpZ;
            const loP = Math.max(-perpRA, distP - perpRB);
            const hiP = Math.min(perpRA, distP + perpRB);
            const perpOverlap = hiP - loP;

            if (perpOverlap >= minOverlap) {
              kind = 'lateral';
              anchorY = 0.5 * (minY + maxY);

              const dirSign = dx * bestAxisX + dz * bestAxisZ >= 0 ? 1 : -1;
              const nx = bestAxisX * dirSign;
              const nz = bestAxisZ * dirSign;
              const distN = dx * nx + dz * nz;
              const rAN =
                obbA.hx * Math.abs(aUx * nx + aUz * nz) +
                obbA.hz * Math.abs(aWx * nx + aWz * nz);
              const rBN =
                obbB.hx * Math.abs(bUx * nx + bUz * nz) +
                obbB.hz * Math.abs(bWx * nx + bWz * nz);
              const midN = 0.5 * (rAN + (distN - rBN));

              const midP = 0.5 * (loP + hiP);

              anchorX = obbA.cx + nx * midN + perpX * midP;
              anchorZ = obbA.cz + nz * midN + perpZ * midP;
              faceSpan = Math.max(0.3, Math.min(Math.max(0, maxY - minY), Math.max(0, hiP - loP)));
            }
          }
        }

        if (kind === null) continue;

        const worldAnchor: Vec3 = { x: anchorX, y: anchorY, z: anchorZ };
        const localAnchorA = rotateVecByQuatConj(a.initialRotation, {
          x: worldAnchor.x - a.initialPosition.x,
          y: worldAnchor.y - a.initialPosition.y,
          z: worldAnchor.z - a.initialPosition.z,
        });
        const localAnchorB = rotateVecByQuatConj(b.initialRotation, {
          x: worldAnchor.x - b.initialPosition.x,
          y: worldAnchor.y - b.initialPosition.y,
          z: worldAnchor.z - b.initialPosition.z,
        });
        const localFrameA = conjQuat(a.initialRotation);
        const localFrameB = conjQuat(b.initialRotation);

        const jointData = RAPIER.JointData.fixed(localAnchorA, localFrameA, localAnchorB, localFrameB);
        const joint = world.createImpulseJoint(jointData, a.body, b.body, false);
        joint.setContactsEnabled(false);

        const tMin = Math.min(a.materialSpec.fractureThreshold, b.materialSpec.fractureThreshold);
        const tMax = Math.max(a.materialSpec.fractureThreshold, b.materialSpec.fractureThreshold);
        const blended = 0.85 * tMin + 0.15 * Math.sqrt(tMin * tMax);
        const rawMultA =
          a.spec.bondStrengthMultiplier !== undefined && Number.isFinite(a.spec.bondStrengthMultiplier)
            ? a.spec.bondStrengthMultiplier
            : 1.0;
        const rawMultB =
          b.spec.bondStrengthMultiplier !== undefined && Number.isFinite(b.spec.bondStrengthMultiplier)
            ? b.spec.bondStrengthMultiplier
            : 1.0;
        const multA = clamp(rawMultA, 0.05, 20.0);
        const multB = clamp(rawMultB, 0.05, 20.0);
        const keystoneMult = a.isKeystone || b.isKeystone ? 0.65 : 1.0;
        const lateralMult = kind === 'lateral' ? 0.85 : 1.0;
        const baseThreshold = Math.max(800, blended * multA * multB * keystoneMult * lateralMult);

        const bond: BondRecord = {
          id: nextBondId++,
          blockA: a,
          blockB: b,
          kind,
          joint,
          localAnchorA,
          localAnchorB,
          localFrameA,
          localFrameB,
          faceSpan,
          supportBasisBlockIndex,
          supportMinU,
          supportMaxU,
          supportMinW,
          supportMaxW,
          baseThreshold,
          thresholdMultiplier: 1.0,
          stress: 0,
          broken: false,
        };

        this.bonds.push(bond);
        this.bondsByBlock[a.index]!.push(bond);
        this.bondsByBlock[b.index]!.push(bond);
        this.activeBondCountByBlock[a.index]!++;
        this.activeBondCountByBlock[b.index]!++;
        this.initialNeighborsByBlock[a.index]!.push(b.index);
        this.initialNeighborsByBlock[b.index]!.push(a.index);

        if (!a.isStaticFoundation && this.isNonUpwardSupportBond(a, b, bond)) {
          this.initialNonUpwardSupportCount[a.index]!++;
        }
        if (!b.isStaticFoundation && this.isNonUpwardSupportBond(b, a, bond)) {
          this.initialNonUpwardSupportCount[b.index]!++;
        }
      }
    }

    this.recomputeGroundedDepth();
    this.initialVerticallySupported.set(this.verticallySupported);
    for (let i = 0; i < this.bonds.length; i++) {
      const bond = this.bonds[i]!;
      const a = bond.blockA;
      const b = bond.blockB;
      if (!a.isStaticFoundation && this.isGroundedDownwardSupportBond(a, b, bond)) {
        this.initialDownwardSupportCount[a.index]!++;
      }
      if (!b.isStaticFoundation && this.isGroundedDownwardSupportBond(b, a, bond)) {
        this.initialDownwardSupportCount[b.index]!++;
      }
    }
    this.computeInitialCantileverComponents();
    this.selfOverhangingCache.fill(-1);
    for (let i = 0; i < n; i++) {
      this.initialSelfOverhanging[i] = this.isSelfOverhanging(i) ? 1 : 0;
    }
  }

  public recordImpactImpulse(
    block: PhysicsBlockRecord,
    impulse: number,
    contactPos: Vec3,
    simTime: number,
    hasFiredShot: boolean,
  ): void {
    if (block.isStaticFoundation) return;
    if (!Number.isFinite(impulse) || impulse < IMPULSE_STRESS_FLOOR) return;
    if (!hasFiredShot && simTime < SPAWN_GRACE_SEC) return;

    const incident = this.bondsByBlock[block.index];
    if (!incident || incident.length === 0) return;

    for (let i = 0; i < incident.length; i++) {
      const bond = incident[i]!;
      if (bond.broken) continue;

      const anchor = this.getBondWorldMidpoint(bond);
      const dist = Math.hypot(
        anchor.x - contactPos.x,
        anchor.y - contactPos.y,
        anchor.z - contactPos.z,
      );
      const proximityWeight =
        dist <= 3.6
          ? clamp(1.15 - 0.12 * dist, 0.718, 1.15)
          : 0.718 * Math.exp(-(dist - 3.6) / 0.8);
      bond.stress += impulse * proximityWeight;

      // 1-hop shockwave propagation into neighboring bonds (attenuated with each bond's contact distance)
      const hopScale = Math.min(1.0, proximityWeight);
      if (hopScale > 0.02) {
        const other = bond.blockA === block ? bond.blockB : bond.blockA;
        if (!other.isStaticFoundation) {
          const otherBonds = this.bondsByBlock[other.index]!;
          for (let j = 0; j < otherBonds.length; j++) {
            const nb = otherBonds[j]!;
            if (nb !== bond && !nb.broken) {
              const nbAnchor = this.getBondWorldMidpoint(nb);
              const nbDist = Math.hypot(
                nbAnchor.x - contactPos.x,
                nbAnchor.y - contactPos.y,
                nbAnchor.z - contactPos.z,
              );
              const nbProximity =
                nbDist <= 2.0
                  ? clamp(1.15 - 0.12 * nbDist, 0.91, 1.15)
                  : 0.91 * Math.exp(-(nbDist - 2.0) / 1.0);
              const nbScale = Math.min(hopScale, nbProximity);
              if (nbScale > 0.02) {
                nb.stress += impulse * 0.35 * nbScale;
              }
            }
          }
        }
      }
    }
  }

  public applyExplosionShockwave(
    center: Vec3,
    radius: number,
    strength: number,
    kind: OrdnanceKind,
    outFractures: FractureEvent[],
  ): void {
    if (!Number.isFinite(radius) || radius <= 0 || !Number.isFinite(strength) || strength <= 0) {
      return;
    }

    for (let i = 0; i < this.bonds.length; i++) {
      const bond = this.bonds[i]!;
      if (bond.broken) continue;

      const anchor = this.getBondWorldMidpoint(bond);
      const dist = Math.hypot(anchor.x - center.x, anchor.y - center.y, anchor.z - center.z);
      if (dist >= radius) continue;

      const falloff = Math.pow(Math.max(0, 1 - dist / radius), 1.45);
      const matMultA = getOrdnanceMaterialMultiplier(kind, bond.blockA.spec.material);
      const matMultB = getOrdnanceMaterialMultiplier(kind, bond.blockB.spec.material);
      const matMult = Math.max(matMultA, matMultB);

      bond.stress += strength * falloff * matMult;
      const effectiveThreshold = bond.baseThreshold * bond.thresholdMultiplier;
      if (bond.stress >= effectiveThreshold) {
        this.breakBond(bond, bond.stress / effectiveThreshold, outFractures);
      }
    }
  }

  public applyContinuousShear(
    center: Vec3,
    radius: number,
    shearImpulse: number,
    kind: OrdnanceKind,
    outFractures: FractureEvent[],
  ): void {
    if (!Number.isFinite(radius) || radius <= 0 || !Number.isFinite(shearImpulse) || shearImpulse <= 0) {
      return;
    }

    for (let i = 0; i < this.bonds.length; i++) {
      const bond = this.bonds[i]!;
      if (bond.broken) continue;

      const anchor = this.getBondWorldMidpoint(bond);
      const dist = Math.hypot(anchor.x - center.x, anchor.y - center.y, anchor.z - center.z);
      if (dist >= radius) continue;

      const falloff = Math.pow(Math.max(0, 1 - dist / radius), 1.15);
      const matMult = Math.max(
        getOrdnanceMaterialMultiplier(kind, bond.blockA.spec.material),
        getOrdnanceMaterialMultiplier(kind, bond.blockB.spec.material),
      );

      bond.stress += shearImpulse * falloff * matMult;
      const effectiveThreshold = bond.baseThreshold * bond.thresholdMultiplier;
      if (bond.stress >= effectiveThreshold) {
        this.breakBond(bond, bond.stress / effectiveThreshold, outFractures);
      }
    }
  }

  public applyHostResonanceShear(
    hostBlock: PhysicsBlockRecord,
    strength: number,
    impactPos: Vec3,
    outFractures: FractureEvent[],
  ): void {
    if (hostBlock.isStaticFoundation || !Number.isFinite(strength) || strength <= 0) return;
    const mat = hostBlock.spec.material;
    // Acoustic resonance conduction applies strictly to high-Q resonant materials
    if (mat !== 'steel' && mat !== 'brass' && mat !== 'glass') return;

    const incident = this.bondsByBlock[hostBlock.index];
    if (!incident || incident.length === 0) return;

    const hostMult = getOrdnanceMaterialMultiplier('resonance', mat);

    for (let i = 0; i < incident.length; i++) {
      const bond = incident[i]!;
      if (bond.broken) continue;
      const anchor = this.getBondWorldMidpoint(bond);
      const dist = Math.hypot(
        anchor.x - impactPos.x,
        anchor.y - impactPos.y,
        anchor.z - impactPos.z,
      );
      if (!Number.isFinite(dist) || dist > MAX_RESONANCE_CONDUCTION_DIST) continue;

      const atten = Math.exp(-dist / 5.5);
      const conducted = strength * 0.92 * hostMult * atten;
      bond.stress += conducted;
      const effectiveThreshold = bond.baseThreshold * bond.thresholdMultiplier;
      if (bond.stress >= effectiveThreshold) {
        this.breakBond(bond, bond.stress / effectiveThreshold, outFractures);
      }
    }
  }

  public evaluate(
    fixedDt: number,
    _simTime: number,
    _hasFiredShot: boolean,
    outFractures: FractureEvent[],
  ): void {
    if (!this.world || this.blocks.length === 0) return;

    const decay = Math.exp(-STRESS_DECAY_RATE * fixedDt);

    // Channel 3 (Kinematic deformation) + accumulated Channel 1/2 stress evaluation
    for (let i = 0; i < this.bonds.length; i++) {
      const bond = this.bonds[i]!;
      if (bond.broken) continue;

      if (!bond.blockA.body.isValid() || !bond.blockB.body.isValid() || !bond.joint.isValid()) {
        bond.broken = true;
        this.activeBondCountByBlock[bond.blockA.index] = Math.max(
          0,
          this.activeBondCountByBlock[bond.blockA.index]! - 1,
        );
        this.activeBondCountByBlock[bond.blockB.index] = Math.max(
          0,
          this.activeBondCountByBlock[bond.blockB.index]! - 1,
        );
        this.hasAnyBrokenBond = true;
        this.topologyDirty = true;
        continue;
      }

      const effectiveThreshold = bond.baseThreshold * bond.thresholdMultiplier;

      // Compute anchor separation and relative angular deformation
      const posA = bond.blockA.body.translation(this.scratchPosA);
      const posB = bond.blockB.body.translation(this.scratchPosB);
      const rotA = bond.blockA.body.rotation(this.scratchRotA);
      const rotB = bond.blockB.body.rotation(this.scratchRotB);

      const offA = rotateVecByQuat(rotA, bond.localAnchorA, this.scratchOffA);
      const offB = rotateVecByQuat(rotB, bond.localAnchorB, this.scratchOffB);

      const sepX = posA.x + offA.x - (posB.x + offB.x);
      const sepY = posA.y + offA.y - (posB.y + offB.y);
      const sepZ = posA.z + offA.z - (posB.z + offB.z);
      const sep = Math.hypot(sepX, sepY, sepZ);

      const wfA = mulQuat(rotA, bond.localFrameA, this.scratchWfA);
      const wfB = mulQuat(rotB, bond.localFrameB, this.scratchWfB);
      const dot = clamp(
        Math.abs(wfA.x * wfB.x + wfA.y * wfB.y + wfA.z * wfB.z + wfA.w * wfB.w),
        0,
        1,
      );
      const ang = 2 * Math.acos(dot);

      const sepExcess = Math.max(0, sep - SEP_DEADZONE);
      const angExcess = Math.max(0, ang - ANG_DEADZONE);
      const deformStress = effectiveThreshold * (sepExcess / 0.042 + angExcess / 0.13);

      const totalStress = bond.stress + deformStress;
      if (totalStress >= effectiveThreshold) {
        this.breakBond(bond, totalStress / effectiveThreshold, outFractures);
      } else {
        bond.stress *= decay;
        if (bond.stress < 1) bond.stress = 0;
      }
    }

    // Keystone cascade check
    this.evaluateKeystoneCascades(outFractures);

    // Channel 4: Topology-triggered load redistribution & cantilever overturning
    // Zero-false-fracture invariant: NEVER runs while structure is completely intact
    if (this.hasAnyBrokenBond) {
      if (this.topologyDirty) {
        this.recomputeGroundedDepth();
        this.wakeFloatingIslands();
        this.topologyDirty = false;
      }
      this.evaluateCantileverAndCompressiveOverload(fixedDt, outFractures);

      // Re-sync islands if Channel 4 broke any bonds on this tick
      if (this.topologyDirty) {
        this.recomputeGroundedDepth();
        this.wakeFloatingIslands();
        this.topologyDirty = false;
      }
    }
  }

  private evaluateKeystoneCascades(outFractures: FractureEvent[]): void {
    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i]!;
      if (!block.isKeystone || block.isStaticFoundation || block.keystoneTriggered) continue;
      if (!block.body.isValid()) continue;

      const incident = this.bondsByBlock[block.index]!;
      let activeBonds = 0;
      for (let j = 0; j < incident.length; j++) {
        if (!incident[j]!.broken) activeBonds++;
      }

      const pos = block.body.translation(this.scratchPosA);
      const disp = Math.hypot(
        pos.x - block.initialPosition.x,
        pos.y - block.initialPosition.y,
        pos.z - block.initialPosition.z,
      );

      const lostAllBonds = incident.length > 0 && activeBonds === 0;
      if (!lostAllBonds && disp <= 0.45) continue;

      block.keystoneTriggered = true;
      block.fractured = true;
      this.hasAnyBrokenBond = true;
      this.topologyDirty = true;

      // Emit high-intensity fracture at the keystone itself
      outFractures.push({
        position: { x: pos.x, y: pos.y, z: pos.z },
        material: block.spec.material,
        intensity: 1.0,
      });

      // Seed 2-hop BFS from all initial neighbors of the keystone so cascade propagates even if keystone has 0 remaining bonds
      const visitedBlocks = new Set<number>();
      const bondMinHop = new Map<BondRecord, number>();
      visitedBlocks.add(block.index);

      const frontier: Array<{ idx: number; hop: number }> = [];
      const initNeighbors = this.initialNeighborsByBlock[block.index]!;
      for (let j = 0; j < initNeighbors.length; j++) {
        const nbIdx = initNeighbors[j]!;
        if (!visitedBlocks.has(nbIdx)) {
          visitedBlocks.add(nbIdx);
          frontier.push({ idx: nbIdx, hop: 1 });
        }
      }

      let head = 0;
      while (head < frontier.length) {
        const current = frontier[head++]!;
        const currBlock = this.blocks[current.idx]!;
        if (!currBlock.isStaticFoundation && currBlock.body.isValid()) {
          currBlock.body.wakeUp();
        }
        const currBonds = this.bondsByBlock[current.idx]!;
        for (let k = 0; k < currBonds.length; k++) {
          const b = currBonds[k]!;
          if (b.broken) continue;
          const prevHop = bondMinHop.get(b);
          if (prevHop === undefined || current.hop < prevHop) {
            bondMinHop.set(b, current.hop);
          }
          if (current.hop < 2) {
            const otherIdx = b.blockA.index === current.idx ? b.blockB.index : b.blockA.index;
            if (!visitedBlocks.has(otherIdx)) {
              visitedBlocks.add(otherIdx);
              frontier.push({ idx: otherIdx, hop: current.hop + 1 });
            }
          }
        }
      }

      for (const [b, hop] of bondMinHop) {
        const mult = hop === 1 ? 0.45 : 0.55;
        b.thresholdMultiplier = Math.min(b.thresholdMultiplier, mult);
        const effThresh = b.baseThreshold * b.thresholdMultiplier;
        // Hop-1 bonds directly bearing on the lost keystone snap from sudden unloading;
        // hop-2 bonds weaken to 0.55x and absorb release shock stress
        const stressFactor = hop === 1 ? 1.05 : 0.55;
        b.stress += effThresh * stressFactor;
        if (b.stress >= effThresh) {
          this.breakBond(b, b.stress / effThresh, outFractures);
        }
      }
    }
  }

  private recomputeGroundedDepth(): void {
    const n = this.blocks.length;
    this.groundedDepth.fill(-1);
    this.verticallySupported.fill(0);
    const queue: number[] = [];
    const vertQueue: number[] = [];

    for (let i = 0; i < n; i++) {
      if (this.blocks[i]!.isStaticFoundation) {
        this.groundedDepth[i] = 0;
        this.verticallySupported[i] = 1;
        queue.push(i);
        vertQueue.push(i);
      }
    }

    let head = 0;
    while (head < queue.length) {
      const u = queue[head++]!;
      const nextDepth = this.groundedDepth[u]! + 1;
      const incident = this.bondsByBlock[u]!;
      for (let j = 0; j < incident.length; j++) {
        const bond = incident[j]!;
        if (bond.broken) continue;
        const v = bond.blockA.index === u ? bond.blockB.index : bond.blockA.index;
        if (this.groundedDepth[v] === -1) {
          this.groundedDepth[v] = nextDepth;
          queue.push(v);
        }
      }
    }

    // Upward vertical-support propagation from static foundations:
    // Identifies load-bearing towers/piers/columns vs laterally cantilevered spans.
    let vHead = 0;
    while (vHead < vertQueue.length) {
      const u = vertQueue[vHead++]!;
      const uBlock = this.blocks[u]!;
      const incident = this.bondsByBlock[u]!;
      for (let j = 0; j < incident.length; j++) {
        const bond = incident[j]!;
        if (bond.broken || bond.kind !== 'vertical') continue;
        const v = bond.blockA.index === u ? bond.blockB.index : bond.blockA.index;
        if (this.verticallySupported[v] === 1) continue;
        const vBlock = this.blocks[v]!;
        if (vBlock.initialPosition.y > uBlock.initialPosition.y + 1e-4) {
          this.verticallySupported[v] = 1;
          vertQueue.push(v);
        }
      }
    }
  }

  private computeInitialCantileverComponents(): void {
    const n = this.blocks.length;
    this.initialCantileverCompId.fill(-1);
    this.initialComponentCutBondCount = [];

    for (let i = 0; i < n; i++) {
      const blk = this.blocks[i]!;
      if (blk.isStaticFoundation) continue;
      if (this.verticallySupported[i] !== 0) continue;
      if (this.initialCantileverCompId[i] !== -1) continue;

      const compId = this.initialComponentCutBondCount.length;
      const queue: number[] = [i];
      this.initialCantileverCompId[i] = compId;
      let head = 0;

      while (head < queue.length) {
        const u = queue[head++]!;
        const uBonds = this.bondsByBlock[u]!;
        for (let j = 0; j < uBonds.length; j++) {
          const b = uBonds[j]!;
          const v = b.blockA.index === u ? b.blockB.index : b.blockA.index;
          const vBlock = this.blocks[v]!;
          if (vBlock.isStaticFoundation || this.verticallySupported[v] !== 0) continue;
          if (this.initialCantileverCompId[v] === -1) {
            this.initialCantileverCompId[v] = compId;
            queue.push(v);
          }
        }
      }

      let cutCount = 0;
      for (let s = 0; s < queue.length; s++) {
        const u = queue[s]!;
        const uBonds = this.bondsByBlock[u]!;
        for (let j = 0; j < uBonds.length; j++) {
          const b = uBonds[j]!;
          const v = b.blockA.index === u ? b.blockB.index : b.blockA.index;
          if (this.initialCantileverCompId[v] !== compId) {
            cutCount++;
          }
        }
      }
      this.initialComponentCutBondCount.push(cutCount);
    }
  }

  private collectCutSupportPoints(
    cutBonds: readonly BondRecord[],
    outPoints: Vec2[],
    useInitialPose = false,
  ): void {
    outPoints.length = 0;
    for (let k = 0; k < cutBonds.length; k++) {
      const cb = cutBonds[k]!;
      const circA = isCircularShape(cb.blockA.spec.shape);
      const circB = isCircularShape(cb.blockB.spec.shape);
      if (cb.kind === 'vertical' && circA && circB) {
        // Exact rotationY-invariant world-space disk-disk intersection footprint
        const posA =
          !useInitialPose && cb.blockA.body.isValid()
            ? cb.blockA.body.translation(this.scratchPosA)
            : cb.blockA.initialPosition;
        const posB =
          !useInitialPose && cb.blockB.body.isValid()
            ? cb.blockB.body.translation(this.scratchPosB)
            : cb.blockB.initialPosition;
        const rA = Math.max((cb.blockA.halfExtents.x + cb.blockA.halfExtents.z) * 0.5, 0.05);
        const rB = Math.max((cb.blockB.halfExtents.x + cb.blockB.halfExtents.z) * 0.5, 0.05);
        const dx = posB.x - posA.x;
        const dz = posB.z - posA.z;
        const d = Math.hypot(dx, dz);
        const minR = Math.min(rA, rB);
        const maxR = Math.max(rA, rB);

        if (d + minR <= maxR + 1e-4) {
          // One disk contained inside the other: emit inscribed regular 12-gon
          const cx = rA <= rB ? posA.x : posB.x;
          const cz = rA <= rB ? posA.z : posB.z;
          for (let m = 0; m < 12; m++) {
            const theta = (m * Math.PI * 2) / 12;
            outPoints.push({
              x: cx + minR * Math.cos(theta),
              z: cz + minR * Math.sin(theta),
            });
          }
        } else if (d > 1e-6 && d < rA + rB - 1e-4) {
          // Partial disk-disk lens overlap: exact intersection points I1/I2 + 3 interior arc samples per arc
          const ux = dx / d;
          const uz = dz / d;
          const wx = -uz;
          const wz = ux;
          const a = (rA * rA - rB * rB + d * d) / (2 * d);
          const b = d - a;
          const h = Math.sqrt(Math.max(0, rA * rA - a * a));
          const mx = posA.x + a * ux;
          const mz = posA.z + a * uz;

          outPoints.push(
            { x: mx + h * wx, z: mz + h * wz },
            { x: mx - h * wx, z: mz - h * wz },
          );

          const alphaA = Math.atan2(h, a);
          const alphaB = Math.atan2(h, b);
          for (let s = -1; s <= 1; s++) {
            const phiA = s * 0.5 * alphaA;
            const ca = Math.cos(phiA);
            const sa = Math.sin(phiA);
            outPoints.push({
              x: posA.x + rA * (ca * ux + sa * wx),
              z: posA.z + rA * (ca * uz + sa * wz),
            });

            const phiB = s * 0.5 * alphaB;
            const cbCos = Math.cos(phiB);
            const sbSin = Math.sin(phiB);
            outPoints.push({
              x: posB.x + rB * (-cbCos * ux + sbSin * wx),
              z: posB.z + rB * (-cbCos * uz + sbSin * wz),
            });
          }
        } else {
          outPoints.push({ x: 0.5 * (posA.x + posB.x), z: 0.5 * (posA.z + posB.z) });
        }
        continue;
      }

      if (cb.kind === 'vertical' && circA !== circB) {
        // Exact Circle-on-Box vertical support footprint: inscribed regular 16-gon aligned to the
        // box's horizontal axes, clipped against the box's 4 world-space half-planes (rotationY-invariant
        // for the cylinder, exact +/-R cardinal contacts along box face normals, zero sqrt(2)*R bloat).
        const circBlock = circA ? cb.blockA : cb.blockB;
        const boxBlock = circA ? cb.blockB : cb.blockA;
        const circPos =
          !useInitialPose && circBlock.body.isValid()
            ? circBlock.body.translation(this.scratchPosA)
            : circBlock.initialPosition;
        const boxPos =
          !useInitialPose && boxBlock.body.isValid()
            ? boxBlock.body.translation(this.scratchPosB)
            : boxBlock.initialPosition;
        const boxRot =
          !useInitialPose && boxBlock.body.isValid()
            ? boxBlock.body.rotation(this.scratchRotA)
            : boxBlock.initialRotation;

        let ux = 1;
        let uz = 0;
        const rx = 1 - 2 * (boxRot.y * boxRot.y + boxRot.z * boxRot.z);
        const rz = 2 * (boxRot.x * boxRot.z - boxRot.w * boxRot.y);
        const len = Math.hypot(rx, rz);
        if (len > 1e-6) {
          ux = rx / len;
          uz = rz / len;
        }
        const wx = -uz;
        const wz = ux;

        const r = Math.max((circBlock.halfExtents.x + circBlock.halfExtents.z) * 0.5, 0.05);
        const hx = boxBlock.halfExtents.x;
        const hz = boxBlock.halfExtents.z;

        let poly: Vec2[] = [];
        for (let m = 0; m < 16; m++) {
          const theta = (m * Math.PI * 2) / 16;
          const ca = Math.cos(theta);
          const sa = Math.sin(theta);
          poly.push({
            x: circPos.x + r * (ca * ux + sa * wx),
            z: circPos.z + r * (ca * uz + sa * wz),
          });
        }

        const buDot = boxPos.x * ux + boxPos.z * uz;
        const bwDot = boxPos.x * wx + boxPos.z * wz;
        poly = clipPolygonHalfPlane(poly, ux, uz, buDot + hx);
        poly = clipPolygonHalfPlane(poly, -ux, -uz, -buDot + hx);
        poly = clipPolygonHalfPlane(poly, wx, wz, bwDot + hz);
        poly = clipPolygonHalfPlane(poly, -wx, -wz, -bwDot + hz);

        if (poly.length > 0) {
          for (let m = 0; m < poly.length; m++) {
            outPoints.push(poly[m]!);
          }
        } else {
          outPoints.push({
            x: 0.5 * (circPos.x + boxPos.x),
            z: 0.5 * (circPos.z + boxPos.z),
          });
        }
        continue;
      }

      const anchor = this.getBondWorldMidpoint(cb, useInitialPose);
      if (cb.kind === 'vertical') {
        const supportBlock = this.blocks[cb.supportBasisBlockIndex];
        const rot =
          !useInitialPose && supportBlock && supportBlock.body.isValid()
            ? supportBlock.body.rotation(this.scratchRotA)
            : supportBlock?.initialRotation;
        let ux = 1;
        let uz = 0;
        if (rot) {
          const rx = 1 - 2 * (rot.y * rot.y + rot.z * rot.z);
          const rz = 2 * (rot.x * rot.z - rot.w * rot.y);
          const len = Math.hypot(rx, rz);
          if (len > 1e-6) {
            ux = rx / len;
            uz = rz / len;
          }
        }
        const wx = -uz;
        const wz = ux;
        const minU = cb.supportMinU;
        const maxU = cb.supportMaxU;
        const minW = cb.supportMinW;
        const maxW = cb.supportMaxW;
        outPoints.push(
          {
            x: anchor.x + ux * minU + wx * minW,
            z: anchor.z + uz * minU + wz * minW,
          },
          {
            x: anchor.x + ux * maxU + wx * minW,
            z: anchor.z + uz * maxU + wz * minW,
          },
          {
            x: anchor.x + ux * maxU + wx * maxW,
            z: anchor.z + uz * maxU + wz * maxW,
          },
          {
            x: anchor.x + ux * minU + wx * maxW,
            z: anchor.z + uz * minU + wz * maxW,
          },
        );
      } else {
        outPoints.push({ x: anchor.x, z: anchor.z });
      }
    }
  }

  private wakeFloatingIslands(): void {
    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i]!;
      if (block.isStaticFoundation) continue;
      if (this.groundedDepth[i] === -1) {
        if (block.body.isValid()) {
          block.body.wakeUp();
        }
        const incident = this.bondsByBlock[i]!;
        for (let j = 0; j < incident.length; j++) {
          const b = incident[j]!;
          if (!b.broken) {
            b.thresholdMultiplier = Math.min(b.thresholdMultiplier, 0.72);
          }
        }
      }
    }
  }

  private isDownwardSupportBond(
    uBlock: PhysicsBlockRecord,
    vBlock: PhysicsBlockRecord,
    bond: BondRecord,
  ): boolean {
    return (
      vBlock.isStaticFoundation ||
      (bond.kind === 'vertical' && vBlock.initialPosition.y < uBlock.initialPosition.y - 1e-4)
    );
  }

  private isGroundedDownwardSupportBond(
    uBlock: PhysicsBlockRecord,
    vBlock: PhysicsBlockRecord,
    bond: BondRecord,
  ): boolean {
    return (
      this.isDownwardSupportBond(uBlock, vBlock, bond) &&
      (vBlock.isStaticFoundation || this.verticallySupported[vBlock.index] === 1)
    );
  }

  private isNonUpwardSupportBond(
    uBlock: PhysicsBlockRecord,
    vBlock: PhysicsBlockRecord,
    bond: BondRecord,
  ): boolean {
    if (bond.kind === 'lateral') return true;
    return this.isDownwardSupportBond(uBlock, vBlock, bond);
  }

  /**
   * Lazily memoized per-tick check: returns true if grounded non-foundation block `blockIdx`
   * overhangs its direct grounded downward support footprint (`deltaOut > 0.2 m`), OR
   * overhangs its effective non-overhanging base support hull reached strictly downward through
   * self-overhanging intermediate girders/beams. Hanging dead-load blocks (`verticallySupported !== 1`)
   * are never treated as downward ground supports.
   * Always false for grounded piers, intact 2-pier viaduct spans, 0%-overhang walls, and tiled walls.
   */
  private isSelfOverhanging(blockIdx: number): boolean {
    const cached = this.selfOverhangingCache[blockIdx]!;
    if (cached !== -1) return cached === 1;

    const block = this.blocks[blockIdx]!;
    if (block.isStaticFoundation || this.verticallySupported[blockIdx] !== 1 || !block.body.isValid()) {
      this.selfOverhangingCache[blockIdx] = 0;
      return false;
    }

    const downBonds = this.scratchSelfDownBonds;
    downBonds.length = 0;
    const vBonds = this.bondsByBlock[blockIdx]!;
    for (let j = 0; j < vBonds.length; j++) {
      const b = vBonds[j]!;
      if (b.broken) continue;
      const other = b.blockA === block ? b.blockB : b.blockA;
      if (this.isGroundedDownwardSupportBond(block, other, b)) {
        downBonds.push(b);
      }
    }

    if (downBonds.length === 0) {
      this.selfOverhangingCache[blockIdx] = 0;
      return false;
    }

    this.collectCutSupportPoints(downBonds, this.scratchSelfSupportPoints);
    const pos = block.body.translation(this.scratchPosA);
    const deltaOut = computeDistanceOutsideSupportHull(pos.x, pos.z, this.scratchSelfSupportPoints);
    if (deltaOut > 0.2) {
      this.selfOverhangingCache[blockIdx] = 1;
      return true;
    }

    // Mark temporarily as 0 before recursing down strictly lower-elevation vertical supports (DAG)
    this.selfOverhangingCache[blockIdx] = 0;
    let anyDownOverhanging = false;
    for (let j = 0; j < vBonds.length; j++) {
      const b = vBonds[j]!;
      if (b.broken) continue;
      const other = b.blockA === block ? b.blockB : b.blockA;
      if (!this.isGroundedDownwardSupportBond(block, other, b)) continue;
      if (!other.isStaticFoundation && this.isSelfOverhanging(other.index)) {
        anyDownOverhanging = true;
        break;
      }
    }

    if (!anyDownOverhanging) {
      return false;
    }

    // Trace strictly downward through self-overhanging supports using local buffers (zero scratch aliasing)
    // to collect the effective non-overhanging base support hull.
    const effectiveBaseBonds: BondRecord[] = [];
    const dagQueue: number[] = [blockIdx];
    const dagVisited = new Set<number>([blockIdx]);
    let head = 0;
    while (head < dagQueue.length) {
      const u = dagQueue[head++]!;
      const uBlk = this.blocks[u]!;
      const uBonds = this.bondsByBlock[u]!;
      for (let j = 0; j < uBonds.length; j++) {
        const b = uBonds[j]!;
        if (b.broken) continue;
        const other = b.blockA === uBlk ? b.blockB : b.blockA;
        if (!this.isGroundedDownwardSupportBond(uBlk, other, b)) continue;
        if (!other.isStaticFoundation && this.isSelfOverhanging(other.index)) {
          if (!dagVisited.has(other.index)) {
            dagVisited.add(other.index);
            dagQueue.push(other.index);
          }
        } else {
          effectiveBaseBonds.push(b);
        }
      }
    }

    if (effectiveBaseBonds.length === 0) {
      this.selfOverhangingCache[blockIdx] = 0;
      return false;
    }

    this.collectCutSupportPoints(effectiveBaseBonds, this.scratchSelfSupportPoints);
    const basePos = block.body.translation(this.scratchPosA);
    const effectiveDeltaOut = computeDistanceOutsideSupportHull(
      basePos.x,
      basePos.z,
      this.scratchSelfSupportPoints,
    );
    const isOver = effectiveDeltaOut > 0.2;
    this.selfOverhangingCache[blockIdx] = isOver ? 1 : 0;
    return isOver;
  }

  /**
   * Computes blocks that are stably self-supporting on downward vertical support paths
   * originating from static foundations without relying on any overhanging assembly.
   * Used in Pass 3 so vertical tension hangers beneath an independently supported overhead
   * bridge deck do not swallow that overhead deck into overhanging subgraph S.
   */
  private computeIndependentlyGrounded(): void {
    const n = this.blocks.length;
    this.independentlyGrounded.fill(0);
    for (let i = 0; i < n; i++) {
      const blk = this.blocks[i]!;
      if (blk.isStaticFoundation) {
        this.independentlyGrounded[i] = 1;
      } else if (this.verticallySupported[i] === 1) {
        this.isSelfOverhanging(i);
      }
    }

    const downBonds = this.scratchSelfDownBonds;
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < n; i++) {
        if (this.independentlyGrounded[i] === 1) continue;
        if (this.verticallySupported[i] !== 1) continue;
        if (this.selfOverhangingCache[i] !== 0) continue;
        const blk = this.blocks[i]!;
        if (!blk.body.isValid()) continue;

        downBonds.length = 0;
        const vBonds = this.bondsByBlock[i]!;
        for (let j = 0; j < vBonds.length; j++) {
          const b = vBonds[j]!;
          if (b.broken) continue;
          const other = b.blockA === blk ? b.blockB : b.blockA;
          if (
            this.isGroundedDownwardSupportBond(blk, other, b) &&
            (other.isStaticFoundation || this.independentlyGrounded[other.index] === 1)
          ) {
            downBonds.push(b);
          }
        }
        if (downBonds.length === 0) continue;

        this.collectCutSupportPoints(downBonds, this.scratchSelfSupportPoints);
        const pos = blk.body.translation(this.scratchPosA);
        const deltaOut = computeDistanceOutsideSupportHull(
          pos.x,
          pos.z,
          this.scratchSelfSupportPoints,
        );
        if (deltaOut <= 0.2) {
          this.independentlyGrounded[i] = 1;
          changed = true;
        }
      }
    }
  }

  private evaluateCantileverAndCompressiveOverload(
    fixedDt: number,
    outFractures: FractureEvent[],
  ): void {
    const n = this.blocks.length;
    const absG = Math.abs(GRAVITY);
    const evaluatedCutKeys = new Set<string>();
    const pendingBondStress = new Map<BondRecord, number>();
    const supportPoints: Vec2[] = [];

    for (let i = 0; i < n; i++) {
      const seed = this.blocks[i]!;
      if (seed.isStaticFoundation) continue;
      if (this.groundedDepth[i]! <= 0) continue;

      const incident = this.bondsByBlock[i]!;
      let activeDownward = 0;
      for (let j = 0; j < incident.length; j++) {
        const b = incident[j]!;
        if (b.broken) continue;
        const other = b.blockA === seed ? b.blockB : b.blockA;
        if (this.isGroundedDownwardSupportBond(seed, other, b)) {
          activeDownward++;
        }
      }

      // Only seed Channel 4 from blocks that genuinely lost at least one grounded downward support
      // (never from losing an upward roof ornament or non-supporting decorative side/underside block)
      const lostDownwardSupport = activeDownward < this.initialDownwardSupportCount[i]!;
      if (!lostDownwardSupport) continue;

      // Collect upper subgraph S supported at or above seed's base elevation,
      // plus any vertically-unsupported hanging dead-load blocks attached downward or laterally
      const cutY = seed.initialPosition.y - seed.halfExtents.y - 0.15;
      const inSubgraph = new Uint8Array(n);
      const subNodes: number[] = [i];
      inSubgraph[i] = 1;

      let head = 0;
      while (head < subNodes.length) {
        const u = subNodes[head++]!;
        const uBlock = this.blocks[u]!;
        const uBonds = this.bondsByBlock[u]!;
        for (let j = 0; j < uBonds.length; j++) {
          const b = uBonds[j]!;
          if (b.broken) continue;
          const v = b.blockA.index === u ? b.blockB.index : b.blockA.index;
          if (inSubgraph[v] === 1) continue;
          const vBlock = this.blocks[v]!;
          if (vBlock.isStaticFoundation) continue;
          const vBottom = vBlock.initialPosition.y - vBlock.halfExtents.y;
          const isAboveCut = vBlock.initialPosition.y >= cutY && vBottom >= cutY - 0.2;
          const isDirectlyAbove = b.kind === 'vertical' && vBlock.initialPosition.y > uBlock.initialPosition.y;
          const isHangingDeadLoad =
            this.verticallySupported[v] === 0 &&
            (b.kind === 'lateral' ||
              (b.kind === 'vertical' && vBlock.initialPosition.y < uBlock.initialPosition.y - 1e-4));
          if (isAboveCut || isDirectlyAbove || isHangingDeadLoad) {
            inSubgraph[v] = 1;
            subNodes.push(v);
          }
        }
      }

      // Partition cut-set bonds connecting u ∈ S to v ∉ S:
      // - Grounded downward supports: foundation bonds or vertical bonds into vertically-supported blocks strictly below u
      // - Intact lateral cantilever anchors: active lateral bonds to strictly lower graphDepth grounded blocks
      // Strictly ignore hanging dead-load blocks, upward ornaments, and broken lateral sibling/window bonds.
      const cutBonds: BondRecord[] = [];
      let initialDownwardCutCount = 0;
      let activeDownwardCutCount = 0;
      let initialDownwardCapacity = 0;
      let activeDownwardCapacity = 0;

      for (let s = 0; s < subNodes.length; s++) {
        const u = subNodes[s]!;
        const uBlock = this.blocks[u]!;
        const uDepth = this.groundedDepth[u]!;
        const uBonds = this.bondsByBlock[u]!;
        for (let j = 0; j < uBonds.length; j++) {
          const b = uBonds[j]!;
          const v = b.blockA.index === u ? b.blockB.index : b.blockA.index;
          if (inSubgraph[v] === 1) continue;
          const vBlock = this.blocks[v]!;

          if (
            this.isDownwardSupportBond(uBlock, vBlock, b) &&
            (vBlock.isStaticFoundation || this.initialVerticallySupported[v] === 1)
          ) {
            initialDownwardCutCount++;
            initialDownwardCapacity += b.baseThreshold;
            if (!b.broken && (vBlock.isStaticFoundation || this.verticallySupported[v] === 1)) {
              activeDownwardCutCount++;
              activeDownwardCapacity += b.baseThreshold * b.thresholdMultiplier;
              cutBonds.push(b);
            }
          } else if (!b.broken && b.kind === 'lateral') {
            const vDepth = this.groundedDepth[v]!;
            if (vDepth >= 0 && vDepth < uDepth) {
              cutBonds.push(b);
            }
          }
        }
      }

      // Require genuine loss of downward support before triggering EITHER overturning OR buckling
      if (cutBonds.length === 0 || activeDownwardCutCount >= initialDownwardCutCount) continue;

      // Deduplicate identical surviving support cut-sets on this tick
      cutBonds.sort((a, b) => a.id - b.id);
      let cutKey = '';
      for (let k = 0; k < cutBonds.length; k++) {
        cutKey += `${cutBonds[k]!.id},`;
      }
      if (evaluatedCutKeys.has(cutKey)) continue;
      evaluatedCutKeys.add(cutKey);

      // Compute mass and current world horizontal CoM of subgraph S
      let totalMass = 0;
      let sumMX = 0;
      let sumMZ = 0;
      for (let s = 0; s < subNodes.length; s++) {
        const blk = this.blocks[subNodes[s]!]!;
        if (!blk.body.isValid()) continue;
        const pos = blk.body.translation(this.scratchPosA);
        totalMass += blk.mass;
        sumMX += blk.mass * pos.x;
        sumMZ += blk.mass * pos.z;
      }
      if (totalMass <= 0) continue;

      const comX = sumMX / totalMass;
      const comZ = sumMZ / totalMass;

      // Compute rotation-invariant 2D XZ convex hull support distance & capacities
      let momentCapacity = 0;
      let compressiveCapacity = 0;
      for (let k = 0; k < cutBonds.length; k++) {
        const cb = cutBonds[k]!;
        const effThresh = cb.baseThreshold * cb.thresholdMultiplier;
        momentCapacity += effThresh * cb.faceSpan * 2.2;
        compressiveCapacity += effThresh * 32.0;
      }

      this.collectCutSupportPoints(cutBonds, supportPoints);
      const deltaOut = computeDistanceOutsideSupportHull(comX, comZ, supportPoints);

      let overloadRatio = 0;
      if (deltaOut > 0.2 && momentCapacity > 0) {
        const overturningMoment = totalMass * absG * deltaOut;
        if (overturningMoment > momentCapacity) {
          overloadRatio = overturningMoment / momentCapacity;
        }
      } else if (
        initialDownwardCapacity > 0 &&
        activeDownwardCapacity <= initialDownwardCapacity * 0.55 &&
        compressiveCapacity > 0
      ) {
        const weight = totalMass * absG;
        if (weight > compressiveCapacity) {
          overloadRatio = weight / compressiveCapacity;
        }
      }

      if (overloadRatio > 1.0) {
        const rate = Math.min(14.0, 4.5 * overloadRatio);
        for (let k = 0; k < cutBonds.length; k++) {
          const cb = cutBonds[k]!;
          const effThresh = cb.baseThreshold * cb.thresholdMultiplier;
          const addStress = effThresh * rate * fixedDt;
          const prev = pendingBondStress.get(cb) ?? 0;
          if (addStress > prev) {
            pendingBondStress.set(cb, addStress);
          }
        }
      }
    }

    // Pass 2: Unsupported horizontal cantilever branches (broken bridges, viaducts, skybridges).
    // Seeds from grounded blocks lacking any vertical support path to foundation that lost at least
    // one non-upward (downward or lateral) bond, strictly stopping BFS at vertically-supported
    // tower/pier anchors so the grounded core is never swallowed into the overhanging branch.
    const visitedCantilever = new Uint8Array(n);

    for (let i = 0; i < n; i++) {
      if (visitedCantilever[i] === 1) continue;
      const seed = this.blocks[i]!;
      if (seed.isStaticFoundation) continue;
      if (this.groundedDepth[i]! <= 0) continue;
      if (this.verticallySupported[i] !== 0) continue;

      const incident = this.bondsByBlock[i]!;
      let activeNonUpward = 0;
      for (let j = 0; j < incident.length; j++) {
        const b = incident[j]!;
        if (b.broken) continue;
        const other = b.blockA === seed ? b.blockB : b.blockA;
        if (this.isNonUpwardSupportBond(seed, other, b)) {
          activeNonUpward++;
        }
      }
      if (activeNonUpward >= this.initialNonUpwardSupportCount[i]!) continue;

      const inBranch = new Uint8Array(n);
      const branchNodes: number[] = [i];
      inBranch[i] = 1;
      visitedCantilever[i] = 1;

      let head = 0;
      while (head < branchNodes.length) {
        const u = branchNodes[head++]!;
        const uBonds = this.bondsByBlock[u]!;
        for (let j = 0; j < uBonds.length; j++) {
          const b = uBonds[j]!;
          if (b.broken) continue;
          const v = b.blockA.index === u ? b.blockB.index : b.blockA.index;
          if (inBranch[v] === 1) continue;
          const vBlock = this.blocks[v]!;
          if (vBlock.isStaticFoundation) continue;
          if (this.verticallySupported[v] !== 0) continue;
          inBranch[v] = 1;
          visitedCantilever[v] = 1;
          branchNodes.push(v);
        }
      }

      const cutBonds: BondRecord[] = [];
      for (let s = 0; s < branchNodes.length; s++) {
        const u = branchNodes[s]!;
        const uBonds = this.bondsByBlock[u]!;
        for (let j = 0; j < uBonds.length; j++) {
          const b = uBonds[j]!;
          if (b.broken) continue;
          const v = b.blockA.index === u ? b.blockB.index : b.blockA.index;
          if (inBranch[v] === 1) continue;
          cutBonds.push(b);
        }
      }

      if (cutBonds.length === 0) continue;

      // Require that this cantilever branch genuinely lost at least one anchor/pier support bond
      // (or contains a block that lost its original vertical pier support).
      // Cosmetic outboard trim / parapet damage on an intact 1-anchor cantilever keeps 1 >= 1 and skips.
      let lostVerticalSupport = false;
      let origCutCount = 0;
      const seenComps = new Set<number>();
      for (let s = 0; s < branchNodes.length; s++) {
        const compId = this.initialCantileverCompId[branchNodes[s]!]!;
        if (compId < 0) {
          lostVerticalSupport = true;
        } else if (!seenComps.has(compId)) {
          seenComps.add(compId);
          origCutCount += this.initialComponentCutBondCount[compId]!;
        }
      }
      if (!lostVerticalSupport && cutBonds.length >= origCutCount) continue;

      cutBonds.sort((a, b) => a.id - b.id);
      let cutKey = 'C:';
      for (let k = 0; k < cutBonds.length; k++) {
        cutKey += `${cutBonds[k]!.id},`;
      }
      if (evaluatedCutKeys.has(cutKey)) continue;
      evaluatedCutKeys.add(cutKey);

      let totalMass = 0;
      let sumMX = 0;
      let sumMZ = 0;
      for (let s = 0; s < branchNodes.length; s++) {
        const blk = this.blocks[branchNodes[s]!]!;
        if (!blk.body.isValid()) continue;
        const pos = blk.body.translation(this.scratchPosA);
        totalMass += blk.mass;
        sumMX += blk.mass * pos.x;
        sumMZ += blk.mass * pos.z;
      }
      if (totalMass <= 0) continue;

      const comX = sumMX / totalMass;
      const comZ = sumMZ / totalMass;

      let momentCapacity = 0;
      for (let k = 0; k < cutBonds.length; k++) {
        const cb = cutBonds[k]!;
        const effThresh = cb.baseThreshold * cb.thresholdMultiplier;
        momentCapacity += effThresh * cb.faceSpan * 2.2;
      }

      this.collectCutSupportPoints(cutBonds, supportPoints);
      const deltaOut = computeDistanceOutsideSupportHull(comX, comZ, supportPoints);

      if (deltaOut > 0.2 && momentCapacity > 0) {
        const overturningMoment = totalMass * absG * deltaOut;
        if (overturningMoment > momentCapacity) {
          const overloadRatio = overturningMoment / momentCapacity;
          const rate = Math.min(14.0, 4.5 * overloadRatio);
          for (let k = 0; k < cutBonds.length; k++) {
            const cb = cutBonds[k]!;
            const effThresh = cb.baseThreshold * cb.thresholdMultiplier;
            const addStress = effThresh * rate * fixedDt;
            const prev = pendingBondStress.get(cb) ?? 0;
            if (addStress > prev) {
              pendingBondStress.set(cb, addStress);
            }
          }
        }
      }
    }

    // Pass 3: Overhanging bridge/viaduct decks & multi-segment / underslung truss spans that
    // lost an incident bond or grounded downward support, gated by the physical Archimedes
    // lever-arm + directional initial-support-hull contraction invariant.
    // Order-independent (uses evaluatedCutKeys deduplication without visitedPass3 masking).
    this.selfOverhangingCache.fill(-1);
    const pass3Seed = new Uint8Array(n);
    let anyPass3Seed = false;
    for (let i = 0; i < n; i++) {
      const blk = this.blocks[i]!;
      if (blk.isStaticFoundation) continue;
      if (this.groundedDepth[i]! <= 0) continue;

      const incident = this.bondsByBlock[i]!;
      const hasBrokenBond = this.activeBondCountByBlock[i]! < incident.length;
      let activeDownward = 0;
      let sitsOnOverhanging = false;

      if (this.verticallySupported[i] === 1) {
        for (let j = 0; j < incident.length; j++) {
          const b = incident[j]!;
          if (b.broken) continue;
          const other = b.blockA === blk ? b.blockB : b.blockA;
          if (this.isGroundedDownwardSupportBond(blk, other, b)) {
            activeDownward++;
            if (!other.isStaticFoundation && this.isSelfOverhanging(other.index)) {
              sitsOnOverhanging = true;
            }
          }
        }
      }

      const lostDownwardSupport =
        this.verticallySupported[i] === 1 && activeDownward < this.initialDownwardSupportCount[i]!;
      if (!hasBrokenBond && !lostDownwardSupport) continue;

      if (this.verticallySupported[i] === 0 || this.isSelfOverhanging(i) || sitsOnOverhanging) {
        pass3Seed[i] = 1;
        anyPass3Seed = true;
      }
    }

    if (anyPass3Seed) {
      this.computeIndependentlyGrounded();
    }

    for (let i = 0; i < n; i++) {
      if (pass3Seed[i] !== 1) continue;

      // Evaluate BOTH (mode 0) the upper-deck cut directly against its immediate vertical piers
      // (so a cantilevered bridge arm atop an opposite-direction corbeled pier still shears off
      // its pier) and (mode 1) the full merged overhanging assembly cut (for stacked multi-layer
      // overhanging decks). Identical cuts are deduplicated in O(1) via evaluatedCutKeys.
      for (let mode = 0; mode < 2; mode++) {
        const descendOverhanging = mode === 1;

        // Collect seed, mutually overhanging sibling decks (including across hanging dead-load bridges),
        // superstructure carried vertically above grounded nodes, and overhanging girders / hanging dead-load
        // ribs beneath — never descending into or laterally coalescing with non-overhanging piers/intact bays.
        const inSubgraph = new Uint8Array(n);
        const subNodes: number[] = [i];
        inSubgraph[i] = 1;
        let hasVertSupportedNode = this.verticallySupported[i] === 1;

        let head = 0;
        while (head < subNodes.length) {
          const u = subNodes[head++]!;
          const uBlock = this.blocks[u]!;
          const uBonds = this.bondsByBlock[u]!;
          const uIsVertSupported = this.verticallySupported[u] === 1;
          const uCanCoalesceLaterally = !uIsVertSupported || this.isSelfOverhanging(u);
          for (let j = 0; j < uBonds.length; j++) {
            const b = uBonds[j]!;
            if (b.broken) continue;
            const v = b.blockA.index === u ? b.blockB.index : b.blockA.index;
            if (inSubgraph[v] === 1) continue;
            const vBlock = this.blocks[v]!;
            if (vBlock.isStaticFoundation) continue;

            if (b.kind === 'vertical') {
              if (vBlock.initialPosition.y > uBlock.initialPosition.y + 1e-4) {
                if (
                  this.independentlyGrounded[v] === 0 &&
                  (descendOverhanging || !this.reachesIndependentUpperSupport(v, u, i)) &&
                  (uIsVertSupported ||
                    this.verticallySupported[v] === 0 ||
                    this.isSelfOverhanging(v))
                ) {
                  inSubgraph[v] = 1;
                  subNodes.push(v);
                  if (this.verticallySupported[v] === 1) {
                    hasVertSupportedNode = true;
                  }
                }
              } else if (
                vBlock.initialPosition.y < uBlock.initialPosition.y - 1e-4 &&
                (this.verticallySupported[v] === 0 ||
                  (descendOverhanging &&
                    this.verticallySupported[v] === 1 &&
                    this.isSelfOverhanging(v)))
              ) {
                inSubgraph[v] = 1;
                subNodes.push(v);
                if (this.verticallySupported[v] === 1) {
                  hasVertSupportedNode = true;
                }
              }
            } else if (
              b.kind === 'lateral' &&
              uCanCoalesceLaterally &&
              (this.verticallySupported[v] === 0 ||
                (this.verticallySupported[v] === 1 && this.isSelfOverhanging(v)))
            ) {
              inSubgraph[v] = 1;
              subNodes.push(v);
              if (this.verticallySupported[v] === 1) {
                hasVertSupportedNode = true;
              }
            }
          }
        }

        if (!hasVertSupportedNode) continue;

        // Collect active grounded support bonds crossing out of S to downward piers/foundations,
        // laterally to independently vertically-supported grounded neighbors, or vertically upward
        // from hanging tension-hanger nodes to intact grounded upper decks.
        const cutBonds: BondRecord[] = [];
        for (let s = 0; s < subNodes.length; s++) {
          const u = subNodes[s]!;
          const uBlock = this.blocks[u]!;
          const uBonds = this.bondsByBlock[u]!;
          for (let j = 0; j < uBonds.length; j++) {
            const b = uBonds[j]!;
            if (b.broken) continue;
            const v = b.blockA.index === u ? b.blockB.index : b.blockA.index;
            if (inSubgraph[v] === 1) continue;
            const vBlock = this.blocks[v]!;
            if (this.isGroundedDownwardSupportBond(uBlock, vBlock, b)) {
              cutBonds.push(b);
            } else if (
              b.kind === 'lateral' &&
              (vBlock.isStaticFoundation || this.verticallySupported[v] === 1)
            ) {
              cutBonds.push(b);
            } else if (
              b.kind === 'vertical' &&
              vBlock.initialPosition.y > uBlock.initialPosition.y + 1e-4 &&
              ((this.verticallySupported[u] === 0 &&
                (vBlock.isStaticFoundation || this.verticallySupported[v] === 1)) ||
                (this.independentlyGrounded[u] === 0 &&
                  (vBlock.isStaticFoundation ||
                    this.independentlyGrounded[v] === 1 ||
                    (!descendOverhanging && this.reachesIndependentUpperSupport(v, u, i)))))
            ) {
              cutBonds.push(b);
            }
          }
        }

        if (cutBonds.length === 0) continue;

        cutBonds.sort((a, b) => a.id - b.id);
        let cutKey = 'P:';
        for (let k = 0; k < cutBonds.length; k++) {
          cutKey += `${cutBonds[k]!.id},`;
        }
        if (evaluatedCutKeys.has(cutKey)) continue;
        evaluatedCutKeys.add(cutKey);

        let totalMass = 0;
        let sumMX = 0;
        let sumMZ = 0;
        for (let s = 0; s < subNodes.length; s++) {
          const blk = this.blocks[subNodes[s]!]!;
          if (!blk.body.isValid()) continue;
          const pos = blk.body.translation(this.scratchPosA);
          totalMass += blk.mass;
          sumMX += blk.mass * pos.x;
          sumMZ += blk.mass * pos.z;
        }
        if (totalMass <= 0) continue;

        const comX = sumMX / totalMass;
        const comZ = sumMZ / totalMass;

        let momentCapacity = 0;
        for (let k = 0; k < cutBonds.length; k++) {
          const cb = cutBonds[k]!;
          const effThresh = cb.baseThreshold * cb.thresholdMultiplier;
          momentCapacity += effThresh * cb.faceSpan * 2.2;
        }

        this.collectCutSupportPoints(cutBonds, supportPoints);
        const overhang = computeSupportHullOverhang(comX, comZ, supportPoints);
        const deltaOut = overhang.deltaOut;

        if (deltaOut > 0.2 && momentCapacity > 0) {
          let overturningMoment = totalMass * absG * deltaOut;

          // In mode 0 (!descendOverhanging), excluded upper superstructure blocks seated directly
          // on a back-span counterweight tail behind S's active downward support hull still exert
          // physical downward gravitational restoring torque about the tipping fulcrum (qx, qz).
          if (!descendOverhanging) {
            overturningMoment -= this.computeBackSpanCounterweightMoment(
              inSubgraph,
              cutBonds,
              comX,
              comZ,
              overhang,
              absG,
            );
          }

          if (
            overturningMoment > momentCapacity &&
            this.hasDirectionalInitialSupportContraction(inSubgraph, subNodes, cutBonds)
          ) {
            const overloadRatio = overturningMoment / momentCapacity;
            const rate = Math.min(14.0, 4.5 * overloadRatio);
            for (let k = 0; k < cutBonds.length; k++) {
              const cb = cutBonds[k]!;
              const effThresh = cb.baseThreshold * cb.thresholdMultiplier;
              const addStress = effThresh * rate * fixedDt;
              const prev = pendingBondStress.get(cb) ?? 0;
              if (addStress > prev) {
                pendingBondStress.set(cb, addStress);
              }
            }
          }
        }
      }
    }

    for (const [bond, addStress] of pendingBondStress) {
      if (bond.broken) continue;
      bond.stress += addStress;
      const effThresh = bond.baseThreshold * bond.thresholdMultiplier;
      if (bond.stress >= effThresh) {
        this.breakBond(bond, bond.stress / effThresh, outFractures);
      }
    }
  }

  private nextBarrierStamp(): number {
    if (this.barrierStampCounter >= 0x7ffffff0) {
      this.barrierStamp.fill(0);
      this.barrierStampCounter = 0;
    }
    return ++this.barrierStampCounter;
  }

  private nextFarStamp(): number {
    if (this.farStampCounter >= 0x7ffffff0) {
      this.farStamp.fill(0);
      this.farStampCounter = 0;
    }
    return ++this.farStampCounter;
  }

  private nextUpwardHangerStamp(): number {
    if (this.upwardHangerStampCounter >= 0x7ffffff0) {
      this.upwardHangerStamp.fill(0);
      this.upwardHangerStampCounter = 0;
    }
    return ++this.upwardHangerStampCounter;
  }

  /**
   * Checks (zero-GC) whether `blk` is a genuinely seated vertical counterweight block:
   * zero active lateral bonds, `supportBond` is its sole active grounded downward support bond,
   * and its horizontal CoM `(blkX, blkZ)` lies within `0.2 m` of `supportBond`'s downward contact
   * footprint (reuses `scratchSingleBond` and `scratchSelfSupportPoints`, overwriting `scratchPosA`).
   */
  private isSeatedSingleSupportCounterweight(
    blk: PhysicsBlockRecord,
    supportBond: BondRecord,
    blkX: number,
    blkZ: number,
  ): boolean {
    const bonds = this.bondsByBlock[blk.index]!;
    let downCount = 0;
    let supportBondIsGroundedDown = false;
    for (let m = 0; m < bonds.length; m++) {
      const ab = bonds[m]!;
      if (ab.broken) continue;
      if (ab.kind === 'lateral') return false;
      const other = ab.blockA === blk ? ab.blockB : ab.blockA;
      if (this.isGroundedDownwardSupportBond(blk, other, ab)) {
        downCount++;
        if (ab === supportBond) supportBondIsGroundedDown = true;
      }
    }
    if (downCount !== 1 || !supportBondIsGroundedDown) return false;

    this.scratchSingleBond.length = 1;
    this.scratchSingleBond[0] = supportBond;
    this.collectCutSupportPoints(this.scratchSingleBond, this.scratchSelfSupportPoints);
    if (this.scratchSelfSupportPoints.length === 0) return false;
    return computeDistanceOutsideSupportHull(blkX, blkZ, this.scratchSelfSupportPoints) <= 0.2;
  }

  /**
   * Computes (zero-GC) the physical gravitational restoring moment exerted on subgraph `S` by
   * excluded upper superstructure blocks seated directly on a back-span counterweight tail
   * strictly behind `S`'s active downward support hull along the outward tipping direction
   * `u_out = (com - q) / deltaOut`. Both direct root seeds and stacked counterweight column
   * blocks must be strictly single-downward-support, non-lateral, and seated directly over
   * their downward contact footprint (`<= 0.2 m`), rejecting multi-support, laterally-anchored,
   * and overhead-suspended back-span slabs.
   */
  private computeBackSpanCounterweightMoment(
    inSubgraph: Uint8Array,
    cutBonds: readonly BondRecord[],
    comX: number,
    comZ: number,
    overhang: SupportHullOverhang,
    absG: number,
  ): number {
    const qx = overhang.closestX;
    const qz = overhang.closestZ;
    const ux = (comX - qx) / overhang.deltaOut;
    const uz = (comZ - qz) / overhang.deltaOut;

    const downCutBonds = this.scratchSelfDownBonds;
    downCutBonds.length = 0;
    for (let k = 0; k < cutBonds.length; k++) {
      const cb = cutBonds[k]!;
      const uBlk = inSubgraph[cb.blockA.index] === 1 ? cb.blockA : cb.blockB;
      const vBlk = uBlk === cb.blockA ? cb.blockB : cb.blockA;
      if (this.isGroundedDownwardSupportBond(uBlk, vBlk, cb)) {
        downCutBonds.push(cb);
      }
    }
    if (downCutBonds.length === 0) return 0;

    this.collectCutSupportPoints(downCutBonds, this.scratchSelfSupportPoints);
    let minDownProj = Infinity;
    for (let p = 0; p < this.scratchSelfSupportPoints.length; p++) {
      const pt = this.scratchSelfSupportPoints[p]!;
      const proj = (pt.x - qx) * ux + (pt.z - qz) * uz;
      if (proj < minDownProj) minDownProj = proj;
    }
    if (minDownProj === Infinity) return 0;

    const cwStamp = this.nextFarStamp();
    let qHead = 0;
    let qTail = 0;
    let restoringMoment = 0;

    for (let k = 0; k < cutBonds.length; k++) {
      const cb = cutBonds[k]!;
      if (cb.kind !== 'vertical') continue;
      const uIdx = inSubgraph[cb.blockA.index] === 1 ? cb.blockA.index : cb.blockB.index;
      const vIdx = uIdx === cb.blockA.index ? cb.blockB.index : cb.blockA.index;
      if (inSubgraph[vIdx] === 1 || this.farStamp[vIdx] === cwStamp) continue;
      const uBlk = this.blocks[uIdx]!;
      const vBlk = this.blocks[vIdx]!;
      if (
        vBlk.isStaticFoundation ||
        !vBlk.body.isValid() ||
        this.independentlyGrounded[vIdx] === 1 ||
        vBlk.initialPosition.y <= uBlk.initialPosition.y + 1e-4
      ) {
        continue;
      }
      const vPos = vBlk.body.translation(this.scratchPosA);
      const vx = vPos.x;
      const vz = vPos.z;
      const projV = (vx - qx) * ux + (vz - qz) * uz;
      if (projV >= minDownProj - 0.05) continue;
      if (!this.isSeatedSingleSupportCounterweight(vBlk, cb, vx, vz)) continue;
      this.farStamp[vIdx] = cwStamp;
      this.scratchBfsQueue[qTail++] = vIdx;
      restoringMoment += vBlk.mass * absG * -projV;
    }

    while (qHead < qTail) {
      const cur = this.scratchBfsQueue[qHead++]!;
      const curBlk = this.blocks[cur]!;
      const curBonds = this.bondsByBlock[cur]!;
      for (let j = 0; j < curBonds.length; j++) {
        const b = curBonds[j]!;
        if (b.broken || b.kind !== 'vertical') continue;
        const above = b.blockA.index === cur ? b.blockB.index : b.blockA.index;
        if (inSubgraph[above] === 1 || this.farStamp[above] === cwStamp) continue;
        const aboveBlk = this.blocks[above]!;
        if (
          aboveBlk.isStaticFoundation ||
          !aboveBlk.body.isValid() ||
          this.independentlyGrounded[above] === 1 ||
          aboveBlk.initialPosition.y <= curBlk.initialPosition.y + 1e-4
        ) {
          continue;
        }
        const abovePos = aboveBlk.body.translation(this.scratchPosA);
        const wx = abovePos.x;
        const wz = abovePos.z;
        const projW = (wx - qx) * ux + (wz - qz) * uz;
        if (projW >= minDownProj - 0.05) continue;
        if (!this.isSeatedSingleSupportCounterweight(aboveBlk, b, wx, wz)) continue;
        this.farStamp[above] = cwStamp;
        this.scratchBfsQueue[qTail++] = above;
        restoringMoment += aboveBlk.mass * absG * -projW;
      }
    }

    return restoringMoment;
  }

  /**
   * Checks (zero-GC) whether vertical superstructure node `startIdx` seated above `excludedIdx`
   * is itself independently grounded or reaches another independently grounded support or static
   * foundation across active bonds without passing through `excludedIdx` or `seedIdx`.
   * Used in Pass 3 mode 0 so an upper-story bridge resting on an independent far support cannot
   * mask an unsupported lower-deck cantilever beneath it.
   */
  private reachesIndependentUpperSupport(
    startIdx: number,
    excludedIdx: number,
    seedIdx: number,
  ): boolean {
    if (this.blocks[startIdx]!.isStaticFoundation || this.independentlyGrounded[startIdx] === 1) {
      return true;
    }
    const uCheckStamp = this.nextFarStamp();
    let qHead = 0;
    let qTail = 0;
    this.farStamp[startIdx] = uCheckStamp;
    this.scratchBfsQueue[qTail++] = startIdx;

    while (qHead < qTail) {
      const cur = this.scratchBfsQueue[qHead++]!;
      const curBonds = this.bondsByBlock[cur]!;
      for (let j = 0; j < curBonds.length; j++) {
        const b = curBonds[j]!;
        if (b.broken) continue;
        const nb = b.blockA.index === cur ? b.blockB.index : b.blockA.index;
        if (nb === excludedIdx || nb === seedIdx) continue;
        const nbBlock = this.blocks[nb]!;
        if (nbBlock.isStaticFoundation || this.independentlyGrounded[nb] === 1) {
          return true;
        }
        if (this.farStamp[nb] !== uCheckStamp) {
          this.farStamp[nb] = uCheckStamp;
          this.scratchBfsQueue[qTail++] = nb;
        }
      }
    }
    return false;
  }

  private isInitialGroundedDownwardSupportBond(
    upper: PhysicsBlockRecord,
    lower: PhysicsBlockRecord,
    bond: BondRecord,
  ): boolean {
    return (
      bond.kind === 'vertical' &&
      lower.initialPosition.y < upper.initialPosition.y - 1e-4 &&
      (lower.isStaticFoundation || this.initialVerticallySupported[lower.index] === 1)
    );
  }

  private isInitialGroundedUpwardHangerBond(
    hanging: PhysicsBlockRecord,
    upper: PhysicsBlockRecord,
    bond: BondRecord,
  ): boolean {
    return (
      this.initialVerticallySupported[hanging.index] === 0 &&
      bond.kind === 'vertical' &&
      upper.initialPosition.y > hanging.initialPosition.y + 1e-4 &&
      (upper.isStaticFoundation || this.initialVerticallySupported[upper.index] === 1)
    );
  }

  private isInitialUpwardToGroundedBond(
    lower: PhysicsBlockRecord,
    upper: PhysicsBlockRecord,
    bond: BondRecord,
  ): boolean {
    return (
      bond.kind === 'vertical' &&
      upper.initialPosition.y > lower.initialPosition.y + 1e-4 &&
      (upper.isStaticFoundation || this.initialVerticallySupported[upper.index] === 1)
    );
  }

  /**
   * Refined Archimedes Lever-Arm + Barrier-Bounded Downward-Load Invariant (evaluated strictly
   * in the t = 0 initial frame): verifies that at least one broken boundary bond strictly
   * outboard of S's tipping fulcrum Q_0 originally led to an outboard grounded support along
   * outward overturning direction u_out (sFar > 0.2) that materially contracted S's initial
   * overhang (dInit < d0 - 0.05 and either sFar > d0 or dInit <= 0.5 * d0).
   */
  private hasDirectionalInitialSupportContraction(
    inSubgraph: Uint8Array,
    subNodes: readonly number[],
    cutBonds: readonly BondRecord[],
  ): boolean {
    let totalMass = 0;
    let sumMX = 0;
    let sumMZ = 0;
    for (let s = 0; s < subNodes.length; s++) {
      const blk = this.blocks[subNodes[s]!]!;
      totalMass += blk.mass;
      sumMX += blk.mass * blk.initialPosition.x;
      sumMZ += blk.mass * blk.initialPosition.z;
    }
    if (totalMass <= 0) return false;

    const comX0 = sumMX / totalMass;
    const comZ0 = sumMZ / totalMass;

    this.collectCutSupportPoints(cutBonds, this.scratchInitCutPoints, true);
    const initOver = computeSupportHullOverhang(comX0, comZ0, this.scratchInitCutPoints);
    if (initOver.deltaOut <= 0.05) return false;

    const qx = initOver.closestX;
    const qz = initOver.closestZ;
    const ux = (comX0 - qx) / initOver.deltaOut;
    const uz = (comZ0 - qz) / initOver.deltaOut;

    // 1. Build Barrier Set B(S): external endpoints v not in S of cutBonds + strictly downward
    //    t = 0 grounded vertical support ancestors (blocks lateral/upward leakage into shared
    //    bases, piers, podiums, and foundations).
    const bStamp = this.nextBarrierStamp();
    let qHead = 0;
    let qTail = 0;
    for (let k = 0; k < cutBonds.length; k++) {
      const cb = cutBonds[k]!;
      const v = inSubgraph[cb.blockA.index] === 1 ? cb.blockB.index : cb.blockA.index;
      if (this.barrierStamp[v] !== bStamp) {
        this.barrierStamp[v] = bStamp;
        this.scratchBfsQueue[qTail++] = v;
      }
    }
    while (qHead < qTail) {
      const cur = this.scratchBfsQueue[qHead++]!;
      const curBlock = this.blocks[cur]!;
      if (curBlock.isStaticFoundation) continue;
      const curBonds = this.bondsByBlock[cur]!;
      for (let j = 0; j < curBonds.length; j++) {
        const b = curBonds[j]!;
        if (b.kind !== 'vertical') continue;
        const below = b.blockA.index === cur ? b.blockB.index : b.blockA.index;
        if (inSubgraph[below] === 1 || this.barrierStamp[below] === bStamp) continue;
        const belowBlock = this.blocks[below]!;
        if (this.isInitialGroundedDownwardSupportBond(curBlock, belowBlock, b)) {
          this.barrierStamp[below] = bStamp;
          this.scratchBfsQueue[qTail++] = below;
        }
      }
    }

    // 2. Trace farSupportBonds at t = 0 from every broken boundary bond (u in S, w not in S)
    //    whose t = 0 contact footprint extends strictly outboard of tipping fulcrum Q_0 along +u_out.
    const fStamp = this.nextFarStamp();
    const farSupportBonds = this.scratchFarSupportBonds;
    farSupportBonds.length = 0;
    qHead = 0;
    qTail = 0;

    for (let s = 0; s < subNodes.length; s++) {
      const u = subNodes[s]!;
      const uBlock = this.blocks[u]!;
      const uBonds = this.bondsByBlock[u]!;
      for (let j = 0; j < uBonds.length; j++) {
        const b = uBonds[j]!;
        if (!b.broken) continue;
        const w = b.blockA.index === u ? b.blockB.index : b.blockA.index;
        if (inSubgraph[w] === 1) continue;
        const wBlock = this.blocks[w]!;

        // Fulcrum-side outboard leverage gate: a broken bond at or behind Q_0 along +u_out
        // never held up the overhanging assembly, and a near-fulcrum tie whose own contact
        // footprint barely reduces S's overhang cannot teleport a distant remote pier onto S.
        this.scratchSingleBond.length = 1;
        this.scratchSingleBond[0] = b;
        this.collectCutSupportPoints(this.scratchSingleBond, this.scratchBrokenBondPoints, true);
        let maxBondProj = -Infinity;
        for (let pIdx = 0; pIdx < this.scratchBrokenBondPoints.length; pIdx++) {
          const pt = this.scratchBrokenBondPoints[pIdx]!;
          const proj = (pt.x - qx) * ux + (pt.z - qz) * uz;
          if (proj > maxBondProj) maxBondProj = proj;
        }
        if (maxBondProj <= 0.1 || maxBondProj < initOver.deltaOut * 0.5) continue;

        // Directly broken t = 0 grounded downward support or upward tension-hanger bond onto
        // a static foundation or Barrier Set B(S)
        const isDirectDownwardSupport =
          this.isInitialGroundedDownwardSupportBond(uBlock, wBlock, b) &&
          (wBlock.isStaticFoundation || this.barrierStamp[w] === bStamp);
        const isDirectUpwardHanger =
          (this.isInitialGroundedUpwardHangerBond(uBlock, wBlock, b) ||
            (this.independentlyGrounded[u] === 0 &&
              this.isInitialUpwardToGroundedBond(uBlock, wBlock, b))) &&
          (wBlock.isStaticFoundation || this.barrierStamp[w] === bStamp);
        if (isDirectDownwardSupport || isDirectUpwardHanger) {
          farSupportBonds.push(b);
          continue;
        }

        if (this.barrierStamp[w] === bStamp) continue;

        if (wBlock.isStaticFoundation) {
          farSupportBonds.push(b);
          continue;
        }

        if (this.farStamp[w] !== fStamp) {
          this.farStamp[w] = fStamp;
          this.scratchBfsQueue[qTail++] = w;
        }
      }
    }

    const uStamp = this.nextUpwardHangerStamp();
    while (qHead < qTail) {
      const cur = this.scratchBfsQueue[qHead++]!;
      const curBlock = this.blocks[cur]!;
      const curBonds = this.bondsByBlock[cur]!;

      if (this.initialVerticallySupported[cur] === 0) {
        // Hanging chain at t = 0: traverse all t = 0 bonds outside S and B(S), while emitting
        // upward vertical tension-hanger bonds onto B(S) or independently grounded overhead decks
        // directly at their hanger attachment footprint without teleporting to distant piers.
        for (let j = 0; j < curBonds.length; j++) {
          const b = curBonds[j]!;
          const nb = b.blockA.index === cur ? b.blockB.index : b.blockA.index;
          if (inSubgraph[nb] === 1) continue;
          const nbBlock = this.blocks[nb]!;
          if (this.barrierStamp[nb] === bStamp) {
            if (this.isInitialGroundedUpwardHangerBond(curBlock, nbBlock, b)) {
              farSupportBonds.push(b);
            }
            continue;
          }
          if (
            nbBlock.isStaticFoundation ||
            (this.independentlyGrounded[nb] === 1 &&
              this.isInitialGroundedUpwardHangerBond(curBlock, nbBlock, b))
          ) {
            farSupportBonds.push(b);
            continue;
          }
          if (this.farStamp[nb] !== fStamp) {
            this.farStamp[nb] = fStamp;
            this.scratchBfsQueue[qTail++] = nb;
          }
        }
      } else {
        // Check whether cur had any t = 0 downward grounded support outside S and outside the
        // current upward vertical tension-hanger chain seated exclusively on S.
        let hasExternalDownward = false;
        for (let j = 0; j < curBonds.length; j++) {
          const b = curBonds[j]!;
          const nb = b.blockA.index === cur ? b.blockB.index : b.blockA.index;
          if (inSubgraph[nb] === 1 || this.upwardHangerStamp[nb] === uStamp) continue;
          const nbBlock = this.blocks[nb]!;
          if (this.isInitialGroundedDownwardSupportBond(curBlock, nbBlock, b)) {
            hasExternalDownward = true;
            break;
          }
        }

        if (!hasExternalDownward) {
          this.upwardHangerStamp[cur] = uStamp;
          for (let j = 0; j < curBonds.length; j++) {
            const b = curBonds[j]!;
            const nb = b.blockA.index === cur ? b.blockB.index : b.blockA.index;
            if (inSubgraph[nb] === 1) continue;
            const nbBlock = this.blocks[nb]!;
            if (
              b.kind !== 'lateral' &&
              !this.isInitialUpwardToGroundedBond(curBlock, nbBlock, b)
            ) {
              continue;
            }
            if (
              nbBlock.isStaticFoundation ||
              this.barrierStamp[nb] === bStamp ||
              this.independentlyGrounded[nb] === 1
            ) {
              farSupportBonds.push(b);
            } else if (this.farStamp[nb] !== fStamp) {
              this.farStamp[nb] = fStamp;
              this.scratchBfsQueue[qTail++] = nb;
            }
          }
          continue;
        }

        // Vertically grounded at t = 0 with external downward support: always descend strictly
        // downward to static foundations or B(S). When cur itself was initially self-overhanging,
        // additionally allow lateral bonds or downward hanging-chord bonds — never upward vertical
        // climbing into grounded rooftop superstructures.
        const allowOverhangContinuation = this.initialSelfOverhanging[cur] === 1;
        for (let j = 0; j < curBonds.length; j++) {
          const b = curBonds[j]!;
          const nb = b.blockA.index === cur ? b.blockB.index : b.blockA.index;
          if (inSubgraph[nb] === 1) continue;
          const nbBlock = this.blocks[nb]!;

          if (this.isInitialGroundedDownwardSupportBond(curBlock, nbBlock, b)) {
            if (nbBlock.isStaticFoundation || this.barrierStamp[nb] === bStamp) {
              farSupportBonds.push(b);
            } else if (this.farStamp[nb] !== fStamp) {
              this.farStamp[nb] = fStamp;
              this.scratchBfsQueue[qTail++] = nb;
            }
          } else if (allowOverhangContinuation) {
            const isAllowedNonDownward =
              b.kind === 'lateral' ||
              (b.kind === 'vertical' &&
                nbBlock.initialPosition.y < curBlock.initialPosition.y - 1e-4 &&
                this.initialVerticallySupported[nb] === 0);
            if (!isAllowedNonDownward) continue;
            if (this.barrierStamp[nb] === bStamp) continue;
            if (nbBlock.isStaticFoundation) {
              farSupportBonds.push(b);
              continue;
            }
            if (this.farStamp[nb] !== fStamp) {
              this.farStamp[nb] = fStamp;
              this.scratchBfsQueue[qTail++] = nb;
            }
          }
        }
      }
    }

    if (farSupportBonds.length === 0) return false;

    this.collectCutSupportPoints(farSupportBonds, this.scratchFarPoints, true);
    if (this.scratchFarPoints.length === 0) return false;

    let sFar = -Infinity;
    for (let k = 0; k < this.scratchFarPoints.length; k++) {
      const p = this.scratchFarPoints[k]!;
      const proj = (p.x - qx) * ux + (p.z - qz) * uz;
      if (proj > sFar) sFar = proj;
    }

    if (sFar <= 0.2) return false;

    const unionPoints = this.scratchUnionPoints;
    unionPoints.length = 0;
    for (let k = 0; k < this.scratchInitCutPoints.length; k++) {
      unionPoints.push(this.scratchInitCutPoints[k]!);
    }
    for (let k = 0; k < this.scratchFarPoints.length; k++) {
      unionPoints.push(this.scratchFarPoints[k]!);
    }

    const dInit = computeDistanceOutsideSupportHull(comX0, comZ0, unionPoints);
    return (
      dInit < initOver.deltaOut - 0.05 &&
      (sFar > initOver.deltaOut || dInit <= initOver.deltaOut * 0.5)
    );
  }

  private getBondWorldMidpoint(bond: BondRecord, useInitialPose = false): Vec3 {
    const posA =
      !useInitialPose && bond.blockA.body.isValid()
        ? bond.blockA.body.translation(this.scratchPosA)
        : bond.blockA.initialPosition;
    const rotA =
      !useInitialPose && bond.blockA.body.isValid()
        ? bond.blockA.body.rotation(this.scratchRotA)
        : bond.blockA.initialRotation;
    const posB =
      !useInitialPose && bond.blockB.body.isValid()
        ? bond.blockB.body.translation(this.scratchPosB)
        : bond.blockB.initialPosition;
    const rotB =
      !useInitialPose && bond.blockB.body.isValid()
        ? bond.blockB.body.rotation(this.scratchRotB)
        : bond.blockB.initialRotation;

    const offA = rotateVecByQuat(rotA, bond.localAnchorA, this.scratchOffA);
    const offB = rotateVecByQuat(rotB, bond.localAnchorB, this.scratchOffB);

    return {
      x: 0.5 * (posA.x + offA.x + posB.x + offB.x),
      y: 0.5 * (posA.y + offA.y + posB.y + offB.y),
      z: 0.5 * (posA.z + offA.z + posB.z + offB.z),
    };
  }

  private breakBond(
    bond: BondRecord,
    stressRatio: number,
    outFractures: FractureEvent[],
  ): void {
    if (bond.broken) return;
    bond.broken = true;
    this.activeBondCountByBlock[bond.blockA.index] = Math.max(
      0,
      this.activeBondCountByBlock[bond.blockA.index]! - 1,
    );
    this.activeBondCountByBlock[bond.blockB.index] = Math.max(
      0,
      this.activeBondCountByBlock[bond.blockB.index]! - 1,
    );
    this.hasAnyBrokenBond = true;
    this.topologyDirty = true;

    const pos = this.getBondWorldMidpoint(bond);

    if (this.world && bond.joint.isValid()) {
      this.world.removeImpulseJoint(bond.joint, true);
    }

    if (!bond.blockA.isStaticFoundation) {
      bond.blockA.fractured = true;
      if (bond.blockA.body.isValid()) bond.blockA.body.wakeUp();
      if (bond.blockA.collider.isValid()) {
        bond.blockA.collider.setFriction(Math.min(bond.blockA.materialSpec.friction, 0.24));
      }
    }
    if (!bond.blockB.isStaticFoundation) {
      bond.blockB.fractured = true;
      if (bond.blockB.body.isValid()) bond.blockB.body.wakeUp();
      if (bond.blockB.collider.isValid()) {
        bond.blockB.collider.setFriction(Math.min(bond.blockB.materialSpec.friction, 0.24));
      }
    }

    const material: MaterialKind =
      bond.blockA.materialSpec.fractureThreshold <= bond.blockB.materialSpec.fractureThreshold
        ? bond.blockA.spec.material
        : bond.blockB.spec.material;

    outFractures.push({
      position: pos,
      material,
      intensity: clamp(stressRatio / 2.5, 0.25, 1.0),
    });
  }
}
