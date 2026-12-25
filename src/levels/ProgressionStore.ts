import { TOTAL_CAMPAIGN_STAGES } from '../core/constants';

export const PROGRESSION_STORAGE_KEY = 'keystone_tidebreaker_progress_v1';

export interface StageProgressRecord {
  stars: 1 | 2 | 3;
  bestScore: number;
  bestCollapseRatio: number;
  bestShotsUsed: number;
}

export interface ProgressionState {
  version: 1;
  highestUnlockedStage: number; // 0-based [0..TOTAL_CAMPAIGN_STAGES - 1]
  stages: Record<number, StageProgressRecord>;
  endlessBestScore: number;
  endlessBestSeed: number | null;
  endlessBestCollapseRatio: number;
  muted: boolean;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createDefaultProgressionState(): ProgressionState {
  return {
    version: 1,
    highestUnlockedStage: 0,
    stages: {},
    endlessBestScore: 0,
    endlessBestSeed: null,
    endlessBestCollapseRatio: 0,
    muted: false,
  };
}

function cloneState(state: ProgressionState): ProgressionState {
  const stages: Record<number, StageProgressRecord> = {};
  for (const key of Object.keys(state.stages)) {
    const idx = Number(key);
    const rec = state.stages[idx];
    if (rec) {
      stages[idx] = { ...rec };
    }
  }
  return {
    version: 1,
    highestUnlockedStage: state.highestUnlockedStage,
    stages,
    endlessBestScore: state.endlessBestScore,
    endlessBestSeed: state.endlessBestSeed,
    endlessBestCollapseRatio: state.endlessBestCollapseRatio,
    muted: state.muted,
  };
}

function sanitizeStageRecord(raw: unknown): StageProgressRecord | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const rawStars = raw.stars;
  const rawScore = raw.bestScore;
  const rawCollapse = raw.bestCollapseRatio;
  const rawShots = raw.bestShotsUsed;

  if (typeof rawStars !== 'number' || !Number.isFinite(rawStars)) {
    return null;
  }

  const stars = clamp(Math.round(rawStars), 1, 3) as 1 | 2 | 3;
  const bestScore =
    typeof rawScore === 'number' && Number.isFinite(rawScore)
      ? Math.max(0, Math.round(rawScore))
      : 0;
  const bestCollapseRatio =
    typeof rawCollapse === 'number' && Number.isFinite(rawCollapse)
      ? clamp(rawCollapse, 0, 1)
      : 0;
  const bestShotsUsed =
    typeof rawShots === 'number' && Number.isFinite(rawShots)
      ? Math.max(1, Math.round(rawShots))
      : 1;

  return {
    stars,
    bestScore,
    bestCollapseRatio,
    bestShotsUsed,
  };
}

export function sanitizeProgressionState(raw: unknown): ProgressionState {
  const base = createDefaultProgressionState();
  if (!isPlainObject(raw)) {
    return base;
  }

  if (typeof raw.highestUnlockedStage === 'number' && Number.isFinite(raw.highestUnlockedStage)) {
    base.highestUnlockedStage = clamp(
      Math.floor(raw.highestUnlockedStage),
      0,
      TOTAL_CAMPAIGN_STAGES - 1,
    );
  }

  if (isPlainObject(raw.stages)) {
    for (const key of Object.keys(raw.stages)) {
      if (FORBIDDEN_KEYS.has(key) || !/^\d+$/.test(key)) {
        continue;
      }
      const idx = Number(key);
      if (!Number.isInteger(idx) || String(idx) !== key || idx < 0 || idx >= TOTAL_CAMPAIGN_STAGES) {
        continue;
      }
      const sanitized = sanitizeStageRecord(raw.stages[key]);
      if (sanitized) {
        base.stages[idx] = sanitized;
      }
    }
  }

  if (typeof raw.endlessBestScore === 'number' && Number.isFinite(raw.endlessBestScore)) {
    base.endlessBestScore = Math.max(0, Math.round(raw.endlessBestScore));
  }

  if (typeof raw.endlessBestSeed === 'number' && Number.isFinite(raw.endlessBestSeed)) {
    base.endlessBestSeed = Math.floor(raw.endlessBestSeed);
  } else {
    base.endlessBestSeed = null;
  }

  if (
    typeof raw.endlessBestCollapseRatio === 'number' &&
    Number.isFinite(raw.endlessBestCollapseRatio)
  ) {
    base.endlessBestCollapseRatio = clamp(raw.endlessBestCollapseRatio, 0, 1);
  }

  if (typeof raw.muted === 'boolean') {
    base.muted = raw.muted;
  }

  return base;
}

function resolveDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      const ls = globalThis.localStorage;
      if (
        ls &&
        typeof ls.getItem === 'function' &&
        typeof ls.setItem === 'function' &&
        typeof ls.removeItem === 'function'
      ) {
        return ls;
      }
    }
  } catch {
    // Sandboxed iframes / Safari private mode may throw SecurityError
  }
  return null;
}

