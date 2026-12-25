"""Tier 2: 50 boundary, corner-case, and resilience E2E tests across F1-F17."""

from __future__ import annotations

from typing import Any

from .config import MAX_DRAW_CALLS, MAX_TRIANGLES
from .harness import TestContext
from .registry import e2e_test
from .visual import (
    ROI_ARCH,
    ROI_STAGE,
    check_non_blank,
    check_ocean_band,
    compute_frame_diff,
)


def _boot(ctx: TestContext, *, play: bool = True, subpath: bool = False) -> dict[str, Any]:
    ctx.goto(subpath=subpath, wait_ready=True, reset_server_telemetry=subpath)
    return ctx.ensure_playing() if play else ctx.get_state()


def _load_stage_with_ordnance(
    ctx: TestContext,
    kind: str,
    preferred: tuple[int, ...] = (1, 2, 3, 5, 8, 10, 11),
) -> dict[str, Any]:
    for idx in preferred:
        ctx.load_stage(idx, wait_settle=True)
        btn = ctx.try_find_control(f"ordnance:{kind}", timeout_ms=700, require_enabled=True)
        if btn is None:
            continue
        ctx.tap_or_click(btn["cx"], btn["cy"])
        ctx.wait_for_frames(2)
        st = ctx.get_state()
        if st.get("selectedOrdnance") == kind:
            return st
    raise AssertionError(f"Could not find stage allowing ordnance {kind!r}")


# =============================================================================
# Area 1: Viewport & Responsive Resize Boundaries (F1, F16) — 6 tests
# =============================================================================


