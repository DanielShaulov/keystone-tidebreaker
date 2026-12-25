"""Tier 1: 72 isolated feature happy-path E2E tests across F1-F18."""

from __future__ import annotations

import json
import re
from typing import Any

from .config import MAX_BACKING_DPR, MAX_DRAW_CALLS, MAX_TRIANGLES
from .harness import ControlNotFoundError, TestContext
from .registry import e2e_test
from .visual import (
    ROI_ARCH,
    ROI_OCEAN,
    ROI_STAGE,
    check_non_blank,
    check_ocean_band,
    check_scene_composition,
    compute_frame_diff,
)


def _load_stage_with_ordnance(
    ctx: TestContext,
    kind: str,
    preferred_indices: tuple[int, ...] = (1, 2, 3, 5, 8, 10, 11),
) -> dict[str, Any]:
    """Load the first stage from preferred_indices where `kind` ordnance can be selected via UI."""
    for idx in preferred_indices:
        ctx.load_stage(idx, wait_settle=True)
        btn = ctx.try_find_control(f"ordnance:{kind}", timeout_ms=700, require_enabled=True)
        if btn is None:
            continue
        ctx.tap_or_click(btn["cx"], btn["cy"])
        ctx.wait_for_frames(3)
        st = ctx.get_state()
        if st.get("selectedOrdnance") == kind:
            return st
    raise AssertionError(
        f"No stage in {preferred_indices} exposed an enabled UI control that selected ordnance {kind!r}"
    )


def _boot_if_isolated(ctx: TestContext, *, play: bool = True, subpath: bool = False) -> dict[str, Any]:
    ctx.goto(subpath=subpath, wait_ready=True, reset_server_telemetry=subpath)
    if play:
        return ctx.ensure_playing()
    return ctx.get_state()


# =============================================================================
# Area 1: Boot, WebGL2 & HDR Pipeline (F4, F18) — 7 tests
# =============================================================================


