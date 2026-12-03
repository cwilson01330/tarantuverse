"""
Feeding log schemas
"""
from pydantic import BaseModel, Field
from typing import Dict, List, Literal, Optional
from datetime import date, datetime
from decimal import Decimal
import uuid


class FeedingLogBase(BaseModel):
    """Base feeding log schema"""
    fed_at: datetime
    food_type: Optional[str] = None
    food_size: Optional[str] = None
    # For group feedings: "fed 8 roaches".
    #
    # Optional rather than plain int so "unrecorded" is expressible. A client
    # that omits the field still gets 1 — correct for an individual animal,
    # where one feeding event is one prey item and there's nothing to record.
    # A colony can send null explicitly, because "fed a communal 1 cricket" is
    # a claim nobody made: for a group the count IS the record, and inventing
    # a 1 would be worse than admitting it wasn't counted.
    quantity: Optional[int] = Field(1, ge=1)
    accepted: bool = True
    # Snake-only: grams of prey. Populating this enables the prey-to-
    # body-weight ratio advisory on the feeding form. Nullable because
    # tarantula feedings never set it and snake keepers may not weigh.
    prey_weight_g: Optional[Decimal] = Field(None, ge=0, le=999999.99)
    notes: Optional[str] = None


class FeedingLogCreate(FeedingLogBase):
    """Schema for creating a new feeding log"""
    # Phone-made id (offline mode): a retry with the same id returns the first
    # row instead of writing a second. See utils/client_ids.py.
    client_id: Optional[uuid.UUID] = None


class FeedingLogUpdate(BaseModel):
    """Schema for updating a feeding log (all fields optional)"""
    fed_at: Optional[datetime] = None
    food_type: Optional[str] = None
    food_size: Optional[str] = None
    quantity: Optional[int] = None
    accepted: Optional[bool] = None
    prey_weight_g: Optional[Decimal] = Field(None, ge=0, le=999999.99)
    notes: Optional[str] = None


class BulkFeedingRequest(BaseModel):
    """Log one feeding event across many inverts at once (Feeding Day).

    Applies the same fed_at / accepted / food_type / notes to every animal in
    invert_ids. `accepted=False` records a group refusal. Ownership is verified
    per id server-side; ids the caller doesn't own are skipped, not fatal.
    """
    invert_ids: List[uuid.UUID] = Field(..., min_length=1, max_length=500)
    fed_at: Optional[datetime] = None  # defaults to now (UTC) server-side
    accepted: bool = True
    food_type: Optional[str] = None
    food_size: Optional[str] = None
    quantity: int = 1
    notes: Optional[str] = None
    # Phone-made ids, one per animal (target id -> client_id), so a retried
    # batch skips animals it already saved. See utils/client_ids.py.
    client_ids: Optional[Dict[uuid.UUID, uuid.UUID]] = None


class BulkFeedingSkip(BaseModel):
    invert_id: uuid.UUID
    reason: str


class BulkFeedingResult(BaseModel):
    created_count: int
    created_ids: List[uuid.UUID]
    skipped: List[BulkFeedingSkip] = []
    # Ids whose feeding pause was cleared because the animal ate. Reported so
    # the client can TELL the user rather than silently changing state — a pause
    # is the keeper's deliberate judgment and quietly undoing it would be worse
    # than leaving it. Empty on a refusal, by design.
    resumed_ids: List[uuid.UUID] = []


class ReminderActionRequest(BaseModel):
    """A button on a per-animal feeding reminder (Effortless logging).

    `reminder_date` is the keeper-local day the reminder was sent for (from the
    push data). It is the idempotency key: one reminder logs one outcome.
    """
    action: Literal["fed", "refused", "tomorrow"]
    reminder_date: date


class ReminderActionResponse(BaseModel):
    action: Literal["fed", "refused", "tomorrow"]
    created: bool
    animal_name: str
    message: str


# --- Herpetoverse animals (Feeding Day) ---

class AnimalBulkFeedingRequest(BaseModel):
    """Log one feeding event across many owned animals at once (HV Feeding Day).

    Same fed_at / accepted / food_type / notes applied to every animal in
    animal_ids. `accepted=False` records a group refusal. Ownership verified
    per id; unowned ids are skipped, not fatal.
    """
    animal_ids: List[uuid.UUID] = Field(..., min_length=1, max_length=500)
    fed_at: Optional[datetime] = None  # defaults to now (UTC) server-side
    accepted: bool = True
    food_type: Optional[str] = None
    food_size: Optional[str] = None
    quantity: int = 1
    notes: Optional[str] = None
    # Phone-made ids, one per animal (animal id -> client_id), so a retried
    # batch skips animals it already saved. See utils/client_ids.py.
    client_ids: Optional[Dict[uuid.UUID, uuid.UUID]] = None


class QuickFeedRequest(BaseModel):
    """Optional body of POST /animals/{id}/quick-feed. Old app builds send no
    body at all; `{}` means the same.

    `fed_at` is sent ONLY by a phone replaying a quick-feed that was queued
    offline: it is the moment of the tap, so the meal isn't dated by when the
    phone got back online. An online tap never sends it (server "now")."""
    client_id: Optional[uuid.UUID] = None
    fed_at: Optional[datetime] = None


class AnimalBulkFeedingSkip(BaseModel):
    animal_id: uuid.UUID
    reason: str


class AnimalBulkFeedingResult(BaseModel):
    created_count: int
    created_ids: List[uuid.UUID]
    skipped: List[AnimalBulkFeedingSkip] = []
    # Ids whose feeding pause was cleared because the animal ate. Reported so
    # the client can TELL the user rather than silently changing state — a pause
    # is the keeper's deliberate judgment and quietly undoing it would be worse
    # than leaving it. Empty on a refusal, by design.
    resumed_ids: List[uuid.UUID] = []


class FeedingLogResponse(FeedingLogBase):
    """Schema for feeding log response.

    Polymorphic parent — exactly one of tarantula_id / enclosure_id /
    animal_id is populated. ADR-003 collapsed the per-taxon
    snake/lizard/frog FKs into a single animal_id. All Optional so
    Pydantic serializes any variant without a 500.
    """
    id: uuid.UUID
    tarantula_id: Optional[uuid.UUID] = None  # TV tarantula parent
    enclosure_id: Optional[uuid.UUID] = None  # enclosure-level (feeders)
    animal_id: Optional[uuid.UUID] = None  # HV animal parent (any taxon)
    # cph_20260729_colony_logs: a group feeding belongs to a colony, not to any
    # animal. Exposed so a client can tell a colony log apart from an individual
    # one without inferring it from which id is missing.
    colony_id: Optional[uuid.UUID] = None
    created_at: datetime
    # Authorship (PRD-shared-keeping). Both null = the owner logged it.
    # `sitter_name` is set only for pass-logged rows: the pass label, or
    # "Your sitter" when the keeper didn't name them. Clients render
    # "Fed by {sitter_name} (sitter link)".
    logged_via_pass_id: Optional[uuid.UUID] = None
    logged_by_user_id: Optional[uuid.UUID] = None
    sitter_name: Optional[str] = None

    # Display name of the co-keeper who logged it; None means the owner.
    logged_by_name: Optional[str] = None
    class Config:
        from_attributes = True
