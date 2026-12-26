import { Timer } from 'three';
import { FIXED_DT, MAX_FRAME_DT, MAX_SUBSTEPS } from './constants';

export interface GameLoopCallbacks {
  onFixedStep: (fixedDt: number, simTime: number) => void;
  onRender: (alpha: number, frameDt: number, simTime: number) => void;
  onVisibilityChange?: (hidden: boolean) => void;
}

export interface DocumentVisibilityTarget {
  readonly hidden: boolean;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export interface GameLoopOptions {
  fixedDt?: number;
  maxFrameDt?: number;
  maxSubsteps?: number;
  documentTarget?: DocumentVisibilityTarget | null;
}

export interface TickResult {
  clampedDt: number;
  substeps: number;
  alpha: number;
  frozen: boolean;
}

export class GameLoop {
  private readonly callbacks: GameLoopCallbacks;
  private readonly fixedDt: number;
  private readonly maxFrameDt: number;
  private readonly maxSubsteps: number;
  private readonly documentTarget: DocumentVisibilityTarget | null;
  private readonly timer = new Timer();

  private running = false;
  private paused = false;
  private hiddenPaused = false;
  private timeScale = 1.0;
  private hitstopRemaining = 0;
  private accumulator = 0;
  private simTime = 0;
  private rafId: number | null = null;
  private visibilityConnected = false;
  private disposed = false;

  constructor(callbacks: GameLoopCallbacks, options: GameLoopOptions = {}) {
    this.callbacks = callbacks;
    this.fixedDt =
      options.fixedDt !== undefined && Number.isFinite(options.fixedDt) && options.fixedDt > 0
        ? options.fixedDt
        : FIXED_DT;
    this.maxFrameDt =
      options.maxFrameDt !== undefined &&
      Number.isFinite(options.maxFrameDt) &&
      options.maxFrameDt > 0
        ? options.maxFrameDt
        : MAX_FRAME_DT;
    this.maxSubsteps =
      options.maxSubsteps !== undefined &&
      Number.isFinite(options.maxSubsteps) &&
      options.maxSubsteps >= 1
        ? Math.floor(options.maxSubsteps)
        : MAX_SUBSTEPS;

    if (options.documentTarget !== undefined) {
      this.documentTarget = options.documentTarget;
    } else {
      this.documentTarget = typeof document !== 'undefined' ? document : null;
    }
  }

  public start(): void {
    if (this.running || this.disposed) {
      return;
    }

    this.running = true;
    const doc = this.documentTarget;
    const prevHidden = this.hiddenPaused;

    if (doc && !this.visibilityConnected) {
      this.timer.connect(doc as Document);
      doc.addEventListener('visibilitychange', this.handleVisibilityChange);
      this.visibilityConnected = true;
      this.hiddenPaused = Boolean(doc.hidden);
    } else {
      this.hiddenPaused = doc ? Boolean(doc.hidden) : false;
    }

    if (this.hiddenPaused !== prevHidden) {
      this.callbacks.onVisibilityChange?.(this.hiddenPaused);
    }

    if (!this.running || this.disposed) {
      return;
    }
    this.timer.reset();
    this.scheduleNextFrame();
  }

  public stop(): void {
    if (!this.running && this.rafId === null && !this.visibilityConnected) {
      return;
    }

    this.running = false;
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;

    if (this.visibilityConnected) {
      this.timer.disconnect();
      this.documentTarget?.removeEventListener('visibilitychange', this.handleVisibilityChange);
      this.visibilityConnected = false;
    }
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stop();
    this.timer.dispose();
  }

  public setPaused(paused: boolean): void {
    if (this.paused === paused) {
      return;
    }
    this.paused = paused;
    if (!paused) {
      this.timer.reset();
    }
  }

  public isPaused(): boolean {
    return this.paused || this.hiddenPaused;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public setTimeScale(scale: number): void {
    if (!Number.isFinite(scale)) {
      return;
    }
    this.timeScale = Math.max(0, Math.min(scale, 4));
  }

  public getTimeScale(): number {
    return this.timeScale;
  }

  public triggerHitstop(durationSec: number): void {
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      return;
    }
    this.hitstopRemaining = Math.max(this.hitstopRemaining, durationSec);
  }