@e2e_test(
    id="T1_RENDER_01",
    tier=1,
    features=("F4", "F18"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Cold boot initializes WebGL2 on iPhone 18 Pro portrait (402x874 @ 3x)",
)
def test_t1_render_01(ctx: TestContext) -> None:
    st = _boot_if_isolated(ctx, play=False)
    assert st["isWebGL2"] is True
    guard = ctx.check_css_guardrails()
    assert guard["canvasRect"] is not None
    assert abs(guard["canvasRect"]["width"] - 402) <= 2
    assert abs(guard["canvasRect"]["height"] - 874) <= 2
    ctx.assert_gpu_budgets(st)


@e2e_test(
    id="T1_RENDER_02",
    tier=1,
    features=("F4",),
    profile="iphone18pro_portrait",
    description="Aiming viewport renders non-blank HDR scene with rich luminance variance",
)
def test_t1_render_02(ctx: TestContext) -> None:
    png = ctx.capture_png()
    res = check_non_blank(png, roi=ROI_STAGE, min_lum_std=10.0, min_buckets=16, min_mean=12.0, max_mean=245.0)
    res.assert_passed("T1_RENDER_02 non-blank")
    ctx.metrics.update(res.metrics)


@e2e_test(
    id="T1_RENDER_03",
    tier=1,
    features=("F4",),
    profile="iphone18pro_portrait",
    description="Stage 1 stays strictly within mobile draw call (<=100) and triangle (<=150k) budgets",
)
def test_t1_render_03(ctx: TestContext) -> None:
    st = ctx.get_state()
    ctx.assert_gpu_budgets(st)
    ctx.metrics["drawCalls"] = st["drawCalls"]
    ctx.metrics["triangles"] = st["triangles"]


@e2e_test(
    id="T1_RENDER_04",
    tier=1,
    features=("F4", "F1"),
    profile="iphone18pro_portrait",
    description="Canvas backing store caps pixelRatio at <=2x on 3x DPR iPhone 18 Pro",
)
def test_t1_render_04(ctx: TestContext) -> None:
    guard = ctx.check_css_guardrails()
    assert guard["devicePixelRatio"] >= 2.9, f"Expected 3x profile DPR, got {guard['devicePixelRatio']}"
    rect_w = float(guard["canvasRect"]["width"])
    backing_w = float(guard["canvasBacking"]["width"])
    ratio = backing_w / max(1.0, rect_w)
    assert 0.9 <= ratio <= MAX_BACKING_DPR, (
        f"Canvas backing DPR cap violated: backing_w={backing_w}, css_w={rect_w}, ratio={ratio:.2f} > {MAX_BACKING_DPR}"
    )
    ctx.metrics["backing_dpr"] = round(ratio, 3)


@e2e_test(
    id="T1_RENDER_05",
    tier=1,
    features=("F4",),
    profile="iphone18pro_portrait",
    description="HDR bloom & ACES tone mapping preserve highlights without pure-white blow-out",
)
def test_t1_render_05(ctx: TestContext) -> None:
    st = ctx.get_state()
    assert st["isWebGL2"] is True
    png = ctx.capture_png()
    res = check_non_blank(png, roi=ROI_STAGE, min_lum_std=10.0, min_buckets=16, min_mean=12.0, max_mean=240.0)
    res.assert_passed("T1_RENDER_05 HDR luminance")
    assert res.metrics["lum_max"] >= 180.0, f"Expected bright sunlit highlights >=180, got {res.metrics}"
    assert res.metrics["lum_mean"] < 240.0, f"Scene appears blown out: {res.metrics}"


@e2e_test(
    id="T1_RENDER_06",
    tier=1,
    features=("F4",),
    profile="iphone18pro_portrait",
    description="Distinct lighting moods across stages render non-blank with measurable visual variety",
)
def test_t1_render_06(ctx: TestContext) -> None:
    stage_indices = (0, 3, 6, 11)
    captures: list[bytes] = []
    for idx in stage_indices:
        st = ctx.load_stage(idx, wait_settle=True)
        ctx.assert_gpu_budgets(st)
        png = ctx.capture_png()
        check_non_blank(png, roi=ROI_STAGE).assert_passed(f"stage {idx + 1} non-blank")
        captures.append(png)

    max_rms = 0.0
    for i in range(len(captures)):
        for j in range(i + 1, len(captures)):
            diff = compute_frame_diff(captures[i], captures[j], roi=ROI_STAGE)
            max_rms = max(max_rms, diff.metrics["rms"])
    assert max_rms >= 6.0, f"Expected measurable palette/scene difference across lighting moods, max_rms={max_rms:.2f}"
    ctx.metrics["max_mood_rms"] = round(max_rms, 2)


@e2e_test(
    id="T1_RENDER_07",
    tier=1,
    features=("F4", "F18"),
    profile="webkit_iphone18pro",
    isolated=True,
    description="Cold boot WebGL2 HDR render succeeds on WebKit Safari 27.2 (402x874 @ 3x)",
)
def test_t1_render_07(ctx: TestContext) -> None:
    st = _boot_if_isolated(ctx, play=True)
    ctx.assert_gpu_budgets(st)
    png = ctx.capture_png()
    check_non_blank(png, roi=ROI_STAGE).assert_passed("WebKit non-blank render")


# =============================================================================
# Area 2: Portrait Viewport, Safe-Area Shell & Touch/Gesture Lock (F1, F2) — 10 tests
# =============================================================================


@e2e_test(
    id="T1_VP_01",
    tier=1,
    features=("F1",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Viewport meta tag enforces device-width, viewport-fit=cover, and maximum-scale=1",
)
def test_t1_vp_01(ctx: TestContext) -> None:
    _boot_if_isolated(ctx, play=False)
    guard = ctx.check_css_guardrails()
    meta = guard["metaContent"].lower()
    assert "width=device-width" in meta, f"Missing width=device-width in viewport meta: {meta!r}"
    assert "viewport-fit=cover" in meta, f"Missing viewport-fit=cover in viewport meta: {meta!r}"
    assert re.search(r"maximum-scale\s*=\s*1(\.0)?\b", meta), f"Missing maximum-scale=1 in viewport meta: {meta!r}"


@e2e_test(
    id="T1_VP_02",
    tier=1,
    features=("F1",),
    profile="iphone18pro_portrait",
    description="Root shell locks 402x874 portrait viewport with 100dvh and zero overflow/scroll",
)
def test_t1_vp_02(ctx: TestContext) -> None:
    guard = ctx.check_css_guardrails()
    assert guard["innerWidth"] == 402 and guard["innerHeight"] == 874
    assert guard["scrollWidth"] <= guard["innerWidth"] + 1
    assert guard["scrollHeight"] <= guard["innerHeight"] + 1
    assert guard["scrollX"] == 0 and guard["scrollY"] == 0
    assert guard["bodyOverflow"] == "hidden" or guard["htmlOverflow"] == "hidden"
    assert guard["has100dvh"] is True, "Expected 100dvh in CSS stylesheet"


@e2e_test(
    id="T1_VP_03",
    tier=1,
    features=("F1", "F16"),
    profile="iphone18pro_portrait",
    description="Top HUD clears Dynamic Island (62px CDP override) and bottom dock clears home indicator (34px)",
)
def test_t1_vp_03(ctx: TestContext) -> None:
    guard = ctx.check_css_guardrails()
    assert guard["hasSafeAreaTop"] is True, "Stylesheet missing env(safe-area-inset-top)"
    assert guard["hasSafeAreaBottom"] is True, "Stylesheet missing env(safe-area-inset-bottom)"
    res = ctx.audit_hud(expect_central_clear=True)
    res.assert_passed("T1_VP_03 safe-area HUD layout")
    ctx.metrics.update(res.metrics)


@e2e_test(
    id="T1_VP_04",
    tier=1,
    features=("F1", "F16"),
    profile="iphone18pro_portrait",
    description="Primary bottom touch controls respect >=20px horizontal iOS edge-swipe margin",
)
def test_t1_vp_04(ctx: TestContext) -> None:
    elements = ctx.collect_hud_elements()
    bottom_controls = [e for e in elements if e["interactive"] and float(e["bottom"]) > 874 * 0.55]
    assert bottom_controls, "Expected visible bottom interactive controls in aiming phase"
    min_left = min(float(e["left"]) for e in bottom_controls)
    min_right_gap = min(402.0 - float(e["right"]) for e in bottom_controls)
    assert min_left >= 20.0, f"Leftmost bottom control too close to edge: left={min_left:.1f}px < 20px"
    assert min_right_gap >= 20.0, f"Rightmost bottom control too close to edge: right_gap={min_right_gap:.1f}px < 20px"
    ctx.metrics["min_left"] = round(min_left, 1)
    ctx.metrics["min_right_gap"] = round(min_right_gap, 1)


@e2e_test(
    id="T1_VP_05",
    tier=1,
    features=("F1",),
    profile="desktop_hd",
    isolated=True,
    description="Desktop HD (1280x720 @ 1x) renders full-viewport canvas with zero overflow",
)
def test_t1_vp_05(ctx: TestContext) -> None:
    _boot_if_isolated(ctx, play=True)
    guard = ctx.check_css_guardrails()
    assert guard["innerWidth"] == 1280 and guard["innerHeight"] == 720
    assert guard["scrollWidth"] <= 1281 and guard["scrollHeight"] <= 721
    assert abs(guard["canvasRect"]["width"] - 1280) <= 2
    assert abs(guard["canvasRect"]["height"] - 720) <= 2


@e2e_test(
    id="T1_GEST_01",
    tier=1,
    features=("F2",),
    profile="iphone18pro_portrait",
    description="Canvas and document enforce touch-action: none and overscroll-behavior: none",
)
def test_t1_gest_01(ctx: TestContext) -> None:
    guard = ctx.check_css_guardrails()
    assert guard["canvasTouchAction"] == "none" or guard["bodyTouchAction"] == "none", (
        f"Expected touch-action: none, got canvas={guard['canvasTouchAction']!r}, body={guard['bodyTouchAction']!r}"
    )
    assert guard["overscrollNone"] is True, "Expected overscroll-behavior: none on html/body"


@e2e_test(
    id="T1_GEST_02",
    tier=1,
    features=("F2",),
    profile="iphone18pro_portrait",
    description="Root shell and HUD enforce user-select: none and -webkit-touch-callout: none",
)
def test_t1_gest_02(ctx: TestContext) -> None:
    guard = ctx.check_css_guardrails()
    assert guard["userSelectNone"] is True, "Expected user-select / -webkit-user-select: none"
    assert guard["hasWebkitTouchCalloutNone"] is True, "Expected -webkit-touch-callout: none in stylesheet"


@e2e_test(
    id="T1_GEST_03",
    tier=1,
    features=("F2", "F5"),
    profile="iphone18pro_portrait",
    description="Touch swipe across upper-mid canvas orbits view without causing page scroll",
)
def test_t1_gest_03(ctx: TestContext) -> None:
    before = ctx.capture_png()
    ctx.orbit_camera(-160.0)
    after = ctx.capture_png()
    guard = ctx.check_css_guardrails()
    assert guard["scrollX"] == 0 and guard["scrollY"] == 0
    diff = compute_frame_diff(before, after, roi=ROI_STAGE)
    assert diff.metrics["rms"] >= 5.0, f"Expected visible orbit frame change >=5.0 RMS, got {diff.metrics}"


@e2e_test(
    id="T1_GEST_04",
    tier=1,
    features=("F2", "F10"),
    profile="iphone18pro_portrait",
    description="Touch slingshot drag from getAimScreenCoords() fires shot cleanly with zero scroll",
)
def test_t1_gest_04(ctx: TestContext) -> None:
    st0 = ctx.get_state()
    st1 = ctx.fire_slingshot(pull_dx=0.0, pull_dy=105.0, wait_turn=True)
    guard = ctx.check_css_guardrails()
    assert guard["scrollY"] == 0
    assert int(st1["shotsUsed"]) == int(st0["shotsUsed"]) + 1


@e2e_test(
    id="T1_GEST_05",
    tier=1,
    features=("F2",),
    profile="webkit_iphone18pro",
    description="WebKit Safari 27.2 handles touch/pointer orbit drag without scrolling or selection",
)
def test_t1_gest_05(ctx: TestContext) -> None:
    guard0 = ctx.check_css_guardrails()
    assert guard0["userSelectNone"] is True
    before = ctx.capture_png()
    ctx.orbit_camera(-150.0)
    after = ctx.capture_png()
    guard1 = ctx.check_css_guardrails()
    assert guard1["scrollX"] == 0 and guard1["scrollY"] == 0
    diff = compute_frame_diff(before, after, roi=ROI_STAGE)
    assert diff.metrics["rms"] >= 4.0, f"Expected WebKit orbit visual change, got {diff.metrics}"


# =============================================================================
# Area 3: Fixed-Timestep Loop & Adaptive Camera / 360° Orbit (F3, F5) — 9 tests
# =============================================================================


@e2e_test(
    id="T1_LOOP_01",
    tier=1,
    features=("F3",),
    profile="iphone18pro_portrait",
    description="Animation loop advances continuously (>=6 rAF callbacks over 600ms)",
)
def test_t1_loop_01(ctx: TestContext) -> None:
    raf_count = ctx.page.evaluate(
        """() => new Promise((resolve) => {
            let count = 0;
            const start = performance.now();
            const tick = () => {
                count += 1;
                if (performance.now() - start >= 600) resolve(count);
                else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
        })"""
    )
    assert int(raf_count) >= 6, f"Expected >=6 rAF frames in 600ms, got {raf_count}"
    ctx.metrics["raf_count_600ms"] = raf_count


@e2e_test(
    id="T1_LOOP_02",
    tier=1,
    features=("F3", "F7"),
    profile="iphone18pro_portrait",
    description="Stage 1 settles stably at rest under fixed 1/60s timestep with collapseRatio < 0.05",
)
def test_t1_loop_02(ctx: TestContext) -> None:
    st = ctx.load_stage(0, wait_settle=True)
    st = ctx.wait_for_state(
        lambda s: bool(s.get("allSettled")),
        timeout_ms=5000,
        desc="Stage 1 resting settle",
    )
    assert float(st["collapseRatio"]) < 0.05, f"Unstable initial tower: collapseRatio={st['collapseRatio']}"


@e2e_test(
    id="T1_LOOP_03",
    tier=1,
    features=("F3", "F6"),
    profile="iphone18pro_portrait",
    description="Idle ocean waves animate continuously over 800ms in aiming phase",
)
def test_t1_loop_03(ctx: TestContext) -> None:
    img0 = ctx.capture_png()
    ctx.page.wait_for_timeout(850)
    img1 = ctx.capture_png()
    diff = compute_frame_diff(img0, img1, roi=ROI_OCEAN, pixel_thresh=6)
    assert diff.metrics["rms"] >= 1.2 or diff.metrics["changed_fraction"] >= 0.015, (
        f"Expected continuous ocean wave animation, got {diff.metrics}"
    )
    ctx.metrics.update(diff.metrics)


@e2e_test(
    id="T1_CAM_01",
    tier=1,
    features=("F5",),
    profile="iphone18pro_portrait",
    description="Right-to-left horizontal swipe orbits camera smoothly and updates stage pixels",
)
def test_t1_cam_01(ctx: TestContext) -> None:
    before = ctx.capture_png()
    ctx.orbit_camera(-160.0)
    after = ctx.capture_png()
    diff = compute_frame_diff(before, after, roi=ROI_STAGE, pixel_thresh=12)
    assert diff.metrics["rms"] >= 6.0 and diff.metrics["changed_fraction"] >= 0.08, (
        f"Orbit right->left diff too small: {diff.metrics}"
    )


@e2e_test(
    id="T1_CAM_02",
    tier=1,
    features=("F5",),
    profile="iphone18pro_portrait",
    description="Left-to-right horizontal swipe orbits symmetrically in opposite direction",
)
def test_t1_cam_02(ctx: TestContext) -> None:
    before = ctx.capture_png()
    ctx.orbit_camera(160.0)
    after = ctx.capture_png()
    diff = compute_frame_diff(before, after, roi=ROI_STAGE, pixel_thresh=12)
    assert diff.metrics["rms"] >= 6.0, f"Orbit left->right diff too small: {diff.metrics}"


@e2e_test(
    id="T1_CAM_03",
    tier=1,
    features=("F5", "F1"),
    profile="iphone18pro_portrait",
    description="Portrait framing shows sky, mid-ground tower, and ocean with <=5% central HUD occlusion",
)
def test_t1_cam_03(ctx: TestContext) -> None:
    png = ctx.capture_png()
    check_scene_composition(png).assert_passed("T1_CAM_03 scene composition")
    hud = ctx.audit_hud(expect_central_clear=True)
    hud.assert_passed("T1_CAM_03 unobstructed stage")


@e2e_test(
    id="T1_CAM_04",
    tier=1,
    features=("F5",),
    profile="iphone18pro_portrait",
    description="Reset button restores initial camera framing after orbiting away",
)
def test_t1_cam_04(ctx: TestContext) -> None:
    baseline = ctx.capture_png()
    ctx.orbit_camera(-180.0)
    orbited = ctx.capture_png()
    diff_orbited = compute_frame_diff(baseline, orbited, roi=ROI_ARCH)
    assert diff_orbited.metrics["rms"] >= 6.0, (
        f"Expected orbit diff >=6.0 on ROI_ARCH, got {diff_orbited.metrics}"
    )
    ctx.activate_control("reset")
    ctx.page.wait_for_timeout(350)
    ctx.wait_for_frames(4)
    restored = ctx.capture_png()
    diff_restored = compute_frame_diff(baseline, restored, roi=ROI_ARCH)
    diff_from_orbited = compute_frame_diff(orbited, restored, roi=ROI_ARCH)
    assert diff_restored.metrics["rms"] < min(12.0, diff_orbited.metrics["rms"] * 0.55), (
        f"Expected Reset to restore camera framing close to baseline: "
        f"orbited={diff_orbited.metrics}, restored={diff_restored.metrics}"
    )
    assert diff_from_orbited.metrics["rms"] >= 3.0, (
        f"Expected Reset to visibly move camera back from orbited framing, got {diff_from_orbited.metrics}"
    )


@e2e_test(
    id="T1_CAM_05",
    tier=1,
    features=("F5",),
    profile="desktop_hd",
    description="Desktop mouse drag across upper-mid canvas orbits camera cleanly",
)
def test_t1_cam_05(ctx: TestContext) -> None:
    before = ctx.capture_png()
    ctx.orbit_camera(-220.0)
    after = ctx.capture_png()
    diff = compute_frame_diff(before, after, roi=ROI_STAGE)
    assert diff.metrics["rms"] >= 6.0, f"Desktop mouse orbit diff too small: {diff.metrics}"


@e2e_test(
    id="T1_CAM_06",
    tier=1,
    features=("F5",),
    profile="desktop_hd",
    description="Desktop ArrowRight / KeyD keyboard shortcuts orbit camera smoothly",
)
def test_t1_cam_06(ctx: TestContext) -> None:
    before = ctx.capture_png()
    ctx.page.keyboard.down("ArrowRight")
    ctx.page.wait_for_timeout(450)
    ctx.page.keyboard.up("ArrowRight")
    ctx.page.keyboard.down("KeyD")
    ctx.page.wait_for_timeout(350)
    ctx.page.keyboard.up("KeyD")
    ctx.page.wait_for_timeout(200)
    ctx.wait_for_frames(3)
    after = ctx.capture_png()
    diff = compute_frame_diff(before, after, roi=ROI_ARCH)
    assert diff.metrics["rms"] >= 3.0, f"Desktop keyboard orbit diff too small on ROI_ARCH: {diff.metrics}"


# =============================================================================
# Area 4: Slingshot Aim & Four Tactical Ordnance Tools (F10) — 8 tests
# =============================================================================


@e2e_test(
    id="T1_ORD_01",
    tier=1,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Slingshot origin coordinates lie inside ergonomic portrait thumb zone",
)
def test_t1_ord_01(ctx: TestContext) -> None:
    ox, oy = ctx.get_aim_screen_coords()
    assert 402 * 0.20 <= ox <= 402 * 0.80, f"slingshotOriginX={ox} outside [0.20W, 0.80W]"
    assert 874 * 0.55 <= oy <= 874 * 0.88, f"slingshotOriginY={oy} outside [0.55H, 0.88H]"
    ctx.metrics["origin"] = [round(ox, 1), round(oy, 1)]


@e2e_test(
    id="T1_ORD_02",
    tier=1,
    features=("F10", "F13"),
    profile="iphone18pro_portrait",
    description="Holding slingshot drag displays live trajectory arc/reticle without spending shot",
)
def test_t1_ord_02(ctx: TestContext) -> None:
    idle_png = ctx.capture_png()
    held_captures: list[bytes] = []
    shots_during_hold: list[int] = []

    def _capture_hold(_page: Any) -> None:
        shots_during_hold.append(int(ctx.get_state()["shotsUsed"]))
        held_captures.append(ctx.capture_png())

    ctx.fire_slingshot(
        pull_dx=0.0,
        pull_dy=92.0,
        hold_before_up_ms=160,
        on_hold=_capture_hold,
        return_to_origin=True,
    )
    assert shots_during_hold == [0], f"Shot spent while still holding aim: {shots_during_hold}"
    assert held_captures, "Failed to capture mid-hold screenshot"
    diff = compute_frame_diff(idle_png, held_captures[0], roi=ROI_ARCH, pixel_thresh=10)
    assert diff.metrics["rms"] >= 1.5 or diff.metrics["changed_fraction"] >= 0.005, (
        f"Expected visible ballistic trajectory preview during hold on ROI_ARCH, got {diff.metrics}"
    )


@e2e_test(
    id="T1_ORD_03",
    tier=1,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Pulling slingshot and releasing decrements shot budget and completes simulating turn",
)
def test_t1_ord_03(ctx: TestContext) -> None:
    st0 = ctx.get_state()
    rem0 = int(st0["shotsRemaining"])
    st1 = ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True)
    assert int(st1["shotsUsed"]) == 1
    assert int(st1["shotsRemaining"]) == rem0 - 1
    assert st1["phase"] in ("aiming", "victory", "defeat")


@e2e_test(
    id="T1_ORD_04",
    tier=1,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Tungsten Slug selectable via UI dock and delivers high-momentum impact",
)
def test_t1_ord_04(ctx: TestContext) -> None:
    st = ctx.select_ordnance_via_ui("slug")
    assert st["selectedOrdnance"] == "slug"
    before = ctx.capture_png()
    st_after = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    after = ctx.capture_png()
    diff = compute_frame_diff(before, after, roi=ROI_ARCH)
    assert float(st_after["collapseRatio"]) > 0.0 or diff.metrics["rms"] >= 4.0, (
        f"Expected slug impact on Stage 1, state={st_after}, diff={diff.metrics}"
    )


@e2e_test(
    id="T1_ORD_05",
    tier=1,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Breach Charge selectable via UI dock, arms on impact, and detonates",
)
def test_t1_ord_05(ctx: TestContext) -> None:
    _load_stage_with_ordnance(ctx, "breach", (1, 2, 3, 5, 11))
    before = ctx.capture_png()
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=False)
    saw_armed = False
    for _ in range(25):
        st = ctx.get_state()
        if st.get("hasArmedBreach"):
            saw_armed = True
            break
        if st.get("phase") in ("victory", "defeat"):
            break
        ctx.page.wait_for_timeout(80)
    st_end = ctx.wait_for_turn_complete(0)
    after = ctx.capture_png()
    diff = compute_frame_diff(before, after, roi=ROI_ARCH)
    assert saw_armed or float(st_end["collapseRatio"]) > 0.0 or diff.metrics["rms"] >= 5.0, (
        f"Breach charge neither armed nor caused visible explosion: state={st_end}, diff={diff.metrics}"
    )


