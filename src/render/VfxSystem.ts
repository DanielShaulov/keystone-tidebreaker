import * as THREE from 'three';
import { GRAVITY } from '../core/constants';
import type {
  ContactImpactEvent,
  FractureEvent,
  MaterialKind,
  OrdnanceExplosionEvent,
  SplashEvent,
  Vec3,
} from '../core/types';
import { SEA_LEVEL, sampleWaveHeight, sampleWaveNormal } from '../core/waveMath';

const DUST_CAP = 98;
const SHARD_CAP = 180;
const SPARK_CAP = 120;
const SPRAY_CAP = 130;
const RING_CAP = 24;
const ARC_BEAD_CAP = 36;
const MAX_WORLD_COORD = 1e6;

// Particle pool behavior modes (stored in Float32Array to avoid per-particle objects)
const MODE_STANDARD = 0;
const MODE_VORTEX_INWARD = 1;
const MODE_WATER_FOAM = 2;
const MODE_SHOCK_EXPAND = 3;
const MODE_VORTEX_CONTRACT = 4;

interface ParticlePool {
  readonly mesh: THREE.InstancedMesh;
  readonly capacity: number;
  activeCount: number;
  wasVisible: boolean;
  readonly px: Float32Array;
  readonly py: Float32Array;
  readonly pz: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly vz: Float32Array;
  readonly rx: Float32Array;
  readonly ry: Float32Array;
  readonly rz: Float32Array;
  readonly avx: Float32Array;
  readonly avy: Float32Array;
  readonly avz: Float32Array;
  readonly age: Float32Array;
  readonly life: Float32Array;
  readonly startScale: Float32Array;
  readonly endScale: Float32Array;
  readonly sx: Float32Array;
  readonly sy: Float32Array;
  readonly sz: Float32Array;
  readonly cr: Float32Array;
  readonly cg: Float32Array;
  readonly cb: Float32Array;
  readonly drag: Float32Array;
  readonly gravityScale: Float32Array;
  readonly mode: Float32Array;
  readonly targetX: Float32Array;
  readonly targetY: Float32Array;
  readonly targetZ: Float32Array;
}

function clamp(v: number, min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return v < lo ? lo : v > hi ? hi : v;
}

function isSafeFloat32Coord(v: number): boolean {
  return Number.isFinite(v) && Math.abs(v) <= MAX_WORLD_COORD;
}

function isFiniteVec3(v: Vec3 | null | undefined): v is Vec3 {
  return (
    v !== null &&
    v !== undefined &&
    isSafeFloat32Coord(v.x) &&
    isSafeFloat32Coord(v.y) &&
    isSafeFloat32Coord(v.z)
  );
}

/**
 * Builds a 2-strip annular feathered ring in the XZ plane (64 tris at 16 segments)
 * with black inner/outer boundaries and white peak center ring so AdditiveBlending
 * produces a soft radial glow without extra textures or draw calls.
 */
