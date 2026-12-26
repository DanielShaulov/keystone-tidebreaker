import {
  EDGE_SAFE_MARGIN_PX,
  MAX_SLINGSHOT_DRAG_PX,
  MIN_SLINGSHOT_DRAG_PX,
} from '../core/constants';

export interface SlingshotAimState {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  /** Normalized horizontal aim offset in [-1, 1] (pull left -> aim right > 0) */
  aimX: number;
  /** Normalized vertical elevation in [-0.35, 1] (pull down -> elevate > 0) */
  aimY: number;
  /** Normalized launch power in [0, 1] after deadzone */
  power: number;
  /** Pointer NDC on canvas in [-1, 1] */
  ndcX: number;
  ndcY: number;
}

export interface InputCallbacks {
  onFirstGesture?: () => void;
  onUserGesture?: () => void;
  onOrbitDelta?: (deltaYawRad: number, deltaPitchRad: number) => void;
  onOrbitEnd?: () => void;
  onAimStart?: (state: SlingshotAimState) => void;
  onAimMove?: (state: SlingshotAimState) => void;
  onLaunch?: (state: SlingshotAimState) => void;
  onAimCancel?: () => void;
  onTap?: (clientX: number, clientY: number) => void;
  onSelectOrdnanceSlot?: (slotIndex: number) => void;
  onActionKey?: () => void;
  onResetKey?: () => void;
  onMuteKey?: () => void;
  onEscapeKey?: () => void;
}

type DragMode = 'none' | 'orbit' | 'slingshot';

