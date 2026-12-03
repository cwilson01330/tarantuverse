"""The offline-mode shared libs ship in two copies (Tarantuverse mobile +
Herpetoverse mobile); everything below the marker line must be byte-identical.

`routes.ts` is NOT listed: each app has its own allow-list of requests. The
matching engine it calls lives in the shared `route-engine.ts`.

To pin another shared file (Task 6 added `outbox.ts`), append its file name to
SHARED_FILES. Nothing else needs to change.
"""
from __future__ import annotations

from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]

TV_DIR = "apps/mobile/src/lib/offline"
HV_DIR = "apps/mobile-herpetoverse/src/lib/offline"
MARKER = "// ---- shared below: keep identical in both copies ----"

# One name per shared file, same name in both apps.
SHARED_FILES = ["detect.ts", "cache.ts", "copy.ts", "route-engine.ts", "state.ts", "outbox.ts"]

# Something each shared half must contain, so an emptied file can't pass.
EXPECTED_SYMBOLS = {
    "detect.ts": ["isOfflineError", "retryClass"],
    "cache.ts": ["createCacheStore", "KVStorage"],
    "copy.ts": ["formatCacheAge"],
    "route-engine.ts": ["matchRequest", "compileRules", "isAbsoluteUrl"],
    "state.ts": ["useScreenOffline", "markCached"],
    "outbox.ts": ["createOutbox", "newClientId", "retryClass"],
}


def _shared_half(rel: str) -> str:
    if not (REPO / "apps" / "mobile").exists() or not (REPO / "apps" / "mobile-herpetoverse").exists():
        pytest.skip("client sources not present (API-only checkout)")
    path = REPO / rel
    assert path.exists(), f"{rel} is missing"
    src = path.read_bytes().decode("utf-8").replace("\r\n", "\n")
    assert src.count(MARKER) == 1, f"{rel}: expected exactly one marker line {MARKER!r}"
    return src.split(MARKER, 1)[1]


@pytest.mark.parametrize("name", SHARED_FILES)
def test_both_copies_are_identical_below_the_marker(name: str):
    tv = _shared_half(f"{TV_DIR}/{name}")
    hv = _shared_half(f"{HV_DIR}/{name}")
    if tv != hv:
        a, b = tv.splitlines(), hv.splitlines()
        for i, (x, y) in enumerate(zip(a, b), start=1):
            if x != y:
                pytest.fail(
                    f"{name}: copies differ at shared line {i}:\n"
                    f"  tv: {x!r}\n  hv: {y!r}"
                )
        pytest.fail(f"{name}: copies differ in length ({len(a)} vs {len(b)} shared lines)")


@pytest.mark.parametrize("name", SHARED_FILES)
def test_shared_half_is_not_empty(name: str):
    shared = _shared_half(f"{TV_DIR}/{name}")
    for symbol in EXPECTED_SYMBOLS.get(name, []):
        assert symbol in shared, f"{name}: shared half no longer mentions {symbol}"
    assert len(shared.strip()) > 200


def test_routes_are_per_app_and_carry_no_marker():
    # routes.ts is deliberately not pinned; a marker there would imply it is.
    for d in (TV_DIR, HV_DIR):
        path = REPO / d / "routes.ts"
        if not path.parent.exists():
            pytest.skip("client sources not present (API-only checkout)")
        assert path.exists(), f"{d}/routes.ts is missing"
        src = path.read_text(encoding="utf-8")
        assert MARKER not in src
        # The engine must not drift back into a per-app copy.
        assert "from './route-engine'" in src, f"{d}/routes.ts must use the shared route-engine.ts"
        assert "function normalise" not in src, f"{d}/routes.ts carries its own matching engine again"
