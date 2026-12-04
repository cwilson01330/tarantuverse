"""Offline mode Task 2: an optional phone-made `client_id` on Herpetoverse
feeding, quick-feed, Feeding Day bulk, shed and weight-log creates.

Spec: docs/superpowers/specs/2026-12-01-offline-mode-design.md section 6.

* same client_id + same animal -> the first row back, HTTP 200, same response
  model, nothing re-run;
* same client_id on another animal -> 409 `client_id_conflict`;
* no client_id (and quick-feed with no body or `{}`) -> exactly today's behaviour;
* the replay lookup runs after the access check and BEFORE the closed-animal
  refusal: a retry of a saved entry on an animal that has since died answers
  200, a first send is still 409.
"""
import uuid
from datetime import date, datetime, timedelta, timezone

import pytest

from app.models.animal import Animal
from app.models.feeding_log import FeedingLog
from app.models.shed_log import ShedLog
from app.models.user import User
from app.models.weight_log import WeightLog
from app.utils.auth import create_access_token

pytestmark = pytest.mark.requires_postgres

CONFLICT = {"detail": "This entry was already saved for a different animal.", "code": "client_id_conflict"}


def mk_user(db, tag="hcid"):
    u = User(id=uuid.uuid4(), email=f"{tag}-{uuid.uuid4().hex[:8]}@test.local",
             username=f"{tag}_{uuid.uuid4().hex[:8]}", is_active=True, is_verified=True)
    db.add(u)
    db.commit()
    return u


def hdr(user):
    return {"Authorization": f"Bearer {create_access_token(data={'sub': str(user.id)})}"}


def mk_snake(client, user, name="Monty"):
    r = client.post("/api/v1/animals/", json={"taxon": "snake", "name": name}, headers=hdr(user))
    assert r.status_code == 201, r.text
    return r.json()["id"]


def now_iso(**delta):
    return (datetime.now(timezone.utc) - timedelta(**delta)).isoformat()


def feeding_body(cid=None, **extra):
    body = {"fed_at": now_iso(hours=1), "food_type": "mouse", "accepted": True, **extra}
    if cid is not None:
        body["client_id"] = str(cid)
    return body


def shed_body(cid=None):
    body = {"shed_at": now_iso(hours=2)}
    if cid is not None:
        body["client_id"] = str(cid)
    return body


def weight_body(cid=None):
    body = {"weighed_at": now_iso(hours=2), "weight_g": "412.5"}
    if cid is not None:
        body["client_id"] = str(cid)
    return body


@pytest.fixture()
def owner(db_session):
    return mk_user(db_session)


def count(db, Model, cid):
    return db.query(Model).filter(Model.client_id == cid).count()


def close(db, aid, how="died"):
    a = db.get(Animal, uuid.UUID(aid))
    if how == "died":
        a.died_at = date(2026, 12, 1)
    else:
        a.transferred_out_at = datetime(2026, 12, 1, tzinfo=timezone.utc)
    db.commit()


# ── feedings / sheds / weights: replay + conflict + unchanged ───────────────

CASES = [
    ("feedings", feeding_body, FeedingLog),
    ("sheds", shed_body, ShedLog),
    ("weight-logs", weight_body, WeightLog),
]


@pytest.mark.parametrize("path,body,Model", CASES)
def test_replay_returns_first_row(client, db_session, owner, path, body, Model):
    aid = mk_snake(client, owner)
    cid = uuid.uuid4()
    url = f"/api/v1/animals/{aid}/{path}"
    r1 = client.post(url, json=body(cid), headers=hdr(owner))
    assert r1.status_code == 201, r1.text
    r2 = client.post(url, json=body(cid), headers=hdr(owner))
    assert r2.status_code == 200, r2.text
    assert r2.json()["id"] == r1.json()["id"]
    assert set(r2.json()) == set(r1.json())
    assert count(db_session, Model, cid) == 1


@pytest.mark.parametrize("path,body,Model", CASES)
def test_replay_to_other_animal_409(client, db_session, owner, path, body, Model):
    a, b = mk_snake(client, owner, "A"), mk_snake(client, owner, "B")
    cid = uuid.uuid4()
    assert client.post(f"/api/v1/animals/{a}/{path}", json=body(cid), headers=hdr(owner)).status_code == 201
    r = client.post(f"/api/v1/animals/{b}/{path}", json=body(cid), headers=hdr(owner))
    assert r.status_code == 409 and r.json() == CONFLICT
    assert count(db_session, Model, cid) == 1


