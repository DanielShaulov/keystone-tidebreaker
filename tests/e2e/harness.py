"""Playwright BrowserPool, opaque-box ControlLocator, gesture primitives, and invariants."""

from __future__ import annotations

import math
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from playwright.sync_api import Browser, BrowserContext, CDPSession, Locator, Page, Playwright, sync_playwright

from .config import (
    ACTION_TIMEOUT_MS,
    BOOT_TIMEOUT_MS,
    CHROMIUM_ARGS,
    DEVICE_PROFILES,
    MAX_DRAW_CALLS,
    MAX_TRIANGLES,
    NAV_TIMEOUT_MS,
    POLL_INTERVAL_MS,
    SCREENSHOT_TIMEOUT_MS,
    SETTLE_TIMEOUT_MS,
    VALID_PHASES,
    DeviceProfile,
)
from .registry import TestSpec
from .server import DualMountServer
from .visual import VisualCheckResult, audit_hud_layout


class ControlNotFoundError(AssertionError):
    """Raised when a logical HUD control cannot be located via any semantic strategy."""


@dataclass
class _ControlStrategy:
    """Multi-strategy semantic locator definition for a logical UI control."""

    data_selectors: tuple[str, ...]
    aria_pattern: str
    role_text_pattern: str
    fallback_pattern: str = ""
    exclude_pattern: str = ""


def _build_control_strategy(
    key: str,
    stage_idx: int | None = None,
    *,
    stage_zero_based: tuple[bool, bool] = (False, False),
) -> _ControlStrategy:
    if key == "start_play":
        return _ControlStrategy(
            data_selectors=(
                '[data-testid="start-btn"]',
                '[data-testid="play-btn"]',
                '[data-testid="btn-start"]',
                '[data-action="start"]',
                '[data-action="play"]',
            ),
            aria_pattern=r"play|start|begin|launch|demolish",
            role_text_pattern=r"\b(play|start|begin|launch|demolish|enter)\b|tap to (play|start)",
            exclude_pattern=r"\bstages\b|select\s+stage|stage\s+select|next\s+stage|\blevels\b|select\s+level|level\s+select|next\s+level|endless|mute|sound|audio|reset|restart",
        )
    if key == "ordnance:slug":
        return _ControlStrategy(
            data_selectors=(
                '[data-ordnance="slug"]',
                '[data-testid="ordnance-slug"]',
                '[data-tool="slug"]',
                '[data-action="ordnance-slug"]',
            ),
            aria_pattern=r"slug|tungsten",
            role_text_pattern=r"\b(slug|tungsten)\b",
        )
    if key == "ordnance:breach":
        return _ControlStrategy(
            data_selectors=(
                '[data-ordnance="breach"]',
                '[data-testid="ordnance-breach"]',
                '[data-tool="breach"]',
                '[data-action="ordnance-breach"]',
            ),
            aria_pattern=r"breach|charge",
            role_text_pattern=r"\b(breach|charge)\b",
        )
    if key == "ordnance:resonance":
        return _ControlStrategy(
            data_selectors=(
                '[data-ordnance="resonance"]',
                '[data-testid="ordnance-resonance"]',
                '[data-tool="resonance"]',
                '[data-action="ordnance-resonance"]',
            ),
            aria_pattern=r"resonance|impactor|ricochet",
            role_text_pattern=r"\b(resonance|impactor|ricochet)\b",
        )
    if key == "ordnance:vortex":
        return _ControlStrategy(
            data_selectors=(
                '[data-ordnance="vortex"]',
                '[data-testid="ordnance-vortex"]',
                '[data-tool="vortex"]',
                '[data-action="ordnance-vortex"]',
            ),
            aria_pattern=r"vortex|imploder",
            role_text_pattern=r"\b(vortex|imploder)\b",
        )
    if key == "detonate":
        return _ControlStrategy(
            data_selectors=(
                '[data-testid="detonate-btn"]',
                '[data-action="detonate"]',
                '[data-testid="btn-detonate"]',
            ),
            aria_pattern=r"detonate|trigger|explode|ignite",
            role_text_pattern=r"\b(detonate|trigger|boom|ignite|blast)\b",
        )
    if key == "reset":
        return _ControlStrategy(
            data_selectors=(
                '[data-testid="reset-btn"]',
                '[data-action="reset"]',
                '[data-testid="restart-btn"]',
                '[data-action="restart"]',
            ),
            aria_pattern=r"reset|restart",
            role_text_pattern=r"\b(reset|restart)\b|[↺↻⟳]",
            fallback_pattern=r"[↺↻⟳]",
            exclude_pattern=r"retry|try again",
        )
    if key == "mute":
        return _ControlStrategy(
            data_selectors=(
                '[data-testid="mute-btn"]',
                '[data-action="mute"]',
                '[data-testid="audio-btn"]',
                '[data-action="toggle-mute"]',
            ),
            aria_pattern=r"mute|unmute|sound|audio|sfx",
            role_text_pattern=r"\b(mute|unmute|sound|audio|sfx)\b|[🔊🔇🔈🔉]",
            fallback_pattern=r"[🔊🔇🔈🔉]",
        )
    if key == "stages":
        return _ControlStrategy(
            data_selectors=(
                '[data-testid="stages-btn"]',
                '[data-action="stages"]',
                '[data-testid="stage-select-btn"]',
                '[data-action="stage-select"]',
            ),
            aria_pattern=r"stage|level|mission|select",
            role_text_pattern=r"\b(stages?|levels?|missions?)\b",
            exclude_pattern=r"next|endless",
        )
    if key == "stage_item":
        if stage_idx is None:
            raise ValueError("stage_item requires stage_idx (0-based)")
        human_num = stage_idx + 1
        data_stage_zero, testid_stage_zero = stage_zero_based
        data_stage_val = stage_idx if data_stage_zero else human_num
        testid_stage_val = stage_idx if testid_stage_zero else human_num
        return _ControlStrategy(
            data_selectors=(
                f'[data-stage-index="{stage_idx}"]',
                f'[data-stage-id="{human_num}"]',
                f'[data-testid="stage-card-{human_num}"]',
                f'[data-stage="{data_stage_val}"]',
                f'[data-testid="stage-{testid_stage_val}"]',
            ),
            aria_pattern=rf"\bstage\s*0?{human_num}\b|^{human_num}\b",
            role_text_pattern=rf"(?:^|\bstage\s*|\b#?)0?{human_num}\b",
            exclude_pattern=r"endless|next|retry|reset|close",
        )
    if key == "endless_item":
        return _ControlStrategy(
            data_selectors=(
                '[data-stage="endless"]',
                '[data-testid="stage-endless"]',
                '[data-testid="endless-btn"]',
                '[data-action="endless"]',
            ),
            aria_pattern=r"endless|spire|infinite",
            role_text_pattern=r"\b(endless|spire|infinite)\b",
        )
    if key == "next_stage":
        return _ControlStrategy(
            data_selectors=(
                '[data-testid="next-btn"]',
                '[data-testid="next-stage-btn"]',
                '[data-action="next"]',
                '[data-action="next-stage"]',
            ),
            aria_pattern=r"next|continue|advance",
            role_text_pattern=r"\b(next|continue|advance)\b",
        )
    if key == "retry":
        return _ControlStrategy(
            data_selectors=(
                '[data-testid="retry-btn"]',
                '[data-action="retry"]',
                '[data-testid="replay-btn"]',
                '[data-action="replay"]',
            ),
            aria_pattern=r"retry|try again|replay",
            role_text_pattern=r"\b(retry|try again|replay)\b",
        )
    if key == "close_modal":
        return _ControlStrategy(
            data_selectors=(
                '[data-testid="close-btn"]',
                '[data-action="close"]',
                '[data-testid="modal-close"]',
            ),
            aria_pattern=r"close|dismiss|back",
            role_text_pattern=r"\b(close|back|cancel)\b|^[×✕✖xX]$",
            fallback_pattern=r"^[×✕✖]$",
        )
    raise ValueError(f"Unknown logical control key: {key!r}")


@dataclass
class _PooledSlot:
    profile: DeviceProfile
    context: BrowserContext
    page: Page
    cdp: CDPSession | None = None
    last_url: str = ""
    dirty: bool = False


