import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { BlockShape, BlockSpec, MaterialKind, Quat, Vec3 } from '../core/types';
import type { MaterialSet } from './ProceduralMaterials';

export interface CreateBlockMeshOptions {
  /** Override shadow casting for opaque structural body (default true). Glass/emissive parts never cast shadows. */
  castShadow?: boolean;
  /** Override shadow receiving for opaque structural body (default true). */
  receiveShadow?: boolean;
}

export interface BlockBatchStats {
  readonly meshCount: number;
  readonly shadowMeshCount: number;
  readonly totalTriangles: number;
}

type MaterialSlot =
  | 'spec'
  | 'glass'
  | 'keystone'
  | 'keystoneEmissive'
  | 'lanternBeacon'
  | 'frame';

interface CachedGeometryPart {
  readonly geometry: THREE.BufferGeometry;
  readonly slot: MaterialSlot;
  readonly isOpaqueShadowCaster: boolean;
}

interface CachedBlockGeometry {
  readonly parts: readonly CachedGeometryPart[];
}

type UvMode = 'box' | 'cylindrical';

interface RadialUvMeta {
  readonly diameter: number;
  readonly height: number;
}

const METERS_PER_REPEAT = 2.4;
const geometryCache = new Map<string, CachedBlockGeometry>();

function clamp(v: number, min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return v < lo ? lo : v > hi ? hi : v;
}