export class ProgressionStore {
  private readonly storage: StorageLike | null;
  private readonly storageKey: string;
  private state: ProgressionState;

  constructor(storage?: StorageLike | null, storageKey = PROGRESSION_STORAGE_KEY) {
    this.storage = storage === undefined ? resolveDefaultStorage() : storage;
    this.storageKey = storageKey;
    this.state = this.loadFromStorage();
  }

  public reload(): ProgressionState {
    this.state = this.loadFromStorage();
    return this.getState();
  }

  public getState(): ProgressionState {
    return cloneState(this.state);
  }

  public getStageRecord(stageIndex: number): StageProgressRecord | null {
    if (!Number.isInteger(stageIndex) || stageIndex < 0 || stageIndex >= TOTAL_CAMPAIGN_STAGES) {
      return null;
    }
    const rec = this.state.stages[stageIndex];
    return rec ? { ...rec } : null;
  }

  public getTotalStars(): number {
    let total = 0;
    for (const key of Object.keys(this.state.stages)) {
      const rec = this.state.stages[Number(key)];
      if (rec) {
        total += rec.stars;
      }
    }
    return total;
  }

  public recordStageVictory(
    stageIndex: number,
    params: { stars: number; score: number; collapseRatio: number; shotsUsed: number },
  ): ProgressionState {
    if (!Number.isInteger(stageIndex) || stageIndex < 0 || stageIndex >= TOTAL_CAMPAIGN_STAGES) {
      return this.getState();
    }

    const stars = clamp(
      Number.isFinite(params.stars) ? Math.round(params.stars) : 1,
      1,
      3,
    ) as 1 | 2 | 3;
    const score = Number.isFinite(params.score) ? Math.max(0, Math.round(params.score)) : 0;
    const collapseRatio = Number.isFinite(params.collapseRatio)
      ? clamp(params.collapseRatio, 0, 1)
      : 0;
    const shotsUsed = Number.isFinite(params.shotsUsed)
      ? Math.max(1, Math.round(params.shotsUsed))
      : 1;

    const prev = this.state.stages[stageIndex];
    if (prev) {
      this.state.stages[stageIndex] = {
        stars: Math.max(prev.stars, stars) as 1 | 2 | 3,
        bestScore: Math.max(prev.bestScore, score),
        bestCollapseRatio: Math.max(prev.bestCollapseRatio, collapseRatio),
        bestShotsUsed: Math.min(prev.bestShotsUsed, shotsUsed),
      };
    } else {
      this.state.stages[stageIndex] = {
        stars,
        bestScore: score,
        bestCollapseRatio: collapseRatio,
        bestShotsUsed: shotsUsed,
      };
    }

    const nextUnlock = Math.min(TOTAL_CAMPAIGN_STAGES - 1, stageIndex + 1);
    if (nextUnlock > this.state.highestUnlockedStage) {
      this.state.highestUnlockedStage = nextUnlock;
    }

    this.persist();
    return this.getState();
  }

  public recordEndlessScore(
    seed: number,
    score: number,
    collapseRatio: number,
  ): ProgressionState {
    const safeScore = Number.isFinite(score) ? Math.max(0, Math.round(score)) : 0;
    const safeCollapse = Number.isFinite(collapseRatio) ? clamp(collapseRatio, 0, 1) : 0;
    const safeSeed = Number.isFinite(seed) ? Math.floor(seed) : null;

    if (safeCollapse > this.state.endlessBestCollapseRatio) {
      this.state.endlessBestCollapseRatio = safeCollapse;
    }
    if (safeScore > this.state.endlessBestScore) {
      this.state.endlessBestScore = safeScore;
      this.state.endlessBestSeed = safeSeed;
    } else if (this.state.endlessBestSeed === null && safeSeed !== null && safeScore > 0) {
      this.state.endlessBestSeed = safeSeed;
    }

    this.persist();
    return this.getState();
  }

  public getMuted(): boolean {
    return this.state.muted;
  }

  public setMuted(muted: boolean): void {
    const next = Boolean(muted);
    if (this.state.muted === next) {
      return;
    }
    this.state.muted = next;
    this.persist();
  }

  public reset(): ProgressionState {
    this.state = createDefaultProgressionState();
    try {
      this.storage?.removeItem(this.storageKey);
    } catch {
      // Ignore storage errors cleanly
    }
    return this.getState();
  }

  private loadFromStorage(): ProgressionState {
    if (!this.storage) {
      return createDefaultProgressionState();
    }
    try {
      const rawText = this.storage.getItem(this.storageKey);
      if (!rawText) {
        return createDefaultProgressionState();
      }
      const parsed: unknown = JSON.parse(rawText);
      return sanitizeProgressionState(parsed);
    } catch {
      return createDefaultProgressionState();
    }
  }

  private persist(): void {
    if (!this.storage) {
      return;
    }
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(this.state));
    } catch {
      // Ignore QuotaExceededError / SecurityError gracefully
    }
  }
}
