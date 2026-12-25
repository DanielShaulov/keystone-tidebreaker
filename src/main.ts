import './styles/main.css';
import { AudioEngine } from './audio/AudioEngine';
import { GameLoop } from './core/GameLoop';
import { GameController } from './game/GameController';
import { InputManager } from './input/InputManager';
import { ProgressionStore } from './levels/ProgressionStore';
import { PhysicsWorld } from './physics/PhysicsWorld';
import { CameraRig } from './render/CameraRig';
import { OceanRenderer } from './render/OceanRenderer';
import { createMaterialSet } from './render/ProceduralMaterials';
import { SceneManager } from './render/SceneManager';
import { VfxSystem } from './render/VfxSystem';
import { HudManager } from './ui/HudManager';

function readViewportSize(appEl: HTMLElement): { width: number; height: number } {
  const vv = window.visualViewport;
  const fallbackW = Math.round(vv?.width ?? window.innerWidth);
  const fallbackH = Math.round(vv?.height ?? window.innerHeight);

  if (!vv || Math.abs(vv.height - window.innerHeight) <= 2) {
    appEl.style.height = '';
  } else if (Math.abs(vv.height - appEl.clientHeight) > 2) {
    appEl.style.height = `${Math.max(1, Math.round(vv.height))}px`;
  }

  const width = Math.max(1, appEl.clientWidth || fallbackW);
  const height = Math.max(1, appEl.clientHeight || fallbackH);
  return { width, height };
}

function createBootApp(): () => void {
  let aborted = false;
  let teardownFn: (() => void) | null = null;

  const boot = async (): Promise<void> => {
    const appEl = document.getElementById('app');
    const canvas = document.getElementById('game-canvas') as HTMLCanvasElement | null;
    const hudRoot = document.getElementById('hud-root');
    if (!appEl || !canvas || !hudRoot) {
      throw new Error('Missing #app, #game-canvas, or #hud-root mount element');
    }

    await PhysicsWorld.initRapier();
    if (aborted) {
      return;
    }

    let viewport = readViewportSize(appEl);

    const cameraRig = new CameraRig(viewport.width, viewport.height);
    let controller: GameController | null = null;

    const sceneManager = new SceneManager({
      canvas,
      camera: cameraRig.camera,
      initialWidth: viewport.width,
      initialHeight: viewport.height,
      initialMood: 'golden',
      onContextLost: () => {
        controller?.handleContextLost();
      },
      onContextRestored: () => {
        controller?.handleContextRestored();
      },
    });

    const materials = createMaterialSet();
    const ocean = new OceanRenderer(sceneManager.scene, 'golden');
    const vfx = new VfxSystem(sceneManager.scene);
    const physics = new PhysicsWorld();
    const audio = new AudioEngine();
    const progression = new ProgressionStore();

    controller = new GameController({
      canvas,
      sceneManager,
      cameraRig,
      ocean,
      vfx,
      materials,
      physics,
      audio,
      progression,
      initialViewport: {
        width: viewport.width,
        height: viewport.height,
        dpr: sceneManager.getPixelRatio(),
      },
      createHud: (callbacks) => new HudManager(hudRoot, callbacks),
      createInput: (callbacks) => new InputManager(canvas, callbacks),
      createGameLoop: (callbacks) => new GameLoop(callbacks),
    });

    let orientationRaf: number | null = null;
    const handleResize = (): void => {
      viewport = readViewportSize(appEl);
      cameraRig.resize(viewport.width, viewport.height);
      sceneManager.resize(viewport.width, viewport.height);
      controller?.setViewport({
        width: viewport.width,
        height: viewport.height,
        dpr: sceneManager.getPixelRatio(),
      });
    };

    const handleOrientationChange = (): void => {
      handleResize();
      if (orientationRaf !== null) {
        cancelAnimationFrame(orientationRaf);
      }
      orientationRaf = requestAnimationFrame(() => {
        orientationRaf = null;
        handleResize();
      });
    };

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleOrientationChange);
    window.visualViewport?.addEventListener('resize', handleResize);
    window.visualViewport?.addEventListener('scroll', handleResize);

    window.__GAME_DEBUG__ = controller.getDebugApi();

    controller.renderInitialFrame();
    controller.start();

    const cleanup = (): void => {
      if (orientationRaf !== null) {
        cancelAnimationFrame(orientationRaf);
        orientationRaf = null;
      }
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleOrientationChange);
      window.visualViewport?.removeEventListener('resize', handleResize);
      window.visualViewport?.removeEventListener('scroll', handleResize);
      window.removeEventListener('beforeunload', cleanup);

      delete window.__GAME_DEBUG__;
      controller?.dispose();
      controller = null;
    };

    window.addEventListener('beforeunload', cleanup);
    teardownFn = cleanup;
  };

  void boot();

  return () => {
    aborted = true;
    teardownFn?.();
    teardownFn = null;
  };
}

const teardown = createBootApp();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    teardown();
  });
}