function clampDim(v: number): number {
  return Number.isFinite(v) && v > 0 ? Math.max(0.05, v) : 1.0;
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * Consumes a temporary sub-part geometry, converts it to non-indexed with strictly
 * (position, normal, uv) attributes, applies world-meter UVs, and disposes the input.
 */
function normalizePart(
  input: THREE.BufferGeometry,
  uvMode: UvMode,
  metersPerRepeat = METERS_PER_REPEAT,
  radialMeta?: RadialUvMeta,
  recomputeFlatNormals = false,
): THREE.BufferGeometry {
  let geo: THREE.BufferGeometry;
  if (input.index !== null) {
    geo = input.toNonIndexed();
    input.dispose();
  } else {
    geo = input;
  }

  for (const attrName of Object.keys(geo.attributes)) {
    if (attrName !== 'position' && attrName !== 'normal' && attrName !== 'uv') {
      geo.deleteAttribute(attrName);
    }
  }

  if (recomputeFlatNormals || !geo.getAttribute('normal')) {
    geo.computeVertexNormals();
  }

  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
  const vertexCount = posAttr.count;

  if (uvMode === 'box') {
    const uvArray = new Float32Array(vertexCount * 2);
    const invRepeat = 1 / metersPerRepeat;

    for (let i = 0; i + 2 < vertexCount; i += 3) {
      const x0 = posAttr.getX(i);
      const y0 = posAttr.getY(i);
      const z0 = posAttr.getZ(i);
      const x1 = posAttr.getX(i + 1);
      const y1 = posAttr.getY(i + 1);
      const z1 = posAttr.getZ(i + 1);
      const x2 = posAttr.getX(i + 2);
      const y2 = posAttr.getY(i + 2);
      const z2 = posAttr.getZ(i + 2);

      const e1x = x1 - x0;
      const e1y = y1 - y0;
      const e1z = z1 - z0;
      const e2x = x2 - x0;
      const e2y = y2 - y0;
      const e2z = z2 - z0;

      const fnx = Math.abs(e1y * e2z - e1z * e2y);
      const fny = Math.abs(e1z * e2x - e1x * e2z);
      const fnz = Math.abs(e1x * e2y - e1y * e2x);

      if (fnx >= fny && fnx >= fnz) {
        // X-dominant face -> project (z, y)
        uvArray[i * 2] = z0 * invRepeat + 0.5;
        uvArray[i * 2 + 1] = y0 * invRepeat + 0.5;
        uvArray[(i + 1) * 2] = z1 * invRepeat + 0.5;
        uvArray[(i + 1) * 2 + 1] = y1 * invRepeat + 0.5;
        uvArray[(i + 2) * 2] = z2 * invRepeat + 0.5;
        uvArray[(i + 2) * 2 + 1] = y2 * invRepeat + 0.5;
      } else if (fny >= fnx && fny >= fnz) {
        // Y-dominant face -> project (x, z)
        uvArray[i * 2] = x0 * invRepeat + 0.5;
        uvArray[i * 2 + 1] = z0 * invRepeat + 0.5;
        uvArray[(i + 1) * 2] = x1 * invRepeat + 0.5;
        uvArray[(i + 1) * 2 + 1] = z1 * invRepeat + 0.5;
        uvArray[(i + 2) * 2] = x2 * invRepeat + 0.5;
        uvArray[(i + 2) * 2 + 1] = z2 * invRepeat + 0.5;
      } else {
        // Z-dominant face -> project (x, y)
        uvArray[i * 2] = x0 * invRepeat + 0.5;
        uvArray[i * 2 + 1] = y0 * invRepeat + 0.5;
        uvArray[(i + 1) * 2] = x1 * invRepeat + 0.5;
        uvArray[(i + 1) * 2 + 1] = y1 * invRepeat + 0.5;
        uvArray[(i + 2) * 2] = x2 * invRepeat + 0.5;
        uvArray[(i + 2) * 2 + 1] = y2 * invRepeat + 0.5;
      }
    }

    geo.setAttribute('uv', new THREE.BufferAttribute(uvArray, 2));
  } else {
    const existingUv = geo.getAttribute('uv') as THREE.BufferAttribute | undefined;
    const uvArray = new Float32Array(vertexCount * 2);
    const scaleU = ((Math.PI * (radialMeta?.diameter ?? 1)) / metersPerRepeat);
    const scaleV = ((radialMeta?.height ?? 1) / metersPerRepeat);

    if (existingUv) {
      for (let i = 0; i < vertexCount; i++) {
        uvArray[i * 2] = existingUv.getX(i) * scaleU;
        uvArray[i * 2 + 1] = existingUv.getY(i) * scaleV;
      }
    } else {
      const invRepeat = 1 / metersPerRepeat;
      for (let i = 0; i < vertexCount; i++) {
        const px = posAttr.getX(i);
        const py = posAttr.getY(i);
        const pz = posAttr.getZ(i);
        const angle = Math.atan2(pz, px) / (Math.PI * 2) + 0.5;
        uvArray[i * 2] = angle * scaleU;
        uvArray[i * 2 + 1] = py * invRepeat + 0.5;
      }
    }

    geo.setAttribute('uv', new THREE.BufferAttribute(uvArray, 2));
  }

  return geo;
}

function mergeParts(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  try {
    if (parts.length === 0) {
      throw new Error('mergeParts requires at least one part geometry.');
    }
    const merged = mergeGeometries(parts, false) as THREE.BufferGeometry | null;
    if (!merged) {
      throw new Error('mergeGeometries returned null due to mismatched attributes.');
    }
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
    return merged;
  } finally {
    for (let i = 0; i < parts.length; i++) {
      parts[i]!.dispose();
    }
  }
}

function bevelBox(bw: number, bh: number, bd: number, chamferOverride?: number): THREE.BufferGeometry {
  const minDim = Math.min(bw, bh, bd);
  const rawChamfer = chamferOverride ?? Math.min(minDim * 0.14, 0.08);
  const radius = Math.max(0.002, Math.min(rawChamfer, minDim * 0.35));
  return new RoundedBoxGeometry(bw, bh, bd, 1, radius);
}

/**
 * Builds an exact 6-face tapered rectangular prism centered at (0, 0, 0) with
 * outward CCW winding and clean flat normals.
 */
function createTaperedBoxGeometry(
  topW: number,
  botW: number,
  height: number,
  topD: number,
  botD: number,
): THREE.BufferGeometry {
  const tw = topW * 0.5;
  const bw = botW * 0.5;
  const hh = height * 0.5;
  const td = topD * 0.5;
  const bd = botD * 0.5;

  // 8 corners
  const tfl: [number, number, number] = [-tw, hh, td];
  const tfr: [number, number, number] = [tw, hh, td];
  const tbr: [number, number, number] = [tw, hh, -td];
  const tbl: [number, number, number] = [-tw, hh, -td];
  const bfl: [number, number, number] = [-bw, -hh, bd];
  const bfr: [number, number, number] = [bw, -hh, bd];
  const bbr: [number, number, number] = [bw, -hh, -bd];
  const bbl: [number, number, number] = [-bw, -hh, -bd];

  const positions: number[] = [];
  const pushQuad = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
  ) => {
    positions.push(
      a[0], a[1], a[2],
      b[0], b[1], b[2],
      c[0], c[1], c[2],
      a[0], a[1], a[2],
      c[0], c[1], c[2],
      d[0], d[1], d[2],
    );
  };

  // Front (+Z), Back (-Z), Right (+X), Left (-X), Top (+Y), Bottom (-Y)
  pushQuad(bfl, bfr, tfr, tfl);
  pushQuad(bbr, bbl, tbl, tbr);
  pushQuad(bfr, bbr, tbr, tfr);
  pushQuad(bbl, bfl, tfl, tbl);
  pushQuad(tfl, tfr, tbr, tbl);
  pushQuad(bbl, bbr, bfr, bfl);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

function buildBoxGeometry(w: number, h: number, d: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  if (h >= 0.45) {
    const base = bevelBox(w, 0.14 * h, d);
    base.translate(0, -0.43 * h, 0);
    parts.push(normalizePart(base, 'box'));

    const waist = bevelBox(0.96 * w, 0.74 * h, 0.96 * d);
    parts.push(normalizePart(waist, 'box'));

    const cap = bevelBox(w, 0.14 * h, d);
    cap.translate(0, 0.43 * h, 0);
    parts.push(normalizePart(cap, 'box'));
  } else {
    const deck = bevelBox(w, 0.64 * h, d);
    deck.translate(0, 0.18 * h, 0);
    parts.push(normalizePart(deck, 'box'));

    const soffit = bevelBox(0.94 * w, 0.38 * h, 0.94 * d);
    soffit.translate(0, -0.31 * h, 0);
    parts.push(normalizePart(soffit, 'box'));
  }
  return mergeParts(parts);
}

function buildBeamGeometry(w: number, h: number, d: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const topFlange = bevelBox(w, 0.28 * h, d);
  topFlange.translate(0, 0.36 * h, 0);
  parts.push(normalizePart(topFlange, 'box'));

  const web = new THREE.BoxGeometry(0.98 * w, 0.52 * h, 0.76 * d);
  parts.push(normalizePart(web, 'box'));

  const botFlange = bevelBox(w, 0.26 * h, 0.92 * d);
  botFlange.translate(0, -0.37 * h, 0);
  parts.push(normalizePart(botFlange, 'box'));

  const capW = Math.min(w * 0.14, h * 0.65);
  if (capW >= 0.02 && w > capW * 2.1) {
    const xOff = w * 0.5 - capW * 0.5;
    const leftCorbel = new THREE.BoxGeometry(capW, 0.52 * h, 0.96 * d);
    leftCorbel.translate(-xOff, 0, 0);
    parts.push(normalizePart(leftCorbel, 'box'));

    const rightCorbel = new THREE.BoxGeometry(capW, 0.52 * h, 0.96 * d);
    rightCorbel.translate(xOff, 0, 0);
    parts.push(normalizePart(rightCorbel, 'box'));
  }

  return mergeParts(parts);
}

function buildPillarGeometry(w: number, h: number, d: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const zScale = d / w;
  const avgDiam = (w + d) * 0.5;

  const plinth = bevelBox(w, 0.1 * h, d);
  plinth.translate(0, -0.45 * h, 0);
  parts.push(normalizePart(plinth, 'box'));

  const baseCollar = new THREE.CylinderGeometry(0.4 * w, 0.44 * w, 0.06 * h, 12);
  baseCollar.scale(1, 1, zScale);
  baseCollar.translate(0, -0.375 * h, 0);
  parts.push(normalizePart(baseCollar, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.84, height: 0.06 * h }));

  // Fluted 12-sided classical column shaft with crisp per-flute flat normals
  const shaft = new THREE.CylinderGeometry(0.35 * w, 0.39 * w, 0.72 * h, 12, 1, false);
  shaft.scale(1, 1, zScale);
  parts.push(normalizePart(shaft, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.74, height: 0.72 * h }, true));

  const neckCollar = new THREE.CylinderGeometry(0.43 * w, 0.38 * w, 0.06 * h, 12);
  neckCollar.scale(1, 1, zScale);
  neckCollar.translate(0, 0.375 * h, 0);
  parts.push(normalizePart(neckCollar, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.82, height: 0.06 * h }));

  const abacus = bevelBox(w, 0.1 * h, d);
  abacus.translate(0, 0.45 * h, 0);
  parts.push(normalizePart(abacus, 'box'));

  return mergeParts(parts);
}

