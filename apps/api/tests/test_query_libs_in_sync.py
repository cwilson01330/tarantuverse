"""The TanStack Query libs (ADR-022) ship in two copies (Tarantuverse mobile +
Herpetoverse mobile); everything below the marker line must be byte-identical.

`client.ts` is NOT pinned: it differs per app (which query keys are persisted).
"""
from __future__ import annotations

from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]

TV_DIR = "apps/mobile/src/lib/query"
HV_DIR = "apps/mobile-herpetoverse/src/lib/query"
MARKER = "// ---- shared below: keep identical in both copies ----"

SHARED_FILES = ["persist.ts", "screen-state.ts", "api-query.ts", "useApiQueryScreen.ts"]

# Something each shared half must contain, so an emptied file can't pass.
EXPECTED_SYMBOLS = {
    "persist.ts": ["createAccountPersister", "prepareForStorage", "bumpClearGeneration", "RQ_CACHE_KEY"],
    "screen-state.ts": ["queryScreenState", "OfflineCopyError", "isOfflineQueryError"],
    "api-query.ts": ["apiQueryKey", "apiQueryOptions"],
    "useApiQueryScreen.ts": ["useApiQueryScreen", "queryScreenState"],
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
                pytest.fail(f"{name}: copies differ at shared line {i}:\n  tv: {x!r}\n  hv: {y!r}")
        pytest.fail(f"{name}: copies differ in length ({len(a)} vs {len(b)} shared lines)")


@pytest.mark.parametrize("name", SHARED_FILES)
def test_shared_half_is_not_empty(name: str):
    tv = _shared_half(f"{TV_DIR}/{name}")
    for symbol in EXPECTED_SYMBOLS[name]:
        assert symbol in tv, f"{name}: shared half no longer mentions {symbol}"


def test_client_is_per_app_and_carries_no_marker():
    for d in (TV_DIR, HV_DIR):
        path = REPO / d / "client.ts"
        if not path.exists():
            pytest.skip("client sources not present (API-only checkout)")
        assert MARKER not in path.read_text(encoding="utf-8")
