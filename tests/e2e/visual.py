"""Pillow 13.0.0 compliant visual analysis, frame-diff, and HUD layout auditing.

Strictly avoids deprecated Image.getdata(); uses tobytes(), ImageStat.Stat,
ImageChops.difference, ImageFilter.FIND_EDGES, and Image.Resampling.BILINEAR.
"""

from __future__ import annotations

import io
import math
from dataclasses import dataclass, field
from typing import Any

from PIL import Image, ImageChops, ImageFilter, ImageStat

from .config import (
    EDGE_SWIPE_MARGIN_MIN,
    MAX_CENTRAL_STAGE_OCCLUSION,
    MAX_SIBLING_OVERLAP_PX2,
    MIN_FALLBACK_BOTTOM_INSET,
    MIN_FALLBACK_TOP_INSET,
)

# Normalized ROI presets (x0, y0, x1, y1) that exclude HUD bars to prevent false diffs.
ROI_STAGE: tuple[float, float, float, float] = (0.05, 0.14, 0.95, 0.84)
ROI_OCEAN: tuple[float, float, float, float] = (0.05, 0.64, 0.95, 0.86)
ROI_ARCH: tuple[float, float, float, float] = (0.12, 0.18, 0.88, 0.58)


@dataclass(slots=True)
class VisualCheckResult:
    """Structured result emitted by every visual & HUD audit check."""

    passed: bool
    metrics: dict[str, float] = field(default_factory=dict)
    reason: str = ""

    def assert_passed(self, context: str = "") -> VisualCheckResult:
        if not self.passed:
            prefix = f"{context}: " if context else ""
            raise AssertionError(f"{prefix}{self.reason} | metrics={self.metrics}")
        return self


def _load_rgb(img_or_bytes: bytes | Image.Image) -> Image.Image:
    if isinstance(img_or_bytes, bytes):
        with Image.open(io.BytesIO(img_or_bytes)) as opened:
            return opened.convert("RGB")
    if isinstance(img_or_bytes, Image.Image):
        return img_or_bytes.convert("RGB")
    raise TypeError(f"Expected bytes or PIL.Image.Image, got {type(img_or_bytes).__name__}")


def _downsample(img: Image.Image, max_width: int) -> Image.Image:
    w, h = img.size
    if w <= max_width or w == 0 or h == 0:
        return img
    new_h = max(1, int(round(h * (max_width / float(w)))))
    return img.resize((max_width, new_h), Image.Resampling.BILINEAR)


def _crop_norm(img: Image.Image, roi: tuple[float, float, float, float]) -> Image.Image:
    w, h = img.size
    x0 = max(0, min(w - 1, int(round(roi[0] * w))))
    y0 = max(0, min(h - 1, int(round(roi[1] * h))))
    x1 = max(x0 + 1, min(w, int(round(roi[2] * w))))
    y1 = max(y0 + 1, min(h, int(round(roi[3] * h))))
    return img.crop((x0, y0, x1, y1))


def check_non_blank(
    img_or_bytes: bytes | Image.Image,
    *,
    roi: tuple[float, float, float, float] | None = None,
    min_lum_std: float = 10.0,
    min_buckets: int = 16,
    min_mean: float = 12.0,
    max_mean: float = 245.0,
) -> VisualCheckResult:
    """Reject blank black, solid clear-color, blown-out white, or flat error frames."""
    rgb = _load_rgb(img_or_bytes)
    if roi is not None:
        rgb = _crop_norm(rgb, roi)
    gray = rgb.convert("L")
    stat = ImageStat.Stat(gray)
    lum_mean = float(stat.mean[0])
    lum_std = float(stat.stddev[0])
    extrema = gray.getextrema()
    lum_min = float(extrema[0])
    lum_max = float(extrema[1])

    small = _downsample(rgb, max_width=160)
    raw = small.tobytes()
    buckets: set[tuple[int, int, int]] = set()
    for i in range(0, len(raw), 3):
        buckets.add((raw[i] >> 4, raw[i + 1] >> 4, raw[i + 2] >> 4))
    unique_buckets = float(len(buckets))

    reasons: list[str] = []
    if lum_std < min_lum_std:
        reasons.append(f"lum_std={lum_std:.2f} < {min_lum_std}")
    if unique_buckets < min_buckets:
        reasons.append(f"unique_buckets={int(unique_buckets)} < {min_buckets}")
    if not (min_mean <= lum_mean <= max_mean):
        reasons.append(f"lum_mean={lum_mean:.2f} outside [{min_mean}, {max_mean}]")

    passed = len(reasons) == 0
    return VisualCheckResult(
        passed=passed,
        metrics={
            "lum_mean": round(lum_mean, 3),
            "lum_std": round(lum_std, 3),
            "lum_min": lum_min,
            "lum_max": lum_max,
            "unique_buckets": unique_buckets,
            "width": float(rgb.size[0]),
            "height": float(rgb.size[1]),
        },
        reason="ok" if passed else "; ".join(reasons),
    )


