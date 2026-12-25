"""Configuration, device profiles, GPU/mobile budgets, and timeouts for E2E suite."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

# Guarantee pre-installed Playwright browser binaries are discovered.
os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", "/opt/ms-playwright")

# Verified ANGLE + SwiftShader WebGL2 flags for headless Chromium (chromium_headless_shell-1255).
CHROMIUM_ARGS: list[str] = [
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--ignore-gpu-blocklist",
]

# Repository / bundle defaults (never imports from src/ or node_modules).
E2E_DIR: Path = Path(__file__).resolve().parent
REPO_ROOT: Path = E2E_DIR.parent.parent
DEFAULT_DIST_DIR: Path = REPO_ROOT / "dist"
SUBPATH_PREFIX: str = "/keystone-tidebreaker"

# Complete Feature Inventory from PROJECT.md (F1..F18).
ALL_FEATURES: tuple[str, ...] = tuple(f"F{i}" for i in range(1, 19))
GAMEPLAY_FEATURES: tuple[str, ...] = tuple(f"F{i}" for i in range(1, 18))

# Mobile & GPU budgets (PROJECT.md & TEST_INFRA.md).
MAX_DRAW_CALLS: int = 100
MAX_TRIANGLES: int = 150_000
MAX_BACKING_DPR: float = 2.05  # Allows minor integer rounding around 2.0x cap on 3x devices.

# iPhone 18 Pro safe-area & touch ergonomics targets.
IPHONE18PRO_SAFE_TOP: int = 62
IPHONE18PRO_SAFE_BOTTOM: int = 34
EDGE_SWIPE_MARGIN_TARGET: int = 24
EDGE_SWIPE_MARGIN_MIN: float = 20.0  # Allows border/shadow box tolerance around 24px inset.
MIN_FALLBACK_TOP_INSET: float = 10.0
MIN_FALLBACK_BOTTOM_INSET: float = 12.0
MAX_SIBLING_OVERLAP_PX2: float = 2.0
MAX_CENTRAL_STAGE_OCCLUSION: float = 0.05

# Timeouts (milliseconds).
BOOT_TIMEOUT_MS: int = 25_000
NAV_TIMEOUT_MS: int = 25_000
SETTLE_TIMEOUT_MS: int = 15_000
ACTION_TIMEOUT_MS: int = 8_000
SCREENSHOT_TIMEOUT_MS: int = 30_000
POLL_INTERVAL_MS: int = 100

# Minimum test count gates per tier.
TIER_MIN_COUNTS: dict[int, int] = {
    1: 65,
    2: 45,
    3: 12,
    4: 8,
}

EngineName = Literal["chromium", "webkit"]


@dataclass(frozen=True, slots=True)
class DeviceProfile:
    """Viewport, DPR, engine, and touch/safe-area configuration for a browser context."""

    id: str
    engine: EngineName
    width: int
    height: int
    device_scale_factor: float
    is_mobile: bool
    has_touch: bool
    description: str
    safe_area_override: tuple[int, int] | None = None

    @property
    def is_portrait_mobile(self) -> bool:
        return self.is_mobile and self.height > self.width

    def context_kwargs(self) -> dict[str, object]:
        return {
            "viewport": {"width": self.width, "height": self.height},
            "device_scale_factor": self.device_scale_factor,
            "is_mobile": self.is_mobile,
            "has_touch": self.has_touch,
        }


DEVICE_PROFILES: dict[str, DeviceProfile] = {
    "iphone18pro_portrait": DeviceProfile(
        id="iphone18pro_portrait",
        engine="chromium",
        width=402,
        height=874,
        device_scale_factor=3,
        is_mobile=True,
        has_touch=True,
        description="iPhone 18 Pro Portrait (402x874 @ 3x, Chromium SwiftShader, CDP safe-area 62/34)",
        safe_area_override=(IPHONE18PRO_SAFE_TOP, IPHONE18PRO_SAFE_BOTTOM),
    ),
    "iphone18pro_safari_bar": DeviceProfile(
        id="iphone18pro_safari_bar",
        engine="chromium",
        width=402,
        height=720,
        device_scale_factor=3,
        is_mobile=True,
        has_touch=True,
        description="iPhone 18 Pro Portrait w/ Safari address/toolbar visible (402x720 @ 3x)",
        safe_area_override=None,
    ),
    "webkit_iphone18pro": DeviceProfile(
        id="webkit_iphone18pro",
        engine="webkit",
        width=402,
        height=874,
        device_scale_factor=3,
        is_mobile=True,
        has_touch=True,
        description="iPhone 18 Pro Portrait on WebKit Safari 27.2 (402x874 @ 3x)",
        safe_area_override=None,
    ),
    "desktop_hd": DeviceProfile(
        id="desktop_hd",
        engine="chromium",
        width=1280,
        height=720,
        device_scale_factor=1,
        is_mobile=False,
        has_touch=False,
        description="Desktop HD responsive viewport (1280x720 @ 1x, mouse & keyboard)",
        safe_area_override=None,
    ),
    "iphone18pro_landscape": DeviceProfile(
        id="iphone18pro_landscape",
        engine="chromium",
        width=874,
        height=402,
        device_scale_factor=3,
        is_mobile=True,
        has_touch=True,
        description="iPhone 18 Pro Landscape boundary viewport (874x402 @ 3x)",
        safe_area_override=None,
    ),
    "compact_mobile": DeviceProfile(
        id="compact_mobile",
        engine="chromium",
        width=320,
        height=568,
        device_scale_factor=2,
        is_mobile=True,
        has_touch=True,
        description="Compact mobile boundary viewport (320x568 @ 2x)",
        safe_area_override=None,
    ),
}

# Known valid ordnance kinds per PROJECT.md.
ORDNANCE_KINDS: tuple[str, ...] = ("slug", "breach", "resonance", "vortex")
VALID_PHASES: frozenset[str] = frozenset({"title", "aiming", "simulating", "victory", "defeat"})
