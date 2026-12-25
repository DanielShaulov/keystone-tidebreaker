"""Tier 4: 8 full real-world player sessions, visual fidelity audit, and live/subpath verification."""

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
    check_scene_composition,
    compute_frame_diff,
)


def _boot(ctx: TestContext, *, play: bool = True, subpath: bool = False) -> dict[str, Any]:
    ctx.goto(subpath=subpath, wait_ready=True, reset_server_telemetry=subpath)
    return ctx.ensure_playing() if play else ctx.get_state()


@e2e_test(
    id="T4_S1_IPHONE_SESSION",
    tier=4,
    features=("F1", "F2", "F5", "F8", "F9", "F10", "F14", "F15", "F16"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Full iPhone 18 Pro multi-stage player session: boot, orbit, Stage 1 victory, Stage 2 breach, persistence",
)
def test_t4_s1_iphone_session(ctx: TestContext) -> None:
    _boot(ctx, play=False)
    ctx.capture_png("t4_s1_01_title")
    ctx.ensure_playing()
    ctx.audit_hud(expect_central_clear=True).assert_passed("S1 portrait HUD")
    ctx.capture_png("t4_s1_02_stage1_aiming")

    # Inspect Watchtower from an angled view via thumb orbit.
    before_orbit = ctx.capture_png()
    ctx.orbit_camera(-150.0)
    after_orbit = ctx.capture_png("t4_s1_03_stage1_orbited")
    assert compute_frame_diff(before_orbit, after_orbit, roi=ROI_STAGE).metrics["rms"] >= 5.0

    # Demolish Stage 1 to victory.
    st_win = ctx.fire_aimed_shots_until_victory()
    ctx.capture_png("t4_s1_04_stage1_victory")
    assert st_win["phase"] == "victory", f"Expected Stage 1 victory in S1 session, got {st_win}"
    assert int(st_win["stars"]) >= 1 and int(st_win["score"]) > 0

    ls_saved = ctx.page.evaluate(
        "() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]))"
    )
    assert ls_saved, "Expected localStorage progress saved after Stage 1 victory"

    # Advance to Stage 2 via real Next Stage button.
    ctx.activate_control("next_stage", timeout_ms=3000)
    st2 = ctx.wait_for_state(
        lambda s: int(s.get("stageIndex", -1)) == 1 and s.get("phase") == "aiming",
        timeout_ms=5000,
        desc="S1 advance to Stage 2",
    )
    assert int(st2["stageIndex"]) == 1
    ctx.capture_png("t4_s1_05_stage2_start")

    # Select Breach Charge if enabled on Stage 2 and fire.
    breach_btn = ctx.try_find_control("ordnance:breach", timeout_ms=700, require_enabled=True)
    if breach_btn is not None:
        ctx.tap_or_click(breach_btn["cx"], breach_btn["cy"])
        ctx.wait_for_frames(2)

    s2_before = ctx.capture_png()
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=False)
    for _ in range(25):
        if ctx.get_state().get("hasArmedBreach"):
            det = ctx.try_find_control("detonate", timeout_ms=500, require_enabled=True)
            if det is not None:
                ctx.tap_or_click(det["cx"], det["cy"])
            break
        ctx.page.wait_for_timeout(60)
    st2_after = ctx.wait_for_turn_complete(0)
    s2_after = ctx.capture_png("t4_s1_06_stage2_after_shot")
    assert float(st2_after["collapseRatio"]) > 0.0 or compute_frame_diff(s2_before, s2_after, roi=ROI_ARCH).metrics["rms"] >= 4.0

    # Snapshot localStorage right before reload so any Stage 2 unlock/lastStage updates are preserved.
    ls_before_reload = ctx.page.evaluate(
        "() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]))"
    )
    ctx.page.reload(wait_until="domcontentloaded")
    ctx.wait_for_game_ready()
    ls_reloaded = ctx.page.evaluate(
        "() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]))"
    )
    assert ls_reloaded == ls_before_reload
    assert set(ls_saved.keys()).issubset(set(ls_reloaded.keys()))


