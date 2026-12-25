import * as THREE from 'three';
import type { MaterialKind } from '../core/types';

export type ProceduralMapKind =
  | 'limestone'
  | 'concrete'
  | 'steel'
  | 'timber'
  | 'brass'
  | 'keystone'
  | 'glass';

export interface MaterialSetOptions {
  /** Browser CanvasTexture resolution (power of 2, clamped to [64, 1024], default 512). */
  textureSize?: number;
  /** Headless/Node DataTexture fallback resolution (power of 2, clamped to [32, 256], default 64). */
  fallbackTextureSize?: number;
  /** Anisotropy cap (clamped to [1, 4], default 4). */
  maxAnisotropy?: number;
  /** Master deterministic PRNG seed (default 0x54494445). */
  seed?: number;
}

export interface GeneratedTextureBuffers {
  readonly width: number;
  readonly height: number;
  readonly albedo: Uint8ClampedArray;
  readonly normal: Uint8ClampedArray;
  readonly roughness: Uint8ClampedArray;
}

export interface MaterialSet {
  readonly limestone: THREE.MeshStandardMaterial;
  readonly concrete: THREE.MeshStandardMaterial;
  readonly steel: THREE.MeshStandardMaterial;
  readonly timber: THREE.MeshStandardMaterial;
  readonly glass: THREE.MeshPhysicalMaterial;
  readonly brass: THREE.MeshStandardMaterial;

  readonly keystone: THREE.MeshStandardMaterial;
  readonly keystoneEmissive: THREE.MeshStandardMaterial;
  readonly lanternBeacon: THREE.MeshStandardMaterial;
  readonly darkIron: THREE.MeshStandardMaterial;

  getMaterial(kind: MaterialKind): THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial;
  readonly textures: readonly THREE.Texture[];
  markTexturesNeedsUpdate(): void;
  onContextLost(): void;
  dispose(): void;
}

const DEFAULT_SEED = 0x54494445; // "TIDE"

const KIND_SALTS: Readonly<Record<ProceduralMapKind, number>> = {
  limestone: 0x1a2b3c4d,
  concrete: 0x2b3c4d5e,
  steel: 0x3c4d5e6f,
  timber: 0x4d5e6f71,
  brass: 0x5e6f7182,
  keystone: 0x6f718293,
  glass: 0x718293a4,
};

const NORMAL_STRENGTHS: Readonly<Record<ProceduralMapKind, number>> = {
  limestone: 2.35,
  concrete: 1.95,
  steel: 1.75,
  timber: 2.15,
  brass: 1.15,
  keystone: 2.65,
  glass: 0.45,
};

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function clampByte(v: number): number {
  const r = Math.round(v);
  return r <= 0 ? 0 : r >= 255 ? 255 : r;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function fract(x: number): number {
  return x - Math.floor(x);
}

function periodicDist(a: number, b: number): number {
  const d = Math.abs(a - b);
  return d <= 0.5 ? d : 1 - d;
}

function sanitizePow2(value: number | undefined, min: number, max: number, fallback: number): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const clamped = Math.min(max, Math.max(min, raw));
  const exp = Math.round(Math.log2(clamped));
  const pow2 = 1 << exp;
  return Math.min(max, Math.max(min, pow2));
}