function buildCylinderGeometry(w: number, h: number, d: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const zScale = d / w;
  const avgDiam = (w + d) * 0.5;

  // 16 radial segments (divisible by 4) guarantees vertices hit ±w/2 and ±d/2 exactly
  const baseRing = new THREE.CylinderGeometry(0.5 * w, 0.49 * w, 0.14 * h, 16);
  baseRing.scale(1, 1, zScale);
  baseRing.translate(0, -0.43 * h, 0);
  parts.push(normalizePart(baseRing, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam, height: 0.14 * h }));

  const drum = new THREE.CylinderGeometry(0.475 * w, 0.475 * w, 0.74 * h, 16);
  drum.scale(1, 1, zScale);
  parts.push(normalizePart(drum, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.95, height: 0.74 * h }));

  const belt = new THREE.CylinderGeometry(0.5 * w, 0.5 * w, 0.1 * h, 16);
  belt.scale(1, 1, zScale);
  parts.push(normalizePart(belt, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam, height: 0.1 * h }));

  const topRing = new THREE.CylinderGeometry(0.49 * w, 0.5 * w, 0.14 * h, 16);
  topRing.scale(1, 1, zScale);
  topRing.translate(0, 0.43 * h, 0);
  parts.push(normalizePart(topRing, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam, height: 0.14 * h }));

  return mergeParts(parts);
}

function buildArchGeometry(w: number, h: number, d: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const pierW = clamp(w * 0.21, Math.min(0.06, w * 0.28), w * 0.34);
  const openingHalfW = Math.max(0.015, w * 0.5 - pierW);
  const topY = h * 0.5 - 0.12 * h;
  const crownClearance = Math.max(h * 0.16, 0.05);

  // Account strictly for ExtrudeGeometry outward bevel expansion so bounds stay inside ±w/2, ±h/2, ±d/2
  const candidateBevelSize = Math.min(0.02 * Math.min(w, h), 0.032, pierW * 0.22);
  const bevelEnabled = candidateBevelSize >= 0.003 && d >= 0.08;
  const bevelSize = bevelEnabled ? candidateBevelSize : 0;
  const bevelThickness = bevelEnabled ? Math.min(0.04 * d, 0.038, d * 0.16) : 0;
  const inset = bevelSize + 0.002;

  const outerX = Math.max(openingHalfW + 0.01, w * 0.5 - inset);
  const botY = -h * 0.5 + inset;
  const archSpanH = Math.max(0.02, topY - botY - crownClearance * 0.65 - 0.01);
  const archR = Math.min(openingHalfW, archSpanH * 0.88);
  const springY = Math.max(botY + 0.006, topY - crownClearance * 0.65 - archR);

  const shape = new THREE.Shape();
  shape.moveTo(-outerX, botY);
  shape.lineTo(-openingHalfW, botY);
  shape.lineTo(-openingHalfW, springY);
  if (openingHalfW - archR > 1e-4) {
    shape.lineTo(-archR, springY);
  }
  shape.absarc(0, springY, archR, Math.PI, 0, true);
  if (openingHalfW - archR > 1e-4) {
    shape.lineTo(openingHalfW, springY);
  }
  shape.lineTo(openingHalfW, botY);
  shape.lineTo(outerX, botY);
  shape.lineTo(outerX, topY);
  shape.lineTo(-outerX, topY);
  shape.closePath();

  const extrudeDepth = Math.max(0.015, 0.84 * d - 2 * bevelThickness);
  const spandrel = new THREE.ExtrudeGeometry(shape, {
    depth: extrudeDepth,
    bevelEnabled,
    bevelSegments: 1,
    bevelThickness,
    bevelSize,
    curveSegments: 8,
  });
  spandrel.translate(0, 0, -extrudeDepth * 0.5);
  parts.push(normalizePart(spandrel, 'box'));

  // Full-width top coping cornice hits exact ±w/2, +h/2, ±d/2
  const coping = bevelBox(w, 0.14 * h, d);
  coping.translate(0, 0.43 * h, 0);
  parts.push(normalizePart(coping, 'box'));

  // Stepped two-tier base pier plinths hit exact ±w/2, -h/2, ±d/2 while staying lean on tris
  const plinthX = w * 0.5 - pierW * 0.5;
  for (const sx of [-1, 1]) {
    const baseFoot = new THREE.BoxGeometry(pierW, 0.09 * h, d);
    baseFoot.translate(sx * plinthX, -0.455 * h, 0);
    parts.push(normalizePart(baseFoot, 'box'));

    const upperLip = new THREE.BoxGeometry(0.94 * pierW, 0.07 * h, 0.94 * d);
    upperLip.translate(sx * plinthX, -0.38 * h, 0);
    parts.push(normalizePart(upperLip, 'box'));
  }

  // Protruding tapered crown keystone voussoir wedge
  const keystoneH = clamp(crownClearance * 1.08, 0.03, h * 0.28);
  const keystoneY = clamp(
    springY + archR + keystoneH * 0.25,
    -h * 0.5 + keystoneH * 0.5 + 0.002,
    h * 0.5 - keystoneH * 0.5 - 0.002,
  );
  const voussoir = createTaperedBoxGeometry(0.18 * w, 0.13 * w, keystoneH, d, 0.94 * d);
  voussoir.translate(0, keystoneY, 0);
  parts.push(normalizePart(voussoir, 'box'));

  return mergeParts(parts);
}