const SLINGSHOT_ZONE_RATIO = 0.62;
const LAUNCH_MIN_POWER = 0.08;
const KEY_YAW_SPEED = 1.8;
const KEY_PITCH_SPEED = 0.9;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export class InputManager {
  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: InputCallbacks;
  private readonly visibilityDoc: Document | null;
  private readonly heldKeys = new Set<string>();

  private aimingEnabled = true;
  private firstGestureFired = false;
  private activePointerId: number | null = null;
  private dragMode: DragMode = 'none';

  private startX = 0;
  private startY = 0;
  private lastX = 0;
  private lastY = 0;
  private currentX = 0;
  private currentY = 0;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, callbacks: InputCallbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.visibilityDoc = typeof document !== 'undefined' ? document : null;

    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('pointercancel', this.handlePointerCancel);
    this.canvas.addEventListener('lostpointercapture', this.handleLostPointerCapture);
    this.canvas.addEventListener('contextmenu', this.preventDefaultHandler);
    this.canvas.addEventListener('touchmove', this.preventDefaultHandler, { passive: false });

    // Safari proprietary pinch/rotate gesture events (cast via EventTarget for TS strict mode)
    const gestureTarget = this.canvas as EventTarget;
    gestureTarget.addEventListener('gesturestart', this.preventDefaultHandler, { passive: false });
    gestureTarget.addEventListener('gesturechange', this.preventDefaultHandler, { passive: false });
    gestureTarget.addEventListener('gestureend', this.preventDefaultHandler, { passive: false });

    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.handleWindowBlur);
    this.visibilityDoc?.addEventListener('visibilitychange', this.handleVisibilityChange);
  }

  public setAimingEnabled(enabled: boolean): void {
    this.aimingEnabled = enabled;
    if (!enabled && this.dragMode === 'slingshot') {
      if (this.activePointerId !== null) {
        this.releasePointer(this.activePointerId);
      } else {
        this.dragMode = 'none';
      }
      this.callbacks.onAimCancel?.();
    }
  }

  public isAimingEnabled(): boolean {
    return this.aimingEnabled;
  }

  public getSlingshotAnchor(): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : window.innerWidth;
    const height = rect.height > 0 ? rect.height : window.innerHeight;
    return {
      x: rect.left + width * 0.5,
      y: rect.top + height * 0.78,
    };
  }

  public update(dt: number): void {
    if (this.disposed || this.heldKeys.size === 0 || !Number.isFinite(dt) || dt <= 0) {
      return;
    }

    const safeDt = Math.min(dt, 0.1);
    let yawInput = 0;
    let pitchInput = 0;

    if (this.heldKeys.has('KeyA') || this.heldKeys.has('ArrowLeft')) {
      yawInput -= 1;
    }
    if (this.heldKeys.has('KeyD') || this.heldKeys.has('ArrowRight')) {
      yawInput += 1;
    }
    if (this.heldKeys.has('KeyW') || this.heldKeys.has('ArrowUp')) {
      pitchInput += 1;
    }
    if (this.heldKeys.has('KeyS') || this.heldKeys.has('ArrowDown')) {
      pitchInput -= 1;
    }

    if (yawInput !== 0 || pitchInput !== 0) {
      this.callbacks.onOrbitDelta?.(
        yawInput * KEY_YAW_SPEED * safeDt,
        pitchInput * KEY_PITCH_SPEED * safeDt,
      );
    }
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.heldKeys.clear();
    if (this.activePointerId !== null) {
      this.releasePointer(this.activePointerId);
    } else {
      this.dragMode = 'none';
    }

    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);
    this.canvas.removeEventListener('pointercancel', this.handlePointerCancel);
    this.canvas.removeEventListener('lostpointercapture', this.handleLostPointerCapture);
    this.canvas.removeEventListener('contextmenu', this.preventDefaultHandler);
    this.canvas.removeEventListener('touchmove', this.preventDefaultHandler);

    const gestureTarget = this.canvas as EventTarget;
    gestureTarget.removeEventListener('gesturestart', this.preventDefaultHandler);
    gestureTarget.removeEventListener('gesturechange', this.preventDefaultHandler);
    gestureTarget.removeEventListener('gestureend', this.preventDefaultHandler);

    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('blur', this.handleWindowBlur);
    this.visibilityDoc?.removeEventListener('visibilitychange', this.handleVisibilityChange);
  }

  private buildAimState(rect: DOMRect): SlingshotAimState {
    const width = Math.max(rect.width, 1);
    const height = Math.max(rect.height, 1);
    const maxPull = Math.min(Math.max(width, 320) * 0.42, MAX_SLINGSHOT_DRAG_PX);

    const dx = this.currentX - this.startX;
    const dy = this.currentY - this.startY;
    const dist = Math.hypot(dx, dy);

    const power =
      dist <= MIN_SLINGSHOT_DRAG_PX
        ? 0
        : clamp((dist - MIN_SLINGSHOT_DRAG_PX) / Math.max(1, maxPull - MIN_SLINGSHOT_DRAG_PX), 0, 1);

    const aimX = clamp(-dx / Math.max(1, maxPull), -1, 1);
    const aimY = clamp(dy / Math.max(1, maxPull), -0.35, 1);
    const ndcX = clamp(((this.currentX - rect.left) / width) * 2 - 1, -1, 1);
    const ndcY = clamp(-(((this.currentY - rect.top) / height) * 2 - 1), -1, 1);

    return {
      startX: this.startX,
      startY: this.startY,
      currentX: this.currentX,
      currentY: this.currentY,
      aimX,
      aimY,
      power,
      ndcX,
      ndcY,
    };
  }

  private readonly preventDefaultHandler = (event: Event): void => {
    event.preventDefault();
  };

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (!this.firstGestureFired) {
      this.firstGestureFired = true;
      this.callbacks.onFirstGesture?.();
    }
    this.callbacks.onUserGesture?.();

    if (this.activePointerId !== null) {
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const localY = event.clientY - rect.top;
    let mode: DragMode = 'none';

    if (event.pointerType === 'touch' || event.pointerType === 'pen') {
      // Respect iOS horizontal bezel edge-swipe-back margin
      if (localX < EDGE_SAFE_MARGIN_PX || localX > rect.width - EDGE_SAFE_MARGIN_PX) {
        return;
      }
      if (!this.aimingEnabled || localY < rect.height * SLINGSHOT_ZONE_RATIO) {
        mode = 'orbit';
      } else {
        mode = 'slingshot';
      }
    } else {
      // Mouse parity (desktop + WebKit mobile Playwright page.mouse):
      // Right/middle/Shift drag orbits anywhere; left drag orbits in upper 62% and slingshots in lower 38%
      if (event.button === 2 || event.button === 1 || event.shiftKey) {
        mode = 'orbit';
      } else if (event.button === 0) {
        mode =
          !this.aimingEnabled || localY < rect.height * SLINGSHOT_ZONE_RATIO
            ? 'orbit'
            : 'slingshot';
      } else {
        return;
      }
    }

    this.activePointerId = event.pointerId;
    this.dragMode = mode;
    this.startX = event.clientX;
    this.startY = event.clientY;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.currentX = event.clientX;
    this.currentY = event.clientY;

    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in headless tests may not support capture
    }

    if (mode === 'slingshot') {
      this.callbacks.onAimStart?.(this.buildAimState(rect));
    }
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (this.activePointerId !== event.pointerId || this.dragMode === 'none') {
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    this.currentX = event.clientX;
    this.currentY = event.clientY;

    if (this.dragMode === 'orbit') {
      const dx = event.clientX - this.lastX;
      const dy = event.clientY - this.lastY;
      this.lastX = event.clientX;
      this.lastY = event.clientY;

      const deltaYawRad = (dx / Math.max(rect.width, 320)) * Math.PI * 1.45;
      const deltaPitchRad = (dy / Math.max(rect.height, 480)) * Math.PI * 0.55;
      if (deltaYawRad !== 0 || deltaPitchRad !== 0) {
        this.callbacks.onOrbitDelta?.(deltaYawRad, deltaPitchRad);
      }
    } else if (this.dragMode === 'slingshot') {
      this.callbacks.onAimMove?.(this.buildAimState(rect));
    }
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (this.activePointerId !== event.pointerId) {
      return;
    }

    const mode = this.dragMode;
    this.currentX = event.clientX;
    this.currentY = event.clientY;
    const rect = this.canvas.getBoundingClientRect();
    const totalDrag = Math.hypot(this.currentX - this.startX, this.currentY - this.startY);

    this.releasePointer(event.pointerId);

    if (mode === 'slingshot') {
      const state = this.buildAimState(rect);
      if (state.power >= LAUNCH_MIN_POWER) {
        this.callbacks.onLaunch?.(state);
      } else {
        this.callbacks.onAimCancel?.();
        if (totalDrag < MIN_SLINGSHOT_DRAG_PX) {
          this.callbacks.onTap?.(event.clientX, event.clientY);
        }
      }
    } else if (mode === 'orbit') {
      if (totalDrag < 10) {
        this.callbacks.onTap?.(event.clientX, event.clientY);
      } else {
        this.callbacks.onOrbitEnd?.();
      }
    }
  };

  private readonly handlePointerCancel = (event: PointerEvent): void => {
    if (this.activePointerId !== event.pointerId) {
      return;
    }
    const mode = this.dragMode;
    this.releasePointer(event.pointerId);
    if (mode === 'slingshot') {
      this.callbacks.onAimCancel?.();
    }
  };

  private readonly handleLostPointerCapture = (event: PointerEvent): void => {
    if (this.activePointerId !== event.pointerId) {
      return;
    }
    const wasSlingshot = this.dragMode === 'slingshot';
    this.activePointerId = null;
    this.dragMode = 'none';
    if (wasSlingshot) {
      this.callbacks.onAimCancel?.();
    }
  };

  private releasePointer(pointerId: number): void {
    this.activePointerId = null;
    this.dragMode = 'none';
    try {
      if (this.canvas.hasPointerCapture(pointerId)) {
        this.canvas.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore synthetic capture release errors
    }
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (isEditableTarget(event.target)) {
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }

    const code = event.code;
    if (
      code === 'KeyA' ||
      code === 'KeyD' ||
      code === 'KeyW' ||
      code === 'KeyS' ||
      code === 'ArrowLeft' ||
      code === 'ArrowRight' ||
      code === 'ArrowUp' ||
      code === 'ArrowDown'
    ) {
      this.heldKeys.add(code);
      return;
    }

    if (event.repeat) {
      return;
    }

    if (code === 'Digit1') {
      this.callbacks.onSelectOrdnanceSlot?.(0);
    } else if (code === 'Digit2') {
      this.callbacks.onSelectOrdnanceSlot?.(1);
    } else if (code === 'Digit3') {
      this.callbacks.onSelectOrdnanceSlot?.(2);
    } else if (code === 'Digit4') {
      this.callbacks.onSelectOrdnanceSlot?.(3);
    } else if (code === 'Space') {
      event.preventDefault();
      this.callbacks.onActionKey?.();
    } else if (code === 'KeyR') {
      this.callbacks.onResetKey?.();
    } else if (code === 'KeyM') {
      this.callbacks.onMuteKey?.();
    } else if (code === 'Escape') {
      if (this.dragMode === 'slingshot') {
        if (this.activePointerId !== null) {
          this.releasePointer(this.activePointerId);
        } else {
          this.dragMode = 'none';
        }
        this.callbacks.onAimCancel?.();
        return;
      }
      this.callbacks.onEscapeKey?.();
    }
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    const removed = this.heldKeys.delete(event.code);
    if (removed && this.heldKeys.size === 0) {
      this.callbacks.onOrbitEnd?.();
    }
  };

  private resetActiveInteraction(): void {
    this.heldKeys.clear();
    if (this.activePointerId !== null) {
      const wasSlingshot = this.dragMode === 'slingshot';
      this.releasePointer(this.activePointerId);
      if (wasSlingshot) {
        this.callbacks.onAimCancel?.();
      }
    } else if (this.dragMode !== 'none') {
      const wasSlingshot = this.dragMode === 'slingshot';
      this.dragMode = 'none';
      if (wasSlingshot) {
        this.callbacks.onAimCancel?.();
      }
    }
  }

  private readonly handleWindowBlur = (): void => {
    this.resetActiveInteraction();
  };

  private readonly handleVisibilityChange = (): void => {
    if (this.visibilityDoc?.hidden) {
      this.resetActiveInteraction();
    }
  };
}
