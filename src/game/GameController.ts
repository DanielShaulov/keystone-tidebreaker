import * as THREE from 'three';
import {
  COLLAPSE_CAM_TIMESCALE,
  DEFAULT_HITSTOP_SEC,
  EDGE_SAFE_MARGIN_PX,
  GRAVITY,
  MAX_DPR,
  ORDNANCE,
  TOTAL_CAMPAIGN_STAGES,
} from '../core/constants';
import type { GameLoopCallbacks } from '../core/GameLoop';
import type {
  AimScreenCoords,
  BlockSpec,
  GameDebugApi,
  GameDebugState,
  GamePhase,
  LightingMood,
  OrdnanceKind,
  PhysicsStepOutput,
  ProjectilePose,
  Quat,
  RenderStats,
  StageDefinition,
  TrajectoryPrediction,
  Vec3,
  ViewportInfo,
} from '../core/types';
import type { InputCallbacks, SlingshotAimState } from '../input/InputManager';
import {
  DEFAULT_ENDLESS_SEED,
  generateEndlessStage,
} from '../levels/EndlessGenerator';
import type { ProgressionStore } from '../levels/ProgressionStore';
import {
  CAMPAIGN_STAGES,
  computeStageFoundationRadius,
  getCampaignStage,
} from '../levels/stages';
import { MAX_LAUNCH_SPEED } from '../physics/OrdnanceSystem';
import {
  BlockBatchRenderer,
  disposeGeometryCache,
  onGeometryCacheContextLost,
  pruneGeometryCache,
} from '../render/ArchitecturalGeometry';
import type { MaterialSet } from '../render/ProceduralMaterials';
import type { HudCallbacks, HudStageSummary, HudState } from '../ui/HudManager';

export interface StageScoreBreakdown {
  stars: 1 | 2 | 3;
  score: number;
  baseScore: number;
  unusedShotsBonus: number;
  parBonus: number;
  oneShotDomino: boolean;
  cleanSweep: boolean;
  bonuses: string[];
}

export interface SceneManagerLike {
  readonly scene: THREE.Scene;
  setLightingMood(mood: LightingMood): void;
  getSunDirection(out?: THREE.Vector3): THREE.Vector3;
  setShadowFocus(targetY: number, halfExtent?: number): void;
  render(dt: number): void;
  getRenderStats(): RenderStats;
  isGpuBusy?: (urgent?: boolean) => boolean;
  isSoftwareProfileActive?: () => boolean;
  getPixelRatio?: () => number;
  resetFrameTiming?: () => void;
  dispose(): void;
}

export interface CameraRigLike {
  setFraming(targetY: number, distance: number, snap?: boolean): void;
  resetOrbit(yaw?: number, pitch?: number, snap?: boolean): void;
  orbitByDelta(dx: number, dy: number): void;
  addTrauma(amount: number): void;
  setCollapseCam(active: boolean, focusPoint?: Vec3, snap?: boolean): void;
  getLaunchOrigin(out?: THREE.Vector3): THREE.Vector3;
  getYaw?: () => number;
  getPitch?: () => number;
  update(dt: number): void;
}

export interface OceanRendererLike {
  addRipple(x: number, z: number, strength: number, timeSec: number): void;
  setLightingMood(mood: LightingMood): void;
  setFoundationRadius(radius: number): void;
  update(timeSec: number, sunDir?: THREE.Vector3): void;
  resetRipples(): void;
  dispose(): void;
}

export interface VfxSystemLike {
  emitImpact(ev: PhysicsStepOutput['impacts'][number]): void;
  emitSplash(ev: PhysicsStepOutput['splashes'][number]): void;
  emitFracture(ev: PhysicsStepOutput['fractures'][number]): void;
  emitExplosion(ev: PhysicsStepOutput['explosions'][number]): void;
  updateTrajectoryPreview(points: readonly Vec3[], hitPoint: Vec3 | null, visible: boolean): void;
  update(dt: number, waveTimeSec?: number): void;
  reset(): void;
  onContextLost(): void;
  onContextRestored(): void;
  dispose(): void;
}

export interface MaterialSetLike {
  markTexturesNeedsUpdate(): void;
  onContextLost(): void;
  dispose(): void;
}

export interface BlockBatchLike {
  readonly root: THREE.Object3D;
  updateBlockTransform(blockId: string, position: Vec3, rotation: Quat): void;
  commitUpdates(): void;
  onContextLost(): void;
  onContextRestored(): void;
  dispose(): void;
}

export interface PhysicsWorldLike {
  loadStage(stage: StageDefinition): void;
  fireOrdnance(kind: OrdnanceKind, origin: Vec3, velocity: Vec3): string;
  detonateActiveBreach(): boolean;
  hasArmedBreach(): boolean;
  predictTrajectory(
    kind: OrdnanceKind,
    origin: Vec3,
    velocity: Vec3,
    steps?: number,
  ): TrajectoryPrediction;
  step(fixedDt: number, elapsedTimeSec: number): PhysicsStepOutput;
  dispose(): void;
}

export interface AudioEngineLike {
  unlock(): boolean;
  playImpact(ev: PhysicsStepOutput['impacts'][number]): void;
  playSplash(ev: PhysicsStepOutput['splashes'][number]): void;
  playFracture(ev: PhysicsStepOutput['fractures'][number]): void;
  playLaunch(kind: OrdnanceKind): void;
  playExplosion(ev: PhysicsStepOutput['explosions'][number]): void;
  playVictory(stars: number): void;
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  handleVisibilityChange(hidden: boolean): void;
  dispose(): void;
}

export interface HudManagerLike {
  update(state: HudState): void;
  showToast(message: string, durationMs?: number): void;
  clearToast?: () => void;
  openStageSelect(): void;
  closeStageSelect(): void;
  isStageSelectOpen(): boolean;
  getBottomDockTop(): number | null;
  dispose(): void;
}

export interface InputManagerLike {
  setAimingEnabled(enabled: boolean): void;
  update(dt: number): void;
  dispose(): void;
}

export interface GameLoopLike {
  start(): void;
  stop(): void;
  dispose(): void;
  setPaused(paused: boolean): void;
  setTimeScale(scale: number): void;
  getTimeScale(): number;
  triggerHitstop(durationSec: number): void;
  getHitstopRemaining(): number;
  resetSimulationTime(): void;
}