function sanitizeAnisotropy(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 4;
  return Math.min(4, Math.max(1, Math.round(value)));
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashCell(ix: number, iy: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

interface NoisePyramid {
  readonly g8: Float32Array;
  readonly g16: Float32Array;
  readonly g32: Float32Array;
  readonly g64: Float32Array;
}

function buildGrid(period: number, rng: () => number): Float32Array {
  const arr = new Float32Array(period * period);
  for (let i = 0; i < arr.length; i++) {
    arr[i] = rng();
  }
  return arr;
}

function buildNoisePyramid(seed: number): NoisePyramid {
  const rng = mulberry32(seed);
  return {
    g8: buildGrid(8, rng),
    g16: buildGrid(16, rng),
    g32: buildGrid(32, rng),
    g64: buildGrid(64, rng),
  };
}

function samplePeriodicGrid(
  grid: Float32Array,
  period: number,
  uScaled: number,
  vScaled: number,
): number {
  const mask = period - 1;
  const fx = uScaled * period;
  const fy = vScaled * period;
  const ix0 = Math.floor(fx);
  const iy0 = Math.floor(fy);
  const tx = fx - ix0;
  const ty = fy - iy0;

  // Quintic Hermite fade (C2 continuous for artifact-free Sobel normals)
  const ux = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const uy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);

  const x0 = ix0 & mask;
  const x1 = (x0 + 1) & mask;
  const y0 = (iy0 & mask) * period;
  const y1 = ((iy0 + 1) & mask) * period;

  const v00 = grid[y0 + x0]!;
  const v10 = grid[y0 + x1]!;
  const v01 = grid[y1 + x0]!;
  const v11 = grid[y1 + x1]!;

  const a = v00 + (v10 - v00) * ux;
  const b = v01 + (v11 - v01) * ux;
  return a + (b - a) * uy;
}

function sampleFbm(p: NoisePyramid, u: number, v: number, scaleU = 1, scaleV = 1): number {
  const n0 = samplePeriodicGrid(p.g8, 8, u * scaleU, v * scaleV);
  const n1 = samplePeriodicGrid(p.g16, 16, u * scaleU, v * scaleV);
  const n2 = samplePeriodicGrid(p.g32, 32, u * scaleU, v * scaleV);
  const n3 = samplePeriodicGrid(p.g64, 64, u * scaleU, v * scaleV);
  return n0 * 0.48 + n1 * 0.28 + n2 * 0.16 + n3 * 0.08;
}

/**
 * Pure deterministic CPU PBR texture generator shared by both browser CanvasTexture
 * and headless Node DataTexture paths. All outputs wrap seamlessly at tile borders.
 */
export function generateMaterialTextureBuffers(
  kind: ProceduralMapKind,
  size: number,
  seed: number,
): GeneratedTextureBuffers {
  const safeSize = sanitizePow2(size, 32, 1024, 64);
  const safeSeed = Number.isFinite(seed) ? seed >>> 0 : DEFAULT_SEED;
  const materialSeed = (safeSeed ^ KIND_SALTS[kind]) >>> 0;

  const pixelCount = safeSize * safeSize;
  const albedo = new Uint8ClampedArray(pixelCount * 4);
  const normal = new Uint8ClampedArray(pixelCount * 4);
  const roughness = new Uint8ClampedArray(pixelCount * 4);
  const height = new Float32Array(pixelCount);

  const pyr = buildNoisePyramid(materialSeed);
  const invSize = 1 / safeSize;

  for (let y = 0; y < safeSize; y++) {
    const v = (y + 0.5) * invSize;
    const rowOffset = y * safeSize;

    for (let x = 0; x < safeSize; x++) {
      const u = (x + 0.5) * invSize;
      const idx = rowOffset + x;
      const pIdx = idx * 4;

      let r = 180;
      let g = 180;
      let b = 180;
      let rough = 0.75;
      let h = 0.5;

      switch (kind) {
        case 'limestone': {
          // 4 staggered running-bond ashlar courses (4 rows x 2 columns)
          const rows = 4;
          const cols = 2;
          const vCourse = v * rows;
          const rowIdx = Math.floor(vCourse) & 3;
          const vLocal = vCourse - Math.floor(vCourse);
          const uShift = (rowIdx & 1) === 1 ? 0.5 : 0.0;
          const uCourse = fract(u * cols + uShift);
          const colIdx = Math.floor(fract(u + uShift / cols) * cols) & 1;

          const fbm = sampleFbm(pyr, u, v, 1, 1);
          const strata = samplePeriodicGrid(pyr.g16, 16, u, v * 4);
          const pores = samplePeriodicGrid(pyr.g64, 64, u * 2, v * 2);

          // Slightly chiselled mortar jitter (strictly periodic in u, v)
          const jitterH = (samplePeriodicGrid(pyr.g32, 32, u * 2, v) - 0.5) * 0.025;
          const jitterV = (samplePeriodicGrid(pyr.g32, 32, u, v * 2) - 0.5) * 0.025;

          const edgeDistV = Math.min(vLocal, 1 - vLocal) + jitterH;
          const edgeDistU = Math.min(uCourse, 1 - uCourse) + jitterV;
          const mortarMaskV = 1 - smoothstep(0.028, 0.068, edgeDistV);
          const mortarMaskU = 1 - smoothstep(0.014, 0.042, edgeDistU);
          const mortar = Math.max(mortarMaskV, mortarMaskU);

          // Per-ashlar warm ochre/cream variation
          const stoneTone = (hashCell(colIdx, rowIdx, materialSeed) - 0.5) * 0.16;
          const poreDip = pores < 0.2 ? (0.2 - pores) * 2.2 : 0;

          const stoneR = 200 * (1 + stoneTone + (strata - 0.5) * 0.12 + (fbm - 0.5) * 0.1) - poreDip * 28;
          const stoneG = 186 * (1 + stoneTone * 0.9 + (strata - 0.5) * 0.1 + (fbm - 0.5) * 0.09) - poreDip * 26;
          const stoneB = 158 * (1 + stoneTone * 0.7 + (strata - 0.5) * 0.08 + (fbm - 0.5) * 0.08) - poreDip * 22;

          // Recessed warm-gray mortar (#8c7e68)
          r = lerp(stoneR, 140 + (fbm - 0.5) * 18, mortar);
          g = lerp(stoneG, 126 + (fbm - 0.5) * 16, mortar);
          b = lerp(stoneB, 104 + (fbm - 0.5) * 14, mortar);

          const bevelEdge = smoothstep(0.03, 0.14, Math.min(edgeDistV, edgeDistU * 1.8));
          h = lerp(0.14 + fbm * 0.08, 0.56 + bevelEdge * 0.24 + strata * 0.12 + fbm * 0.08 - poreDip * 0.25, 1 - mortar);
          rough = lerp(0.68 + fbm * 0.14 + poreDip * 0.08, 0.94, mortar);
          break;
        }

        case 'concrete': {
          // 4x2 brutalist board-formed panels with recessed tie-rod holes & vertical coastal rain streaks
          const rows = 4;
          const cols = 2;
          const vPanel = v * rows;
          const uPanel = u * cols;
          const rowIdx = Math.floor(vPanel) & 3;
          const colIdx = Math.floor(uPanel) & 1;
          const vLocal = vPanel - Math.floor(vPanel);
          const uLocal = uPanel - Math.floor(uPanel);

          const fbm = sampleFbm(pyr, u, v, 1, 1);
          const streaks = sampleFbm(pyr, u, v, 4, 1);
          const aggregate = samplePeriodicGrid(pyr.g64, 64, u * 2, v * 2);

          const seamV = 1 - smoothstep(0.012, 0.038, Math.min(vLocal, 1 - vLocal));
          const seamU = 1 - smoothstep(0.008, 0.026, Math.min(uLocal, 1 - uLocal));
          const seam = Math.max(seamV, seamU);

          // Recessed circular formwork tie-rod holes at panel quarters
          const holeDistL = Math.hypot((uLocal - 0.22) * 2, vLocal - 0.5);
          const holeDistR = Math.hypot((uLocal - 0.78) * 2, vLocal - 0.5);
          const holeDist = Math.min(holeDistL, holeDistR);
          const tieHole = 1 - smoothstep(0.032, 0.056, holeDist);

          const panelShift = (hashCell(colIdx, rowIdx, materialSeed) - 0.5) * 0.12;
          const rainDark = smoothstep(0.56, 0.85, streaks) * 0.18;
          const efflorescence = smoothstep(0.72, 0.92, fbm) * 0.14;
          const pit = aggregate < 0.14 ? (0.14 - aggregate) * 2.5 : 0;

          // Base coastal brutalist concrete (#8c9296)
          let baseR = 140 * (1 + panelShift - rainDark) + efflorescence * 48 + (fbm - 0.5) * 20 - pit * 22;
          let baseG = 146 * (1 + panelShift - rainDark) + efflorescence * 46 + (fbm - 0.5) * 20 - pit * 22;
          let baseB = 150 * (1 + panelShift - rainDark * 0.9) + efflorescence * 44 + (fbm - 0.5) * 18 - pit * 20;

          const recess = Math.max(seam, tieHole);
          r = lerp(baseR, 102, recess * 0.85);
          g = lerp(baseG, 108, recess * 0.85);
          b = lerp(baseB, 112, recess * 0.85);

          h = 0.64 + (fbm - 0.5) * 0.14 - pit * 0.18 - seam * 0.34 - tieHole * 0.44;
          const dampRough = lerp(0.86 + (fbm - 0.5) * 0.09, 0.7, rainDark * 3.8);
          rough = clamp01(lerp(dampRough, 0.95, recess * 0.7));
          break;
        }

        case 'steel': {
          // 2x2 marine structural steel plates with raised perimeter rivets, brushed grain, & rust patches
          const plates = 2;
          const uLocal = fract(u * plates);
          const vLocal = fract(v * plates);
          const colIdx = Math.floor(u * plates) & 1;
          const rowIdx = Math.floor(v * plates) & 1;

          const fbm = sampleFbm(pyr, u, v, 1, 1);
          const brush = samplePeriodicGrid(pyr.g64, 64, u, v * 8);
          const rustNoise = sampleFbm(pyr, u, v, 2, 2);

          const edgeU = Math.min(uLocal, 1 - uLocal);
          const edgeV = Math.min(vLocal, 1 - vLocal);
          const seam = 1 - smoothstep(0.008, 0.022, Math.min(edgeU, edgeV));

          // 6 raised hemispherical rivets along each plate edge
          const rivetMargin = 0.065;
          const rivetSpacing = 1 / 6;
          const uRivetCell = fract(uLocal / rivetSpacing + 0.5) - 0.5;
          const vRivetCell = fract(vLocal / rivetSpacing + 0.5) - 0.5;
          const dRivetH = Math.hypot(uRivetCell * rivetSpacing, Math.min(Math.abs(vLocal - rivetMargin), Math.abs(vLocal - (1 - rivetMargin))));
          const dRivetV = Math.hypot(Math.min(Math.abs(uLocal - rivetMargin), Math.abs(uLocal - (1 - rivetMargin))), vRivetCell * rivetSpacing);
          const dRivet = Math.min(dRivetH, dRivetV);
          const rivetRadius = 0.022;
          const rivetMask = dRivet < rivetRadius ? Math.sqrt(Math.max(0, 1 - (dRivet / rivetRadius) * (dRivet / rivetRadius))) : 0;

          // Rust gathers near seams and where fBm > 0.67
          const rustSignal = rustNoise + seam * 0.14 + (edgeU < 0.09 || edgeV < 0.09 ? 0.06 : 0);
          const rustMask = smoothstep(0.67, 0.82, rustSignal);

          const plateTint = (hashCell(colIdx, rowIdx, materialSeed) - 0.5) * 0.1;
          // Brushed gunmetal steel (#4e5862)
          const metalR = 78 * (1 + plateTint) + (brush - 0.5) * 20 + (fbm - 0.5) * 14;
          const metalG = 88 * (1 + plateTint) + (brush - 0.5) * 20 + (fbm - 0.5) * 14;
          const metalB = 98 * (1 + plateTint) + (brush - 0.5) * 22 + (fbm - 0.5) * 14;

          // Warm iron oxide rust (#7c4325 -> #94542d)
          const rustR = 124 + fbm * 26;
          const rustG = 67 + fbm * 18;
          const rustB = 37 + fbm * 10;

          r = lerp(metalR, rustR, rustMask) * (1 - seam * 0.35) + rivetMask * 14;
          g = lerp(metalG, rustG, rustMask) * (1 - seam * 0.35) + rivetMask * 14;
          b = lerp(metalB, rustB, rustMask) * (1 - seam * 0.35) + rivetMask * 14;

          h = 0.52 + (brush - 0.5) * 0.08 - seam * 0.32 + rivetMask * 0.36 + rustMask * (fbm - 0.4) * 0.12;
          const steelRough = 0.28 + brush * 0.1 + fbm * 0.06;
          const rustRough = 0.76 + fbm * 0.12;
          rough = clamp01(lerp(steelRough, rustRough, rustMask) + seam * 0.2);
          break;
        }

        case 'timber': {
          // 6 horizontal salt-weathered coastal cedar planks with staggered butt joints & bolt heads
          const rows = 6;
          const vPlank = v * rows;
          const rowIdx = Math.floor(vPlank) % rows;
          const vLocal = vPlank - Math.floor(vPlank);

          const jointU = hashCell(rowIdx, 7, materialSeed);
          const distButt = periodicDist(u, jointU);
          const plankEdgeV = Math.min(vLocal, 1 - vLocal);

          const grooveV = 1 - smoothstep(0.025, 0.068, plankEdgeV);
          const grooveU = 1 - smoothstep(0.005, 0.016, distButt);
          const groove = Math.max(grooveV, grooveU);

          // Bolt heads on either side of butt joint
          const boltDistA = Math.hypot(periodicDist(u, fract(jointU + 0.032)) * 1.4, (vLocal - 0.5) / rows);
          const boltDistB = Math.hypot(periodicDist(u, fract(jointU - 0.032)) * 1.4, (vLocal - 0.5) / rows);
          const boltMask = 1 - smoothstep(0.009, 0.015, Math.min(boltDistA, boltDistB));

          // Flowing horizontally stretched wood grain rings
          const warp = samplePeriodicGrid(pyr.g16, 16, u, v * 2) * 0.35;
          const ringPhase = (vLocal * 2.8 + warp + samplePeriodicGrid(pyr.g32, 32, u, v * 4) * 0.25) * Math.PI * 2;
          const grain = 0.5 + 0.5 * Math.sin(ringPhase);
          const fineFiber = samplePeriodicGrid(pyr.g64, 64, u, v * 8);
          const saltBleach = smoothstep(0.58, 0.86, sampleFbm(pyr, u, v, 1, 2));

          const plankVar = (hashCell(rowIdx, 19, materialSeed) - 0.5) * 0.16;
          // Cedar (#8a6547) -> salt-bleached (#9c856b) -> dark groove (#684b34)
          const cedarR = 138 * (1 + plankVar) + (grain - 0.5) * 28 + (fineFiber - 0.5) * 14;
          const cedarG = 101 * (1 + plankVar) + (grain - 0.5) * 22 + (fineFiber - 0.5) * 12;
          const cedarB = 71 * (1 + plankVar) + (grain - 0.5) * 16 + (fineFiber - 0.5) * 10;

          let woodR = lerp(cedarR, 156 + (fineFiber - 0.5) * 12, saltBleach * 0.52);
          let woodG = lerp(cedarG, 133 + (fineFiber - 0.5) * 10, saltBleach * 0.52);
          let woodB = lerp(cedarB, 107 + (fineFiber - 0.5) * 10, saltBleach * 0.52);

          woodR = lerp(woodR, 92, groove * 0.78);
          woodG = lerp(woodG, 66, groove * 0.78);
          woodB = lerp(woodB, 46, groove * 0.78);

          r = lerp(woodR, 64, boltMask * 0.8);
          g = lerp(woodG, 68, boltMask * 0.8);
          b = lerp(woodB, 72, boltMask * 0.8);

          h = 0.56 + (grain - 0.5) * 0.16 + (fineFiber - 0.5) * 0.08 - groove * 0.42 - boltMask * 0.16;
          rough = clamp01(lerp(0.64 + (1 - grain) * 0.14 + saltBleach * 0.08, 0.94, groove));
          break;
        }

        case 'brass': {
          // Brushed maritime champagne brass (#d2a452) with subtle Art-Deco panel border groove
          const brush = samplePeriodicGrid(pyr.g64, 64, u, v * 8);
          const fbm = sampleFbm(pyr, u, v, 1, 1);

          const distBorderU = Math.min(u, 1 - u);
          const distBorderV = Math.min(v, 1 - v);
          const decoLineU = Math.abs(distBorderU - 0.08);
          const decoLineV = Math.abs(distBorderV - 0.08);
          const outerEdge = 1 - smoothstep(0.008, 0.022, Math.min(distBorderU, distBorderV));
          const innerGroove = 1 - smoothstep(0.006, 0.016, Math.min(decoLineU, decoLineV));
          const crevice = Math.max(outerEdge * 0.85, innerGroove * 0.65);

          const patina = smoothstep(0.66, 0.88, fbm) * 0.25 + crevice * 0.55;
          const baseR = 210 + (brush - 0.5) * 18 + (fbm - 0.5) * 10;
          const baseG = 164 + (brush - 0.5) * 15 + (fbm - 0.5) * 10;
          const baseB = 82 + (brush - 0.5) * 12 + (fbm - 0.5) * 8;

          // Aged bronze crevice patina (#9c722d)
          r = lerp(baseR, 156, clamp01(patina));
          g = lerp(baseG, 114, clamp01(patina));
          b = lerp(baseB, 45, clamp01(patina));

          h = 0.62 + (brush - 0.5) * 0.06 - crevice * 0.34;
          rough = clamp01(lerp(0.18 + brush * 0.1 + fbm * 0.04, 0.46, clamp01(patina)));
          break;
        }

        case 'keystone': {
          // Carved monumental gilded sandstone/bronze (#d4a44e) with dark carved chevron flutes (#594122)
          const fbm = sampleFbm(pyr, u, v, 1, 1);
          const edgeU = Math.min(u, 1 - u);
          const edgeV = Math.min(v, 1 - v);
          const borderDist = Math.min(edgeU, edgeV);

          const frameGroove = 1 - smoothstep(0.008, 0.026, Math.abs(borderDist - 0.1));
          const insideFrame = smoothstep(0.11, 0.14, borderDist);

          // Strictly periodic chevron flute wave across tile
          const tri = Math.abs(fract(u * 4) * 2 - 1);
          const chevronPhase = fract(v * 4 + tri * 0.5);
          const chevronChannel = (1 - smoothstep(0.06, 0.22, Math.min(chevronPhase, 1 - chevronPhase))) * insideFrame;

          const carve = Math.max(frameGroove, chevronChannel * 0.88);
          const gildedR = 212 + (fbm - 0.5) * 22;
          const gildedG = 164 + (fbm - 0.5) * 18;
          const gildedB = 78 + (fbm - 0.5) * 14;

          r = lerp(gildedR, 89 + (fbm - 0.5) * 12, carve);
          g = lerp(gildedG, 65 + (fbm - 0.5) * 10, carve);
          b = lerp(gildedB, 34 + (fbm - 0.5) * 8, carve);

          h = 0.72 + (fbm - 0.5) * 0.08 - carve * 0.48;
          rough = clamp01(lerp(0.26 + fbm * 0.1, 0.58, carve));
          break;
        }

        case 'glass': {
          // Lightweight coastal sea-mist roughness (0.05..0.15) & micro water-ripple height
          const mist = sampleFbm(pyr, u, v, 2, 2);
          const ripple = samplePeriodicGrid(pyr.g16, 16, u * 2, v * 2);
          r = 125 + (mist - 0.5) * 16;
          g = 196 + (mist - 0.5) * 14;
          b = 200 + (mist - 0.5) * 14;
          h = 0.5 + (ripple - 0.5) * 0.35 + (mist - 0.5) * 0.15;
          rough = 0.05 + mist * 0.1;
          break;
        }
      }

      height[idx] = clamp01(h);
      albedo[pIdx] = clampByte(r);
      albedo[pIdx + 1] = clampByte(g);
      albedo[pIdx + 2] = clampByte(b);
      albedo[pIdx + 3] = 255;

      const roughByte = clampByte(clamp01(rough) * 255);
      roughness[pIdx] = roughByte;
      roughness[pIdx + 1] = roughByte;
      roughness[pIdx + 2] = roughByte;
      roughness[pIdx + 3] = 255;
    }
  }

  // Wrapped 3x3 Sobel tangent-space normal pass (power-of-2 bitmask wrapping)
  const mask = safeSize - 1;
  const strength = NORMAL_STRENGTHS[kind];

  for (let y = 0; y < safeSize; y++) {
    const ym = ((y - 1 + safeSize) & mask) * safeSize;
    const y0 = y * safeSize;
    const yp = ((y + 1) & mask) * safeSize;

    for (let x = 0; x < safeSize; x++) {
      const xm = (x - 1 + safeSize) & mask;
      const xp = (x + 1) & mask;

      const dX =
        height[ym + xp]! +
        2 * height[y0 + xp]! +
        height[yp + xp]! -
        (height[ym + xm]! + 2 * height[y0 + xm]! + height[yp + xm]!);

      const dY =
        height[yp + xm]! +
        2 * height[yp + x]! +
        height[yp + xp]! -
        (height[ym + xm]! + 2 * height[ym + x]! + height[ym + xp]!);

      // Both CanvasTexture and DataTexture use flipY = true (+V upward, -Y in pixel rows)
      const nx = -dX * strength;
      const ny = dY * strength;
      const nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);

      const pIdx = (y0 + x) * 4;
      normal[pIdx] = clampByte((nx * invLen * 0.5 + 0.5) * 255);
      normal[pIdx + 1] = clampByte((ny * invLen * 0.5 + 0.5) * 255);
      normal[pIdx + 2] = clampByte((nz * invLen * 0.5 + 0.5) * 255);
      normal[pIdx + 3] = 255;
    }
  }

  return {
    width: safeSize,
    height: safeSize,
    albedo,
    normal,
    roughness,
  };
}