function buildTrussGeometry(w: number, h: number, d: number): THREE.BufferGeometry {
  const vertical = h > w;
  const L = vertical ? h : w;
  const H = vertical ? w : h;
  const D = d;

  const minDim = Math.min(L, H, D);
  const t = clamp(minDim * 0.16, Math.min(0.04, minDim * 0.32), Math.min(0.22, minDim * 0.36));
  const bays = clamp(Math.round(L / Math.max(H * 0.85, 0.5)), 2, 5);
  const parts: THREE.BufferGeometry[] = [];

  const yChord = H * 0.5 - t * 0.5;
  const baySpan = (L - t) / bays;
  const postH = Math.max(0.01, H - 2 * t);
  const diagT = t * 0.68;

  const pushDiagonal = (x0: number, y0: number, x1: number, y1: number, zCenter: number, depthZ: number) => {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dist = Math.hypot(dx, dy);
    const strutLen = Math.max(0.02, dist - t * 0.55);
    const diag = new THREE.BoxGeometry(strutLen, diagT, depthZ);
    diag.rotateZ(Math.atan2(dy, dx));
    diag.translate((x0 + x1) * 0.5, (y0 + y1) * 0.5, zCenter);
    parts.push(normalizePart(diag, 'box'));
  };

  if (D > 2.4 * t) {
    // 3D open box lattice truss
    const zChord = D * 0.5 - t * 0.5;
    const tieD = Math.max(0.01, D - 2 * t);

    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const chord = new THREE.BoxGeometry(L, t, t);
        chord.translate(0, sy * yChord, sz * zChord);
        parts.push(normalizePart(chord, 'box'));
      }
    }

    for (let b = 0; b <= bays; b++) {
      const x = -L * 0.5 + t * 0.5 + b * baySpan;
      for (const sz of [-1, 1]) {
        const post = new THREE.BoxGeometry(t, postH, t);
        post.translate(x, 0, sz * zChord);
        parts.push(normalizePart(post, 'box'));
      }
      for (const sy of [-1, 1]) {
        const tie = new THREE.BoxGeometry(t, t, tieD);
        tie.translate(x, sy * yChord, 0);
        parts.push(normalizePart(tie, 'box'));
      }
    }

    for (let b = 0; b < bays; b++) {
      const x0 = -L * 0.5 + t * 0.5 + b * baySpan;
      const x1 = x0 + baySpan;
      const up = (b & 1) === 0;
      const y0 = up ? -yChord : yChord;
      const y1 = up ? yChord : -yChord;
      pushDiagonal(x0, y0, x1, y1, zChord, diagT);
      pushDiagonal(x0, y0, x1, y1, -zChord, diagT);
    }
  } else {
    // Planar girder truss
    const topChord = new THREE.BoxGeometry(L, t, D);
    topChord.translate(0, yChord, 0);
    parts.push(normalizePart(topChord, 'box'));

    const botChord = new THREE.BoxGeometry(L, t, D);
    botChord.translate(0, -yChord, 0);
    parts.push(normalizePart(botChord, 'box'));

    for (let b = 0; b <= bays; b++) {
      const x = -L * 0.5 + t * 0.5 + b * baySpan;
      const post = new THREE.BoxGeometry(t, postH, 0.86 * D);
      post.translate(x, 0, 0);
      parts.push(normalizePart(post, 'box'));
    }

    for (let b = 0; b < bays; b++) {
      const x0 = -L * 0.5 + t * 0.5 + b * baySpan;
      const x1 = x0 + baySpan;
      const up = (b & 1) === 0;
      pushDiagonal(x0, up ? -yChord : yChord, x1, up ? yChord : -yChord, 0, 0.78 * D);
    }
  }

  const merged = mergeParts(parts);
  if (vertical) {
    merged.rotateZ(Math.PI * 0.5);
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
  }
  return merged;
}

function buildGlassPaneParts(w: number, h: number, d: number, isKeystone: boolean): CachedGeometryPart[] {
  const frameT = clamp(Math.min(w, h) * 0.085, Math.min(0.03, Math.min(w, h) * 0.22), Math.min(0.16, Math.min(w, h) * 0.25));
  const innerH = Math.max(0.015, h - 2 * frameT);
  const innerW = Math.max(0.015, w - 2 * frameT);
  const frameParts: THREE.BufferGeometry[] = [];

  const topRail = new THREE.BoxGeometry(w, frameT, d);
  topRail.translate(0, h * 0.5 - frameT * 0.5, 0);
  frameParts.push(normalizePart(topRail, 'box'));

  const botRail = new THREE.BoxGeometry(w, frameT, d);
  botRail.translate(0, -(h * 0.5 - frameT * 0.5), 0);
  frameParts.push(normalizePart(botRail, 'box'));

  const leftStile = new THREE.BoxGeometry(frameT, innerH, d);
  leftStile.translate(-(w * 0.5 - frameT * 0.5), 0, 0);
  frameParts.push(normalizePart(leftStile, 'box'));

  const rightStile = new THREE.BoxGeometry(frameT, innerH, d);
  rightStile.translate(w * 0.5 - frameT * 0.5, 0, 0);
  frameParts.push(normalizePart(rightStile, 'box'));

  const transom = new THREE.BoxGeometry(innerW, Math.max(0.015, 0.55 * frameT), Math.max(0.015, 0.65 * d));
  frameParts.push(normalizePart(transom, 'box'));

  const muntinW = Math.max(0.015, 0.5 * frameT);
  const muntinD = Math.max(0.015, 0.65 * d);
  if (w / h < 1.35) {
    const centerMuntin = new THREE.BoxGeometry(muntinW, innerH, muntinD);
    frameParts.push(normalizePart(centerMuntin, 'box'));
  } else {
    const leftMuntin = new THREE.BoxGeometry(muntinW, innerH, muntinD);
    leftMuntin.translate(-w / 6, 0, 0);
    frameParts.push(normalizePart(leftMuntin, 'box'));

    const rightMuntin = new THREE.BoxGeometry(muntinW, innerH, muntinD);
    rightMuntin.translate(w / 6, 0, 0);
    frameParts.push(normalizePart(rightMuntin, 'box'));
  }

  const glassGeo = normalizePart(
    new THREE.BoxGeometry(
      Math.max(0.015, w - 1.5 * frameT),
      Math.max(0.015, h - 1.5 * frameT),
      Math.max(0.015, Math.min(d * 0.24, d * 0.85)),
    ),
    'box',
  );
  glassGeo.computeBoundingBox();
  glassGeo.computeBoundingSphere();

  const result: CachedGeometryPart[] = [
    {
      geometry: mergeParts(frameParts),
      slot: isKeystone ? 'keystone' : 'frame',
      isOpaqueShadowCaster: true,
    },
    {
      geometry: glassGeo,
      slot: 'glass',
      isOpaqueShadowCaster: false,
    },
  ];

  if (isKeystone) {
    result.push({
      geometry: buildKeystoneCollarGeometry('glassPane', w, h, d),
      slot: 'keystoneEmissive',
      isOpaqueShadowCaster: false,
    });
  }

  return result;
}