export interface CanvasRectLike {
  getBoundingClientRect(): {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
}

export interface GameControllerDeps {
  canvas: CanvasRectLike;
  sceneManager: SceneManagerLike;
  cameraRig: CameraRigLike;
  ocean: OceanRendererLike;
  vfx: VfxSystemLike;
  materials: MaterialSetLike;
  physics: PhysicsWorldLike;
  audio: AudioEngineLike;
  progression: ProgressionStore;
  initialViewport: ViewportInfo;
  createHud: (callbacks: HudCallbacks) => HudManagerLike;
  createInput: (callbacks: InputCallbacks) => InputManagerLike;
  createGameLoop: (callbacks: GameLoopCallbacks) => GameLoopLike;
  createBlockBatch?: (blocks: readonly BlockSpec[], materials: MaterialSetLike) => BlockBatchLike;
  onGeometryCacheContextLost?: () => void;
  pruneGeometryCache?: (maxEntries?: number) => number;
  disposeGeometryCache?: () => void;
}

const ORDNANCE_SLOTS: readonly OrdnanceKind[] = ['slug', 'breach', 'resonance', 'vortex'];
const LAUNCH_MIN_POWER = 0.08;
const MAX_PROJECTILE_SLOTS = 6;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Computes 1–3 star rating, total score, and "One-Shot Domino" / "Clean Sweep" bonuses.
 */
export function computeStageScore(params: {
  collapseRatio: number;
  shotsUsed: number;
  shotBudget: number;
  parShots: number;
}): StageScoreBreakdown {
  const ratio = clamp(Number.isFinite(params.collapseRatio) ? params.collapseRatio : 0, 0, 1);
  const shotsUsed = Math.max(1, Number.isFinite(params.shotsUsed) ? Math.floor(params.shotsUsed) : 1);
  const shotBudget = Math.max(
    shotsUsed,
    Number.isFinite(params.shotBudget) ? Math.floor(params.shotBudget) : shotsUsed,
  );
  const parShots = Math.max(1, Number.isFinite(params.parShots) ? Math.floor(params.parShots) : 1);

  const stars: 1 | 2 | 3 = shotsUsed <= parShots ? 3 : shotsUsed <= parShots + 1 ? 2 : 1;
  const oneShotDomino = shotsUsed === 1;
  const cleanSweep = ratio >= 0.95;

  const baseScore = Math.round(ratio * 1000);
  const unusedShotsBonus = Math.max(0, shotBudget - shotsUsed) * 500;
  const parBonus = shotsUsed <= parShots ? 750 : 0;
  const score =
    baseScore + unusedShotsBonus + parBonus + (oneShotDomino ? 1500 : 0) + (cleanSweep ? 1000 : 0);

  const bonuses: string[] = [];
  if (oneShotDomino) bonuses.push('One-Shot Domino');
  if (cleanSweep) bonuses.push('Clean Sweep');

  return {
    stars,
    score,
    baseScore,
    unusedShotsBonus,
    parBonus,
    oneShotDomino,
    cleanSweep,
    bonuses,
  };
}

/**
 * Gravity-compensated ballistic launch velocity from slingshot drag state,
 * invariant across 360-degree camera orbit yaw.
 */
export function computeLaunchVelocity(
  kind: OrdnanceKind,
  origin: Vec3,
  stageCameraTargetY: number,
  aim: SlingshotAimState,
  out: Vec3 = { x: 0, y: 0, z: 0 },
): Vec3 {
  const spec = ORDNANCE[kind];
  const power = clamp(Number.isFinite(aim.power) ? aim.power : 0, 0, 1);
  const aimX = clamp(Number.isFinite(aim.aimX) ? aim.aimX : 0, -1, 1);
  const aimY = clamp(Number.isFinite(aim.aimY) ? aim.aimY : 0, -0.35, 1);

  const speed = clamp(
    spec.launchSpeedMin + (spec.launchSpeedMax - spec.launchSpeedMin) * power,
    spec.launchSpeedMin,
    Math.min(spec.launchSpeedMax, MAX_LAUNCH_SPEED),
  );

  // Target Story-0 load-bearing keystone core independent of portrait camera offset
  const targetY = clamp(
    (Number.isFinite(stageCameraTargetY) ? stageCameraTargetY : 6) * 0.56,
    3.6,
    3.8,
  );
  const ox = Number.isFinite(origin.x) ? origin.x : 0;
  const oy = Number.isFinite(origin.y) ? origin.y : 6;
  const oz = Number.isFinite(origin.z) ? origin.z : 24;

  const dx = -ox;
  const dy = targetY - oy;
  const dz = -oz;
  const horizDist = Math.max(2.0, Math.hypot(dx, dz));
  const baseDirX = dx / horizDist;
  const baseDirZ = dz / horizDist;

  // 2-iteration gravity-compensated ballistic solution so neutral pulls strike the Story-0 core
  const gEff = Math.abs(GRAVITY) * spec.gravityScale;
  let basePitch = Math.atan2(dy, horizDist);
  for (let iter = 0; iter < 2; iter++) {
    const cosP = Math.max(0.25, Math.cos(basePitch));
    const tFlight = clamp(horizDist / Math.max(speed * cosP, 6.0), 0.2, 2.6);
    const baseVy = (dy + 0.5 * gEff * tFlight * tFlight) / tFlight;
    basePitch = clamp(Math.atan2(baseVy, horizDist / tFlight), -0.78, 0.92);
  }

  // Player slingshot steering: aimX rotates yaw (±27.5°);
  // gentle upward elevation gain above aimY=0.65 prevents strong downward power pulls from overshooting
  // Story-0 keystones, while full downward gain keeps low sea-level keystones (S05, S10) easily reachable.
  const yawOffset = aimX * 0.48;
  const aimDelta = aimY - 0.65;
  const elevGain = aimDelta < 0 ? 0.28 : 0.08;
  const pitch = clamp(basePitch + aimDelta * elevGain, -0.78, 0.92);

  const cosYaw = Math.cos(yawOffset);
  const sinYaw = Math.sin(yawOffset);
  // Rotate forward vector around +Y: positive aimX (pull left) steers camera-right
  const dirX = baseDirX * cosYaw - baseDirZ * sinYaw;
  const dirZ = baseDirX * sinYaw + baseDirZ * cosYaw;

  const cosPitch = Math.cos(pitch);
  out.x = dirX * cosPitch * speed;
  out.y = Math.sin(pitch) * speed;
  out.z = dirZ * cosPitch * speed;
  return out;
}

export function computeShadowHalfExtent(blocks: readonly BlockSpec[]): number {
  let maxRadius = 16;
  for (const block of blocks) {
    const r = Math.hypot(
      Math.abs(block.position.x) + block.size.x * 0.5,
      Math.abs(block.position.z) + block.size.z * 0.5,
    );
    const h = block.position.y + block.size.y * 0.5;
    if (r + 4 > maxRadius) maxRadius = r + 4;
    if (h + 2 > maxRadius) maxRadius = h + 2;
  }
  return clamp(maxRadius, 16, 30);
}

/**
 * Computes deterministic, unobstructed slingshot touch origin guaranteed to sit:
 * - inside InputManager's lower slingshot zone (>= 0.62 * height),
 * - strictly above the bottom ordnance dock (when visible),
 * - >= 24px inset from horizontal edges.
 */
export function computeSafeAimScreenCoords(
  canvasRect: { left: number; top: number; right: number; bottom: number; width: number; height: number },
  bottomDockTopPx: number | null,
): AimScreenCoords {
  const width = Math.max(1, canvasRect.width);
  const height = Math.max(1, canvasRect.height);
  const zoneTop = canvasRect.top + height * 0.62 + 8;
  const safeBottom = canvasRect.bottom - EDGE_SAFE_MARGIN_PX;
  const dockLimit =
    bottomDockTopPx !== null && Number.isFinite(bottomDockTopPx)
      ? bottomDockTopPx - 18
      : safeBottom;
  const zoneBottom = Math.min(safeBottom, dockLimit);

  const minX = canvasRect.left + EDGE_SAFE_MARGIN_PX + 12;
  const maxX = Math.max(minX, canvasRect.right - EDGE_SAFE_MARGIN_PX - 12);
  const slingshotOriginX = Math.round(clamp(canvasRect.left + width * 0.5, minX, maxX));

  const slingshotOriginY =
    zoneBottom >= zoneTop
      ? Math.round(zoneTop + (zoneBottom - zoneTop) * 0.35)
      : Math.round(clamp(dockLimit, canvasRect.top + height * 0.62 + 2, canvasRect.bottom - 12));

  return { slingshotOriginX, slingshotOriginY };
}

interface ProjectileSlot {
  active: boolean;
  id: string;
  kind: OrdnanceKind;
  armed: boolean;
  fuseRemaining: number;
  prevPos: THREE.Vector3;
  currPos: THREE.Vector3;
  prevRot: THREE.Quaternion;
  currRot: THREE.Quaternion;
  mesh: THREE.Mesh;
}

/**
 * Zero-GC pooled 4-ordnance projectile visual renderer (0 draw calls when idle).
 */
class ProjectileRenderer {
  public readonly root = new THREE.Group();
  private readonly geometries: Record<OrdnanceKind, THREE.BufferGeometry>;
  private readonly materials: Record<OrdnanceKind, THREE.MeshStandardMaterial>;
  private readonly slots: ProjectileSlot[] = [];
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpRot = new THREE.Quaternion();
  private disposed = false;

  constructor(scene: THREE.Scene) {
    this.root.name = 'ProjectilePool';

    this.geometries = {
      slug: new THREE.IcosahedronGeometry(ORDNANCE.slug.radius, 1),
      breach: new THREE.OctahedronGeometry(ORDNANCE.breach.radius * 1.15, 0),
      resonance: new THREE.IcosahedronGeometry(ORDNANCE.resonance.radius, 2),
      vortex: new THREE.IcosahedronGeometry(ORDNANCE.vortex.radius, 1),
    };

    this.materials = {
      slug: new THREE.MeshStandardMaterial({
        color: 0x3b434d,
        metalness: 0.92,
        roughness: 0.22,
        emissive: new THREE.Color(0xff9a3c),
        emissiveIntensity: 0.95,
      }),
      breach: new THREE.MeshStandardMaterial({
        color: 0x2d343c,
        metalness: 0.78,
        roughness: 0.35,
        emissive: new THREE.Color(0xff3b2f),
        emissiveIntensity: 1.6,
      }),
      resonance: new THREE.MeshStandardMaterial({
        color: 0xe6b85c,
        metalness: 0.94,
        roughness: 0.14,
        emissive: new THREE.Color(0xffd266),
        emissiveIntensity: 1.15,
      }),
      vortex: new THREE.MeshStandardMaterial({
        color: 0x1a2a44,
        metalness: 0.5,
        roughness: 0.15,
        emissive: new THREE.Color(0x38d8ff),
        emissiveIntensity: 2.2,
      }),
    };

    for (let i = 0; i < MAX_PROJECTILE_SLOTS; i++) {
      const mesh = new THREE.Mesh(this.geometries.slug, this.materials.slug);
      mesh.visible = false;
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      this.root.add(mesh);
      this.slots.push({
        active: false,
        id: '',
        kind: 'slug',
        armed: false,
        fuseRemaining: 0,
        prevPos: new THREE.Vector3(),
        currPos: new THREE.Vector3(),
        prevRot: new THREE.Quaternion(),
        currRot: new THREE.Quaternion(),
        mesh,
      });
    }

    scene.add(this.root);
  }

  public syncFixedStep(poses: readonly ProjectilePose[]): void {
    if (this.disposed) {
      return;
    }

    // Mark unmatched slots inactive
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i]!;
      if (!slot.active) continue;
      let stillPresent = false;
      for (let j = 0; j < poses.length; j++) {
        if (poses[j]!.id === slot.id) {
          stillPresent = true;
          break;
        }
      }
      if (!stillPresent) {
        slot.active = false;
        slot.id = '';
        slot.mesh.visible = false;
      }
    }

