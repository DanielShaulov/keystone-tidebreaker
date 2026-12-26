import * as THREE from 'three';
import { MAX_SPLASH_RIPPLES } from '../core/constants';
import type { LightingMood } from '../core/types';
import { SEA_LEVEL, WAVE_COMPONENTS } from '../core/waveMath';

const OCEAN_RADIUS = 240.0;
const RADIAL_RINGS = 88;
const ANGULAR_SEGMENTS = 96;
const RIPPLE_LIFETIME = 4.2;
const RIPPLE_INACTIVE_TIME = -1000;
const DEFAULT_FOUNDATION_RADIUS = 6.2;
const WAVE_COUNT = WAVE_COMPONENTS.length;
const MAX_FLOAT32_COORD = 1e6;

function isSafeFloat32Coord(v: number): boolean {
  return Number.isFinite(v) && Math.abs(v) <= MAX_FLOAT32_COORD && Number.isFinite(Math.fround(v));
}

interface OceanMoodPalette {
  readonly sunDir: readonly [number, number, number];
  readonly sunColor: number;
  readonly hemiColor: number;
  readonly zenithColor: number;
  readonly horizonColor: number;
  readonly seaBounceColor: number;
  readonly fogColor: number;
  readonly fogDensity: number;
  readonly shallowColor: number;
  readonly deepColor: number;
  readonly abyssColor: number;
  readonly sssColor: number;
  readonly foamColor: number;
}

const OCEAN_MOOD_PALETTES: Readonly<Record<LightingMood, OceanMoodPalette>> = {
  golden: {
    sunDir: [0.58, 0.42, 0.7],
    sunColor: 0xffd6a3,
    hemiColor: 0x8ec5f0,
    zenithColor: 0x1c4e82,
    horizonColor: 0xf5b878,
    seaBounceColor: 0x0d4a48,
    fogColor: 0xc8b8a4,
    fogDensity: 0.0046,
    shallowColor: 0x2ec4b6,
    deepColor: 0x0a6c66,
    abyssColor: 0x042830,
    sssColor: 0x1ce0a8,
    foamColor: 0xf5f0e6,
  },
  emerald_noon: {
    sunDir: [0.35, 0.84, 0.42],
    sunColor: 0xfff6e5,
    hemiColor: 0x9cd8ff,
    zenithColor: 0x1662a8,
    horizonColor: 0x9dd8e6,
    seaBounceColor: 0x0b5e5a,
    fogColor: 0x9ecfd9,
    fogDensity: 0.0038,
    shallowColor: 0x35dfd0,
    deepColor: 0x097a72,
    abyssColor: 0x04323b,
    sssColor: 0x28f2be,
    foamColor: 0xf7fbfc,
  },
  amber_dusk: {
    sunDir: [-0.68, 0.24, 0.69],
    sunColor: 0xff9452,
    hemiColor: 0x6a6298,
    zenithColor: 0x182048,
    horizonColor: 0xff844b,
    seaBounceColor: 0x0c2c38,
    fogColor: 0x8c6864,
    fogDensity: 0.0056,
    shallowColor: 0x248c8a,
    deepColor: 0x0a464e,
    abyssColor: 0x051b26,
    sssColor: 0x28b89a,
    foamColor: 0xf0d6c2,
  },
  storm_break: {
    sunDir: [-0.45, 0.52, 0.72],
    sunColor: 0xe4eef8,
    hemiColor: 0x748ea3,
    zenithColor: 0x1d2d3e,
    horizonColor: 0x8aa6b5,
    seaBounceColor: 0x0c3238,
    fogColor: 0x5d7482,
    fogDensity: 0.0064,
    shallowColor: 0x2a8e8a,
    deepColor: 0x0d4c52,
    abyssColor: 0x061f29,
    sssColor: 0x38b8a4,
    foamColor: 0xdce6ec,
  },
};