@e2e_test(
    id="T1_ORD_06",
    tier=1,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Manual Detonate trigger explodes armed Breach Charge early",
)
def test_t1_ord_06(ctx: TestContext) -> None:
    _load_stage_with_ordnance(ctx, "breach", (1, 2, 3, 5, 11))
    before = ctx.capture_png()
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=False)
    armed = False
    for _ in range(30):
        st = ctx.get_state()
        if st.get("hasArmedBreach"):
            armed = True
            break
        if st.get("phase") in ("victory", "defeat"):
            break
        ctx.page.wait_for_timeout(60)
    assert armed is True, f"Breach Charge never entered armed state (hasArmedBreach===true); state={ctx.get_state()}"
    ctx.activate_control("detonate", timeout_ms=1000, require_enabled=True)
    ctx.wait_for_state(lambda s: not s.get("hasArmedBreach"), timeout_ms=4000, desc="breach detonated")
    st_end = ctx.wait_for_turn_complete(0)
    after = ctx.capture_png()
    assert st_end["hasArmedBreach"] is False
    assert float(st_end["collapseRatio"]) > 0.0 or compute_frame_diff(before, after, roi=ROI_ARCH).metrics["rms"] >= 4.0


@e2e_test(
    id="T1_ORD_07",
    tier=1,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Resonance Impactor selectable via UI dock and fires ricochet sphere",
)
def test_t1_ord_07(ctx: TestContext) -> None:
    st0 = _load_stage_with_ordnance(ctx, "resonance", (3, 4, 8, 9, 11))
    assert st0["selectedOrdnance"] == "resonance"
    before = ctx.capture_png()
    st1 = ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True)
    after = ctx.capture_png()
    assert int(st1["shotsUsed"]) == 1
    assert float(st1["collapseRatio"]) > 0.0 or compute_frame_diff(before, after, roi=ROI_ARCH).metrics["rms"] >= 3.0