function buildLanternParts(w: number, h: number, d: number, isKeystone: boolean): CachedGeometryPart[] {
  const zScale = d / w;
  const avgDiam = (w + d) * 0.5;
  const frameParts: THREE.BufferGeometry[] = [];

  // Base gallery deck hits exact ±w/2, ±d/2, -h/2
  const deck = new THREE.CylinderGeometry(0.5 * w, 0.5 * w, 0.16 * h, 12);
  deck.scale(1, 1, zScale);
  deck.translate(0, -0.42 * h, 0);
  frameParts.push(normalizePart(deck, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam, height: 0.16 * h }));

  const plinth = new THREE.CylinderGeometry(0.41 * w, 0.44 * w, 0.08 * h, 12, 1, true);
  plinth.scale(1, 1, zScale);
  plinth.translate(0, -0.3 * h, 0);
  frameParts.push(normalizePart(plinth, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.85, height: 0.08 * h }));

  // 6 slender glazing mullions around r = 0.38w (built in circular w-space then zScaled)
  const mullionThick = clamp(0.03 * w, Math.min(0.01, 0.024 * w), Math.min(0.09, 0.04 * w));
  for (let i = 0; i < 6; i++) {
    const theta = (i / 6) * Math.PI * 2;
    const m = new THREE.BoxGeometry(mullionThick, 0.44 * h, mullionThick);
    m.rotateY(-theta);
    m.translate(Math.cos(theta) * 0.38 * w, -0.04 * h, Math.sin(theta) * 0.38 * w);
    m.scale(1, 1, zScale);
    frameParts.push(normalizePart(m, 'box'));
  }

  // 6 perimeter gallery railing posts + 12-sided handrail ring strictly inside ±w/2, ±d/2
  const railRadius = 0.46 * w;
  const railTube = Math.min(0.018 * w, 0.045, 0.03 * h);
  const postThick = clamp(0.024 * w, Math.min(0.008, 0.018 * w), Math.min(0.06, 0.032 * w));
  for (let i = 0; i < 6; i++) {
    const theta = (i / 6) * Math.PI * 2 + Math.PI / 6;
    const post = new THREE.BoxGeometry(postThick, 0.14 * h, postThick);
    post.translate(Math.cos(theta) * railRadius, -0.27 * h, Math.sin(theta) * railRadius);
    post.scale(1, 1, zScale);
    frameParts.push(normalizePart(post, 'box'));
  }

  const handrail = new THREE.TorusGeometry(railRadius, railTube, 4, 12);
  handrail.rotateX(Math.PI * 0.5);
  handrail.scale(1, 1, zScale);
  handrail.translate(0, -0.2 * h, 0);
  frameParts.push(normalizePart(handrail, 'box'));

  // Upper eaves cornice
  const eaves = new THREE.CylinderGeometry(0.46 * w, 0.48 * w, 0.07 * h, 12);
  eaves.scale(1, 1, zScale);
  eaves.translate(0, 0.215 * h, 0);
  frameParts.push(normalizePart(eaves, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.94, height: 0.07 * h }));

  // Stepped 3-tier cupola dome peaking exactly at +h/2
  const tier1 = new THREE.CylinderGeometry(0.28 * w, 0.42 * w, 0.09 * h, 12, 1, true);
  tier1.scale(1, 1, zScale);
  tier1.translate(0, 0.295 * h, 0);
  frameParts.push(normalizePart(tier1, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.7, height: 0.09 * h }));

  const tier2 = new THREE.CylinderGeometry(0.11 * w, 0.28 * w, 0.09 * h, 12, 1, true);
  tier2.scale(1, 1, zScale);
  tier2.translate(0, 0.385 * h, 0);
  frameParts.push(normalizePart(tier2, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.39, height: 0.09 * h }));

  const finial = new THREE.ConeGeometry(0.11 * w, 0.07 * h, 12, 1, true);
  finial.scale(1, 1, zScale);
  finial.translate(0, 0.465 * h, 0);
  frameParts.push(normalizePart(finial, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.22, height: 0.07 * h }));

  // Mesh 1: Glazed drum
  const glassDrum = new THREE.CylinderGeometry(0.35 * w, 0.35 * w, 0.44 * h, 12, 1, true);
  glassDrum.scale(1, 1, zScale);
  glassDrum.translate(0, -0.04 * h, 0);
  const glassGeo = normalizePart(glassDrum, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.7, height: 0.44 * h });
  glassGeo.computeBoundingBox();
  glassGeo.computeBoundingSphere();

  // Mesh 2: Faceted 8-sided Fresnel beacon core
  const beaconParts: THREE.BufferGeometry[] = [];
  const core = new THREE.CylinderGeometry(0.16 * w, 0.16 * w, 0.22 * h, 8);
  core.scale(1, 1, zScale);
  core.translate(0, -0.04 * h, 0);
  beaconParts.push(normalizePart(core, 'cylindrical', METERS_PER_REPEAT, { diameter: avgDiam * 0.32, height: 0.22 * h }, true));

  const topCap = new THREE.ConeGeometry(0.16 * w, 0.06 * h, 8, 1, true);
  topCap.scale(1, 1, zScale);
  topCap.translate(0, 0.1 * h, 0);
  beaconParts.push(normalizePart(topCap, 'box', METERS_PER_REPEAT, undefined, true));

  const botCap = new THREE.ConeGeometry(0.16 * w, 0.06 * h, 8, 1, true);
  botCap.rotateX(Math.PI);
  botCap.scale(1, 1, zScale);
  botCap.translate(0, -0.18 * h, 0);
  beaconParts.push(normalizePart(botCap, 'box', METERS_PER_REPEAT, undefined, true));

  const result: CachedGeometryPart[] = [
    {
      geometry: mergeParts(frameParts),
      slot: isKeystone ? 'keystone' : 'spec',
      isOpaqueShadowCaster: true,
    },
    {
      geometry: glassGeo,
      slot: 'glass',
      isOpaqueShadowCaster: false,
    },
    {
      geometry: mergeParts(beaconParts),
      slot: 'lanternBeacon',
      isOpaqueShadowCaster: false,
    },
  ];

  if (isKeystone) {
    result.push({
      geometry: buildKeystoneCollarGeometry('lantern', w, h, d),
      slot: 'keystoneEmissive',
      isOpaqueShadowCaster: false,
    });
  }

  return result;
}

