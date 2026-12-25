# KEYSTONE: TIDEBREAKER

A high visual and physics fidelity 3D coastal architectural demolition game built for **iPhone 18 Pro in portrait mode** (`402 × 874` CSS px @ `3×` DPR, 19.5:9) and desktop browsers.

- **Play Live (GitHub Pages)**: https://danielshaulov.github.io/keystone-tidebreaker/
- **Repository**: https://github.com/DanielShaulov/keystone-tidebreaker

---

## Overview

Topple monolithic coastal architecture into a living emerald sea using real-time 3D rigid-body physics, breakable structural stress graphs, hydrodynamic buoyancy, and four distinct tactical ordnance tools. Clear each monument by collapsing **≥ 80%** of its non-foundation mass into the ocean within the stage shot budget.

---

## Controls

### iPhone 18 Pro Portrait Touch Controls (`402 × 874` @ `3×`)

- **360° Camera Orbit**: Swipe or drag in the **upper 62%** of the canvas (or anywhere while debris is simulating). A `24px` left/right bezel safe margin prevents accidental iOS edge-swipe-back navigation.
- **Slingshot Aim & Launch**: Touch and drag back in the **lower 38%** aiming zone (above the bottom thumb dock). Drag left/right to steer yaw and pull down to adjust elevation along the live ballistic arc and impact reticle, then release to fire (pull past the `18px` deadzone / `≥ 8%` power; max pull `140px`).
- **Cancel Shot**: Release inside the `< 18px` deadzone (`power < 8%`) or cancel the touch gesture.
- **Ordnance Dock**: Tap any unlocked ordnance button in the safe-area bottom thumb dock (`Slug`, `Breach`, `Reson.`, `Vortex`), inset cleanly above the `34px` home indicator.
- **Manual Breach Detonation**: While a sticky Breach Charge is armed (`1.2s` auto-fuse), tap the **`Detonate`** button on the dock or tap the canvas to detonate immediately.
- **Top Safe-Area HUD**: Clears the `62px` Dynamic Island and displays the current Stage, live Collapse % meter (`80%` victory threshold), Shots remaining, Score & Stars, plus **`Stages`**, **`Mute`/`Muted`**, and **`Reset`** buttons.

### Desktop Mouse & Keyboard Controls

- **Orbit Camera**: Left-drag in the upper 62% of the viewport, or **right-drag / middle-drag / `Shift` + left-drag** anywhere on the canvas.
- **Slingshot Aim & Launch**: Left-drag in the lower 38% aiming zone and release (release inside the `< 18px` deadzone to cancel).
- **Canvas Click**: Click the canvas while a Breach Charge is armed to detonate early.

| Key | Action |
|---|---|
| `W` / `A` / `S` / `D` or `↑` / `←` / `↓` / `→` | Orbit camera pitch (`W`/`S`, `↑`/`↓`) & 360° yaw (`A`/`D`, `←`/`→`) |
| `1` / `2` / `3` / `4` | Select ordnance: `1` Tungsten Slug, `2` Breach Charge, `3` Resonance Impactor, `4` Vortex Imploder |
| `Space` | Start game from Title screen, or manually detonate an armed Breach Charge |
| `R` | Reset current stage |
| `M` | Toggle audio Mute / Unmute |
| `Esc` | Close the Stage Select modal |

---

## Tactical Ordnance

1. **Tungsten Slug** (`1` · `Slug`): Heavy armor-piercing kinetic projectile (`mass 950`, `18–46 m/s`) delivering concentrated direct impulse to shear keystones and load-bearing columns.
2. **Breach Charge** (`2` · `Breach`): Sticky structural demolition charge (`7.5 m` blast radius, `1.2s` auto-fuse) with optional early manual detonation via the `Detonate` button, canvas tap/click, or `Space`.
3. **Resonance Impactor** (`3` · `Reson.`): High-restitution (`0.92`) bouncing sphere (`3.5s` active duration) that ricochets through steel trusses, glass atriums, and multi-arch piers.
4. **Vortex Imploder** (`4` · `Vortex`): Localized gravity singularity (`9.5 m` radius, `0.85s` fuse) that pulls structural blocks inward before releasing an explosive outward snap.

---

## Campaign Stages & Endless Spire

Earn **1–3 Stars** per monument (`3★` at or under par shots, `2★` at par + 1, `1★` otherwise) plus **One-Shot Domino** (`+1,500` for clearing in 1 shot) and **Clean Sweep** (`+1,000` for `≥ 95%` collapse) bonuses. Progression, star ratings, and high scores persist locally in `localStorage`.

