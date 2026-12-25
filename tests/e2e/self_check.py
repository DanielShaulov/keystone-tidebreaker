"""5-phase genuine self-verification suite (--self-check) runnable before dist/ exists."""

from __future__ import annotations

import ast
import http.client
import math
import os
import shutil
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

from PIL import Image, ImageDraw

from .config import E2E_DIR, IPHONE18PRO_SAFE_BOTTOM, IPHONE18PRO_SAFE_TOP
from .harness import BrowserPool
from .registry import load_all_tiers, validate_coverage
from .server import DualMountServer
from .visual import (
    ROI_STAGE,
    audit_hud_layout,
    check_non_blank,
    check_ocean_band,
    check_scene_composition,
    compute_frame_diff,
)


def _phase1_ast_and_imports() -> dict[str, object]:
    """Phase 1: Parse every tests/e2e/*.py, forbid deprecated .getdata() & src/ imports, import all tiers."""
    py_files = sorted(E2E_DIR.glob("*.py"))
    assert len(py_files) >= 10, f"Expected >=10 Python modules in {E2E_DIR}, found {len(py_files)}"

    forbidden_import_roots = {"src", "node_modules", "vite", "vitest"}
    for path in py_files:
        source = path.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and node.attr == "getdata":
                raise AssertionError(f"Deprecated Pillow .getdata() attribute access in {path.name}:{node.lineno}")
            if isinstance(node, ast.Import):
                for alias in node.names:
                    root = alias.name.split(".")[0]
                    if root in forbidden_import_roots:
                        raise AssertionError(f"Forbidden import {alias.name!r} in {path.name}:{node.lineno}")
            elif isinstance(node, ast.ImportFrom):
                if node.module:
                    root = node.module.split(".")[0]
                    if root in forbidden_import_roots:
                        raise AssertionError(f"Forbidden import from {node.module!r} in {path.name}:{node.lineno}")

    load_all_tiers()
    return {"files_checked": len(py_files)}


def _phase2_registry_and_coverage() -> dict[str, object]:
    """Phase 2: Validate exact tier minimums, zero duplicates, valid profiles, and 100% F1-F18 coverage."""
    summary = validate_coverage()
    return summary


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