@e2e_test(
    id="T1_ORD_08",
    tier=1,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Vortex Imploder selectable via UI dock and drives inward pull + collapse",
)
def test_t1_ord_08(ctx: TestContext) -> None:
    st0 = _load_stage_with_ordnance(ctx, "vortex", (5, 6, 10, 11))
    assert st0["selectedOrdnance"] == "vortex"
    before = ctx.capture_png()
    st1 = ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=True)
    after = ctx.capture_png()
    assert int(st1["shotsUsed"]) == 1
    assert float(st1["collapseRatio"]) > 0.0 or compute_frame_diff(before, after, roi=ROI_ARCH).metrics["rms"] >= 3.5


# =============================================================================
# Area 5: Rapier3D Physics & Breakable Structural Collapse (F7, F8) — 8 tests
# =============================================================================


@e2e_test(
    id="T1_PHYS_01",
    tier=1,
    features=("F7",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Single-threaded Rapier3D WASM boots cleanly without COOP/COEP (crossOriginIsolated===false)",
)
def test_t1_phys_01(ctx: TestContext) -> None:
    st = _boot_if_isolated(ctx, play=True)
    coi = ctx.page.evaluate("() => Boolean(window.crossOriginIsolated)")
    assert coi is False, f"Expected crossOriginIsolated===false (no COOP/COEP), got {coi}"
    assert int(st["shotsRemaining"]) >= 1
    assert int(st["totalStages"]) == 12


@e2e_test(
    id="T1_PHYS_02",
    tier=1,
    features=("F7",),
    profile="iphone18pro_portrait",
    description="Projectile impact awakens dynamic Rapier3D rigid bodies (activeBodiesCount > 0)",
)
def test_t1_phys_02(ctx: TestContext) -> None:
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=False)
    st_active = ctx.wait_for_state(
        lambda s: int(s.get("activeBodiesCount", 0)) > 0 or float(s.get("collapseRatio", 0.0)) > 0.0,
        timeout_ms=5000,
        poll_ms=50,
        desc="dynamic rigid bodies awaken on impact",
    )
    assert int(st_active["activeBodiesCount"]) > 0 or float(st_active["collapseRatio"]) > 0.0
    ctx.wait_for_turn_complete(0)


