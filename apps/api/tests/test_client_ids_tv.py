"""Offline mode Task 1: an optional phone-made `client_id` on Tarantuverse
feeding + molt creates, so a retry after a timeout leaves ONE row.

Spec: docs/superpowers/specs/2026-12-01-offline-mode-design.md section 6.

* same client_id + same animal -> the first row back, HTTP 200, same response
  model, nothing re-run (instar count, premolt pause, activity feed);
* same client_id on another animal -> 409 `client_id_conflict`;
* no client_id -> exactly today's behaviour (201, a new row each time);
* a stranger is stopped by the route's loader (404) before any lookup;
* a concurrent duplicate is settled by the unique partial index.
"""
import uuid
from datetime import date, datetime, timezone
from unittest.mock import patch

import pytest

from app.models.activity_feed import ActivityFeed
from app.models.feeding_log import FeedingLog
from app.models.invert import Invert
from app.models.molt_log import MoltLog
from app.models.user import User
from app.utils import client_ids
from app.utils.auth import create_access_token

pytestmark = pytest.mark.requires_postgres

CONFLICT = {"detail": "This entry was already saved for a different animal.", "code": "client_id_conflict"}


def mk_user(db, tag="cid"):
    u = User(
        id=uuid.uuid4(),
        email=f"{tag}-{uuid.uuid4().hex[:8]}@test.local",
        username=f"{tag}_{uuid.uuid4().hex[:8]}",
        is_active=True,
        is_verified=True,
    )
    db.add(u)
    db.commit()
    return u


def hdr(user):
    return {"Authorization": f"Bearer {create_access_token(data={'sub': str(user.id)})}"}


def mk_animal(client, user, name="Rosie", **extra):
    body = {"taxon": "tarantula", "name": name, **extra}
    r = client.post("/api/v1/inverts/", json=body, headers=hdr(user))
    assert r.status_code == 201, r.text
    return r.json()["id"]


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def feeding_body(cid=None, **extra):
    body = {"fed_at": now_iso(), "food_type": "cricket", "accepted": True, **extra}
    if cid is not None:
        body["client_id"] = str(cid)
    return body


def molt_body(cid=None, **extra):
    body = {"molted_at": now_iso(), **extra}
    if cid is not None:
        body["client_id"] = str(cid)
    return body


@pytest.fixture()
def owner(db_session):
    return mk_user(db_session)


def n_feedings(db, cid):
    return db.query(FeedingLog).filter(FeedingLog.client_id == cid).count()


# ── feedings: every route the app calls ─────────────────────────────────────

FEEDING_ROUTES = [
    ("/api/v1/inverts/{id}/feedings", "tarantula"),
    ("/api/v1/tarantulas/{id}/feedings", "tarantula"),
    ("/api/v1/scorpions/{id}/feedings", "scorpion"),
    ("/api/v1/centipedes/{id}/feedings", "centipede"),
    ("/api/v1/whip-spiders/{id}/feedings", "whip_spider"),
]


@pytest.mark.parametrize("route,taxon", FEEDING_ROUTES)
def test_client_id_replay_returns_first_row(client, db_session, owner, route, taxon):
    aid = mk_animal(client, owner, taxon=taxon)
    cid = uuid.uuid4()
    url = route.format(id=aid)
    r1 = client.post(url, json=feeding_body(cid), headers=hdr(owner))
    assert r1.status_code == 201, r1.text
    r2 = client.post(url, json=feeding_body(cid), headers=hdr(owner))
    assert r2.status_code == 200, r2.text
    assert r2.json()["id"] == r1.json()["id"]
    assert set(r2.json()) == set(r1.json())  # same response model
    assert n_feedings(db_session, cid) == 1


def test_replay_other_animal_409(client, db_session, owner):
    a = mk_animal(client, owner, name="A")
    b = mk_animal(client, owner, name="B")
    cid = uuid.uuid4()
    assert client.post(f"/api/v1/inverts/{a}/feedings", json=feeding_body(cid), headers=hdr(owner)).status_code == 201
    r = client.post(f"/api/v1/inverts/{b}/feedings", json=feeding_body(cid), headers=hdr(owner))
    assert r.status_code == 409
    assert r.json() == CONFLICT
    assert n_feedings(db_session, cid) == 1
    # and for molts
    mcid = uuid.uuid4()
    assert client.post(f"/api/v1/inverts/{a}/molts", json=molt_body(mcid), headers=hdr(owner)).status_code == 201
    r = client.post(f"/api/v1/inverts/{b}/molts", json=molt_body(mcid), headers=hdr(owner))
    assert r.status_code == 409 and r.json() == CONFLICT


