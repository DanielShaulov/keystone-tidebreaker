import * as THREE from 'three';
import {
  BloomEffect,
  EffectComposer,
  EffectPass,
  RenderPass,
  ToneMappingEffect,
  ToneMappingMode,
  VignetteEffect,
} from 'postprocessing';
import {
  DESKTOP_SHADOW_MAP_SIZE,
  MAX_DPR,
  MOBILE_SHADOW_MAP_SIZE,
} from '../core/constants';
import type { LightingMood, RenderStats } from '../core/types';

export interface SceneManagerOptions {
  canvas: HTMLCanvasElement;
  camera: THREE.PerspectiveCamera;
  initialWidth: number;
  initialHeight: number;
  initialMood?: LightingMood;
  onContextLost?: () => void;
  onContextRestored?: () => void;
}

interface MoodPreset {
  readonly sunDir: readonly [number, number, number];
  readonly sunColor: number;
  readonly sunIntensity: number;
  readonly hemiSkyColor: number;
  readonly hemiGroundColor: number;
  readonly hemiIntensity: number;
  readonly zenithColor: number;
  readonly horizonColor: number;
  readonly seaBounceColor: number;
  readonly fogColor: number;
  readonly fogDensity: number;
  readonly envIntensity: number;
  readonly bloomThreshold: number;
  readonly bloomIntensity: number;
}

const MOOD_PRESETS: Readonly<Record<LightingMood, MoodPreset>> = {
  golden: {
    sunDir: [0.58, 0.42, 0.7],
    sunColor: 0xffd6a3,
    sunIntensity: 3.2,
    hemiSkyColor: 0x8ec5f0,
    hemiGroundColor: 0x135852,
    hemiIntensity: 0.95,
    zenithColor: 0x1c4e82,
    horizonColor: 0xf5b878,
    seaBounceColor: 0x0d4a48,
    fogColor: 0xc8b8a4,
    fogDensity: 0.0046,
    envIntensity: 1.15,
    bloomThreshold: 0.92,
    bloomIntensity: 0.58,
  },
  emerald_noon: {
    sunDir: [0.35, 0.84, 0.42],
    sunColor: 0xfff6e5,
    sunIntensity: 3.4,
    hemiSkyColor: 0x9cd8ff,
    hemiGroundColor: 0x106e67,
    hemiIntensity: 1.05,
    zenithColor: 0x1662a8,
    horizonColor: 0x9dd8e6,
    seaBounceColor: 0x0b5e5a,
    fogColor: 0x9ecfd9,
    fogDensity: 0.0038,
    envIntensity: 1.1,
    bloomThreshold: 0.98,
    bloomIntensity: 0.45,
  },
  amber_dusk: {
    sunDir: [-0.68, 0.24, 0.69],
    sunColor: 0xff9452,
    sunIntensity: 3.0,
    hemiSkyColor: 0x6a6298,
    hemiGroundColor: 0x143542,
    hemiIntensity: 0.85,
    zenithColor: 0x182048,
    horizonColor: 0xff844b,
    seaBounceColor: 0x0c2c38,
    fogColor: 0x8c6864,
    fogDensity: 0.0056,
    envIntensity: 1.2,
    bloomThreshold: 0.86,
    bloomIntensity: 0.72,
  },
  storm_break: {
    sunDir: [-0.45, 0.52, 0.72],
    sunColor: 0xe4eef8,
    sunIntensity: 2.7,
    hemiSkyColor: 0x748ea3,
    hemiGroundColor: 0x113d42,
    hemiIntensity: 0.9,
    zenithColor: 0x1d2d3e,
    horizonColor: 0x8aa6b5,
    seaBounceColor: 0x0c3238,
    fogColor: 0x5d7482,
    fogDensity: 0.0064,
    envIntensity: 1.05,
    bloomThreshold: 0.9,
    bloomIntensity: 0.52,
  },
};

const SKY_VERTEX_SHADER = /* glsl */ `
varying vec3 vWorldDir;

void main() {
  vWorldDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const SKY_FRAGMENT_SHADER = /* glsl */ `
uniform vec3 uZenithColor;
uniform vec3 uHorizonColor;
uniform vec3 uSeaBounceColor;
uniform vec3 uSunColor;
uniform vec3 uSunDir;
uniform float uSunEmission;

varying vec3 vWorldDir;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