@e2e_test(
    id="T1_PHYS_03",
    tier=1,
    features=("F7",),
    profile="iphone18pro_portrait",
    description="Post-impact debris settles cleanly with finite collapseRatio in [0, 1]",
)
def test_t1_phys_03(ctx: TestContext) -> None:
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=True)
    ratio = float(st["collapseRatio"])
    assert 0.0 <= ratio <= 1.0, f"Invalid collapseRatio={ratio}"
    assert st["phase"] in ("aiming", "victory", "defeat")


@e2e_test(
    id="T1_PHYS_04",
    tier=1,
    features=("F7",),
    profile="iphone18pro_portrait",
    description="Reset after demolition tears down prior physics world and restores clean stage state",
)
def test_t1_phys_04(ctx: TestContext) -> None:
    st_hit = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    assert int(st_hit["shotsUsed"]) == 1
    ctx.activate_control("reset")
    st_reset = ctx.wait_for_state(
        lambda s: int(s.get("shotsUsed", -1)) == 0 and s.get("phase") == "aiming",
        timeout_ms=5000,
        desc="reset restores stage 1",
    )
    assert float(st_reset["collapseRatio"]) < 0.05


@e2e_test(
    id="T1_COLLAPSE_01",
    tier=1,
    features=("F8",),
    profile="iphone18pro_portrait",
    description="Direct slug impact into Stage 1 keystone breaks bonds and raises collapseRatio >= 0.05",
)
def test_t1_collapse_01(ctx: TestContext) -> None:
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    if float(st["collapseRatio"]) < 0.05 and int(st["shotsRemaining"]) > 0:
        st = ctx.fire_slingshot(pull_dx=-15.0, pull_dy=115.0, wait_turn=True)
    assert float(st["collapseRatio"]) >= 0.05, f"Expected structural collapse >=0.05, got {st['collapseRatio']}"


@e2e_test(
    id="T1_COLLAPSE_02",
    tier=1,
    features=("F8",),
    profile="iphone18pro_portrait",
    description="Cascading structural collapse progresses monotonically after initial impact",
)
def test_t1_collapse_02(ctx: TestContext) -> None:
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=114.0, wait_turn=False)
    ctx.page.wait_for_timeout(400)
    r_early = float(ctx.get_state()["collapseRatio"])
    ctx.page.wait_for_timeout(2000)
    r_late = float(ctx.get_state()["collapseRatio"])
    assert r_late >= r_early - 0.01, f"collapseRatio regressed unexpectedly: early={r_early}, late={r_late}"
    ctx.wait_for_turn_complete(0)
    final_ratio = float(ctx.get_state()["collapseRatio"])
    assert final_ratio >= r_early - 0.01 and final_ratio > 0.0


@e2e_test(
    id="T1_COLLAPSE_03",
    tier=1,
    features=("F8", "F16"),
    profile="iphone18pro_portrait",
    description="Demolishing Stage 1 past collapseThreshold triggers victory with stars >= 1 and score > 0",
)
def test_t1_collapse_03(ctx: TestContext) -> None:
    st = ctx.fire_aimed_shots_until_victory()
    assert st["phase"] == "victory", f"Expected Stage 1 victory after aimed shots, got {st}"
    assert float(st["collapseRatio"]) >= float(st["collapseThreshold"]) - 0.001
    assert int(st["stars"]) >= 1
    assert int(st["score"]) > 0


@e2e_test(
    id="T1_COLLAPSE_04",
    tier=1,
    features=("F8",),
    profile="iphone18pro_portrait",
    description="Collapse thresholds across sample stages lie in [0.5, 0.95] and fresh ratio <= 0.05",
)
def test_t1_collapse_04(ctx: TestContext) -> None:
    for idx in (0, 4, 8, 11):
        st = ctx.load_stage(idx, wait_settle=True)
        thresh = float(st["collapseThreshold"])
        assert 0.50 <= thresh <= 0.95, f"Stage {idx + 1} invalid collapseThreshold={thresh}"
        assert float(st["collapseRatio"]) <= 0.05, f"Stage {idx + 1} fresh collapseRatio={st['collapseRatio']}"


# =============================================================================
# Area 6: Ocean, Buoyancy, Anti-LEGO PBR Architecture & VFX (F6, F9, F11, F12, F13) — 10 tests
# =============================================================================


@e2e_test(
    id="T1_OCEAN_01",
    tier=1,
    features=("F12", "F6"),
    profile="iphone18pro_portrait",
    description="Lower viewport renders sunlit emerald/teal GLSL ocean band with wave texture",
)
def test_t1_ocean_01(ctx: TestContext) -> None:
    png = ctx.capture_png()
    res = check_ocean_band(png, mood="sunlit_emerald", min_aquatic_frac=0.22, min_band_std=4.0)
    res.assert_passed("T1_OCEAN_01 sunlit emerald ocean")
    ctx.metrics.update(res.metrics)