interface OceanUniforms {
  uTime: THREE.IUniform<number>;
  uSeaLevel: THREE.IUniform<number>;
  uFoundationRadius: THREE.IUniform<number>;
  uWaveA: THREE.IUniform<THREE.Vector4[]>;
  uWaveB: THREE.IUniform<THREE.Vector4[]>;
  uRipples: THREE.IUniform<THREE.Vector4[]>;
  uSunDir: THREE.IUniform<THREE.Vector3>;
  uSunColor: THREE.IUniform<THREE.Color>;
  uHemiColor: THREE.IUniform<THREE.Color>;
  uZenithColor: THREE.IUniform<THREE.Color>;
  uHorizonColor: THREE.IUniform<THREE.Color>;
  uSeaBounceColor: THREE.IUniform<THREE.Color>;
  uFogColor: THREE.IUniform<THREE.Color>;
  uFogDensity: THREE.IUniform<number>;
  uShallowColor: THREE.IUniform<THREE.Color>;
  uDeepColor: THREE.IUniform<THREE.Color>;
  uAbyssColor: THREE.IUniform<THREE.Color>;
  uSssColor: THREE.IUniform<THREE.Color>;
  uFoamColor: THREE.IUniform<THREE.Color>;
  [uniform: string]: THREE.IUniform<unknown>;
}

const OCEAN_VERTEX_SHADER = `
#define WAVE_COUNT ${WAVE_COUNT}
#define RIPPLE_COUNT ${MAX_SPLASH_RIPPLES}

uniform float uTime;
uniform float uSeaLevel;
uniform vec4 uWaveA[WAVE_COUNT];
uniform vec4 uWaveB[WAVE_COUNT];
uniform vec4 uRipples[RIPPLE_COUNT];

varying vec3 vWorldPos;
varying vec3 vGerstnerNormal;
varying float vJacobian;
varying float vRestRadius;
varying vec2 vRestXZ;

void main() {
  float x0 = position.x;
  float z0 = position.z;
  float restRadius = length(vec2(x0, z0));
  vRestRadius = restRadius;
  vRestXZ = vec2(x0, z0);

  // Exact 1:1 parity with src/core/waveMath.ts across foreground ROI_OCEAN (viewDist <= 27m);
  // smoothly damp behind-tower grazing wave bobbing (viewDist 27..42m) where normals are already flattened.
  float farAtten = 1.0 - smoothstep(180.0, 235.0, restRadius);
  float vViewDist = length(cameraPosition - vec3(x0, uSeaLevel, z0));
  float waveAtten = farAtten * (1.0 - 0.92 * smoothstep(27.0, 42.0, vViewDist));

  vec3 disp = vec3(x0, uSeaLevel, z0);
  vec3 tx = vec3(1.0, 0.0, 0.0);
  vec3 tz = vec3(0.0, 0.0, 1.0);

  for (int i = 0; i < WAVE_COUNT; i++) {
    vec4 pA = uWaveA[i]; // (dirX, dirZ, amplitude, k)
    vec4 pB = uWaveB[i]; // (omega, horizAmp, kAmp, steepness)
    float phase = pA.w * (pA.x * x0 + pA.y * z0) - pB.x * uTime;
    float s = sin(phase);
    float c = cos(phase);

    disp.x += pB.y * pA.x * c * waveAtten;
    disp.z += pB.y * pA.y * c * waveAtten;
    disp.y += pA.z * s * waveAtten;

    float sSin = pB.w * s * waveAtten;
    float kACos = pB.z * c * waveAtten;

    tx.x -= sSin * pA.x * pA.x;
    tx.y += kACos * pA.x;
    tx.z -= sSin * pA.x * pA.y;

    tz.x -= sSin * pA.x * pA.y;
    tz.y += kACos * pA.y;
    tz.z -= sSin * pA.y * pA.y;
  }

  // Subtle physical vertical displacement from live radial splash ripples
  float rippleHeight = 0.0;
  for (int i = 0; i < RIPPLE_COUNT; i++) {
    vec4 rip = uRipples[i];
    float age = uTime - rip.z;
    if (rip.w > 0.001 && age > 0.0 && age < 4.2) {
      float dist = length(disp.xz - rip.xy);
      float band = dist - age * 5.4;
      float width = 0.85 + age * 0.45;
      float env = exp(-(band * band) / (width * width)) * exp(-age * 0.82) * (1.0 - smoothstep(3.2, 4.2, age));
      rippleHeight += rip.w * env * sin(band * 3.8) * 0.16;
    }
  }
  disp.y += rippleHeight * farAtten;

  vec3 nRaw = cross(tz, tx);
  float nLen = length(nRaw);
  vGerstnerNormal = nLen > 0.0001 ? (nRaw / nLen) : vec3(0.0, 1.0, 0.0);
  vJacobian = tx.x * tz.z - tx.z * tz.x;

  vec4 worldPosition = modelMatrix * vec4(disp, 1.0);
  vWorldPos = worldPosition.xyz;
  gl_Position = projectionMatrix * viewMatrix * worldPosition;
}
`;