function buildKeystoneParts(w: number, h: number, d: number): CachedGeometryPart[] {
  const bodyParts: THREE.BufferGeometry[] = [];

  const crown = bevelBox(w, 0.24 * h, d);
  crown.translate(0, 0.38 * h, 0);
  bodyParts.push(normalizePart(crown, 'box'));

  const waist = createTaperedBoxGeometry(0.92 * w, 0.8 * w, 0.62 * h, 0.92 * d, 0.8 * d);
  waist.translate(0, -0.03 * h, 0);
  bodyParts.push(normalizePart(waist, 'box'));

  const foot = bevelBox(w, 0.16 * h, d);
  foot.translate(0, -0.42 * h, 0);
  bodyParts.push(normalizePart(foot, 'box'));

  // Emissive amber-gold inlay wrapped strictly inside ±w/2, ±h/2, ±d/2
  const inlayParts: THREE.BufferGeometry[] = [];
  const belt = new THREE.BoxGeometry(0.93 * w, 0.11 * h, 0.93 * d);
  inlayParts.push(normalizePart(belt, 'box'));

  const frontBackBar = new THREE.BoxGeometry(0.14 * w, 0.48 * h, 0.93 * d);
  frontBackBar.translate(0, -0.02 * h, 0);
  inlayParts.push(normalizePart(frontBackBar, 'box'));

  const leftRightBar = new THREE.BoxGeometry(0.93 * w, 0.48 * h, 0.14 * d);
  leftRightBar.translate(0, -0.02 * h, 0);
  inlayParts.push(normalizePart(leftRightBar, 'box'));

  return [
    {
      geometry: mergeParts(bodyParts),
      slot: 'keystone',
      isOpaqueShadowCaster: true,
    },
    {
      geometry: mergeParts(inlayParts),
      slot: 'keystoneEmissive',
      isOpaqueShadowCaster: false,
    },
  ];
}

function buildKeystoneCollarGeometry(shape: BlockShape, w: number, h: number, d: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const bandH = Math.max(0.015, Math.min(0.06 * h, 0.12));

  if (shape === 'pillar' || shape === 'cylinder' || shape === 'lantern') {
    const zScale = d / w;
    const radius = shape === 'cylinder' ? 0.49 * w : 0.43 * w;
    const upper = new THREE.CylinderGeometry(radius, radius, bandH, 12, 1, true);
    upper.scale(1, 1, zScale);
    upper.translate(0, 0.16 * h, 0);
    parts.push(normalizePart(upper, 'box'));

    const lower = new THREE.CylinderGeometry(radius, radius, bandH, 12, 1, true);
    lower.scale(1, 1, zScale);
    lower.translate(0, -0.16 * h, 0);
    parts.push(normalizePart(lower, 'box'));
  } else if (shape === 'box') {
    if (h >= 0.45) {
      // Protrude cleanly past recessed 0.96w x 0.96d waist while staying strictly inside ±w/2, ±d/2
      const bandW = 0.985 * w;
      const bandD = 0.985 * d;
      const upper = new THREE.BoxGeometry(bandW, bandH, bandD);
      upper.translate(0, 0.16 * h, 0);
      parts.push(normalizePart(upper, 'box'));

      const lower = new THREE.BoxGeometry(bandW, bandH, bandD);
      lower.translate(0, -0.16 * h, 0);
      parts.push(normalizePart(lower, 'box'));
    } else {
      // Thin slab: wrap a single glowing collar around the recessed 0.94w x 0.94d soffit lip
      const bandW = 0.985 * w;
      const bandD = 0.985 * d;
      const soffitBand = new THREE.BoxGeometry(bandW, 0.18 * h, bandD);
      soffitBand.translate(0, -0.31 * h, 0);
      parts.push(normalizePart(soffitBand, 'box'));
    }
  } else {
    const bandW = 0.94 * w;
    const bandD = 0.94 * d;
    const upper = new THREE.BoxGeometry(bandW, bandH, bandD);
    upper.translate(0, 0.16 * h, 0);
    parts.push(normalizePart(upper, 'box'));

    const lower = new THREE.BoxGeometry(bandW, bandH, bandD);
    lower.translate(0, -0.16 * h, 0);
    parts.push(normalizePart(lower, 'box'));
  }

  return mergeParts(parts);
}

function getOrBuildCachedGeometry(
  shape: BlockShape,
  w: number,
  h: number,
  d: number,
  isKeystoneFlag: boolean,
): CachedBlockGeometry {
  const effectiveKeystone = shape !== 'keystone' && isKeystoneFlag;
  const qw = Math.round(w * 1000);
  const qh = Math.round(h * 1000);
  const qd = Math.round(d * 1000);
  const key = `${shape}:${qw}x${qh}x${qd}:${effectiveKeystone ? 'k' : 'n'}`;

  const existing = geometryCache.get(key);
  if (existing) {
    geometryCache.delete(key);
    geometryCache.set(key, existing);
    return existing;
  }

  let parts: CachedGeometryPart[];
  switch (shape) {
    case 'box':
      parts = [{ geometry: buildBoxGeometry(w, h, d), slot: effectiveKeystone ? 'keystone' : 'spec', isOpaqueShadowCaster: true }];
      break;
    case 'beam':
      parts = [{ geometry: buildBeamGeometry(w, h, d), slot: effectiveKeystone ? 'keystone' : 'spec', isOpaqueShadowCaster: true }];
      break;
    case 'pillar':
      parts = [{ geometry: buildPillarGeometry(w, h, d), slot: effectiveKeystone ? 'keystone' : 'spec', isOpaqueShadowCaster: true }];
      break;
    case 'cylinder':
      parts = [{ geometry: buildCylinderGeometry(w, h, d), slot: effectiveKeystone ? 'keystone' : 'spec', isOpaqueShadowCaster: true }];
      break;
    case 'arch':
      parts = [{ geometry: buildArchGeometry(w, h, d), slot: effectiveKeystone ? 'keystone' : 'spec', isOpaqueShadowCaster: true }];
      break;
    case 'truss':
      parts = [{ geometry: buildTrussGeometry(w, h, d), slot: effectiveKeystone ? 'keystone' : 'spec', isOpaqueShadowCaster: true }];
      break;
    case 'glassPane':
      parts = buildGlassPaneParts(w, h, d, effectiveKeystone);
      break;
    case 'lantern':
      parts = buildLanternParts(w, h, d, effectiveKeystone);
      break;
    case 'keystone':
      parts = buildKeystoneParts(w, h, d);
      break;
  }

  if (effectiveKeystone && shape !== 'glassPane' && shape !== 'lantern') {
    parts.push({
      geometry: buildKeystoneCollarGeometry(shape, w, h, d),
      slot: 'keystoneEmissive',
      isOpaqueShadowCaster: false,
    });
  }

  const entry: CachedBlockGeometry = { parts: Object.freeze(parts) };
  geometryCache.set(key, entry);
  return entry;
}