    // Match or allocate slots for active projectiles
    for (let j = 0; j < poses.length; j++) {
      const pose = poses[j]!;
      let slot: ProjectileSlot | null = null;
      let isNew = false;

      for (let i = 0; i < this.slots.length; i++) {
        if (this.slots[i]!.active && this.slots[i]!.id === pose.id) {
          slot = this.slots[i]!;
          break;
        }
      }
      if (!slot) {
        for (let i = 0; i < this.slots.length; i++) {
          if (!this.slots[i]!.active) {
            slot = this.slots[i]!;
            isNew = true;
            break;
          }
        }
      }
      if (!slot) {
        continue;
      }

      if (isNew) {
        slot.active = true;
        slot.id = pose.id;
        slot.kind = pose.kind;
        slot.mesh.geometry = this.geometries[pose.kind];
        slot.mesh.material = this.materials[pose.kind];
        slot.prevPos.set(pose.position.x, pose.position.y, pose.position.z);
        slot.currPos.set(pose.position.x, pose.position.y, pose.position.z);
        slot.prevRot.set(pose.rotation.x, pose.rotation.y, pose.rotation.z, pose.rotation.w);
        slot.currRot.set(pose.rotation.x, pose.rotation.y, pose.rotation.z, pose.rotation.w);
        slot.mesh.visible = true;
      } else {
        slot.prevPos.copy(slot.currPos);
        slot.prevRot.copy(slot.currRot);
        slot.currPos.set(pose.position.x, pose.position.y, pose.position.z);
        slot.currRot.set(pose.rotation.x, pose.rotation.y, pose.rotation.z, pose.rotation.w);
      }

      slot.armed = pose.armed;
      slot.fuseRemaining = pose.fuseRemaining;
    }
  }

  public render(alpha: number, timeSec: number): void {
    if (this.disposed) {
      return;
    }
    const t = clamp(alpha, 0, 1);
    let breachPulse = 1.6;

    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i]!;
      if (!slot.active) continue;

      this.tmpPos.lerpVectors(slot.prevPos, slot.currPos, t);
      this.tmpRot.slerpQuaternions(slot.prevRot, slot.currRot, t);
      slot.mesh.position.copy(this.tmpPos);
      slot.mesh.quaternion.copy(this.tmpRot);

      if (slot.kind === 'breach' && slot.armed) {
        const fuseRatio = clamp(slot.fuseRemaining / Math.max(0.1, ORDNANCE.breach.fuseTime), 0, 1);
        const pulseRate = 6 + 14 * (1 - fuseRatio);
        breachPulse = 1.4 + 2.2 * Math.abs(Math.sin(timeSec * pulseRate));
        slot.mesh.scale.setScalar(1 + 0.1 * Math.abs(Math.sin(timeSec * pulseRate)));
      } else if (slot.kind === 'vortex' && slot.armed) {
        const s = 1 + 0.22 * Math.sin(timeSec * 18);
        slot.mesh.scale.setScalar(s);
      } else {
        slot.mesh.scale.setScalar(1);
      }
    }

    this.materials.breach.emissiveIntensity = breachPulse;
  }

  public reset(): void {
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i]!;
      slot.active = false;
      slot.id = '';
      slot.armed = false;
      slot.fuseRemaining = 0;
      slot.mesh.visible = false;
      slot.mesh.scale.setScalar(1);
    }
  }

  public onContextLost(): void {
    for (const kind of ORDNANCE_SLOTS) {
      this.geometries[kind].dispose();
      this.materials[kind].dispose();
    }
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.reset();
    this.root.removeFromParent();
    for (const kind of ORDNANCE_SLOTS) {
      this.geometries[kind].dispose();
      this.materials[kind].dispose();
    }
  }
}

export class GameController {
  private readonly canvas: CanvasRectLike;
  private readonly sceneManager: SceneManagerLike;
  private readonly cameraRig: CameraRigLike;
  private readonly ocean: OceanRendererLike;
  private readonly vfx: VfxSystemLike;
  private readonly materials: MaterialSetLike;
  private readonly physics: PhysicsWorldLike;
  private readonly audio: AudioEngineLike;
  private readonly progression: ProgressionStore;
  private readonly hud: HudManagerLike;
  private readonly input: InputManagerLike;
  private readonly gameLoop: GameLoopLike;
  private readonly createBlockBatchFn: (
    blocks: readonly BlockSpec[],
    materials: MaterialSetLike,
  ) => BlockBatchLike;
  private readonly onGeometryCacheContextLostFn: () => void;
  private readonly pruneGeometryCacheFn: (maxEntries?: number) => number;
  private readonly disposeGeometryCacheFn: () => void;
  private readonly projectileRenderer: ProjectileRenderer;

  private activeBlockBatch: BlockBatchLike | null = null;
  private currentStage: StageDefinition;
  private phase: GamePhase = 'title';
  private stageIndex = 0;
  private isEndless = false;
  private endlessRawSeed = DEFAULT_ENDLESS_SEED;
  private endlessSeed = DEFAULT_ENDLESS_SEED;
  private endlessWave = 1;

  private shotsRemaining = 0;
  private shotsUsed = 0;
  private selectedOrdnance: OrdnanceKind = 'slug';
  private collapseRatio = 0;
  private activeBodiesCount = 0;
  private allSettled = true;
  private stars = 0;
  private score = 0;
  private bonuses: string[] = [];
  private viewport: ViewportInfo;

  // Cached progression summary & reusable mutable HUD scratch (0 allocations/tick in hot loop)
  private cachedHudStages: HudStageSummary[] = [];
  private cachedEndlessBestScore = 0;
  private readonly hudStateScratch: HudState;
  private lastPushedCollapsePct = -1;
  private lastPushedScore = -1;
  private lastPushedArmedBreach = false;
  private lastPushedCollapseCam = false;

  // Flat typed zero-GC interpolation buffers
  private blockIds: string[] = [];
  private blockIsStatic = new Uint8Array(0);
  private blockIdToIndex = new Map<string, number>();
  private prevBlockPos = new Float32Array(0);
  private currBlockPos = new Float32Array(0);
  private prevBlockRot = new Float32Array(0);
  private currBlockRot = new Float32Array(0);

  // Scratch math objects (zero hot-loop GC)
  private readonly tmpVec3: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly tmpOriginVec3: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly tmpCollapseFocus: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly tmpQuatOut: Quat = { x: 0, y: 0, z: 0, w: 1 };
  private readonly tmpQuatA = new THREE.Quaternion();
  private readonly tmpQuatB = new THREE.Quaternion();
  private readonly tmpQuatRes = new THREE.Quaternion();
  private readonly tmpLaunchOrigin = new THREE.Vector3();
  private readonly tmpLaunchVel: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly tmpSunDir = new THREE.Vector3();

  // Collapse Cam, hitstop & settling state
  private readonly fractureTimestamps: number[] = [];
  private prevCollapseWindowRatio = 0;
  private collapseCamRemainingSec = 0;
  private collapseCamCooldownSec = 0;
  private collapseCamActive = false;
  private hitstopCooldownSec = 0;
  private shotSimElapsedSec = 0;
  private shotFrameElapsedSec = 0;
  private shotWallStartMs: number | null = null;
  private wallPauseStartMs: number | null = null;
  private pausedWallAccumMs = 0;
  private visibilityPaused = false;
  private contextLostPaused = false;
  private lastCollapseAdvanceSec = 0;
  private hasActiveAboveWaterMotion = false;
  private victoryGraceSec = -1;
  private victoryGraceStartWallMs: number | null = null;
  private activeProjectileCount = 0;
  private renderSimTime = 0;
  private latestAimState: SlingshotAimState | null = null;
  private aimPreviewVisible = false;
  private renderDirty = false;
  private orbitRenderUrgentSec = 0;
  private lastRenderedYaw = Number.NaN;
  private lastRenderedPitch = Number.NaN;
  private hasRenderedInitialFrame = false;
  private disposed = false;