def _phase3_dual_mount_server() -> dict[str, object]:
    """Phase 3: Live HTTP verification of DualMountServer routing, MIME, 403/404, zero COOP/COEP, root-escapes."""
    tmp_dir = Path(tempfile.mkdtemp(prefix="kt_selfcheck_srv_"))
    try:
        (tmp_dir / "assets").mkdir(parents=True, exist_ok=True)
        (tmp_dir / "index.html").write_text("<!doctype html><html><body>OK</body></html>", encoding="utf-8")
        (tmp_dir / "assets" / "app.js").write_text("console.log('ok');", encoding="utf-8")
        (tmp_dir / "assets" / "style.css").write_text("body { margin: 0; }", encoding="utf-8")
        (tmp_dir / "assets" / "physics.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00")

        with DualMountServer(tmp_dir) as srv:
            # 1. Root mount
            with urllib.request.urlopen(srv.root_url) as resp:
                assert resp.status == 200
                assert "text/html" in resp.headers.get("Content-Type", "").lower()
                assert "cross-origin-opener-policy" not in {k.lower() for k in resp.headers}
                assert "cross-origin-embedder-policy" not in {k.lower() for k in resp.headers}
                assert "no-store" in resp.headers.get("Cache-Control", "").lower()
                assert b"OK" in resp.read()

            # 2. Subpath mount
            with urllib.request.urlopen(srv.subpath_url) as resp:
                assert resp.status == 200
                assert "text/html" in resp.headers.get("Content-Type", "").lower()
                assert b"OK" in resp.read()

            # 3. 301 redirect on /keystone-tidebreaker without trailing slash
            no_redir = urllib.request.build_opener(_NoRedirectHandler)
            try:
                no_redir.open(srv.subpath_no_slash_url)
                raise AssertionError("Expected 301 redirect on /keystone-tidebreaker without trailing slash")
            except urllib.error.HTTPError as err:
                assert err.code == 301, f"Expected 301, got {err.code}"
                assert err.headers.get("Location") == "/keystone-tidebreaker/"

            # 4. Deterministic MIME types (.js, .css, .wasm)
            for rel, expected_mime in (
                ("assets/app.js", "javascript"),
                ("assets/style.css", "text/css"),
                ("assets/physics.wasm", "application/wasm"),
            ):
                with urllib.request.urlopen(srv.subpath_url + rel) as resp:
                    assert resp.status == 200
                    ct = resp.headers.get("Content-Type", "").lower()
                    assert expected_mime in ct, f"Expected {expected_mime} for {rel}, got {ct!r}"

            # 5. HEAD request accurate Content-Length
            head_req = urllib.request.Request(srv.subpath_url + "assets/app.js", method="HEAD")
            with urllib.request.urlopen(head_req) as resp:
                assert resp.status == 200
                assert int(resp.headers.get("Content-Length", "0")) == len(b"console.log('ok');")

            # 6. Real missing asset -> 404
            try:
                urllib.request.urlopen(srv.subpath_url + "does-not-exist.js")
                raise AssertionError("Expected 404 on missing asset")
            except urllib.error.HTTPError as err:
                assert err.code == 404

            # 7. Missing /favicon.ico -> 204 (and omits Content-Length per RFC 9110 §8.6)
            with urllib.request.urlopen(srv.root_url + "favicon.ico") as resp:
                assert resp.status == 204
                assert "content-length" not in {k.lower() for k in resp.headers}, (
                    f"204 No Content response must omit Content-Length header: {dict(resp.headers)}"
                )

            # 8. Path traversal -> 403 (using raw http.client to avoid client-side normalization)
            conn = http.client.HTTPConnection("127.0.0.1", srv.port, timeout=3)
            try:
                conn.request("GET", "/keystone-tidebreaker/%2e%2e/%2e%2e/etc/passwd")
                r = conn.getresponse()
                r.read()
                assert r.status == 403, f"Expected 403 path traversal guard, got {r.status}"
            finally:
                conn.close()

            # 9. Root-escape telemetry positive & negative proof
            srv.reset_telemetry()
            with urllib.request.urlopen(srv.subpath_url + "assets/app.js") as resp:
                resp.read()
            assert len(srv.get_root_escapes()) == 0, "Subpath fetch wrongly flagged as root escape"

            with urllib.request.urlopen(srv.root_url + "assets/app.js") as resp:
                resp.read()
            assert len(srv.get_root_escapes()) == 1, "Root-mount escape was not detected!"

            srv.assert_no_coop_coep()
            req_count = len(srv.get_requests())
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    assert not tmp_dir.exists(), f"Failed to clean up {tmp_dir}"
    return {"requests_verified": req_count}