function resolveSlotMaterial(
  slot: MaterialSlot,
  specMaterial: MaterialKind,
  materials: MaterialSet,
): THREE.Material {
  switch (slot) {
    case 'spec':
      return materials.getMaterial(specMaterial);
    case 'glass':
      return materials.glass;
    case 'keystone':
      return materials.keystone;
    case 'keystoneEmissive':
      return materials.keystoneEmissive;
    case 'lanternBeacon':
      return materials.lanternBeacon;
    case 'frame':
      return specMaterial === 'brass' ? materials.brass : materials.darkIron;
  }
}

/**
 * Creates a renderable anti-LEGO architectural mesh centered at local (0, 0, 0)
 * matching spec.size within <= 1e-3 m, positioned and rotated from spec.
 */
export function createBlockMesh(
  spec: BlockSpec,
  materials: MaterialSet,
  options?: CreateBlockMeshOptions,
): THREE.Object3D {
  const w = clampDim(spec.size.x);
  const h = clampDim(spec.size.y);
  const d = clampDim(spec.size.z);
  const isKeystoneFlag = spec.isKeystone === true;
  const cached = getOrBuildCachedGeometry(spec.shape, w, h, d, isKeystoneFlag);

  const castShadow = options?.castShadow ?? true;
  const receiveShadow = options?.receiveShadow ?? true;

  const px = finiteOr(spec.position.x, 0);
  const py = finiteOr(spec.position.y, 0);
  const pz = finiteOr(spec.position.z, 0);
  const rotY = finiteOr(spec.rotationY, 0);

  if (cached.parts.length === 1) {
    const part = cached.parts[0]!;
    const material = resolveSlotMaterial(part.slot, spec.material, materials);
    const mesh = new THREE.Mesh(part.geometry, material);
    mesh.name = spec.id;
    const isOpaque = part.isOpaqueShadowCaster && spec.material !== 'glass';
    mesh.castShadow = isOpaque && castShadow;
    mesh.receiveShadow = isOpaque && receiveShadow;
    mesh.position.set(px, py, pz);
    mesh.rotation.y = rotY;
    return mesh;
  }

  const group = new THREE.Group();
  group.name = spec.id;
  group.position.set(px, py, pz);
  group.rotation.y = rotY;

  for (let i = 0; i < cached.parts.length; i++) {
    const part = cached.parts[i]!;
    const material = resolveSlotMaterial(part.slot, spec.material, materials);
    const child = new THREE.Mesh(part.geometry, material);
    child.name = `${spec.id}_part${i}`;
    const isOpaque = part.isOpaqueShadowCaster && !(part.slot === 'spec' && spec.material === 'glass');
    child.castShadow = isOpaque && castShadow;
    child.receiveShadow = isOpaque && receiveShadow;
    group.add(child);
  }

  return group;
}

/** Returns the number of cached compound BufferGeometry entries. */
export function getGeometryCacheSize(): number {
  return geometryCache.size;
}

/**
 * Detaches Three.js onGeometryDispose listeners on all cached BufferGeometries
 * during webglcontextlost without clearing geometryCache so JS BufferAttributes
 * remain intact and re-upload seamlessly on webglcontextrestored.
 */
export function onGeometryCacheContextLost(): void {
  for (const entry of geometryCache.values()) {
    for (let i = 0; i < entry.parts.length; i++) {
      entry.parts[i]!.geometry.dispose();
    }
  }
}

/** Alias for onGeometryCacheContextLost(). */
export const detachGeometryCacheGpuResources = onGeometryCacheContextLost;

/** Idempotently disposes all cached BufferGeometries and clears the cache. */
export function disposeGeometryCache(): void {
  for (const entry of geometryCache.values()) {
    for (let i = 0; i < entry.parts.length; i++) {
      entry.parts[i]!.geometry.dispose();
    }
  }
  geometryCache.clear();
}

/**
 * Evicts oldest cached BufferGeometry entries (disposing each part geometry)
 * until geometryCache.size <= maxEntries. Must only be invoked at a safe
 * zero-live-mesh stage boundary after disposing active BlockBatchRenderer instances.
 */
export function pruneGeometryCache(maxEntries = 200): number {
  if (maxEntries === Number.POSITIVE_INFINITY) {
    return 0;
  }
  const limit = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : 200;
  if (geometryCache.size <= limit) {
    return 0;
  }

  let evicted = 0;
  for (const [key, entry] of geometryCache) {
    if (geometryCache.size <= limit) {
      break;
    }
    for (let i = 0; i < entry.parts.length; i++) {
      entry.parts[i]!.geometry.dispose();
    }
    geometryCache.delete(key);
    evicted++;
  }
  return evicted;
}

interface BatchBucket {
  readonly meshes: THREE.InstancedMesh[];
  dirty: boolean;
  readonly count: number;
  readonly trisPerInstance: number;
  readonly shadowMeshCount: number;
}

interface BlockInstanceRef {
  readonly bucket: BatchBucket;
  readonly index: number;
}

/**
 * Instanced architectural archetype batcher keeping a 60-block Grand Sea Citadel
 * well under TARGET_DRAW_CALLS = 60 and MAX_TRIANGLES = 150,000.
 */
export class BlockBatchRenderer {
  public readonly root: THREE.Group;

  private readonly buckets: BatchBucket[] = [];
  private readonly blockMap = new Map<string, BlockInstanceRef>();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3(1, 1, 1);
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private disposed = false;