  constructor(deps: GameControllerDeps) {
    this.canvas = deps.canvas;
    this.sceneManager = deps.sceneManager;
    this.cameraRig = deps.cameraRig;
    this.ocean = deps.ocean;
    this.vfx = deps.vfx;
    this.materials = deps.materials;
    this.physics = deps.physics;
    this.audio = deps.audio;
    this.progression = deps.progression;
    this.viewport = { ...deps.initialViewport };

    this.createBlockBatchFn =
      deps.createBlockBatch ??
      ((blocks, mats) => new BlockBatchRenderer(blocks, mats as MaterialSet));
    this.onGeometryCacheContextLostFn =
      deps.onGeometryCacheContextLost ?? onGeometryCacheContextLost;
    this.pruneGeometryCacheFn = deps.pruneGeometryCache ?? pruneGeometryCache;
    this.disposeGeometryCacheFn = deps.disposeGeometryCache ?? disposeGeometryCache;

    this.projectileRenderer = new ProjectileRenderer(this.sceneManager.scene);

    // Sync initial persisted mute state
    this.audio.setMuted(this.progression.getMuted());

    // Build HUD, InputManager & GameLoop
    this.hud = deps.createHud({
      onUserGesture: () => {
        this.audio.unlock();
      },
      onPlay: () => {
        this.startGame();
      },
      onReset: () => {
        this.resetStage();
      },
      onToggleMute: () => {
        this.toggleMute();
      },
      onSelectOrdnance: (kind) => {
        this.selectOrdnance(kind);
      },
      onDetonate: () => {
        this.detonateBreach();
      },
      onSelectStage: (idx) => {
        this.loadCampaignStage(idx, 'aiming');
      },
      onSelectEndless: () => {
        this.loadEndlessStage(DEFAULT_ENDLESS_SEED, 1, 'aiming');
      },
      onNextStage: () => {
        this.nextStage();
      },
      onReplay: () => {
        this.retryStage();
      },
      onRetry: () => {
        this.retryStage();
      },
      onModalToggle: (open) => {
        if (open) {
          this.cancelAimPreview();
          this.input.setAimingEnabled(false);
        } else {
          this.input.setAimingEnabled(this.canAimNow());
        }
      },
    });

    this.input = deps.createInput({
      onUserGesture: () => {
        this.audio.unlock();
      },
      onOrbitDelta: (dx, dy) => {
        if (this.hud.isStageSelectOpen()) {
          return;
        }
        this.cameraRig.orbitByDelta(dx, dy);
        this.renderDirty = true;
        this.orbitRenderUrgentSec = 0.35;
      },
      onOrbitEnd: () => {
        if (this.hud.isStageSelectOpen()) {
          return;
        }
        this.renderDirty = true;
        this.orbitRenderUrgentSec = 0.35;
        if (this.canRenderNow() && this.sceneManager.isSoftwareProfileActive?.()) {
          this.cameraRig.update(0.1);
          this.cameraRig.update(0.1);
          this.sceneManager.render(0);
          this.renderDirty = false;
          this.syncLastRenderedCameraPose();
        }
      },
      onAimStart: (aim) => {
        this.handleAimUpdate(aim);
      },
      onAimMove: (aim) => {
        this.handleAimUpdate(aim);
      },
      onAimCancel: () => {
        this.cancelAimPreview();
      },
      onLaunch: (aim) => {
        this.handleSlingshotLaunch(aim);
      },
      onTap: () => {
        if (this.phase === 'simulating' && this.physics.hasArmedBreach()) {
          this.detonateBreach();
        }
      },
      onSelectOrdnanceSlot: (slotIndex) => {
        if (
          this.hud.isStageSelectOpen() ||
          (this.phase !== 'aiming' && this.phase !== 'simulating')
        ) {
          return;
        }
        const kind = ORDNANCE_SLOTS[slotIndex];
        if (kind) {
          this.selectOrdnance(kind);
        }
      },
      onActionKey: () => {
        if (this.hud.isStageSelectOpen()) {
          return;
        }
        if (this.phase === 'title') {
          this.startGame();
        } else {
          this.detonateBreach();
        }
      },
      onResetKey: () => {
        if (this.phase !== 'title' && !this.hud.isStageSelectOpen()) {
          this.resetStage();
        }
      },
      onMuteKey: () => {
        this.toggleMute();
      },
      onEscapeKey: () => {
        if (this.hud.isStageSelectOpen()) {
          this.hud.closeStageSelect();
        }
      },
    });

    this.gameLoop = deps.createGameLoop({
      onFixedStep: (fixedDt, simTime) => this.handleFixedStep(fixedDt, simTime),
      onRender: (alpha, frameDt, renderSimTime) => this.handleRender(alpha, frameDt, renderSimTime),
      onVisibilityChange: (hidden) => {
        this.visibilityPaused = hidden;
        if (hidden) {
          this.beginWallPause();
          this.cancelAimPreview();
          this.input.setAimingEnabled(false);
        } else {
          this.endWallPause();
          this.sceneManager.resetFrameTiming?.();
          if (this.canAimNow()) {
            this.input.setAimingEnabled(true);
          }
          if (this.renderDirty && this.canRenderNow()) {
            this.cameraRig.update(0);
            this.sceneManager.render(0);
            this.renderDirty = false;
            this.syncLastRenderedCameraPose();
          }
        }
        this.audio.handleVisibilityChange(hidden);
      },
    });

    this.currentStage = getCampaignStage(0);
    this.refreshProgressionCache();
    this.hudStateScratch = {
      phase: 'title',
      stageIndex: 0,
      stageName: this.currentStage.name,
      stageSubtitle: this.currentStage.subtitle,
      totalStages: TOTAL_CAMPAIGN_STAGES,
      isEndless: false,
      endlessSeed: DEFAULT_ENDLESS_SEED,
      shotsRemaining: this.currentStage.shotBudget,
      shotsUsed: 0,
      parShots: this.currentStage.parShots,
      selectedOrdnance: 'slug',
      allowedOrdnance: this.currentStage.allowedOrdnance,
      collapseRatio: 0,
      collapseThreshold: this.currentStage.collapseThreshold,
      stars: 0,
      score: 0,
      bonuses: this.bonuses,
      muted: this.audio.isMuted(),
      hasArmedBreach: false,
      collapseCamActive: false,
      stages: this.cachedHudStages,
      endlessBestScore: this.cachedEndlessBestScore,
    };

    // Boot directly onto Stage 1 live coastal monument in 'title' showcase phase
    this.loadStageInternal(this.currentStage, {
      stageIndex: 0,
      isEndless: false,
      endlessRawSeed: DEFAULT_ENDLESS_SEED,
      endlessSeed: DEFAULT_ENDLESS_SEED,
      endlessWave: 1,
      nextPhase: 'title',
    });
  }

  public start(): void {
    if (!this.disposed) {
      this.gameLoop.start();
    }
  }

  public renderInitialFrame(): void {
    if (this.disposed) {
      return;
    }
    this.hasRenderedInitialFrame = true;
    this.cameraRig.update(0);
    this.ocean.update(0, this.sceneManager.getSunDirection(this.tmpSunDir));
    this.vfx.update(0, 0);
    this.sceneManager.render(0);
    this.renderDirty = false;
    this.syncLastRenderedCameraPose();
  }

  public setViewport(viewport: ViewportInfo): void {
    const nextWidth = Math.max(1, Math.round(viewport.width));
    const nextHeight = Math.max(1, Math.round(viewport.height));
    const nextDpr = clamp(viewport.dpr, 0.5, MAX_DPR);
    const changed =
      nextWidth !== this.viewport.width ||
      nextHeight !== this.viewport.height ||
      Math.abs(nextDpr - this.viewport.dpr) > 1e-4;
    this.viewport = {
      width: nextWidth,
      height: nextHeight,
      dpr: nextDpr,
    };
    if (changed) {
      // SceneManager.resize() clears the WebGL drawing buffer via composer.setSize();
      // flush immediately when active so a cleared backbuffer is never left blank behind
      // a stale pre-resize software-WebGL GPU fence, or stay dirty until resume if paused.
      this.renderDirty = true;
      if (this.canRenderNow()) {
        this.cameraRig.update(0);
        this.sceneManager.render(0);
        this.renderDirty = false;
        this.syncLastRenderedCameraPose();
      }
    }
  }

  public startGame(): void {
    if (this.disposed || this.phase !== 'title') {
      return;
    }
    this.audio.unlock();
    this.phase = 'aiming';
    this.cameraRig.setCollapseCam(false, undefined, true);
    this.cameraRig.resetOrbit(0.42, 0.28, true);
    this.renderDirty = true;
    this.input.setAimingEnabled(this.canAimNow());
    this.pushHudState();
    if (this.canRenderNow()) {
      this.cameraRig.update(0);
      this.sceneManager.render(0);
      this.renderDirty = false;
      this.syncLastRenderedCameraPose();
    }
  }

  public loadCampaignStage(index: number, nextPhase: GamePhase = 'aiming'): void {
    if (this.disposed) {
      return;
    }
    const clampedIdx = Number.isFinite(index)
      ? clamp(Math.floor(index), 0, TOTAL_CAMPAIGN_STAGES - 1)
      : 0;
    const stage = getCampaignStage(clampedIdx);
    this.loadStageInternal(stage, {
      stageIndex: clampedIdx,
      isEndless: false,
      endlessRawSeed: this.endlessRawSeed,
      endlessSeed: this.endlessSeed,
      endlessWave: 1,
      nextPhase,
    });
  }

  public loadEndlessStage(
    seed?: number,
    wave = 1,
    nextPhase: GamePhase = 'aiming',
  ): void {
    if (this.disposed) {
      return;
    }
    const rawSeed =
      seed !== undefined && Number.isFinite(seed)
        ? Object.is(seed, -0)
          ? 0
          : seed
        : DEFAULT_ENDLESS_SEED;
    const safeWave = Number.isFinite(wave) ? Math.max(1, Math.floor(wave)) : 1;
    const stage = generateEndlessStage(rawSeed, safeWave);
    this.loadStageInternal(stage, {
      stageIndex: safeWave - 1,
      isEndless: true,
      endlessRawSeed: rawSeed,
      endlessSeed: stage.seed,
      endlessWave: safeWave,
      nextPhase,
    });
  }

  public resetStage(): void {
    if (this.disposed) {
      return;
    }
    if (this.isEndless) {
      this.loadEndlessStage(this.endlessRawSeed, this.endlessWave, 'aiming');
    } else {
      this.loadCampaignStage(this.stageIndex, 'aiming');
    }
  }

  public retryStage(): void {
    this.resetStage();
  }

  public nextStage(): void {
    if (this.disposed || this.phase !== 'victory') {
      return;
    }
    if (this.isEndless) {
      this.loadEndlessStage(this.endlessRawSeed + 1, this.endlessWave + 1, 'aiming');
      return;
    }
    if (this.stageIndex >= TOTAL_CAMPAIGN_STAGES - 1) {
      this.loadEndlessStage(DEFAULT_ENDLESS_SEED, 1, 'aiming');
    } else {
      this.loadCampaignStage(this.stageIndex + 1, 'aiming');
    }
  }