class TestContext:
    """Per-test execution session encapsulating page, collectors, gestures, and invariants."""

    def __init__(
        self,
        *,
        pool: BrowserPool,
        page: Page,
        context: BrowserContext,
        profile: DeviceProfile,
        cdp: CDPSession | None,
        root_url: str,
        subpath_url: str,
        external_url: str | None,
        server: DualMountServer | None,
        screenshots_dir: Path | None,
        spec: TestSpec | None = None,
        is_pooled: bool = False,
        slot: _PooledSlot | None = None,
    ) -> None:
        self._pool = pool
        self.page = page
        self.context = context
        self.profile = profile
        self.engine = profile.engine
        self._cdp = cdp
        self.root_url = root_url
        self.subpath_url = subpath_url
        self.external_url = external_url
        self.server = server
        self.screenshots_dir = screenshots_dir
        self.spec = spec
        self._is_pooled = is_pooled
        self._slot = slot

        self.console_errors: list[str] = []
        self.console_warnings: list[str] = []
        self.page_errors: list[str] = []
        self.webgl_errors: list[str] = []
        self.failed_http_requests: list[str] = []
        self.http_responses: list[dict[str, Any]] = []
        self.metrics: dict[str, Any] = {}
        self.dirty: bool = False
        self.skip_teardown_invariants: bool = False

        self._on_console = self._handle_console
        self._on_pageerror = self._handle_pageerror
        self._on_response = self._handle_response
        self._on_requestfailed = self._handle_requestfailed
        self._attach_listeners()

    def _attach_listeners(self) -> None:
        self.page.on("console", self._on_console)
        self.page.on("pageerror", self._on_pageerror)
        self.page.on("response", self._on_response)
        self.page.on("requestfailed", self._on_requestfailed)

    def detach_listeners(self) -> None:
        for evt, handler in (
            ("console", self._on_console),
            ("pageerror", self._on_pageerror),
            ("response", self._on_response),
            ("requestfailed", self._on_requestfailed),
        ):
            try:
                self.page.remove_listener(evt, handler)
            except Exception:
                pass

    def mark_dirty(self) -> None:
        self.dirty = True
        if self._slot is not None:
            self._slot.dirty = True

    def clear_collectors(self) -> None:
        self.console_errors.clear()
        self.console_warnings.clear()
        self.page_errors.clear()
        self.webgl_errors.clear()
        self.failed_http_requests.clear()
        self.http_responses.clear()

    def _is_ignored_external_favicon(self, url: str) -> bool:
        if self.external_url is None:
            return False
        path = urlsplit(url).path
        return path.endswith("/favicon.ico") or path == "/favicon.ico"

    def _handle_console(self, msg: Any) -> None:
        msg_type = str(msg.type)
        text = str(msg.text)
        lower = text.lower()
        if "webgl" in lower and (
            "error" in lower
            or "invalid_operation" in lower
            or "invalid_enum" in lower
            or "invalid_value" in lower
            or "invalid_framebuffer" in lower
            or "context lost" in lower
        ):
            self.webgl_errors.append(f"[{msg_type}] {text}")
        if msg_type == "error":
            self.console_errors.append(text)
        elif msg_type == "warning":
            self.console_warnings.append(text)

    def _handle_pageerror(self, exc: Any) -> None:
        self.page_errors.append(str(exc))

    def _handle_response(self, resp: Any) -> None:
        url = str(resp.url)
        status = int(resp.status)
        headers = {k.lower(): v for k, v in resp.headers.items()}
        self.http_responses.append({"url": url, "status": status, "headers": headers})
        if status >= 400 and not self._is_ignored_external_favicon(url):
            self.failed_http_requests.append(f"HTTP {status} {url}")

    def _handle_requestfailed(self, req: Any) -> None:
        url = str(req.url)
        failure = str(req.failure or "unknown")
        # Ignore benign navigation aborts caused by intentional reloads or about:blank.
        if "ERR_ABORTED" in failure or "cancelled" in failure.lower():
            return
        if self._is_ignored_external_favicon(url):
            return
        self.failed_http_requests.append(f"FAILED ({failure}) {url}")

    @property
    def default_url(self) -> str:
        if self.external_url is not None:
            return self.external_url
        if self.spec is not None and self.spec.subpath:
            return self.subpath_url
        return self.root_url

    def _ensure_cdp(self) -> CDPSession | None:
        if self.engine != "chromium":
            return None
        if self._cdp is None:
            self._cdp = self.context.new_cdp_session(self.page)
            if self._slot is not None:
                self._slot.cdp = self._cdp
        return self._cdp

    def goto(
        self,
        url: str | None = None,
        *,
        subpath: bool = False,
        wait_ready: bool = True,
        reset_server_telemetry: bool = False,
    ) -> dict[str, Any]:
        target = url or (self.external_url if self.external_url else (self.subpath_url if subpath else self.root_url))
        if reset_server_telemetry and self.server is not None:
            self.server.reset_telemetry()
        self.page.goto(target, wait_until="domcontentloaded", timeout=NAV_TIMEOUT_MS)
        if self._slot is not None:
            self._slot.last_url = target
        if wait_ready:
            return self.wait_for_game_ready()
        return {}

    def wait_for_frames(self, n: int = 3) -> None:
        self.page.evaluate(
            """(count) => new Promise((resolve) => {
                let left = Math.max(1, count);
                const tick = () => {
                    left -= 1;
                    if (left <= 0) resolve(true);
                    else requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
            })""",
            int(n),
        )

    def wait_for_game_ready(self, timeout_ms: int = BOOT_TIMEOUT_MS) -> dict[str, Any]:
        deadline = time.monotonic() + (timeout_ms / 1000.0)
        last_diag: Any = None
        while time.monotonic() < deadline:
            if self.page_errors:
                raise AssertionError(f"Page error during boot: {self.page_errors}")
            probe = self.page.evaluate(
                """() => {
                    const dbg = window.__GAME_DEBUG__;
                    if (!dbg || typeof dbg !== 'object') return { ready: false, reason: 'no __GAME_DEBUG__' };
                    const methods = ['getState', 'loadStage', 'selectOrdnance', 'getAimScreenCoords'];
                    for (const m of methods) {
                        if (typeof dbg[m] !== 'function') {
                            return { ready: false, reason: 'missing method ' + m };
                        }
                    }
                    let st;
                    try { st = dbg.getState(); } catch (e) { return { ready: false, reason: 'getState threw: ' + e }; }
                    if (!st || typeof st !== 'object') return { ready: false, reason: 'empty getState' };
                    const canvas = document.querySelector('canvas');
                    if (!canvas) return { ready: false, reason: 'no canvas' };
                    const rect = canvas.getBoundingClientRect();
                    if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) {
                        return { ready: false, reason: 'zero canvas size', rect: { w: rect.width, h: rect.height }, cw: canvas.width, ch: canvas.height };
                    }
                    return { ready: true, state: st };
                }"""
            )
            last_diag = probe
            if probe.get("ready"):
                st = probe["state"]
                phase = st.get("phase")
                is_wgl2 = st.get("isWebGL2")
                if phase in VALID_PHASES and is_wgl2 is True:
                    # Validate finite numbers in state.
                    for num_key in ("collapseRatio", "collapseThreshold", "drawCalls", "triangles", "score"):
                        val = st.get(num_key)
                        if not isinstance(val, (int, float)) or not math.isfinite(float(val)):
                            raise AssertionError(f"Non-finite state.{num_key}={val!r} on boot")
                    self.wait_for_frames(3)
                    return self.get_state()
            self.page.wait_for_timeout(POLL_INTERVAL_MS)
        raise AssertionError(
            f"Game did not reach ready state within {timeout_ms}ms. "
            f"last_diag={last_diag!r}, console_errors={self.console_errors}, "
            f"failed_http={self.failed_http_requests}"
        )

    def get_state(self) -> dict[str, Any]:
        st = self.page.evaluate("() => window.__GAME_DEBUG__.getState()")
        if not isinstance(st, dict):
            raise AssertionError(f"window.__GAME_DEBUG__.getState() returned non-dict: {st!r}")
        for num_key in ("collapseRatio", "collapseThreshold", "shotsRemaining", "shotsUsed", "score", "drawCalls", "triangles"):
            val = st.get(num_key)
            if isinstance(val, (int, float)) and not math.isfinite(float(val)):
                raise AssertionError(f"Non-finite numeric field state.{num_key}={val!r}")
        return st

    def wait_for_state(
        self,
        predicate: Callable[[dict[str, Any]], bool],
        *,
        timeout_ms: int = SETTLE_TIMEOUT_MS,
        poll_ms: int = POLL_INTERVAL_MS,
        desc: str = "",
        ignore_errors: bool = False,
    ) -> dict[str, Any]:
        deadline = time.monotonic() + (timeout_ms / 1000.0)
        last_state: dict[str, Any] = {}
        while time.monotonic() < deadline:
            if not ignore_errors and (self.page_errors or self.console_errors):
                raise AssertionError(
                    f"Runtime error while waiting for [{desc}]: "
                    f"page_errors={self.page_errors}, console_errors={self.console_errors}"
                )
            last_state = self.get_state()
            if predicate(last_state):
                return last_state
            self.page.wait_for_timeout(poll_ms)
        raise AssertionError(
            f"Timed out after {timeout_ms}ms waiting for state [{desc}]. Last state: {last_state}"
        )

    def ensure_playing(self) -> dict[str, Any]:
        st = self.get_state()
        if st.get("phase") == "title":
            self.activate_control("start_play", timeout_ms=ACTION_TIMEOUT_MS)
            st = self.wait_for_state(
                lambda s: s.get("phase") == "aiming",
                timeout_ms=ACTION_TIMEOUT_MS,
                desc="title -> aiming",
            )
            self.wait_for_frames(3)
        return st

    def load_stage(
        self,
        index_or_endless: int | str,
        *,
        seed: int | None = None,
        wait_settle: bool = True,
        settle_timeout_ms: int = 5000,
    ) -> dict[str, Any]:
        if seed is None:
            self.page.evaluate("(arg) => window.__GAME_DEBUG__.loadStage(arg)", index_or_endless)
        else:
            self.page.evaluate(
                "([arg, sd]) => window.__GAME_DEBUG__.loadStage(arg, sd)",
                [index_or_endless, seed],
            )
        self.wait_for_frames(4)
        st = self.get_state()
        if st.get("phase") == "title":
            st = self.ensure_playing()
        if wait_settle:
            try:
                st = self.wait_for_state(
                    lambda s: s.get("phase") == "aiming" and (bool(s.get("allSettled")) or float(s.get("collapseRatio", 0)) < 0.05),
                    timeout_ms=settle_timeout_ms,
                    desc=f"stage {index_or_endless} settle",
                )
            except AssertionError:
                if self.page_errors or self.console_errors:
                    raise
                st = self.get_state()
        return st

    def select_ordnance_debug(self, kind: str) -> dict[str, Any]:
        self.page.evaluate("(k) => window.__GAME_DEBUG__.selectOrdnance(k)", kind)
        self.wait_for_frames(2)
        return self.get_state()

    def select_ordnance_via_ui(self, kind: str, *, allow_debug_fallback: bool = False) -> dict[str, Any]:
        key = f"ordnance:{kind}"
        try:
            self.activate_control(key, timeout_ms=2500)
            self.wait_for_frames(2)
            st = self.get_state()
            if st.get("selectedOrdnance") == kind:
                return st
        except ControlNotFoundError:
            if not allow_debug_fallback:
                raise
        if allow_debug_fallback:
            return self.select_ordnance_debug(kind)
        st = self.get_state()
        assert st.get("selectedOrdnance") == kind, (
            f"Clicked ordnance control {key!r} but selectedOrdnance is {st.get('selectedOrdnance')!r}"
        )
        return st

    def get_aim_screen_coords(self) -> tuple[float, float]:
        coords = self.page.evaluate("() => window.__GAME_DEBUG__.getAimScreenCoords()")
        if not isinstance(coords, dict):
            raise AssertionError(f"getAimScreenCoords() returned non-dict: {coords!r}")
        ox = float(coords["slingshotOriginX"])
        oy = float(coords["slingshotOriginY"])
        if not (math.isfinite(ox) and math.isfinite(oy)):
            raise AssertionError(f"Non-finite aim coords: ({ox}, {oy})")
        return ox, oy

    def _dump_visible_controls(self) -> list[dict[str, Any]]:
        return self.page.evaluate(
            """() => {
                const els = Array.from(document.querySelectorAll('button, [role="button"], [data-action], [data-testid], [data-ordnance], [data-stage], [data-stage-index]'));
                const out = [];
                for (const el of els) {
                    const style = getComputedStyle(el);
                    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') < 0.05) continue;
                    const r = el.getBoundingClientRect();
                    if (r.width < 2 || r.height < 2) continue;
                    out.push({
                        tag: el.tagName.toLowerCase(),
                        text: (el.innerText || el.textContent || '').trim().slice(0, 40),
                        aria: el.getAttribute('aria-label') || '',
                        title: el.getAttribute('title') || '',
                        testid: el.getAttribute('data-testid') || '',
                        ordnance: el.getAttribute('data-ordnance') || '',
                        action: el.getAttribute('data-action') || '',
                        stage: el.getAttribute('data-stage') || el.getAttribute('data-stage-index') || '',
                        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
                        bbox: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
                    });
                }
                return out;
            }"""
        )

    def _detect_stage_attr_zero_based(self) -> tuple[bool, bool]:
        """Detect whether DOM uses 0-based [data-stage="0"] or [data-testid="stage-0"] attributes."""
        try:
            res = self.page.evaluate(
                """() => ({
                    dataStageZero: Boolean(document.querySelector('[data-stage="0"]')),
                    testidStageZero: Boolean(document.querySelector('[data-testid="stage-0"]')),
                })"""
            )
            return bool(res.get("dataStageZero")), bool(res.get("testidStageZero"))
        except Exception:
            return (False, False)

    def _evaluate_locator_candidate(self, loc: Locator, exclude_re: re.Pattern[str] | None) -> dict[str, Any] | None:
        try:
            count = loc.count()
        except Exception:
            return None
        if count <= 0:
            return None
        vp = self.page.viewport_size or {"width": self.profile.width, "height": self.profile.height}
        vw, vh = float(vp["width"]), float(vp["height"])
        best: dict[str, Any] | None = None
        for idx in range(min(count, 16)):
            cand = loc.nth(idx)
            try:
                if not cand.is_visible():
                    continue
                box = cand.bounding_box()
                if not box or box["width"] < 4 or box["height"] < 4:
                    continue
                info = cand.evaluate(
                    """(el) => {
                        const r = el.getBoundingClientRect();
                        const cx = r.left + r.width / 2;
                        const cy = r.top + r.height / 2;
                        const hit = document.elementFromPoint(cx, cy);
                        const hitOk = Boolean(hit && (hit === el || el.contains(hit) || hit.contains(el)));
                        const hitDiag = (!hitOk && hit) ? {
                            hitTag: hit.tagName ? hit.tagName.toLowerCase() : '',
                            hitId: hit.id || '',
                            hitClass: typeof hit.className === 'string' ? hit.className.trim().slice(0, 60) : '',
                            hitText: (hit.innerText || hit.textContent || '').trim().slice(0, 40),
                        } : null;
                        return {
                            text: (el.innerText || el.textContent || '').trim(),
                            aria: el.getAttribute('aria-label') || '',
                            title: el.getAttribute('title') || '',
                            disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
                            hitOk,
                            hitDiag,
                            cx,
                            cy,
                        };
                    }"""
                )
            except Exception:
                continue
            combined = f"{info['text']} {info['aria']} {info['title']}"
            if exclude_re is not None and exclude_re.search(combined):
                continue
            in_vp = (
                box["x"] >= -2
                and box["y"] >= -2
                and box["x"] + box["width"] <= vw + 2
                and box["y"] + box["height"] <= vh + 2
            )
            entry = {
                "locator": cand,
                "box": box,
                "cx": float(info["cx"]),
                "cy": float(info["cy"]),
                "hit_ok": bool(info["hitOk"]),
                "hit_diag": info.get("hitDiag"),
                "disabled": bool(info["disabled"]),
                "in_vp": in_vp,
            }
            if best is None:
                best = entry
            elif (entry["hit_ok"], entry["in_vp"], not entry["disabled"]) > (
                best["hit_ok"],
                best["in_vp"],
                not best["disabled"],
            ):
                best = entry
            if best["hit_ok"] and best["in_vp"] and not best["disabled"]:
                return best
        return best

    def find_control(
        self,
        key: str,
        *,
        timeout_ms: int = 2500,
        require_enabled: bool = False,
        require_hit_ok: bool = False,
        stage_idx: int | None = None,
    ) -> dict[str, Any]:
        """Resolve a logical UI control via ranked opaque-box strategies."""
        deadline = time.monotonic() + (timeout_ms / 1000.0)
        attempted: list[str] = []
        last_occluded: dict[str, Any] | None = None

        while True:
            attempted.clear()
            stage_zero_based = self._detect_stage_attr_zero_based() if key == "stage_item" else (False, False)
            strat = _build_control_strategy(key, stage_idx=stage_idx, stage_zero_based=stage_zero_based)
            exclude_re = re.compile(strat.exclude_pattern, re.IGNORECASE) if strat.exclude_pattern else None
            aria_re = re.compile(strat.aria_pattern, re.IGNORECASE)
            role_re = re.compile(strat.role_text_pattern, re.IGNORECASE)
            fallback_re = re.compile(strat.fallback_pattern, re.IGNORECASE) if strat.fallback_pattern else None

            def _accept(candidate: dict[str, Any] | None) -> dict[str, Any] | None:
                nonlocal last_occluded
                if candidate is None:
                    return None
                if require_enabled and candidate["disabled"]:
                    return None
                if require_hit_ok and not candidate["hit_ok"]:
                    last_occluded = candidate
                    return None
                return candidate

            fallback_occluded: dict[str, Any] | None = None

            def _consider(candidate: dict[str, Any] | None) -> dict[str, Any] | None:
                nonlocal fallback_occluded
                accepted = _accept(candidate)
                if accepted is None:
                    return None
                # When require_hit_ok is False, still prefer an unoccluded candidate if a later strategy finds one.
                if accepted["hit_ok"]:
                    return accepted
                if fallback_occluded is None:
                    fallback_occluded = accepted
                return None

            # Strategy 1: Explicit semantic data-* attributes
            for sel in strat.data_selectors:
                attempted.append(f"css:{sel}")
                hit = _consider(self._evaluate_locator_candidate(self.page.locator(sel), exclude_re))
                if hit is not None:
                    return hit

            # Strategy 2: ARIA label / title attributes on buttons/interactive elements
            attempted.append(f"aria/title:{strat.aria_pattern}")
            aria_cands = self.page.locator("button, [role='button']")
            try:
                cnt = aria_cands.count()
            except Exception:
                cnt = 0
            for idx in range(min(cnt, 48)):
                el = aria_cands.nth(idx)
                try:
                    attrs = el.evaluate(
                        "(e) => (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || '')"
                    )
                except Exception:
                    continue
                if attrs.strip() and aria_re.search(attrs):
                    hit = _consider(self._evaluate_locator_candidate(el, exclude_re))
                    if hit is not None:
                        return hit

            # Strategy 3: Accessible role button + case-insensitive text regex
            attempted.append(f"role=button:{strat.role_text_pattern}")
            hit = _consider(self._evaluate_locator_candidate(self.page.get_by_role("button", name=role_re), exclude_re))
            if hit is not None:
                return hit

            # Strategy 4: Fallback [role="button"] / icon glyph text
            if fallback_re is not None:
                attempted.append(f"fallback:{strat.fallback_pattern}")
                hit = _consider(
                    self._evaluate_locator_candidate(
                        self.page.locator("button, [role='button']").filter(has_text=fallback_re),
                        exclude_re,
                    )
                )
                if hit is not None:
                    return hit

            if not require_hit_ok and fallback_occluded is not None:
                return fallback_occluded

            if time.monotonic() >= deadline:
                break
            self.page.wait_for_timeout(80)

        try:
            state = self.get_state()
        except Exception as exc:
            state = {"error": str(exc)}
        visible_dump = self._dump_visible_controls()
        occlusion_note = ""
        if last_occluded is not None:
            occlusion_note = (
                f"\nOccluded candidate at ({last_occluded['cx']:.1f}, {last_occluded['cy']:.1f}): "
                f"covered by {last_occluded.get('hit_diag')}"
            )
        raise ControlNotFoundError(
            f"Could not find control {key!r} (stage_idx={stage_idx}, require_enabled={require_enabled}, "
            f"require_hit_ok={require_hit_ok}) within {timeout_ms}ms.{occlusion_note}\n"
            f"Attempted: {attempted}\n"
            f"State: {state}\n"
            f"Visible interactive DOM elements ({len(visible_dump)}): {visible_dump}"
        )

    def try_find_control(
        self,
        key: str,
        *,
        timeout_ms: int = 800,
        require_enabled: bool = False,
        require_hit_ok: bool = False,
        stage_idx: int | None = None,
    ) -> dict[str, Any] | None:
        try:
            return self.find_control(
                key,
                timeout_ms=timeout_ms,
                require_enabled=require_enabled,
                require_hit_ok=require_hit_ok,
                stage_idx=stage_idx,
            )
        except ControlNotFoundError:
            return None

    def tap_or_click(self, x: float, y: float) -> None:
        if self.profile.has_touch:
            self.page.touchscreen.tap(x, y)
        else:
            self.page.mouse.click(x, y)

    def activate_control(
        self,
        key: str,
        *,
        timeout_ms: int = 2500,
        require_enabled: bool = True,
        stage_idx: int | None = None,
    ) -> dict[str, Any]:
        found = self.find_control(
            key,
            timeout_ms=timeout_ms,
            require_enabled=require_enabled,
            require_hit_ok=True,
            stage_idx=stage_idx,
        )
        assert found["in_vp"], f"Control {key!r} is outside viewport: {found['box']}"
        if require_enabled:
            assert not found["disabled"], f"Control {key!r} is disabled"
        assert found["hit_ok"], (
            f"Control {key!r} at ({found['cx']:.1f}, {found['cy']:.1f}) is occluded by {found.get('hit_diag')}"
        )
        if self.profile.has_touch:
            self.page.touchscreen.tap(found["cx"], found["cy"])
        else:
            found["locator"].click()
        return found

    def drag_canvas(
        self,
        start_x: float,
        start_y: float,
        end_x: float,
        end_y: float,
        *,
        steps: int = 12,
        step_delay_ms: int = 16,
        hold_before_up_ms: int = 120,
        on_hold: Callable[[Page], None] | None = None,
        return_to_origin: bool = False,
    ) -> None:
        """Frame-paced drag primitive using CDP touch on mobile Chromium and mouse on WebKit/Desktop."""
        use_cdp_touch = self.engine == "chromium" and self.profile.has_touch
        steps = max(1, int(steps))

        if use_cdp_touch:
            cdp = self._ensure_cdp()
            assert cdp is not None
            started = False
            try:
                cdp.send(
                    "Input.dispatchTouchEvent",
                    {
                        "type": "touchStart",
                        "touchPoints": [
                            {
                                "x": float(start_x),
                                "y": float(start_y),
                                "id": 1,
                                "radiusX": 12,
                                "radiusY": 12,
                                "force": 1.0,
                            }
                        ],
                    },
                )
                started = True
                for i in range(1, steps + 1):
                    t = i / float(steps)
                    xi = start_x + (end_x - start_x) * t
                    yi = start_y + (end_y - start_y) * t
                    cdp.send(
                        "Input.dispatchTouchEvent",
                        {
                            "type": "touchMove",
                            "touchPoints": [
                                {
                                    "x": float(xi),
                                    "y": float(yi),
                                    "id": 1,
                                    "radiusX": 12,
                                    "radiusY": 12,
                                    "force": 1.0,
                                }
                            ],
                        },
                    )
                    if step_delay_ms > 0:
                        self.page.wait_for_timeout(step_delay_ms)

                if hold_before_up_ms > 0:
                    self.page.wait_for_timeout(hold_before_up_ms)
                if on_hold is not None:
                    on_hold(self.page)

                if return_to_origin:
                    for i in range(1, max(4, steps // 2) + 1):
                        t = i / float(max(4, steps // 2))
                        xi = end_x + (start_x - end_x) * t
                        yi = end_y + (start_y - end_y) * t
                        cdp.send(
                            "Input.dispatchTouchEvent",
                            {
                                "type": "touchMove",
                                "touchPoints": [
                                    {
                                        "x": float(xi),
                                        "y": float(yi),
                                        "id": 1,
                                        "radiusX": 12,
                                        "radiusY": 12,
                                        "force": 1.0,
                                    }
                                ],
                            },
                        )
                        if step_delay_ms > 0:
                            self.page.wait_for_timeout(step_delay_ms)
            finally:
                if started:
                    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        else:
            down = False
            try:
                self.page.mouse.move(start_x, start_y)
                self.page.mouse.down()
                down = True
                for i in range(1, steps + 1):
                    t = i / float(steps)
                    xi = start_x + (end_x - start_x) * t
                    yi = start_y + (end_y - start_y) * t
                    self.page.mouse.move(xi, yi)
                    if step_delay_ms > 0:
                        self.page.wait_for_timeout(step_delay_ms)
                if hold_before_up_ms > 0:
                    self.page.wait_for_timeout(hold_before_up_ms)
                if on_hold is not None:
                    on_hold(self.page)
                if return_to_origin:
                    back_steps = max(4, steps // 2)
                    for i in range(1, back_steps + 1):
                        t = i / float(back_steps)
                        xi = end_x + (start_x - end_x) * t
                        yi = end_y + (start_y - end_y) * t
                        self.page.mouse.move(xi, yi)
                        if step_delay_ms > 0:
                            self.page.wait_for_timeout(step_delay_ms)
            finally:
                if down:
                    self.page.mouse.up()

    def pinch_canvas(self, *, expand: bool = True, steps: int = 8) -> dict[str, Any]:
        """Exercise 2-finger pinch on Chromium mobile or Safari gesturestart check on WebKit."""
        vp = self.page.viewport_size or {"width": self.profile.width, "height": self.profile.height}
        cx = vp["width"] * 0.5
        cy = vp["height"] * 0.42
        if self.engine == "chromium" and self.profile.has_touch:
            cdp = self._ensure_cdp()
            assert cdp is not None
            d0 = 35.0 if expand else 95.0
            d1 = 95.0 if expand else 35.0
            started = False
            try:
                cdp.send(
                    "Input.dispatchTouchEvent",
                    {
                        "type": "touchStart",
                        "touchPoints": [
                            {"x": cx - d0, "y": cy, "id": 1, "radiusX": 10, "radiusY": 10, "force": 1.0},
                            {"x": cx + d0, "y": cy, "id": 2, "radiusX": 10, "radiusY": 10, "force": 1.0},
                        ],
                    },
                )
                started = True
                for i in range(1, steps + 1):
                    d = d0 + (d1 - d0) * (i / float(steps))
                    cdp.send(
                        "Input.dispatchTouchEvent",
                        {
                            "type": "touchMove",
                            "touchPoints": [
                                {"x": cx - d, "y": cy, "id": 1, "radiusX": 10, "radiusY": 10, "force": 1.0},
                                {"x": cx + d, "y": cy, "id": 2, "radiusX": 10, "radiusY": 10, "force": 1.0},
                            ],
                        },
                    )
                    self.page.wait_for_timeout(16)
            finally:
                if started:
                    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})

        return self.page.evaluate(
            """() => {
                const canvas = document.querySelector('canvas');
                const gs = new Event('gesturestart', { bubbles: true, cancelable: true });
                const gc = new Event('gesturechange', { bubbles: true, cancelable: true });
                const ge = new Event('gestureend', { bubbles: true, cancelable: true });
                canvas.dispatchEvent(gs);
                canvas.dispatchEvent(gc);
                canvas.dispatchEvent(ge);
                let tm;
                try {
                    tm = new TouchEvent('touchmove', {
                        bubbles: true,
                        cancelable: true,
                        touches: [],
                        targetTouches: [],
                        changedTouches: [],
                    });
                } catch (_) {
                    tm = new Event('touchmove', { bubbles: true, cancelable: true });
                    Object.defineProperty(tm, 'touches', { value: [] });
                    Object.defineProperty(tm, 'targetTouches', { value: [] });
                    Object.defineProperty(tm, 'changedTouches', { value: [] });
                }
                canvas.dispatchEvent(tm);
                return {
                    gestureStartPrevented: gs.defaultPrevented,
                    gestureChangePrevented: gc.defaultPrevented,
                    touchMovePrevented: tm.defaultPrevented,
                    scale: window.visualViewport ? window.visualViewport.scale : 1,
                    scrollX: window.scrollX,
                    scrollY: window.scrollY,
                };
            }"""
        )

    def fire_slingshot(
        self,
        *,
        pull_dx: float = 0.0,
        pull_dy: float = 105.0,
        steps: int = 10,
        step_delay_ms: int = 16,
        hold_before_up_ms: int = 100,
        on_hold: Callable[[Page], None] | None = None,
        return_to_origin: bool = False,
        allow_off_canvas: bool = False,
        wait_turn: bool = False,
        timeout_ms: int = SETTLE_TIMEOUT_MS,
    ) -> dict[str, Any]:
        """Pull slingshot from documented getAimScreenCoords() via real pointer/touch drag."""
        prev_shots = int(self.get_state().get("shotsUsed", 0))
        ox, oy = self.get_aim_screen_coords()
        vp = self.page.viewport_size or {"width": self.profile.width, "height": self.profile.height}
        vw, vh = float(vp["width"]), float(vp["height"])

        ex = ox + pull_dx
        ey = oy + pull_dy
        if not allow_off_canvas:
            ex = max(12.0, min(vw - 12.0, ex))
            ey = max(12.0, min(vh - 12.0, ey))

        self.drag_canvas(
            ox,
            oy,
            ex,
            ey,
            steps=steps,
            step_delay_ms=step_delay_ms,
            hold_before_up_ms=hold_before_up_ms,
            on_hold=on_hold,
            return_to_origin=return_to_origin,
        )
        if wait_turn:
            return self.wait_for_turn_complete(prev_shots, timeout_ms=timeout_ms)
        self.wait_for_frames(2)
        return self.get_state()

    def orbit_camera(
        self,
        delta_x: float,
        *,
        steps: int = 10,
        step_delay_ms: int = 16,
        verify_no_shot: bool = True,
    ) -> dict[str, Any]:
        """Swipe horizontally across upper-mid viewport to orbit camera without firing."""
        st_before = self.get_state()
        shots_before = int(st_before.get("shotsUsed", 0))
        vp = self.page.viewport_size or {"width": self.profile.width, "height": self.profile.height}
        vw, vh = float(vp["width"]), float(vp["height"])

        margin = max(36.0, vw * 0.10)
        usable = max(80.0, vw - 2.0 * margin)
        start_y = max(130.0, min(vh * 0.46, vh * 0.34))
        if vh < 500:
            start_y = vh * 0.38

        remaining = float(delta_x)
        direction = 1.0 if remaining >= 0 else -1.0
        max_stroke = min(usable * 0.90, 260.0)

        while abs(remaining) > 1.0:
            stroke = direction * min(abs(remaining), max_stroke)
            if direction < 0:
                sx = min(vw - margin, vw * 0.5 + abs(stroke) * 0.5)
                ex = sx + stroke
            else:
                sx = max(margin, vw * 0.5 - abs(stroke) * 0.5)
                ex = sx + stroke
            sx = max(margin, min(vw - margin, sx))
            ex = max(margin, min(vw - margin, ex))
            self.drag_canvas(
                sx,
                start_y,
                ex,
                start_y,
                steps=steps,
                step_delay_ms=step_delay_ms,
                hold_before_up_ms=40,
            )
            remaining -= stroke
            if abs(remaining) > 1.0:
                self.page.wait_for_timeout(100)

        self.page.wait_for_timeout(220)
        self.wait_for_frames(3)
        st_after = self.get_state()
        if verify_no_shot:
            assert int(st_after.get("shotsUsed", 0)) == shots_before, (
                f"Orbit swipe unexpectedly spent a shot! before={shots_before}, after={st_after.get('shotsUsed')}"
            )
        return st_after

    def wait_for_turn_complete(
        self,
        prev_shots_used: int,
        *,
        timeout_ms: int = SETTLE_TIMEOUT_MS,
    ) -> dict[str, Any]:
        """Wait for shot launch + buoyant-debris-safe turn completion."""
        # Phase 1: confirm launch acknowledged (shotsUsed incremented or phase left aiming).
        self.wait_for_state(
            lambda s: int(s.get("shotsUsed", 0)) > prev_shots_used or s.get("phase") != "aiming",
            timeout_ms=min(4000, timeout_ms),
            poll_ms=60,
            desc=f"shot launch ack (prev_shots={prev_shots_used})",
        )

        # Phase 2: wait for victory/defeat OR aiming + (allSettled or 1.2s stable collapseRatio).
        deadline = time.monotonic() + (timeout_ms / 1000.0)
        stable_since: float | None = None
        last_ratio: float | None = None
        last_state: dict[str, Any] = {}

        while time.monotonic() < deadline:
            if self.page_errors or self.console_errors:
                raise AssertionError(
                    f"Runtime error during turn resolution: page_errors={self.page_errors}, "
                    f"console_errors={self.console_errors}"
                )
            st = self.get_state()
            last_state = st
            phase = st.get("phase")
            if phase in ("victory", "defeat"):
                self.wait_for_frames(3)
                return self.get_state()
            if phase == "aiming":
                if bool(st.get("allSettled")):
                    self.wait_for_frames(2)
                    return self.get_state()
                ratio = float(st.get("collapseRatio", 0.0))
                now = time.monotonic()
                if last_ratio is None or abs(ratio - last_ratio) >= 0.001:
                    last_ratio = ratio
                    stable_since = now
                elif stable_since is not None and (now - stable_since) >= 1.2:
                    return st
            else:
                stable_since = None
                last_ratio = None
            self.page.wait_for_timeout(POLL_INTERVAL_MS)

        raise AssertionError(
            f"Turn did not resolve within {timeout_ms}ms. Last state: {last_state}"
        )

    def fire_aimed_shots_until_victory(
        self,
        *,
        max_shots: int | None = None,
        aim_vectors: list[tuple[float, float]] | None = None,
    ) -> dict[str, Any]:
        """Fire a deterministic pattern of aimed slingshot pulls until victory or shots exhausted."""
        vectors = aim_vectors or [
            (0.0, 112.0),
            (-18.0, 108.0),
            (18.0, 108.0),
            (0.0, 120.0),
            (-30.0, 102.0),
            (30.0, 102.0),
            (0.0, 95.0),
        ]
        st = self.get_state()
        limit = max_shots if max_shots is not None else max(1, int(st.get("shotsRemaining", 5)))
        for idx in range(limit):
            st = self.get_state()
            if st.get("phase") in ("victory", "defeat") or int(st.get("shotsRemaining", 0)) <= 0:
                break
            dx, dy = vectors[idx % len(vectors)]
            st = self.fire_slingshot(pull_dx=dx, pull_dy=dy, wait_turn=True)
            if st.get("phase") in ("victory", "defeat"):
                break
        return self.get_state()

    def fire_misses_until_defeat(self, *, max_shots: int = 12) -> dict[str, Any]:
        """Intentionally aim far wide into open ocean until shot budget exhausts into defeat."""
        vp = self.page.viewport_size or {"width": self.profile.width, "height": self.profile.height}
        vw = float(vp["width"])
        wide_dx = max(120.0, vw * 0.36)
        for _ in range(max_shots):
            st = self.get_state()
            if st.get("phase") in ("defeat", "victory") or int(st.get("shotsRemaining", 0)) <= 0:
                break
            st = self.fire_slingshot(pull_dx=wide_dx, pull_dy=45.0, wait_turn=True)
            if st.get("phase") in ("defeat", "victory"):
                break
        return self.wait_for_state(
            lambda s: s.get("phase") in ("defeat", "victory"),
            timeout_ms=6000,
            desc="shots exhausted -> defeat",
        )

    def simulate_visibility_change(self, hidden: bool) -> None:
        """Cross-engine document.hidden + visibilitychange simulation (marks context dirty)."""
        self.mark_dirty()
        vis_state = "hidden" if hidden else "visible"
        self.page.evaluate(
            """([isHidden, visState]) => {
                Object.defineProperty(document, 'hidden', { configurable: true, get: () => isHidden });
                Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visState });
                document.dispatchEvent(new Event('visibilitychange'));
            }""",
            [bool(hidden), vis_state],
        )

    def trigger_webgl_context_loss(
        self,
        *,
        restore_delay_ms: int = 120,
        settle_ms: int = 350,
    ) -> dict[str, Any]:
        """Trigger synthetic webglcontextlost + webglcontextrestored and verify preventDefault()."""
        self.mark_dirty()
        result = self.page.evaluate(
            """() => {
                const canvas = document.querySelector('canvas');
                if (!canvas) return { ok: false, reason: 'no canvas' };
                let lostPrevented = false;
                let lostFired = false;
                const onLostSpy = (e) => {
                    lostFired = true;
                    // Run after app's bubble/capture listener by queueing microcheck or inspecting immediately on bubble.
                    lostPrevented = e.defaultPrevented;
                };
                canvas.addEventListener('webglcontextlost', onLostSpy, false);

                // First test cancelable event preventDefault behavior directly:
                const synthLost = new Event('webglcontextlost', { bubbles: false, cancelable: true });
                canvas.dispatchEvent(synthLost);
                const synthPrevented = synthLost.defaultPrevented;
                canvas.removeEventListener('webglcontextlost', onLostSpy, false);

                const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
                const ext = gl ? gl.getExtension('WEBGL_lose_context') : null;
                let extUsed = false;
                if (ext) {
                    window.__E2E_LOSE_CTX_EXT__ = ext;
                    ext.loseContext();
                    extUsed = true;
                }
                return { ok: true, synthPrevented, lostFired, lostPrevented, extUsed };
            }"""
        )
        self.page.wait_for_timeout(restore_delay_ms)
        self.page.evaluate(
            """() => {
                const canvas = document.querySelector('canvas');
                const ext = window.__E2E_LOSE_CTX_EXT__;
                if (ext) {
                    try { ext.restoreContext(); } catch (_) {}
                    delete window.__E2E_LOSE_CTX_EXT__;
                } else if (canvas) {
                    canvas.dispatchEvent(new Event('webglcontextrestored', { bubbles: false }));
                }
            }"""
        )
        self.page.wait_for_timeout(settle_ms)
        self.wait_for_frames(4)
        return result

    def capture_png(self, name: str | None = None, *, scale: str = "css") -> bytes:
        png = self.page.screenshot(
            type="png",
            scale=scale,
            timeout=SCREENSHOT_TIMEOUT_MS,
            animations="allow",
        )
        if name and self.screenshots_dir is not None:
            self.screenshots_dir.mkdir(parents=True, exist_ok=True)
            safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "_", name)
            if not safe_name.endswith(".png"):
                safe_name += ".png"
            (self.screenshots_dir / safe_name).write_bytes(png)
        return png

    def collect_hud_elements(self) -> list[dict[str, Any]]:
        """Collect bounding rects of visible leaf HUD controls & status pills (excluding canvas, wrappers, occluded & scroll-clipped items)."""
        return self.page.evaluate(
            """() => {
                const vw = window.innerWidth;
                const vh = window.innerHeight;
                const vpArea = vw * vh;
                const selector = 'button, [role="button"], [data-hud-pill], [data-hud-control], [data-testid], header > *, nav > *';
                const nodes = Array.from(document.querySelectorAll(selector));
                const seen = new Set();
                const items = [];
                for (const el of nodes) {
                    if (seen.has(el)) continue;
                    seen.add(el);
                    if (el.tagName === 'CANVAS') continue;
                    const style = getComputedStyle(el);
                    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0.05) continue;
                    const r = el.getBoundingClientRect();
                    if (r.width <= 4 || r.height <= 4) continue;
                    if (r.width * r.height > vpArea * 0.60) continue;

                    const interactive = (
                        el.tagName === 'BUTTON'
                        || el.getAttribute('role') === 'button'
                        || (el.tagName === 'A' && el.hasAttribute('href'))
                        || el.tagName === 'INPUT'
                        || el.tagName === 'SELECT'
                        || el.hasAttribute('data-action')
                        || el.hasAttribute('data-ordnance')
                    );

                    // Skip non-interactive wrapper containers holding leaf HUD controls/pills.
                    if (!interactive) {
                        const hasChildHud = el.querySelector(
                            'button, [role="button"], a[href], input, select, [data-hud-pill], [data-hud-control], [data-testid]'
                        );
                        if (hasChildHud) continue;
                    } else if (el.tagName !== 'BUTTON') {
                        const childButtons = el.querySelectorAll('button, [role="button"]');
                        if (childButtons.length > 0) continue;
                    }

                    // Respect scrollable/clipping ancestor bounds (skip items scrolled out of their container
                    // or completely clipped out of a sub-viewport overflow:hidden drawer without masking OOB HUD bugs).
                    let scrollClipped = false;
                    let anc = el.parentElement;
                    while (anc && anc !== document.body && anc !== document.documentElement) {
                        const as = getComputedStyle(anc);
                        const scrollY = (as.overflowY === 'auto' || as.overflowY === 'scroll');
                        const scrollX = (as.overflowX === 'auto' || as.overflowX === 'scroll');
                        const hiddenY = (as.overflowY === 'hidden' || as.overflowY === 'clip');
                        const hiddenX = (as.overflowX === 'hidden' || as.overflowX === 'clip');
                        if (scrollY || scrollX || hiddenY || hiddenX) {
                            const ar = anc.getBoundingClientRect();
                            if (scrollY && (r.top < ar.top - 1 || r.bottom > ar.bottom + 1)) {
                                scrollClipped = true;
                                break;
                            }
                            if (scrollX && (r.left < ar.left - 1 || r.right > ar.right + 1)) {
                                scrollClipped = true;
                                break;
                            }
                            const isSubViewportContainer = (ar.width * ar.height) < (vpArea * 0.90);
                            if (isSubViewportContainer) {
                                if (hiddenY && (r.bottom <= ar.top + 1 || r.top >= ar.bottom - 1)) {
                                    scrollClipped = true;
                                    break;
                                }
                                if (hiddenX && (r.right <= ar.left + 1 || r.left >= ar.right - 1)) {
                                    scrollClipped = true;
                                    break;
                                }
                            }
                        }
                        anc = anc.parentElement;
                    }
                    if (scrollClipped) continue;

                    // Filter background elements occluded by higher-layer modals/overlays via elementFromPoint.
                    const cx = r.left + r.width / 2;
                    const cy = r.top + r.height / 2;
                    if (cx >= 0 && cy >= 0 && cx < vw && cy < vh) {
                        const hit = document.elementFromPoint(cx, cy);
                        if (hit) {
                            const directOrRelated = (hit === el || el.contains(hit) || hit.contains(el));
                            if (!directOrRelated) {
                                const passThroughToCanvas = (
                                    !interactive
                                    && style.pointerEvents === 'none'
                                    && (hit.tagName === 'CANVAS' || hit === document.body || hit === document.documentElement)
                                );
                                if (!passThroughToCanvas) continue;
                            }
                        }
                    }

                    const label = (
                        el.getAttribute('data-testid')
                        || el.getAttribute('data-ordnance')
                        || el.getAttribute('aria-label')
                        || (el.innerText || el.textContent || '').trim().slice(0, 28)
                        || el.tagName.toLowerCase()
                    );
                    items.push({
                        label,
                        tag: el.tagName.toLowerCase(),
                        interactive,
                        left: r.left,
                        top: r.top,
                        right: r.right,
                        bottom: r.bottom,
                        width: r.width,
                        height: r.height,
                    });
                }
                return items;
            }"""
        )

    def check_css_guardrails(self) -> dict[str, Any]:
        """Inspect viewport meta, CSS safe-area rules, 100dvh, gesture locks, and canvas DPR."""
        return self.page.evaluate(
            """async () => {
                const meta = document.querySelector('meta[name="viewport"]');
                const metaContent = meta ? (meta.getAttribute('content') || '') : '';
                const canvas = document.querySelector('canvas');
                const canvasRect = canvas ? canvas.getBoundingClientRect() : null;
                const htmlStyle = getComputedStyle(document.documentElement);
                const bodyStyle = getComputedStyle(document.body);
                const canvasStyle = canvas ? getComputedStyle(canvas) : null;

                let cssText = '';
                const sheetUrls = new Set();
                for (const sheet of Array.from(document.styleSheets)) {
                    if (sheet.href) {
                        sheetUrls.add(sheet.href);
                    }
                    try {
                        for (const rule of Array.from(sheet.cssRules || [])) {
                            cssText += rule.cssText + '\\n';
                        }
                    } catch (_) {
                        // Cross-origin stylesheet ignored safely.
                    }
                }
                for (const link of Array.from(document.querySelectorAll('link[rel~="stylesheet"][href]'))) {
                    if (link.href) sheetUrls.add(link.href);
                }
                for (const st of Array.from(document.querySelectorAll('style'))) {
                    cssText += (st.textContent || '') + '\\n';
                }
                // Fetch raw same-origin external stylesheet text so vendor-prefixed rules
                // (e.g. -webkit-touch-callout: none) dropped from CSSOM cssRules are inspected faithfully.
                for (const href of Array.from(sheetUrls)) {
                    try {
                        const resolved = new URL(href, window.location.href);
                        if (resolved.origin !== window.location.origin) continue;
                        const resp = await fetch(resolved.href, { cache: 'force-cache' });
                        if (resp.ok) {
                            cssText += '\\n' + (await resp.text()) + '\\n';
                        }
                    } catch (_) {
                        // Ignore unreadable stylesheet fetch.
                    }
                }

                const userSelectNone = (s) => Boolean(s && (s.userSelect === 'none' || s.webkitUserSelect === 'none'));
                const overscrollNone = (s) => Boolean(
                    s && (
                        s.overscrollBehavior === 'none'
                        || (s.overscrollBehaviorX === 'none' && s.overscrollBehaviorY === 'none')
                    )
                );

                return {
                    metaContent,
                    innerWidth: window.innerWidth,
                    innerHeight: window.innerHeight,
                    devicePixelRatio: window.devicePixelRatio,
                    scrollWidth: document.documentElement.scrollWidth,
                    scrollHeight: document.documentElement.scrollHeight,
                    scrollX: window.scrollX,
                    scrollY: window.scrollY,
                    bodyOverflow: bodyStyle.overflow,
                    htmlOverflow: htmlStyle.overflow,
                    canvasTouchAction: canvasStyle ? canvasStyle.touchAction : '',
                    bodyTouchAction: bodyStyle.touchAction,
                    overscrollNone: overscrollNone(htmlStyle) || overscrollNone(bodyStyle),
                    userSelectNone: userSelectNone(bodyStyle) || userSelectNone(document.documentElement ? htmlStyle : null) || userSelectNone(canvasStyle),
                    hasSafeAreaTop: /env\\s*\\(\\s*safe-area-inset-top\\b/i.test(cssText) || /safe-area-inset-top/i.test(cssText),
                    hasSafeAreaBottom: /env\\s*\\(\\s*safe-area-inset-bottom\\b/i.test(cssText) || /safe-area-inset-bottom/i.test(cssText),
                    has100dvh: /\\b100dvh\\b/i.test(cssText),
                    hasWebkitTouchCalloutNone: /-webkit-touch-callout\\s*:\\s*none\\b/i.test(cssText),
                    canvasRect: canvasRect ? { width: canvasRect.width, height: canvasRect.height, left: canvasRect.left, top: canvasRect.top } : null,
                    canvasBacking: canvas ? { width: canvas.width, height: canvas.height } : null,
                };
            }"""
        )

    def audit_hud(self, *, expect_central_clear: bool = True, min_elements: int | None = None) -> VisualCheckResult:
        vp = self.page.viewport_size or {"width": self.profile.width, "height": self.profile.height}
        guard = self.check_css_guardrails()
        css_has_safe = bool(
            guard["hasSafeAreaTop"]
            and guard["hasSafeAreaBottom"]
            and "viewport-fit=cover" in guard["metaContent"].lower()
        )
        elements = self.collect_hud_elements()
        is_portrait_mobile = self.profile.is_mobile and vp["height"] > vp["width"]
        safe_override = (
            self.profile.safe_area_override
            if (self.engine == "chromium" and vp["width"] == self.profile.width and vp["height"] == self.profile.height)
            else None
        )
        if min_elements is None:
            phase = ""
            try:
                phase = str(self.get_state().get("phase", ""))
            except Exception:
                phase = ""
            effective_min = 2 if phase == "aiming" else 1
        else:
            effective_min = min_elements
        return audit_hud_layout(
            elements,
            float(vp["width"]),
            float(vp["height"]),
            is_portrait_mobile=is_portrait_mobile,
            css_has_safe_area=css_has_safe,
            safe_area_override=safe_override,
            expect_central_clear=expect_central_clear,
            min_elements=effective_min,
        )

    def assert_gpu_budgets(self, state: dict[str, Any] | None = None) -> None:
        st = state if state is not None else self.get_state()
        assert st.get("isWebGL2") is True, f"Expected isWebGL2===true, got {st.get('isWebGL2')!r}"
        draw_calls = int(st.get("drawCalls", -1))
        triangles = int(st.get("triangles", -1))
        assert 0 < draw_calls <= MAX_DRAW_CALLS, (
            f"drawCalls budget violated: {draw_calls} (expected 1..{MAX_DRAW_CALLS})"
        )
        assert 0 < triangles <= MAX_TRIANGLES, (
            f"triangles budget violated: {triangles} (expected 1..{MAX_TRIANGLES})"
        )

    def assert_invariants(self, *, check_canvas: bool = True) -> None:
        """Enforce mandatory zero-error and GPU/WebGL2 global invariants."""
        if self.console_errors:
            raise AssertionError(f"console.error detected ({len(self.console_errors)}): {self.console_errors}")
        if self.page_errors:
            raise AssertionError(f"Uncaught pageerror detected ({len(self.page_errors)}): {self.page_errors}")
        if self.webgl_errors:
            raise AssertionError(f"WebGL error detected ({len(self.webgl_errors)}): {self.webgl_errors}")
        if self.failed_http_requests:
            raise AssertionError(
                f"Failed HTTP requests ({len(self.failed_http_requests)}): {self.failed_http_requests}"
            )
        if check_canvas:
            canvas_ok = self.page.evaluate(
                """() => {
                    const c = document.querySelector('canvas');
                    if (!c) return { ok: false, reason: 'missing canvas' };
                    const r = c.getBoundingClientRect();
                    return {
                        ok: c.width > 0 && c.height > 0 && r.width > 0 && r.height > 0,
                        cw: c.width, ch: c.height, rw: r.width, rh: r.height,
                        hasDebug: Boolean(window.__GAME_DEBUG__ && typeof window.__GAME_DEBUG__.getState === 'function'),
                    };
                }"""
            )
            if not canvas_ok.get("ok"):
                raise AssertionError(f"Canvas invariant failed: {canvas_ok}")
            if not canvas_ok.get("hasDebug"):
                raise AssertionError("window.__GAME_DEBUG__.getState() missing at teardown")
            st = self.get_state()
            self.assert_gpu_budgets(st)


class BrowserPool:
    """Lazy singleton Chromium + WebKit manager with warm profile pooling and failure quarantine."""

    def __init__(
        self,
        *,
        root_url: str,
        subpath_url: str,
        external_url: str | None = None,
        server: DualMountServer | None = None,
        screenshots_dir: Path | None = None,
    ) -> None:
        self.root_url = root_url
        self.subpath_url = subpath_url
        self.external_url = external_url
        self.server = server
        self.screenshots_dir = screenshots_dir

        self._pw: Playwright | None = None
        self._browsers: dict[str, Browser] = {}
        self._slots: dict[tuple[str, str], _PooledSlot] = {}

    def __enter__(self) -> BrowserPool:
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()

    def _get_browser(self, engine: str) -> Browser:
        if self._pw is None:
            self._pw = sync_playwright().start()
        if engine not in self._browsers:
            if engine == "chromium":
                # Explicitly avoid channel="chromium" (chromium_headless_shell-1255 is 6.5x faster).
                self._browsers["chromium"] = self._pw.chromium.launch(
                    headless=True,
                    args=CHROMIUM_ARGS,
                )
            elif engine == "webkit":
                self._browsers["webkit"] = self._pw.webkit.launch(headless=True)
            else:
                raise ValueError(f"Unsupported engine: {engine!r}")
        return self._browsers[engine]

    def _apply_safe_area_override(self, context: BrowserContext, page: Page, profile: DeviceProfile) -> CDPSession | None:
        if profile.engine != "chromium" or profile.safe_area_override is None:
            return None
        top, bottom = profile.safe_area_override
        cdp = context.new_cdp_session(page)
        cdp.send(
            "Emulation.setSafeAreaInsetsOverride",
            {
                "insets": {
                    "top": top,
                    "topMax": top,
                    "bottom": bottom,
                    "bottomMax": bottom,
                    "left": 0,
                    "leftMax": 0,
                    "right": 0,
                    "rightMax": 0,
                }
            },
        )
        return cdp

    def _create_slot(self, profile: DeviceProfile) -> _PooledSlot:
        browser = self._get_browser(profile.engine)
        context = browser.new_context(**profile.context_kwargs())
        page = context.new_page()
        page.set_default_timeout(ACTION_TIMEOUT_MS)
        cdp = self._apply_safe_area_override(context, page, profile)
        return _PooledSlot(profile=profile, context=context, page=page, cdp=cdp)

    def _close_slot(self, slot: _PooledSlot) -> None:
        if slot.cdp is not None:
            try:
                slot.cdp.detach()
            except Exception:
                pass
            slot.cdp = None
        try:
            slot.context.close()
        except Exception:
            pass

    def _discard_pool_key(self, key: tuple[str, str]) -> None:
        slot = self._slots.pop(key, None)
        if slot is not None:
            self._close_slot(slot)

    def _prepare_pooled_page(self, ctx: TestContext, slot: _PooledSlot, target_url: str) -> None:
        """Fast clean reset (~100-200ms) for warm pooled tests."""
        vp = slot.page.viewport_size
        if vp is None or vp["width"] != slot.profile.width or vp["height"] != slot.profile.height:
            slot.page.set_viewport_size({"width": slot.profile.width, "height": slot.profile.height})

        if slot.last_url != target_url:
            ctx.goto(target_url, wait_ready=True)
            ctx.ensure_playing()
            return

        # Verify __GAME_DEBUG__ is alive; if not, perform clean about:blank -> goto reload.
        alive = slot.page.evaluate(
            "() => Boolean(window.__GAME_DEBUG__ && typeof window.__GAME_DEBUG__.loadStage === 'function')"
        )
        if not alive:
            slot.page.goto("about:blank")
            ctx.clear_collectors()
            ctx.goto(target_url, wait_ready=True)
            ctx.ensure_playing()
            return

        # Reset storage, load Stage 0 first (dismissing any prior Victory/Defeat/modal overlay),
        # then unmute if muted and ensure Stage 1 default ordnance.
        slot.page.evaluate("() => { try { localStorage.clear(); sessionStorage.clear(); } catch (_) {} }")
        ctx.load_stage(0, wait_settle=True)
        st = ctx.get_state()
        if st.get("phase") == "title":
            ctx.ensure_playing()
            st = ctx.get_state()
        if st.get("muted") is True:
            mute_btn = ctx.try_find_control("mute", timeout_ms=400, require_hit_ok=True)
            if mute_btn is not None:
                ctx.tap_or_click(mute_btn["cx"], mute_btn["cy"])
                ctx.wait_for_frames(2)
                st = ctx.get_state()
        if st.get("selectedOrdnance") != "slug":
            ctx.select_ordnance_debug("slug")
        ctx.clear_collectors()

    def run_test(self, spec: TestSpec) -> dict[str, Any]:
        """Execute a registered TestSpec with pooling or isolation + strict invariant teardown."""
        profile = DEVICE_PROFILES[spec.profile]
        target_url = (
            self.external_url
            if self.external_url is not None
            else (self.subpath_url if spec.subpath else self.root_url)
        )
        pool_key = (profile.id, target_url)
        t0 = time.monotonic()

        if spec.isolated:
            slot = self._create_slot(profile)
            ctx = TestContext(
                pool=self,
                page=slot.page,
                context=slot.context,
                profile=profile,
                cdp=slot.cdp,
                root_url=self.root_url,
                subpath_url=self.subpath_url,
                external_url=self.external_url,
                server=self.server,
                screenshots_dir=self.screenshots_dir,
                spec=spec,
                is_pooled=False,
                slot=slot,
            )
            try:
                if self.server is not None:
                    self.server.reset_telemetry()
                spec.fn(ctx)
                if not ctx.skip_teardown_invariants:
                    ctx.assert_invariants(check_canvas=True)
                return {
                    "id": spec.id,
                    "tier": spec.tier,
                    "features": list(spec.features),
                    "profile": spec.profile,
                    "engine": profile.engine,
                    "status": "passed",
                    "duration_ms": round((time.monotonic() - t0) * 1000.0, 1),
                    "error": None,
                    "metrics": ctx.metrics,
                }
            except Exception as exc:
                self._capture_failure_screenshot(ctx, spec.id)
                return {
                    "id": spec.id,
                    "tier": spec.tier,
                    "features": list(spec.features),
                    "profile": spec.profile,
                    "engine": profile.engine,
                    "status": "failed",
                    "duration_ms": round((time.monotonic() - t0) * 1000.0, 1),
                    "error": f"{type(exc).__name__}: {exc}",
                    "metrics": ctx.metrics,
                }
            finally:
                ctx.detach_listeners()
                self._close_slot(slot)

        # Pooled warm execution path
        slot = self._slots.get(pool_key)
        if slot is None or slot.dirty:
            if slot is not None:
                self._discard_pool_key(pool_key)
            slot = self._create_slot(profile)
            self._slots[pool_key] = slot

        ctx = TestContext(
            pool=self,
            page=slot.page,
            context=slot.context,
            profile=profile,
            cdp=slot.cdp,
            root_url=self.root_url,
            subpath_url=self.subpath_url,
            external_url=self.external_url,
            server=self.server,
            screenshots_dir=self.screenshots_dir,
            spec=spec,
            is_pooled=True,
            slot=slot,
        )
        failed = False
        try:
            self._prepare_pooled_page(ctx, slot, target_url)
            spec.fn(ctx)
            if not ctx.skip_teardown_invariants:
                ctx.assert_invariants(check_canvas=True)
            return {
                "id": spec.id,
                "tier": spec.tier,
                "features": list(spec.features),
                "profile": spec.profile,
                "engine": profile.engine,
                "status": "passed",
                "duration_ms": round((time.monotonic() - t0) * 1000.0, 1),
                "error": None,
                "metrics": ctx.metrics,
            }
        except Exception as exc:
            failed = True
            self._capture_failure_screenshot(ctx, spec.id)
            return {
                "id": spec.id,
                "tier": spec.tier,
                "features": list(spec.features),
                "profile": spec.profile,
                "engine": profile.engine,
                "status": "failed",
                "duration_ms": round((time.monotonic() - t0) * 1000.0, 1),
                "error": f"{type(exc).__name__}: {exc}",
                "metrics": ctx.metrics,
            }
        finally:
            ctx.detach_listeners()
            if (
                failed
                or ctx.dirty
                or slot.dirty
                or ctx.console_errors
                or ctx.page_errors
                or ctx.webgl_errors
                or ctx.failed_http_requests
            ):
                self._discard_pool_key(pool_key)

    def open_adhoc_session(self, profile_id: str) -> tuple[TestContext, Callable[[], None]]:
        """Open a standalone isolated session (used by self_check.py)."""
        profile = DEVICE_PROFILES[profile_id]
        slot = self._create_slot(profile)
        ctx = TestContext(
            pool=self,
            page=slot.page,
            context=slot.context,
            profile=profile,
            cdp=slot.cdp,
            root_url=self.root_url,
            subpath_url=self.subpath_url,
            external_url=self.external_url,
            server=self.server,
            screenshots_dir=self.screenshots_dir,
            spec=None,
            is_pooled=False,
            slot=slot,
        )

        def _cleanup() -> None:
            ctx.detach_listeners()
            self._close_slot(slot)

        return ctx, _cleanup

    def _capture_failure_screenshot(self, ctx: TestContext, test_id: str) -> None:
        if self.screenshots_dir is None:
            return
        try:
            ctx.capture_png(f"FAIL_{test_id}")
        except Exception:
            pass

    def close(self) -> None:
        for key in list(self._slots.keys()):
            self._discard_pool_key(key)
        for engine, browser in list(self._browsers.items()):
            try:
                browser.close()
            except Exception:
                pass
            self._browsers.pop(engine, None)
        if self._pw is not None:
            try:
                self._pw.stop()
            except Exception:
                pass
            self._pw = None