def _synth_coastal_scene(
    *,
    width: int = 402,
    height: int = 874,
    mood: str = "sunlit_emerald",
    tower_shift_x: int = 0,
    collapsed: bool = False,
) -> Image.Image:
    """Render an in-memory synthetic coastal architectural image for Pillow analyzer verification."""
    img = Image.new("RGB", (width, height))
    draw = ImageDraw.Draw(img)

    # Sky gradient [0..0.38H]
    sky_h = int(height * 0.38)
    for y in range(sky_h):
        t = y / max(1, sky_h - 1)
        if mood == "amber_dusk":
            r, g, b = int(165 + 75 * t), int(95 + 65 * t), int(85 + 35 * t)
        elif mood == "storm_break":
            r, g, b = int(90 + 50 * t), int(115 + 55 * t), int(145 + 50 * t)
        else:
            r, g, b = int(125 + 115 * t), int(175 + 45 * t), int(225 - 65 * t)
        draw.line([(0, y), (width, y)], fill=(r, g, b))

    # Mid horizon backdrop [0.38H..0.64H]
    ocean_top = int(height * 0.62)
    for y in range(sky_h, ocean_top):
        t = (y - sky_h) / max(1, ocean_top - sky_h)
        r = int(215 - 45 * t)
        g = int(200 - 30 * t)
        b = int(170 - 15 * t)
        draw.line([(0, y), (width, y)], fill=(r, g, b))

    # Ocean band [0.62H..H] with wavy luminance modulation
    for y in range(ocean_top, height):
        t = (y - ocean_top) / max(1, height - ocean_top)
        wave = int(18 * math.sin(y * 0.35))
        if mood == "amber_dusk":
            r = max(5, min(255, int(24 + 12 * t + wave * 0.3)))
            g = max(20, min(255, int(92 + 25 * t + wave * 0.7)))
            b = max(30, min(255, int(110 + 30 * t + wave * 0.8)))
        elif mood == "storm_break":
            r = max(5, min(255, int(20 + 10 * t + wave * 0.3)))
            g = max(25, min(255, int(88 + 30 * t + wave * 0.8)))
            b = max(35, min(255, int(118 + 30 * t + wave * 0.8)))
        else:
            r = max(5, min(255, int(18 + 14 * t + wave * 0.4)))
            g = max(40, min(255, int(138 + 42 * (1 - t) + wave)))
            b = max(40, min(255, int(126 + 38 * (1 - t) + wave)))
        draw.line([(0, y), (width, y)], fill=(r, g, b))
        if y % 14 == 0:
            draw.line([(20, y), (width - 20, y)], fill=(min(255, r + 45), min(255, g + 45), min(255, b + 40)))

    # Mid-ground beveled architectural tower [0.28H..0.64H]
    cx = width // 2 + tower_shift_x
    if not collapsed:
        draw.rectangle([cx - 75, int(height * 0.30), cx + 75, int(height * 0.62)], fill=(212, 198, 174), outline=(55, 48, 40), width=3)
        for row in range(6):
            wy = int(height * 0.32) + row * 40
            for col in (-45, -10, 25):
                draw.rectangle([cx + col, wy, cx + col + 22, wy + 26], fill=(38, 62, 74), outline=(235, 224, 200), width=2)
        draw.rectangle([cx - 95, int(height * 0.59), cx + 95, int(height * 0.64)], fill=(120, 118, 112), outline=(40, 40, 38), width=2)
    else:
        # Scattered rubble near waterline
        for i in range(10):
            rx = cx - 110 + i * 24
            ry = int(height * 0.57) + (i % 3) * 18
            draw.rectangle([rx, ry, rx + 26, ry + 18], fill=(175, 162, 140), outline=(45, 40, 35), width=2)

    return img