  public selectOrdnance(kind: OrdnanceKind): boolean {
    if (this.disposed) {
      return false;
    }
    if (!this.currentStage.allowedOrdnance.includes(kind)) {
      return false;
    }
    if (this.selectedOrdnance === kind) {
      return true;
    }
    this.selectedOrdnance = kind;
    if (this.latestAimState && this.phase === 'aiming') {
      this.handleAimUpdate(this.latestAimState);
    }
    this.pushHudState();
    return true;
  }

  public detonateBreach(): boolean {
    if (
      this.disposed ||
      this.contextLostPaused ||
      this.visibilityPaused ||
      this.phase !== 'simulating'
    ) {
      return false;
    }
    const detonated = this.physics.detonateActiveBreach();
    if (detonated) {
      this.pushHudState();
    }
    return detonated;
  }

  public toggleMute(): boolean {
    if (this.disposed) {
      return this.audio.isMuted();
    }
    this.audio.unlock();
    const nextMuted = !this.audio.isMuted();
    this.audio.setMuted(nextMuted);
    this.progression.setMuted(nextMuted);
    this.pushHudState();
    return nextMuted;
  }

  public handleContextLost(): void {
    if (this.disposed) {
      return;
    }
    this.contextLostPaused = true;
    this.beginWallPause();
    this.cancelAimPreview();
    this.input.setAimingEnabled(false);
    this.gameLoop.setPaused(true);
    this.materials.onContextLost();
    this.onGeometryCacheContextLostFn();
    this.activeBlockBatch?.onContextLost();
    this.vfx.onContextLost();
    this.projectileRenderer.onContextLost();
  }

  public handleContextRestored(): void {
    if (this.disposed) {
      return;
    }
    this.contextLostPaused = false;
    this.endWallPause();
    this.materials.markTexturesNeedsUpdate();
    this.activeBlockBatch?.onContextRestored();
    this.vfx.onContextRestored();
    this.gameLoop.setPaused(false);
    if (this.canAimNow()) {
      this.input.setAimingEnabled(true);
    }
    this.renderDirty = true;
    if (!this.visibilityPaused) {
      this.cameraRig.update(0);
      this.sceneManager.render(0);
      this.renderDirty = false;
      this.syncLastRenderedCameraPose();
    }
    this.hud.showToast('Graphics Restored', 1800);
  }

  public getDebugState(): GameDebugState {
    const renderStats = this.sceneManager.getRenderStats();
    const liveDpr = this.sceneManager.getPixelRatio?.() ?? this.viewport.dpr;
    return {
      phase: this.phase,
      stageIndex: this.stageIndex,
      stageName: this.currentStage.name,
      totalStages: TOTAL_CAMPAIGN_STAGES,
      isEndless: this.isEndless,
      shotsRemaining: this.shotsRemaining,
      shotsUsed: this.shotsUsed,
      parShots: this.currentStage.parShots,
      selectedOrdnance: this.selectedOrdnance,
      collapseRatio: this.collapseRatio,
      collapseThreshold: this.currentStage.collapseThreshold,
      stars: this.stars,
      score: this.score,
      muted: this.audio.isMuted(),
      drawCalls: renderStats.drawCalls,
      triangles: renderStats.triangles,
      isWebGL2: renderStats.isWebGL2,
      activeBodiesCount: this.activeBodiesCount,
      allSettled: this.allSettled,
      hasArmedBreach: this.physics.hasArmedBreach(),
      viewport: {
        width: this.viewport.width,
        height: this.viewport.height,
        dpr: liveDpr,
      },
    };
  }

  public getAimScreenCoords(): AimScreenCoords {
    const rect = this.canvas.getBoundingClientRect();
    const safeRect =
      rect && rect.width > 0 && rect.height > 0
        ? rect
        : {
            left: 0,
            top: 0,
            right: this.viewport.width,
            bottom: this.viewport.height,
            width: this.viewport.width,
            height: this.viewport.height,
          };
    return computeSafeAimScreenCoords(safeRect, this.hud.getBottomDockTop());
  }

  public getDebugApi(): GameDebugApi {
    return {
      getState: () => this.getDebugState(),
      loadStage: (indexOrEndless: number | 'endless', seed?: number) => {
        if (this.hud.isStageSelectOpen()) {
          this.hud.closeStageSelect();
        }
        if (indexOrEndless === 'endless') {
          this.loadEndlessStage(seed, 1, 'aiming');
        } else {
          this.loadCampaignStage(indexOrEndless, 'aiming');
        }
      },
      selectOrdnance: (kind: OrdnanceKind) => {
        this.selectOrdnance(kind);
      },
      getAimScreenCoords: () => this.getAimScreenCoords(),
    };
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.gameLoop.dispose();
    this.input.dispose();
    this.hud.dispose();
    this.audio.dispose();
    this.physics.dispose();
    this.projectileRenderer.dispose();
    this.activeBlockBatch?.dispose();
    this.activeBlockBatch = null;
    this.vfx.dispose();
    this.ocean.dispose();
    this.disposeGeometryCacheFn();
    this.materials.dispose();
    this.sceneManager.dispose();
  }

  private loadStageInternal(
    stage: StageDefinition,
    meta: {
      stageIndex: number;
      isEndless: boolean;
      endlessRawSeed: number;
      endlessSeed: number;
      endlessWave: number;
      nextPhase: GamePhase;
    },
  ): void {
    this.currentStage = stage;
    this.stageIndex = meta.stageIndex;
    this.isEndless = meta.isEndless;
    this.endlessRawSeed = meta.endlessRawSeed;
    this.endlessSeed = meta.endlessSeed;
    this.endlessWave = meta.endlessWave;
    this.phase = meta.nextPhase;

    this.shotsRemaining = stage.shotBudget;
    this.shotsUsed = 0;
    this.selectedOrdnance = stage.allowedOrdnance[0] ?? 'slug';
    this.collapseRatio = 0;
    this.activeBodiesCount = 0;
    this.allSettled = true;
    this.stars = 0;
    this.score = 0;
    this.bonuses = [];

    this.fractureTimestamps.length = 0;
    this.prevCollapseWindowRatio = 0;
    this.collapseCamRemainingSec = 0;
    this.collapseCamCooldownSec = 0;
    this.collapseCamActive = false;
    this.hitstopCooldownSec = 0;
    this.shotSimElapsedSec = 0;
    this.shotFrameElapsedSec = 0;
    this.shotWallStartMs = null;
    this.lastCollapseAdvanceSec = 0;
    this.hasActiveAboveWaterMotion = false;
    this.victoryGraceSec = -1;
    this.victoryGraceStartWallMs = null;
    this.activeProjectileCount = 0;
    this.renderSimTime = 0;
    this.latestAimState = null;
    this.aimPreviewVisible = false;
    this.renderDirty = true;
    this.orbitRenderUrgentSec = 0;

    // Exact M3 §3 stage-switch cleanup sequence
    this.hud.clearToast?.();
    this.vfx.reset();
    this.ocean.resetRipples();
    this.projectileRenderer.reset();
    this.activeBlockBatch?.dispose();
    this.activeBlockBatch = null;
    this.pruneGeometryCacheFn(200);

    this.physics.loadStage(stage);
    this.activeBlockBatch = this.createBlockBatchFn(stage.blocks, this.materials);
    this.sceneManager.scene.add(this.activeBlockBatch.root);
    this.initPoseBuffers(stage.blocks);

    this.sceneManager.setLightingMood(stage.lightingMood);
    this.ocean.setLightingMood(stage.lightingMood);
    this.ocean.setFoundationRadius(computeStageFoundationRadius(stage));
    this.sceneManager.setShadowFocus(stage.cameraTargetY, computeShadowHalfExtent(stage.blocks));

    this.cameraRig.setCollapseCam(false, undefined, true);
    this.cameraRig.setFraming(stage.cameraTargetY, stage.cameraDistance, true);
    this.cameraRig.resetOrbit(0.42, 0.28, true);

    this.gameLoop.setTimeScale(1.0);
    this.gameLoop.resetSimulationTime();

    // Always disable first so Reset / debug.loadStage mid-slingshot-drag cleanly cancels & releases capture
    this.input.setAimingEnabled(false);
    if (this.canAimNow()) {
      this.input.setAimingEnabled(true);
    }
    this.pushHudState();

    // Flush the freshly loaded stage frame immediately after boot so Reset and stage switches
    // never display a stale pre-reset canvas behind software-renderer GPU fences.
    if (this.canRenderNow()) {
      this.cameraRig.update(0);
      this.ocean.update(0, this.sceneManager.getSunDirection(this.tmpSunDir));
      this.vfx.update(0, 0);
      this.sceneManager.render(0);
      this.renderDirty = false;
      this.syncLastRenderedCameraPose();
    }
  }

