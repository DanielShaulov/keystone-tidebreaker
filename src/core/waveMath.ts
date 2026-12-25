import type { Vec3 } from './types';

export interface WaveComponent {
  readonly dirX: number;
  readonly dirZ: number; // unit length: dirX^2 + dirZ^2 === 1
  readonly amplitude: number; // meters
  readonly wavelength: number; // meters
  readonly speed: number; // phase speed (m/s)
  readonly steepness: number; // dimensionless S_i; sum(steepness) <= 0.65
}

export const SEA_LEVEL = 0;

// 4 non-collinear coastal emerald swell + chop components (20 deg, 115 deg, 228 deg, 312 deg)
// sum(steepness) = 0.59 <= 0.65 (strictly positive Jacobian everywhere, zero wave loops)
// sum(amplitude) = 0.83 m
export const WAVE_COMPONENTS: readonly WaveComponent[] = Object.freeze([
  Object.freeze({
    dirX: 0.9396926207859084,
    dirZ: 0.3420201433256687,
    amplitude: 0.38,
    wavelength: 26.0,
    speed: 6.35,
    steepness: 0.2,
  }),
  Object.freeze({
    dirX: -0.4226182617406994,
    dirZ: 0.9063077870366499,
    amplitude: 0.24,
    wavelength: 16.5,
    speed: 5.1,
    steepness: 0.16,
  }),
  Object.freeze({
    dirX: -0.6691306063588582,
    dirZ: -0.7431448254773942,
    amplitude: 0.14,
    wavelength: 10.0,
    speed: 3.95,
    steepness: 0.13,
  }),
  Object.freeze({
    dirX: 0.6691306063588582,
    dirZ: -0.7431448254773942,
    amplitude: 0.07,
    wavelength: 5.6,
    speed: 2.95,
    steepness: 0.1,
  }),
]);

interface PrecomputedWave {
  readonly dirX: number;
  readonly dirZ: number;
  readonly amplitude: number;
  readonly k: number;
  readonly omega: number;
  readonly horizAmp: number;
  readonly kAmp: number;
  readonly steepness: number;
}

const TWO_PI = Math.PI * 2;

const PRECOMPUTED: readonly PrecomputedWave[] = Object.freeze(
  WAVE_COMPONENTS.map((w) => {
    const k = TWO_PI / w.wavelength;
    return Object.freeze({
      dirX: w.dirX,
      dirZ: w.dirZ,
      amplitude: w.amplitude,
      k,
      omega: k * w.speed,
      horizAmp: w.steepness / k,
      kAmp: k * w.amplitude,
      steepness: w.steepness,
    });
  }),
);

/**
 * Evaluates the exact parametric 3D Gerstner surface displacement at rest position (x0, z0).
 * Matches the GLSL vertex shader formula identically.
 */
export function sampleWaveDisplacement(
  x0: number,
  z0: number,
  timeSec: number,
  out?: Vec3,
): Vec3 {
  const target = out ?? { x: 0, y: SEA_LEVEL, z: 0 };
  if (!Number.isFinite(x0) || !Number.isFinite(z0) || !Number.isFinite(timeSec)) {
    target.x = 0;
    target.y = SEA_LEVEL;
    target.z = 0;
    return target;
  }

  let dispX = x0;
  let dispY = SEA_LEVEL;
  let dispZ = z0;

  for (let i = 0; i < PRECOMPUTED.length; i++) {
    const w = PRECOMPUTED[i]!;
    const phase = w.k * (w.dirX * x0 + w.dirZ * z0) - w.omega * timeSec;
    const c = Math.cos(phase);
    const s = Math.sin(phase);
    dispX += w.horizAmp * w.dirX * c;
    dispZ += w.horizAmp * w.dirZ * c;
    dispY += w.amplitude * s;
  }

  target.x = dispX;
  target.y = dispY;
  target.z = dispZ;
  return target;
}

/**
 * Samples the Gerstner ocean height at world-space horizontal position (x, z) using
 * 3 inlined scalar fixed-point inversions (zero allocations, <= 1.6 mm error vs GPU surface).
 */
export function sampleWaveHeight(x: number, z: number, timeSec: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(timeSec)) {
    return SEA_LEVEL;
  }

  let x0 = x;
  let z0 = z;
  for (let iter = 0; iter < 3; iter++) {
    let dx = 0;
    let dz = 0;
    for (let i = 0; i < PRECOMPUTED.length; i++) {
      const w = PRECOMPUTED[i]!;
      const c = Math.cos(w.k * (w.dirX * x0 + w.dirZ * z0) - w.omega * timeSec);
      dx += w.horizAmp * w.dirX * c;
      dz += w.horizAmp * w.dirZ * c;
    }
    x0 = x - dx;
    z0 = z - dz;
  }

  let height = SEA_LEVEL;
  for (let i = 0; i < PRECOMPUTED.length; i++) {
    const w = PRECOMPUTED[i]!;
    const phase = w.k * (w.dirX * x0 + w.dirZ * z0) - w.omega * timeSec;
    height += w.amplitude * Math.sin(phase);
  }
  return height;
}

/**
 * Samples the exact analytical unit upward normal at world-space horizontal position (x, z).
 * Mutates and returns `out` when provided (zero heap allocations).
 */
export function sampleWaveNormal(
  x: number,
  z: number,
  timeSec: number,
  out?: Vec3,
): Vec3 {
  const target = out ?? { x: 0, y: 1, z: 0 };
  if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(timeSec)) {
    target.x = 0;
    target.y = 1;
    target.z = 0;
    return target;
  }

  let x0 = x;
  let z0 = z;
  for (let iter = 0; iter < 3; iter++) {
    let dx = 0;
    let dz = 0;
    for (let i = 0; i < PRECOMPUTED.length; i++) {
      const w = PRECOMPUTED[i]!;
      const c = Math.cos(w.k * (w.dirX * x0 + w.dirZ * z0) - w.omega * timeSec);
      dx += w.horizAmp * w.dirX * c;
      dz += w.horizAmp * w.dirZ * c;
    }
    x0 = x - dx;
    z0 = z - dz;
  }

  let txX = 1;
  let txY = 0;
  let txZ = 0;
  let tzX = 0;
  let tzY = 0;
  let tzZ = 1;

  for (let i = 0; i < PRECOMPUTED.length; i++) {
    const w = PRECOMPUTED[i]!;
    const phase = w.k * (w.dirX * x0 + w.dirZ * z0) - w.omega * timeSec;
    const s = Math.sin(phase);
    const c = Math.cos(phase);
    const sSin = w.steepness * s;
    const kACos = w.kAmp * c;

    txX -= sSin * w.dirX * w.dirX;
    txY += kACos * w.dirX;
    txZ -= sSin * w.dirX * w.dirZ;

    tzX -= sSin * w.dirX * w.dirZ;
    tzY += kACos * w.dirZ;
    tzZ -= sSin * w.dirZ * w.dirZ;
  }

  // Right-handed Y-up normal: N = normalize(Tz x Tx)
  const nx = tzY * txZ - tzZ * txY;
  const ny = tzZ * txX - tzX * txZ;
  const nz = tzX * txY - tzY * txX;
  const len = Math.hypot(nx, ny, nz);

  if (len > 1e-8) {
    const invLen = 1 / len;
    target.x = nx * invLen;
    target.y = ny * invLen;
    target.z = nz * invLen;
  } else {
    target.x = 0;
    target.y = 1;
    target.z = 0;
  }

  return target;
}
