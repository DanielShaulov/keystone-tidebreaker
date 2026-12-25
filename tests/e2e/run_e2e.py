#!/usr/bin/env python3
"""KEYSTONE: TIDEBREAKER — Opaque-Box 4-Tier Playwright E2E Runner CLI."""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

# Support direct execution (`python3 tests/e2e/run_e2e.py`) without PYTHONPATH hacks.
_THIS_DIR = Path(__file__).resolve().parent
_PARENT_DIR = _THIS_DIR.parent
if str(_PARENT_DIR) not in sys.path:
    sys.path.insert(0, str(_PARENT_DIR))

from e2e.config import ALL_FEATURES, DEFAULT_DIST_DIR  # noqa: E402
from e2e.harness import BrowserPool  # noqa: E402
from e2e.registry import compute_coverage_summary, get_tests, validate_coverage  # noqa: E402
from e2e.self_check import run_self_check  # noqa: E402
from e2e.server import DualMountServer  # noqa: E402


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="run_e2e.py",
        description="KEYSTONE: TIDEBREAKER — Opaque-Box 4-Tier E2E Test Suite (Chromium SwiftShader + WebKit Safari 27.2)",
    )
    parser.add_argument(
        "--tier",
        choices=("1", "2", "3", "4", "all"),
        default="all",
        help="Run a specific tier (1..4) or all tiers (default: all)",
    )
    parser.add_argument(
        "--dist",
        type=Path,
        default=DEFAULT_DIST_DIR,
        help=f"Path to built Vite dist/ directory (default: {DEFAULT_DIST_DIR})",
    )
    parser.add_argument(
        "--url",
        type=str,
        default=None,
        help="Run against a live hosted URL (e.g. https://danielshaulov.github.io/keystone-tidebreaker/) instead of local server",
    )
    parser.add_argument(
        "--self-check",
        action="store_true",
        help="Run 5-phase self-verification (AST, coverage, server, Pillow visual tests, live dual-engine Playwright fixture)",
    )
    parser.add_argument(
        "--screenshots-dir",
        type=Path,
        default=None,
        help="Optional directory to save labeled Tier 4 & failure diagnostic PNGs",
    )
    parser.add_argument(
        "--json-report",
        type=Path,
        default=None,
        help="Optional path to write machine-readable JSON results summary",
    )
    parser.add_argument(
        "--engine",
        choices=("all", "chromium", "webkit"),
        default="all",
        help="Filter tests by browser engine (default: all)",
    )
    parser.add_argument(
        "--filter",
        dest="filter_pattern",
        type=str,
        default=None,
        help="Case-insensitive substring filter on test ID, feature, profile, or description",
    )
    parser.add_argument(
        "--fail-fast",
        action="store_true",
        help="Stop immediately after the first failing test",
    )
    parser.add_argument(
        "--list",
        dest="list_only",
        action="store_true",
        help="List selected tests, tier counts, and F1-F18 coverage summary without executing",
    )
    return parser.parse_args(argv)


def _print_list(tests: list[Any]) -> int:
    summary = compute_coverage_summary()
    print(f"Selected tests: {len(tests)} (Suite total: {summary['total']})")
    print(f"Tier totals: {summary['tier_counts']} | Engine totals: {summary['engine_counts']}")
    print("")
    for spec in tests:
        flags = []
        if spec.isolated:
            flags.append("isolated")
        if spec.subpath:
            flags.append("subpath")
        flag_str = f" [{','.join(flags)}]" if flags else ""
        print(
            f"  T{spec.tier}  {spec.id:<30}  {spec.profile:<23}  ({','.join(spec.features)}){flag_str}"
        )
    print("\nFeature Coverage (F1-F18):")
    ft = summary["feature_tiers"]
    assert isinstance(ft, dict)
    for feat in ALL_FEATURES:
        c = ft[feat]
        print(f"  {feat:<3}: T1={c[1]:<2} T2={c[2]:<2} T3={c[3]:<2} T4={c[4]:<2} (total={sum(c.values())})")
    return 0