def test_no_client_id_unchanged(client, db_session, owner):
    aid = mk_animal(client, owner)
    for _ in range(2):
        r = client.post(f"/api/v1/inverts/{aid}/feedings", json=feeding_body(), headers=hdr(owner))
        assert r.status_code == 201
    assert db_session.query(FeedingLog).filter(FeedingLog.invert_id == uuid.UUID(aid)).count() == 2
    for _ in range(2):
        r = client.post(f"/api/v1/inverts/{aid}/molts", json=molt_body(), headers=hdr(owner))
        assert r.status_code == 201
    assert db_session.query(MoltLog).filter(MoltLog.invert_id == uuid.UUID(aid)).count() == 2


def test_replay_stranger_404(client, db_session, owner):
    aid = mk_animal(client, owner)
    cid = uuid.uuid4()
    assert client.post(f"/api/v1/inverts/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner)).status_code == 201
    stranger = mk_user(db_session, "stranger")
    r = client.post(f"/api/v1/inverts/{aid}/feedings", json=feeding_body(cid), headers=hdr(stranger))
    assert r.status_code == 404
    r = client.post(f"/api/v1/tarantulas/{aid}/feedings", json=feeding_body(cid), headers=hdr(stranger))
    assert r.status_code == 404
    assert n_feedings(db_session, cid) == 1


def test_replay_does_not_rerun_side_effects(client, db_session, owner):
    """A replayed create runs nothing again: not the accepted-meal pause end,
    not the activity-feed entry, not the molt's premolt-pause end."""
    uid = owner.id

    def n_activity(action):
        return db_session.query(ActivityFeed).filter(
            ActivityFeed.user_id == uid, ActivityFeed.action_type == action
        ).count()

    aid = mk_animal(client, owner)
    cid = uuid.uuid4()
    r1 = client.post(f"/api/v1/tarantulas/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner))
    assert r1.status_code == 201
    assert n_activity("feeding") == 1
    inv = db_session.get(Invert, uuid.UUID(aid))
    inv.feeding_paused_reason = "premolt"
    db_session.commit()
    r2 = client.post(f"/api/v1/tarantulas/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner))
    assert r2.status_code == 200
    db_session.refresh(inv)
    assert inv.feeding_paused_reason == "premolt"
    assert n_activity("feeding") == 1  # no second activity-feed entry

    # A molt ends a premolt pause; its replay must not do that again.
    mcid = uuid.uuid4()
    inv.feeding_paused_reason = "premolt"
    db_session.commit()
    m1 = client.post(f"/api/v1/tarantulas/{aid}/molts", json=molt_body(mcid), headers=hdr(owner))
    assert m1.status_code == 201
    db_session.refresh(inv)
    assert inv.feeding_paused_reason is None  # the first molt ended it
    molts_activity = n_activity("molt")
    assert molts_activity == 1
    inv.feeding_paused_reason = "premolt"  # the keeper pauses again afterwards
    db_session.commit()
    m2 = client.post(f"/api/v1/tarantulas/{aid}/molts", json=molt_body(mcid), headers=hdr(owner))
    assert m2.status_code == 200 and m2.json()["id"] == m1.json()["id"]
    db_session.refresh(inv)
    assert inv.feeding_paused_reason == "premolt"
    assert n_activity("molt") == molts_activity


def test_replay_of_saved_entry_survives_animal_closing(client, db_session, owner):
    """A retry of an entry saved just before the animal died / was transferred
    returns the saved row (200); a FIRST send to a closed animal is still 409."""
    aid = mk_animal(client, owner)
    cid, mcid = uuid.uuid4(), uuid.uuid4()
    f1 = client.post(f"/api/v1/inverts/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner))
    m1 = client.post(f"/api/v1/inverts/{aid}/molts", json=molt_body(mcid), headers=hdr(owner))
    assert f1.status_code == 201 and m1.status_code == 201
    inv = db_session.get(Invert, uuid.UUID(aid))
    inv.died_at = date(2026, 12, 1)
    db_session.commit()

    r = client.post(f"/api/v1/inverts/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner))
    assert r.status_code == 200 and r.json()["id"] == f1.json()["id"]
    r = client.post(f"/api/v1/tarantulas/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner))
    assert r.status_code == 200 and r.json()["id"] == f1.json()["id"]
    r = client.post(f"/api/v1/inverts/{aid}/molts", json=molt_body(mcid), headers=hdr(owner))
    assert r.status_code == 200 and r.json()["id"] == m1.json()["id"]

    # no saved row -> today's 409
    assert client.post(f"/api/v1/inverts/{aid}/feedings", json=feeding_body(uuid.uuid4()), headers=hdr(owner)).status_code == 409
    assert client.post(f"/api/v1/inverts/{aid}/molts", json=molt_body(uuid.uuid4()), headers=hdr(owner)).status_code == 409
    assert client.post(f"/api/v1/inverts/{aid}/feedings", json=feeding_body(), headers=hdr(owner)).status_code == 409

    # bulk: the saved animal counts as done, a never-saved one is skipped as closed
    body = {"invert_ids": [aid], "fed_at": now_iso(), "client_ids": {aid: str(cid)}}
    rb = client.post("/api/v1/inverts/bulk-feedings", json=body, headers=hdr(owner))
    assert rb.status_code == 200, rb.text
    assert rb.json()["created_ids"] == [aid] and rb.json()["skipped"] == []
    body["client_ids"] = {aid: str(uuid.uuid4())}
    rb = client.post("/api/v1/inverts/bulk-feedings", json=body, headers=hdr(owner))
    assert rb.json()["created_count"] == 0 and len(rb.json()["skipped"]) == 1
    assert n_feedings(db_session, cid) == 1


# ── bulk (Feeding Day) ───────────────────────────────────────────────────────

def test_bulk_client_ids_dedupe_per_animal(client, db_session, owner):
    a = mk_animal(client, owner, name="A")
    b = mk_animal(client, owner, name="B")
    ca, cb = uuid.uuid4(), uuid.uuid4()
    body = {
        "invert_ids": [a, b],
        "fed_at": now_iso(),
        "accepted": True,
        "client_ids": {a: str(ca), b: str(cb)},
    }
    r1 = client.post("/api/v1/inverts/bulk-feedings", json=body, headers=hdr(owner))
    assert r1.status_code == 201, r1.text
    r2 = client.post("/api/v1/inverts/bulk-feedings", json=body, headers=hdr(owner))
    assert r2.status_code == 200, r2.text
    j1, j2 = r1.json(), r2.json()
    assert j2["created_count"] == j1["created_count"] == 2
    assert sorted(j2["created_ids"]) == sorted(j1["created_ids"])
    assert j2["skipped"] == j1["skipped"] == []
    assert n_feedings(db_session, ca) == 1 and n_feedings(db_session, cb) == 1

    # A new animal added to a retried batch still logs; the old ones don't.
    c = mk_animal(client, owner, name="C")
    cc = uuid.uuid4()
    body["invert_ids"] = [a, b, c]
    body["client_ids"][c] = str(cc)
    r3 = client.post("/api/v1/inverts/bulk-feedings", json=body, headers=hdr(owner))
    assert r3.status_code == 201
    assert r3.json()["created_count"] == 3
    assert n_feedings(db_session, ca) == n_feedings(db_session, cb) == n_feedings(db_session, cc) == 1


def test_bulk_without_client_ids_unchanged(client, db_session, owner):
    a = mk_animal(client, owner)
    body = {"invert_ids": [a], "fed_at": now_iso()}
    for _ in range(2):
        r = client.post("/api/v1/inverts/bulk-feedings", json=body, headers=hdr(owner))
        assert r.status_code == 201 and r.json()["created_count"] == 1
    assert db_session.query(FeedingLog).filter(FeedingLog.invert_id == uuid.UUID(a)).count() == 2


def test_bulk_client_id_of_other_animal_skips_only_that_animal(client, db_session, owner):
    a = mk_animal(client, owner, name="A")
    b = mk_animal(client, owner, name="B")
    cid = uuid.uuid4()
    assert client.post(f"/api/v1/inverts/{a}/feedings", json=feeding_body(cid), headers=hdr(owner)).status_code == 201
    body = {"invert_ids": [b], "fed_at": now_iso(), "client_ids": {b: str(cid)}}
    r = client.post("/api/v1/inverts/bulk-feedings", json=body, headers=hdr(owner))
    assert r.status_code in (200, 201)
    assert r.json()["created_count"] == 0
    assert r.json()["skipped"][0]["reason"] == CONFLICT["detail"]
    assert n_feedings(db_session, cid) == 1


# ── molts ────────────────────────────────────────────────────────────────────

MOLT_ROUTES = [
    ("/api/v1/inverts/{id}/molts", "tarantula"),
    ("/api/v1/tarantulas/{id}/molts", "tarantula"),
    ("/api/v1/scorpions/{id}/molts", "scorpion"),
    ("/api/v1/centipedes/{id}/molts", "centipede"),
    ("/api/v1/whip-spiders/{id}/molts", "whip_spider"),
]


@pytest.mark.parametrize("route,taxon", MOLT_ROUTES)
def test_molt_client_id_replay(client, db_session, owner, route, taxon):
    aid = mk_animal(client, owner, taxon=taxon, current_instar=3)
    cid = uuid.uuid4()
    url = route.format(id=aid)
    r1 = client.post(url, json=molt_body(cid), headers=hdr(owner))
    assert r1.status_code == 201, r1.text
    inv = db_session.get(Invert, uuid.UUID(aid))
    db_session.refresh(inv)
    assert inv.current_instar == 4
    r2 = client.post(url, json=molt_body(cid), headers=hdr(owner))
    assert r2.status_code == 200, r2.text
    assert r2.json()["id"] == r1.json()["id"]
    db_session.refresh(inv)
    assert inv.current_instar == 4  # moved once
    assert db_session.query(MoltLog).filter(MoltLog.client_id == cid).count() == 1


# ── concurrency ──────────────────────────────────────────────────────────────

def test_concurrent_same_client_id_one_row(client, db_session, owner):
    """Two requests pass the pre-check together; the unique partial index makes
    the second insert fail and it returns the winner."""
    aid = mk_animal(client, owner, current_instar=2)
    cid = uuid.uuid4()
    r1 = client.post(f"/api/v1/inverts/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner))
    assert r1.status_code == 201

    real = client_ids.find_replay
    calls = {"n": 0}

    def racing(db, Model, client_id):
        calls["n"] += 1
        return None if calls["n"] == 1 else real(db, Model, client_id)

    with patch.object(client_ids, "find_replay", racing):
        r2 = client.post(f"/api/v1/inverts/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner))
    assert r2.status_code == 200, r2.text
    assert r2.json()["id"] == r1.json()["id"]
    assert calls["n"] == 2
    assert n_feedings(db_session, cid) == 1

    # Same for a molt: instar moves once.
    mcid = uuid.uuid4()
    m1 = client.post(f"/api/v1/inverts/{aid}/molts", json=molt_body(mcid), headers=hdr(owner))
    assert m1.status_code == 201
    calls["n"] = 0
    with patch.object(client_ids, "find_replay", racing):
        m2 = client.post(f"/api/v1/inverts/{aid}/molts", json=molt_body(mcid), headers=hdr(owner))
    assert m2.status_code == 200 and m2.json()["id"] == m1.json()["id"]
    inv = db_session.get(Invert, uuid.UUID(aid))
    db_session.refresh(inv)
    assert inv.current_instar == 3
    assert db_session.query(MoltLog).filter(MoltLog.client_id == mcid).count() == 1


# ── a bulk that reached the server, replayed as per-animal singles ─────────

@pytest.mark.parametrize("taxon", ["tarantula", "scorpion"])
def test_bulk_then_single_replay_returns_bulk_row(client, db_session, owner, taxon):
    """Spec section 9 call 1: Feeding Day timed out on the phone but the bulk
    landed; the outbox then sends each animal on /inverts/{id}/feedings with the
    bulk's client_id and its own body (the tap time, no client_ids map). Each
    answers 200 with the row the bulk made; nothing new is written."""
    aid = mk_animal(client, owner, name="Bulk", taxon=taxon)
    cid = uuid.uuid4()
    bulk = {"invert_ids": [aid], "fed_at": now_iso(), "accepted": True, "client_ids": {aid: str(cid)}}
    rb = client.post("/api/v1/inverts/bulk-feedings", json=bulk, headers=hdr(owner))
    assert rb.status_code == 201, rb.text
    assert rb.json()["created_count"] == 1
    # created_ids are animal ids; the bulk's row is found by its client_id.
    bulk_row = str(db_session.query(FeedingLog).filter(FeedingLog.client_id == cid).one().id)

    single = {"fed_at": now_iso(), "accepted": True, "food_type": "cricket", "client_id": str(cid)}
    rs = client.post(f"/api/v1/inverts/{aid}/feedings", json=single, headers=hdr(owner))
    assert rs.status_code == 200, rs.text
    assert rs.json()["id"] == bulk_row
    assert n_feedings(db_session, cid) == 1
    assert db_session.query(FeedingLog).filter(FeedingLog.invert_id == uuid.UUID(aid)).count() == 1
