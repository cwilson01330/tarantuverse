"""The system note a reminder button writes on a feeding ("Logged from
reminder", `REMINDER_NOTE` in app/routers/feedings.py) is hidden by the
clients. Each of the four note helpers carries its own copy of the string, so
they must all match the API's constant: if the API string changes, the note
would start showing in history rows and Notes cards.

Reads the TypeScript sources; skips when they are not present (API-only checkout).
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest

from app.routers.feedings import REMINDER_NOTE

REPO = Path(__file__).resolve().parents[3]

HELPERS = [
    "apps/mobile/src/lib/log-notes.ts",
    "apps/mobile-herpetoverse/src/lib/log-notes.ts",
    "apps/web/src/lib/logNotes.ts",
    "apps/web-herpetoverse/src/lib/logNotes.ts",
]

CONST = re.compile(r"""const\s+REMINDER_NOTE\s*=\s*(['"])(.*?)\1""")


@pytest.mark.parametrize("rel", HELPERS)
def test_note_helper_hides_the_api_reminder_note(rel: str):
    if not (REPO / "apps" / "mobile").exists() or not (REPO / "apps" / "web").exists():
        pytest.skip("client sources not present (API-only checkout)")
    path = REPO / rel
    assert path.exists(), f"{rel} is missing"
    src = path.read_text(encoding="utf-8")
    found = CONST.findall(src)
    assert len(found) == 1, f"{rel}: expected one `const REMINDER_NOTE = '...'`"
    assert found[0][1] == REMINDER_NOTE, (
        f"{rel}: REMINDER_NOTE is {found[0][1]!r}, the API writes {REMINDER_NOTE!r}"
    )
    # The constant must still be used to hide the note, not just declared.
    assert src.count("REMINDER_NOTE") >= 2, f"{rel}: REMINDER_NOTE is declared but never used"