@e2e_test(
    id="T1_OCEAN_02",
    tier=1,
    features=("F12", "F6"),
    profile="iphone18pro_portrait",
    description="Gerstner wave shader animates ocean band cleanly over 900ms idle interval",
)
def test_t1_ocean_02(ctx: TestContext) -> None:
    p0 = ctx.capture_png()
    ctx.page.wait_for_timeout(900)
    p1 = ctx.capture_png()
    diff = compute_frame_diff(p0, p1, roi=ROI_OCEAN, pixel_thresh=6)
    assert diff.metrics["rms"] >= 1.2 or diff.metrics["changed_fraction"] >= 0.015, (
        f"Ocean band did not animate over 900ms: {diff.metrics}"
    )


@e2e_test(
    id="T1_OCEAN_03",
    tier=1,
    features=("F12",),
    profile="iphone18pro_portrait",
    description="Ocean shader passes aquatic check across golden, emerald_noon, and storm_break stages",
)
def test_t1_ocean_03(ctx: TestContext) -> None:
    for idx in (0, 3, 11):
        ctx.load_stage(idx, wait_settle=True)
        png = ctx.capture_png()
        check_ocean_band(png, mood="any").assert_passed(f"Stage {idx + 1} ocean check")


@e2e_test(
    id="T1_BUOY_01",
    tier=1,
    features=("F9",),
    profile="iphone18pro_portrait",
    description="Demolished timber/stone blocks plunge into ocean and settle without NaN/instability",
)
def test_t1_buoy_01(ctx: TestContext) -> None:
    ctx.load_stage(4, wait_settle=True)  # Stage 5: Timber Crane Pier
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    if float(st["collapseRatio"]) == 0.0 and int(st["shotsRemaining"]) > 0:
        st = ctx.fire_slingshot(pull_dx=16.0, pull_dy=112.0, wait_turn=True)
    assert float(st["collapseRatio"]) > 0.0
    assert st["phase"] in ("aiming", "victory", "defeat")


@e2e_test(
    id="T1_BUOY_02",
    tier=1,
    features=("F9", "F6"),
    profile="iphone18pro_portrait",
    description="Floating timber debris on Gerstner waves remains visually valid and within GPU budget after 1.5s",
)
def test_t1_buoy_02(ctx: TestContext) -> None:
    ctx.load_stage(4, wait_settle=True)
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True)
    if float(st["collapseRatio"]) == 0.0 and int(st["shotsRemaining"]) > 0 and st["phase"] == "aiming":
        st = ctx.fire_slingshot(pull_dx=16.0, pull_dy=112.0, wait_turn=True)
    ctx.page.wait_for_timeout(1500)
    st = ctx.get_state()
    assert float(st["collapseRatio"]) > 0.0, f"Expected floating debris plunge (collapseRatio > 0.0), got {st}"
    ctx.assert_gpu_budgets(st)
    png = ctx.capture_png()
    check_non_blank(png, roi=ROI_STAGE).assert_passed("Post-splash buoyancy render")


@e2e_test(
    id="T1_ARCH_01",
    tier=1,
    features=("F11",),
    profile="iphone18pro_portrait",
    description="Mid-ground anti-LEGO architecture exhibits rich edge energy, contrast, and sky-ocean separation",
)
def test_t1_arch_01(ctx: TestContext) -> None:
    png = ctx.capture_png()
    res = check_scene_composition(png, min_arch_edge=3.5, min_arch_std=12.0, min_sky_ocean_delta=18.0)
    res.assert_passed("T1_ARCH_01 architectural detail")
    ctx.metrics.update(res.metrics)


@e2e_test(
    id="T1_ARCH_02",
    tier=1,
    features=("F11", "F4"),
    profile="iphone18pro_portrait",
    description="Glass Atrium (4), Timber Pier (5), and Steel Truss (9) render distinct PBR detail within budget",
)
def test_t1_arch_02(ctx: TestContext) -> None:
    for idx in (3, 4, 8):
        st = ctx.load_stage(idx, wait_settle=True)
        ctx.assert_gpu_budgets(st)
        png = ctx.capture_png()
        check_non_blank(png, roi=ROI_STAGE).assert_passed(f"Stage {idx + 1} non-blank")
        check_scene_composition(png, min_arch_edge=3.0).assert_passed(f"Stage {idx + 1} arch composition")


@e2e_test(
    id="T1_VFX_01",
    tier=1,
    features=("F13",),
    profile="iphone18pro_portrait",
    description="Projectile impact produces measurable visual delta (debris, dust, splash VFX)",
)
def test_t1_vfx_01(ctx: TestContext) -> None:
    before = ctx.capture_png()
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=114.0, wait_turn=False)
    ctx.page.wait_for_timeout(450)
    mid = ctx.capture_png()
    ctx.wait_for_turn_complete(0)
    after = ctx.capture_png()
    diff_mid = compute_frame_diff(before, mid, roi=ROI_ARCH)
    diff_after = compute_frame_diff(before, after, roi=ROI_ARCH)
    assert max(diff_mid.metrics["rms"], diff_after.metrics["rms"]) >= 4.0, (
        f"Expected visible impact/VFX frame diff >=4.0 on ROI_ARCH, mid={diff_mid.metrics}, after={diff_after.metrics}"
    )


@e2e_test(
    id="T1_VFX_02",
    tier=1,
    features=("F13", "F4"),
    profile="iphone18pro_portrait",
    description="Active destruction VFX keeps drawCalls <= 100 via GPU InstancedMesh batching",
)
def test_t1_vfx_02(ctx: TestContext) -> None:
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=114.0, wait_turn=False)
    peak_draws = 0
    for _ in range(12):
        st = ctx.get_state()
        peak_draws = max(peak_draws, int(st["drawCalls"]))
        assert int(st["drawCalls"]) <= MAX_DRAW_CALLS, f"VFX burst exceeded drawCalls: {st['drawCalls']}"
        ctx.page.wait_for_timeout(80)
    ctx.wait_for_turn_complete(0)
    ctx.metrics["peak_vfx_draw_calls"] = peak_draws


@e2e_test(
    id="T1_VFX_03",
    tier=1,
    features=("F13", "F10"),
    profile="iphone18pro_portrait",
    description="Aim trajectory ribbon appears during slingshot hold and disappears cleanly on cancel",
)
def test_t1_vfx_03(ctx: TestContext) -> None:
    idle = ctx.capture_png()
    held_imgs: list[bytes] = []

    def _on_hold(_page: Any) -> None:
        held_imgs.append(ctx.capture_png())

    ctx.fire_slingshot(
        pull_dx=0.0,
        pull_dy=95.0,
        hold_before_up_ms=140,
        on_hold=_on_hold,
        return_to_origin=True,
    )
    ctx.wait_for_frames(4)
    after_cancel = ctx.capture_png()
    st = ctx.get_state()
    assert int(st["shotsUsed"]) == 0, f"Cancel drag unexpectedly fired shot: {st}"
    diff_hold = compute_frame_diff(idle, held_imgs[0], roi=ROI_ARCH, pixel_thresh=10)
    diff_cancel = compute_frame_diff(idle, after_cancel, roi=ROI_ARCH, pixel_thresh=10)
    assert diff_hold.metrics["rms"] >= 1.5 or diff_hold.metrics["changed_fraction"] >= 0.005, (
        f"Expected visible aim trajectory preview during hold on ROI_ARCH, got {diff_hold.metrics}"
    )
    assert diff_cancel.metrics["rms"] < max(1.2, diff_hold.metrics["rms"] * 0.60), (
        f"Aim VFX did not clear after cancel: hold={diff_hold.metrics}, cancel={diff_cancel.metrics}"
    )


