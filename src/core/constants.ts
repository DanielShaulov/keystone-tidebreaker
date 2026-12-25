import type { MaterialKind, MaterialSpec, OrdnanceKind, OrdnanceSpec } from './types';

// Fixed-timestep & ProMotion interpolation budgets
export const FIXED_DT = 1 / 60;
export const MAX_FRAME_DT = 0.05;
export const MAX_SUBSTEPS = 4;

// Core physical constants (SI units)
export const GRAVITY = -9.81;
export const WATER_DENSITY = 1025;

// Mobile GPU & render budgets
export const MAX_DPR = 2;
export const MOBILE_SHADOW_MAP_SIZE = 1024;
export const DESKTOP_SHADOW_MAP_SIZE = 2048;
export const MAX_DRAW_CALLS = 100;
export const TARGET_DRAW_CALLS = 60;
export const MAX_TRIANGLES = 150_000;
export const MAX_SPLASH_RIPPLES = 16;

// iPhone 18 Pro portrait reference & touch ergonomics
export const IPHONE_18_PRO_WIDTH = 402;
export const IPHONE_18_PRO_HEIGHT = 874;
export const EDGE_SAFE_MARGIN_PX = 24;
export const MIN_SLINGSHOT_DRAG_PX = 18;
export const MAX_SLINGSHOT_DRAG_PX = 140;

// Game feel, settling & campaign rules
export const COLLAPSE_CAM_TIMESCALE = 0.45;
export const DEFAULT_HITSTOP_SEC = 0.03;
export const SETTLE_SPEED_THRESHOLD = 0.18;
export const SETTLE_DURATION_SEC = 0.65;
export const DEFAULT_COLLAPSE_THRESHOLD = 0.8;
export const TOTAL_CAMPAIGN_STAGES = 12;

export const MATERIALS: Readonly<Record<MaterialKind, MaterialSpec>> = Object.freeze({
  limestone: Object.freeze({
    density: 2250,
    friction: 0.72,
    restitution: 0.08,
    fractureThreshold: 14_000,
    buoyancyDensityRatio: 2250 / WATER_DENSITY,
    linearWaterDrag: 2.6,
    angularWaterDrag: 2.2,
  }),
  concrete: Object.freeze({
    density: 2400,
    friction: 0.78,
    restitution: 0.06,
    fractureThreshold: 22_000,
    buoyancyDensityRatio: 2400 / WATER_DENSITY,
    linearWaterDrag: 2.8,
    angularWaterDrag: 2.4,
  }),
  steel: Object.freeze({
    density: 4200,
    friction: 0.52,
    restitution: 0.28,
    fractureThreshold: 38_000,
    buoyancyDensityRatio: 4200 / WATER_DENSITY,
    linearWaterDrag: 2.2,
    angularWaterDrag: 1.9,
  }),
  timber: Object.freeze({
    density: 620,
    friction: 0.62,
    restitution: 0.16,
    fractureThreshold: 9_500,
    buoyancyDensityRatio: 620 / WATER_DENSITY,
    linearWaterDrag: 3.4,
    angularWaterDrag: 3.0,
  }),
  glass: Object.freeze({
    density: 1850,
    friction: 0.35,
    restitution: 0.12,
    fractureThreshold: 3_200,
    buoyancyDensityRatio: 1850 / WATER_DENSITY,
    linearWaterDrag: 3.0,
    angularWaterDrag: 2.8,
  }),
  brass: Object.freeze({
    density: 3600,
    friction: 0.48,
    restitution: 0.32,
    fractureThreshold: 28_000,
    buoyancyDensityRatio: 3600 / WATER_DENSITY,
    linearWaterDrag: 2.3,
    angularWaterDrag: 2.0,
  }),
});

export const ORDNANCE: Readonly<Record<OrdnanceKind, OrdnanceSpec>> = Object.freeze({
  slug: Object.freeze({
    id: 'slug',
    label: 'Tungsten Slug',
    launchSpeedMin: 18,
    launchSpeedMax: 46,
    radius: 0.42,
    mass: 950,
    impulseForce: 36_000,
    explosionForce: 18_000,
    blastRadius: 1.8,
    fuseTime: 0,
    restitution: 0.15,
    friction: 0.4,
    gravityScale: 1.0,
  }),
  breach: Object.freeze({
    id: 'breach',
    label: 'Breach Charge',
    launchSpeedMin: 15,
    launchSpeedMax: 38,
    radius: 0.38,
    mass: 260,
    impulseForce: 12_000,
    explosionForce: 68_000,
    blastRadius: 7.5,
    fuseTime: 1.2,
    restitution: 0.05,
    friction: 0.9,
    gravityScale: 1.0,
  }),
  resonance: Object.freeze({
    id: 'resonance',
    label: 'Resonance Impactor',
    launchSpeedMin: 20,
    launchSpeedMax: 44,
    radius: 0.45,
    mass: 520,
    impulseForce: 28_000,
    explosionForce: 24_000,
    blastRadius: 3.5,
    fuseTime: 3.5,
    restitution: 0.92,
    friction: 0.12,
    gravityScale: 0.85,
  }),
  vortex: Object.freeze({
    id: 'vortex',
    label: 'Vortex Imploder',
    launchSpeedMin: 14,
    launchSpeedMax: 36,
    radius: 0.44,
    mass: 320,
    impulseForce: 16_000,
    explosionForce: 54_000,
    blastRadius: 9.5,
    fuseTime: 0.85,
    restitution: 0.1,
    friction: 0.5,
    gravityScale: 0.95,
  }),
});