def check_ocean_band(
    img_or_bytes: bytes | Image.Image,
    *,
    mood: str = "any",
    min_aquatic_frac: float = 0.22,
    min_band_std: float = 4.0,
) -> VisualCheckResult:
    """Verify lower viewport renders an animated emerald/teal/coastal ocean band.

    Supports all 4 lighting moods (golden, emerald_noon, amber_dusk, storm_break)
    while rejecting black voids, flat gray clears, magenta shader errors, or red/brown fills.
    """
    rgb = _load_rgb(img_or_bytes)
    w, h = rgb.size
    if h > w:
        band_roi = (0.05, 0.64, 0.95, 0.88)
    else:
        band_roi = (0.05, 0.62, 0.95, 0.90)

    crop_rgb = _downsample(_crop_norm(rgb, band_roi), max_width=200)
    crop_l = crop_rgb.convert("L")
    band_std = float(ImageStat.Stat(crop_l).stddev[0])
    crop_hsv = crop_rgb.convert("HSV")

    rgb_bytes = crop_rgb.tobytes()
    hsv_bytes = crop_hsv.tobytes()
    total_pixels = max(1, len(rgb_bytes) // 3)

    aquatic_count = 0
    emerald_core_count = 0

    for i in range(0, len(rgb_bytes), 3):
        r = rgb_bytes[i]
        g = rgb_bytes[i + 1]
        b = rgb_bytes[i + 2]
        h_val = hsv_bytes[i]
        s_val = hsv_bytes[i + 1]
        v_val = hsv_bytes[i + 2]

        if 85 <= h_val <= 175 and s_val >= 22 and v_val >= 20:
            if g >= r * 0.85 or b >= r * 0.85:
                aquatic_count += 1
                if 95 <= h_val <= 160 and s_val >= 32 and v_val >= 32:
                    emerald_core_count += 1

    aquatic_frac = aquatic_count / float(total_pixels)
    emerald_core_frac = emerald_core_count / float(total_pixels)

    reasons: list[str] = []
    if aquatic_frac < min_aquatic_frac:
        reasons.append(f"ocean_aquatic_frac={aquatic_frac:.3f} < {min_aquatic_frac}")
    if band_std < min_band_std:
        reasons.append(f"ocean_band_std={band_std:.2f} < {min_band_std}")
    if mood == "sunlit_emerald" and emerald_core_frac < 0.16:
        reasons.append(f"emerald_core_frac={emerald_core_frac:.3f} < 0.16")

    passed = len(reasons) == 0
    return VisualCheckResult(
        passed=passed,
        metrics={
            "aquatic_frac": round(aquatic_frac, 4),
            "emerald_core_frac": round(emerald_core_frac, 4),
            "band_std": round(band_std, 3),
        },
        reason="ok" if passed else "; ".join(reasons),
    )


def check_scene_composition(
    img_or_bytes: bytes | Image.Image,
    *,
    min_arch_edge: float = 3.5,
    min_arch_std: float = 12.0,
    min_sky_ocean_delta: float = 18.0,
) -> VisualCheckResult:
    """Verify sky top, architectural edge/contrast mid-ground, and distinct ocean bottom."""
    rgb = _load_rgb(img_or_bytes)
    sky = _crop_norm(rgb, (0.08, 0.10, 0.92, 0.26))
    arch = _crop_norm(rgb, (0.15, 0.28, 0.85, 0.64))
    ocean = _crop_norm(rgb, (0.05, 0.64, 0.95, 0.88))

    arch_gray = arch.convert("L")
    arch_std = float(ImageStat.Stat(arch_gray).stddev[0])
    arch_edge = float(ImageStat.Stat(arch_gray.filter(ImageFilter.FIND_EDGES)).mean[0])

    sky_rgb = ImageStat.Stat(sky).mean
    ocean_rgb = ImageStat.Stat(ocean).mean
    sky_ocean_delta = math.sqrt(
        sum((float(s) - float(o)) ** 2 for s, o in zip(sky_rgb, ocean_rgb))
    )

    reasons: list[str] = []
    if arch_edge < min_arch_edge:
        reasons.append(f"arch_edge={arch_edge:.2f} < {min_arch_edge}")
    if arch_std < min_arch_std:
        reasons.append(f"arch_std={arch_std:.2f} < {min_arch_std}")
    if sky_ocean_delta < min_sky_ocean_delta:
        reasons.append(f"sky_ocean_delta={sky_ocean_delta:.2f} < {min_sky_ocean_delta}")

    passed = len(reasons) == 0
    return VisualCheckResult(
        passed=passed,
        metrics={
            "arch_edge": round(arch_edge, 3),
            "arch_std": round(arch_std, 3),
            "sky_ocean_delta": round(sky_ocean_delta, 3),
        },
        reason="ok" if passed else "; ".join(reasons),
    )


def compute_frame_diff(
    before: bytes | Image.Image,
    after: bytes | Image.Image,
    *,
    roi: tuple[float, float, float, float] | None = None,
    pixel_thresh: int = 12,
) -> VisualCheckResult:
    """Compute RMS and changed-pixel fraction between two frames (normalizing dimensions)."""
    img_a = _load_rgb(before)
    img_b = _load_rgb(after)
    if img_b.size != img_a.size:
        img_b = img_b.resize(img_a.size, Image.Resampling.BILINEAR)

    if roi is not None:
        img_a = _crop_norm(img_a, roi)
        img_b = _crop_norm(img_b, roi)

    diff = ImageChops.difference(img_a, img_b)
    rms_channels = ImageStat.Stat(diff).rms
    rms = math.sqrt(sum(float(c) * float(c) for c in rms_channels) / 3.0)

    raw = diff.tobytes()
    total_pixels = max(1, len(raw) // 3)
    changed = 0
    for i in range(0, len(raw), 3):
        if raw[i] >= pixel_thresh or raw[i + 1] >= pixel_thresh or raw[i + 2] >= pixel_thresh:
            changed += 1
    changed_fraction = changed / float(total_pixels)

    return VisualCheckResult(
        passed=True,
        metrics={
            "rms": round(rms, 4),
            "changed_fraction": round(changed_fraction, 5),
            "pixel_thresh": float(pixel_thresh),
        },
        reason="ok",
    )


def _rect_contains(outer: dict[str, Any], inner: dict[str, Any], tol: float = 1.5) -> bool:
    return (
        float(outer["left"]) <= float(inner["left"]) + tol
        and float(outer["top"]) <= float(inner["top"]) + tol
        and float(outer["right"]) >= float(inner["right"]) - tol
        and float(outer["bottom"]) >= float(inner["bottom"]) - tol
    )


def _intersection_area(a: dict[str, Any], b: dict[str, Any]) -> float:
    ix0 = max(float(a["left"]), float(b["left"]))
    iy0 = max(float(a["top"]), float(b["top"]))
    ix1 = min(float(a["right"]), float(b["right"]))
    iy1 = min(float(a["bottom"]), float(b["bottom"]))
    if ix1 <= ix0 or iy1 <= iy0:
        return 0.0
    return (ix1 - ix0) * (iy1 - iy0)


def audit_hud_layout(
    elements: list[dict[str, Any]],
    viewport_w: float,
    viewport_h: float,
    *,
    is_portrait_mobile: bool = True,
    css_has_safe_area: bool = True,
    safe_area_override: tuple[int, int] | None = None,
    expect_central_clear: bool = True,
    min_elements: int = 1,
) -> VisualCheckResult:
    """Audit visible HUD elements for containment, safe-area clearance, edge-swipe inset,
    zero sibling overlap, and unobstructed central stage window."""
    reasons: list[str] = []

    if is_portrait_mobile and not css_has_safe_area:
        reasons.append("CSS missing env(safe-area-inset-top/bottom) or viewport-fit=cover")

    # Filter out full-screen container backdrops (>60% viewport area).
    vp_area = max(1.0, float(viewport_w) * float(viewport_h))
    hud_items: list[dict[str, Any]] = []
    for el in elements:
        w = float(el.get("width", float(el["right"]) - float(el["left"])))
        h = float(el.get("height", float(el["bottom"]) - float(el["top"])))
        if w <= 4.0 or h <= 4.0:
            continue
        if (w * h) > 0.60 * vp_area:
            continue
        hud_items.append(el)

    if len(hud_items) < min_elements:
        reasons.append(f"Too few visible HUD elements ({len(hud_items)} < {min_elements})")

    min_top_req = (
        float(safe_area_override[0] - 2)
        if (is_portrait_mobile and safe_area_override is not None)
        else MIN_FALLBACK_TOP_INSET
    )
    min_bottom_req = (
        float(safe_area_override[1] - 2)
        if (is_portrait_mobile and safe_area_override is not None)
        else MIN_FALLBACK_BOTTOM_INSET
    )
    edge_margin_req = EDGE_SWIPE_MARGIN_MIN if (is_portrait_mobile and viewport_w >= 360) else 6.0

    max_overlap = 0.0
    oob_count = 0
    edge_violations = 0
    safe_violations = 0

    for el in hud_items:
        left = float(el["left"])
        top = float(el["top"])
        right = float(el["right"])
        bottom = float(el["bottom"])
        label = str(el.get("label") or el.get("tag") or "el")
        is_interactive = bool(el.get("interactive", True))

        # 1. Viewport containment.
        if left < -1.0 or top < -1.0 or right > viewport_w + 1.0 or bottom > viewport_h + 1.0:
            oob_count += 1
            reasons.append(
                f"OOB {label!r}: [{left:.1f},{top:.1f},{right:.1f},{bottom:.1f}] vs {viewport_w}x{viewport_h}"
            )

        # 2. Safe-area top/bottom clearance.
        if is_portrait_mobile:
            if top < viewport_h * 0.25 and top < min_top_req:
                safe_violations += 1
                reasons.append(f"Top safe-area violation on {label!r}: top={top:.1f} < {min_top_req:.1f}")
            if bottom > viewport_h * 0.70 and (viewport_h - bottom) < min_bottom_req:
                safe_violations += 1
                reasons.append(
                    f"Bottom safe-area violation on {label!r}: bottom_gap={viewport_h - bottom:.1f} < {min_bottom_req:.1f}"
                )

            # 3. Horizontal edge-swipe inset on primary bottom/action touch controls.
            if is_interactive and bottom > viewport_h * 0.55:
                if left < edge_margin_req or (viewport_w - right) < edge_margin_req:
                    edge_violations += 1
                    reasons.append(
                        f"Edge-swipe margin violation on {label!r}: left={left:.1f}, "
                        f"right_gap={viewport_w - right:.1f} (min {edge_margin_req:.1f})"
                    )

    # 4. Zero sibling overlap among distinct non-nested HUD elements.
    overlap_pairs = 0
    for i in range(len(hud_items)):
        for j in range(i + 1, len(hud_items)):
            a = hud_items[i]
            b = hud_items[j]
            if _rect_contains(a, b) or _rect_contains(b, a):
                continue
            area = _intersection_area(a, b)
            if area > max_overlap:
                max_overlap = area
            if area > MAX_SIBLING_OVERLAP_PX2:
                overlap_pairs += 1
                reasons.append(
                    f"Sibling overlap ({area:.1f}px^2) between "
                    f"{a.get('label', 'a')!r} and {b.get('label', 'b')!r}"
                )

    # 5. Unobstructed central viewing window (when not showing a modal/title overlay).
    stage_box = {
        "left": 0.10 * viewport_w,
        "top": 0.16 * viewport_h,
        "right": 0.90 * viewport_w,
        "bottom": 0.72 * viewport_h,
    }
    stage_area = max(1.0, (stage_box["right"] - stage_box["left"]) * (stage_box["bottom"] - stage_box["top"]))
    covered_area = 0.0
    for el in hud_items:
        covered_area += _intersection_area(el, stage_box)
    # Clamp union upper bound by sum of individual intersections (conservative).
    occlusion_ratio = min(1.0, covered_area / stage_area)
    if expect_central_clear and occlusion_ratio > MAX_CENTRAL_STAGE_OCCLUSION:
        reasons.append(
            f"Central stage occlusion={occlusion_ratio:.3f} > {MAX_CENTRAL_STAGE_OCCLUSION:.2f}"
        )

    passed = len(reasons) == 0
    return VisualCheckResult(
        passed=passed,
        metrics={
            "hud_element_count": float(len(hud_items)),
            "oob_count": float(oob_count),
            "safe_violations": float(safe_violations),
            "edge_violations": float(edge_violations),
            "overlap_pairs": float(overlap_pairs),
            "max_overlap_px2": round(max_overlap, 2),
            "central_occlusion": round(occlusion_ratio, 4),
        },
        reason="ok" if passed else "; ".join(reasons[:8]),
    )
