"""Phone-made `client_id` on log creates (offline mode, spec section 6).

A phone that timed out can't know whether the server saved its entry, so it
retries with the same `client_id`. The first request writes the row; any retry
for the same animal gets that row back (HTTP 200, same response model) and none
of the create-time side effects run again. The unique partial index
`uq_<table>_client_id` settles two requests racing: the loser's insert fails in
a savepoint and it returns the winner (the reminder-action pattern).

Access is always checked by the route's own loader BEFORE anything here runs,
so a stranger gets that route's 404 and never learns a row exists.
"""
from typing import Any, Callable, Optional, Tuple

from fastapi import HTTPException, Response, status
from fastapi.responses import JSONResponse
from starlette.requests import Request
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

CONFLICT_DETAIL = "This entry was already saved for a different animal."
CONFLICT_CODE = "client_id_conflict"


class ClientIdConflict(HTTPException):
    """409 whose JSON body is `{"detail", "code"}` (same shape as
    forums_gate.ForumsPaused). Rendered by `client_id_conflict_handler`,
    registered in main.py."""

    def __init__(self) -> None:
        super().__init__(status.HTTP_409_CONFLICT, detail=CONFLICT_DETAIL)


async def client_id_conflict_handler(request: Request, exc: ClientIdConflict) -> JSONResponse:
    return JSONResponse(
        status_code=status.HTTP_409_CONFLICT,
        content={"detail": CONFLICT_DETAIL, "code": CONFLICT_CODE},
    )


# The unified-surface parent. Legacy tarantula/scorpion ids are also invert ids
# (shared primary key), so a row written through either surface is "the same
# animal" whichever column holds it.
_ALWAYS_PARENT_ATTRS = ("invert_id",)


def find_replay(db: Session, Model, client_id) -> Optional[Any]:
    """The row already saved under this client_id, or None."""
    if client_id is None:
        return None
    return db.query(Model).filter(Model.client_id == client_id).first()


def check_replay(row, *, parent_attr: str, parent_id) -> None:
    """409 when the existing row belongs to a different animal than this
    request's. `parent_attr` is the column the route writes (tarantula_id,
    animal_id, ...); invert_id is always accepted too."""
    for attr in (parent_attr, *_ALWAYS_PARENT_ATTRS):
        if getattr(row, attr, None) == parent_id:
            return
    raise ClientIdConflict()


def early_replay(
    db: Session,
    Model,
    client_id,
    *,
    parent_attr: str,
    parent_id,
    response: Optional[Response],
) -> Optional[Any]:
    """The saved row for a retry, or None. Routes call this right after their
    loader / access check and BEFORE the closed-animal refusal, so a retry of
    an entry saved just before the animal died or was transferred answers 200
    with that row instead of 409. A first send (no row) returns None and goes
    on to the refusal as before. Another animal's id -> 409."""
    existing = find_replay(db, Model, client_id)
    if existing is None:
        return None
    check_replay(existing, parent_attr=parent_attr, parent_id=parent_id)
    mark_replay(response)
    return existing


def mark_replay(response: Optional[Response]) -> None:
    """A replay answers 200 where the route's default is 201."""
    if response is not None:
        response.status_code = 200


def insert_once(
    db: Session,
    Model,
    client_id,
    *,
    parent_attr: str,
    parent_id,
    insert: Callable[[], Any],
    prechecked: bool = False,
) -> Tuple[Any, bool]:
    """Run `insert` (which must add AND flush the new row) unless this
    client_id already saved one. Returns (row, created).

    With no client_id this is just `insert()` — exactly today's behaviour.
    With one: an existing row for the same animal is returned as-is
    (created False); for another animal -> 409; two requests racing resolve
    through the unique index, the loser's savepoint is rolled back (undoing
    anything `insert` changed in memory) and it returns the winner.

    `prechecked=True` means the route already ran `early_replay` and found no
    row, so the lookup is not repeated.
    """
    if client_id is None:
        return insert(), True
    if not prechecked:
        existing = find_replay(db, Model, client_id)
        if existing is not None:
            check_replay(existing, parent_attr=parent_attr, parent_id=parent_id)
            return existing, False
    savepoint = db.begin_nested()
    try:
        row = insert()
        savepoint.commit()
    except IntegrityError:
        savepoint.rollback()
        existing = find_replay(db, Model, client_id)
        if existing is None:
            raise
        check_replay(existing, parent_attr=parent_attr, parent_id=parent_id)
        return existing, False
    return row, True
