"""Weight log model

Standalone weigh-ins for snakes or lizards, independent of sheds.
ShedLog captures weight-at-shed-event; this table captures arbitrary
weigh-ins — the keeper weighs the animal every week, every feeding,
whenever. Powers:

  - Time-series weight chart on the animal detail page
  - 30-day weight-loss alert (vs. species-specific concern threshold)
  - Life-stage classification for the feeding advisory (which uses
    the most-recent weight to pick the right ratio bracket from the
    reptile_species.life_stage_feeding JSONB)

Polymorphic parent: exactly one of `snake_id` / `lizard_id` is set.
Originally snake-only with NOT NULL on snake_id; extended to polymorphic
in lzp_20260423_extend_polymorphic_tables.

`context` is a plain VARCHAR with app-layer Pydantic validation — see
the wgt_20260422 migration module docstring for the rationale.
"""
from sqlalchemy import (
    Column,
    String,
    Numeric,
    DateTime,
    ForeignKey,
    Text,
    CheckConstraint,
    Index,
    text,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import relationship
from sqlalchemy.sql import func
import uuid
from app.database import Base


# App-layer accepted values for weight_logs.context — kept in sync with
# the WeightLogBase.context Pydantic pattern. Stored as VARCHAR.
WEIGHT_LOG_CONTEXTS = (
    "routine",       # Regular weekly/monthly weigh-in
    "pre_feed",      # Weighed right before a feeding (best for ratio math)
    "post_shed",     # Weighed right after a shed (snakes/lizards often drop weight)
    "pre_breeding",  # Pre-pairing weight check (breeders)
    "post_lay",      # Post-ovipositing weight (breeders, females)
    "other",         # Anything that doesn't fit — keeper adds context in notes
)


class WeightLog(Base):
    __tablename__ = "weight_logs"
    # Polymorphic snake/lizard/frog FKs collapsed into animal_id in
    # anm_20260514 (ADR-003). animal_id is NOT NULL — no CHECK needed.
    __table_args__ = (
        # cid_20261201_client_ids: a retried create with the same phone-made
        # client_id never writes a second row (see utils/client_ids.py).
        Index(
            "uq_weight_logs_client_id", "client_id",
            unique=True, postgresql_where=text("client_id IS NOT NULL"),
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    # Who logged it when that wasn't the owner — a co-keeper (PRD-shared-
    # keeping rung 3). NULL means the owner, which is what every earlier row
    # means. SET NULL on account deletion: the entry stays, the name goes.
    logged_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    logged_by = relationship("User", foreign_keys=[logged_by_user_id], lazy="select")

    @property
    def logged_by_name(self):
        """Display name of the co-keeper who logged this, else None (the owner).
        Checks the id first so owner rows never trigger a lookup."""
        if self.logged_by_user_id is None:
            return None
        u = self.logged_by
        if u is None:
            return None
        return (getattr(u, "display_name", None) or "").strip() or getattr(u, "username", None)
    animal_id = Column(
        UUID(as_uuid=True),
        ForeignKey("animals.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )

    weighed_at = Column(DateTime(timezone=True), nullable=False, index=True)
    weight_g = Column(Numeric(8, 2), nullable=False)

    # App-validated; DB stores as VARCHAR. See WEIGHT_LOG_CONTEXTS above.
    context = Column(String(20), nullable=False, default="routine")

    notes = Column(Text, nullable=True)

    # cid_20261201_client_ids: phone-made id so a retried create leaves one row.
    client_id = Column(UUID(as_uuid=True), nullable=True)

    created_at = Column(DateTime(timezone=True), server_default=func.now())

    # Relationships
    animal = relationship("Animal", backref="weight_logs")

    def __repr__(self):
        return f"<WeightLog animal={self.animal_id} {self.weight_g}g @ {self.weighed_at}>"