def _phase4_visual_unit_tests() -> dict[str, object]:
    """Phase 4: Positive & negative verification of every Pillow 13.0.0 analyzer in visual.py."""
    # 1. Negative: blank black, flat gray, and solid clear-color stage + bright HUD chrome rejected
    assert check_non_blank(Image.new("RGB", (402, 874), (0, 0, 0))).passed is False
    assert check_non_blank(Image.new("RGB", (402, 874), (128, 128, 128))).passed is False
    solid_stage_with_hud = Image.new("RGB", (402, 874), (36, 51, 66))
    hud_draw = ImageDraw.Draw(solid_stage_with_hud)
    hud_draw.rectangle([24, 62, 180, 102], fill=(235, 240, 244), outline=(14, 24, 30), width=2)
    hud_draw.rectangle([280, 62, 378, 102], fill=(240, 210, 110), outline=(14, 24, 30), width=2)
    hud_draw.rectangle([24, 780, 140, 836], fill=(225, 232, 238), outline=(18, 28, 36), width=2)
    hud_draw.rectangle([260, 780, 378, 836], fill=(250, 145, 70), outline=(18, 28, 36), width=2)
    assert check_non_blank(solid_stage_with_hud, roi=ROI_STAGE).passed is False, (
        "Solid clear-color canvas with bright HUD chrome must fail check_non_blank(..., roi=ROI_STAGE)"
    )

    # 2. Negative: broken flat-red and flat-gray ocean rejected
    assert check_ocean_band(Image.new("RGB", (402, 874), (200, 40, 40))).passed is False
    assert check_ocean_band(Image.new("RGB", (402, 874), (100, 100, 100))).passed is False

    # 3. Positive: sunlit emerald coastal scene passes all 3 analyzers
    sunlit = _synth_coastal_scene(mood="sunlit_emerald")
    check_non_blank(sunlit).assert_passed("sunlit non-blank")
    check_ocean_band(sunlit, mood="sunlit_emerald").assert_passed("sunlit ocean")
    check_scene_composition(sunlit).assert_passed("sunlit composition")

    # 4. Positive: multi-mood ocean acceptance (amber_dusk & storm_break)
    check_ocean_band(_synth_coastal_scene(mood="amber_dusk"), mood="any").assert_passed("amber_dusk ocean")
    check_ocean_band(_synth_coastal_scene(mood="storm_break"), mood="any").assert_passed("storm_break ocean")

    # 5. Frame diff: identical == 0; 1px height mismatch handled cleanly & collapsed scene detected
    same = compute_frame_diff(sunlit, sunlit, roi=ROI_STAGE)
    assert same.metrics["rms"] == 0.0 and same.metrics["changed_fraction"] == 0.0

    collapsed_mismatch = _synth_coastal_scene(width=402, height=873, collapsed=True)
    diff = compute_frame_diff(sunlit, collapsed_mismatch, roi=ROI_STAGE, pixel_thresh=12)
    assert diff.metrics["rms"] >= 8.0 and diff.metrics["changed_fraction"] >= 0.06, f"Weak diff: {diff.metrics}"

    # 6. HUD layout positive + negative checks
    clean_hud = [
        {"label": "stage-pill", "interactive": False, "left": 24, "top": 66, "right": 180, "bottom": 100, "width": 156, "height": 34},
        {"label": "mute-btn", "interactive": True, "left": 330, "top": 66, "right": 374, "bottom": 100, "width": 44, "height": 34},
        {"label": "ord-slug", "interactive": True, "left": 28, "top": 780, "right": 110, "bottom": 832, "width": 82, "height": 52},
        {"label": "ord-breach", "interactive": True, "left": 122, "top": 780, "right": 204, "bottom": 832, "width": 82, "height": 52},
        {"label": "reset-btn", "interactive": True, "left": 292, "top": 780, "right": 374, "bottom": 832, "width": 82, "height": 52},
    ]
    audit_hud_layout(
        clean_hud,
        402,
        874,
        is_portrait_mobile=True,
        css_has_safe_area=True,
        safe_area_override=(IPHONE18PRO_SAFE_TOP, IPHONE18PRO_SAFE_BOTTOM),
    ).assert_passed("clean HUD positive")

    # Negative: overlapping sibling buttons
    overlapping = clean_hud + [
        {"label": "bad-overlap", "interactive": True, "left": 80, "top": 780, "right": 160, "bottom": 832, "width": 80, "height": 52}
    ]
    assert audit_hud_layout(overlapping, 402, 874, safe_area_override=(62, 34)).passed is False

    # Negative: edge-swipe margin violation (left=4px)
    edge_bad = list(clean_hud)
    edge_bad[2] = {"label": "ord-slug", "interactive": True, "left": 4, "top": 780, "right": 86, "bottom": 832, "width": 82, "height": 52}
    assert audit_hud_layout(edge_bad, 402, 874, safe_area_override=(62, 34)).passed is False

    # Negative: central stage obstruction
    obstruct = clean_hud + [
        {"label": "giant-banner", "interactive": False, "left": 40, "top": 220, "right": 360, "bottom": 520, "width": 320, "height": 300}
    ]
    assert audit_hud_layout(obstruct, 402, 874, safe_area_override=(62, 34)).passed is False

    # Negative: Dynamic Island safe-area violation (top=18 with 62px override)
    top_bad = list(clean_hud)
    top_bad[0] = {"label": "stage-pill", "interactive": False, "left": 24, "top": 18, "right": 180, "bottom": 52, "width": 156, "height": 34}
    assert audit_hud_layout(top_bad, 402, 874, safe_area_override=(62, 34)).passed is False

    # Negative: empty / missing HUD must fail cleanly (no vacuous pass) unless min_elements=0
    empty_res = audit_hud_layout([], 402, 874, safe_area_override=(62, 34))
    assert empty_res.passed is False, f"audit_hud_layout([]) vacuously passed: {empty_res}"
    assert audit_hud_layout([], 402, 874, safe_area_override=(62, 34), min_elements=0).passed is True

    return {"demo_diff_rms": diff.metrics["rms"], "demo_changed_frac": diff.metrics["changed_fraction"]}