def _write_json_report(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)

    if args.self_check:
        return run_self_check()

    # Always ensure suite registry integrity before running or listing.
    coverage = validate_coverage()
    tests = get_tests(tier=args.tier, engine=args.engine, filter_pattern=args.filter_pattern)

    if args.list_only:
        return _print_list(tests)

    if not tests:
        print("ERROR: Zero tests matched the requested filters.", file=sys.stderr)
        return 2

    pw_ver = importlib.metadata.version("playwright")
    print(
        f"=== KEYSTONE: TIDEBREAKER E2E Runner (Playwright {pw_ver}) | "
        f"tier={args.tier} engine={args.engine} selected={len(tests)} ==="
    )

    server: DualMountServer | None = None
    external_url: str | None = args.url.strip() if args.url else None

    if external_url is None:
        if not args.dist.is_dir():
            print(
                f"ERROR: Built dist directory not found: {args.dist}\n"
                "Build the app first (pnpm build) or pass --dist <path> / --url <live_url> / --self-check.",
                file=sys.stderr,
            )
            return 2
        server = DualMountServer(args.dist).start()
        root_url = server.root_url
        subpath_url = server.subpath_url
        target_label = f"{root_url} (subpath: {subpath_url})"
    else:
        root_url = external_url
        subpath_url = external_url
        target_label = external_url

    print(f"Target: {target_label}")

    started_at = time.monotonic()
    results: list[dict[str, Any]] = []
    passed = 0
    failed = 0

    try:
        with BrowserPool(
            root_url=root_url,
            subpath_url=subpath_url,
            external_url=external_url,
            server=server,
            screenshots_dir=args.screenshots_dir,
        ) as pool:
            for idx, spec in enumerate(tests, start=1):
                res = pool.run_test(spec)
                results.append(res)
                if res["status"] == "passed":
                    passed += 1
                    print(
                        f"[{idx:03d}/{len(tests):03d}] PASS  T{spec.tier}  {spec.id:<30} "
                        f"({spec.profile}, {res['duration_ms']:.0f}ms)"
                    )
                else:
                    failed += 1
                    print(
                        f"[{idx:03d}/{len(tests):03d}] FAIL  T{spec.tier}  {spec.id:<30} "
                        f"({spec.profile}, {res['duration_ms']:.0f}ms)\n    -> {res['error']}"
                    )
                    if args.fail_fast:
                        break
    finally:
        if server is not None:
            server.stop()

    duration_sec = round(time.monotonic() - started_at, 2)
    skipped = len(tests) - len(results)

    # Tier breakdown for executed tests
    executed_tiers: dict[str, dict[str, int]] = {}
    for t in (1, 2, 3, 4):
        t_res = [r for r in results if r["tier"] == t]
        if t_res:
            executed_tiers[f"tier_{t}"] = {
                "total": len(t_res),
                "passed": sum(1 for r in t_res if r["status"] == "passed"),
                "failed": sum(1 for r in t_res if r["status"] == "failed"),
            }

    print("\n=== E2E SUMMARY ===")
    print(f"Duration: {duration_sec:.2f}s | Passed: {passed}/{len(tests)} | Failed: {failed} | Skipped: {skipped}")
    print(f"Tier breakdown: {executed_tiers}")
    print(f"Suite F1-F18 coverage validated: total_registered={coverage['total']} tier_counts={coverage['tier_counts']}")

    if args.json_report is not None:
        report_payload = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "target_url": target_label,
            "duration_sec": duration_sec,
            "summary": {
                "total": len(tests),
                "passed": passed,
                "failed": failed,
                "skipped": skipped,
            },
            "tier_counts": executed_tiers,
            "feature_coverage": coverage["feature_tiers"],
            "results": results,
        }
        _write_json_report(args.json_report, report_payload)
        print(f"JSON report written to: {args.json_report}")

    return 0 if (failed == 0 and passed == len(tests)) else 1


if __name__ == "__main__":
    raise SystemExit(main())