  private initPoseBuffers(blocks: readonly BlockSpec[]): void {
    const n = blocks.length;
    this.blockIds = new Array(n);
    this.blockIsStatic = new Uint8Array(n);
    this.blockIdToIndex.clear();
    this.prevBlockPos = new Float32Array(n * 3);
    this.currBlockPos = new Float32Array(n * 3);
    this.prevBlockRot = new Float32Array(n * 4);
    this.currBlockRot = new Float32Array(n * 4);

    for (let i = 0; i < n; i++) {
      const b = blocks[i]!;
      this.blockIds[i] = b.id;
      this.blockIsStatic[i] = b.isStaticFoundation ? 1 : 0;
      this.blockIdToIndex.set(b.id, i);

      const p3 = i * 3;
      this.prevBlockPos[p3] = b.position.x;
      this.prevBlockPos[p3 + 1] = b.position.y;
      this.prevBlockPos[p3 + 2] = b.position.z;
      this.currBlockPos[p3] = b.position.x;
      this.currBlockPos[p3 + 1] = b.position.y;
      this.currBlockPos[p3 + 2] = b.position.z;

      const halfY = (b.rotationY ?? 0) * 0.5;
      const qy = Math.sin(halfY);
      const qw = Math.cos(halfY);
      const p4 = i * 4;
      this.prevBlockRot[p4] = 0;
      this.prevBlockRot[p4 + 1] = qy;
      this.prevBlockRot[p4 + 2] = 0;
      this.prevBlockRot[p4 + 3] = qw;
      this.currBlockRot[p4] = 0;
      this.currBlockRot[p4 + 1] = qy;
      this.currBlockRot[p4 + 2] = 0;
      this.currBlockRot[p4 + 3] = qw;
    }
  }

  private canAimNow(): boolean {
    return (
      !this.disposed &&
      this.phase === 'aiming' &&
      this.shotsRemaining > 0 &&
      this.collapseRatio < this.currentStage.collapseThreshold &&
      !this.hud.isStageSelectOpen() &&
      !this.contextLostPaused &&
      !this.visibilityPaused
    );
  }

  private canRenderNow(): boolean {
    return (
      this.hasRenderedInitialFrame &&
      !this.disposed &&
      !this.contextLostPaused &&
      !this.visibilityPaused
    );
  }

  private handleAimUpdate(aim: SlingshotAimState): void {
    if (!this.canAimNow()) {
      this.cancelAimPreview();
      return;
    }
    this.latestAimState = aim;
    if (aim.power < LAUNCH_MIN_POWER) {
      const wasVisible = this.aimPreviewVisible;
      this.vfx.updateTrajectoryPreview([], null, false);
      if (wasVisible) {
        this.aimPreviewVisible = false;
        this.renderDirty = true;
        if (this.canRenderNow()) {
          this.sceneManager.render(0);
          this.renderDirty = false;
          this.syncLastRenderedCameraPose();
        }
      }
      return;
    }

    const originVec = this.cameraRig.getLaunchOrigin(this.tmpLaunchOrigin);
    this.tmpOriginVec3.x = originVec.x;
    this.tmpOriginVec3.y = originVec.y;
    this.tmpOriginVec3.z = originVec.z;
    const vel = computeLaunchVelocity(
      this.selectedOrdnance,
      this.tmpOriginVec3,
      this.currentStage.cameraTargetY,
      aim,
      this.tmpLaunchVel,
    );
    const pred = this.physics.predictTrajectory(this.selectedOrdnance, this.tmpOriginVec3, vel, 90);
    const becameVisible = !this.aimPreviewVisible;
    this.aimPreviewVisible = true;
    this.vfx.updateTrajectoryPreview(pred.points, pred.hitPoint, true);
    this.renderDirty = true;
    if (becameVisible && this.canRenderNow()) {
      this.sceneManager.render(0);
      this.renderDirty = false;
      this.syncLastRenderedCameraPose();
    }
  }

  private cancelAimPreview(): void {
    this.latestAimState = null;
    const wasVisible = this.aimPreviewVisible;
    this.aimPreviewVisible = false;
    this.vfx.updateTrajectoryPreview([], null, false);
    if (wasVisible) {
      this.renderDirty = true;
      if (this.canRenderNow()) {
        this.sceneManager.render(0);
        this.renderDirty = false;
        this.syncLastRenderedCameraPose();
      }
    }
  }

  private handleSlingshotLaunch(aim: SlingshotAimState): void {
    this.cancelAimPreview();
    if (!this.canAimNow() || aim.power < LAUNCH_MIN_POWER) {
      return;
    }

    const originVec = this.cameraRig.getLaunchOrigin(this.tmpLaunchOrigin);
    this.tmpOriginVec3.x = originVec.x;
    this.tmpOriginVec3.y = originVec.y;
    this.tmpOriginVec3.z = originVec.z;
    const vel = computeLaunchVelocity(
      this.selectedOrdnance,
      this.tmpOriginVec3,
      this.currentStage.cameraTargetY,
      aim,
      this.tmpLaunchVel,
    );

    const projId = this.physics.fireOrdnance(this.selectedOrdnance, this.tmpOriginVec3, vel);
    if (!projId) {
      return;
    }

    this.shotsRemaining = Math.max(0, this.shotsRemaining - 1);
    this.shotsUsed += 1;
    this.phase = 'simulating';
    this.allSettled = false;
    this.shotSimElapsedSec = 0;
    this.shotFrameElapsedSec = 0;
    this.shotWallStartMs = this.nowActiveWallMs();
    this.lastCollapseAdvanceSec = 0;
    this.hasActiveAboveWaterMotion = false;
    this.victoryGraceSec = -1;
    this.victoryGraceStartWallMs = null;
    this.prevCollapseWindowRatio = this.collapseRatio;
    this.activeProjectileCount = 1;
    this.renderDirty = true;
    this.input.setAimingEnabled(false);

    this.audio.playLaunch(this.selectedOrdnance);
    this.cameraRig.addTrauma(0.08);
    this.pushHudState();
  }

  private handleFixedStep(fixedDt: number, simTime: number): void {
    if (this.disposed) {
      return;
    }

    const out = this.physics.step(fixedDt, simTime);

    // Shift pose buffers & capture new physics poses (zero GC)
    this.prevBlockPos.set(this.currBlockPos);
    this.prevBlockRot.set(this.currBlockRot);

    let hasMovingAboveWaterBody = false;
    for (let i = 0; i < out.poses.length; i++) {
      const pose = out.poses[i]!;
      const idx = this.blockIdToIndex.get(pose.id);
      if (idx === undefined || this.blockIsStatic[idx] === 1) {
        continue;
      }
      if (!pose.sleeping && pose.submergedRatio < 0.25 && pose.linearSpeed >= 0.35) {
        hasMovingAboveWaterBody = true;
      }
      const p3 = idx * 3;
      this.currBlockPos[p3] = pose.position.x;
      this.currBlockPos[p3 + 1] = pose.position.y;
      this.currBlockPos[p3 + 2] = pose.position.z;

      const p4 = idx * 4;
      this.currBlockRot[p4] = pose.rotation.x;
      this.currBlockRot[p4 + 1] = pose.rotation.y;
      this.currBlockRot[p4 + 2] = pose.rotation.z;
      this.currBlockRot[p4 + 3] = pose.rotation.w;
    }

    this.projectileRenderer.syncFixedStep(out.projectilePoses);
    this.activeProjectileCount = out.projectilePoses.length;
    this.activeBodiesCount = out.activeBodiesCount;
    this.allSettled = out.allSettled;
    this.hasActiveAboveWaterMotion = hasMovingAboveWaterBody;

    const hasCollapseAdvance = out.collapseRatio > this.collapseRatio + 0.005;
    if (
      hasCollapseAdvance ||
      hasMovingAboveWaterBody ||
      out.fractures.length > 0 ||
      out.explosions.length > 0
    ) {
      this.lastCollapseAdvanceSec = this.shotSimElapsedSec;
    }
    const prevCollapseRatio = this.collapseRatio;
    this.collapseRatio = clamp(Number.isFinite(out.collapseRatio) ? out.collapseRatio : 0, 0, 1);
    if (this.phase === 'aiming') {
      const threshold = this.currentStage.collapseThreshold;
      if (this.collapseRatio >= threshold) {
        if (prevCollapseRatio < threshold || this.aimPreviewVisible) {
          this.cancelAimPreview();
        }
        this.input.setAimingEnabled(false);
      } else if (prevCollapseRatio >= threshold) {
        this.victoryGraceSec = -1;
        this.victoryGraceStartWallMs = null;
        if (this.canAimNow()) {
          this.input.setAimingEnabled(true);
        }
      }
    }

    // Event fanout: impacts -> audio + VFX + trauma
    for (let i = 0; i < out.impacts.length; i++) {
      const ev = out.impacts[i]!;
      this.audio.playImpact(ev);
      this.vfx.emitImpact(ev);
      if (ev.impulse >= 4_000) {
        this.cameraRig.addTrauma(clamp((ev.impulse - 4_000) / 42_000, 0.04, 0.28));
      }
    }

    // Splashes -> audio + VFX + ocean ripple uniforms
    for (let i = 0; i < out.splashes.length; i++) {
      const ev = out.splashes[i]!;
      this.audio.playSplash(ev);
      this.vfx.emitSplash(ev);
      const strength = clamp((ev.speed * Math.cbrt(Math.max(1, ev.mass))) / 38, 0.25, 2.2);
      this.ocean.addRipple(ev.x, ev.z, strength, simTime);
    }

    // Fractures -> audio + VFX + chain-collapse detection centroid
    let fracSumX = 0;
    let fracSumY = 0;
    let fracSumZ = 0;
    let maxFracIntensity = 0;
    for (let i = 0; i < out.fractures.length; i++) {
      const ev = out.fractures[i]!;
      this.audio.playFracture(ev);
      this.vfx.emitFracture(ev);
      fracSumX += ev.position.x;
      fracSumY += ev.position.y;
      fracSumZ += ev.position.z;
      if (ev.intensity > maxFracIntensity) {
        maxFracIntensity = ev.intensity;
      }
      this.fractureTimestamps.push(simTime);
    }

    // Prune rolling 0.45s fracture window
    const windowCutoff = simTime - 0.45;
    while (this.fractureTimestamps.length > 0 && this.fractureTimestamps[0]! < windowCutoff) {
      this.fractureTimestamps.shift();
    }

    // Explosions -> audio + VFX + trauma + hitstop
    for (let i = 0; i < out.explosions.length; i++) {
      const ev = out.explosions[i]!;
      this.audio.playExplosion(ev);
      this.vfx.emitExplosion(ev);
      this.cameraRig.addTrauma(
        ev.kind === 'breach' ? 0.55 : ev.kind === 'vortex' ? 0.45 : 0.25,
      );
      if ((ev.kind === 'breach' || ev.kind === 'vortex') && this.hitstopCooldownSec <= 0) {
        this.gameLoop.triggerHitstop(DEFAULT_HITSTOP_SEC);
        this.hitstopCooldownSec = 0.5;
      }
    }

    // Chain-Collapse Cam trigger (0.45x slow-mo + 30ms hitstop + pull-back focus)
    if (this.phase === 'simulating' && this.collapseCamCooldownSec <= 0) {
      const collapseDelta = this.collapseRatio - this.prevCollapseWindowRatio;
      const isChainBurst =
        this.fractureTimestamps.length >= 3 ||
        (out.fractures.length >= 2 && maxFracIntensity >= 0.85) ||
        collapseDelta >= 0.22;

      if (isChainBurst) {
        if (out.fractures.length > 0) {
          this.tmpCollapseFocus.x = fracSumX / out.fractures.length;
          this.tmpCollapseFocus.y = fracSumY / out.fractures.length;
          this.tmpCollapseFocus.z = fracSumZ / out.fractures.length;
        } else {
          this.tmpCollapseFocus.x = 0;
          this.tmpCollapseFocus.y = this.currentStage.cameraTargetY;
          this.tmpCollapseFocus.z = 0;
        }

        this.gameLoop.triggerHitstop(DEFAULT_HITSTOP_SEC);
        this.gameLoop.setTimeScale(COLLAPSE_CAM_TIMESCALE);
        this.cameraRig.setCollapseCam(true, this.tmpCollapseFocus);
        this.cameraRig.addTrauma(0.32);
        this.collapseCamActive = true;
        this.collapseCamRemainingSec = this.sceneManager.isSoftwareProfileActive?.() ? 0.25 : 1.65;
        this.collapseCamCooldownSec = 2.8;
        this.prevCollapseWindowRatio = this.collapseRatio;
        this.hud.showToast('Collapse Cam', 1400);
      }
    }

    // Live score preview during demolition
    if (this.phase === 'simulating' || this.phase === 'aiming') {
      this.score = Math.round(this.collapseRatio * 1000);
    }

    // Only push HUD updates when a HUD-observable primitive actually changed (0 GC/tick when idle/steady)
    const collapsePct = Math.round(this.collapseRatio * 100);
    const hasArmedBreach = this.physics.hasArmedBreach();
    if (
      collapsePct !== this.lastPushedCollapsePct ||
      this.score !== this.lastPushedScore ||
      hasArmedBreach !== this.lastPushedArmedBreach ||
      this.collapseCamActive !== this.lastPushedCollapseCam
    ) {
      this.pushHudState();
    }
  }