@e2e_test(
    id="T2_VP_01",
    tier=2,
    features=("F1", "F16"),
    profile="iphone18pro_safari_bar",
    isolated=True,
    description="Safari address-bar portrait viewport (402x720 @ 3x) renders with zero overflow and valid HUD",
)
def test_t2_vp_01(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    guard = ctx.check_css_guardrails()
    assert guard["innerWidth"] == 402 and guard["innerHeight"] == 720
    assert guard["scrollWidth"] <= 403 and guard["scrollHeight"] <= 721
    ctx.audit_hud(expect_central_clear=True).assert_passed("T2_VP_01 402x720 HUD")


@e2e_test(
    id="T2_VP_02",
    tier=2,
    features=("F1", "F16"),
    profile="iphone18pro_landscape",
    isolated=True,
    description="iPhone 18 Pro landscape (874x402 @ 3x) adapts canvas and keeps HUD in bounds without overlap",
)
def test_t2_vp_02(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    guard = ctx.check_css_guardrails()
    assert guard["innerWidth"] == 874 and guard["innerHeight"] == 402
    assert guard["scrollWidth"] <= 875 and guard["scrollHeight"] <= 403
    assert abs(guard["canvasRect"]["width"] - 874) <= 2
    assert abs(guard["canvasRect"]["height"] - 402) <= 2
    ctx.audit_hud(expect_central_clear=False).assert_passed("T2_VP_02 landscape HUD")


@e2e_test(
    id="T2_VP_03",
    tier=2,
    features=("F1", "F16"),
    profile="compact_mobile",
    isolated=True,
    description="Compact mobile (320x568 @ 2x) fits HUD cleanly with zero horizontal overflow",
)
def test_t2_vp_03(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    guard = ctx.check_css_guardrails()
    assert guard["innerWidth"] == 320 and guard["innerHeight"] == 568
    assert guard["scrollWidth"] <= 321 and guard["scrollHeight"] <= 569
    ctx.audit_hud(expect_central_clear=True).assert_passed("T2_VP_03 320x568 HUD")


@e2e_test(
    id="T2_VP_04",
    tier=2,
    features=("F1", "F5"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Dynamic live resize chain across 6 viewports maintains WebGL2, canvas parity, and non-blank render",
)
def test_t2_vp_04(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    chain = [(402, 874), (402, 720), (874, 402), (320, 568), (1280, 720), (402, 874)]
    for w, h in chain:
        ctx.page.set_viewport_size({"width": w, "height": h})
        ctx.page.wait_for_timeout(120)
        ctx.wait_for_frames(3)
        guard = ctx.check_css_guardrails()
        assert guard["innerWidth"] == w and guard["innerHeight"] == h
        assert abs(guard["canvasRect"]["width"] - w) <= 2
        assert abs(guard["canvasRect"]["height"] - h) <= 2
        assert guard["scrollWidth"] <= w + 1 and guard["scrollHeight"] <= h + 1
        st = ctx.get_state()
        assert st["isWebGL2"] is True
        check_non_blank(ctx.capture_png(), roi=ROI_STAGE).assert_passed(f"resize {w}x{h}")


@e2e_test(
    id="T2_VP_05",
    tier=2,
    features=("F1", "F10"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Mid-stage resize 402x874 -> 402x720 recomputes slingshot origin dynamically and fires cleanly",
)
def test_t2_vp_05(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    ctx.page.set_viewport_size({"width": 402, "height": 720})
    ctx.page.wait_for_timeout(120)
    ctx.wait_for_frames(3)
    ox, oy = ctx.get_aim_screen_coords()
    assert 0 < ox < 402 and 0 < oy < 720, f"Aim coords not updated for 720px height: ({ox}, {oy})"
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=95.0, wait_turn=True)
    assert int(st["shotsUsed"]) == 1


@e2e_test(
    id="T2_VP_06",
    tier=2,
    features=("F1",),
    profile="desktop_hd",
    description="Desktop live resize 1280x720 -> 1920x1080 -> 800x600 keeps budgets and zero overflow",
)
def test_t2_vp_06(ctx: TestContext) -> None:
    ctx.mark_dirty()
    for w, h in ((1920, 1080), (800, 600), (1280, 720)):
        ctx.page.set_viewport_size({"width": w, "height": h})
        ctx.page.wait_for_timeout(120)
        ctx.wait_for_frames(3)
        guard = ctx.check_css_guardrails()
        assert guard["scrollWidth"] <= w + 1 and guard["scrollHeight"] <= h + 1
        ctx.assert_gpu_budgets()


# =============================================================================
# Area 2: Touch, Zoom & Overscroll Lock Boundaries (F2) — 5 tests
# =============================================================================


@e2e_test(
    id="T2_GEST_01",
    tier=2,
    features=("F2",),
    profile="iphone18pro_portrait",
    description="Rapid double-tap on canvas center does not zoom viewport or spend a shot",
)
def test_t2_gest_01(ctx: TestContext) -> None:
    st0 = ctx.get_state()
    ctx.tap_or_click(201, 420)
    ctx.page.wait_for_timeout(80)
    ctx.tap_or_click(201, 420)
    ctx.wait_for_frames(3)
    scale = ctx.page.evaluate("() => window.visualViewport ? window.visualViewport.scale : 1")
    assert float(scale) == 1.0, f"Double-tap triggered zoom: scale={scale}"
    assert int(ctx.get_state()["shotsUsed"]) == int(st0["shotsUsed"])


@e2e_test(
    id="T2_GEST_02",
    tier=2,
    features=("F2",),
    profile="iphone18pro_portrait",
    description="Rapid triple-tap on HUD and canvas produces zero text selection",
)
def test_t2_gest_02(ctx: TestContext) -> None:
    for _ in range(3):
        ctx.tap_or_click(120, 90)
        ctx.page.wait_for_timeout(50)
    for _ in range(3):
        ctx.tap_or_click(201, 400)
        ctx.page.wait_for_timeout(50)
    sel = ctx.page.evaluate("() => (window.getSelection() ? window.getSelection().toString() : '')")
    assert sel == "", f"Unexpected text selected after triple-tap: {sel!r}"


@e2e_test(
    id="T2_GEST_03",
    tier=2,
    features=("F2",),
    profile="iphone18pro_portrait",
    description="Aggressive vertical downward and upward swipes keep scrollY === 0 with zero bounce",
)
def test_t2_gest_03(ctx: TestContext) -> None:
    ctx.drag_canvas(201, 140, 201, 740, steps=12, step_delay_ms=14, hold_before_up_ms=30)
    assert ctx.page.evaluate("() => window.scrollY") == 0
    ctx.drag_canvas(201, 740, 201, 140, steps=12, step_delay_ms=14, hold_before_up_ms=30)
    assert ctx.page.evaluate("() => window.scrollY") == 0


@e2e_test(
    id="T2_GEST_04",
    tier=2,
    features=("F2",),
    profile="iphone18pro_portrait",
    description="Extreme left/right edge swipes preserve scrollX === 0 and app stability",
)
def test_t2_gest_04(ctx: TestContext) -> None:
    ctx.drag_canvas(4, 340, 240, 340, steps=10, step_delay_ms=14, hold_before_up_ms=30)
    ctx.drag_canvas(398, 340, 160, 340, steps=10, step_delay_ms=14, hold_before_up_ms=30)
    guard = ctx.check_css_guardrails()
    assert guard["scrollX"] == 0 and guard["scrollY"] == 0
    check_non_blank(ctx.capture_png(), roi=ROI_STAGE).assert_passed("Post-edge-swipe render")


@e2e_test(
    id="T2_GEST_05",
    tier=2,
    features=("F2",),
    profile="iphone18pro_portrait",
    description="Pinch and synthetic Safari gesturestart/touchmove events call preventDefault()",
)
def test_t2_gest_05(ctx: TestContext) -> None:
    res = ctx.pinch_canvas(expand=True)
    assert res["gestureStartPrevented"] is True, f"gesturestart was not prevented: {res}"
    assert res["touchMovePrevented"] is True, f"touchmove was not prevented: {res}"
    assert float(res["scale"]) == 1.0
    assert res["scrollX"] == 0 and res["scrollY"] == 0


# =============================================================================
# Area 3: Slingshot & Ordnance Corner Cases (F10) — 8 tests
# =============================================================================


@e2e_test(
    id="T2_ORD_01",
    tier=2,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Zero-drag tap at slingshot origin cancels cleanly without spending a shot",
)
def test_t2_ord_01(ctx: TestContext) -> None:
    ox, oy = ctx.get_aim_screen_coords()
    st0 = ctx.get_state()
    ctx.drag_canvas(ox, oy, ox, oy, steps=1, step_delay_ms=16, hold_before_up_ms=30)
    ctx.wait_for_frames(4)
    st1 = ctx.get_state()
    assert int(st1["shotsUsed"]) == int(st0["shotsUsed"])
    assert int(st1["shotsRemaining"]) == int(st0["shotsRemaining"])
    assert st1["phase"] == "aiming"


@e2e_test(
    id="T2_ORD_02",
    tier=2,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Micro-drag (dx=3, dy=4) below minimum pull threshold cancels without spending a shot",
)
def test_t2_ord_02(ctx: TestContext) -> None:
    st0 = ctx.get_state()
    ctx.fire_slingshot(pull_dx=3.0, pull_dy=4.0, steps=3, hold_before_up_ms=40, wait_turn=False)
    ctx.wait_for_frames(4)
    st1 = ctx.get_state()
    assert int(st1["shotsUsed"]) == int(st0["shotsUsed"])
    assert st1["phase"] == "aiming"


@e2e_test(
    id="T2_ORD_03",
    tier=2,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Pulling slingshot down 100px then returning finger back to origin cancels shot cleanly",
)
def test_t2_ord_03(ctx: TestContext) -> None:
    st0 = ctx.get_state()
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=100.0, return_to_origin=True, wait_turn=False)
    ctx.wait_for_frames(4)
    st1 = ctx.get_state()
    assert int(st1["shotsUsed"]) == int(st0["shotsUsed"])
    assert st1["phase"] == "aiming"


@e2e_test(
    id="T2_ORD_04",
    tier=2,
    features=("F10", "F7"),
    profile="iphone18pro_portrait",
    description="Extreme off-canvas pull clamps velocity safely with finite physics and zero errors",
)
def test_t2_ord_04(ctx: TestContext) -> None:
    st = ctx.fire_slingshot(
        pull_dx=320.0,
        pull_dy=420.0,
        allow_off_canvas=True,
        wait_turn=True,
    )
    assert 0.0 <= float(st["collapseRatio"]) <= 1.0
    assert st["phase"] in ("aiming", "victory", "defeat")


@e2e_test(
    id="T2_ORD_05",
    tier=2,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Triggering Detonate / Space when hasArmedBreach===false is a safe no-op",
)
def test_t2_ord_05(ctx: TestContext) -> None:
    st0 = ctx.get_state()
    assert st0["hasArmedBreach"] is False
    det = ctx.try_find_control("detonate", timeout_ms=500, require_enabled=False)
    if det is not None and not det["disabled"]:
        ctx.tap_or_click(det["cx"], det["cy"])
    ctx.page.keyboard.press("Space")
    ctx.wait_for_frames(4)
    st1 = ctx.get_state()
    assert int(st1["shotsUsed"]) == int(st0["shotsUsed"])
    assert st1["phase"] == st0["phase"]
    assert st1["hasArmedBreach"] is False


@e2e_test(
    id="T2_ORD_06",
    tier=2,
    features=("F10",),
    profile="iphone18pro_portrait",
    description="Armed Breach Charge auto-detonates via fuse (~1.2s) without manual Detonate tap",
)
def test_t2_ord_06(ctx: TestContext) -> None:
    _load_stage_with_ordnance(ctx, "breach", (1, 2, 3, 5, 11))
    before = ctx.capture_png()
    st_end = ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=True)
    after = ctx.capture_png()
    assert st_end["hasArmedBreach"] is False
    assert float(st_end["collapseRatio"]) > 0.0 or compute_frame_diff(before, after, roi=ROI_ARCH).metrics["rms"] >= 4.0


@e2e_test(
    id="T2_ORD_07",
    tier=2,
    features=("F10", "F14"),
    profile="iphone18pro_portrait",
    description="Stage ordnance restrictions reject or disable locked tools cleanly without corrupting state",
)
def test_t2_ord_07(ctx: TestContext) -> None:
    ctx.load_stage(0, wait_settle=True)
    st0 = ctx.get_state()
    vortex_btn = ctx.try_find_control("ordnance:vortex", timeout_ms=600, require_enabled=False)
    verified_restriction = False

    if vortex_btn is not None and vortex_btn["disabled"]:
        ctx.tap_or_click(vortex_btn["cx"], vortex_btn["cy"])
        ctx.wait_for_frames(2)
        assert ctx.get_state()["selectedOrdnance"] == st0["selectedOrdnance"]
        ctx.select_ordnance_debug("vortex")
        assert ctx.get_state()["selectedOrdnance"] != "vortex", (
            "Locked vortex ordnance was unexpectedly equipped via selectOrdnance() on Stage 1"
        )
        verified_restriction = True
    elif vortex_btn is None:
        # Stage 1 hides locked vortex from dock; direct selection must also be rejected.
        ctx.select_ordnance_debug("vortex")
        st1 = ctx.get_state()
        assert st1["selectedOrdnance"] != "vortex", (
            f"Hidden/locked vortex ordnance was unexpectedly equipped on Stage 1: {st1}"
        )
        assert st1["phase"] == "aiming"
        verified_restriction = True
    else:
        # All tools appear enabled on Stage 1; scan remaining stages for any restricted tool.
        for idx in range(1, 12):
            ctx.load_stage(idx, wait_settle=True)
            for kind in ("vortex", "resonance", "breach"):
                btn = ctx.try_find_control(f"ordnance:{kind}", timeout_ms=350, require_enabled=False)
                if btn is None or btn["disabled"]:
                    st_before = ctx.get_state()
                    ctx.select_ordnance_debug(kind)
                    st_after = ctx.get_state()
                    assert st_after["selectedOrdnance"] != kind, (
                        f"Restricted ordnance {kind!r} was equipped on stage {idx + 1}: {st_after}"
                    )
                    assert st_after["selectedOrdnance"] == st_before["selectedOrdnance"]
                    verified_restriction = True
                    break
            if verified_restriction:
                break

    # Always verify an unknown/invalid ordnance identifier is rejected without corrupting state.
    st_valid = ctx.get_state()
    prev_ord = st_valid["selectedOrdnance"]
    ctx.select_ordnance_debug("invalid_tool")
    st_invalid = ctx.get_state()
    assert st_invalid["selectedOrdnance"] == prev_ord, (
        f"Invalid ordnance kind corrupted selectedOrdnance: {prev_ord!r} -> {st_invalid['selectedOrdnance']!r}"
    )
    assert st_invalid["phase"] == "aiming"


@e2e_test(
    id="T2_ORD_08",
    tier=2,
    features=("F10", "F16"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Exhausting all shots with misses triggers defeat overlay and Retry restores full shot budget",
)
def test_t2_ord_08(ctx: TestContext) -> None:
    st0 = _boot(ctx, play=True)
    initial_budget = int(st0["shotsRemaining"])
    st_defeat = ctx.fire_misses_until_defeat()
    assert st_defeat["phase"] == "defeat", f"Expected defeat after missing all shots, got {st_defeat}"
    assert int(st_defeat["shotsRemaining"]) == 0
    ctx.activate_control("retry", timeout_ms=3000)
    st_retry = ctx.wait_for_state(
        lambda s: s.get("phase") == "aiming" and int(s.get("shotsRemaining", 0)) == initial_budget,
        timeout_ms=5000,
        desc="defeat -> retry restores aiming & shot budget",
    )
    assert int(st_retry["shotsUsed"]) == 0


# =============================================================================
# Area 4: Physics, Structural Collapse, Buoyancy & Ocean Boundaries (F6, F7, F8, F9, F12) — 8 tests
# =============================================================================


@e2e_test(
    id="T2_COLLAPSE_01",
    tier=2,
    features=("F8",),
    profile="iphone18pro_portrait",
    description="Partial glancing collapse below collapseThreshold (<0.80) returns to aiming, not premature victory",
)
def test_t2_collapse_01(ctx: TestContext) -> None:
    # Load a larger stage (Stage 6 / 8 / 12) where one modest shot causes partial damage < 80%.
    ctx.load_stage(7, wait_settle=True)
    st = ctx.fire_slingshot(pull_dx=28.0, pull_dy=88.0, wait_turn=True)
    ratio = float(st["collapseRatio"])
    thresh = float(st["collapseThreshold"])
    if ratio < thresh and int(st["shotsRemaining"]) > 0:
        assert st["phase"] == "aiming", f"Premature phase={st['phase']} with ratio={ratio} < thresh={thresh}"
    else:
        # If an exceptional chain collapse cleared >= threshold, phase must be victory.
        assert st["phase"] == "victory"


@e2e_test(
    id="T2_COLLAPSE_02",
    tier=2,
    features=("F8",),
    profile="iphone18pro_portrait",
    description="Deliberate miss far into open sea causes zero phantom collapse (collapseRatio < 0.05)",
)
def test_t2_collapse_02(ctx: TestContext) -> None:
    st = ctx.fire_slingshot(pull_dx=145.0, pull_dy=45.0, wait_turn=True)
    assert float(st["collapseRatio"]) < 0.05, f"Phantom collapse from miss: {st['collapseRatio']}"


@e2e_test(
    id="T2_PHYS_01",
    tier=2,
    features=("F7",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="10 consecutive rapid resets release Rapier3D WASM worlds cleanly with zero memory/draw leaks",
)
def test_t2_phys_01(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    for _ in range(10):
        ctx.load_stage(0, wait_settle=False)
        ctx.page.wait_for_timeout(120)
    st = ctx.load_stage(0, wait_settle=True)
    ctx.assert_gpu_budgets(st)
    st_shot = ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=True)
    assert int(st_shot["shotsUsed"]) == 1


@e2e_test(
    id="T2_PHYS_02",
    tier=2,
    features=("F7", "F14"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Rapid cycling through all 12 stages (0->11->0) causes zero WASM OOM or draw-call creep",
)
def test_t2_phys_02(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    baseline_draws = int(ctx.get_state()["drawCalls"])
    for idx in list(range(12)) + [0]:
        st = ctx.load_stage(idx, wait_settle=False)
        ctx.assert_gpu_budgets(st)
        ctx.page.wait_for_timeout(140)
    final_draws = int(ctx.get_state()["drawCalls"])
    assert final_draws <= MAX_DRAW_CALLS
    assert final_draws <= baseline_draws + 15, f"Draw call creep after 12-stage cycle: {baseline_draws} -> {final_draws}"


@e2e_test(
    id="T2_PHYS_03",
    tier=2,
    features=("F7", "F10"),
    profile="iphone18pro_portrait",
    description="5 rapid consecutive slingshot drags during active flight never produce negative shotsRemaining",
)
def test_t2_phys_03(ctx: TestContext) -> None:
    for _ in range(5):
        st = ctx.get_state()
        if st["phase"] in ("victory", "defeat"):
            break
        ctx.fire_slingshot(pull_dx=0.0, pull_dy=105.0, steps=5, step_delay_ms=10, hold_before_up_ms=20, wait_turn=False)
        ctx.page.wait_for_timeout(80)
        cur = ctx.get_state()
        assert int(cur["shotsRemaining"]) >= 0, f"Negative shotsRemaining: {cur}"
    ctx.wait_for_state(
        lambda s: s.get("phase") in ("aiming", "victory", "defeat"),
        timeout_ms=15_000,
        desc="rapid drag burst settles",
    )
    assert int(ctx.get_state()["shotsRemaining"]) >= 0


@e2e_test(
    id="T2_BUOY_01",
    tier=2,
    features=("F9",),
    profile="iphone18pro_portrait",
    description="Heavy multi-block plunge on Stage 5 (Timber Crane Pier) stabilizes cleanly without NaN",
)
def test_t2_buoy_01(ctx: TestContext) -> None:
    ctx.load_stage(4, wait_settle=True)
    for dx in (0.0, -20.0, 20.0):
        st = ctx.get_state()
        if st["phase"] in ("victory", "defeat") or int(st["shotsRemaining"]) <= 0:
            break
        ctx.fire_slingshot(pull_dx=dx, pull_dy=112.0, wait_turn=True)
    st_final = ctx.get_state()
    assert 0.0 < float(st_final["collapseRatio"]) <= 1.0, (
        f"Expected multi-block ocean plunge (collapseRatio > 0.0), got {st_final}"
    )
    ctx.assert_gpu_budgets(st_final)


@e2e_test(
    id="T2_OCEAN_01",
    tier=2,
    features=("F6", "F12"),
    profile="iphone18pro_portrait",
    description="Extended 3.0s idle ocean simulation remains emerald, error-free, and within GPU budgets",
)
def test_t2_ocean_01(ctx: TestContext) -> None:
    ctx.page.wait_for_timeout(3000)
    st = ctx.get_state()
    ctx.assert_gpu_budgets(st)
    png = ctx.capture_png()
    check_ocean_band(png, mood="any").assert_passed("T2_OCEAN_01 extended idle ocean")


@e2e_test(
    id="T2_OCEAN_02",
    tier=2,
    features=("F12", "F9"),
    profile="iphone18pro_portrait",
    description="Massive splash burst saturating 16-ripple ocean ring buffer executes with zero WebGL errors",
)
def test_t2_ocean_02(ctx: TestContext) -> None:
    # Stage 12 (Grand Sea Citadel) or Stage 11 has maximum block density for multi-splash ring saturation.
    ctx.load_stage(11, wait_settle=True)
    for dx in (0.0, -25.0, 25.0):
        st = ctx.get_state()
        if st["phase"] in ("victory", "defeat") or int(st["shotsRemaining"]) <= 0:
            break
        ctx.fire_slingshot(pull_dx=dx, pull_dy=115.0, wait_turn=True)
    st_final = ctx.get_state()
    assert float(st_final["collapseRatio"]) > 0.0, (
        f"Expected multi-splash collapse burst (collapseRatio > 0.0), got {st_final}"
    )
    ctx.assert_gpu_budgets(st_final)
    check_non_blank(ctx.capture_png(), roi=ROI_STAGE).assert_passed("Post-saturation ocean render")


# =============================================================================
# Area 5: Loop, Camera, WebGL Recovery & GPU Budget Boundaries (F3, F4, F5, F11, F13) — 9 tests
# =============================================================================


@e2e_test(
    id="T2_LOOP_01",
    tier=2,
    features=("F3",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Backgrounding tab via visibilitychange hidden->visible resumes without dt-spike explosion",
)
def test_t2_loop_01(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    ctx.simulate_visibility_change(True)
    ctx.page.wait_for_timeout(1200)
    ctx.simulate_visibility_change(False)
    ctx.wait_for_frames(5)
    st = ctx.get_state()
    assert float(st["collapseRatio"]) < 0.05, f"dt-spike collapsed tower on resume: {st}"
    assert st["phase"] == "aiming"


@e2e_test(
    id="T2_LOOP_02",
    tier=2,
    features=("F3", "F7"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Triggering visibilitychange hidden->visible mid-flight settles cleanly without physics NaN",
)
def test_t2_loop_02(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=False)
    ctx.page.wait_for_timeout(150)
    ctx.simulate_visibility_change(True)
    ctx.page.wait_for_timeout(800)
    ctx.simulate_visibility_change(False)
    st = ctx.wait_for_turn_complete(0)
    assert st["phase"] in ("aiming", "victory", "defeat")
    assert 0.0 <= float(st["collapseRatio"]) <= 1.0


@e2e_test(
    id="T2_RENDER_01",
    tier=2,
    features=("F4",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Synthetic webglcontextlost calls preventDefault() and webglcontextrestored recovers non-blank frame",
)
def test_t2_render_01(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    res = ctx.trigger_webgl_context_loss(restore_delay_ms=140, settle_ms=400)
    assert res.get("ok") is True
    assert res.get("synthPrevented") is True, (
        f"webglcontextlost handler did not call event.preventDefault(): {res}"
    )
    # Clear benign context-lost log if browser emitted one during intentional loseContext,
    # then verify post-restore renders cleanly with zero subsequent errors.
    ctx.webgl_errors = [e for e in ctx.webgl_errors if "context lost" not in e.lower()]
    ctx.wait_for_frames(5)
    png = ctx.capture_png()
    check_non_blank(png, roi=ROI_STAGE).assert_passed("Post-restore WebGL2 frame")


@e2e_test(
    id="T2_RENDER_02",
    tier=2,
    features=("F4", "F11"),
    profile="iphone18pro_portrait",
    description="Peak-geometry stages (Stage 9 Steel Truss & Stage 12 Citadel) obey <=100 drawCalls and <=150k tris",
)
def test_t2_render_02(ctx: TestContext) -> None:
    for idx in (8, 11):
        st = ctx.load_stage(idx, wait_settle=True)
        assert int(st["drawCalls"]) <= MAX_DRAW_CALLS
        assert int(st["triangles"]) <= MAX_TRIANGLES
        ctx.metrics[f"stage{idx+1}_draws"] = st["drawCalls"]
        ctx.metrics[f"stage{idx+1}_tris"] = st["triangles"]


@e2e_test(
    id="T2_VFX_01",
    tier=2,
    features=("F13", "F4"),
    profile="iphone18pro_portrait",
    description="3 consecutive ordnance explosions + resets release VFX pools with zero draw-call leak",
)
def test_t2_vfx_01(ctx: TestContext) -> None:
    _load_stage_with_ordnance(ctx, "breach", (1, 2, 3, 5, 11))
    stage_idx = int(ctx.get_state()["stageIndex"])
    baseline_draws = int(ctx.get_state()["drawCalls"])
    for _ in range(3):
        ctx.load_stage(stage_idx, wait_settle=True)
        ctx.select_ordnance_via_ui("breach", allow_debug_fallback=True)
        ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=True)
    ctx.load_stage(stage_idx, wait_settle=True)
    after_draws = int(ctx.get_state()["drawCalls"])
    assert abs(after_draws - baseline_draws) <= 6, (
        f"VFX pool leak suspected: baseline_draws={baseline_draws}, after_draws={after_draws}"
    )


@e2e_test(
    id="T2_CAM_01",
    tier=2,
    features=("F5",),
    profile="iphone18pro_portrait",
    description="Cumulative >360-degree continuous horizontal orbit wraps smoothly with zero gimbal lock",
)
def test_t2_cam_01(ctx: TestContext) -> None:
    ctx.orbit_camera(-960.0)
    png = ctx.capture_png()
    check_non_blank(png, roi=ROI_STAGE).assert_passed("Post-360-wrap render")
    check_ocean_band(png, mood="any").assert_passed("Post-360-wrap ocean framing")


@e2e_test(
    id="T2_CAM_02",
    tier=2,
    features=("F5",),
    profile="iphone18pro_portrait",
    description="Rapid alternating +-40px orbit jitter keeps spring-damped camera rig stable",
)
def test_t2_cam_02(ctx: TestContext) -> None:
    for sign in (1, -1, 1, -1, 1, -1, 1, -1):
        ctx.orbit_camera(sign * 42.0, steps=4, step_delay_ms=10)
    check_non_blank(ctx.capture_png(), roi=ROI_STAGE).assert_passed("Post-jitter camera render")


@e2e_test(
    id="T2_CAM_03",
    tier=2,
    features=("F5",),
    profile="iphone18pro_portrait",
    description="Large horizontal orbit drag produces strictly greater frame delta than tiny drag",
)
def test_t2_cam_03(ctx: TestContext) -> None:
    base = ctx.capture_png()
    ctx.orbit_camera(-16.0, steps=4)
    small_img = ctx.capture_png()
    rms_small = compute_frame_diff(base, small_img, roi=ROI_ARCH).metrics["rms"]

    ctx.load_stage(0, wait_settle=True)
    base2 = ctx.capture_png()
    ctx.orbit_camera(-190.0, steps=12)
    large_img = ctx.capture_png()
    rms_large = compute_frame_diff(base2, large_img, roi=ROI_ARCH).metrics["rms"]

    assert rms_large > rms_small, f"Expected large orbit rms ({rms_large}) > small orbit rms ({rms_small})"


@e2e_test(
    id="T2_CAM_04",
    tier=2,
    features=("F5", "F1"),
    profile="iphone18pro_landscape",
    description="Camera orbit in landscape (874x402) remains responsive and keeps tower framed",
)
def test_t2_cam_04(ctx: TestContext) -> None:
    before = ctx.capture_png()
    ctx.orbit_camera(-220.0)
    after = ctx.capture_png()
    diff = compute_frame_diff(before, after, roi=ROI_STAGE)
    assert diff.metrics["rms"] >= 5.0, f"Landscape orbit diff too small: {diff.metrics}"


# =============================================================================
# Area 6: Audio, Stage Persistence, HUD & Subpath Boundaries (F14, F15, F16, F17) — 14 tests
# =============================================================================


@e2e_test(
    id="T2_AUDIO_01",
    tier=2,
    features=("F15",),
    profile="iphone18pro_portrait",
    description="Rapidly toggling Mute 10 times preserves exact parity (false) with zero audio errors",
)
def test_t2_audio_01(ctx: TestContext) -> None:
    assert ctx.get_state()["muted"] is False
    mute_btn = ctx.find_control("mute")
    for _ in range(10):
        ctx.tap_or_click(mute_btn["cx"], mute_btn["cy"])
        ctx.page.wait_for_timeout(45)
    ctx.wait_for_frames(3)
    assert ctx.get_state()["muted"] is False


@e2e_test(
    id="T2_AUDIO_02",
    tier=2,
    features=("F15",),
    profile="iphone18pro_portrait",
    description="Massive multi-block chain collapse exceeding 12-voice cap runs cleanly with zero Web Audio errors",
)
def test_t2_audio_02(ctx: TestContext) -> None:
    assert ctx.get_state()["muted"] is False
    ctx.load_stage(11, wait_settle=True)
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=116.0, wait_turn=True)
    if float(st["collapseRatio"]) == 0.0 and int(st["shotsRemaining"]) > 0 and st["phase"] == "aiming":
        st = ctx.fire_slingshot(pull_dx=-18.0, pull_dy=114.0, wait_turn=True)
    assert float(st["collapseRatio"]) > 0.0, f"Expected multi-block crash foley (collapseRatio > 0.0), got {st}"
    assert not ctx.console_errors and not ctx.page_errors


@e2e_test(
    id="T2_AUDIO_03",
    tier=2,
    features=("F15", "F3"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="AudioContext suspends and resumes cleanly across visibilitychange hidden->visible",
)
def test_t2_audio_03(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    ctx.simulate_visibility_change(True)
    ctx.page.wait_for_timeout(400)
    ctx.simulate_visibility_change(False)
    ctx.wait_for_frames(3)
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=True)
    assert int(st["shotsUsed"]) == 1


def _seed_actual_local_storage_keys(ctx: TestContext) -> list[str]:
    """Ensure ProgressionStore has written real localStorage key(s) before corrupting them."""
    keys = ctx.page.evaluate("() => Object.keys(localStorage)")
    if not keys:
        st_win = ctx.fire_aimed_shots_until_victory()
        assert st_win["phase"] == "victory", (
            f"Expected Stage 1 victory to seed localStorage progression keys, got {st_win}"
        )
        keys = ctx.page.evaluate("() => Object.keys(localStorage)")
    assert len(keys) >= 1, "Expected at least one real localStorage key after Stage 1 completion"
    return list(keys)


@e2e_test(
    id="T2_STAGE_01",
    tier=2,
    features=("F14",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Corrupted non-JSON strings in localStorage recover cleanly to Stage 1 without exceptions",
)
def test_t2_stage_01(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    keys = _seed_actual_local_storage_keys(ctx)
    ctx.page.evaluate(
        "(targets) => { for (const k of targets) localStorage.setItem(k, '{broken_json!!!'); }",
        keys,
    )
    ctx.page.reload(wait_until="domcontentloaded")
    ctx.wait_for_game_ready()
    st = ctx.ensure_playing()
    assert int(st["stageIndex"]) == 0
    assert int(st["totalStages"]) == 12


@e2e_test(
    id="T2_STAGE_02",
    tier=2,
    features=("F14",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Wrong-schema JSON payload in localStorage sanitizes cleanly with valid non-negative score/stars",
)
def test_t2_stage_02(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    keys = _seed_actual_local_storage_keys(ctx)
    ctx.page.evaluate(
        """(targets) => {
            const bad = JSON.stringify({ stages: 'invalid', stars: -999, endlessBest: null, bestScores: 42 });
            for (const k of targets) localStorage.setItem(k, bad);
        }""",
        keys,
    )
    ctx.page.reload(wait_until="domcontentloaded")
    ctx.wait_for_game_ready()
    st = ctx.ensure_playing()
    assert int(st["stageIndex"]) == 0
    assert int(st["score"]) >= 0
    assert int(st["stars"]) >= 0


@e2e_test(
    id="T2_STAGE_03",
    tier=2,
    features=("F14",),
    profile="iphone18pro_portrait",
    description="Out-of-bounds stage indices (999 and -1) clamp or ignore safely without throwing",
)
def test_t2_stage_03(ctx: TestContext) -> None:
    for bad_idx in (999, -1):
        ctx.page.evaluate("(i) => window.__GAME_DEBUG__.loadStage(i)", bad_idx)
        ctx.wait_for_frames(3)
        st = ctx.get_state()
        assert 0 <= int(st["stageIndex"]) < int(st["totalStages"])
        ctx.assert_gpu_budgets(st)


@e2e_test(
    id="T2_STAGE_04",
    tier=2,
    features=("F14",),
    profile="iphone18pro_portrait",
    description="Endless Spire seed determinism: identical seed=777 reproduces frame and differs from seed=888",
)
def test_t2_stage_04(ctx: TestContext) -> None:
    s1 = ctx.load_stage("endless", seed=777, wait_settle=True)
    img1 = ctx.capture_png()
    s_other = ctx.load_stage("endless", seed=888, wait_settle=True)
    assert s_other["isEndless"] is True
    img_other = ctx.capture_png()
    diff_other = compute_frame_diff(img1, img_other, roi=ROI_ARCH)
    assert diff_other.metrics["rms"] >= 2.5, (
        f"Distinct Endless seeds (777 vs 888) produced nearly identical architecture: {diff_other.metrics}"
    )
    s2 = ctx.load_stage("endless", seed=777, wait_settle=True)
    img2 = ctx.capture_png()
    assert s1["isEndless"] is True and s2["isEndless"] is True
    assert int(s1["shotsRemaining"]) == int(s2["shotsRemaining"])
    assert int(s1["parShots"]) == int(s2["parShots"])
    diff = compute_frame_diff(img1, img2, roi=ROI_ARCH)
    assert diff.metrics["rms"] < 14.0, f"Identical Endless seed=777 diverged strongly: {diff.metrics}"


@e2e_test(
    id="T2_HUD_01",
    tier=2,
    features=("F16", "F1"),
    profile="iphone18pro_portrait",
    description="HUD controls stay in-bounds and non-overlapping in aiming and Stage Select states",
)
def test_t2_hud_01(ctx: TestContext) -> None:
    ctx.audit_hud(expect_central_clear=True).assert_passed("Aiming HUD audit")
    ctx.activate_control("stages")
    ctx.wait_for_frames(3)
    ctx.audit_hud(expect_central_clear=False).assert_passed("Stage Select overlay HUD audit")
    # Close modal cleanly via close button or selecting Stage 1.
    close_btn = ctx.try_find_control("close_modal", timeout_ms=500)
    if close_btn is not None:
        ctx.tap_or_click(close_btn["cx"], close_btn["cy"])
    else:
        ctx.activate_control("stage_item", stage_idx=0, timeout_ms=2000)
    ctx.wait_for_frames(2)


@e2e_test(
    id="T2_HUD_02",
    tier=2,
    features=("F16",),
    profile="iphone18pro_portrait",
    description="Double-tapping Reset button 50ms apart is idempotent with zero duplicate worlds",
)
def test_t2_hud_02(ctx: TestContext) -> None:
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=True)
    btn = ctx.find_control("reset")
    ctx.tap_or_click(btn["cx"], btn["cy"])
    ctx.page.wait_for_timeout(50)
    ctx.tap_or_click(btn["cx"], btn["cy"])
    st = ctx.wait_for_state(
        lambda s: int(s.get("shotsUsed", -1)) == 0 and s.get("phase") == "aiming",
        timeout_ms=4000,
        desc="double reset idempotent",
    )
    assert float(st["collapseRatio"]) < 0.05
    ctx.assert_gpu_budgets(st)


@e2e_test(
    id="T2_HUD_03",
    tier=2,
    features=("F16",),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Double-tapping Start button on title screen transitions cleanly without firing a stray shot",
)
def test_t2_hud_03(ctx: TestContext) -> None:
    _boot(ctx, play=False)
    btn = ctx.find_control("start_play", timeout_ms=4000)
    ctx.tap_or_click(btn["cx"], btn["cy"])
    ctx.page.wait_for_timeout(45)
    ctx.tap_or_click(btn["cx"], btn["cy"])
    st = ctx.wait_for_state(lambda s: s.get("phase") == "aiming", timeout_ms=4000, desc="double start")
    ctx.wait_for_frames(4)
    assert int(st["shotsUsed"]) == 0, f"Double-tap Start accidentally fired a shot: {st}"


@e2e_test(
    id="T2_HUD_04",
    tier=2,
    features=("F16",),
    profile="iphone18pro_portrait",
    description="Double-tapping Next Stage on victory overlay advances safely to valid stage without corruption",
)
def test_t2_hud_04(ctx: TestContext) -> None:
    st_win = ctx.fire_aimed_shots_until_victory()
    assert st_win["phase"] == "victory"
    btn = ctx.find_control("next_stage", timeout_ms=3000)
    ctx.tap_or_click(btn["cx"], btn["cy"])
    ctx.page.wait_for_timeout(45)
    ctx.tap_or_click(btn["cx"], btn["cy"])
    st = ctx.wait_for_state(lambda s: s.get("phase") == "aiming", timeout_ms=4000, desc="double next")
    assert int(st["stageIndex"]) == 1 and int(st["shotsUsed"]) == 0, (
        f"Double-tapping Next Stage corrupted stage advance or fired stray shot: {st}"
    )
    ctx.assert_gpu_budgets(st)


@e2e_test(
    id="T2_HUD_05",
    tier=2,
    features=("F16",),
    profile="desktop_hd",
    description="Desktop R (Reset) and M (Mute) keyboard shortcuts toggle state accurately",
)
def test_t2_hud_05(ctx: TestContext) -> None:
    ctx.page.keyboard.press("KeyM")
    ctx.wait_for_state(lambda s: s.get("muted") is True, timeout_ms=2500, desc="KeyM mute")
    ctx.page.keyboard.press("KeyM")
    ctx.wait_for_state(lambda s: s.get("muted") is False, timeout_ms=2500, desc="KeyM unmute")
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True)
    ctx.page.keyboard.press("KeyR")
    st = ctx.wait_for_state(
        lambda s: int(s.get("shotsUsed", -1)) == 0 and s.get("phase") == "aiming",
        timeout_ms=4000,
        desc="KeyR reset",
    )
    assert float(st["collapseRatio"]) < 0.05


@e2e_test(
    id="T2_HOST_01",
    tier=2,
    features=("F17",),
    profile="iphone18pro_portrait",
    isolated=True,
    subpath=True,
    description="Every JS/CSS asset under /keystone-tidebreaker/ returns <400 with valid MIME and zero root escapes",
)
def test_t2_host_01(ctx: TestContext) -> None:
    _boot(ctx, play=False, subpath=True)
    for resp in ctx.http_responses:
        url = resp["url"]
        if url.endswith("/favicon.ico"):
            continue
        assert resp["status"] < 400, f"Asset failed under subpath: {resp}"
        ct = resp["headers"].get("content-type", "").lower()
        if url.endswith(".js") or url.endswith(".mjs"):
            assert "javascript" in ct, f"Bad JS MIME {ct!r} on {url}"
        elif url.endswith(".css"):
            assert "text/css" in ct, f"Bad CSS MIME {ct!r} on {url}"
    if ctx.server is not None:
        assert len(ctx.server.get_root_escapes()) == 0
        ctx.server.assert_no_coop_coep()


@e2e_test(
    id="T2_HOST_02",
    tier=2,
    features=("F17",),
    profile="iphone18pro_portrait",
    isolated=True,
    subpath=True,
    description="Requesting /keystone-tidebreaker without trailing slash redirects cleanly and boots with zero 404s",
)
def test_t2_host_02(ctx: TestContext) -> None:
    if ctx.external_url is not None:
        target = ctx.external_url.rstrip("/")
    elif ctx.server is not None:
        target = ctx.server.subpath_no_slash_url
    else:
        target = ctx.subpath_url.rstrip("/")

    if ctx.server is not None:
        ctx.server.reset_telemetry()
    ctx.goto(target, wait_ready=True)
    assert ctx.page.url.endswith("/"), f"Expected trailing-slash canonical URL after redirect, got {ctx.page.url!r}"
    assert not ctx.failed_http_requests
    if ctx.server is not None:
        assert any(r.status == 301 and r.mount == "redirect" for r in ctx.server.get_requests()), (
            f"Expected 301 trailing-slash redirect record from DualMountServer, got {ctx.server.get_requests()}"
        )
        assert len(ctx.server.get_root_escapes()) == 0