function createProceduralTexture(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  isColor: boolean,
  anisotropy: number,
): THREE.Texture {
  let texture: THREE.Texture | null = null;

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const imageData = ctx.createImageData(width, height);
      imageData.data.set(pixels);
      ctx.putImageData(imageData, 0, 0);
      texture = new THREE.CanvasTexture(canvas);
    }
  }

  if (!texture) {
    const data = new Uint8Array(pixels.byteLength);
    data.set(pixels);
    texture = new THREE.DataTexture(
      data,
      width,
      height,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    texture.flipY = true;
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
  }

  texture.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Builds the complete cached PBR MaterialSet:
 * - Browser: 512x512 seamless CanvasTexture maps (256x256 for keystone/glass detail maps).
 * - Headless Node/Vitest: 64x64 deterministic DataTexture maps using identical pixel math.
 */
export function createMaterialSet(options?: MaterialSetOptions): MaterialSet {
  const hasDom = typeof document !== 'undefined';
  const mainSize = hasDom
    ? sanitizePow2(options?.textureSize, 64, 1024, 512)
    : sanitizePow2(options?.fallbackTextureSize, 32, 256, 64);
  const detailSize = hasDom
    ? Math.min(256, mainSize)
    : mainSize;
  const anisotropy = sanitizeAnisotropy(options?.maxAnisotropy);
  const seed = typeof options?.seed === 'number' && Number.isFinite(options.seed)
    ? options.seed >>> 0
    : DEFAULT_SEED;

  const ownedTextures = new Set<THREE.Texture>();
  const register = (tex: THREE.Texture): THREE.Texture => {
    ownedTextures.add(tex);
    return tex;
  };

  const makePbrMaps = (kind: ProceduralMapKind, size: number, includeAlbedo: boolean) => {
    const buffers = generateMaterialTextureBuffers(kind, size, seed);
    return {
      map: includeAlbedo
        ? register(createProceduralTexture(buffers.albedo, buffers.width, buffers.height, true, anisotropy))
        : null,
      normalMap: register(createProceduralTexture(buffers.normal, buffers.width, buffers.height, false, anisotropy)),
      roughnessMap: register(createProceduralTexture(buffers.roughness, buffers.width, buffers.height, false, anisotropy)),
    };
  };

  const limestoneMaps = makePbrMaps('limestone', mainSize, true);
  const concreteMaps = makePbrMaps('concrete', mainSize, true);
  const steelMaps = makePbrMaps('steel', mainSize, true);
  const timberMaps = makePbrMaps('timber', mainSize, true);
  const brassMaps = makePbrMaps('brass', mainSize, true);
  const keystoneMaps = makePbrMaps('keystone', detailSize, true);
  const glassMaps = makePbrMaps('glass', detailSize, false);

  const limestone = new THREE.MeshStandardMaterial({
    name: 'mat_limestone',
    map: limestoneMaps.map,
    normalMap: limestoneMaps.normalMap,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughnessMap: limestoneMaps.roughnessMap,
    roughness: 1.0,
    metalness: 0.04,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
    envMapIntensity: 0.9,
  });

  const concrete = new THREE.MeshStandardMaterial({
    name: 'mat_concrete',
    map: concreteMaps.map,
    normalMap: concreteMaps.normalMap,
    normalScale: new THREE.Vector2(0.75, 0.75),
    roughnessMap: concreteMaps.roughnessMap,
    roughness: 1.0,
    metalness: 0.05,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
    envMapIntensity: 0.85,
  });

  const steel = new THREE.MeshStandardMaterial({
    name: 'mat_steel',
    map: steelMaps.map,
    normalMap: steelMaps.normalMap,
    normalScale: new THREE.Vector2(0.7, 0.7),
    roughnessMap: steelMaps.roughnessMap,
    roughness: 1.0,
    metalness: 0.84,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
    envMapIntensity: 1.25,
  });

  const timber = new THREE.MeshStandardMaterial({
    name: 'mat_timber',
    map: timberMaps.map,
    normalMap: timberMaps.normalMap,
    normalScale: new THREE.Vector2(0.8, 0.8),
    roughnessMap: timberMaps.roughnessMap,
    roughness: 1.0,
    metalness: 0.02,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
    envMapIntensity: 0.8,
  });

  const brass = new THREE.MeshStandardMaterial({
    name: 'mat_brass',
    map: brassMaps.map,
    normalMap: brassMaps.normalMap,
    normalScale: new THREE.Vector2(0.45, 0.45),
    roughnessMap: brassMaps.roughnessMap,
    roughness: 1.0,
    metalness: 0.88,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
    envMapIntensity: 1.35,
  });

  // Strictly transmission = 0 so Three.js NEVER allocates an extra transmission FBO render pass.
  // Note: Three.js MeshPhysicalMaterial couples reflectivity <-> ior; set ior = 1.52 cleanly
  // and pair with full specularIntensity + clearcoat + envMapIntensity for crisp reflections.
  const glass = new THREE.MeshPhysicalMaterial({
    name: 'mat_glass',
    color: new THREE.Color(0x7dc4c8),
    normalMap: glassMaps.normalMap,
    normalScale: new THREE.Vector2(0.08, 0.08),
    roughnessMap: glassMaps.roughnessMap,
    roughness: 1.0,
    metalness: 0.08,
    transmission: 0,
    ior: 1.52,
    specularIntensity: 1.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.06,
    transparent: true,
    opacity: 0.46,
    depthWrite: false,
    side: THREE.FrontSide,
    envMapIntensity: 1.65,
  });

  const keystone = new THREE.MeshStandardMaterial({
    name: 'mat_keystone',
    map: keystoneMaps.map,
    normalMap: keystoneMaps.normalMap,
    normalScale: new THREE.Vector2(0.9, 0.9),
    roughnessMap: keystoneMaps.roughnessMap,
    roughness: 1.0,
    metalness: 0.52,
    emissive: new THREE.Color(0xff8c1a),
    emissiveIntensity: 0.28,
    envMapIntensity: 1.2,
  });

  const keystoneEmissive = new THREE.MeshStandardMaterial({
    name: 'mat_keystone_emissive',
    color: new THREE.Color(0xffd478),
    roughness: 0.18,
    metalness: 0.2,
    emissive: new THREE.Color(0xff9a24),
    emissiveIntensity: 2.2,
    envMapIntensity: 1.0,
  });

  const lanternBeacon = new THREE.MeshStandardMaterial({
    name: 'mat_lantern_beacon',
    color: new THREE.Color(0xfff4c8),
    roughness: 0.12,
    metalness: 0.05,
    emissive: new THREE.Color(0xffbe55),
    emissiveIntensity: 2.8,
    envMapIntensity: 1.0,
  });

  // Reuses steel's normal/roughness maps cleanly without double-disposal
  const darkIron = new THREE.MeshStandardMaterial({
    name: 'mat_dark_iron',
    color: new THREE.Color(0x2f3842),
    normalMap: steelMaps.normalMap,
    normalScale: new THREE.Vector2(0.55, 0.55),
    roughnessMap: steelMaps.roughnessMap,
    roughness: 0.78,
    metalness: 0.8,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
    envMapIntensity: 1.15,
  });

  const allMaterials: readonly THREE.Material[] = [
    limestone,
    concrete,
    steel,
    timber,
    glass,
    brass,
    keystone,
    keystoneEmissive,
    lanternBeacon,
    darkIron,
  ];
  const textures: readonly THREE.Texture[] = Object.freeze(Array.from(ownedTextures));

  let disposed = false;

  const getMaterial = (kind: MaterialKind): THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial => {
    switch (kind) {
      case 'limestone':
        return limestone;
      case 'concrete':
        return concrete;
      case 'steel':
        return steel;
      case 'timber':
        return timber;
      case 'glass':
        return glass;
      case 'brass':
        return brass;
    }
  };

  const markTexturesNeedsUpdate = (): void => {
    if (disposed) return;
    for (let i = 0; i < textures.length; i++) {
      textures[i]!.needsUpdate = true;
    }
  };

  /**
   * Detaches Three.js onMaterialDispose / onTextureDispose listeners for all owned
   * materials and deduplicated textures during webglcontextlost without permanently
   * disposing this MaterialSet, marking textures for re-upload on restore.
   */
  const onContextLost = (): void => {
    if (disposed) return;
    for (let i = 0; i < allMaterials.length; i++) {
      allMaterials[i]!.dispose();
    }
    for (let i = 0; i < textures.length; i++) {
      const tex = textures[i]!;
      tex.dispose();
      tex.needsUpdate = true;
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (let i = 0; i < allMaterials.length; i++) {
      allMaterials[i]!.dispose();
    }
    for (let i = 0; i < textures.length; i++) {
      textures[i]!.dispose();
    }
  };

  return {
    limestone,
    concrete,
    steel,
    timber,
    glass,
    brass,
    keystone,
    keystoneEmissive,
    lanternBeacon,
    darkIron,
    getMaterial,
    textures,
    markTexturesNeedsUpdate,
    onContextLost,
    dispose,
  };
}