  private handleRender(alpha: number, frameDt: number, renderSimTime: number): void {
    if (this.disposed) {
      return;
    }

    const prevRenderSimTime = this.renderSimTime;
    this.renderSimTime = renderSimTime;
    const realDt = clamp(Number.isFinite(frameDt) ? frameDt : 0, 0, 0.1);

    // Update real-time cooldowns & Collapse Cam smooth exit
    if (this.hitstopCooldownSec > 0) {
      this.hitstopCooldownSec = Math.max(0, this.hitstopCooldownSec - realDt);
    }
    if (this.collapseCamCooldownSec > 0) {
      this.collapseCamCooldownSec = Math.max(0, this.collapseCamCooldownSec - realDt);
    }
    if (this.collapseCamRemainingSec > 0) {
      this.collapseCamRemainingSec = Math.max(0, this.collapseCamRemainingSec - realDt);
      if (this.collapseCamRemainingSec <= 1e-6 && this.collapseCamActive) {
        this.collapseCamRemainingSec = 0;
        this.collapseCamActive = false;
        this.cameraRig.setCollapseCam(false);
      }
    }
    if (!this.collapseCamActive && this.gameLoop.getTimeScale() < 1.0) {
      const rampRate = this.sceneManager.isSoftwareProfileActive?.() ? 3.6 : 1.8;
      this.gameLoop.setTimeScale(Math.min(1.0, this.gameLoop.getTimeScale() + realDt * rampRate));
    }

    const isHitstopFrozen =
      this.gameLoop.getHitstopRemaining() > 0 && renderSimTime <= prevRenderSimTime + 1e-9;
    const simDt = isHitstopFrozen ? 0 : realDt * this.gameLoop.getTimeScale();

    // Advance state machine settling & win/defeat checks (shot elapsed tracks physics sim time)
    this.updatePhaseTimers(realDt, simDt);

    // Camera & keyboard orbit
    this.input.update(realDt);
    if (this.phase === 'title') {
      this.cameraRig.orbitByDelta(-realDt * 0.07, 0);
    }
    this.cameraRig.update(realDt);

    // VFX & Ocean updates (particles follow slow-mo & hitstop; ocean synced to renderSimTime)
    const vfxDt =
      this.gameLoop.getHitstopRemaining() > 0 ? 0 : realDt * this.gameLoop.getTimeScale();
    this.vfx.update(vfxDt, renderSimTime);
    this.ocean.update(renderSimTime, this.sceneManager.getSunDirection(this.tmpSunDir));

    // Zero-GC block & projectile pose interpolation
    if (this.activeBlockBatch) {
      const t = clamp(alpha, 0, 1);
      const count = this.blockIds.length;
      for (let i = 0; i < count; i++) {
        if (this.blockIsStatic[i] === 1) {
          continue;
        }
        const p3 = i * 3;
        this.tmpVec3.x = this.prevBlockPos[p3]! + (this.currBlockPos[p3]! - this.prevBlockPos[p3]!) * t;
        this.tmpVec3.y =
          this.prevBlockPos[p3 + 1]! + (this.currBlockPos[p3 + 1]! - this.prevBlockPos[p3 + 1]!) * t;
        this.tmpVec3.z =
          this.prevBlockPos[p3 + 2]! + (this.currBlockPos[p3 + 2]! - this.prevBlockPos[p3 + 2]!) * t;

        const p4 = i * 4;
        this.tmpQuatA.set(
          this.prevBlockRot[p4]!,
          this.prevBlockRot[p4 + 1]!,
          this.prevBlockRot[p4 + 2]!,
          this.prevBlockRot[p4 + 3]!,
        );
        this.tmpQuatB.set(
          this.currBlockRot[p4]!,
          this.currBlockRot[p4 + 1]!,
          this.currBlockRot[p4 + 2]!,
          this.currBlockRot[p4 + 3]!,
        );
        this.tmpQuatRes.slerpQuaternions(this.tmpQuatA, this.tmpQuatB, t);
        this.tmpQuatOut.x = this.tmpQuatRes.x;
        this.tmpQuatOut.y = this.tmpQuatRes.y;
        this.tmpQuatOut.z = this.tmpQuatRes.z;
        this.tmpQuatOut.w = this.tmpQuatRes.w;

        this.activeBlockBatch.updateBlockTransform(this.blockIds[i]!, this.tmpVec3, this.tmpQuatOut);
      }
      this.activeBlockBatch.commitUpdates();
    }

    this.projectileRenderer.render(alpha, this.renderSimTime);
    const yaw = this.cameraRig.getYaw?.() ?? Number.NaN;
    const pitch = this.cameraRig.getPitch?.() ?? Number.NaN;
    const cameraPoseDirty =
      this.phase !== 'title' &&
      !this.collapseCamActive &&
      Number.isFinite(yaw) &&
      Number.isFinite(pitch) &&
      (!Number.isFinite(this.lastRenderedYaw) ||
        !Number.isFinite(this.lastRenderedPitch) ||
        Math.abs(yaw - this.lastRenderedYaw) > 0.004 ||
        Math.abs(pitch - this.lastRenderedPitch) > 0.004);
    const urgentRender = this.renderDirty || cameraPoseDirty || this.orbitRenderUrgentSec > 0;
    if (this.sceneManager.isGpuBusy?.(urgentRender)) {
      return;
    }
    this.sceneManager.render(realDt);
    this.renderDirty = false;
    this.syncLastRenderedCameraPose();
    if (this.orbitRenderUrgentSec > 0) {
      this.orbitRenderUrgentSec = Math.max(0, this.orbitRenderUrgentSec - realDt);
    }
  }