# =============================================================================
# Area 7: Procedural Web Audio Foley & Mute (F15) — 5 tests
# =============================================================================


@e2e_test(
    id="T1_AUDIO_01",
    tier=1,
    features=("F15",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Tapping Start/Play unlocks Web Audio cleanly on gesture without exceptions",
)
def test_t1_audio_01(ctx: TestContext) -> None:
    st = _boot_if_isolated(ctx, play=True)
    assert st["phase"] == "aiming"
    assert st["muted"] is False


@e2e_test(
    id="T1_AUDIO_02",
    tier=1,
    features=("F15", "F16"),
    profile="iphone18pro_portrait",
    description="Tapping Mute HUD button sets state.muted to true",
)
def test_t1_audio_02(ctx: TestContext) -> None:
    assert ctx.get_state()["muted"] is False
    ctx.activate_control("mute")
    st = ctx.wait_for_state(lambda s: s.get("muted") is True, timeout_ms=2500, desc="mute -> true")
    assert st["muted"] is True


@e2e_test(
    id="T1_AUDIO_03",
    tier=1,
    features=("F15", "F16"),
    profile="iphone18pro_portrait",
    description="Tapping Mute button twice restores state.muted back to false",
)
def test_t1_audio_03(ctx: TestContext) -> None:
    ctx.activate_control("mute")
    ctx.wait_for_state(lambda s: s.get("muted") is True, timeout_ms=2500, desc="mute on")
    ctx.activate_control("mute")
    st = ctx.wait_for_state(lambda s: s.get("muted") is False, timeout_ms=2500, desc="mute off")
    assert st["muted"] is False


@e2e_test(
    id="T1_AUDIO_04",
    tier=1,
    features=("F15",),
    profile="iphone18pro_portrait",
    description="Unmuted launch, fracture, impact, and splash foley fire zero Web Audio errors",
)
def test_t1_audio_04(ctx: TestContext) -> None:
    assert ctx.get_state()["muted"] is False
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=114.0, wait_turn=True)
    assert int(st["shotsUsed"]) == 1
    assert not ctx.console_errors and not ctx.page_errors


@e2e_test(
    id="T1_AUDIO_05",
    tier=1,
    features=("F15",),
    profile="webkit_iphone18pro",
    description="WebKit Safari 27.2 gesture audio unlock + impact foley execute error-free",
)
def test_t1_audio_05(ctx: TestContext) -> None:
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True)
    assert int(st["shotsUsed"]) == 1
    assert not ctx.console_errors and not ctx.page_errors


# =============================================================================
# Area 8: 12 Stages, Endless Spire, Persistence & Portrait HUD (F14, F16) — 10 tests
# =============================================================================


@e2e_test(
    id="T1_STAGE_01",
    tier=1,
    features=("F14",),
    profile="iphone18pro_portrait",
    description="Game exposes 12 handcrafted stages starting on Stage 1 (index 0, non-endless)",
)
def test_t1_stage_01(ctx: TestContext) -> None:
    st = ctx.get_state()
    assert int(st["totalStages"]) == 12
    assert int(st["stageIndex"]) == 0
    assert st["isEndless"] is False
    assert isinstance(st["stageName"], str) and len(st["stageName"].strip()) >= 3


@e2e_test(
    id="T1_STAGE_02",
    tier=1,
    features=("F14",),
    profile="iphone18pro_portrait",
    description="All 12 stages load cleanly with 12 unique names, valid budgets, and GPU compliance",
)
def test_t1_stage_02(ctx: TestContext) -> None:
    names: list[str] = []
    for idx in range(12):
        st = ctx.load_stage(idx, wait_settle=False)
        assert int(st["stageIndex"]) == idx
        assert st["isEndless"] is False
        assert int(st["shotsRemaining"]) >= 1
        assert int(st["parShots"]) >= 1
        ctx.assert_gpu_budgets(st)
        names.append(str(st["stageName"]).strip())
    assert len(set(names)) == 12, f"Expected 12 unique stage names, got {names}"


@e2e_test(
    id="T1_STAGE_03",
    tier=1,
    features=("F14", "F16"),
    profile="iphone18pro_portrait",
    description="Stage Select HUD drawer opens, selects Stage 3, and closes cleanly",
)
def test_t1_stage_03(ctx: TestContext) -> None:
    ctx.activate_control("stages")
    ctx.wait_for_frames(3)
    ctx.activate_control("stage_item", stage_idx=2, timeout_ms=3000)
    st = ctx.wait_for_state(lambda s: int(s.get("stageIndex", -1)) == 2, timeout_ms=4000, desc="stage 3 loaded")
    assert st["phase"] == "aiming"


@e2e_test(
    id="T1_STAGE_04",
    tier=1,
    features=("F14",),
    profile="iphone18pro_portrait",
    description="Endless Procedural Spire loads with isEndless===true, valid budget, and non-blank render",
)
def test_t1_stage_04(ctx: TestContext) -> None:
    st = ctx.load_stage("endless", seed=1337, wait_settle=True)
    assert st["isEndless"] is True
    assert int(st["shotsRemaining"]) >= 1
    ctx.assert_gpu_budgets(st)
    check_non_blank(ctx.capture_png(), roi=ROI_STAGE).assert_passed("Endless Spire non-blank")