_FIXTURE_CSS = """html, body {
  margin: 0; padding: 0; width: 100%; height: 100dvh; overflow: hidden;
  position: fixed; inset: 0;
  touch-action: none; overscroll-behavior: none;
  user-select: none; -webkit-user-select: none; -webkit-touch-callout: none;
  font-family: system-ui, sans-serif;
  background: #0d3a3a;
}
canvas {
  position: fixed; inset: 0; width: 100%; height: 100dvh; display: block;
  touch-action: none;
}
.top-hud {
  position: fixed; left: 24px; right: 24px;
  top: max(12px, env(safe-area-inset-top));
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  pointer-events: none; z-index: 10;
}
.pill, button {
  pointer-events: auto; border: 1px solid rgba(255,255,255,0.28);
  border-radius: 14px; background: rgba(12,24,30,0.68); color: #f6f8f9;
  font-size: 13px; padding: 8px 12px;
}
.bottom-dock {
  position: fixed; left: 24px; right: 24px;
  bottom: max(16px, env(safe-area-inset-bottom));
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  z-index: 10;
}
.bottom-dock button { min-height: 44px; min-width: 64px; }
#title-overlay {
  position: fixed; inset: 0; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 16px;
  background: rgba(8, 22, 26, 0.55); z-index: 20;
}
#title-overlay.hidden { display: none; }
"""

_FIXTURE_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover" />
<title>Self-Check WebGL2 Fixture</title>
<link rel="stylesheet" href="./fixture.css" />
</head>
<body>
  <canvas id="glcanvas"></canvas>
  <div class="top-hud">
    <div class="pill" data-hud-pill="stage">Stage 1 · 0%</div>
    <div class="pill" data-hud-pill="shots">Shots 5</div>
    <button type="button" data-testid="mute-btn" aria-label="Mute Audio">Mute</button>
  </div>
  <div class="bottom-dock">
    <button type="button" data-ordnance="slug">Slug</button>
    <button type="button" data-ordnance="breach">Breach</button>
    <button type="button" data-action="detonate" disabled>Detonate</button>
    <button type="button" data-action="reset">Reset</button>
  </div>
  <div id="title-overlay">
    <button type="button" data-testid="start-btn" aria-label="Play Game">PLAY</button>
  </div>
<script type="module" src="./fixture.js"></script>
</body>
</html>
"""

_FIXTURE_JS = """
const params = new URLSearchParams(location.search);
if (params.get('trigger_console_error') === '1') {
  console.error('SELF_CHECK_EXPECTED_ERROR');
}

const canvas = document.getElementById('glcanvas');
const gl = canvas.getContext('webgl2', { antialias: true });
const isWebGL2 = Boolean(gl);

const state = {
  phase: 'title',
  stageIndex: 0,
  stageName: 'Watchtower',
  totalStages: 12,
  isEndless: false,
  shotsRemaining: 5,
  shotsUsed: 0,
  parShots: 2,
  selectedOrdnance: 'slug',
  collapseRatio: 0,
  collapseThreshold: 0.8,
  stars: 0,
  score: 0,
  muted: false,
  drawCalls: 12,
  triangles: 18400,
  isWebGL2,
  activeBodiesCount: 0,
  allSettled: true,
  hasArmedBreach: false,
  orbitX: 0,
  collapsed: 0,
};

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.max(1, Math.round(window.innerWidth * dpr));
  canvas.height = Math.max(1, Math.round(window.innerHeight * dpr));
  if (gl) gl.viewport(0, 0, canvas.width, canvas.height);
}
window.addEventListener('resize', resize);
resize();

canvas.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
canvas.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
canvas.addEventListener('webglcontextlost', (e) => e.preventDefault(), false);