  private syncLastRenderedCameraPose(): void {
    const yaw = this.cameraRig.getYaw?.();
    const pitch = this.cameraRig.getPitch?.();
    this.lastRenderedYaw = typeof yaw === 'number' && Number.isFinite(yaw) ? yaw : Number.NaN;
    this.lastRenderedPitch = typeof pitch === 'number' && Number.isFinite(pitch) ? pitch : Number.NaN;
  }

  private updatePhaseTimers(realDt: number, simDt: number): void {
    if (this.phase === 'simulating') {
      this.shotSimElapsedSec += simDt;
      this.shotFrameElapsedSec += realDt;
    }

    const activeNowWallMs = this.nowActiveWallMs();

    // 1. Victory check (either in simulating or late-cascading aiming)
    if (
      (this.phase === 'simulating' || this.phase === 'aiming') &&
      this.collapseRatio >= this.currentStage.collapseThreshold
    ) {
      const victoryGraceTargetSec = this.sceneManager.isSoftwareProfileActive?.() ? 0.35 : 1.0;
      if (this.victoryGraceSec < 0 || this.victoryGraceStartWallMs === null) {
        this.victoryGraceSec = victoryGraceTargetSec;
        this.victoryGraceStartWallMs = activeNowWallMs;
      } else {
        this.victoryGraceSec = Math.max(
          0,
          Math.min(this.victoryGraceSec, victoryGraceTargetSec) - realDt,
        );
      }

      const victoryGraceWallElapsedSec =
        activeNowWallMs > this.victoryGraceStartWallMs
          ? (activeNowWallMs - this.victoryGraceStartWallMs) / 1000
          : 0;

      if (
        this.victoryGraceSec <= 0 ||
        victoryGraceWallElapsedSec >= victoryGraceTargetSec ||
        this.allSettled ||
        this.collapseRatio >= 0.95
      ) {
        this.finalizeVictory();
      }
      return;
    } else {
      const wasInVictoryGrace = this.victoryGraceSec >= 0 || this.victoryGraceStartWallMs !== null;
      this.victoryGraceSec = -1;
      this.victoryGraceStartWallMs = null;
      if (wasInVictoryGrace && this.canAimNow()) {
        this.input.setAimingEnabled(true);
      }
    }

    // 2. End-of-shot transition (simulating -> aiming or defeat)
    if (this.phase !== 'simulating') {
      return;
    }
    if (this.activeProjectileCount > 0 || this.physics.hasArmedBreach()) {
      return;
    }

    const activePreCollapseTopple = this.activeBodiesCount > 0 && this.collapseRatio < 0.05;
    const collapseQuiet =
      !activePreCollapseTopple &&
      !this.hasActiveAboveWaterMotion &&
      this.shotSimElapsedSec - this.lastCollapseAdvanceSec >= 0.85;
    const activelyTopplingOrCollapsing =
      this.hasActiveAboveWaterMotion ||
      (this.shotSimElapsedSec - this.lastCollapseAdvanceSec < 0.85 &&
        (this.collapseRatio > 0 || activePreCollapseTopple)) ||
      (activePreCollapseTopple && this.shotSimElapsedSec < 2.5);
    const wallElapsedSec =
      this.shotWallStartMs !== null && activeNowWallMs > this.shotWallStartMs
        ? (activeNowWallMs - this.shotWallStartMs) / 1000
        : 0;

    if (this.shotsRemaining > 0) {
      if (
        this.allSettled ||
        (collapseQuiet && this.shotSimElapsedSec >= 2.2) ||
        this.shotSimElapsedSec >= 6.5 ||
        (collapseQuiet && this.shotFrameElapsedSec >= 1.2 && wallElapsedSec >= 4.5) ||
        (!activelyTopplingOrCollapsing && this.shotSimElapsedSec >= 1.5 && wallElapsedSec >= 9.0) ||
        (this.shotSimElapsedSec >= 1.5 && wallElapsedSec >= 22.0)
      ) {
        this.collapseCamActive = false;
        this.collapseCamRemainingSec = 0;
        this.shotWallStartMs = null;
        this.cameraRig.setCollapseCam(false);
        this.gameLoop.setTimeScale(1.0);
        this.phase = 'aiming';
        this.input.setAimingEnabled(this.canAimNow());
        this.pushHudState();
      }
    } else if (
      this.allSettled ||
      (collapseQuiet && this.shotSimElapsedSec >= 4.0) ||
      this.shotSimElapsedSec >= 7.5 ||
      (collapseQuiet && this.shotFrameElapsedSec >= 2.0 && wallElapsedSec >= 6.5) ||
      (!activelyTopplingOrCollapsing && this.shotSimElapsedSec >= 2.0 && wallElapsedSec >= 10.5) ||
      (this.shotSimElapsedSec >= 2.0 && wallElapsedSec >= 26.0)
    ) {
      this.collapseCamActive = false;
      this.collapseCamRemainingSec = 0;
      this.shotWallStartMs = null;
      this.cameraRig.setCollapseCam(false);
      this.gameLoop.setTimeScale(1.0);
      this.phase = 'defeat';
      this.input.setAimingEnabled(false);
      this.pushHudState();
    }
  }

  private nowWallMs(): number {
    return typeof performance !== 'undefined' ? performance.now() : 0;
  }

  /** Monotonic wall clock in ms that freezes across document.hidden and webglcontextlost pauses. */
  private nowActiveWallMs(): number {
    const rawNow = this.wallPauseStartMs !== null ? this.wallPauseStartMs : this.nowWallMs();
    return rawNow - this.pausedWallAccumMs;
  }

  private beginWallPause(): void {
    if (this.wallPauseStartMs === null) {
      this.wallPauseStartMs = this.nowWallMs();
    }
  }

  private endWallPause(): void {
    if (!this.visibilityPaused && !this.contextLostPaused && this.wallPauseStartMs !== null) {
      this.pausedWallAccumMs += Math.max(0, this.nowWallMs() - this.wallPauseStartMs);
      this.wallPauseStartMs = null;
    }
  }

  private finalizeVictory(): void {
    const breakdown = computeStageScore({
      collapseRatio: this.collapseRatio,
      shotsUsed: Math.max(1, this.shotsUsed),
      shotBudget: this.currentStage.shotBudget,
      parShots: this.currentStage.parShots,
    });

    this.stars = breakdown.stars;
    this.score = breakdown.score;
    this.bonuses = breakdown.bonuses;

    if (this.isEndless) {
      this.progression.recordEndlessScore(this.endlessSeed, breakdown.score, this.collapseRatio);
    } else {
      this.progression.recordStageVictory(this.stageIndex, {
        stars: breakdown.stars,
        score: breakdown.score,
        collapseRatio: this.collapseRatio,
        shotsUsed: Math.max(1, this.shotsUsed),
      });
    }
    this.refreshProgressionCache();

    this.collapseCamActive = false;
    this.collapseCamRemainingSec = 0;
    this.shotWallStartMs = null;
    this.victoryGraceSec = -1;
    this.victoryGraceStartWallMs = null;
    this.cameraRig.setCollapseCam(false);
    this.gameLoop.setTimeScale(1.0);
    this.input.setAimingEnabled(false);
    this.phase = 'victory';
    this.audio.playVictory(breakdown.stars);

    if (breakdown.bonuses.length > 0) {
      this.hud.showToast(breakdown.bonuses.join(' · '), 2400);
    }

    this.pushHudState();
  }

  private refreshProgressionCache(): void {
    const prog = this.progression.getState();
    this.cachedHudStages = CAMPAIGN_STAGES.map((stage, idx) => {
      const rec = prog.stages[idx];
      return {
        index: idx,
        id: stage.id,
        name: stage.name,
        subtitle: stage.subtitle,
        bestStars: rec?.stars ?? 0,
        bestScore: rec?.bestScore ?? 0,
        unlocked: idx <= prog.highestUnlockedStage,
      };
    });
    this.cachedEndlessBestScore = prog.endlessBestScore;
  }

  private pushHudState(): void {
    const hasArmedBreach = this.physics.hasArmedBreach();
    const s = this.hudStateScratch;
    s.phase = this.phase;
    s.stageIndex = this.stageIndex;
    s.stageName = this.currentStage.name;
    s.stageSubtitle = this.currentStage.subtitle;
    s.totalStages = TOTAL_CAMPAIGN_STAGES;
    s.isEndless = this.isEndless;
    s.endlessSeed = this.endlessSeed;
    s.shotsRemaining = this.shotsRemaining;
    s.shotsUsed = this.shotsUsed;
    s.parShots = this.currentStage.parShots;
    s.selectedOrdnance = this.selectedOrdnance;
    s.allowedOrdnance = this.currentStage.allowedOrdnance;
    s.collapseRatio = this.collapseRatio;
    s.collapseThreshold = this.currentStage.collapseThreshold;
    s.stars = this.stars;
    s.score = this.score;
    s.bonuses = this.bonuses;
    s.muted = this.audio.isMuted();
    s.hasArmedBreach = hasArmedBreach;
    s.collapseCamActive = this.collapseCamActive;
    s.stages = this.cachedHudStages;
    s.endlessBestScore = this.cachedEndlessBestScore;

    this.lastPushedCollapsePct = Math.round(this.collapseRatio * 100);
    this.lastPushedScore = this.score;
    this.lastPushedArmedBreach = hasArmedBreach;
    this.lastPushedCollapseCam = this.collapseCamActive;

    this.hud.update(s);
  }
}