void main() {
  vec3 dir = normalize(vWorldDir);
  float up = max(dir.y, 0.0);

  // Smooth Rayleigh zenith-to-horizon gradient
  float horizonFactor = pow(1.0 - up, 2.4);
  vec3 skyColor = mix(uZenithColor, uHorizonColor, horizonFactor);

  // Warm coastal horizon haze band
  float haze = exp(-abs(dir.y) * 9.5);
  skyColor = mix(skyColor, uHorizonColor * 1.15, haze * 0.42);

  // Lower-hemisphere emerald sea bounce for realistic PBR reflections
  if (dir.y < 0.0) {
    float downT = smoothstep(0.0, -0.45, dir.y);
    skyColor = mix(uHorizonColor * 0.85, uSeaBounceColor, downT);
  }

  // Sunlit Mie scatter halo + HDR solar disc
  float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
  float mie = pow(sunDot, 12.0) * 0.65 + pow(sunDot, 64.0) * 0.45;
  float disc = smoothstep(0.9982, 0.9994, sunDot) * uSunEmission;
  skyColor += uSunColor * (mie + disc);

  // Subtle 2-octave procedural coastal cirrus wisps in upper hemisphere
  if (dir.y > 0.04) {
    vec2 cloudUv = dir.xz / (dir.y + 0.35) * 1.35;
    float c1 = valueNoise(cloudUv * 2.1 + vec2(1.7, 3.2));
    float c2 = valueNoise(cloudUv * 4.4 - vec2(2.4, 1.1));
    float clouds = smoothstep(0.56, 0.88, c1 * 0.65 + c2 * 0.35);
    float fade = smoothstep(0.04, 0.25, dir.y) * (1.0 - smoothstep(0.65, 0.95, dir.y));
    vec3 cloudColor = mix(uHorizonColor * 1.08, uSunColor * 1.45, pow(sunDot, 4.0));
    skyColor = mix(skyColor, cloudColor, clouds * fade * 0.32);
  }

  gl_FragColor = vec4(skyColor, 1.0);
}
`;

interface SkyUniforms {
  [uniform: string]: THREE.IUniform<unknown>;
  uZenithColor: THREE.IUniform<THREE.Color>;
  uHorizonColor: THREE.IUniform<THREE.Color>;
  uSeaBounceColor: THREE.IUniform<THREE.Color>;
  uSunColor: THREE.IUniform<THREE.Color>;
  uSunDir: THREE.IUniform<THREE.Vector3>;
  uSunEmission: THREE.IUniform<number>;
}

function createSkyMaterial(sunEmission: number): {
  material: THREE.ShaderMaterial;
  uniforms: SkyUniforms;
} {
  const uniforms: SkyUniforms = {
    uZenithColor: { value: new THREE.Color() },
    uHorizonColor: { value: new THREE.Color() },
    uSeaBounceColor: { value: new THREE.Color() },
    uSunColor: { value: new THREE.Color() },
    uSunDir: { value: new THREE.Vector3(0.58, 0.42, 0.7).normalize() },
    uSunEmission: { value: sunEmission },
  };

  const material = new THREE.ShaderMaterial({
    vertexShader: SKY_VERTEX_SHADER,
    fragmentShader: SKY_FRAGMENT_SHADER,
    uniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });

  return { material, uniforms };
}

export class SceneManager {
  public readonly renderer: THREE.WebGLRenderer;
  public readonly scene: THREE.Scene;
  public readonly sunLight: THREE.DirectionalLight;
  public readonly hemiLight: THREE.HemisphereLight;

  private readonly canvas: HTMLCanvasElement;
  private readonly camera: THREE.PerspectiveCamera;
  private composer: EffectComposer | null = null;
  private renderPass: RenderPass | null = null;
  private effectPass: EffectPass | null = null;
  private bloomEffect: BloomEffect | null = null;
  private toneMappingEffect: ToneMappingEffect | null = null;
  private vignetteEffect: VignetteEffect | null = null;
  private pmremGenerator: THREE.PMREMGenerator | null = null;
  private readonly fog: THREE.FogExp2;

  private readonly skyGeometry: THREE.SphereGeometry;
  private readonly skyMaterial: THREE.ShaderMaterial;
  private readonly skyUniforms: SkyUniforms;
  private readonly skyDome: THREE.Mesh;

  private readonly envScene: THREE.Scene;
  private readonly envSkyGeometry: THREE.SphereGeometry;
  private readonly envSkyMaterial: THREE.ShaderMaterial;
  private readonly envSkyUniforms: SkyUniforms;
  private readonly envSkyDome: THREE.Mesh;

  private envRenderTarget: THREE.WebGLRenderTarget | null = null;
  private readonly envCache = new Map<LightingMood, THREE.WebGLRenderTarget>();
  private lastBakedMood: LightingMood | null = null;
  private pendingEnvBake = false;
  private readonly sunDirection = new THREE.Vector3();
  private shadowTargetY = 4;

  private currentMood: LightingMood;
  private width: number;
  private height: number;
  private contextLost = false;
  private disposed = false;
  private lastDrawCalls = 0;
  private lastTriangles = 0;

  // Adaptive software-rasterizer profile & non-blocking WebGL2 fenceSync backpressure
  private softwareProfileActive = false;
  private steadyFrameCount = 0;
  private slowFrameStreak = 0;
  private lastRenderWallMs = 0;
  private lastRenderEndWallMs = 0;
  private pendingSync: WebGLSync | null = null;
  private pendingSyncSubmittedMs = 0;

  private readonly onContextLost?: () => void;
  private readonly onContextRestored?: () => void;

  constructor(options: SceneManagerOptions) {
    this.canvas = options.canvas;
    this.camera = options.camera;
    this.width =
      Number.isFinite(options.initialWidth) && options.initialWidth > 0
        ? Math.max(1, Math.round(options.initialWidth))
        : 1;
    this.height =
      Number.isFinite(options.initialHeight) && options.initialHeight > 0
        ? Math.max(1, Math.round(options.initialHeight))
        : 1;
    this.currentMood = options.initialMood ?? 'golden';
    this.onContextLost = options.onContextLost;
    this.onContextRestored = options.onContextRestored;

    this.canvas.addEventListener('webglcontextrestored', this.handleBeforeContextRestored, false);
    try {
      this.renderer = new THREE.WebGLRenderer({
        canvas: this.canvas,
        antialias: false,
        powerPreference: 'high-performance',
        stencil: false,
        depth: true,
        alpha: false,
      });
    } catch (err) {
      this.canvas.removeEventListener(
        'webglcontextrestored',
        this.handleBeforeContextRestored,
        false,
      );
      throw err;
    }
    this.softwareProfileActive = this.detectSoftwareRenderer();

    this.renderer.setPixelRatio(this.getEffectivePixelRatio());
    this.renderer.setSize(this.width, this.height, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    // Disable autoReset so multi-pass EffectComposer draw calls/triangles accumulate accurately per frame
    this.renderer.info.autoReset = false;

    this.scene = new THREE.Scene();
    this.fog = new THREE.FogExp2(0xc8b8a4, 0.0046);
    this.scene.fog = this.fog;

    // Single shadow-casting sun DirectionalLight + HemisphereLight
    this.sunLight = new THREE.DirectionalLight(0xffd6a3, 3.2);
    this.sunLight.castShadow = true;
    const shadowSize = this.getEffectiveShadowMapSize();
    this.sunLight.shadow.mapSize.set(shadowSize, shadowSize);
    this.sunLight.shadow.camera.left = -22;
    this.sunLight.shadow.camera.right = 22;
    this.sunLight.shadow.camera.top = 28;
    this.sunLight.shadow.camera.bottom = -14;
    this.sunLight.shadow.camera.near = 2;
    this.sunLight.shadow.camera.far = 110;
    this.sunLight.shadow.camera.updateProjectionMatrix();
    this.sunLight.shadow.bias = -0.0004;
    this.sunLight.shadow.normalBias = 0.035;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    this.hemiLight = new THREE.HemisphereLight(0x8ec5f0, 0x135852, 0.95);
    this.scene.add(this.hemiLight);

    // Visible procedural coastal sky dome
    this.skyGeometry = new THREE.SphereGeometry(220, 32, 20);
    const mainSky = createSkyMaterial(3.2);
    this.skyMaterial = mainSky.material;
    this.skyUniforms = mainSky.uniforms;
    this.skyDome = new THREE.Mesh(this.skyGeometry, this.skyMaterial);
    this.skyDome.frustumCulled = false;
    this.skyDome.renderOrder = -1;
    this.scene.add(this.skyDome);

    // Internal HDRI environment scene baked with PMREMGenerator
    this.envScene = new THREE.Scene();
    this.envSkyGeometry = new THREE.SphereGeometry(50, 24, 16);
    const envSky = createSkyMaterial(10.0);
    this.envSkyMaterial = envSky.material;
    this.envSkyUniforms = envSky.uniforms;
    this.envSkyDome = new THREE.Mesh(this.envSkyGeometry, this.envSkyMaterial);
    this.envSkyDome.frustumCulled = false;
    this.envScene.add(this.envSkyDome);

    this.initGpuPipeline();

    this.canvas.addEventListener('webglcontextlost', this.handleContextLost, false);
    this.canvas.addEventListener('webglcontextrestored', this.handleContextRestored, false);

    this.setLightingMood(this.currentMood);
  }

  public setLightingMood(mood: LightingMood): void {
    if (this.disposed) {
      return;
    }
    const preset = MOOD_PRESETS[mood];
    this.currentMood = mood;

    this.sunDirection.set(preset.sunDir[0], preset.sunDir[1], preset.sunDir[2]).normalize();

    this.sunLight.color.setHex(preset.sunColor);
    this.sunLight.intensity = preset.sunIntensity;
    this.updateSunPosition();

    this.hemiLight.color.setHex(preset.hemiSkyColor);
    this.hemiLight.groundColor.setHex(preset.hemiGroundColor);
    this.hemiLight.intensity = preset.hemiIntensity;

    this.fog.color.setHex(preset.fogColor);
    this.fog.density = preset.fogDensity;

    this.applySkyPreset(this.skyUniforms, preset);
    this.applySkyPreset(this.envSkyUniforms, preset);

    if (this.bloomEffect) {
      this.bloomEffect.luminanceMaterial.threshold = preset.bloomThreshold;
      this.bloomEffect.intensity = preset.bloomIntensity;
    }

    if (!this.contextLost && this.pmremGenerator) {
      this.bakeEnvironment(mood, preset.envIntensity);
    }
  }

  public getLightingMood(): LightingMood {
    return this.currentMood;
  }

  public getSunDirection(out?: THREE.Vector3): THREE.Vector3 {
    return (out ?? new THREE.Vector3()).copy(this.sunDirection);
  }

  public setShadowFocus(targetY: number, halfExtent = 22): void {
    if (!Number.isFinite(targetY) || !Number.isFinite(halfExtent) || halfExtent <= 1) {
      return;
    }
    this.shadowTargetY = targetY;
    this.sunLight.shadow.camera.left = -halfExtent;
    this.sunLight.shadow.camera.right = halfExtent;
    this.sunLight.shadow.camera.top = halfExtent + 6;
    this.sunLight.shadow.camera.bottom = -Math.max(12, halfExtent * 0.65);
    this.sunLight.shadow.camera.updateProjectionMatrix();
    this.updateSunPosition();
  }

  public resize(width: number, height: number): void {
    if (
      this.disposed ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      return;
    }
    const nextWidth = Math.max(1, Math.round(width));
    const nextHeight = Math.max(1, Math.round(height));
    const prevWidth = this.width;
    const prevHeight = this.height;
    this.width = nextWidth;
    this.height = nextHeight;

    if (this.contextLost || !this.composer) {
      return;
    }

    const nextPixelRatio = this.getEffectivePixelRatio();
    const prevPixelRatio = this.getPixelRatio();
    if (
      nextWidth === prevWidth &&
      nextHeight === prevHeight &&
      Math.abs(nextPixelRatio - prevPixelRatio) < 1e-4
    ) {
      return;
    }

    // Always setPixelRatio BEFORE composer.setSize(w, h, false)
    this.renderer.setPixelRatio(nextPixelRatio);
    this.composer.setSize(this.width, this.height, false);
  }

  public isGpuBusy(urgent = false): boolean {
    if (!this.softwareProfileActive || this.contextLost || this.disposed) {
      return false;
    }
    const now = typeof performance !== 'undefined' ? performance.now() : 0;

    // 1. Non-blocking WebGL2 fenceSync check (prevents >1 in-flight frame on async SwiftShader)
    if (this.pendingSync) {
      const gl = this.getWebGL2Context();
      if (!gl) {
        this.pendingSync = null;
      } else {
        const status = gl.getSyncParameter(this.pendingSync, gl.SYNC_STATUS);
        const timedOut = now > 0 && now - this.pendingSyncSubmittedMs > 15_000;
        if (status === gl.SIGNALED || timedOut) {
          gl.deleteSync(this.pendingSync);
          this.pendingSync = null;
          if (status === gl.SIGNALED && now > 0) {
            // Give Chromium's Viz compositor a breathing window right after GPU completion
            // on idle renders; urgent interactive updates render immediately once the fence signals.
            this.lastRenderEndWallMs = now;
            if (urgent) {
              return false;
            }
            return true;
          }
        } else {
          gl.flush();
          return true;
        }
      }
    }

    // 2. Compositor & physics breathing gap on software rasterizers:
    // Allows synchronous software WebKit (where rAF blocks on WebGL) to run 60Hz physics ticks
    // between software-WebGL renders and keeps Chromium Viz responsive for screenshots.
    // Urgent interactive updates (orbit damping, aim drag, stage reset) render immediately
    // once no GPU fence is pending; idle frames observe the full 250ms breathing gap.
    if (urgent) {
      return false;
    }
    if (
      this.lastRenderEndWallMs > 0 &&
      now > 0 &&
      now - this.lastRenderEndWallMs < 250
    ) {
      return true;
    }

    return false;
  }

  public resetFrameTiming(): void {
    this.lastRenderWallMs = 0;
    this.lastRenderEndWallMs = 0;
    this.slowFrameStreak = 0;
  }

  public getPixelRatio(): number {
    if (typeof this.renderer.getPixelRatio === 'function') {
      const pr = this.renderer.getPixelRatio();
      if (Number.isFinite(pr) && pr > 0) {
        return pr;
      }
    }
    return this.getEffectivePixelRatio();
  }

  public isSoftwareProfileActive(): boolean {
    return this.softwareProfileActive;
  }

  public render(dt: number): void {
    if (this.contextLost || this.disposed || !this.composer) {
      return;
    }

    // Dynamic slow-GPU step-down ONLY after 1 warm-up frame when steady-state rAF proves
    // a software-compositor bottleneck (>= 350 ms for 2 consecutive frames, ignoring > 10s tab pauses).
    // Hardware GPUs (8-33 ms) never trigger this.
    if (!this.softwareProfileActive && dt > 0 && typeof performance !== 'undefined') {
      const now = performance.now();
      if (this.lastRenderWallMs > 0) {
        const wallIntervalMs = now - this.lastRenderWallMs;
        this.steadyFrameCount++;
        if (this.steadyFrameCount > 1) {
          if (wallIntervalMs >= 350 && wallIntervalMs < 10_000) {
            this.slowFrameStreak++;
            if (this.slowFrameStreak >= 2) {
              this.activateSoftwareProfile();
            }
          } else {
            this.slowFrameStreak = 0;
          }
        }
      }
      this.lastRenderWallMs = now;
    }

    if (this.pendingEnvBake && this.pmremGenerator && !this.contextLost && dt > 0) {
      this.pendingEnvBake = false;
      this.bakeEnvironment(this.currentMood, MOOD_PRESETS[this.currentMood].envIntensity);
    }

    this.renderer.info.reset();
    this.composer.render(dt);
    this.lastDrawCalls = this.renderer.info.render.calls;
    this.lastTriangles = this.renderer.info.render.triangles;

    if (!this.softwareProfileActive && dt === 0 && typeof performance !== 'undefined') {
      this.lastRenderWallMs = performance.now();
    }

    if (this.softwareProfileActive) {
      const endNow = typeof performance !== 'undefined' ? performance.now() : 0;
      this.lastRenderEndWallMs = endNow;
      const gl = this.getWebGL2Context();
      if (gl) {
        if (this.pendingSync) {
          gl.deleteSync(this.pendingSync);
          this.pendingSync = null;
        }
        this.pendingSync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        this.pendingSyncSubmittedMs = endNow;
        gl.flush();
      }
    }
  }

  public getRenderStats(): RenderStats {
    return {
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      isWebGL2: this.renderer.capabilities.isWebGL2,
    };
  }

  public isContextLost(): boolean {
    return this.contextLost;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost, false);
    this.canvas.removeEventListener('webglcontextrestored', this.handleBeforeContextRestored, false);
    this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored, false);

    if (!this.contextLost && this.pendingSync) {
      const gl = this.getWebGL2Context();
      gl?.deleteSync(this.pendingSync);
    }
    this.pendingSync = null;

    this.disposeGpuPipeline();

    this.skyGeometry.dispose();
    this.skyMaterial.dispose();
    this.envSkyGeometry.dispose();
    this.envSkyMaterial.dispose();

    this.renderer.dispose();
  }

  private applySkyPreset(uniforms: SkyUniforms, preset: MoodPreset): void {
    uniforms.uZenithColor.value.setHex(preset.zenithColor);
    uniforms.uHorizonColor.value.setHex(preset.horizonColor);
    uniforms.uSeaBounceColor.value.setHex(preset.seaBounceColor);
    uniforms.uSunColor.value.setHex(preset.sunColor);
    uniforms.uSunDir.value.copy(this.sunDirection);
  }

  private updateSunPosition(): void {
    this.sunLight.target.position.set(0, this.shadowTargetY, 0);
    this.sunLight.position
      .copy(this.sunDirection)
      .multiplyScalar(48)
      .add(this.sunLight.target.position);
    this.sunLight.target.updateMatrixWorld();
  }

  private detectSoftwareRenderer(): boolean {
    if (typeof this.renderer.getContext !== 'function') {
      return false;
    }
    try {
      const gl = this.renderer.getContext();
      if (!gl || typeof gl.getParameter !== 'function') {
        return false;
      }
      const swPattern = /swiftshader|llvmpipe|softpipe|software|lavapipe/i;
      const rendererStr = String(gl.getParameter(gl.RENDERER) ?? '');
      if (swPattern.test(rendererStr)) {
        return true;
      }
      const debugExt = gl.getExtension?.('WEBGL_debug_renderer_info');
      if (debugExt) {
        const unmasked = String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) ?? '');
        if (swPattern.test(unmasked)) {
          return true;
        }
      }
    } catch {
      // Ignore restricted WebGL debug extension queries
    }
    return false;
  }

  private getWebGL2Context(): WebGL2RenderingContext | null {
    if (typeof this.renderer.getContext !== 'function') {
      return null;
    }
    const gl = this.renderer.getContext();
    if (
      gl &&
      typeof (gl as WebGL2RenderingContext).fenceSync === 'function' &&
      typeof (gl as WebGL2RenderingContext).getSyncParameter === 'function' &&
      typeof (gl as WebGL2RenderingContext).deleteSync === 'function'
    ) {
      return gl as WebGL2RenderingContext;
    }
    return null;
  }

  private getEffectivePixelRatio(): number {
    if (this.softwareProfileActive) {
      const area = Math.max(1, this.width * this.height);
      // Cap software backing resolution to a ~360,000 px budget so Desktop 1280x720 renders at
      // ~800x450 (0.625x) while portrait/mobile viewports (402x874 = 351k px) stay at exact 1.0x.
      return Math.max(0.5, Math.min(1, Math.sqrt(360_000 / area)));
    }
    return Math.min(window.devicePixelRatio || 1, MAX_DPR);
  }

  private getEffectiveShadowMapSize(): number {
    if (this.softwareProfileActive) {
      return 512;
    }
    return Math.min(this.width, this.height) <= 600
      ? MOBILE_SHADOW_MAP_SIZE
      : DESKTOP_SHADOW_MAP_SIZE;
  }

  private activateSoftwareProfile(): void {
    if (this.softwareProfileActive || this.contextLost || this.disposed) {
      return;
    }
    this.softwareProfileActive = true;
    if (this.envRenderTarget && this.lastBakedMood && !this.envCache.has(this.lastBakedMood)) {
      this.envCache.set(this.lastBakedMood, this.envRenderTarget);
    }

    const shadowSize = this.getEffectiveShadowMapSize();
    this.sunLight.shadow.mapSize.set(shadowSize, shadowSize);
    if (this.sunLight.shadow.map) {
      this.sunLight.shadow.map.dispose();
      this.sunLight.shadow.map = null;
    }
    this.renderer.shadowMap.needsUpdate = true;
    this.renderer.setPixelRatio(this.getEffectivePixelRatio());
    this.rebuildComposer();
  }

  private rebuildComposer(): void {
    this.disposeComposerPasses();

    const preset = MOOD_PRESETS[this.currentMood];
    // Post-processing pipeline (strictly HalfFloatType, multisampling: 0)
    this.composer = new EffectComposer(this.renderer, {
      frameBufferType: THREE.HalfFloatType,
      multisampling: 0,
      depthBuffer: true,
      stencilBuffer: false,
    });
    this.renderPass = new RenderPass(this.scene, this.camera);
    this.bloomEffect = new BloomEffect({
      mipmapBlur: true,
      luminanceThreshold: preset.bloomThreshold,
      luminanceSmoothing: 0.18,
      intensity: preset.bloomIntensity,
      radius: 0.72,
      levels: this.softwareProfileActive ? 2 : 5,
      ...(this.softwareProfileActive ? { resolutionScale: 0.25 } : {}),
    });
    this.toneMappingEffect = new ToneMappingEffect({
      mode: ToneMappingMode.ACES_FILMIC,
    });
    this.vignetteEffect = new VignetteEffect({
      offset: 0.32,
      darkness: 0.42,
    });
    this.effectPass = new EffectPass(
      this.camera,
      this.bloomEffect,
      this.toneMappingEffect,
      this.vignetteEffect,
    );

    this.composer.addPass(this.renderPass);
    this.composer.addPass(this.effectPass);
    this.composer.setSize(this.width, this.height, false);
  }

  private disposeComposerPasses(): void {
    if (this.composer) {
      this.composer.dispose();
      this.composer = null;
    }
    if (this.renderPass) {
      this.renderPass.dispose();
      this.renderPass = null;
    }
    if (this.effectPass) {
      this.effectPass.dispose();
      this.effectPass = null;
    }
    if (this.bloomEffect) {
      this.bloomEffect.dispose();
      this.bloomEffect = null;
    }
    if (this.toneMappingEffect) {
      this.toneMappingEffect.dispose();
      this.toneMappingEffect = null;
    }
    if (this.vignetteEffect) {
      this.vignetteEffect.dispose();
      this.vignetteEffect = null;
    }
  }

  private initGpuPipeline(): void {
    this.disposeGpuPipeline();

    this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    if (!this.softwareProfileActive) {
      this.pmremGenerator.compileCubemapShader();
    }

    this.rebuildComposer();
  }

  private disposeGpuPipeline(): void {
    this.disposeComposerPasses();

    this.scene.environment = null;
    const disposedTargets = new Set<THREE.WebGLRenderTarget>();
    for (const target of this.envCache.values()) {
      target.dispose();
      disposedTargets.add(target);
    }
    this.envCache.clear();
    if (this.envRenderTarget && !disposedTargets.has(this.envRenderTarget)) {
      this.envRenderTarget.dispose();
    }
    this.envRenderTarget = null;
    this.lastBakedMood = null;
    this.pendingEnvBake = false;

    if (this.pmremGenerator) {
      this.pmremGenerator.dispose();
      this.pmremGenerator = null;
    }
    if (this.sunLight.shadow.map) {
      this.sunLight.shadow.map.dispose();
      this.sunLight.shadow.map = null;
    }
  }

  private detachSceneGpuResources(root: THREE.Object3D): void {
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    const textures = new Set<THREE.Texture>();

    root.traverse((obj) => {
      const renderable = obj as THREE.Object3D & {
        geometry?: THREE.BufferGeometry;
        material?: THREE.Material | THREE.Material[];
      };
      if (renderable.geometry instanceof THREE.BufferGeometry) {
        geometries.add(renderable.geometry);
      }
      if (renderable.material) {
        const mats = Array.isArray(renderable.material)
          ? renderable.material
          : [renderable.material];
        for (const mat of mats) {
          if (mat instanceof THREE.Material) {
            materials.add(mat);
            for (const value of Object.values(mat)) {
              if (value instanceof THREE.Texture) {
                textures.add(value);
              }
            }
            const shaderMat = mat as THREE.ShaderMaterial;
            if (shaderMat.uniforms) {
              for (const uniform of Object.values(shaderMat.uniforms)) {
                if (uniform?.value instanceof THREE.Texture) {
                  textures.add(uniform.value);
                }
              }
            }
          }
        }
      }
    });

    for (const tex of textures) {
      tex.dispose();
    }
    for (const mat of materials) {
      mat.dispose();
    }
    for (const geo of geometries) {
      geo.dispose();
    }
  }

  private bakeEnvironment(mood: LightingMood, envIntensity: number): void {
    if (!this.pmremGenerator) {
      return;
    }
    if (this.softwareProfileActive) {
      // Software rasterizer (SwiftShader / headless WebKit): bake one genuine GGX PMREM HDRI
      // cubemap per WebGL context (sigma=0 skips redundant spiral pre-blur on analytical sky)
      // and update scene.environmentIntensity + sky/sun/hemi/fog/bloom per mood without
      // stalling CPU rasterizers on 25M-sample re-bakes during rapid stage switching.
      if (!this.envRenderTarget) {
        const baked = this.pmremGenerator.fromScene(this.envScene, 0, 0.1, 100);
        this.envCache.set(mood, baked);
        this.envRenderTarget = baked;
      }
      this.scene.environment = this.envRenderTarget.texture;
      this.scene.environmentIntensity = envIntensity;
      this.lastBakedMood = mood;
      return;
    }

    // Hardware GPU path: skip redundant re-bake on identical mood, otherwise bake & dispose previous
    if (this.envRenderTarget && this.lastBakedMood === mood) {
      this.scene.environment = this.envRenderTarget.texture;
      this.scene.environmentIntensity = envIntensity;
      return;
    }

    const previousTarget = this.envRenderTarget;
    const nextTarget = this.pmremGenerator.fromScene(this.envScene, 0.02, 0.1, 100);
    this.scene.environment = nextTarget.texture;
    this.scene.environmentIntensity = envIntensity;
    this.envRenderTarget = nextTarget;
    this.lastBakedMood = mood;
    if (previousTarget) {
      previousTarget.dispose();
    }
  }

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    if (this.contextLost || this.disposed) {
      return;
    }
    this.contextLost = true;
    // Never call gl.deleteSync while the context is lost
    this.pendingSync = null;
    this.resetFrameTiming();
    // Detach pre-loss GL dispose listeners while the lost context makes gl.delete* a safe no-op
    this.disposeGpuPipeline();
    this.detachSceneGpuResources(this.scene);
    this.detachSceneGpuResources(this.envScene);
    this.onContextLost?.();
  };

  private readonly handleBeforeContextRestored = (): void => {
    if (this.disposed || !this.renderer) {
      return;
    }
    const gl =
      typeof this.renderer.getContext === 'function' ? this.renderer.getContext() : null;
    if (!gl || (typeof gl.isContextLost === 'function' && gl.isContextLost())) {
      return;
    }
    // Runs strictly before Three.js's internal onContextRestore -> initGLContext() -> new WebGLState(),
    // which uploads 1x1 TEXTURE_2D_ARRAY and TEXTURE_3D empty textures via texImage3D assuming default
    // GL pixel-store & pipeline state. Safe & idempotent on real WEBGL_lose_context restore (writes only
    // WebGL2 spec defaults / null bindings, zero pre-loss GL handles) and eliminates synthetic-restore
    // INVALID_OPERATION errors plus stale BLEND/FBO/VAO desync.
    if (typeof this.renderer.resetState === 'function') {
      this.renderer.resetState();
    } else if (typeof gl.pixelStorei === 'function') {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      if ('UNPACK_COLORSPACE_CONVERSION_WEBGL' in gl && 'BROWSER_DEFAULT_WEBGL' in gl) {
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
      }
      if ('UNPACK_ROW_LENGTH' in gl) {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, 0);
      }
    }
  };

  private readonly handleContextRestored = (): void => {
    if (this.disposed) {
      return;
    }
    this.contextLost = false;
    this.pendingSync = null;
    this.resetFrameTiming();
    const shadowSize = this.getEffectiveShadowMapSize();
    this.sunLight.shadow.mapSize.set(shadowSize, shadowSize);
    this.renderer.setPixelRatio(this.getEffectivePixelRatio());
    this.initGpuPipeline();
    const preset = MOOD_PRESETS[this.currentMood];
    if (this.bloomEffect) {
      this.bloomEffect.luminanceMaterial.threshold = preset.bloomThreshold;
      this.bloomEffect.intensity = preset.bloomIntensity;
    }
    if (this.softwareProfileActive) {
      // Split post-restore shader compilation (render(0)) and GGX PMREM baking across
      // two compositor-paced frames on software rasterizers so neither burst exceeds 5s.
      this.pendingEnvBake = true;
    } else {
      this.bakeEnvironment(this.currentMood, preset.envIntensity);
    }
    this.renderer.shadowMap.needsUpdate = true;
    this.onContextRestored?.();
  };
}