  constructor(blocks: readonly BlockSpec[], materials: MaterialSet) {
    this.root = new THREE.Group();
    this.root.name = 'block_batch_root';

    const grouped = new Map<
      string,
      {
        shape: BlockShape;
        w: number;
        h: number;
        d: number;
        material: MaterialKind;
        isKeystone: boolean;
        specs: BlockSpec[];
      }
    >();

    for (let i = 0; i < blocks.length; i++) {
      const spec = blocks[i]!;
      const w = clampDim(spec.size.x);
      const h = clampDim(spec.size.y);
      const d = clampDim(spec.size.z);
      const isKeystone = spec.shape !== 'keystone' && spec.isKeystone === true;
      const qw = Math.round(w * 1000);
      const qh = Math.round(h * 1000);
      const qd = Math.round(d * 1000);
      const key = `${spec.shape}:${qw}x${qh}x${qd}:${spec.material}:${isKeystone ? 'k' : 'n'}`;

      let entry = grouped.get(key);
      if (!entry) {
        entry = {
          shape: spec.shape,
          w,
          h,
          d,
          material: spec.material,
          isKeystone,
          specs: [],
        };
        grouped.set(key, entry);
      }
      entry.specs.push(spec);
    }

    let bucketIndex = 0;
    for (const group of grouped.values()) {
      const cached = getOrBuildCachedGeometry(group.shape, group.w, group.h, group.d, group.isKeystone);
      const count = group.specs.length;
      const meshes: THREE.InstancedMesh[] = [];
      let trisPerInstance = 0;
      let shadowMeshCount = 0;

      for (let p = 0; p < cached.parts.length; p++) {
        const part = cached.parts[p]!;
        const mat = resolveSlotMaterial(part.slot, group.material, materials);
        const imesh = new THREE.InstancedMesh(part.geometry, mat, count);
        imesh.name = `batch_${bucketIndex}_part${p}`;
        const isOpaque = part.isOpaqueShadowCaster && !(part.slot === 'spec' && group.material === 'glass');
        imesh.castShadow = isOpaque;
        imesh.receiveShadow = isOpaque;
        imesh.frustumCulled = false;
        imesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

        const posAttr = part.geometry.getAttribute('position');
        trisPerInstance += Math.floor((posAttr ? posAttr.count : 0) / 3);
        if (isOpaque) shadowMeshCount++;

        for (let idx = 0; idx < count; idx++) {
          const spec = group.specs[idx]!;
          this.tmpPos.set(
            finiteOr(spec.position.x, 0),
            finiteOr(spec.position.y, 0),
            finiteOr(spec.position.z, 0),
          );
          this.tmpEuler.set(0, finiteOr(spec.rotationY, 0), 0);
          this.tmpQuat.setFromEuler(this.tmpEuler);
          this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
          imesh.setMatrixAt(idx, this.tmpMat);
        }
        imesh.instanceMatrix.needsUpdate = true;

        this.root.add(imesh);
        meshes.push(imesh);
      }

      const bucket: BatchBucket = {
        meshes,
        dirty: false,
        count,
        trisPerInstance,
        shadowMeshCount,
      };
      this.buckets.push(bucket);

      for (let idx = 0; idx < count; idx++) {
        this.blockMap.set(group.specs[idx]!.id, { bucket, index: idx });
      }
      bucketIndex++;
    }
  }

  /** Zero-allocation per-frame transform update for a dynamic block. */
  public updateBlockTransform(blockId: string, position: Vec3, rotation: Quat): void {
    if (this.disposed) return;
    const ref = this.blockMap.get(blockId);
    if (!ref) return;

    if (
      !Number.isFinite(position.x) ||
      !Number.isFinite(position.y) ||
      !Number.isFinite(position.z) ||
      !Number.isFinite(rotation.x) ||
      !Number.isFinite(rotation.y) ||
      !Number.isFinite(rotation.z) ||
      !Number.isFinite(rotation.w)
    ) {
      return;
    }

    this.tmpPos.set(position.x, position.y, position.z);
    this.tmpQuat.set(rotation.x, rotation.y, rotation.z, rotation.w);
    const qLenSq = this.tmpQuat.lengthSq();
    if (qLenSq > 1e-10) {
      this.tmpQuat.normalize();
    } else {
      this.tmpQuat.identity();
    }
    this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);

    const { bucket, index } = ref;
    for (let i = 0; i < bucket.meshes.length; i++) {
      bucket.meshes[i]!.setMatrixAt(index, this.tmpMat);
    }
    bucket.dirty = true;
  }

  /** Flushes dirty instanceMatrix flags once per frame after updating block poses. */
  public commitUpdates(): void {
    if (this.disposed) return;
    for (let i = 0; i < this.buckets.length; i++) {
      const bucket = this.buckets[i]!;
      if (!bucket.dirty) continue;
      for (let m = 0; m < bucket.meshes.length; m++) {
        bucket.meshes[m]!.instanceMatrix.needsUpdate = true;
      }
      bucket.dirty = false;
    }
  }

  /**
   * Detaches Three.js onInstancedMeshDispose listeners during webglcontextlost
   * while keeping JS instanceMatrix typed arrays intact for seamless restore.
   */
  public onContextLost(): void {
    if (this.disposed) return;
    for (let i = 0; i < this.buckets.length; i++) {
      const meshes = this.buckets[i]!.meshes;
      for (let m = 0; m < meshes.length; m++) {
        const mesh = meshes[m]!;
        mesh.dispose();
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  /** Alias for onContextLost(). */
  public detachGpuResources(): void {
    this.onContextLost();
  }

  /** Marks all instanceMatrix buffers dirty for clean re-upload post-restore. */
  public onContextRestored(): void {
    if (this.disposed) return;
    for (let i = 0; i < this.buckets.length; i++) {
      const meshes = this.buckets[i]!.meshes;
      for (let m = 0; m < meshes.length; m++) {
        meshes[m]!.instanceMatrix.needsUpdate = true;
      }
    }
  }

  /** Returns batch draw-call & triangle statistics. */
  public getStats(): BlockBatchStats {
    let meshCount = 0;
    let shadowMeshCount = 0;
    let totalTriangles = 0;

    for (let i = 0; i < this.buckets.length; i++) {
      const bucket = this.buckets[i]!;
      meshCount += bucket.meshes.length;
      shadowMeshCount += bucket.shadowMeshCount;
      totalTriangles += bucket.trisPerInstance * bucket.count;
    }

    return {
      meshCount,
      shadowMeshCount,
      totalTriangles,
    };
  }

  /** Idempotently disposes InstancedMesh buffers without disposing shared cached geometries/materials. */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.root.removeFromParent();
    for (let i = 0; i < this.buckets.length; i++) {
      const meshes = this.buckets[i]!.meshes;
      for (let m = 0; m < meshes.length; m++) {
        meshes[m]!.dispose();
      }
    }
    this.root.clear();
    this.buckets.length = 0;
    this.blockMap.clear();
  }
}