  public getHitstopRemaining(): number {
    return this.hitstopRemaining;
  }

  public resetSimulationTime(): void {
    this.accumulator = 0;
    this.simTime = 0;
    this.hitstopRemaining = 0;
    this.timer.reset();
  }

  public getSimTime(): number {
    return this.simTime;
  }

  /**
   * Executes one deterministic frame step with clamped dt, real-time hitstop,
   * scaled fixed-timestep accumulator, and interpolation alpha in [0, 1).
   */
  public tick(rawFrameDtSec: number): TickResult {
    const clampedDt = Number.isFinite(rawFrameDtSec)
      ? Math.max(0, Math.min(rawFrameDtSec, this.maxFrameDt))
      : 0;

    if (this.disposed || this.paused || this.hiddenPaused) {
      return {
        clampedDt: 0,
        substeps: 0,
        alpha: this.accumulator / this.fixedDt,
        frozen: true,
      };
    }

    let effectiveDt = clampedDt;
    let frozen = false;
    if (this.hitstopRemaining > 0) {
      if (effectiveDt <= this.hitstopRemaining) {
        this.hitstopRemaining -= effectiveDt;
        effectiveDt = 0;
        frozen = true;
      } else {
        effectiveDt -= this.hitstopRemaining;
        this.hitstopRemaining = 0;
      }
    }

    const stepEpsilon = Math.min(1e-9, this.fixedDt * 1e-6);
    let substeps = 0;

    const wasRunning = this.running;

    if (!frozen && effectiveDt > 0 && this.timeScale > 0) {
      this.accumulator += effectiveDt * this.timeScale;

      while (this.accumulator + stepEpsilon >= this.fixedDt && substeps < this.maxSubsteps) {
        this.accumulator = Math.max(0, this.accumulator - this.fixedDt);
        this.simTime += this.fixedDt;
        this.callbacks.onFixedStep(this.fixedDt, this.simTime);
        substeps++;
        if (this.disposed || this.paused || this.hiddenPaused || (wasRunning && !this.running)) {
          this.accumulator = 0;
          return {
            clampedDt,
            substeps,
            alpha: 0,
            frozen: true,
          };
        }
        if (this.hitstopRemaining > 0 || this.timeScale <= 0) {
          this.accumulator = 0;
          frozen = true;
          break;
        }
      }

      // Prevent spiral-of-death & guarantee alpha strictly in [0, 1) without leaking epsilon remainder
      if (this.accumulator + stepEpsilon >= this.fixedDt) {
        this.accumulator = 0;
      }
    }

    const alpha = this.accumulator / this.fixedDt;
    const renderSimTime = this.simTime + this.accumulator;
    this.callbacks.onRender(alpha, clampedDt, renderSimTime);

    return {
      clampedDt,
      substeps,
      alpha,
      frozen,
    };
  }

  private scheduleNextFrame(): void {
    if (!this.running || this.disposed || typeof requestAnimationFrame !== 'function') {
      return;
    }
    this.rafId = requestAnimationFrame(this.rafCallback);
  }

  private readonly rafCallback = (timestamp: number): void => {
    this.rafId = null;
    if (!this.running) {
      return;
    }

    this.timer.update(timestamp);
    const rawDelta = this.timer.getDelta();
    this.tick(rawDelta);

    if (this.running) {
      this.scheduleNextFrame();
    }
  };

  private readonly handleVisibilityChange = (): void => {
    if (this.disposed) {
      return;
    }
    const hidden = Boolean(this.documentTarget?.hidden);
    if (hidden === this.hiddenPaused) {
      return;
    }

    this.hiddenPaused = hidden;
    if (!hidden) {
      this.timer.reset();
    }
    this.callbacks.onVisibilityChange?.(hidden);
  };
}