@pytest.mark.parametrize("path,body,Model", CASES)
def test_no_client_id_unchanged(client, db_session, owner, path, body, Model):
    aid = mk_snake(client, owner)
    for _ in range(2):
        assert client.post(f"/api/v1/animals/{aid}/{path}", json=body(), headers=hdr(owner)).status_code == 201
    assert db_session.query(Model).filter(Model.animal_id == uuid.UUID(aid)).count() == 2


@pytest.mark.parametrize("path,body,Model", CASES)
def test_stranger_gets_404_not_the_row(client, db_session, owner, path, body, Model):
    aid = mk_snake(client, owner)
    cid = uuid.uuid4()
    assert client.post(f"/api/v1/animals/{aid}/{path}", json=body(cid), headers=hdr(owner)).status_code == 201
    stranger = mk_user(db_session, "stranger")
    assert client.post(f"/api/v1/animals/{aid}/{path}", json=body(cid), headers=hdr(stranger)).status_code == 404
    assert count(db_session, Model, cid) == 1


def test_feeding_replay_does_not_rerun_side_effects(client, db_session, owner):
    """An accepted meal ends a pause and moves last_fed_at; the replay does
    neither again."""
    aid = mk_snake(client, owner)
    cid = uuid.uuid4()
    assert client.post(f"/api/v1/animals/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner)).status_code == 201
    a = db_session.get(Animal, uuid.UUID(aid))
    a.feeding_paused_reason = "brumation"
    db_session.commit()
    r = client.post(f"/api/v1/animals/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner))
    assert r.status_code == 200
    db_session.refresh(a)
    assert a.feeding_paused_reason == "brumation"


def test_weight_replay_does_not_move_current_weight(client, db_session, owner):
    aid = mk_snake(client, owner)
    cid = uuid.uuid4()
    assert client.post(f"/api/v1/animals/{aid}/weight-logs", json=weight_body(cid), headers=hdr(owner)).status_code == 201
    a = db_session.get(Animal, uuid.UUID(aid))
    a.current_weight_g = 999
    db_session.commit()
    assert client.post(f"/api/v1/animals/{aid}/weight-logs", json=weight_body(cid), headers=hdr(owner)).status_code == 200
    db_session.refresh(a)
    assert a.current_weight_g == 999


# ── quick-feed ───────────────────────────────────────────────────────────────

def test_quick_feed_replay(client, db_session, owner):
    aid = mk_snake(client, owner)
    cid = uuid.uuid4()
    url = f"/api/v1/animals/{aid}/quick-feed"
    r1 = client.post(url, json={"client_id": str(cid)}, headers=hdr(owner))
    assert r1.status_code == 201, r1.text
    r2 = client.post(url, json={"client_id": str(cid)}, headers=hdr(owner))
    assert r2.status_code == 200 and r2.json()["id"] == r1.json()["id"]
    assert count(db_session, FeedingLog, cid) == 1
    other = mk_snake(client, owner, "B")
    r3 = client.post(f"/api/v1/animals/{other}/quick-feed", json={"client_id": str(cid)}, headers=hdr(owner))
    assert r3.status_code == 409 and r3.json() == CONFLICT


def test_quick_feed_no_body_or_empty_body_unchanged(client, db_session, owner):
    aid = mk_snake(client, owner)
    url = f"/api/v1/animals/{aid}/quick-feed"
    assert client.post(url, headers=hdr(owner)).status_code == 201
    assert client.post(url, json={}, headers=hdr(owner)).status_code == 201
    assert db_session.query(FeedingLog).filter(FeedingLog.animal_id == uuid.UUID(aid)).count() == 2


# Fix round 1 (I1): a QUEUED quick-feed carries the tap time as `fed_at`.

def _naive(dt):
    return dt.astimezone(timezone.utc).replace(tzinfo=None) if dt.tzinfo is not None else dt


def _feed(client, owner, aid, hours_ago, food, accepted=True):
    r = client.post(f"/api/v1/animals/{aid}/feedings",
                    json={"fed_at": now_iso(hours=hours_ago), "food_type": food, "accepted": accepted},
                    headers=hdr(owner))
    assert r.status_code == 201, r.text


def test_quick_feed_with_earlier_fed_at_stores_that_time(client, db_session, owner):
    aid = mk_snake(client, owner)
    tap = datetime.now(timezone.utc) - timedelta(days=2)
    r = client.post(f"/api/v1/animals/{aid}/quick-feed",
                    json={"client_id": str(uuid.uuid4()), "fed_at": tap.isoformat()}, headers=hdr(owner))
    assert r.status_code == 201, r.text
    row = db_session.query(FeedingLog).filter(FeedingLog.id == uuid.UUID(r.json()["id"])).one()
    assert abs(_naive(row.fed_at) - _naive(tap)) < timedelta(seconds=2)
    a = db_session.query(Animal).filter(Animal.id == uuid.UUID(aid)).one()
    db_session.refresh(a)
    assert abs(_naive(a.last_fed_at) - _naive(tap)) < timedelta(seconds=2)


def test_quick_feed_fed_at_never_moves_last_fed_at_backwards(client, db_session, owner):
    aid = mk_snake(client, owner)
    _feed(client, owner, aid, hours_ago=1, food="mouse")
    a = db_session.query(Animal).filter(Animal.id == uuid.UUID(aid)).one()
    db_session.refresh(a)
    before = _naive(a.last_fed_at)
    tap = datetime.now(timezone.utc) - timedelta(days=3)
    r = client.post(f"/api/v1/animals/{aid}/quick-feed", json={"fed_at": tap.isoformat()}, headers=hdr(owner))
    assert r.status_code == 201, r.text
    db_session.refresh(a)
    assert _naive(a.last_fed_at) == before


def test_quick_feed_future_fed_at_clamps_to_now(client, db_session, owner):
    aid = mk_snake(client, owner)
    r = client.post(f"/api/v1/animals/{aid}/quick-feed",
                    json={"fed_at": (datetime.now(timezone.utc) + timedelta(days=5)).isoformat()},
                    headers=hdr(owner))
    assert r.status_code == 201, r.text
    row = db_session.query(FeedingLog).filter(FeedingLog.id == uuid.UUID(r.json()["id"])).one()
    assert abs(_naive(row.fed_at) - datetime.utcnow()) < timedelta(seconds=30)


def test_quick_feed_naive_fed_at_is_read_as_utc(client, db_session, owner):
    aid = mk_snake(client, owner)
    tap = (datetime.utcnow() - timedelta(days=1)).replace(microsecond=0)
    r = client.post(f"/api/v1/animals/{aid}/quick-feed", json={"fed_at": tap.isoformat()}, headers=hdr(owner))
    assert r.status_code == 201, r.text
    row = db_session.query(FeedingLog).filter(FeedingLog.id == uuid.UUID(r.json()["id"])).one()
    assert _naive(row.fed_at) == tap


def test_quick_feed_fed_at_copies_food_from_meal_at_or_before_it(client, db_session, owner):
    aid = mk_snake(client, owner)
    _feed(client, owner, aid, hours_ago=96, food="mouse")   # 4 days ago
    _feed(client, owner, aid, hours_ago=1, food="rat")      # newest
    tap = datetime.now(timezone.utc) - timedelta(days=2)
    r = client.post(f"/api/v1/animals/{aid}/quick-feed", json={"fed_at": tap.isoformat()}, headers=hdr(owner))
    assert r.status_code == 201, r.text
    assert r.json()["food_type"] == "mouse"
    # nothing at or before it: fall back to the newest accepted meal
    aid2 = mk_snake(client, owner, "C")
    _feed(client, owner, aid2, hours_ago=1, food="rat")
    r2 = client.post(f"/api/v1/animals/{aid2}/quick-feed", json={"fed_at": tap.isoformat()}, headers=hdr(owner))
    assert r2.json()["food_type"] == "rat"


def test_quick_feed_replay_with_fed_at_returns_first_row(client, db_session, owner):
    aid = mk_snake(client, owner)
    cid = uuid.uuid4()
    url = f"/api/v1/animals/{aid}/quick-feed"
    tap = datetime.now(timezone.utc) - timedelta(days=1)
    r1 = client.post(url, json={"client_id": str(cid), "fed_at": tap.isoformat()}, headers=hdr(owner))
    r2 = client.post(url, json={"client_id": str(cid), "fed_at": datetime.now(timezone.utc).isoformat()},
                     headers=hdr(owner))
    assert r1.status_code == 201 and r2.status_code == 200 and r2.json()["id"] == r1.json()["id"]
    assert count(db_session, FeedingLog, cid) == 1


# ── Feeding Day bulk ─────────────────────────────────────────────────────────

def test_bulk_replay_per_animal(client, db_session, owner):
    a, b = mk_snake(client, owner, "A"), mk_snake(client, owner, "B")
    ca, cb = uuid.uuid4(), uuid.uuid4()
    body = {"animal_ids": [a, b], "fed_at": now_iso(hours=1), "client_ids": {a: str(ca), b: str(cb)}}
    r1 = client.post("/api/v1/animals/bulk-feedings", json=body, headers=hdr(owner))
    assert r1.status_code == 201, r1.text
    r2 = client.post("/api/v1/animals/bulk-feedings", json=body, headers=hdr(owner))
    assert r2.status_code == 200, r2.text
    assert r2.json()["created_count"] == 2 and sorted(r2.json()["created_ids"]) == sorted(r1.json()["created_ids"])
    assert count(db_session, FeedingLog, ca) == 1 and count(db_session, FeedingLog, cb) == 1
    # a third animal added to the retried batch still logs
    c = mk_snake(client, owner, "C")
    cc = uuid.uuid4()
    body["animal_ids"] = [a, b, c]
    body["client_ids"][c] = str(cc)
    r3 = client.post("/api/v1/animals/bulk-feedings", json=body, headers=hdr(owner))
    assert r3.status_code == 201 and r3.json()["created_count"] == 3
    assert count(db_session, FeedingLog, ca) == count(db_session, FeedingLog, cb) == count(db_session, FeedingLog, cc) == 1


def test_bulk_without_client_ids_unchanged(client, db_session, owner):
    a = mk_snake(client, owner)
    body = {"animal_ids": [a], "fed_at": now_iso(hours=1)}
    for _ in range(2):
        r = client.post("/api/v1/animals/bulk-feedings", json=body, headers=hdr(owner))
        assert r.status_code == 201 and r.json()["created_count"] == 1
    assert db_session.query(FeedingLog).filter(FeedingLog.animal_id == uuid.UUID(a)).count() == 2


def test_bulk_client_id_of_other_animal_skips_only_that_animal(client, db_session, owner):
    a, b, c = mk_snake(client, owner, "A"), mk_snake(client, owner, "B"), mk_snake(client, owner, "C")
    cid = uuid.uuid4()
    assert client.post(f"/api/v1/animals/{a}/feedings", json=feeding_body(cid), headers=hdr(owner)).status_code == 201
    body = {"animal_ids": [b, c], "fed_at": now_iso(hours=1), "client_ids": {b: str(cid), c: str(uuid.uuid4())}}
    r = client.post("/api/v1/animals/bulk-feedings", json=body, headers=hdr(owner))
    assert r.status_code == 201, r.text
    assert r.json()["created_ids"] == [c]
    assert r.json()["skipped"] == [{"animal_id": b, "reason": CONFLICT["detail"]}]
    assert count(db_session, FeedingLog, cid) == 1


# ── replay beats the closed-animal refusal ───────────────────────────────────

@pytest.mark.parametrize("how", ["died", "transferred"])
def test_retry_of_saved_entry_survives_animal_closing(client, db_session, owner, how):
    aid = mk_snake(client, owner)
    cf, cq, cs, cw, cb = (uuid.uuid4() for _ in range(5))
    saved = {
        "feedings": client.post(f"/api/v1/animals/{aid}/feedings", json=feeding_body(cf), headers=hdr(owner)),
        "quick-feed": client.post(f"/api/v1/animals/{aid}/quick-feed", json={"client_id": str(cq)}, headers=hdr(owner)),
        "sheds": client.post(f"/api/v1/animals/{aid}/sheds", json=shed_body(cs), headers=hdr(owner)),
        "weight-logs": client.post(f"/api/v1/animals/{aid}/weight-logs", json=weight_body(cw), headers=hdr(owner)),
    }
    assert all(r.status_code == 201 for r in saved.values()), {k: v.text for k, v in saved.items()}
    bulk = {"animal_ids": [aid], "fed_at": now_iso(hours=1), "client_ids": {aid: str(cb)}}
    assert client.post("/api/v1/animals/bulk-feedings", json=bulk, headers=hdr(owner)).status_code == 201
    close(db_session, aid, how)

    # the saved entries answer 200 with the first row
    again = {
        "feedings": client.post(f"/api/v1/animals/{aid}/feedings", json=feeding_body(cf), headers=hdr(owner)),
        "quick-feed": client.post(f"/api/v1/animals/{aid}/quick-feed", json={"client_id": str(cq)}, headers=hdr(owner)),
        "sheds": client.post(f"/api/v1/animals/{aid}/sheds", json=shed_body(cs), headers=hdr(owner)),
        "weight-logs": client.post(f"/api/v1/animals/{aid}/weight-logs", json=weight_body(cw), headers=hdr(owner)),
    }
    for k, r in again.items():
        assert r.status_code == 200, (k, r.text)
        assert r.json()["id"] == saved[k].json()["id"]
    rb = client.post("/api/v1/animals/bulk-feedings", json=bulk, headers=hdr(owner))
    assert rb.status_code == 200 and rb.json()["created_ids"] == [aid] and rb.json()["skipped"] == []

    # a first send (new client_id, or none) is still refused
    assert client.post(f"/api/v1/animals/{aid}/feedings", json=feeding_body(uuid.uuid4()), headers=hdr(owner)).status_code == 409
    assert client.post(f"/api/v1/animals/{aid}/feedings", json=feeding_body(), headers=hdr(owner)).status_code == 409
    assert client.post(f"/api/v1/animals/{aid}/quick-feed", json={"client_id": str(uuid.uuid4())}, headers=hdr(owner)).status_code == 409
    assert client.post(f"/api/v1/animals/{aid}/quick-feed", headers=hdr(owner)).status_code == 409
    assert client.post(f"/api/v1/animals/{aid}/sheds", json=shed_body(uuid.uuid4()), headers=hdr(owner)).status_code == 409
    assert client.post(f"/api/v1/animals/{aid}/weight-logs", json=weight_body(uuid.uuid4()), headers=hdr(owner)).status_code == 409
    bulk["client_ids"] = {aid: str(uuid.uuid4())}
    assert client.post("/api/v1/animals/bulk-feedings", json=bulk, headers=hdr(owner)).status_code == 409


# ── concurrency: the unique index decides ────────────────────────────────────

def test_concurrent_same_client_id_one_row(client, db_session, owner):
    from unittest.mock import patch
    from app.utils import client_ids
    aid = mk_snake(client, owner)
    cid = uuid.uuid4()
    r1 = client.post(f"/api/v1/animals/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner))
    assert r1.status_code == 201
    real = client_ids.find_replay
    calls = {"n": 0}

    def racing(db, Model, client_id):
        calls["n"] += 1
        return None if calls["n"] == 1 else real(db, Model, client_id)

    with patch.object(client_ids, "find_replay", racing):
        r2 = client.post(f"/api/v1/animals/{aid}/feedings", json=feeding_body(cid), headers=hdr(owner))
    assert r2.status_code == 200, r2.text
    assert r2.json()["id"] == r1.json()["id"]
    assert count(db_session, FeedingLog, cid) == 1


def test_bulk_then_single_replay_returns_bulk_row(client, db_session, owner):
    """Spec section 9 call 1: Feeding Day timed out on the phone but the bulk
    landed; the outbox then sends each animal on /animals/{id}/feedings with the
    bulk's client_id and its own body. Each answers 200 with the row the bulk
    made; nothing new is written."""
    a, b = mk_snake(client, owner, "A"), mk_snake(client, owner, "B")
    ca, cb = uuid.uuid4(), uuid.uuid4()
    bulk = {"animal_ids": [a, b], "fed_at": now_iso(hours=1), "client_ids": {a: str(ca), b: str(cb)}}
    rb = client.post("/api/v1/animals/bulk-feedings", json=bulk, headers=hdr(owner))
    assert rb.status_code == 201, rb.text
    assert rb.json()["created_count"] == 2
    # created_ids are animal ids; the bulk's rows are found by their client_ids.
    bulk_row = {cid: str(db_session.query(FeedingLog).filter(FeedingLog.client_id == cid).one().id) for cid in (ca, cb)}

    for aid, cid in ((a, ca), (b, cb)):
        single = {"fed_at": now_iso(minutes=5), "accepted": True, "food_type": "mouse", "client_id": str(cid)}
        rs = client.post(f"/api/v1/animals/{aid}/feedings", json=single, headers=hdr(owner))
        assert rs.status_code == 200, rs.text
        assert rs.json()["id"] == bulk_row[cid]
        assert count(db_session, FeedingLog, cid) == 1
        assert db_session.query(FeedingLog).filter(FeedingLog.animal_id == uuid.UUID(aid)).count() == 1