function createFeatheredRingGeometry(
  innerR = 0.76,
  midR = 0.9,
  outerR = 1.0,
  segments = 16,
): THREE.BufferGeometry {
  const radii = [innerR, midR, outerR];
  const intensities = [0.0, 1.0, 0.0];
  const vertexCount = 3 * segments;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const colors = new Float32Array(vertexCount * 3);

  for (let rIdx = 0; rIdx < 3; rIdx++) {
    const r = radii[rIdx]!;
    const c = intensities[rIdx]!;
    for (let s = 0; s < segments; s++) {
      const theta = (s / segments) * Math.PI * 2;
      const vIdx = (rIdx * segments + s) * 3;
      positions[vIdx] = Math.cos(theta) * r;
      positions[vIdx + 1] = 0;
      positions[vIdx + 2] = Math.sin(theta) * r;

      normals[vIdx] = 0;
      normals[vIdx + 1] = 1;
      normals[vIdx + 2] = 0;

      colors[vIdx] = c;
      colors[vIdx + 1] = c;
      colors[vIdx + 2] = c;
    }
  }

  const indices = new Uint16Array(2 * segments * 6);
  let iOff = 0;
  for (let strip = 0; strip < 2; strip++) {
    const innerBase = strip * segments;
    const outerBase = (strip + 1) * segments;
    for (let s = 0; s < segments; s++) {
      const next = (s + 1) % segments;
      const i0 = innerBase + s;
      const i1 = innerBase + next;
      const o0 = outerBase + s;
      const o1 = outerBase + next;

      // Strictly +Y upward CCW winding in XZ plane
      indices[iOff++] = i0;
      indices[iOff++] = i1;
      indices[iOff++] = o0;

      indices[iOff++] = i1;
      indices[iOff++] = o1;
      indices[iOff++] = o0;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  return geo;
}

function createPool(mesh: THREE.InstancedMesh, capacity: number): ParticlePool {
  return {
    mesh,
    capacity,
    activeCount: 0,
    wasVisible: false,
    px: new Float32Array(capacity),
    py: new Float32Array(capacity),
    pz: new Float32Array(capacity),
    vx: new Float32Array(capacity),
    vy: new Float32Array(capacity),
    vz: new Float32Array(capacity),
    rx: new Float32Array(capacity),
    ry: new Float32Array(capacity),
    rz: new Float32Array(capacity),
    avx: new Float32Array(capacity),
    avy: new Float32Array(capacity),
    avz: new Float32Array(capacity),
    age: new Float32Array(capacity),
    life: new Float32Array(capacity),
    startScale: new Float32Array(capacity),
    endScale: new Float32Array(capacity),
    sx: new Float32Array(capacity),
    sy: new Float32Array(capacity),
    sz: new Float32Array(capacity),
    cr: new Float32Array(capacity),
    cg: new Float32Array(capacity),
    cb: new Float32Array(capacity),
    drag: new Float32Array(capacity),
    gravityScale: new Float32Array(capacity),
    mode: new Float32Array(capacity),
    targetX: new Float32Array(capacity),
    targetY: new Float32Array(capacity),
    targetZ: new Float32Array(capacity),
  };
}

function swapRemoveSlot(pool: ParticlePool, index: number): void {
  const last = pool.activeCount - 1;
  if (index !== last) {
    pool.px[index] = pool.px[last]!;
    pool.py[index] = pool.py[last]!;
    pool.pz[index] = pool.pz[last]!;
    pool.vx[index] = pool.vx[last]!;
    pool.vy[index] = pool.vy[last]!;
    pool.vz[index] = pool.vz[last]!;
    pool.rx[index] = pool.rx[last]!;
    pool.ry[index] = pool.ry[last]!;
    pool.rz[index] = pool.rz[last]!;
    pool.avx[index] = pool.avx[last]!;
    pool.avy[index] = pool.avy[last]!;
    pool.avz[index] = pool.avz[last]!;
    pool.age[index] = pool.age[last]!;
    pool.life[index] = pool.life[last]!;
    pool.startScale[index] = pool.startScale[last]!;
    pool.endScale[index] = pool.endScale[last]!;
    pool.sx[index] = pool.sx[last]!;
    pool.sy[index] = pool.sy[last]!;
    pool.sz[index] = pool.sz[last]!;
    pool.cr[index] = pool.cr[last]!;
    pool.cg[index] = pool.cg[last]!;
    pool.cb[index] = pool.cb[last]!;
    pool.drag[index] = pool.drag[last]!;
    pool.gravityScale[index] = pool.gravityScale[last]!;
    pool.mode[index] = pool.mode[last]!;
    pool.targetX[index] = pool.targetX[last]!;
    pool.targetY[index] = pool.targetY[last]!;
    pool.targetZ[index] = pool.targetZ[last]!;
  }
  pool.activeCount = last;
}

function allocateSlot(pool: ParticlePool): number {
  if (pool.activeCount < pool.capacity) {
    return pool.activeCount++;
  }

  let evictIndex = 0;
  let maxProgress = -1;
  for (let i = 0; i < pool.capacity; i++) {
    const progress = pool.age[i]! / Math.max(0.001, pool.life[i]!);
    if (progress > maxProgress) {
      maxProgress = progress;
      evictIndex = i;
    }
  }
  return evictIndex;
}

export class VfxSystem {
  public readonly group: THREE.Group;

  private readonly dustPool: ParticlePool;
  private readonly shardPool: ParticlePool;
  private readonly sparkPool: ParticlePool;
  private readonly sprayPool: ParticlePool;
  private readonly ringPool: ParticlePool;
  private readonly particlePools: readonly ParticlePool[];

  private readonly arcBeadMesh: THREE.InstancedMesh;
  private readonly reticleMesh: THREE.Mesh;
  private readonly instancedMeshes: readonly THREE.InstancedMesh[];
  private readonly geometries: readonly THREE.BufferGeometry[];
  private readonly materials: readonly THREE.Material[];

  private readonly arcPositions = new Float32Array(ARC_BEAD_CAP * 3);
  private arcBeadCount = 0;
  private hasActiveHitReticle = false;
  private elapsedTime = 0;
  private waveTime = 0;
  private rngState = 0x9e3779b9;
  private disposed = false;

  // Zero-allocation scratch math objects
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpUpY = new THREE.Vector3(0, 1, 0);
  private readonly tmpUpZ = new THREE.Vector3(0, 0, 1);
  private readonly tmpNormalVec = new THREE.Vector3(0, 1, 0);
  private readonly tmpWaveNormal: Vec3 = { x: 0, y: 1, z: 0 };
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'XYZ');
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpSpinQuat = new THREE.Quaternion();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpColor = new THREE.Color();

  constructor(scene: THREE.Scene) {
    this.group = new THREE.Group();
    this.group.name = 'vfx_system_root';

    const dustGeo = new THREE.DodecahedronGeometry(0.5, 0);
    const dustMat = new THREE.MeshStandardMaterial({
      name: 'vfx_dust_mat',
      color: 0xffffff,
      roughness: 0.95,
      metalness: 0.0,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
    });

    const shardGeo = new THREE.OctahedronGeometry(0.22, 0);
    const shardMat = new THREE.MeshStandardMaterial({
      name: 'vfx_shard_mat',
      color: 0xffffff,
      roughness: 0.22,
      metalness: 0.35,
      flatShading: true,
    });

    const sparkGeo = new THREE.BoxGeometry(0.055, 0.055, 0.55);
    const sparkMat = new THREE.MeshBasicMaterial({
      name: 'vfx_spark_mat',
      color: 0xffffff,
      toneMapped: false,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    const sprayGeo = new THREE.IcosahedronGeometry(0.24, 0);
    const sprayMat = new THREE.MeshStandardMaterial({
      name: 'vfx_spray_mat',
      color: 0xffffff,
      roughness: 0.35,
      metalness: 0.05,
      transparent: true,
      opacity: 0.86,
      depthWrite: false,
    });

    const ringGeo = createFeatheredRingGeometry(0.76, 0.9, 1.0, 16);
    const ringMat = new THREE.MeshBasicMaterial({
      name: 'vfx_ring_mat',
      color: 0xffffff,
      vertexColors: true,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      toneMapped: false,
    });

    const arcBeadGeo = new THREE.OctahedronGeometry(0.22, 1);
    const arcBeadMat = new THREE.MeshBasicMaterial({
      name: 'vfx_arc_bead_mat',
      color: 0xffffff,
      toneMapped: false,
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
    });

    const reticleGeo = new THREE.TorusGeometry(1.18, 0.115, 6, 20);
    const reticleMat = new THREE.MeshBasicMaterial({
      name: 'vfx_reticle_mat',
      color: new THREE.Color().setRGB(3.6, 1.32, 0.08),
      toneMapped: false,
      transparent: true,
      opacity: 0.94,
      side: THREE.DoubleSide,
      depthWrite: false,
      depthTest: false,
    });

    const initInstanced = (
      name: string,
      geo: THREE.BufferGeometry,
      mat: THREE.Material,
      cap: number,
      renderOrder: number,
    ): THREE.InstancedMesh => {
      const mesh = new THREE.InstancedMesh(geo, mat, cap);
      mesh.name = name;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.renderOrder = renderOrder;

      this.tmpMat.identity();
      this.tmpColor.setRGB(1, 1, 1);
      for (let i = 0; i < cap; i++) {
        mesh.setMatrixAt(i, this.tmpMat);
        mesh.setColorAt(i, this.tmpColor);
      }

      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) {
        mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
        mesh.instanceColor.needsUpdate = true;
      }

      mesh.count = 0;
      mesh.visible = false;
      this.group.add(mesh);
      return mesh;
    };

    const dustMesh = initInstanced('vfx_dust', dustGeo, dustMat, DUST_CAP, 2);
    const shardMesh = initInstanced('vfx_shard', shardGeo, shardMat, SHARD_CAP, 1);
    const sparkMesh = initInstanced('vfx_spark', sparkGeo, sparkMat, SPARK_CAP, 4);
    const sprayMesh = initInstanced('vfx_spray', sprayGeo, sprayMat, SPRAY_CAP, 3);
    const ringMesh = initInstanced('vfx_ring', ringGeo, ringMat, RING_CAP, 3);
    this.arcBeadMesh = initInstanced('vfx_arc_bead', arcBeadGeo, arcBeadMat, ARC_BEAD_CAP, 5);

    this.reticleMesh = new THREE.Mesh(reticleGeo, reticleMat);
    this.reticleMesh.name = 'vfx_reticle';
    this.reticleMesh.frustumCulled = false;
    this.reticleMesh.castShadow = false;
    this.reticleMesh.receiveShadow = false;
    this.reticleMesh.visible = false;
    this.reticleMesh.renderOrder = 6;
    this.group.add(this.reticleMesh);

    this.dustPool = createPool(dustMesh, DUST_CAP);
    this.shardPool = createPool(shardMesh, SHARD_CAP);
    this.sparkPool = createPool(sparkMesh, SPARK_CAP);
    this.sprayPool = createPool(sprayMesh, SPRAY_CAP);
    this.ringPool = createPool(ringMesh, RING_CAP);

    this.particlePools = [
      this.dustPool,
      this.shardPool,
      this.sparkPool,
      this.sprayPool,
      this.ringPool,
    ];
    this.instancedMeshes = [
      dustMesh,
      shardMesh,
      sparkMesh,
      sprayMesh,
      ringMesh,
      this.arcBeadMesh,
    ];
    this.geometries = [
      dustGeo,
      shardGeo,
      sparkGeo,
      sprayGeo,
      ringGeo,
      arcBeadGeo,
      reticleGeo,
    ];
    this.materials = [
      dustMat,
      shardMat,
      sparkMat,
      sprayMat,
      ringMat,
      arcBeadMat,
      reticleMat,
    ];

    scene.add(this.group);
  }

  private nextRand(): number {
    let x = this.rngState >>> 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x >>> 0;
    return this.rngState / 4294967296;
  }

  private randRange(min: number, max: number): number {
    return min + (max - min) * this.nextRand();
  }

  private spawnDust(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    startScale: number,
    endScale: number,
    r: number,
    g: number,
    b: number,
    mode = MODE_STANDARD,
    tx = 0,
    ty = 0,
    tz = 0,
  ): void {
    const p = this.dustPool;
    const i = allocateSlot(p);
    p.px[i] = x;
    p.py[i] = y;
    p.pz[i] = z;
    p.vx[i] = vx;
    p.vy[i] = vy;
    p.vz[i] = vz;
    p.rx[i] = this.randRange(0, Math.PI * 2);
    p.ry[i] = this.randRange(0, Math.PI * 2);
    p.rz[i] = this.randRange(0, Math.PI * 2);
    p.avx[i] = this.randRange(-1.4, 1.4);
    p.avy[i] = this.randRange(-1.4, 1.4);
    p.avz[i] = this.randRange(-1.4, 1.4);
    p.age[i] = 0;
    p.life[i] = life;
    p.startScale[i] = startScale;
    p.endScale[i] = endScale;
    p.sx[i] = this.randRange(0.85, 1.2);
    p.sy[i] = this.randRange(0.8, 1.15);
    p.sz[i] = this.randRange(0.85, 1.2);
    p.cr[i] = r;
    p.cg[i] = g;
    p.cb[i] = b;
    p.drag[i] = 2.2;
    p.gravityScale[i] = mode === MODE_VORTEX_INWARD ? 0 : -0.08;
    p.mode[i] = mode;
    p.targetX[i] = tx;
    p.targetY[i] = ty;
    p.targetZ[i] = tz;
  }

  private spawnShard(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    scale: number,
    sx: number,
    sy: number,
    sz: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const p = this.shardPool;
    const i = allocateSlot(p);
    p.px[i] = x;
    p.py[i] = y;
    p.pz[i] = z;
    p.vx[i] = vx;
    p.vy[i] = vy;
    p.vz[i] = vz;
    p.rx[i] = this.randRange(0, Math.PI * 2);
    p.ry[i] = this.randRange(0, Math.PI * 2);
    p.rz[i] = this.randRange(0, Math.PI * 2);
    p.avx[i] = this.randRange(-11, 11);
    p.avy[i] = this.randRange(-11, 11);
    p.avz[i] = this.randRange(-11, 11);
    p.age[i] = 0;
    p.life[i] = life;
    p.startScale[i] = scale;
    p.endScale[i] = scale * 0.25;
    p.sx[i] = sx;
    p.sy[i] = sy;
    p.sz[i] = sz;
    p.cr[i] = r;
    p.cg[i] = g;
    p.cb[i] = b;
    p.drag[i] = 0.25;
    p.gravityScale[i] = 1.0;
    p.mode[i] = MODE_STANDARD;
    p.targetX[i] = 0;
    p.targetY[i] = 0;
    p.targetZ[i] = 0;
  }

  private spawnSpark(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    scale: number,
    r: number,
    g: number,
    b: number,
    mode = MODE_STANDARD,
    tx = 0,
    ty = 0,
    tz = 0,
  ): void {
    const p = this.sparkPool;
    const i = allocateSlot(p);
    p.px[i] = x;
    p.py[i] = y;
    p.pz[i] = z;
    p.vx[i] = vx;
    p.vy[i] = vy;
    p.vz[i] = vz;
    p.rx[i] = 0;
    p.ry[i] = 0;
    p.rz[i] = 0;
    p.avx[i] = 0;
    p.avy[i] = 0;
    p.avz[i] = 0;
    p.age[i] = 0;
    p.life[i] = life;
    p.startScale[i] = scale;
    p.endScale[i] = 0.1;
    p.sx[i] = 1;
    p.sy[i] = 1;
    p.sz[i] = 1;
    p.cr[i] = r;
    p.cg[i] = g;
    p.cb[i] = b;
    p.drag[i] = mode === MODE_VORTEX_INWARD ? 1.1 : 0.7;
    p.gravityScale[i] = mode === MODE_VORTEX_INWARD ? 0 : 0.7;
    p.mode[i] = mode;
    p.targetX[i] = tx;
    p.targetY[i] = ty;
    p.targetZ[i] = tz;
  }

  private spawnSpray(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    startScale: number,
    endScale: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const p = this.sprayPool;
    const i = allocateSlot(p);
    p.px[i] = x;
    p.py[i] = y;
    p.pz[i] = z;
    p.vx[i] = vx;
    p.vy[i] = vy;
    p.vz[i] = vz;
    p.rx[i] = this.randRange(0, Math.PI * 2);
    p.ry[i] = this.randRange(0, Math.PI * 2);
    p.rz[i] = this.randRange(0, Math.PI * 2);
    p.avx[i] = this.randRange(-3, 3);
    p.avy[i] = this.randRange(-3, 3);
    p.avz[i] = this.randRange(-3, 3);
    p.age[i] = 0;
    p.life[i] = life;
    p.startScale[i] = startScale;
    p.endScale[i] = endScale;
    p.sx[i] = 1;
    p.sy[i] = 1;
    p.sz[i] = 1;
    p.cr[i] = r;
    p.cg[i] = g;
    p.cb[i] = b;
    p.drag[i] = 0.65;
    p.gravityScale[i] = 1.05;
    p.mode[i] = MODE_STANDARD;
    p.targetX[i] = 0;
    p.targetY[i] = 0;
    p.targetZ[i] = 0;
  }

  private spawnRing(
    x: number,
    y: number,
    z: number,
    rx: number,
    ry: number,
    rz: number,
    avy: number,
    life: number,
    startScale: number,
    endScale: number,
    r: number,
    g: number,
    b: number,
    mode: number,
  ): void {
    const p = this.ringPool;
    const i = allocateSlot(p);
    p.px[i] = x;
    p.py[i] = y;
    p.pz[i] = z;
    p.vx[i] = 0;
    p.vy[i] = 0;
    p.vz[i] = 0;
    p.rx[i] = rx;
    p.ry[i] = ry;
    p.rz[i] = rz;
    p.avx[i] = 0;
    p.avy[i] = avy;
    p.avz[i] = 0;
    p.age[i] = 0;
    p.life[i] = life;
    p.startScale[i] = startScale;
    p.endScale[i] = endScale;
    p.sx[i] = 1;
    p.sy[i] = 1;
    p.sz[i] = 1;
    p.cr[i] = r;
    p.cg[i] = g;
    p.cb[i] = b;
    p.drag[i] = 0;
    p.gravityScale[i] = 0;
    p.mode[i] = mode;
    p.targetX[i] = 0;
    p.targetY[i] = 0;
    p.targetZ[i] = 0;
  }

  private emitMaterialBurst(
    material: MaterialKind,
    x: number,
    y: number,
    z: number,
    scale: number,
    secondaryScale = 1,
  ): void {
    const m = scale * secondaryScale;

    switch (material) {
      case 'limestone': {
        const dustCount = Math.max(1, Math.round((3 + m * 7)));
        const shardCount = Math.max(1, Math.round((3 + m * 5)));
        for (let k = 0; k < dustCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(0.8, 3.6) * (0.6 + m * 0.7);
          this.spawnDust(
            x + this.randRange(-0.3, 0.3),
            y + this.randRange(-0.2, 0.3),
            z + this.randRange(-0.3, 0.3),
            Math.cos(theta) * spd,
            this.randRange(0.6, 2.4),
            Math.sin(theta) * spd,
            this.randRange(0.75, 1.45),
            0.35 + m * 0.35,
            1.25 + m * 1.15,
            0.78,
            0.71,
            0.57,
          );
        }
        for (let k = 0; k < shardCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(2.0, 6.8) * (0.5 + m * 0.8);
          this.spawnShard(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(1.8, 6.2),
            Math.sin(theta) * spd,
            this.randRange(0.65, 1.35),
            this.randRange(0.55, 1.15),
            1.1,
            0.85,
            0.95,
            0.76,
            0.69,
            0.54,
          );
        }
        break;
      }

      case 'concrete': {
        const dustCount = Math.max(1, Math.round(3 + m * 7));
        const shardCount = Math.max(1, Math.round(3 + m * 6));
        for (let k = 0; k < dustCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(0.9, 3.8) * (0.6 + m * 0.7);
          this.spawnDust(
            x + this.randRange(-0.3, 0.3),
            y + this.randRange(-0.2, 0.3),
            z + this.randRange(-0.3, 0.3),
            Math.cos(theta) * spd,
            this.randRange(0.5, 2.2),
            Math.sin(theta) * spd,
            this.randRange(0.85, 1.6),
            0.4 + m * 0.4,
            1.4 + m * 1.25,
            0.54,
            0.57,
            0.6,
          );
        }
        for (let k = 0; k < shardCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(2.2, 7.2) * (0.5 + m * 0.8);
          this.spawnShard(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(1.6, 5.8),
            Math.sin(theta) * spd,
            this.randRange(0.7, 1.45),
            this.randRange(0.6, 1.25),
            1.05,
            0.9,
            1.0,
            0.46,
            0.49,
            0.52,
          );
        }
        break;
      }

      case 'glass': {
        const shardCount = Math.max(2, Math.round(8 + m * 12));
        const sparkCount = Math.max(1, Math.round(3 + m * 5));
        for (let k = 0; k < shardCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(2.5, 9.2) * (0.55 + m * 0.75);
          this.spawnShard(
            x + this.randRange(-0.25, 0.25),
            y + this.randRange(-0.25, 0.25),
            z + this.randRange(-0.25, 0.25),
            Math.cos(theta) * spd,
            this.randRange(1.2, 6.8),
            Math.sin(theta) * spd,
            this.randRange(0.6, 1.3),
            this.randRange(0.7, 1.35),
            1.5,
            0.18,
            1.1,
            0.76,
            0.94,
            1.0,
          );
        }
        for (let k = 0; k < sparkCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(4.0, 10.5);
          this.spawnSpark(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(1.5, 6.5),
            Math.sin(theta) * spd,
            this.randRange(0.25, 0.55),
            this.randRange(0.6, 1.0),
            1.6,
            2.1,
            2.4,
          );
        }
        break;
      }

      case 'steel':
      case 'brass': {
        const isBrass = material === 'brass';
        const sparkCount = Math.max(2, Math.round(6 + m * 12));
        const dustCount = Math.max(1, Math.round(2 + m * 2));
        for (let k = 0; k < sparkCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(5.0, 14.5) * (0.6 + m * 0.65);
          this.spawnSpark(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(2.0, 8.8),
            Math.sin(theta) * spd,
            this.randRange(0.3, 0.75),
            this.randRange(0.75, 1.35),
            isBrass ? 2.9 : 2.6,
            isBrass ? 2.1 : 1.55,
            isBrass ? 0.55 : 0.42,
          );
        }
        for (let k = 0; k < dustCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(0.6, 2.4);
          this.spawnDust(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(0.5, 1.8),
            Math.sin(theta) * spd,
            this.randRange(0.5, 1.0),
            0.25 + m * 0.25,
            0.9 + m * 0.6,
            0.3,
            0.32,
            0.36,
          );
        }
        break;
      }

      case 'timber': {
        const shardCount = Math.max(1, Math.round(4 + m * 6));
        const dustCount = Math.max(1, Math.round(2 + m * 3));
        for (let k = 0; k < shardCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(2.0, 7.0) * (0.55 + m * 0.7);
          this.spawnShard(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(1.8, 6.2),
            Math.sin(theta) * spd,
            this.randRange(0.65, 1.35),
            this.randRange(0.65, 1.25),
            0.35,
            1.85,
            0.35,
            0.52,
            0.32,
            0.18,
          );
        }
        for (let k = 0; k < dustCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(0.8, 2.8);
          this.spawnDust(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(0.6, 2.0),
            Math.sin(theta) * spd,
            this.randRange(0.65, 1.2),
            0.28 + m * 0.25,
            1.0 + m * 0.8,
            0.62,
            0.47,
            0.3,
          );
        }
        break;
      }
    }
  }

  /** Emits material-aware impact dust, shards, or HDR sparks (ignores impulse < 250). */
  public emitImpact(ev: ContactImpactEvent): void {
    if (this.disposed) return;
    if (!ev || !isFiniteVec3(ev.position) || !Number.isFinite(ev.impulse) || ev.impulse < 250) {
      return;
    }
    const s = clamp((ev.impulse - 250) / 14_000, 0.1, 1.0);
    const { x, y, z } = ev.position;
    this.emitMaterialBurst(ev.materialA, x, y, z, s, 1.0);
    if (ev.materialB !== ev.materialA) {
      this.emitMaterialBurst(ev.materialB, x, y, z, s, 0.45);
    }
  }

  /** Emits ballistic white/emerald water splash plumes + surface foam rings synced to waveMath.ts. */
  public emitSplash(ev: SplashEvent): void {
    if (this.disposed || !ev) return;
    if (
      !isSafeFloat32Coord(ev.x) ||
      !isSafeFloat32Coord(ev.z) ||
      !Number.isFinite(ev.speed) ||
      !Number.isFinite(ev.mass) ||
      !Number.isFinite(ev.radius) ||
      ev.speed < 0.8
    ) {
      return;
    }

    const energy = clamp((ev.speed * Math.cbrt(Math.max(1, ev.mass))) / 45, 0.15, 1.8);
    const radius = clamp(ev.radius, 0.25, 16.0);
    const y0 = sampleWaveHeight(ev.x, ev.z, this.waveTime);

    const sprayCount = Math.round(6 + clamp(energy / 1.8, 0, 1) * 16);
    for (let k = 0; k < sprayCount; k++) {
      const theta = this.randRange(0, Math.PI * 2);
      const radialDist = this.randRange(0, radius * 0.55);
      const radialSpd = this.randRange(0.9, 3.8) * (0.65 + energy * 0.55);
      const upSpd = this.randRange(4.5, 11.5) * (0.6 + energy * 0.48);
      const isMist = k % 3 === 0;
      this.spawnSpray(
        ev.x + Math.cos(theta) * radialDist,
        y0 + 0.12,
        ev.z + Math.sin(theta) * radialDist,
        Math.cos(theta) * radialSpd,
        upSpd,
        Math.sin(theta) * radialSpd,
        this.randRange(0.65, 1.45),
        this.randRange(0.5, 1.0) * (0.7 + energy * 0.45),
        this.randRange(1.2, 2.0) * (0.7 + energy * 0.45),
        isMist ? 0.58 : 0.92,
        isMist ? 0.9 : 0.96,
        isMist ? 0.86 : 0.98,
      );
    }

    const ringCount = energy > 0.75 ? 2 : 1;
    for (let r = 0; r < ringCount; r++) {
      const startR = Math.max(0.6, radius * (0.7 + r * 0.25));
      const endR = Math.max(2.6, radius * 2.8 + energy * (2.4 + r * 0.9));
      this.spawnRing(
        ev.x,
        y0 + 0.16,
        ev.z,
        0,
        this.randRange(0, Math.PI * 2),
        0,
        this.randRange(-0.4, 0.4),
        this.randRange(1.4, 2.0),
        startR,
        endR,
        0.68,
        0.86,
        0.85,
        MODE_WATER_FOAM,
      );
    }
  }

  /** Emits high-drama structural fracture burst (shards, sparks, or dust clouds). */
  public emitFracture(ev: FractureEvent): void {
    if (this.disposed || !ev || !isFiniteVec3(ev.position) || !Number.isFinite(ev.intensity)) {
      return;
    }
    const s = clamp(ev.intensity, 0.2, 1.5);
    const { x, y, z } = ev.position;

    switch (ev.material) {
      case 'glass': {
        const shards = Math.round(14 + s * 8);
        const sparks = Math.round(6 + s * 3);
        for (let k = 0; k < shards; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(3.2, 10.5) * (0.65 + s * 0.45);
          this.spawnShard(
            x + this.randRange(-0.35, 0.35),
            y + this.randRange(-0.35, 0.35),
            z + this.randRange(-0.35, 0.35),
            Math.cos(theta) * spd,
            this.randRange(1.5, 7.8),
            Math.sin(theta) * spd,
            this.randRange(0.75, 1.5),
            this.randRange(0.75, 1.45),
            1.5,
            0.18,
            1.1,
            0.8,
            0.96,
            1.0,
          );
        }
        for (let k = 0; k < sparks; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(5.0, 12.0);
          this.spawnSpark(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(2.0, 7.0),
            Math.sin(theta) * spd,
            this.randRange(0.3, 0.6),
            this.randRange(0.7, 1.15),
            1.9,
            2.4,
            2.7,
          );
        }
        break;
      }

      case 'steel':
      case 'brass': {
        const isBrass = ev.material === 'brass';
        const sparks = Math.round(12 + s * 8);
        const shards = Math.round(4 + s * 3);
        for (let k = 0; k < sparks; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(6.5, 16.5) * (0.65 + s * 0.45);
          this.spawnSpark(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(2.5, 9.5),
            Math.sin(theta) * spd,
            this.randRange(0.35, 0.8),
            this.randRange(0.85, 1.45),
            isBrass ? 3.0 : 2.8,
            isBrass ? 2.2 : 1.7,
            0.55,
          );
        }
        for (let k = 0; k < shards; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(3.0, 8.5);
          this.spawnShard(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(2.0, 6.5),
            Math.sin(theta) * spd,
            this.randRange(0.7, 1.4),
            this.randRange(0.65, 1.2),
            1.2,
            0.5,
            0.85,
            isBrass ? 0.82 : 0.4,
            isBrass ? 0.65 : 0.44,
            isBrass ? 0.32 : 0.48,
          );
        }
        break;
      }

      default: {
        const isLimestone = ev.material === 'limestone';
        const isTimber = ev.material === 'timber';
        const dr = isLimestone ? 0.78 : isTimber ? 0.6 : 0.54;
        const dg = isLimestone ? 0.71 : isTimber ? 0.45 : 0.57;
        const db = isLimestone ? 0.58 : isTimber ? 0.28 : 0.6;
        const count = Math.round(8 + s * 6);

        for (let k = 0; k < count; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(1.2, 4.6) * (0.65 + s * 0.45);
          this.spawnDust(
            x + this.randRange(-0.4, 0.4),
            y + this.randRange(-0.3, 0.4),
            z + this.randRange(-0.4, 0.4),
            Math.cos(theta) * spd,
            this.randRange(0.8, 3.0),
            Math.sin(theta) * spd,
            this.randRange(0.95, 1.75),
            0.45 + s * 0.35,
            1.6 + s * 1.1,
            dr,
            dg,
            db,
          );

          const sTheta = this.randRange(0, Math.PI * 2);
          const sSpd = this.randRange(2.8, 8.8) * (0.65 + s * 0.45);
          this.spawnShard(
            x,
            y,
            z,
            Math.cos(sTheta) * sSpd,
            this.randRange(2.2, 7.2),
            Math.sin(sTheta) * sSpd,
            this.randRange(0.75, 1.5),
            this.randRange(0.7, 1.35),
            isTimber ? 0.35 : 1.05,
            isTimber ? 1.85 : 0.9,
            isTimber ? 0.35 : 0.95,
            dr * 0.92,
            dg * 0.92,
            db * 0.92,
          );
        }
        break;
      }
    }
  }

  /** Emits ordnance-specific detonation VFX (slug, breach, resonance, and contracting vortex implosion). */
  public emitExplosion(ev: OrdnanceExplosionEvent): void {
    if (
      this.disposed ||
      !ev ||
      !isFiniteVec3(ev.position) ||
      !Number.isFinite(ev.radius) ||
      !Number.isFinite(ev.strength)
    ) {
      return;
    }

    const { x, y, z } = ev.position;
    const radius = clamp(ev.radius, 0.8, 18.0);
    const power = clamp(ev.strength / 36_000, 0.4, 2.0);

    switch (ev.kind) {
      case 'breach': {
        this.spawnRing(x, y, z, 0.25, 0, 0.15, 1.8, 0.48, 0.4, radius * 1.15, 3.2, 1.4, 0.35, MODE_SHOCK_EXPAND);
        this.spawnRing(x, y, z, -0.45, 0.6, -0.35, -1.6, 0.52, 0.35, radius * 1.05, 2.9, 1.1, 0.28, MODE_SHOCK_EXPAND);

        const sparks = Math.round(24 + power * 5);
        for (let k = 0; k < sparks; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const elev = this.randRange(-0.4, 1.0);
          const spd = this.randRange(12, 26) * (0.7 + power * 0.25);
          this.spawnSpark(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            elev * spd * 0.65 + 3.0,
            Math.sin(theta) * spd,
            this.randRange(0.35, 0.8),
            this.randRange(1.0, 1.75),
            3.2,
            1.45,
            0.35,
          );
        }

        const dustCount = Math.round(16 + power * 4);
        for (let k = 0; k < dustCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(2.0, 6.8);
          this.spawnDust(
            x + this.randRange(-0.6, 0.6),
            y + this.randRange(-0.4, 0.6),
            z + this.randRange(-0.6, 0.6),
            Math.cos(theta) * spd,
            this.randRange(1.5, 5.2),
            Math.sin(theta) * spd,
            this.randRange(1.1, 2.0),
            0.7,
            2.6 + power * 0.8,
            0.84,
            0.66,
            0.48,
          );
        }

        const shards = Math.round(14 + power * 3);
        for (let k = 0; k < shards; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(6, 15);
          this.spawnShard(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(3, 10),
            Math.sin(theta) * spd,
            this.randRange(0.75, 1.5),
            this.randRange(0.75, 1.4),
            1.2,
            0.7,
            0.9,
            0.35,
            0.33,
            0.32,
          );
        }
        break;
      }

      case 'vortex': {
        // Two swirling CONTRACTING cyan-violet implosion rings + 1 tight snap ring
        this.spawnRing(x, y, z, 0.2, 0, -0.15, 7.5, 0.55, Math.max(1.2, radius * 1.05), 0.35, 0.45, 2.2, 3.2, MODE_VORTEX_CONTRACT);
        this.spawnRing(x, y, z, -0.55, 1.2, 0.45, -6.8, 0.58, Math.max(1.1, radius * 0.95), 0.3, 1.25, 0.7, 3.1, MODE_VORTEX_CONTRACT);
        this.spawnRing(x, y, z, 0.05, 0, 0.05, 3.2, 0.32, 0.3, Math.max(2.0, radius * 0.48), 0.7, 2.6, 3.2, MODE_SHOCK_EXPAND);

        // Inward-spiraling HDR cyan/violet sparks
        const sparks = Math.round(26 + power * 5);
        for (let k = 0; k < sparks; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const phi = this.randRange(-0.85, 0.85);
          const shellR = radius * this.randRange(0.5, 1.0);
          const sx = x + Math.cos(theta) * Math.cos(phi) * shellR;
          const sy = y + Math.sin(phi) * shellR * 0.75;
          const sz = z + Math.sin(theta) * Math.cos(phi) * shellR;

          // Initial tangential swirl + inward velocity toward vortex core
          const swirlSpd = this.randRange(5.5, 11.0);
          const pullSpd = this.randRange(4.0, 9.0);
          const dirX = (x - sx) / Math.max(0.1, shellR);
          const dirY = (y - sy) / Math.max(0.1, shellR);
          const dirZ = (z - sz) / Math.max(0.1, shellR);
          const tanX = Math.sin(theta);
          const tanZ = -Math.cos(theta);

          const isViolet = (k & 3) === 0;
          this.spawnSpark(
            sx,
            sy,
            sz,
            dirX * pullSpd + tanX * swirlSpd,
            dirY * pullSpd,
            dirZ * pullSpd + tanZ * swirlSpd,
            this.randRange(0.45, 0.85),
            this.randRange(0.9, 1.5),
            isViolet ? 1.55 : 0.45,
            isViolet ? 0.75 : 2.25,
            3.2,
            MODE_VORTEX_INWARD,
            x,
            y,
            z,
          );
        }

        // Inward-drifting mist/dust motes
        const dustCount = Math.round(10 + power * 2);
        for (let k = 0; k < dustCount; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const shellR = radius * this.randRange(0.45, 0.85);
          const sx = x + Math.cos(theta) * shellR;
          const sy = y + this.randRange(-1.2, 1.8);
          const sz = z + Math.sin(theta) * shellR;
          this.spawnDust(
            sx,
            sy,
            sz,
            (x - sx) * 1.4,
            (y - sy) * 1.2,
            (z - sz) * 1.4,
            this.randRange(0.55, 1.0),
            0.8,
            0.25,
            0.36,
            0.64,
            0.78,
            MODE_VORTEX_INWARD,
            x,
            y,
            z,
          );
        }
        break;
      }

      case 'resonance': {
        this.spawnRing(x, y, z, 0.1, 0, 0.1, 2.4, 0.38, 0.3, radius * 0.95, 2.6, 2.2, 0.8, MODE_SHOCK_EXPAND);
        this.spawnRing(x, y, z, Math.PI * 0.42, 0.4, 0, -2.4, 0.42, 0.25, radius * 0.85, 2.4, 2.0, 0.9, MODE_SHOCK_EXPAND);

        const sparks = Math.round(18 + power * 3);
        for (let k = 0; k < sparks; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(8, 18);
          this.spawnSpark(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(-3, 9),
            Math.sin(theta) * spd,
            this.randRange(0.3, 0.65),
            this.randRange(0.85, 1.4),
            2.8,
            2.4,
            1.1,
          );
        }
        break;
      }

      case 'slug': {
        this.spawnRing(x, y, z, 0.35, 0, 0.25, 1.2, 0.32, 0.25, Math.max(1.4, radius * 1.1), 2.5, 1.85, 0.95, MODE_SHOCK_EXPAND);

        const sparks = Math.round(14 + power * 3);
        for (let k = 0; k < sparks; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(8, 19);
          this.spawnSpark(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(1, 9),
            Math.sin(theta) * spd,
            this.randRange(0.28, 0.62),
            this.randRange(0.8, 1.35),
            2.7,
            1.9,
            0.75,
          );
        }

        const dust = Math.round(8 + power * 2);
        for (let k = 0; k < dust; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(1.5, 4.8);
          this.spawnDust(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(1.0, 3.8),
            Math.sin(theta) * spd,
            this.randRange(0.85, 1.5),
            0.45,
            1.7,
            0.72,
            0.69,
            0.64,
          );
        }

        const shards = Math.round(8 + power * 2);
        for (let k = 0; k < shards; k++) {
          const theta = this.randRange(0, Math.PI * 2);
          const spd = this.randRange(4, 11);
          this.spawnShard(
            x,
            y,
            z,
            Math.cos(theta) * spd,
            this.randRange(2, 8),
            Math.sin(theta) * spd,
            this.randRange(0.65, 1.3),
            this.randRange(0.6, 1.15),
            1.0,
            0.85,
            0.95,
            0.66,
            0.63,
            0.57,
          );
        }
        break;
      }
    }
  }

  /** Updates the instanced slingshot ballistic trajectory preview beads and tangent-aligned impact reticle. */
  public updateTrajectoryPreview(
    points: readonly Vec3[],
    hitPoint: Vec3 | null,
    visible: boolean,
  ): void {
    if (this.disposed) return;

    if (!visible || !points || points.length === 0) {
      this.arcBeadCount = 0;
      this.arcBeadMesh.count = 0;
      this.arcBeadMesh.visible = false;
      this.reticleMesh.visible = false;
      this.hasActiveHitReticle = false;
      return;
    }

    const totalPoints = points.length;
    // Skip first 2 near-lens points (at launchOrigin, 3.2m from camera) on full trajectories
    // so beads emerge cleanly above the bottom ordnance dock without giant perspective flare.
    const startIdx = totalPoints >= 6 ? 2 : 0;
    const spanCount = totalPoints - startIdx;
    const sampleCount = Math.min(22, ARC_BEAD_CAP, spanCount);
    let beadIdx = 0;

    for (let s = 0; s < sampleCount; s++) {
      const srcIdx =
        sampleCount === 1
          ? startIdx
          : startIdx +
            Math.min(spanCount - 1, Math.round((s / (sampleCount - 1)) * (spanCount - 1)));
      const pt = points[srcIdx];
      if (!isFiniteVec3(pt)) continue;

      this.arcPositions[beadIdx * 3] = pt.x;
      this.arcPositions[beadIdx * 3 + 1] = pt.y;
      this.arcPositions[beadIdx * 3 + 2] = pt.z;
      beadIdx++;
    }

    this.arcBeadCount = beadIdx;
    this.writeArcBeadInstances();

    if (isFiniteVec3(hitPoint)) {
      this.hasActiveHitReticle = true;
      this.reticleMesh.visible = true;
      this.reticleMesh.position.set(hitPoint.x, hitPoint.y, hitPoint.z);

      // Orient reticle local +Z along incoming trajectory tangent so it faces the shooter
      // and pull slightly forward along the incoming ray so the ring never clips half-inside the struck masonry.
      let tangentSet = false;
      for (let i = totalPoints - 1; i >= 0; i--) {
        const prev = points[i];
        if (!isFiniteVec3(prev)) continue;
        const dx = prev.x - hitPoint.x;
        const dy = prev.y - hitPoint.y;
        const dz = prev.z - hitPoint.z;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > 1e-4) {
          const inv = 1 / Math.sqrt(distSq);
          this.tmpDir.set(dx * inv, dy * inv, dz * inv);
          if (this.tmpDir.z < -0.9999) {
            this.tmpQuat.set(0, 1, 0, 0);
          } else {
            this.tmpQuat.setFromUnitVectors(this.tmpUpZ, this.tmpDir);
          }
          this.reticleMesh.quaternion.copy(this.tmpQuat);
          this.reticleMesh.position.addScaledVector(this.tmpDir, 0.55);
          tangentSet = true;
          break;
        }
      }
      if (!tangentSet) {
        this.reticleMesh.rotation.set(-Math.PI * 0.5, 0, 0);
      }

      const pulse = 1.0 + 0.14 * Math.sin(this.elapsedTime * 7.5);
      this.reticleMesh.scale.set(pulse, pulse, pulse);
    } else {
      this.hasActiveHitReticle = false;
      this.reticleMesh.visible = false;
    }
  }

  private writeArcBeadInstances(): void {
    const count = this.arcBeadCount;
    if (count === 0) {
      this.arcBeadMesh.count = 0;
      this.arcBeadMesh.visible = false;
      return;
    }

    this.tmpQuat.identity();
    for (let i = 0; i < count; i++) {
      const t = count > 1 ? i / (count - 1) : 0;
      const pulse = 0.9 + 0.2 * (0.5 + 0.5 * Math.sin(t * 14.0 - this.elapsedTime * 8.5));
      // Taper small near the camera (t=0) and larger at the tower (t=1) to keep screen size ~9–11px uniform
      const radiusScale = (0.14 + 0.89 * t) * pulse;

      this.tmpPos.set(
        this.arcPositions[i * 3]!,
        this.arcPositions[i * 3 + 1]!,
        this.arcPositions[i * 3 + 2]!,
      );
      this.tmpScale.set(radiusScale, radiusScale, radiusScale);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.arcBeadMesh.setMatrixAt(i, this.tmpMat);

      // Saturated HDR electric-cyan -> turquoise -> molten-amber gradient (min channel <= 0.56, never clips white)
      const invT = 1 - t;
      const r = 0.03 + t * t * t * 3.17;
      const g = 1.75 - t * 0.6;
      const b = 2.65 * invT * invT + 0.08;
      this.tmpColor.setRGB(r, g, b);
      this.arcBeadMesh.setColorAt(i, this.tmpColor);
    }

    this.arcBeadMesh.count = count;
    this.arcBeadMesh.visible = true;
    this.arcBeadMesh.instanceMatrix.needsUpdate = true;
    if (this.arcBeadMesh.instanceColor) {
      this.arcBeadMesh.instanceColor.needsUpdate = true;
    }
  }

  /** Zero-allocation per-frame particle simulation & GPU buffer update. */
  public update(dt: number, waveTimeSec?: number): void {
    if (this.disposed) return;

    const safeDt = Number.isFinite(dt) ? Math.min(Math.max(dt, 0), 0.1) : 0;
    this.elapsedTime += safeDt;
    this.waveTime =
      typeof waveTimeSec === 'number' && Number.isFinite(waveTimeSec)
        ? waveTimeSec
        : this.elapsedTime;

    this.updateDustPool(safeDt);
    this.updateShardPool(safeDt);
    this.updateSparkPool(safeDt);
    this.updateSprayPool(safeDt);
    this.updateRingPool(safeDt);

    if (this.arcBeadCount > 0) {
      this.writeArcBeadInstances();
    }
    if (this.hasActiveHitReticle) {
      const pulse = 1.0 + 0.14 * Math.sin(this.elapsedTime * 7.5);
      this.reticleMesh.scale.set(pulse, pulse, pulse);
    }
  }

  private finalizePoolMesh(pool: ParticlePool): void {
    const count = pool.activeCount;
    if (count > 0) {
      pool.mesh.count = count;
      pool.mesh.visible = true;
      pool.mesh.instanceMatrix.needsUpdate = true;
      if (pool.mesh.instanceColor) {
        pool.mesh.instanceColor.needsUpdate = true;
      }
      pool.wasVisible = true;
    } else if (pool.wasVisible) {
      pool.mesh.count = 0;
      pool.mesh.visible = false;
      pool.wasVisible = false;
    }
  }

  private updateDustPool(dt: number): void {
    const p = this.dustPool;
    let i = 0;
    while (i < p.activeCount) {
      const age = p.age[i]! + dt;
      const life = p.life[i]!;
      if (age >= life) {
        swapRemoveSlot(p, i);
        continue;
      }
      p.age[i] = age;

      const damp = Math.exp(-p.drag[i]! * dt);
      let vx = p.vx[i]! * damp;
      let vy = (p.vy[i]! + GRAVITY * p.gravityScale[i]! * dt) * damp;
      let vz = p.vz[i]! * damp;

      if (p.mode[i] === MODE_VORTEX_INWARD) {
        vx += (p.targetX[i]! - p.px[i]!) * 4.5 * dt;
        vy += (p.targetY[i]! - p.py[i]!) * 4.5 * dt;
        vz += (p.targetZ[i]! - p.pz[i]!) * 4.5 * dt;
      }

      p.vx[i] = vx;
      p.vy[i] = vy;
      p.vz[i] = vz;
      p.px[i] = p.px[i]! + vx * dt;
      p.py[i] = p.py[i]! + vy * dt;
      p.pz[i] = p.pz[i]! + vz * dt;
      p.rx[i] = p.rx[i]! + p.avx[i]! * dt;
      p.ry[i] = p.ry[i]! + p.avy[i]! * dt;
      p.rz[i] = p.rz[i]! + p.avz[i]! * dt;

      const t = age / life;
      const grow = p.startScale[i]! + (p.endScale[i]! - p.startScale[i]!) * (1 - (1 - t) * (1 - t));
      const fadeOut = t > 0.65 ? Math.max(0.01, 1 - (t - 0.65) / 0.35) : 1.0;
      const s = grow * fadeOut;

      this.tmpPos.set(p.px[i]!, p.py[i]!, p.pz[i]!);
      this.tmpEuler.set(p.rx[i]!, p.ry[i]!, p.rz[i]!);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.tmpScale.set(s * p.sx[i]!, s * p.sy[i]!, s * p.sz[i]!);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      p.mesh.setMatrixAt(i, this.tmpMat);

      this.tmpColor.setRGB(p.cr[i]!, p.cg[i]!, p.cb[i]!);
      p.mesh.setColorAt(i, this.tmpColor);
      i++;
    }
    this.finalizePoolMesh(p);
  }

  private updateShardPool(dt: number): void {
    const p = this.shardPool;
    let i = 0;
    while (i < p.activeCount) {
      const age = p.age[i]! + dt;
      const life = p.life[i]!;
      const nextY = p.py[i]! + p.vy[i]! * dt;
      if (age >= life || nextY < SEA_LEVEL - 1.5) {
        swapRemoveSlot(p, i);
        continue;
      }
      p.age[i] = age;

      const damp = Math.exp(-p.drag[i]! * dt);
      const vx = p.vx[i]! * damp;
      const vy = p.vy[i]! + GRAVITY * p.gravityScale[i]! * dt;
      const vz = p.vz[i]! * damp;
      p.vx[i] = vx;
      p.vy[i] = vy;
      p.vz[i] = vz;

      p.px[i] = p.px[i]! + vx * dt;
      p.py[i] = p.py[i]! + vy * dt;
      p.pz[i] = p.pz[i]! + vz * dt;
      p.rx[i] = p.rx[i]! + p.avx[i]! * dt;
      p.ry[i] = p.ry[i]! + p.avy[i]! * dt;
      p.rz[i] = p.rz[i]! + p.avz[i]! * dt;

      const t = age / life;
      const s = p.startScale[i]! + (p.endScale[i]! - p.startScale[i]!) * (t * t);

      this.tmpPos.set(p.px[i]!, p.py[i]!, p.pz[i]!);
      this.tmpEuler.set(p.rx[i]!, p.ry[i]!, p.rz[i]!);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.tmpScale.set(s * p.sx[i]!, s * p.sy[i]!, s * p.sz[i]!);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      p.mesh.setMatrixAt(i, this.tmpMat);

      this.tmpColor.setRGB(p.cr[i]!, p.cg[i]!, p.cb[i]!);
      p.mesh.setColorAt(i, this.tmpColor);
      i++;
    }
    this.finalizePoolMesh(p);
  }

  private updateSparkPool(dt: number): void {
    const p = this.sparkPool;
    let i = 0;
    while (i < p.activeCount) {
      const age = p.age[i]! + dt;
      const life = p.life[i]!;
      if (age >= life) {
        swapRemoveSlot(p, i);
        continue;
      }
      p.age[i] = age;

      const damp = Math.exp(-p.drag[i]! * dt);
      let vx = p.vx[i]! * damp;
      let vy = (p.vy[i]! + GRAVITY * p.gravityScale[i]! * dt) * damp;
      let vz = p.vz[i]! * damp;

      if (p.mode[i] === MODE_VORTEX_INWARD) {
        const dx = p.targetX[i]! - p.px[i]!;
        const dy = p.targetY[i]! - p.py[i]!;
        const dz = p.targetZ[i]! - p.pz[i]!;
        const horizLen = Math.hypot(dx, dz) + 0.15;
        // Inward pull + swirling tangential acceleration
        vx += (dx * 16.0 - (dz / horizLen) * 18.0) * dt;
        vy += dy * 14.0 * dt;
        vz += (dz * 16.0 + (dx / horizLen) * 18.0) * dt;
      }

      p.vx[i] = vx;
      p.vy[i] = vy;
      p.vz[i] = vz;
      p.px[i] = p.px[i]! + vx * dt;
      p.py[i] = p.py[i]! + vy * dt;
      p.pz[i] = p.pz[i]! + vz * dt;

      const t = age / life;
      const speed = Math.hypot(vx, vy, vz);
      const streak = clamp(speed * 0.12, 0.45, 2.8);
      const baseS = (p.startScale[i]! + (p.endScale[i]! - p.startScale[i]!) * t);

      this.tmpPos.set(p.px[i]!, p.py[i]!, p.pz[i]!);
      if (speed > 1e-4) {
        this.tmpDir.set(vx / speed, vy / speed, vz / speed);
        if (this.tmpDir.z < -0.9999) {
          this.tmpQuat.set(0, 1, 0, 0);
        } else {
          this.tmpQuat.setFromUnitVectors(this.tmpUpZ, this.tmpDir);
        }
      } else {
        this.tmpQuat.identity();
      }
      this.tmpScale.set(baseS, baseS, baseS * streak);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      p.mesh.setMatrixAt(i, this.tmpMat);

      const brightness = Math.max(0.05, 1 - t * 0.85);
      this.tmpColor.setRGB(p.cr[i]! * brightness, p.cg[i]! * brightness, p.cb[i]! * brightness);
      p.mesh.setColorAt(i, this.tmpColor);
      i++;
    }
    this.finalizePoolMesh(p);
  }

  private updateSprayPool(dt: number): void {
    const p = this.sprayPool;
    let i = 0;
    while (i < p.activeCount) {
      const age = p.age[i]! + dt;
      const life = p.life[i]!;
      const nextY = p.py[i]! + p.vy[i]! * dt;
      if (age >= life || (age > 0.15 && nextY < SEA_LEVEL - 0.6)) {
        swapRemoveSlot(p, i);
        continue;
      }
      p.age[i] = age;

      const damp = Math.exp(-p.drag[i]! * dt);
      const vx = p.vx[i]! * damp;
      const vy = p.vy[i]! + GRAVITY * p.gravityScale[i]! * dt;
      const vz = p.vz[i]! * damp;
      p.vx[i] = vx;
      p.vy[i] = vy;
      p.vz[i] = vz;

      p.px[i] = p.px[i]! + vx * dt;
      p.py[i] = p.py[i]! + vy * dt;
      p.pz[i] = p.pz[i]! + vz * dt;
      p.rx[i] = p.rx[i]! + p.avx[i]! * dt;
      p.ry[i] = p.ry[i]! + p.avy[i]! * dt;
      p.rz[i] = p.rz[i]! + p.avz[i]! * dt;

      const t = age / life;
      const grow = p.startScale[i]! + (p.endScale[i]! - p.startScale[i]!) * t;
      const fade = t > 0.7 ? Math.max(0.02, 1 - (t - 0.7) / 0.3) : 1.0;
      const s = grow * fade;
      const yStretch = 1.0 + clamp(Math.abs(vy) * 0.12, 0, 1.35);

      this.tmpPos.set(p.px[i]!, p.py[i]!, p.pz[i]!);
      this.tmpEuler.set(p.rx[i]!, p.ry[i]!, p.rz[i]!);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.tmpScale.set(s, s * yStretch, s);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      p.mesh.setMatrixAt(i, this.tmpMat);

      this.tmpColor.setRGB(p.cr[i]!, p.cg[i]!, p.cb[i]!);
      p.mesh.setColorAt(i, this.tmpColor);
      i++;
    }
    this.finalizePoolMesh(p);
  }

  private updateRingPool(dt: number): void {
    const p = this.ringPool;
    let i = 0;
    while (i < p.activeCount) {
      const age = p.age[i]! + dt;
      const life = p.life[i]!;
      if (age >= life) {
        swapRemoveSlot(p, i);
        continue;
      }
      p.age[i] = age;
      p.ry[i] = p.ry[i]! + p.avy[i]! * dt;

      const t = age / life;
      const mode = p.mode[i]!;
      let ease: number;
      if (mode === MODE_VORTEX_CONTRACT) {
        // Accelerating inward contraction
        ease = t * t;
      } else {
        // Crisp ease-out cubic expansion
        const inv = 1 - t;
        ease = 1 - inv * inv * inv;
      }

      const radius = p.startScale[i]! + (p.endScale[i]! - p.startScale[i]!) * ease;
      let py = p.py[i]!;
      if (mode === MODE_WATER_FOAM) {
        py = sampleWaveHeight(p.px[i]!, p.pz[i]!, this.waveTime) + 0.16;
        p.py[i] = py;
        sampleWaveNormal(p.px[i]!, p.pz[i]!, this.waveTime, this.tmpWaveNormal);
        this.tmpNormalVec.set(this.tmpWaveNormal.x, this.tmpWaveNormal.y, this.tmpWaveNormal.z);
        this.tmpQuat.setFromUnitVectors(this.tmpUpY, this.tmpNormalVec);
        this.tmpSpinQuat.setFromAxisAngle(this.tmpUpY, p.ry[i]!);
        this.tmpQuat.multiply(this.tmpSpinQuat);
      } else {
        this.tmpEuler.set(p.rx[i]!, p.ry[i]!, p.rz[i]!);
        this.tmpQuat.setFromEuler(this.tmpEuler);
      }

      this.tmpPos.set(p.px[i]!, py, p.pz[i]!);
      this.tmpScale.set(radius, 1, radius);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      p.mesh.setMatrixAt(i, this.tmpMat);

      const invT = 1 - t;
      const fade = invT * invT;
      this.tmpColor.setRGB(p.cr[i]! * fade, p.cg[i]! * fade, p.cb[i]! * fade);
      p.mesh.setColorAt(i, this.tmpColor);
      i++;
    }
    this.finalizePoolMesh(p);
  }

  /** Clears all active particles and hides trajectory preview cleanly on stage reset. */
  public reset(): void {
    if (this.disposed) return;
    for (let i = 0; i < this.particlePools.length; i++) {
      const pool = this.particlePools[i]!;
      pool.activeCount = 0;
      pool.wasVisible = false;
      pool.mesh.count = 0;
      pool.mesh.visible = false;
    }
    this.arcBeadCount = 0;
    this.arcBeadMesh.count = 0;
    this.arcBeadMesh.visible = false;
    this.reticleMesh.visible = false;
    this.hasActiveHitReticle = false;
  }

  /**
   * Detaches Three.js onInstancedMeshDispose listeners on all 6 InstancedMeshes during
   * webglcontextlost while keeping JS Float32Array backing buffers intact.
   */
  public onContextLost(): void {
    if (this.disposed) return;
    for (let i = 0; i < this.instancedMeshes.length; i++) {
      const mesh = this.instancedMeshes[i]!;
      mesh.dispose();
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
    }
  }

  /** Marks all InstancedMesh GPU attribute buffers dirty for clean re-upload post-restore. */
  public onContextRestored(): void {
    if (this.disposed) return;
    for (let i = 0; i < this.instancedMeshes.length; i++) {
      const mesh = this.instancedMeshes[i]!;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
    }
  }

  /** Total active transient particles across all 5 particle pools. */
  public getActiveParticleCount(): number {
    let total = 0;
    for (let i = 0; i < this.particlePools.length; i++) {
      total += this.particlePools[i]!.activeCount;
    }
    return total;
  }

  /** Number of currently visible VFX meshes (0 when idle, at most 7 when all pools + aim arc active). */
  public getActiveDrawCallCount(): number {
    let count = 0;
    for (let i = 0; i < this.instancedMeshes.length; i++) {
      const mesh = this.instancedMeshes[i]!;
      if (mesh.visible && mesh.count > 0) count++;
    }
    if (this.reticleMesh.visible) count++;
    return count;
  }

  /** Idempotently removes all VFX objects from scene and disposes all InstancedMeshes, geometries, and materials. */
  public dispose(): void {
    if (this.disposed) return;
    this.reset();
    this.disposed = true;

    this.group.removeFromParent();

    for (let i = 0; i < this.instancedMeshes.length; i++) {
      this.instancedMeshes[i]!.dispose();
    }
    for (let i = 0; i < this.geometries.length; i++) {
      this.geometries[i]!.dispose();
    }
    for (let i = 0; i < this.materials.length; i++) {
      this.materials[i]!.dispose();
    }
    this.group.clear();
  }
}