const OCEAN_FRAGMENT_SHADER = `
#define RIPPLE_COUNT ${MAX_SPLASH_RIPPLES}

uniform float uTime;
uniform float uSeaLevel;
uniform float uFoundationRadius;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uHemiColor;
uniform vec3 uZenithColor;
uniform vec3 uHorizonColor;
uniform vec3 uSeaBounceColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform vec3 uShallowColor;
uniform vec3 uDeepColor;
uniform vec3 uAbyssColor;
uniform vec3 uSssColor;
uniform vec3 uFoamColor;
uniform vec4 uRipples[RIPPLE_COUNT];

varying vec3 vWorldPos;
varying vec3 vGerstnerNormal;
varying float vJacobian;
varying float vRestRadius;
varying vec2 vRestXZ;

vec3 safeNormalize(vec3 v, vec3 fallback) {
  float len = length(v);
  return len > 0.0001 ? (v / len) : fallback;
}

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

// Analytical value noise + gradient (zero texture samplers)
vec3 valueNoiseGrad(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);

  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));

  float k0 = a;
  float k1 = b - a;
  float k2 = c - a;
  float k3 = a - b - c + d;

  float val = k0 + k1 * u.x + k2 * u.y + k3 * u.x * u.y;
  vec2 grad = du * vec2(k1 + k3 * u.y, k2 + k3 * u.x);
  return vec3(val, grad);
}

vec3 evaluateSkyColor(vec3 dir, vec3 sunDir) {
  float up = max(dir.y, 0.0);
  float horizonFactor = pow(max(1.0 - up, 0.0), 2.4);
  vec3 skyColor = mix(uZenithColor, uHorizonColor, horizonFactor);

  float haze = exp(-abs(dir.y) * 9.5);
  skyColor = mix(skyColor, uHorizonColor * 1.15, haze * 0.42);

  if (dir.y < 0.0) {
    float downT = smoothstep(0.0, 0.45, -dir.y);
    skyColor = mix(uHorizonColor * 0.85, uSeaBounceColor, downT);
  }

  float sunDot = max(dot(dir, sunDir), 0.0);
  float mie = pow(sunDot, 12.0) * 0.65 + pow(sunDot, 64.0) * 0.45;
  skyColor += uSunColor * mie;
  return skyColor;
}

void main() {
  vec3 toCam = cameraPosition - vWorldPos;
  float viewDist = length(toCam);
  vec3 V = viewDist > 0.0001 ? (toCam / viewDist) : vec3(0.0, 1.0, 0.0);
  vec3 L = safeNormalize(uSunDir, vec3(0.58, 0.42, 0.70));

  vec2 xz = vWorldPos.xz;

  // 1. Multi-octave animated procedural micro-ripple normal perturbation
  // Smoothly filter sub-pixel ripples and far-field wave slopes with distance to prevent
  // grazing-angle Fresnel aliasing behind the monument while preserving full foreground motion.
  float microFade = 1.0 - smoothstep(12.0, 28.0, viewDist);
  float fineFade = 1.0 - smoothstep(8.0, 24.0, viewDist);
  float farWaveNormFade = 1.0 - smoothstep(18.0, 30.0, viewDist);

  vec3 n1 = valueNoiseGrad(xz * 0.58 + vec2(uTime * 0.42, uTime * 0.27));
  vec3 n2 = valueNoiseGrad(xz * 1.32 + vec2(-uTime * 0.36, uTime * 0.49));
  vec3 n3 = valueNoiseGrad(xz * 2.75 + vec2(uTime * 0.54, -uTime * 0.41));

  vec2 microGrad =
    (n1.yz * 0.095 + n2.yz * 0.055) * microFade +
    (n3.yz * 0.032) * fineFade;

  // 2. Live expanding radial splash ripples (normal gradient + concentric foam ring)
  vec2 rippleGrad = vec2(0.0);
  float rippleFoam = 0.0;
  for (int i = 0; i < RIPPLE_COUNT; i++) {
    vec4 rip = uRipples[i];
    float age = uTime - rip.z;
    if (rip.w > 0.001 && age > 0.0 && age < 4.2) {
      vec2 d = xz - rip.xy;
      float dist = length(d);
      float band = dist - age * 5.4;
      float width = 0.85 + age * 0.45;
      float invW2 = 1.0 / (width * width);
      float env = exp(-(band * band) * invW2) * exp(-age * 0.82) * (1.0 - smoothstep(3.2, 4.2, age));
      float amp = rip.w * env;
      if (amp > 0.002) {
        float kRip = 3.8;
        float phase = band * kRip;
        float s = sin(phase);
        float c = cos(phase);
        vec2 rDir = d / max(dist, 0.001);
        float dHdr = amp * (c * kRip - s * (2.0 * band * invW2)) * 0.24;
        rippleGrad += rDir * dHdr;

        float ringBand = band + 0.18;
        float leadingRing = exp(-(ringBand * ringBand) / (0.42 + age * 0.36));
        rippleFoam += rip.w * leadingRing * exp(-age * 1.15) * 0.72;
      }
    }
  }

  vec3 rawGerstnerN = safeNormalize(vGerstnerNormal, vec3(0.0, 1.0, 0.0));
  vec3 baseN = safeNormalize(
    mix(vec3(0.0, 1.0, 0.0), rawGerstnerN, farWaveNormFade),
    vec3(0.0, 1.0, 0.0)
  );
  vec3 N = safeNormalize(
    baseN + vec3(-(microGrad.x + rippleGrad.x), 0.0, -(microGrad.y + rippleGrad.y)),
    vec3(0.0, 1.0, 0.0)
  );

  // 3. Analytical coastal shoal bathymetry & Beer-Lambert emerald depth absorption
  // Anchor seabed reef bathymetry to stationary rest coordinates (vRestXZ / vRestRadius)
  // so the underwater shoal remains fixed on the ocean floor as surface waves roll above it.
  vec3 reefN = valueNoiseGrad(vRestXZ * 0.075);
  float reefOffset = (reefN.x - 0.5) * 2.4;
  float shoalT = smoothstep(uFoundationRadius - 1.0, uFoundationRadius + 20.0, vRestRadius + reefOffset);
  float waterDepth = mix(0.85, 16.5, pow(shoalT, 1.35)) + smoothstep(26.0, 105.0, vRestRadius) * 22.0;
  waterDepth = max(0.35, waterDepth + (vWorldPos.y - uSeaLevel) * farWaveNormFade);

  float towerAo = mix(0.62, 1.0, smoothstep(uFoundationRadius - 1.5, uFoundationRadius + 4.5, vRestRadius));

  vec3 absorption = exp(-vec3(0.42, 0.095, 0.13) * waterDepth);
  vec3 seabedScatter = mix(uShallowColor * 1.12, uDeepColor, smoothstep(0.6, 5.2, waterDepth));
  vec3 refractedBody = mix(uAbyssColor, seabedScatter, absorption) * towerAo;

  // 4. Emerald subsurface wave-crest scattering
  float NdotV = max(dot(N, V), 0.0);
  float NdotL = max(dot(N, L), 0.0);
  float crestHeight = clamp(((vWorldPos.y - uSeaLevel) * farWaveNormFade + 0.35) / 1.15, 0.0, 1.0);
  vec3 sssDir = safeNormalize(-L + N * 0.45, vec3(0.0, 1.0, 0.0));
  float sssView = pow(max(dot(V, sssDir), 0.0), 3.2);
  float sssUp = pow(NdotL, 1.5) * 0.32;
  vec3 sssGlow = uSssColor * uSunColor * (sssView * 0.88 + sssUp) * crestHeight * (0.35 + 0.65 * (1.0 - NdotV)) * (0.2 + 0.8 * farWaveNormFade);

  // 5. Schlick Fresnel (F0 = 0.02, multiply chain) + Dual-Lobe HDR sun specular glints
  float oneMinusNdotV = 1.0 - NdotV;
  float om2 = oneMinusNdotV * oneMinusNdotV;
  float fresnel = 0.02 + 0.98 * (om2 * om2 * oneMinusNdotV);

  vec3 R = reflect(-V, N);
  R.y = max(R.y, 0.015);
  vec3 skyRefl = evaluateSkyColor(safeNormalize(R, vec3(0.0, 1.0, 0.0)), L);

  vec3 H = safeNormalize(L + V, vec3(0.0, 1.0, 0.0));
  float NdotH = max(dot(N, H), 0.0);
  float specBroad = pow(NdotH, 96.0) * 0.55;
  float specSparkle = pow(NdotH, 640.0) * 2.85 * mix(1.0, 0.06, smoothstep(18.0, 30.0, viewDist));
  vec3 specular = uSunColor * (specBroad + specSparkle) * (0.25 + 0.75 * NdotL) * (0.35 + 0.65 * fresnel);

  vec3 waterSurface = mix(refractedBody + sssGlow, skyRefl, fresnel) + specular;

  // 6. Foundation shoreline contact foam + Jacobian crest whitecaps + splash ripple foam
  float foamNoise = n1.x * 0.55 + n2.x * 0.32 + n3.x * 0.13;
  float shoreDist = abs(vRestRadius - (uFoundationRadius + 0.35));
  float shoreSurge = sin(vRestRadius * 2.5 - uTime * 1.6 + foamNoise * 2.2) * 0.5 + 0.5;
  float shoreRing = (1.0 - smoothstep(0.0, 2.2, shoreDist)) * smoothstep(0.32, 0.78, foamNoise * 0.75 + shoreSurge * 0.25);
  float innerWash = (1.0 - smoothstep(uFoundationRadius - 0.6, uFoundationRadius + 1.3, vRestRadius)) * 0.36;

  float crestMask = (1.0 - smoothstep(0.44, 0.68, vJacobian)) * smoothstep(0.36, 0.78, foamNoise) * farWaveNormFade;
  float foamDistFade = 1.0 - smoothstep(18.0, 30.0, viewDist);
  float shoreBaseFade = 1.0 - smoothstep(28.0, 52.0, viewDist);
  float totalFoam = clamp((shoreRing * 0.82 + crestMask * 0.65) * foamDistFade + innerWash * shoreBaseFade + rippleFoam, 0.0, 1.0);

  vec3 foamLit = uFoamColor * (uHemiColor * 0.50 + uSunColor * (0.55 + 0.45 * NdotL));
  vec3 litOcean = mix(waterSurface, foamLit, totalFoam);

  // 7. Two-stage seamless horizon blend matching SceneManager FogExp2 + SkyDome
  float fogFactor = clamp(1.0 - exp(-uFogDensity * uFogDensity * viewDist * viewDist), 0.0, 1.0);
  vec3 fogged = mix(litOcean, uFogColor, fogFactor);

  vec3 horizonSky = evaluateSkyColor(-V, L);
  float edgeBlend = smoothstep(145.0, 236.0, vRestRadius);
  vec3 finalColor = mix(fogged, horizonSky, edgeBlend);

  gl_FragColor = vec4(finalColor, 1.0);
}
`;

