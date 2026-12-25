export type MaterialKind = 'limestone' | 'concrete' | 'steel' | 'timber' | 'glass' | 'brass';
export type OrdnanceKind = 'slug' | 'breach' | 'resonance' | 'vortex';
export type BlockShape =
  | 'box'
  | 'cylinder'
  | 'arch'
  | 'truss'
  | 'glassPane'
  | 'lantern'
  | 'pillar'
  | 'beam'
  | 'keystone';
export type GamePhase = 'title' | 'aiming' | 'simulating' | 'victory' | 'defeat';
export type LightingMood = 'golden' | 'emerald_noon' | 'amber_dusk' | 'storm_break';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface BlockSpec {
  id: string;
  shape: BlockShape;
  material: MaterialKind;
  position: Vec3;
  size: Vec3; // full width, height, depth (for cylinder/pillar: x=diameter, y=height, z=diameter)
  rotationY?: number;
  isStaticFoundation?: boolean;
  isKeystone?: boolean;
  bondStrengthMultiplier?: number;
}

export interface StageDefinition {
  id: number;
  name: string;
  subtitle: string;
  lightingMood: LightingMood;
  shotBudget: number;
  parShots: number;
  collapseThreshold: number; // e.g., 0.80 (80% non-foundation mass submerged/collapsed)
  allowedOrdnance: OrdnanceKind[];
  foundationHeight: number;
  cameraDistance: number;
  cameraTargetY: number;
  blocks: BlockSpec[];
}

export interface BodyPose {
  id: string;
  position: Vec3;
  rotation: Quat;
  linearSpeed: number;
  submergedRatio: number;
  sleeping: boolean;
  fractured: boolean;
}

export interface ProjectilePose {
  id: string;
  kind: OrdnanceKind;
  position: Vec3;
  rotation: Quat;
  armed: boolean;
  fuseRemaining: number;
}

export interface ContactImpactEvent {
  position: Vec3;
  impulse: number;
  materialA: MaterialKind;
  materialB: MaterialKind;
}

export interface SplashEvent {
  x: number;
  z: number;
  speed: number;
  mass: number;
  radius: number;
}

export interface FractureEvent {
  position: Vec3;
  material: MaterialKind;
  intensity: number;
}

export interface OrdnanceExplosionEvent {
  kind: OrdnanceKind;
  position: Vec3;
  radius: number;
  strength: number;
}

export interface PhysicsStepOutput {
  poses: BodyPose[];
  projectilePoses: ProjectilePose[];
  impacts: ContactImpactEvent[];
  splashes: SplashEvent[];
  fractures: FractureEvent[];
  explosions: OrdnanceExplosionEvent[];
  collapseRatio: number; // 0..1 fraction of destructible mass below sea/collapse datum
  activeBodiesCount: number;
  allSettled: boolean;
}

export interface TrajectoryPrediction {
  points: Vec3[];
  hitPoint: Vec3 | null;
  hitBlockId: string | null;
}

export interface CollapseMetrics {
  collapseRatio: number;
  totalMass: number;
  collapsedMass: number;
  submergedCount: number;
  totalCount: number;
}

export interface RenderStats {
  drawCalls: number;
  triangles: number;
  isWebGL2: boolean;
}

export interface ViewportInfo {
  width: number;
  height: number;
  dpr: number;
}

export interface GameDebugState {
  phase: GamePhase;
  stageIndex: number;
  stageName: string;
  totalStages: number;
  isEndless: boolean;
  shotsRemaining: number;
  shotsUsed: number;
  parShots: number;
  selectedOrdnance: OrdnanceKind;
  collapseRatio: number;
  collapseThreshold: number;
  stars: number;
  score: number;
  muted: boolean;
  drawCalls: number;
  triangles: number;
  isWebGL2: boolean;
  activeBodiesCount: number;
  allSettled: boolean;
  hasArmedBreach: boolean;
  viewport: ViewportInfo;
}

export interface AimScreenCoords {
  slingshotOriginX: number;
  slingshotOriginY: number;
}

export interface GameDebugApi {
  getState(): GameDebugState;
  loadStage(indexOrEndless: number | 'endless', seed?: number): void;
  selectOrdnance(kind: OrdnanceKind): void;
  getAimScreenCoords(): AimScreenCoords;
}

export interface MaterialSpec {
  density: number; // kg/m^3 (Rapier collider density)
  friction: number; // Coulomb friction coefficient [0..1]
  restitution: number; // Bounciness [0..1]
  fractureThreshold: number; // Stress/impulse threshold (N*s) for bond fracture
  buoyancyDensityRatio: number; // density / WATER_DENSITY (< 1 floats, > 1 sinks)
  linearWaterDrag: number; // Hydrodynamic linear damping multiplier when submerged
  angularWaterDrag: number; // Hydrodynamic angular damping multiplier when submerged
}

export interface OrdnanceSpec {
  id: OrdnanceKind;
  label: string;
  launchSpeedMin: number; // m/s
  launchSpeedMax: number; // m/s
  radius: number; // m
  mass: number; // kg
  impulseForce: number; // N*s kinetic/secondary impulse scale
  explosionForce: number; // N*s blast/implosion peak impulse
  blastRadius: number; // m
  fuseTime: number; // s
  restitution: number; // [0..1]
  friction: number; // [0..1]
  gravityScale: number; // multiplier on GRAVITY
}

declare global {
  interface Window {
    __GAME_DEBUG__?: GameDebugApi;
  }
}