@e2e_test(
    id="T1_STAGE_05",
    tier=1,
    features=("F14",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Stage completion writes valid JSON progression to localStorage and persists across reload",
)
def test_t1_stage_05(ctx: TestContext) -> None:
    _boot_if_isolated(ctx, play=True)
    st = ctx.fire_aimed_shots_until_victory()
    assert st["phase"] == "victory", f"Could not complete Stage 1 to test persistence: {st}"
    ls_before = ctx.page.evaluate(
        "() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]))"
    )
    assert len(ls_before) >= 1, "Expected progression entry written to localStorage on victory"
    valid_json_found = False
    for raw in ls_before.values():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                valid_json_found = True
        except Exception:
            pass
    assert valid_json_found, f"Expected valid JSON progression payload in localStorage, got {ls_before}"

    ctx.page.reload(wait_until="domcontentloaded")
    ctx.wait_for_game_ready()
    ls_after = ctx.page.evaluate(
        "() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]))"
    )
    assert ls_after == ls_before, f"localStorage did not persist across reload: before={ls_before}, after={ls_after}"


@e2e_test(
    id="T1_HUD_01",
    tier=1,
    features=("F16",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Fresh load presents Title overlay and Start/Play button transitions title -> aiming",
)
def test_t1_hud_01(ctx: TestContext) -> None:
    st0 = _boot_if_isolated(ctx, play=False)
    assert st0["phase"] == "title", f"Expected initial phase 'title', got {st0['phase']!r}"
    ctx.activate_control("start_play", timeout_ms=4000)
    st1 = ctx.wait_for_state(lambda s: s.get("phase") == "aiming", timeout_ms=4000, desc="title dismissed")
    assert st1["phase"] == "aiming"


@e2e_test(
    id="T1_HUD_02",
    tier=1,
    features=("F16",),
    profile="iphone18pro_portrait",
    description="Top status HUD displays stage label, collapse percentage, and shots count",
)
def test_t1_hud_02(ctx: TestContext) -> None:
    st = ctx.get_state()
    hud_text = ctx.page.evaluate("() => (document.body.innerText || '').trim()")
    assert "%" in hud_text, f"Expected collapse percentage indicator '%' in visible HUD text: {hud_text!r}"
    assert str(int(st["shotsRemaining"])) in hud_text, (
        f"Expected shots count {st['shotsRemaining']} in HUD text: {hud_text!r}"
    )
    stage_match = (
        str(st["stageName"]).lower() in hud_text.lower()
        or f"stage {int(st['stageIndex']) + 1}" in hud_text.lower()
        or f"{int(st['stageIndex']) + 1}/{int(st['totalStages'])}" in hud_text
        or f"{int(st['stageIndex']) + 1} / {int(st['totalStages'])}" in hud_text
    )
    assert stage_match, f"Expected stage indicator in HUD text: {hud_text!r}"


@e2e_test(
    id="T1_HUD_03",
    tier=1,
    features=("F16",),
    profile="iphone18pro_portrait",
    description="Bottom ordnance dock controls are visible, thumb-sized (>=36px), and non-overlapping",
)
def test_t1_hud_03(ctx: TestContext) -> None:
    slug_btn = ctx.find_control("ordnance:slug", timeout_ms=2500)
    assert slug_btn["box"]["height"] >= 36.0, f"Ordnance button too small for thumb: {slug_btn['box']}"
    ctx.audit_hud(expect_central_clear=True).assert_passed("T1_HUD_03 dock layout")


@e2e_test(
    id="T1_HUD_04",
    tier=1,
    features=("F16",),
    profile="iphone18pro_portrait",
    description="HUD Reset button resets shotsUsed to 0 and collapseRatio to <0.05",
)
def test_t1_hud_04(ctx: TestContext) -> None:
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=True)
    assert int(ctx.get_state()["shotsUsed"]) == 1
    ctx.activate_control("reset")
    st = ctx.wait_for_state(
        lambda s: int(s.get("shotsUsed", -1)) == 0 and s.get("phase") == "aiming",
        timeout_ms=4000,
        desc="HUD reset",
    )
    assert float(st["collapseRatio"]) < 0.05


@e2e_test(
    id="T1_HUD_05",
    tier=1,
    features=("F16",),
    profile="iphone18pro_portrait",
    description="Victory results overlay displays stars, score, and actionable Next Stage control",
)
def test_t1_hud_05(ctx: TestContext) -> None:
    st = ctx.fire_aimed_shots_until_victory()
    assert st["phase"] == "victory", f"Expected victory overlay, got {st}"
    next_btn = ctx.find_control("next_stage", timeout_ms=3000, require_enabled=True)
    assert next_btn["in_vp"] is True
    overlay_text = ctx.page.evaluate("() => (document.body.innerText || '').trim()")
    score_val = int(st["score"])
    assert str(score_val) in overlay_text or f"{score_val:,}" in overlay_text, (
        f"Expected score {score_val} (or {score_val:,}) in victory overlay text: {overlay_text!r}"
    )


# =============================================================================
# Area 9: GitHub Pages Subpath Hosting & Zero COOP/COEP (F17) — 5 tests
# =============================================================================


@e2e_test(
    id="T1_HOST_01",
    tier=1,
    features=("F17",),
    profile="iphone18pro_portrait",
    isolated=True,
    subpath=True,
    description="Subpath /keystone-tidebreaker/ boots with HTTP 200 and zero 404 asset requests",
)
def test_t1_host_01(ctx: TestContext) -> None:
    st = _boot_if_isolated(ctx, play=False, subpath=True)
    assert st["isWebGL2"] is True
    assert not ctx.failed_http_requests
    if ctx.server is not None:
        assert not ctx.server.get_failed_requests()


@e2e_test(
    id="T1_HOST_02",
    tier=1,
    features=("F17",),
    profile="iphone18pro_portrait",
    isolated=True,
    subpath=True,
    description="Main document response under /keystone-tidebreaker/ omits COOP and COEP headers",
)
def test_t1_host_02(ctx: TestContext) -> None:
    _boot_if_isolated(ctx, play=False, subpath=True)
    assert ctx.http_responses, "No HTTP responses recorded"
    for resp in ctx.http_responses:
        hdrs = resp["headers"]
        assert "cross-origin-opener-policy" not in hdrs, f"Unexpected COOP header on {resp['url']}"
        assert "cross-origin-embedder-policy" not in hdrs, f"Unexpected COEP header on {resp['url']}"
    if ctx.server is not None:
        ctx.server.assert_no_coop_coep()


@e2e_test(
    id="T1_HOST_03",
    tier=1,
    features=("F17",),
    profile="iphone18pro_portrait",
    isolated=True,
    subpath=True,
    description="All assets under /keystone-tidebreaker/ resolve relative with zero root escapes",
)
def test_t1_host_03(ctx: TestContext) -> None:
    _boot_if_isolated(ctx, play=False, subpath=True)
    if ctx.server is not None:
        escapes = ctx.server.get_root_escapes()
        assert len(escapes) == 0, f"Detected broken root-absolute asset escapes under subpath: {escapes}"
    for resp in ctx.http_responses:
        assert resp["status"] < 400 or resp["url"].endswith("/favicon.ico")


@e2e_test(
    id="T1_HOST_04",
    tier=1,
    features=("F17", "F7"),
    profile="iphone18pro_portrait",
    isolated=True,
    subpath=True,
    description="Under /keystone-tidebreaker/, Rapier3D WASM steps cleanly and fires live slingshot shot",
)
def test_t1_host_04(ctx: TestContext) -> None:
    _boot_if_isolated(ctx, play=True, subpath=True)
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True)
    assert int(st["shotsUsed"]) == 1
    if ctx.server is not None:
        assert len(ctx.server.get_root_escapes()) == 0


@e2e_test(
    id="T1_HOST_05",
    tier=1,
    features=("F17", "F4"),
    profile="iphone18pro_portrait",
    isolated=True,
    subpath=True,
    description="Subpath /keystone-tidebreaker/ passes Pillow non-blank and sunlit emerald ocean checks",
)
def test_t1_host_05(ctx: TestContext) -> None:
    _boot_if_isolated(ctx, play=True, subpath=True)
    png = ctx.capture_png()
    check_non_blank(png, roi=ROI_STAGE).assert_passed("Subpath non-blank")
    check_ocean_band(png, mood="any").assert_passed("Subpath emerald ocean")