function createRadialOceanGeometry(): THREE.BufferGeometry {
  const vertexCount = 1 + RADIAL_RINGS * ANGULAR_SEGMENTS;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);

  // Center pole vertex 0
  positions[0] = 0;
  positions[1] = SEA_LEVEL;
  positions[2] = 0;
  normals[0] = 0;
  normals[1] = 1;
  normals[2] = 0;

  let vOffset = 3;
  for (let ringIdx = 1; ringIdx <= RADIAL_RINGS; ringIdx++) {
    const u = ringIdx / RADIAL_RINGS;
    const radius = OCEAN_RADIUS * (0.16 * u + 0.84 * Math.pow(u, 3.2));

    for (let seg = 0; seg < ANGULAR_SEGMENTS; seg++) {
      const theta = (seg / ANGULAR_SEGMENTS) * Math.PI * 2;
      positions[vOffset] = radius * Math.cos(theta);
      positions[vOffset + 1] = SEA_LEVEL;
      positions[vOffset + 2] = radius * Math.sin(theta);

      normals[vOffset] = 0;
      normals[vOffset + 1] = 1;
      normals[vOffset + 2] = 0;
      vOffset += 3;
    }
  }

  const triangleCount = ANGULAR_SEGMENTS + (RADIAL_RINGS - 1) * ANGULAR_SEGMENTS * 2;
  const indices = new Uint16Array(triangleCount * 3);
  const ringVertex = (ringIdx: number, segIdx: number): number =>
    1 + (ringIdx - 1) * ANGULAR_SEGMENTS + (segIdx % ANGULAR_SEGMENTS);

  let iOffset = 0;

  // Inner fan (strictly +Y CCW upward winding)
  for (let s = 0; s < ANGULAR_SEGMENTS; s++) {
    const next = (s + 1) % ANGULAR_SEGMENTS;
    indices[iOffset++] = 0;
    indices[iOffset++] = ringVertex(1, next);
    indices[iOffset++] = ringVertex(1, s);
  }

  // Concentric quad rings (strictly +Y CCW upward winding)
  for (let r = 1; r < RADIAL_RINGS; r++) {
    for (let s = 0; s < ANGULAR_SEGMENTS; s++) {
      const next = (s + 1) % ANGULAR_SEGMENTS;
      const i0 = ringVertex(r, s);
      const i1 = ringVertex(r, next);
      const o0 = ringVertex(r + 1, s);
      const o1 = ringVertex(r + 1, next);

      indices[iOffset++] = i0;
      indices[iOffset++] = i1;
      indices[iOffset++] = o0;

      indices[iOffset++] = i1;
      indices[iOffset++] = o1;
      indices[iOffset++] = o0;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.boundingBox = new THREE.Box3(
    new THREE.Vector3(-OCEAN_RADIUS, SEA_LEVEL - 2, -OCEAN_RADIUS),
    new THREE.Vector3(OCEAN_RADIUS, SEA_LEVEL + 2, OCEAN_RADIUS),
  );
  geo.boundingSphere = new THREE.Sphere(
    new THREE.Vector3(0, SEA_LEVEL, 0),
    OCEAN_RADIUS + 8,
  );
  return geo;
}

export class OceanRenderer {
  public readonly mesh: THREE.Mesh;

  private readonly geometry: THREE.BufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly uniforms: OceanUniforms;
  private readonly ripples: THREE.Vector4[];
  private disposed = false;

  constructor(scene: THREE.Scene, initialMood: LightingMood = 'golden') {
    this.geometry = createRadialOceanGeometry();

    const waveA: THREE.Vector4[] = [];
    const waveB: THREE.Vector4[] = [];
    const twoPi = Math.PI * 2;
    for (let i = 0; i < WAVE_COMPONENTS.length; i++) {
      const w = WAVE_COMPONENTS[i]!;
      const k = twoPi / w.wavelength;
      const omega = k * w.speed;
      const horizAmp = w.steepness / k;
      const kAmp = k * w.amplitude;
      waveA.push(new THREE.Vector4(w.dirX, w.dirZ, w.amplitude, k));
      waveB.push(new THREE.Vector4(omega, horizAmp, kAmp, w.steepness));
    }

    this.ripples = Array.from(
      { length: MAX_SPLASH_RIPPLES },
      () => new THREE.Vector4(0, 0, RIPPLE_INACTIVE_TIME, 0),
    );

    this.uniforms = {
      uTime: { value: 0 },
      uSeaLevel: { value: SEA_LEVEL },
      uFoundationRadius: { value: DEFAULT_FOUNDATION_RADIUS },
      uWaveA: { value: waveA },
      uWaveB: { value: waveB },
      uRipples: { value: this.ripples },
      uSunDir: { value: new THREE.Vector3(0.58, 0.42, 0.7).normalize() },
      uSunColor: { value: new THREE.Color(0xffd6a3) },
      uHemiColor: { value: new THREE.Color(0x8ec5f0) },
      uZenithColor: { value: new THREE.Color(0x1c4e82) },
      uHorizonColor: { value: new THREE.Color(0xf5b878) },
      uSeaBounceColor: { value: new THREE.Color(0x0d4a48) },
      uFogColor: { value: new THREE.Color(0xc8b8a4) },
      uFogDensity: { value: 0.0046 },
      uShallowColor: { value: new THREE.Color(0x2ec4b6) },
      uDeepColor: { value: new THREE.Color(0x0a6c66) },
      uAbyssColor: { value: new THREE.Color(0x042830) },
      uSssColor: { value: new THREE.Color(0x1ce0a8) },
      uFoamColor: { value: new THREE.Color(0xf5f0e6) },
    };

    this.material = new THREE.ShaderMaterial({
      name: 'ocean_shader_material',
      uniforms: this.uniforms,
      vertexShader: OCEAN_VERTEX_SHADER,
      fragmentShader: OCEAN_FRAGMENT_SHADER,
      toneMapped: false,
      fog: false,
      transparent: false,
      depthWrite: true,
      side: THREE.FrontSide,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'emerald_ocean';
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 0;

    this.setLightingMood(initialMood);
    scene.add(this.mesh);
  }

  /**
   * Injects an expanding radial splash ripple into the 16-slot GPU uniform ring buffer
   * using zero-allocation inactive/expired preference and lowest-energy eviction.
   */
  public addRipple(x: number, z: number, strength: number, timeSec: number): void {
    if (this.disposed) return;
    if (
      !isSafeFloat32Coord(x) ||
      !isSafeFloat32Coord(z) ||
      !Number.isFinite(strength) ||
      !isSafeFloat32Coord(timeSec) ||
      strength <= 0
    ) {
      return;
    }

    const clampedStrength = Math.min(2.5, Math.max(0.05, strength));
    let targetIndex = -1;
    let lowestEnergy = Infinity;
    let oldestStartTime = Infinity;

    for (let i = 0; i < MAX_SPLASH_RIPPLES; i++) {
      const slot = this.ripples[i]!;
      const age = timeSec - slot.z;
      if (slot.w <= 0 || age >= RIPPLE_LIFETIME || age < 0) {
        targetIndex = i;
        break;
      }

      const energy = slot.w * Math.exp(-age * 0.85);
      if (
        energy < lowestEnergy - 1e-6 ||
        (Math.abs(energy - lowestEnergy) <= 1e-6 && slot.z < oldestStartTime)
      ) {
        lowestEnergy = energy;
        oldestStartTime = slot.z;
        targetIndex = i;
      }
    }

    if (targetIndex < 0) {
      targetIndex = 0;
    }

    this.ripples[targetIndex]!.set(x, z, timeSec, clampedStrength);
  }

  /** Synchronizes ocean sun/sky/fog/water absorption uniforms with SceneManager lighting moods. */
  public setLightingMood(mood: LightingMood): void {
    if (this.disposed) return;
    const palette = OCEAN_MOOD_PALETTES[mood];
    if (!palette) return;

    this.uniforms.uSunDir.value
      .set(palette.sunDir[0], palette.sunDir[1], palette.sunDir[2])
      .normalize();
    this.uniforms.uSunColor.value.setHex(palette.sunColor);
    this.uniforms.uHemiColor.value.setHex(palette.hemiColor);
    this.uniforms.uZenithColor.value.setHex(palette.zenithColor);
    this.uniforms.uHorizonColor.value.setHex(palette.horizonColor);
    this.uniforms.uSeaBounceColor.value.setHex(palette.seaBounceColor);
    this.uniforms.uFogColor.value.setHex(palette.fogColor);
    this.uniforms.uFogDensity.value = palette.fogDensity;
    this.uniforms.uShallowColor.value.setHex(palette.shallowColor);
    this.uniforms.uDeepColor.value.setHex(palette.deepColor);
    this.uniforms.uAbyssColor.value.setHex(palette.abyssColor);
    this.uniforms.uSssColor.value.setHex(palette.sssColor);
    this.uniforms.uFoamColor.value.setHex(palette.foamColor);
  }

  /** Sets coastal shoal and shoreline foam radius around the tower foundation (clamped [2, 24] m). */
  public setFoundationRadius(radius: number): void {
    if (this.disposed || !Number.isFinite(radius)) return;
    this.uniforms.uFoundationRadius.value = Math.min(24.0, Math.max(2.0, radius));
  }

  /** Zero-allocation per-frame ocean clock & sun direction update. */
  public update(timeSec: number, sunDir?: THREE.Vector3): void {
    if (this.disposed) return;
    if (Number.isFinite(timeSec) && Number.isFinite(Math.fround(timeSec))) {
      this.uniforms.uTime.value = timeSec;
    }

    if (
      sunDir &&
      Number.isFinite(sunDir.x) &&
      Number.isFinite(sunDir.y) &&
      Number.isFinite(sunDir.z)
    ) {
      const len = Math.hypot(sunDir.x, sunDir.y, sunDir.z);
      if (Number.isFinite(len) && len > 1e-4) {
        const invLen = 1 / len;
        this.uniforms.uSunDir.value.set(
          sunDir.x * invLen,
          sunDir.y * invLen,
          sunDir.z * invLen,
        );
      }
    }
  }

  /** Clears all 16 active splash ripple slots cleanly on stage reset. */
  public resetRipples(): void {
    if (this.disposed) return;
    for (let i = 0; i < MAX_SPLASH_RIPPLES; i++) {
      this.ripples[i]!.set(0, 0, RIPPLE_INACTIVE_TIME, 0);
    }
  }

  /** Idempotently removes the ocean mesh and disposes geometry and shader material. */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}
