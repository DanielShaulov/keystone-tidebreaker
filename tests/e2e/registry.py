"""Test decorator, metadata registry, filtering, and F1-F18 coverage validation."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from typing import TYPE_CHECKING, Callable

from .config import ALL_FEATURES, DEVICE_PROFILES, GAMEPLAY_FEATURES, TIER_MIN_COUNTS

if TYPE_CHECKING:
    from .harness import TestContext

TestFn = Callable[["TestContext"], None]


@dataclass(frozen=True, slots=True)
class TestSpec:
    """Declarative metadata for a single registered E2E test."""

    id: str
    tier: int
    features: tuple[str, ...]
    profile: str
    fn: TestFn
    isolated: bool = False
    subpath: bool = False
    description: str = ""

    @property
    def engine(self) -> str:
        return DEVICE_PROFILES[self.profile].engine


_REGISTRY: list[TestSpec] = []
_REGISTRY_BY_ID: dict[str, TestSpec] = {}


def e2e_test(
    *,
    id: str,  # noqa: A002
    tier: int,
    features: tuple[str, ...] | list[str],
    profile: str = "iphone18pro_portrait",
    isolated: bool = False,
    subpath: bool = False,
    description: str = "",
) -> Callable[[TestFn], TestFn]:
    """Register an E2E test function with tier, feature, and profile metadata."""
    if tier not in (1, 2, 3, 4):
        raise ValueError(f"Invalid tier {tier!r} for test {id!r}; expected 1..4")
    if profile not in DEVICE_PROFILES:
        raise ValueError(f"Unknown device profile {profile!r} for test {id!r}")
    feat_tuple = tuple(features)
    if not feat_tuple:
        raise ValueError(f"Test {id!r} must map to at least one feature in F1..F18")
    unknown = [f for f in feat_tuple if f not in ALL_FEATURES]
    if unknown:
        raise ValueError(f"Test {id!r} references unknown feature(s): {unknown}")

    def decorator(fn: TestFn) -> TestFn:
        if id in _REGISTRY_BY_ID:
            raise ValueError(f"Duplicate E2E test ID registered: {id!r}")
        doc_first = fn.__doc__.strip().splitlines()[0] if (fn.__doc__ and fn.__doc__.strip()) else ""
        spec = TestSpec(
            id=id,
            tier=tier,
            features=feat_tuple,
            profile=profile,
            fn=fn,
            isolated=isolated,
            subpath=subpath,
            description=description or doc_first,
        )
        _REGISTRY.append(spec)
        _REGISTRY_BY_ID[id] = spec
        return fn

    return decorator


def load_all_tiers() -> None:
    """Import all four tier modules so every @e2e_test decorator registers."""
    from . import tier1_features, tier2_boundaries, tier3_pairwise, tier4_scenarios  # noqa: F401


def get_all_tests() -> list[TestSpec]:
    load_all_tiers()
    return list(_REGISTRY)


def get_tests(
    *,
    tier: str | int = "all",
    engine: str = "all",
    filter_pattern: str | None = None,
) -> list[TestSpec]:
    """Return matching tests ordered by (tier, engine, profile, subpath, id) for optimal pooling."""
    load_all_tiers()
    selected: list[TestSpec] = []
    tier_int: int | None = None if str(tier) == "all" else int(tier)
    pat = filter_pattern.lower() if filter_pattern else None

    for spec in _REGISTRY:
        if tier_int is not None and spec.tier != tier_int:
            continue
        if engine != "all" and spec.engine != engine:
            continue
        if pat is not None:
            haystack = f"{spec.id} {spec.description} {' '.join(spec.features)} {spec.profile}".lower()
            if pat not in haystack:
                continue
        selected.append(spec)

    # Order for minimal browser/context switching while preserving tier progression.
    selected.sort(key=lambda s: (s.tier, s.engine, s.profile, int(s.subpath), s.id))
    return selected


def compute_coverage_summary() -> dict[str, object]:
    """Compute tier counts and F1-F18 coverage breakdown."""
    load_all_tiers()
    tier_counts: dict[int, int] = {1: 0, 2: 0, 3: 0, 4: 0}
    feature_tiers: dict[str, dict[int, int]] = {f: {1: 0, 2: 0, 3: 0, 4: 0} for f in ALL_FEATURES}
    engine_counts: dict[str, int] = defaultdict(int)

    for spec in _REGISTRY:
        tier_counts[spec.tier] += 1
        engine_counts[spec.engine] += 1
        for f in spec.features:
            feature_tiers[f][spec.tier] += 1

    return {
        "total": len(_REGISTRY),
        "tier_counts": tier_counts,
        "engine_counts": dict(engine_counts),
        "feature_tiers": feature_tiers,
    }


def validate_coverage() -> dict[str, object]:
    """Strictly validate zero duplicates, minimum tier counts, valid profiles, and 100% F1-F18 coverage."""
    load_all_tiers()
    summary = compute_coverage_summary()
    errors: list[str] = []

    seen: set[str] = set()
    for spec in _REGISTRY:
        if spec.id in seen:
            errors.append(f"Duplicate test ID: {spec.id}")
        seen.add(spec.id)
        if spec.profile not in DEVICE_PROFILES:
            errors.append(f"Invalid profile {spec.profile!r} on {spec.id}")

    tier_counts = summary["tier_counts"]
    assert isinstance(tier_counts, dict)
    for t, minimum in TIER_MIN_COUNTS.items():
        actual = int(tier_counts.get(t, 0))
        if actual < minimum:
            errors.append(f"Tier {t} count {actual} < required minimum {minimum}")

    feature_tiers = summary["feature_tiers"]
    assert isinstance(feature_tiers, dict)
    for feat in ALL_FEATURES:
        counts = feature_tiers[feat]
        total_feat = sum(counts.values())
        if total_feat == 0:
            errors.append(f"Feature {feat} has zero test coverage!")
    for feat in GAMEPLAY_FEATURES:
        counts = feature_tiers[feat]
        for t in (1, 2, 3, 4):
            if counts[t] == 0:
                errors.append(f"Gameplay feature {feat} missing Tier {t} coverage!")

    if errors:
        raise AssertionError("Registry coverage validation failed:\n  - " + "\n  - ".join(errors))
    return summary
