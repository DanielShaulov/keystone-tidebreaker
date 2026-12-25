"""Tier 3: 14 cross-feature pairwise interaction E2E tests (all fresh isolated contexts)."""

from __future__ import annotations

from typing import Any

from .config import MAX_DRAW_CALLS, MAX_TRIANGLES
from .harness import TestContext
from .registry import e2e_test
from .visual import (
    ROI_ARCH,
    ROI_OCEAN,
    ROI_STAGE,
    check_non_blank,
    check_ocean_band,
    compute_frame_diff,
)


def _boot(ctx: TestContext, *, play: bool = True, subpath: bool = False) -> dict[str, Any]:
    ctx.goto(subpath=subpath, wait_ready=True, reset_server_telemetry=subpath)
    return ctx.ensure_playing() if play else ctx.get_state()


def _select_stage_for_ordnance(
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
    raise AssertionError(f"Could not locate stage enabling ordnance {kind!r}")


@e2e_test(
    id="T3_ORBIT_AND_FIRE",
    tier=3,
    features=("F2", "F5", "F7", "F10"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Touch-orbit ~180 degrees to opposite side of Stage 1 then pull & fire slingshot",
)
def test_t3_orbit_and_fire(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    before_orbit = ctx.capture_png()
    ctx.orbit_camera(-380.0)
    after_orbit = ctx.capture_png()
    orbit_diff = compute_frame_diff(before_orbit, after_orbit, roi=ROI_STAGE)
    assert orbit_diff.metrics["rms"] >= 6.0, f"Expected 180-deg orbit visual delta >=6.0, got {orbit_diff.metrics}"

    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    after_shot = ctx.capture_png()
    shot_diff = compute_frame_diff(after_orbit, after_shot, roi=ROI_ARCH)
    assert int(st["shotsUsed"]) == 1
    assert float(st["collapseRatio"]) > 0.0 or shot_diff.metrics["rms"] >= 4.0


@e2e_test(
    id="T3_BREACH_ORBIT_DETONATE",
    tier=3,
    features=("F5", "F8", "F10", "F13"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Fire Breach Charge, touch-orbit 90 degrees while armed, then trigger manual Detonate",
)
def test_t3_breach_orbit_detonate(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    _select_stage_for_ordnance(ctx, "breach", (1, 2, 3, 5, 11))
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
    assert armed is True, f"Breach Charge never armed before orbit; state={ctx.get_state()}"

    # Orbit camera while charge is armed, then capture post-orbit pre-detonation frame.
    ctx.orbit_camera(-130.0, steps=6, step_delay_ms=12, verify_no_shot=False)
    post_orbit_pre_det = ctx.capture_png()

    if ctx.get_state().get("hasArmedBreach"):
        ctx.activate_control("detonate", timeout_ms=1000, require_enabled=True)

    st_end = ctx.wait_for_turn_complete(0)
    after = ctx.capture_png()
    assert st_end["hasArmedBreach"] is False
    assert (
        float(st_end["collapseRatio"]) > 0.0
        or compute_frame_diff(post_orbit_pre_det, after, roi=ROI_ARCH).metrics["rms"] >= 4.0
    ), f"Armed Breach Charge detonation caused neither collapse nor post-orbit ROI_ARCH delta: {st_end}"


@e2e_test(
    id="T3_RESONANCE_STEEL",
    tier=3,
    features=("F7", "F10", "F11", "F15"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Stage 9 Steel Truss Derrick + unmuted audio + Resonance Impactor ricochet impact",
)
def test_t3_resonance_steel(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    assert ctx.get_state()["muted"] is False
    _select_stage_for_ordnance(ctx, "resonance", (8, 3, 4, 9, 11))
    before = ctx.capture_png()
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    after = ctx.capture_png()
    ctx.assert_gpu_budgets(st)
    assert int(st["shotsUsed"]) == 1
    assert float(st["collapseRatio"]) > 0.0 or compute_frame_diff(before, after, roi=ROI_ARCH).metrics["rms"] >= 3.5


@e2e_test(
    id="T3_VORTEX_COLLAPSE_CAM",
    tier=3,
    features=("F3", "F5", "F8", "F10", "F13", "F16"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Vortex Imploder drives cascading collapse + Collapse Cam and recovers cleanly from slow-mo",
)
def test_t3_vortex_collapse_cam(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    _select_stage_for_ordnance(ctx, "vortex", (5, 6, 10, 11))
    before = ctx.capture_png()
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True, timeout_ms=18_000)
    after = ctx.capture_png()
    assert st["phase"] in ("aiming", "victory", "defeat")
    assert float(st["collapseRatio"]) > 0.0 or compute_frame_diff(before, after, roi=ROI_ARCH).metrics["rms"] >= 4.0
    # Verify loop is not frozen after Collapse Cam slow-mo recovery.
    ctx.wait_for_frames(4)
    ctx.assert_gpu_budgets()


@e2e_test(
    id="T3_OCEAN_SPLASH_COLLAPSE",
    tier=3,
    features=("F6", "F8", "F9", "F12"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Coastal demolition into emerald ocean couples structural collapse, buoyancy, and GLSL splashes",
)
def test_t3_ocean_splash_collapse(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    before = ctx.capture_png()
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=114.0, wait_turn=True)
    if float(st["collapseRatio"]) < 0.10 and int(st["shotsRemaining"]) > 0 and st["phase"] == "aiming":
        st = ctx.fire_slingshot(pull_dx=-16.0, pull_dy=112.0, wait_turn=True)
    after = ctx.capture_png()
    assert float(st["collapseRatio"]) > 0.05
    check_ocean_band(after, mood="any").assert_passed("Post-splash ocean check")
    diff_ocean = compute_frame_diff(before, after, roi=ROI_OCEAN, pixel_thresh=8)
    diff_stage = compute_frame_diff(before, after, roi=ROI_STAGE, pixel_thresh=10)
    assert diff_stage.metrics["rms"] >= 5.0 and diff_ocean.metrics["rms"] >= 1.5, (
        f"Expected visible collapse + ocean splash delta, stage={diff_stage.metrics}, ocean={diff_ocean.metrics}"
    )


@e2e_test(
    id="T3_AUDIO_ACROSS_STAGES",
    tier=3,
    features=("F14", "F15", "F16"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Mute preference remains consistent across stage loads (Stage 1 -> Stage 2 -> Stage 5)",
)
def test_t3_audio_across_stages(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    ctx.activate_control("mute")
    ctx.wait_for_state(lambda s: s.get("muted") is True, timeout_ms=2500, desc="muted on")
    for idx in (1, 4):
        st = ctx.load_stage(idx, wait_settle=True)
        assert st["muted"] is True, f"Mute flag reset unexpectedly on stage {idx + 1}: {st}"
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=108.0, wait_turn=True)
    assert ctx.get_state()["muted"] is True


@e2e_test(
    id="T3_VICTORY_PERSISTENCE",
    tier=3,
    features=("F8", "F14", "F16"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Stage 1 victory -> Stars/Score persisted in localStorage across reload -> Next loads Stage 2",
)
def test_t3_victory_persistence(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    st_win = ctx.fire_aimed_shots_until_victory()
    assert st_win["phase"] == "victory", f"Expected Stage 1 victory, got {st_win}"
    assert int(st_win["stars"]) >= 1 and int(st_win["score"]) > 0

    ls_saved = ctx.page.evaluate(
        "() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]))"
    )
    assert ls_saved, "No progression persisted in localStorage after Stage 1 victory"

    ctx.activate_control("next_stage", timeout_ms=3000)
    st_s2 = ctx.wait_for_state(
        lambda s: int(s.get("stageIndex", -1)) == 1 and s.get("phase") == "aiming",
        timeout_ms=5000,
        desc="Next -> Stage 2",
    )
    assert int(st_s2["stageIndex"]) == 1

    ls_before_reload = ctx.page.evaluate(
        "() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]))"
    )
    ctx.page.reload(wait_until="domcontentloaded")
    ctx.wait_for_game_ready()
    ls_after = ctx.page.evaluate(
        "() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]))"
    )
    assert ls_after == ls_before_reload
    assert set(ls_saved.keys()).issubset(set(ls_after.keys()))


@e2e_test(
    id="T3_STAGE12_TO_ENDLESS",
    tier=3,
    features=("F4", "F7", "F11", "F14"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Stage 12 Grand Sea Citadel -> Endless Spire (seed=2026) -> shot -> Stage 12 with zero leaks",
)
def test_t3_stage12_to_endless(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    st12 = ctx.load_stage(11, wait_settle=True)
    ctx.assert_gpu_budgets(st12)
    check_non_blank(ctx.capture_png(), roi=ROI_STAGE).assert_passed("Stage 12 render")

    st_endless = ctx.load_stage("endless", seed=2026, wait_settle=True)
    assert st_endless["isEndless"] is True
    ctx.assert_gpu_budgets(st_endless)
    st_shot = ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True)
    assert int(st_shot["shotsUsed"]) == 1

    st12_back = ctx.load_stage(11, wait_settle=True)
    assert st12_back["isEndless"] is False
    assert int(st12_back["stageIndex"]) == 11
    ctx.assert_gpu_budgets(st12_back)


@e2e_test(
    id="T3_WEBKIT_FLOW",
    tier=3,
    features=("F1", "F2", "F4", "F10", "F15", "F18"),
    profile="webkit_iphone18pro",
    isolated=True,
    description="WebKit Safari 27.2 full flow: boot, safe-area HUD, WebGL2, audio unlock, orbit, slingshot, ocean",
)
def test_t3_webkit_flow(ctx: TestContext) -> None:
    st0 = _boot(ctx, play=True)
    ctx.assert_gpu_budgets(st0)
    guard = ctx.check_css_guardrails()
    assert guard["innerWidth"] == 402 and guard["innerHeight"] == 874
    assert guard["devicePixelRatio"] >= 2.9
    ctx.audit_hud(expect_central_clear=True).assert_passed("WebKit HUD layout")

    png0 = ctx.capture_png()
    check_non_blank(png0, roi=ROI_STAGE).assert_passed("WebKit non-blank")
    check_ocean_band(png0, mood="any").assert_passed("WebKit emerald ocean")

    ctx.orbit_camera(-150.0)
    png1 = ctx.capture_png()
    assert compute_frame_diff(png0, png1, roi=ROI_STAGE).metrics["rms"] >= 4.0

    st1 = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    assert int(st1["shotsUsed"]) == 1


@e2e_test(
    id="T3_SAFARI_BAR_PLAY",
    tier=3,
    features=("F1", "F5", "F10", "F16"),
    profile="iphone18pro_safari_bar",
    isolated=True,
    description="Safari address-bar portrait (402x720 @ 3x): HUD audit, orbit, slingshot aim & impact",
)
def test_t3_safari_bar_play(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    ctx.audit_hud(expect_central_clear=True).assert_passed("Safari bar 402x720 HUD")
    before = ctx.capture_png()
    ctx.orbit_camera(-130.0)
    mid = ctx.capture_png()
    assert compute_frame_diff(before, mid, roi=ROI_STAGE).metrics["rms"] >= 5.0
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=102.0, wait_turn=True)
    assert int(st["shotsUsed"]) == 1


@e2e_test(
    id="T3_DESKTOP_CONTROLS",
    tier=3,
    features=("F1", "F5", "F10", "F15", "F16"),
    profile="desktop_hd",
    isolated=True,
    description="Desktop 1280x720: mouse orbit, keyboard shortcuts (1-4, A/D, M, R), and mouse slingshot",
)
def test_t3_desktop_controls(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    ctx.load_stage(11, wait_settle=True)  # Stage 12 typically allows full ordnance kit.
    before_orbit = ctx.capture_png()
    ctx.orbit_camera(-200.0)
    after_orbit = ctx.capture_png()
    assert compute_frame_diff(before_orbit, after_orbit, roi=ROI_STAGE).metrics["rms"] >= 5.0

    # Keyboard orbit via KeyA / KeyD
    pre_key_orbit = ctx.capture_png()
    ctx.page.keyboard.down("KeyD")
    ctx.page.wait_for_timeout(400)
    ctx.page.keyboard.up("KeyD")
    ctx.page.wait_for_timeout(150)
    ctx.wait_for_frames(3)
    post_key_orbit = ctx.capture_png()
    key_diff = compute_frame_diff(pre_key_orbit, post_key_orbit, roi=ROI_ARCH)
    assert key_diff.metrics["rms"] >= 2.5, f"Desktop KeyD orbit diff too small on ROI_ARCH: {key_diff.metrics}"
    ctx.page.keyboard.down("KeyA")
    ctx.page.wait_for_timeout(400)
    ctx.page.keyboard.up("KeyA")
    ctx.wait_for_frames(3)

    # Keyboard shortcuts: M mute, Digit2 -> breach then Digit1 -> slug, R reset.
    ctx.page.keyboard.press("KeyM")
    ctx.wait_for_state(lambda s: s.get("muted") is True, timeout_ms=2500, desc="desktop M mute")
    ctx.page.keyboard.press("KeyM")
    ctx.wait_for_state(lambda s: s.get("muted") is False, timeout_ms=2500, desc="desktop M unmute")
    ctx.page.keyboard.press("Digit2")
    ctx.wait_for_frames(2)
    assert ctx.get_state()["selectedOrdnance"] == "breach", (
        f"Expected Digit2 to select 'breach' on Stage 12, got {ctx.get_state()['selectedOrdnance']!r}"
    )
    ctx.page.keyboard.press("Digit1")
    ctx.wait_for_frames(2)
    assert ctx.get_state()["selectedOrdnance"] == "slug", (
        f"Expected Digit1 to select 'slug', got {ctx.get_state()['selectedOrdnance']!r}"
    )

    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True)
    assert int(st["shotsUsed"]) == 1
    ctx.page.keyboard.press("KeyR")
    st_r = ctx.wait_for_state(lambda s: int(s.get("shotsUsed", -1)) == 0, timeout_ms=4000, desc="desktop R reset")
    assert st_r["phase"] == "aiming"


@e2e_test(
    id="T3_SUBPATH_NO_COOP",
    tier=3,
    features=("F4", "F7", "F17"),
    profile="iphone18pro_portrait",
    isolated=True,
    subpath=True,
    description="Subpath /keystone-tidebreaker/ boots WebGL2 + Rapier3D WASM with zero COOP/COEP and zero root escapes",
)
def test_t3_subpath_no_coop(ctx: TestContext) -> None:
    st0 = _boot(ctx, play=True, subpath=True)
    assert ctx.page.evaluate("() => Boolean(window.crossOriginIsolated)") is False
    ctx.assert_gpu_budgets(st0)
    if ctx.server is not None:
        ctx.server.assert_no_coop_coep()
        assert len(ctx.server.get_root_escapes()) == 0
    st1 = ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True)
    assert int(st1["shotsUsed"]) == 1


@e2e_test(
    id="T3_DEFEAT_RETRY_SWITCH_ORD",
    tier=3,
    features=("F8", "F10", "F16"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Exhaust shots on Stage 2 -> defeat -> Retry -> select alternate ordnance -> aimed hit",
)
def test_t3_defeat_retry_switch_ord(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    st0 = ctx.load_stage(1, wait_settle=True)
    budget = int(st0["shotsRemaining"])
    st_defeat = ctx.fire_misses_until_defeat()
    assert st_defeat["phase"] == "defeat"

    ctx.activate_control("retry", timeout_ms=3000)
    st_retry = ctx.wait_for_state(
        lambda s: s.get("phase") == "aiming" and int(s.get("shotsRemaining", 0)) == budget,
        timeout_ms=5000,
        desc="Stage 2 retry",
    )
    assert int(st_retry["shotsUsed"]) == 0

    # Switch to breach if enabled on Stage 2, otherwise keep slug.
    breach_btn = ctx.try_find_control("ordnance:breach", timeout_ms=700, require_enabled=True)
    if breach_btn is not None:
        ctx.tap_or_click(breach_btn["cx"], breach_btn["cy"])
        ctx.wait_for_frames(2)

    before = ctx.capture_png()
    st_hit = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    after = ctx.capture_png()
    assert int(st_hit["shotsUsed"]) == 1
    assert float(st_hit["collapseRatio"]) > 0.0 or compute_frame_diff(before, after, roi=ROI_ARCH).metrics["rms"] >= 4.0


@e2e_test(
    id="T3_LIGHTING_MOOD_OCEAN_SWITCH",
    tier=3,
    features=("F4", "F11", "F12", "F14"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Sweep stages across golden, emerald_noon, amber_dusk, storm_break verifying ocean & palette diffs",
)
def test_t3_lighting_mood_ocean_switch(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    imgs: list[bytes] = []
    for idx in (0, 3, 6, 11):
        st = ctx.load_stage(idx, wait_settle=True)
        assert int(st["drawCalls"]) <= MAX_DRAW_CALLS
        assert int(st["triangles"]) <= MAX_TRIANGLES
        png = ctx.capture_png()
        check_non_blank(png, roi=ROI_STAGE).assert_passed(f"Mood stage {idx + 1} non-blank")
        check_ocean_band(png, mood="any").assert_passed(f"Mood stage {idx + 1} ocean")
        imgs.append(png)

    max_rms = max(
        compute_frame_diff(imgs[i], imgs[j], roi=ROI_STAGE).metrics["rms"]
        for i in range(len(imgs))
        for j in range(i + 1, len(imgs))
    )
    assert max_rms >= 6.0, f"Expected >=6.0 RMS across mood sweep, got {max_rms:.2f}"
