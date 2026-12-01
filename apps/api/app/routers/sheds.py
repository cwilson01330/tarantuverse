"""Shed log routes — Herpetoverse

Parallel to the molt_logs router — reptiles + amphibians shed,
tarantulas molt. ADR-003 collapsed the per-taxon parent tables, so the
route surface is now taxon-agnostic:

  GET    /animals/{animal_id}/sheds
  POST   /animals/{animal_id}/sheds
  GET    /sheds/{shed_id}
  PUT    /sheds/{shed_id}
  DELETE /sheds/{shed_id}

Ownership is enforced by walking `shed.animal.user_id == current_user.id`
on every write; reads do the same via the owning animal.

Side-effect on POST: denormalize `animals.last_shed_at` to the new
shed date so dashboards don't scan the full shed history for the
"last shed X days ago" badge.
"""
from typing import List
import uuid

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy.orm import Session

from app.database import get_db
from app.models.user import User
from app.models.animal import Animal
from app.models.shed_log import ShedLog
from app.schemas.shed_log import ShedLogCreate, ShedLogUpdate, ShedLogResponse
from app.utils.dependencies import get_current_user
from app.utils.access import access_helper, load_animal, load_log_parent, policy, require_can_change
from app.routers.animals import refuse_if_closed
from app.utils import client_ids as cid_util

router = APIRouter()


@access_helper
def _shed_for(db: Session, shed_id: uuid.UUID, user: User, need: str) -> ShedLog:
    """The row plus an access check through its animal (owner or co-keeper).

    404 for missing and for no access alike — the old helper answered 403 for
    someone else's row, confirming it existed. Writes also apply the logger
    rule: a logger may change only entries they logged themselves.
    """
    row = db.query(ShedLog).filter(ShedLog.id == shed_id).first()
    _parent, access = load_log_parent(db, user, row, need, not_found="Shed log not found")
    if need != "viewer":
        require_can_change(access, row)
    return row


@router.get("/animals/{animal_id}/sheds", response_model=List[ShedLogResponse])
@policy("viewer")
async def list_sheds(
    animal_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """List shed logs for an animal, most recent first."""
    load_animal(db, current_user, animal_id, "viewer")
    return (
        db.query(ShedLog)
        .filter(ShedLog.animal_id == animal_id)
        .order_by(ShedLog.shed_at.desc())
        .all()
    )


@router.post(
    "/animals/{animal_id}/sheds",
    response_model=ShedLogResponse,
    status_code=status.HTTP_201_CREATED,
)
@policy("logger")
async def create_shed(
    animal_id: uuid.UUID,
    shed_data: ShedLogCreate,
    response: Response = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Log a shed. Denormalizes `animals.last_shed_at` so the dashboard
    "X days since shed" badge doesn't re-scan the shed history."""
    animal, access = load_animal(db, current_user, animal_id, "logger")
    replay = cid_util.early_replay(
        db, ShedLog, shed_data.client_id, parent_attr="animal_id", parent_id=animal_id, response=response,
    )
    if replay is not None:  # a retry of an entry saved before the animal closed
        return replay
    refuse_if_closed(animal)  # no new logs on a died / transferred animal

    def _insert():
        new_shed = ShedLog(animal_id=animal_id, logged_by_user_id=access.logged_by_user_id, **shed_data.model_dump())
        db.add(new_shed)

        # Denormalize last_shed_at — only move it forward, never backward
        # (so backfilling an old shed doesn't regress the dashboard badge).
        shed_date = new_shed.shed_at.date() if new_shed.shed_at else None
        if shed_date and (
            animal.last_shed_at is None or shed_date > animal.last_shed_at
        ):
            animal.last_shed_at = shed_date
        if shed_data.client_id is not None:
            db.flush()  # the unique client_id index decides here, inside the savepoint
        return new_shed

    new_shed, created = cid_util.insert_once(
        db, ShedLog, shed_data.client_id,
        parent_attr="animal_id", parent_id=animal_id, prechecked=True, insert=_insert,
    )
    if not created:
        cid_util.mark_replay(response)
        return new_shed
    db.commit()
    db.refresh(new_shed)
    return new_shed


@router.get("/sheds/{shed_id}", response_model=ShedLogResponse)
@policy("viewer")
async def get_shed(
    shed_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Fetch a single shed log by id — used by the edit forms to
    pre-fill fields."""
    return _shed_for(db, shed_id, current_user, "viewer")


@router.put("/sheds/{shed_id}", response_model=ShedLogResponse)
@policy("logger")
async def update_shed(
    shed_id: uuid.UUID,
    shed_data: ShedLogUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Partial update of a shed log."""
    shed = _shed_for(db, shed_id, current_user, "logger")

    update_data = shed_data.model_dump(exclude_unset=True)
    for field, value in update_data.items():
        setattr(shed, field, value)

    db.commit()
    db.refresh(shed)
    return shed


@router.delete("/sheds/{shed_id}", status_code=status.HTTP_204_NO_CONTENT)
@policy("logger")
async def delete_shed(
    shed_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Delete a shed log. Does NOT recompute last_shed_at — that would
    need a full history scan; acceptable since last_shed_at is a hint,
    not authoritative."""
    shed = _shed_for(db, shed_id, current_user, "logger")
    db.delete(shed)
    db.commit()
    return None