// Real WebGL2 coastal shader: golden sky + detailed tower + animated sunlit emerald ocean.
const vsSrc = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;
const fsSrc = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform float uTime;
uniform float uOrbit;
uniform float uCollapsed;
void main() {
  vec2 uv = vUv;
  // uv.y = 1 at top, 0 at bottom
  vec3 col;
  if (uv.y < 0.36) {
    // Sunlit emerald ocean with Gerstner-like wave highlights
    float wave = sin(uv.x * 26.0 + uTime * 2.5) * 0.5 + cos(uv.y * 42.0 - uTime * 3.1) * 0.5;
    float depth = clamp(uv.y / 0.36, 0.0, 1.0);
    col = mix(vec3(0.05, 0.44, 0.43), vec3(0.12, 0.72, 0.58), depth);
    col += vec3(0.06, 0.14, 0.11) * wave;
    if (wave > 0.72) col += vec3(0.18, 0.22, 0.20);
  } else {
    // Golden hour coastal sky gradient
    float st = clamp((uv.y - 0.36) / 0.64, 0.0, 1.0);
    col = mix(vec3(0.95, 0.76, 0.52), vec3(0.36, 0.62, 0.88), st);
  }

  // Architectural tower silhouette in mid-ground
  float cx = 0.5 + clamp(uOrbit, -0.35, 0.35);
  float topY = mix(0.72, 0.41, uCollapsed);
  if (uv.y >= 0.35 && uv.y <= topY && abs(uv.x - cx) < 0.20) {
    vec3 stone = vec3(0.84, 0.78, 0.68);
    float gx = fract((uv.x - (cx - 0.20)) * 18.0);
    float gy = fract((uv.y - 0.35) * 26.0);
    bool mullion = (gx < 0.14 || gy < 0.14);
    bool windowCell = (gx > 0.28 && gx < 0.76 && gy > 0.25 && gy < 0.78);
    if (mullion) col = vec3(0.24, 0.22, 0.20);
    else if (windowCell) col = vec3(0.14, 0.26, 0.33);
    else col = stone * (0.85 + 0.15 * sin(uv.x * 40.0));
  }
  fragColor = vec4(col, 1.0);
}`;

let prog = null;
let uTime = null;
let uOrbit = null;
let uCollapsed = null;
if (gl) {
  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    return sh;
  };
  prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
  gl.linkProgram(prog);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  uTime = gl.getUniformLocation(prog, 'uTime');
  uOrbit = gl.getUniformLocation(prog, 'uOrbit');
  uCollapsed = gl.getUniformLocation(prog, 'uCollapsed');
}

let tSec = 0;
function render(now) {
  tSec = now * 0.001;
  if (gl && prog) {
    gl.useProgram(prog);
    gl.uniform1f(uTime, tSec);
    gl.uniform1f(uOrbit, state.orbitX);
    gl.uniform1f(uCollapsed, state.collapsed);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
  requestAnimationFrame(render);
}
requestAnimationFrame(render);

// Pointer/Touch input handling for orbit (upper screen) & slingshot (lower zone)
let activeDrag = null;
function startDrag(x, y) {
  if (state.phase !== 'aiming') return;
  const isSlingshot = y > window.innerHeight * 0.52;
  activeDrag = { x0: x, y0: y, x: x, y: y, isSlingshot };
}
function moveDrag(x, y) {
  if (!activeDrag) return;
  const dx = x - activeDrag.x;
  activeDrag.x = x;
  activeDrag.y = y;
  if (!activeDrag.isSlingshot) {
    state.orbitX += dx / Math.max(200, window.innerWidth);
  }
}
function endDrag() {
  if (!activeDrag) return;
  const dy = activeDrag.y - activeDrag.y0;
  const dist = Math.hypot(activeDrag.x - activeDrag.x0, dy);
  if (activeDrag.isSlingshot && dist >= 20 && state.shotsRemaining > 0) {
    state.shotsUsed += 1;
    state.shotsRemaining -= 1;
    state.collapsed = Math.min(1.0, state.collapsed + 0.85);
    state.collapseRatio = Math.min(1.0, state.collapseRatio + 0.45);
    state.allSettled = true;
    state.phase = 'aiming';
  }
  activeDrag = null;
}

canvas.addEventListener('pointerdown', (e) => startDrag(e.clientX, e.clientY));
window.addEventListener('pointermove', (e) => moveDrag(e.clientX, e.clientY));
window.addEventListener('pointerup', () => endDrag());

document.querySelector('[data-testid="start-btn"]').addEventListener('click', () => {
  state.phase = 'aiming';
  document.getElementById('title-overlay').classList.add('hidden');
});
document.querySelector('[data-testid="mute-btn"]').addEventListener('click', () => {
  state.muted = !state.muted;
});
document.querySelector('[data-action="reset"]').addEventListener('click', () => {
  state.shotsUsed = 0;
  state.shotsRemaining = 5;
  state.collapseRatio = 0;
  state.collapsed = 0;
  state.orbitX = 0;
  state.phase = 'aiming';
});
for (const btn of document.querySelectorAll('[data-ordnance]')) {
  btn.addEventListener('click', () => {
    state.selectedOrdnance = btn.getAttribute('data-ordnance');
  });
}

window.__GAME_DEBUG__ = {
  getState: () => ({
    ...state,
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
  }),
  loadStage: (idx) => {
    if (idx === 'endless') { state.isEndless = true; }
    else { state.isEndless = false; state.stageIndex = Math.max(0, Math.min(11, Number(idx) || 0)); }
    state.shotsUsed = 0; state.shotsRemaining = 5; state.collapseRatio = 0; state.collapsed = 0; state.orbitX = 0;
    state.phase = 'aiming';
    document.getElementById('title-overlay').classList.add('hidden');
  },
  selectOrdnance: (k) => { state.selectedOrdnance = k; },
  getAimScreenCoords: () => ({ slingshotOriginX: window.innerWidth * 0.5, slingshotOriginY: window.innerHeight * 0.70 }),
};
"""


def _phase5_live_dual_engine_playwright() -> dict[str, object]:
    """Phase 5: Live Chromium SwiftShader + WebKit Safari 27.2 E2E harness test against ephemeral /tmp fixture."""
    tmp_dir = Path(tempfile.mkdtemp(prefix="kt_selfcheck_wgl_"))
    engine_metrics: dict[str, dict[str, object]] = {}
    try:
        (tmp_dir / "index.html").write_text(_FIXTURE_HTML, encoding="utf-8")
        (tmp_dir / "fixture.css").write_text(_FIXTURE_CSS, encoding="utf-8")
        (tmp_dir / "fixture.js").write_text(_FIXTURE_JS, encoding="utf-8")

        with DualMountServer(tmp_dir) as srv:
            with BrowserPool(
                root_url=srv.root_url,
                subpath_url=srv.subpath_url,
                server=srv,
            ) as pool:
                for profile_id in ("iphone18pro_portrait", "webkit_iphone18pro"):
                    srv.reset_telemetry()
                    ctx, cleanup = pool.open_adhoc_session(profile_id)
                    try:
                        st0 = ctx.goto(srv.subpath_url, wait_ready=True)
                        assert st0["isWebGL2"] is True
                        assert st0["viewport"]["width"] == 402
                        assert st0["viewport"]["height"] == 874
                        assert float(st0["viewport"]["dpr"]) >= 2.9
                        assert len(srv.get_root_escapes()) == 0
                        srv.assert_no_coop_coep()

                        # Verify external <link rel="stylesheet" href="./fixture.css"> guardrails on both engines.
                        guard = ctx.check_css_guardrails()
                        assert guard["hasWebkitTouchCalloutNone"] is True, (
                            f"{profile_id}: external stylesheet -webkit-touch-callout: none not detected: {guard}"
                        )
                        assert guard["has100dvh"] is True, f"{profile_id}: 100dvh not detected in external CSS"
                        assert guard["hasSafeAreaTop"] is True, f"{profile_id}: safe-area-inset-top not detected"
                        assert guard["hasSafeAreaBottom"] is True, f"{profile_id}: safe-area-inset-bottom not detected"

                        # Dismiss title overlay via genuine touch tap
                        ctx.ensure_playing()
                        assert ctx.get_state()["phase"] == "aiming"

                        # Audit HUD layout (includes live CDP 62/34 safe-area check on Chromium!)
                        hud_res = ctx.audit_hud(expect_central_clear=True)
                        hud_res.assert_passed(f"{profile_id} HUD safe-area audit")

                        if profile_id == "iphone18pro_portrait":
                            # Confirm CDP Emulation.setSafeAreaInsetsOverride genuinely moved top HUD >= 60px!
                            els = ctx.collect_hud_elements()
                            top_els = [e for e in els if float(e["top"]) < 200]
                            assert top_els and min(float(e["top"]) for e in top_els) >= 60.0, (
                                f"CDP safe-area top=62 override did not shift top HUD: {top_els}"
                            )

                        before = ctx.capture_png()
                        check_non_blank(before, roi=ROI_STAGE).assert_passed(f"{profile_id} non-blank")
                        check_ocean_band(before, mood="sunlit_emerald").assert_passed(f"{profile_id} ocean")
                        check_scene_composition(before).assert_passed(f"{profile_id} composition")

                        # Real touch/pointer orbit + real slingshot drag
                        ctx.orbit_camera(-140.0)
                        st_after = ctx.fire_slingshot(pull_dx=0.0, pull_dy=105.0, wait_turn=False)
                        ctx.wait_for_frames(4)
                        after = ctx.capture_png()
                        assert int(st_after["shotsUsed"]) == 1, f"Expected shotsUsed==1 on {profile_id}, got {st_after}"
                        diff = compute_frame_diff(before, after, roi=ROI_STAGE)
                        assert diff.metrics["rms"] >= 5.0, f"Expected live frame diff >=5.0 on {profile_id}, got {diff.metrics}"

                        # Verify strict zero-error invariants pass on clean run
                        ctx.assert_invariants(check_canvas=True)
                        engine_metrics[profile_id] = {
                            "rms": diff.metrics["rms"],
                            "hud_elements": int(hud_res.metrics["hud_element_count"]),
                        }
                    finally:
                        cleanup()

                    # Negative proof: verify ?trigger_console_error=1 IS caught by session.console_errors
                    neg_ctx, neg_cleanup = pool.open_adhoc_session(profile_id)
                    try:
                        neg_ctx.goto(f"{srv.subpath_url}?trigger_console_error=1", wait_ready=True)
                        assert len(neg_ctx.console_errors) >= 1, (
                            f"Error collector failed to capture deliberate console.error on {profile_id}!"
                        )
                        assert any("SELF_CHECK_EXPECTED_ERROR" in e for e in neg_ctx.console_errors), (
                            f"Expected marker not found in console_errors: {neg_ctx.console_errors}"
                        )
                    finally:
                        neg_cleanup()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    assert not os.path.exists(tmp_dir), f"Ephemeral fixture directory leaked: {tmp_dir}"
    return engine_metrics


def run_self_check() -> int:
    """Run all 5 self-check phases, print crisp diagnostics, and return exit code (0 iff all pass)."""
    phases = [
        ("Phase 1: AST & Static Integrity (zero .getdata(), zero src/ imports)", _phase1_ast_and_imports),
        ("Phase 2: Registry & 100% F1-F18 Coverage Audit", _phase2_registry_and_coverage),
        ("Phase 3: DualMountServer Routing, MIME, 403/404, No COOP/COEP & Root-Escape Guard", _phase3_dual_mount_server),
        ("Phase 4: Pillow 13.0.0 Visual & HUD Analyzer Positive/Negative Unit Tests", _phase4_visual_unit_tests),
        ("Phase 5: Live Dual-Engine Playwright Harness (Chromium SwiftShader + WebKit Safari 27.2)", _phase5_live_dual_engine_playwright),
    ]
    print("=== KEYSTONE: TIDEBREAKER E2E --self-check ===")
    for label, fn in phases:
        try:
            info = fn()
            print(f"[PASS] {label} -> {info}")
        except Exception as exc:
            print(f"[FAIL] {label} -> {type(exc).__name__}: {exc}")
            return 1
    print("=== ALL 5 SELF-CHECK PHASES PASSED ===")
    return 0