@e2e_test(
    id="T4_S2_VISUAL_FIDELITY",
    tier=4,
    features=("F1", "F4", "F6", "F8", "F9", "F11", "F12", "F13", "F16"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Complete Pillow visual fidelity & demolition frame-diff audit across 7 captured milestones",
)
def test_t4_s2_visual_fidelity(ctx: TestContext) -> None:
    _boot(ctx, play=False)
    p_title = ctx.capture_png("t4_s2_01_title")
    check_non_blank(p_title).assert_passed("S2 title non-blank")

    ctx.ensure_playing()
    ctx.audit_hud(expect_central_clear=True).assert_passed("S2 portrait safe-area HUD")

    p_idle0 = ctx.capture_png("t4_s2_02_idle_t0")
    check_non_blank(p_idle0, roi=ROI_STAGE).assert_passed("S2 aiming non-blank")
    check_ocean_band(p_idle0, mood="sunlit_emerald").assert_passed("S2 sunlit emerald ocean")
    check_scene_composition(p_idle0).assert_passed("S2 sky/arch/ocean composition")

    ctx.page.wait_for_timeout(900)
    p_idle1 = ctx.capture_png("t4_s2_03_idle_t900ms")
    idle_diff = compute_frame_diff(p_idle0, p_idle1, roi=ROI_OCEAN, pixel_thresh=6)
    assert idle_diff.metrics["rms"] >= 1.2 or idle_diff.metrics["changed_fraction"] >= 0.015, (
        f"S2 idle ocean wave animation too weak: {idle_diff.metrics}"
    )

    # Orbit diff
    ctx.orbit_camera(-160.0)
    p_orbit = ctx.capture_png("t4_s2_04_post_orbit")
    orbit_diff = compute_frame_diff(p_idle1, p_orbit, roi=ROI_STAGE)
    assert orbit_diff.metrics["rms"] >= 6.0, f"S2 orbit diff too small: {orbit_diff.metrics}"

    # Reset cleanly before slingshot hold & demolition diff
    ctx.activate_control("reset")
    ctx.page.wait_for_timeout(300)
    ctx.wait_for_frames(4)
    p_pre_demo = ctx.capture_png("t4_s2_05_pre_demolition")

    hold_imgs: list[bytes] = []

    def _on_hold(_page: Any) -> None:
        hold_imgs.append(ctx.capture_png("t4_s2_06_aim_preview_hold"))

    # Pull & release to demolish tower
    ctx.fire_slingshot(pull_dx=0.0, pull_dy=115.0, hold_before_up_ms=160, on_hold=_on_hold, wait_turn=True)
    aim_diff = compute_frame_diff(p_pre_demo, hold_imgs[0], roi=ROI_ARCH, pixel_thresh=10)
    assert aim_diff.metrics["rms"] >= 1.5 or aim_diff.metrics["changed_fraction"] >= 0.005, (
        f"S2 aim preview hold diff too small on ROI_ARCH: {aim_diff.metrics}"
    )

    # Follow-up shot if needed to guarantee big structural collapse delta
    st = ctx.get_state()
    if float(st["collapseRatio"]) < 0.35 and st["phase"] == "aiming" and int(st["shotsRemaining"]) > 0:
        ctx.fire_slingshot(pull_dx=-16.0, pull_dy=114.0, wait_turn=True)

    p_post_demo = ctx.capture_png("t4_s2_07_post_demolition")
    demo_diff = compute_frame_diff(p_pre_demo, p_post_demo, roi=ROI_STAGE, pixel_thresh=12)
    assert demo_diff.metrics["rms"] >= 8.0 and demo_diff.metrics["changed_fraction"] >= 0.06, (
        f"S2 demolition frame diff below visual gate: {demo_diff.metrics}"
    )
    ctx.metrics["demo_rms"] = demo_diff.metrics["rms"]
    ctx.metrics["demo_changed_frac"] = demo_diff.metrics["changed_fraction"]


@e2e_test(
    id="T4_S3_ALL_12_STAGES_TOUR",
    tier=4,
    features=("F4", "F7", "F11", "F12", "F14"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="All-12-Stages architectural, ocean, uniqueness, and GPU budget tour",
)
def test_t4_s3_all_12_stages_tour(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    names: list[str] = []
    prev_png: bytes | None = None
    max_draws = 0
    max_tris = 0

    for idx in range(12):
        st = ctx.load_stage(idx, wait_settle=True)
        assert int(st["stageIndex"]) == idx
        assert int(st["drawCalls"]) <= MAX_DRAW_CALLS
        assert int(st["triangles"]) <= MAX_TRIANGLES
        max_draws = max(max_draws, int(st["drawCalls"]))
        max_tris = max(max_tris, int(st["triangles"]))
        names.append(str(st["stageName"]).strip())

        png = ctx.capture_png(f"t4_s3_stage_{idx + 1:02d}")
        check_non_blank(png, roi=ROI_STAGE).assert_passed(f"Stage {idx + 1} non-blank")
        check_ocean_band(png, mood="any").assert_passed(f"Stage {idx + 1} ocean")
        if prev_png is not None:
            diff = compute_frame_diff(prev_png, png, roi=ROI_STAGE)
            assert diff.metrics["rms"] >= 4.0, (
                f"Consecutive stages {idx} and {idx + 1} look nearly identical: {diff.metrics}"
            )
        prev_png = png

    assert len(set(names)) == 12, f"Expected 12 unique handcrafted stages, got {names}"
    ctx.metrics["max_draws_across_12"] = max_draws
    ctx.metrics["max_tris_across_12"] = max_tris


@e2e_test(
    id="T4_S4_ENDLESS_SESSION",
    tier=4,
    features=("F7", "F10", "F14", "F16"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Endless Procedural Spire session: seed=42 play, seed=99 switch, deterministic seed=42 reload",
)
def test_t4_s4_endless_session(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    st42 = ctx.load_stage("endless", seed=42, wait_settle=True)
    assert st42["isEndless"] is True
    ctx.assert_gpu_budgets(st42)
    p42_initial = ctx.capture_png("t4_s4_01_endless_seed42")
    check_non_blank(p42_initial, roi=ROI_STAGE).assert_passed("Endless seed=42 render")

    ctx.orbit_camera(-120.0)
    st_shot = ctx.fire_slingshot(pull_dx=0.0, pull_dy=110.0, wait_turn=True)
    assert int(st_shot["shotsUsed"]) == 1
    ctx.capture_png("t4_s4_02_endless_after_shot")

    st99 = ctx.load_stage("endless", seed=99, wait_settle=True)
    assert st99["isEndless"] is True
    p99 = ctx.capture_png("t4_s4_03_endless_seed99")
    check_non_blank(p99, roi=ROI_STAGE).assert_passed("Endless seed=99 render")
    diff_seeds = compute_frame_diff(p42_initial, p99, roi=ROI_ARCH)
    assert diff_seeds.metrics["rms"] >= 2.5, (
        f"Distinct Endless seeds (42 vs 99) produced nearly identical architecture: {diff_seeds.metrics}"
    )

    st42_again = ctx.load_stage("endless", seed=42, wait_settle=True)
    assert int(st42_again["shotsRemaining"]) == int(st42["shotsRemaining"])
    p42_again = ctx.capture_png()
    assert compute_frame_diff(p42_initial, p42_again, roi=ROI_ARCH).metrics["rms"] < 14.0


@e2e_test(
    id="T4_S5_DESKTOP_SESSION",
    tier=4,
    features=("F1", "F5", "F10", "F15", "F16"),
    profile="desktop_hd",
    isolated=True,
    description="Desktop HD (1280x720) full session: orbit, keyboard shortcuts, mouse slingshot demolition, reset",
)
def test_t4_s5_desktop_session(ctx: TestContext) -> None:
    _boot(ctx, play=True)
    guard = ctx.check_css_guardrails()
    assert guard["innerWidth"] == 1280 and guard["innerHeight"] == 720
    assert guard["scrollWidth"] <= 1281 and guard["scrollHeight"] <= 721

    p0 = ctx.capture_png("t4_s5_01_desktop_aiming")
    check_non_blank(p0, roi=ROI_STAGE).assert_passed("Desktop non-blank")

    ctx.orbit_camera(-200.0)
    p_orbit = ctx.capture_png("t4_s5_02_desktop_orbited")
    assert compute_frame_diff(p0, p_orbit, roi=ROI_STAGE).metrics["rms"] >= 5.0

    ctx.page.keyboard.press("KeyM")
    ctx.wait_for_state(lambda s: s.get("muted") is True, timeout_ms=2500, desc="desktop mute")
    ctx.page.keyboard.press("KeyM")
    ctx.wait_for_state(lambda s: s.get("muted") is False, timeout_ms=2500, desc="desktop unmute")

    ctx.page.keyboard.press("KeyR")
    ctx.wait_for_frames(4)
    p_pre = ctx.capture_png()
    st = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    p_post = ctx.capture_png("t4_s5_03_desktop_after_shot")
    assert int(st["shotsUsed"]) == 1
    assert float(st["collapseRatio"]) > 0.0 or compute_frame_diff(p_pre, p_post, roi=ROI_ARCH).metrics["rms"] >= 5.0


@e2e_test(
    id="T4_S6_WEBKIT_SESSION",
    tier=4,
    features=("F1", "F2", "F4", "F10", "F15", "F16", "F18"),
    profile="webkit_iphone18pro",
    isolated=True,
    description="WebKit Safari 27.2 full mobile session: WebGL2, 100dvh, orbit, demolition, reset, Stage 2",
)
def test_t4_s6_webkit_session(ctx: TestContext) -> None:
    st0 = _boot(ctx, play=True)
    ctx.assert_gpu_budgets(st0)
    guard = ctx.check_css_guardrails()
    assert guard["innerWidth"] == 402 and guard["innerHeight"] == 874
    assert guard["devicePixelRatio"] >= 2.9
    ctx.audit_hud(expect_central_clear=True).assert_passed("WebKit S6 HUD")

    p0 = ctx.capture_png("t4_s6_01_webkit_stage1")
    check_non_blank(p0, roi=ROI_STAGE).assert_passed("WebKit S6 non-blank")
    check_ocean_band(p0, mood="any").assert_passed("WebKit S6 emerald ocean")

    ctx.orbit_camera(-140.0)
    p_orbit = ctx.capture_png("t4_s6_02_webkit_orbited")
    assert compute_frame_diff(p0, p_orbit, roi=ROI_STAGE).metrics["rms"] >= 4.0

    ctx.activate_control("reset")
    ctx.wait_for_frames(4)
    p_pre = ctx.capture_png()
    st_hit = ctx.fire_slingshot(pull_dx=0.0, pull_dy=114.0, wait_turn=True)
    p_post = ctx.capture_png("t4_s6_03_webkit_after_shot")
    assert int(st_hit["shotsUsed"]) == 1
    assert float(st_hit["collapseRatio"]) > 0.0 or compute_frame_diff(p_pre, p_post, roi=ROI_ARCH).metrics["rms"] >= 4.0

    st2 = ctx.load_stage(1, wait_settle=True)
    assert int(st2["stageIndex"]) == 1
    ctx.capture_png("t4_s6_04_webkit_stage2")


@e2e_test(
    id="T4_S7_SUBPATH_OR_LIVE",
    tier=4,
    features=("F4", "F7", "F17", "F18"),
    profile="iphone18pro_portrait",
    isolated=True,
    subpath=True,
    description="GitHub Pages subpath (/keystone-tidebreaker/) or live --url end-to-end verification",
)
def test_t4_s7_subpath_or_live(ctx: TestContext) -> None:
    st0 = _boot(ctx, play=True, subpath=True)
    ctx.assert_gpu_budgets(st0)
    assert ctx.page.evaluate("() => Boolean(window.crossOriginIsolated)") is False

    for resp in ctx.http_responses:
        hdrs = resp["headers"]
        assert "cross-origin-opener-policy" not in hdrs
        assert "cross-origin-embedder-policy" not in hdrs

    if ctx.server is not None:
        ctx.server.assert_no_coop_coep()
        assert len(ctx.server.get_root_escapes()) == 0

    p0 = ctx.capture_png("t4_s7_01_subpath_aiming")
    check_non_blank(p0, roi=ROI_STAGE).assert_passed("S7 subpath/live non-blank")
    check_ocean_band(p0, mood="any").assert_passed("S7 subpath/live emerald ocean")

    st1 = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    p1 = ctx.capture_png("t4_s7_02_subpath_after_shot")
    assert int(st1["shotsUsed"]) == 1
    assert float(st1["collapseRatio"]) > 0.0 or compute_frame_diff(p0, p1, roi=ROI_ARCH).metrics["rms"] >= 4.0


@e2e_test(
    id="T4_S8_RECOVERY",
    tier=4,
    features=("F1", "F3", "F4", "F8", "F10", "F16"),
    profile="iphone18pro_portrait",
    isolated=True,
    description="Stress recovery session: multi-viewport resize, visibilitychange, WebGL loss/restore, defeat->retry",
)
def test_t4_s8_recovery(ctx: TestContext) -> None:
    _boot(ctx, play=True)

    # 1. Orientation & toolbar resize storm
    for w, h in ((402, 720), (874, 402), (320, 568), (402, 874)):
        ctx.page.set_viewport_size({"width": w, "height": h})
        ctx.page.wait_for_timeout(100)
        ctx.wait_for_frames(3)
        guard = ctx.check_css_guardrails()
        assert guard["scrollWidth"] <= w + 1 and guard["scrollHeight"] <= h + 1

    # 2. Background tab visibility pause/resume
    ctx.simulate_visibility_change(True)
    ctx.page.wait_for_timeout(600)
    ctx.simulate_visibility_change(False)
    ctx.wait_for_frames(4)

    # 3. Synthetic WebGL context loss & restoration
    loss_res = ctx.trigger_webgl_context_loss(restore_delay_ms=140, settle_ms=400)
    assert loss_res.get("synthPrevented") is True
    ctx.webgl_errors = [e for e in ctx.webgl_errors if "context lost" not in e.lower()]
    check_non_blank(ctx.capture_png("t4_s8_01_post_context_restore"), roi=ROI_STAGE).assert_passed("S8 post-restore")

    # 4. Intentional defeat -> Retry -> aimed hit
    st_def = ctx.fire_misses_until_defeat()
    assert st_def["phase"] == "defeat"
    ctx.capture_png("t4_s8_02_defeat")

    ctx.activate_control("retry", timeout_ms=3000)
    ctx.wait_for_state(
        lambda s: s.get("phase") == "aiming" and int(s.get("shotsUsed", -1)) == 0,
        timeout_ms=5000,
        desc="S8 retry recovers aiming",
    )
    st_hit = ctx.fire_slingshot(pull_dx=0.0, pull_dy=112.0, wait_turn=True)
    ctx.capture_png("t4_s8_03_post_retry_hit")
    assert int(st_hit["shotsUsed"]) == 1
    assert float(st_hit["collapseRatio"]) > 0.0