| # | Stage | Subtitle | Lighting Mood | Shots (Par) | Available Ordnance |
|---:|---|---|---|---:|---|
| 1 | **Watchtower** | Coastal Limestone Keep | Golden | 4 (1) | Slug |
| 2 | **Lighthouse** | Beacon of the Reef | Emerald Noon | 4 (2) | Slug, Breach |
| 3 | **Viaduct** | Three-Arch Sea Causeway | Amber Dusk | 5 (2) | Slug, Breach |
| 4 | **Glass Atrium** | Sunlit Conservatory | Emerald Noon | 5 (2) | Slug, Breach, Resonance |
| 5 | **Timber Crane Pier** | Floating Dockyard Hoist | Golden | 5 (2) | Slug, Breach, Resonance |
| 6 | **Twin Skybridge** | Suspended Twin Spires | Storm Break | 5 (2) | All 4 |
| 7 | **Art-Deco Clocktower** | Gilded Tidal Spire | Amber Dusk | 5 (2) | All 4 |
| 8 | **Cantilever Observatory** | Cliffside Horizon Wing | Golden | 5 (2) | All 4 |
| 9 | **Steel Truss Derrick** | Offshore Resonance Rig | Storm Break | 6 (2) | All 4 |
| 10 | **Sunken Aqueduct** | Tide-Swept Double Arcade | Emerald Noon | 6 (3) | All 4 |
| 11 | **Monolith Prism Vault** | Brutalist Rotated Sanctum | Amber Dusk | 6 (3) | All 4 |
| 12 | **Grand Sea Citadel** | Fortress of the Tidebreaker | Storm Break | 7 (3) | All 4 |

- **∞ Endless Spire**: Deterministic seeded procedural monument generator (`src/levels/EndlessGenerator.ts`, default seed `1337`) featuring infinite escalating waves across all 4 lighting moods with a tracked Endless Best Score.

---

## Visual, Physics & Audio Fidelity Stack

- **3D Rendering & Post-Processing**: `three@0.187.0` (`WebGLRenderer`, `THREE.Timer`, `THREE.PCFShadowMap`, `PMREMGenerator` procedural HDRI environment, DPR capped `≤ 2`, `webglcontextlost`/`restored` recovery) + `postprocessing@6.39.6` (`EffectComposer` with `THREE.HalfFloatType`, mipmap-blur `BloomEffect`, ACES Filmic `ToneMappingEffect`, `VignetteEffect`).
- **Procedural Architecture & Emerald Ocean**: 512–1024px procedural `CanvasTexture` PBR materials (limestone, concrete, steel, timber, glass, brass), chamfered/beveled architectural compound meshes (`≤ 100` draw calls, `≤ 150k` triangles), custom GLSL Gerstner ocean shader synced identically with `src/core/waveMath.ts` (Beer-Lambert depth absorption, Fresnel reflections, shoreline foam, up to 16 live radial splash ripples), and `InstancedMesh` destruction VFX.
- **3D Rigid-Body Physics**: `@dimforge/rapier3d-compat@0.21.0` (single-threaded Rust→WASM with base64-inlined WASM — zero COOP/COEP headers required on GitHub Pages), fixed `1/60s` timestep (`MAX_SUBSTEPS = 4`, ProMotion 60Hz/120Hz pose interpolation), CCD projectiles, breakable structural stress/impulse joint graph, Archimedes buoyancy & hydrodynamic drag, `0.45×` Collapse Cam slow-motion, and `30ms` hitstop.
- **Procedural Audio**: Zero-asset Web Audio API synthesizer driven by live Rapier impact impulses and material pairs, `navigator.audioSession.type = 'playback'` for iPhone Silent Mode, `DynamicsCompressorNode`, and `≤ 12` concurrent voices.
- **Build & Test Toolchain**: `vite@8.4.2` (`base: './'`), `typescript@6.0.3`, `vitest@5.1.2`, `pnpm@12.21.0`, `node@22`.

---

## Local Development, Testing & Deployment

Prerequisites: **Node.js 22+** and **pnpm 12+**.

```bash
# Install dependencies (exact lockfile)
pnpm install --frozen-lockfile

# Start local development server
pnpm dev

# Typecheck (tsc --noEmit)
pnpm typecheck

# Run Vitest unit & deterministic physics suite
pnpm test

# Build static production bundle (./dist with relative ./assets/* paths)
pnpm build

# Preview production build locally
pnpm preview
```

### Optional 4-Tier Playwright E2E Suite (Chromium + WebKit)

```bash
# Run full local 4-tier E2E suite against ./dist
python3 tests/e2e/run_e2e.py --tier all --dist ./dist

# Verify live GitHub Pages deployment (Chromium SwiftShader & WebKit Safari)
python3 tests/e2e/run_e2e.py --url https://danielshaulov.github.io/keystone-tidebreaker/ --filter T4_S7_SUBPATH_OR_LIVE
python3 tests/e2e/run_e2e.py --url https://danielshaulov.github.io/keystone-tidebreaker/ --filter T4_S6_WEBKIT_SESSION
```

Deployment to GitHub Pages is automated via `.github/workflows/deploy.yml` on every push to `main` (and via manual `workflow_dispatch`).
