import * as THREE from 'three';
import { IPHONE_18_PRO_HEIGHT, IPHONE_18_PRO_WIDTH } from '../core/constants';
import type { Vec3 } from '../core/types';

const MIN_PITCH = 0.14; // ~8 deg above horizon
const MAX_PITCH = 0.78; // ~45 deg elevation
const DEFAULT_YAW = 0.42;
const DEFAULT_PITCH = 0.28;
const DEFAULT_TARGET_Y = 5.5;
const DEFAULT_DISTANCE = 26;

const PORTRAIT_ASPECT_REF = 0.46; // 402 / 874
const DESKTOP_FOV = 48;
const PORTRAIT_FOV_DELTA = 12; // 48 -> 60 deg
const PORTRAIT_DISTANCE_SCALE_DELTA = 0.38; // 1.0 -> 1.38x
const PORTRAIT_TARGET_Y_OFFSET = -1.6;

const ORBIT_DAMP_RATE = 10.0;
const COLLAPSE_DAMP_RATE = 3.5;
const TRAUMA_DECAY_RATE = 1.45;
const SHAKE_MAX_OFFSET = 0.45;
const SHAKE_MAX_ROLL = 0.025;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export class CameraRig {
  public readonly camera: THREE.PerspectiveCamera;

  private width: number;
  private height: number;
  private aspect: number;
  private portraitT: number;

  private targetYaw = DEFAULT_YAW;
  private currentYaw = DEFAULT_YAW;
  private targetPitch = DEFAULT_PITCH;
  private currentPitch = DEFAULT_PITCH;

  private targetBaseY = DEFAULT_TARGET_Y;
  private currentBaseY = DEFAULT_TARGET_Y;
  private targetBaseDistance = DEFAULT_DISTANCE;
  private currentBaseDistance = DEFAULT_DISTANCE;

  private trauma = 0;
  private shakeTime = 0;

  private collapseActive = false;
  private collapseBlend = 0;
  private hasCollapseFocus = false;
  private readonly collapseFocus = new THREE.Vector3();
  private readonly collapseFocusTarget = new THREE.Vector3();

  // Private scratch math objects (zero hot-loop GC allocations)
  private readonly scratchTarget = new THREE.Vector3();
  private readonly scratchForward = new THREE.Vector3();
  private readonly scratchRight = new THREE.Vector3();
  private readonly scratchUp = new THREE.Vector3();
  private readonly scratchNdc = new THREE.Vector2();
  private readonly scratchRaycaster = new THREE.Raycaster();

  constructor(width = IPHONE_18_PRO_WIDTH, height = IPHONE_18_PRO_HEIGHT) {
    const safeWidth = Number.isFinite(width) && width > 0 ? width : IPHONE_18_PRO_WIDTH;
    const safeHeight = Number.isFinite(height) && height > 0 ? height : IPHONE_18_PRO_HEIGHT;
    this.width = safeWidth;
    this.height = safeHeight;
    this.aspect = this.width / this.height;
    this.portraitT = clamp((1.0 - this.aspect) / (1.0 - PORTRAIT_ASPECT_REF), 0, 1);

    this.camera = new THREE.PerspectiveCamera(
      DESKTOP_FOV + PORTRAIT_FOV_DELTA * this.portraitT,
      this.aspect,
      0.5,
      450,
    );

    this.applyCameraPose();
  }

  public resize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    this.width = width;
    this.height = height;
    this.aspect = this.width / this.height;
    this.portraitT = clamp((1.0 - this.aspect) / (1.0 - PORTRAIT_ASPECT_REF), 0, 1);

    this.camera.aspect = this.aspect;
    this.camera.fov = DESKTOP_FOV + PORTRAIT_FOV_DELTA * this.portraitT;
    this.camera.updateProjectionMatrix();
    this.applyCameraPose();
  }

  public setFraming(targetY: number, distance: number, snap = false): void {
    if (Number.isFinite(targetY)) {
      this.targetBaseY = targetY;
      if (snap) {
        this.currentBaseY = targetY;
      }
    }
    if (Number.isFinite(distance) && distance > 2) {
      this.targetBaseDistance = distance;
      if (snap) {
        this.currentBaseDistance = distance;
      }
    }
    if (snap) {
      this.applyCameraPose();
    }
  }

  public resetOrbit(yaw = DEFAULT_YAW, pitch = DEFAULT_PITCH, snap = false): void {
    if (Number.isFinite(yaw)) {
      this.targetYaw = yaw;
      if (snap) {
        this.currentYaw = yaw;
      }
    }
    if (Number.isFinite(pitch)) {
      const clampedPitch = clamp(pitch, MIN_PITCH, MAX_PITCH);
      this.targetPitch = clampedPitch;
      if (snap) {
        this.currentPitch = clampedPitch;
      }
    }
    if (snap) {
      this.trauma = 0;
      this.applyCameraPose();
    }
  }

  public orbitByDelta(dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      return;
    }
    this.targetYaw -= dx;
    this.targetPitch = clamp(this.targetPitch + dy, MIN_PITCH, MAX_PITCH);
  }

  public addTrauma(amount: number): void {
    if (!Number.isFinite(amount) || amount <= 0) {
      return;
    }
    this.trauma = clamp(this.trauma + amount, 0, 1);
  }

  public setCollapseCam(active: boolean, focusPoint?: Vec3, snap = false): void {
    this.collapseActive = active;
    if (
      active &&
      focusPoint &&
      Number.isFinite(focusPoint.x) &&
      Number.isFinite(focusPoint.y) &&
      Number.isFinite(focusPoint.z)
    ) {
      this.collapseFocusTarget.set(focusPoint.x, focusPoint.y, focusPoint.z);
      if (!this.hasCollapseFocus || this.collapseBlend <= 0.001 || snap) {
        this.collapseFocus.copy(this.collapseFocusTarget);
      }
      this.hasCollapseFocus = true;
    } else if (!active && snap) {
      this.collapseBlend = 0;
      this.hasCollapseFocus = false;
      this.collapseFocus.set(0, 0, 0);
      this.collapseFocusTarget.set(0, 0, 0);
      this.trauma = 0;
      this.applyCameraPose();
    }
  }

  public update(dt: number): void {
    const safeDt = Number.isFinite(dt) ? clamp(dt, 0, 0.1) : 0;

    if (safeDt > 0) {
      const damp = 1 - Math.exp(-ORBIT_DAMP_RATE * safeDt);
      const collapseDamp = 1 - Math.exp(-COLLAPSE_DAMP_RATE * safeDt);

      const targetCollapse = this.collapseActive ? 1 : 0;
      this.collapseBlend += (targetCollapse - this.collapseBlend) * collapseDamp;

      if (!this.collapseActive && this.collapseBlend <= 0.0001) {
        this.collapseBlend = 0;
        this.hasCollapseFocus = false;
      }

      if (this.collapseActive && this.hasCollapseFocus) {
        this.collapseFocus.lerp(this.collapseFocusTarget, collapseDamp);
      }

      if (this.collapseActive && this.collapseBlend > 0.01) {
        this.targetYaw += 0.08 * this.collapseBlend * safeDt;
      }

      this.currentYaw += (this.targetYaw - this.currentYaw) * damp;
      this.currentPitch += (this.targetPitch - this.currentPitch) * damp;
      this.currentBaseY += (this.targetBaseY - this.currentBaseY) * damp;
      this.currentBaseDistance += (this.targetBaseDistance - this.currentBaseDistance) * damp;

      if (this.trauma > 0) {
        this.trauma = Math.max(0, this.trauma - TRAUMA_DECAY_RATE * safeDt);
      }
      this.shakeTime += safeDt;
    }

    this.applyCameraPose();
  }

  public getAimRay(
    ndcX: number,
    ndcY: number,
    outOrigin?: THREE.Vector3,
    outDir?: THREE.Vector3,
  ): { origin: THREE.Vector3; direction: THREE.Vector3 } {
    const safeX = Number.isFinite(ndcX) ? clamp(ndcX, -1, 1) : 0;
    const safeY = Number.isFinite(ndcY) ? clamp(ndcY, -1, 1) : 0;

    this.camera.updateMatrixWorld();
    this.scratchNdc.set(safeX, safeY);
    this.scratchRaycaster.setFromCamera(this.scratchNdc, this.camera);

    const origin = (outOrigin ?? new THREE.Vector3()).copy(this.scratchRaycaster.ray.origin);
    const direction = (outDir ?? new THREE.Vector3())
      .copy(this.scratchRaycaster.ray.direction)
      .normalize();

    return { origin, direction };
  }

  public getLaunchOrigin(out?: THREE.Vector3): THREE.Vector3 {
    this.camera.updateMatrixWorld();
    this.camera.getWorldDirection(this.scratchForward);
    this.scratchUp.set(0, 1, 0).applyQuaternion(this.camera.quaternion).normalize();

    // Landscape omits portrait's 1.38x pullback and -1.6m target drop; lower the launch
    // origin on landscape (aspect >= 1.0) to restore portrait's shallow ~-10° firing angle
    // while leaving 100% of portrait viewports (402x874, 402x720, 320x568) bit-exact.
    const upOffset = this.aspect >= 1.0 ? -3.2 : -1.35;

    const target = out ?? new THREE.Vector3();
    target
      .copy(this.camera.position)
      .addScaledVector(this.scratchForward, 3.2)
      .addScaledVector(this.scratchUp, upOffset);
    return target;
  }

  public getYaw(): number {
    return this.currentYaw;
  }

  public getTargetYaw(): number {
    return this.targetYaw;
  }

  public getPitch(): number {
    return this.currentPitch;
  }

  public getAspect(): number {
    return this.aspect;
  }

  public getTrauma(): number {
    return this.trauma;
  }

  public getDistanceScale(): number {
    return 1.0 + PORTRAIT_DISTANCE_SCALE_DELTA * this.portraitT;
  }

  public getEffectiveDistance(): number {
    return this.currentBaseDistance * this.getDistanceScale() * (1.0 + 0.22 * this.collapseBlend);
  }

  public getTarget(out?: THREE.Vector3): THREE.Vector3 {
    return (out ?? new THREE.Vector3()).copy(this.scratchTarget);
  }

  private applyCameraPose(): void {
    const distanceScale = 1.0 + PORTRAIT_DISTANCE_SCALE_DELTA * this.portraitT;
    const effectiveDistance =
      this.currentBaseDistance * distanceScale * (1.0 + 0.22 * this.collapseBlend);
    const effectivePitch = clamp(this.currentPitch - 0.06 * this.collapseBlend, 0.1, 0.82);

    this.scratchTarget.set(0, this.currentBaseY + PORTRAIT_TARGET_Y_OFFSET * this.portraitT, 0);
    if (this.hasCollapseFocus && this.collapseBlend > 0.0001) {
      this.scratchTarget.lerp(this.collapseFocus, 0.35 * this.collapseBlend);
    }

    const horizontalDist = effectiveDistance * Math.cos(effectivePitch);
    const camX = this.scratchTarget.x + Math.sin(this.currentYaw) * horizontalDist;
    const camY = Math.max(1.2, this.scratchTarget.y + Math.sin(effectivePitch) * effectiveDistance);
    const camZ = this.scratchTarget.z + Math.cos(this.currentYaw) * horizontalDist;

    this.camera.position.set(camX, camY, camZ);
    this.camera.lookAt(this.scratchTarget);

    if (this.trauma > 0) {
      const shake = this.trauma * this.trauma;
      const t = this.shakeTime;
      const offsetX =
        (Math.sin(t * 37.0) * 0.6 + Math.cos(t * 61.0 + 1.1) * 0.4) * SHAKE_MAX_OFFSET * shake;
      const offsetY =
        (Math.cos(t * 43.0 + 0.7) * 0.6 + Math.sin(t * 71.0) * 0.4) * SHAKE_MAX_OFFSET * shake;
      const roll =
        (Math.sin(t * 29.0 + 2.3) * 0.65 + Math.cos(t * 53.0) * 0.35) * SHAKE_MAX_ROLL * shake;

      this.scratchRight.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
      this.scratchUp.set(0, 1, 0).applyQuaternion(this.camera.quaternion);
      this.camera.position
        .addScaledVector(this.scratchRight, offsetX)
        .addScaledVector(this.scratchUp, offsetY);
      this.camera.rotateZ(roll);
    }

    this.camera.updateMatrixWorld();
  }
}
