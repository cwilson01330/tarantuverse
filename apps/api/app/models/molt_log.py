"""
Molt log model
"""
from sqlalchemy import Column, Integer, Numeric, Boolean, DateTime, ForeignKey, Text, String, CheckConstraint, Index, text
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import relationship, backref
from sqlalchemy.sql import func
import uuid
from app.database import Base


class MoltLog(Base):
    __tablename__ = "molt_logs"
    __table_args__ = (
        # At-least-one parent. Kept in step with the LIVE definition — this
        # declaration had drifted (it omitted invert_id, added in inv_20260527)
        # and a stale copy here is worse than none, because it reads as
        # authoritative while the database enforces something else.
        # colony_id added in cml_20260730.
        CheckConstraint(
            'tarantula_id IS NOT NULL OR enclosure_id IS NOT NULL '
            'OR scorpion_id IS NOT NULL OR invert_id IS NOT NULL '
            'OR colony_id IS NOT NULL',
            name='molt_log_must_have_parent'
        ),
        # eff_20261110_effortless_logging (keeper-set pause after this molt).
        CheckConstraint(
            'feeding_pause_days IS NULL OR (feeding_pause_days >= 0 AND feeding_pause_days <= 60)',
            name='ck_molt_logs_feeding_pause_days',
        ),
        # cid_20261201_client_ids (see utils/client_ids.py).
        Index(
            "uq_molt_logs_client_id", "client_id",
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
    tarantula_id = Column(UUID(as_uuid=True), ForeignKey("tarantulas.id", ondelete="CASCADE"), nullable=True)
    enclosure_id = Column(UUID(as_uuid=True), ForeignKey("enclosures.id", ondelete="CASCADE"), nullable=True)
    scorpion_id = Column(
        UUID(as_uuid=True),
        ForeignKey("scorpions.id", ondelete="CASCADE"),
        nullable=True,
        index=True,
    )
    # Inverts consolidation companion column. See feeding_log.py for
    # the full ADR-005 explanation; same pattern.
    invert_id = Column(
        UUID(as_uuid=True),
        ForeignKey("inverts.id", ondelete="CASCADE"),
        nullable=True,
        index=True,
    )

    # cml_20260730: a communal's molts belong to the GROUP. Finding a shed
    # skin is often the only observation a communal keeper gets, and it's how
    # sexing happens — you sex the molt, not the spider.
    colony_id = Column(
        UUID(as_uuid=True),
        ForeignKey("colonies.id", ondelete="CASCADE"),
        nullable=True,
        index=True,
    )

    molted_at = Column(DateTime(timezone=True), nullable=False)
    # Keeper-set pause on feeding reminders after this molt (days; 0 = don't
    # pause, NULL = use the taxon default). CHECK 0-60 in eff_20261110.
    feeding_pause_days = Column(Integer, nullable=True)
    # cid_20261201_client_ids: phone-made id so a retried create leaves one row.
    client_id = Column(UUID(as_uuid=True), nullable=True)
    premolt_started_at = Column(DateTime(timezone=True))
    # "Found a molt but don't know who." Meaningful for an enclosure-level or
    # communal record; for a colony-parented row it's implied — a colony molt
    # is by definition unattributed, since you can't tell which of eleven
    # spiders shed it.
    is_unidentified = Column(Boolean, default=False)

    # --- The ultimate molt (ult_20260911) ------------------------------------
    # The molt after which this animal will not molt again. For a male
    # tarantula that's maturity — hooks, emboli, and a lifespan measured in
    # months. Suppresses premolt prediction entirely: an animal that cannot
    # molt cannot be entering premolt, and branch 3 would otherwise declare him
    # "likely in premolt" forever on interval progress alone.
    #
    # On the MOLT, not the animal, because terminal molts are taxon- and
    # sex-dependent — mantids terminate in both sexes, tarantula females never
    # do, whip spiders keep going as adults. Keeper-set rather than inferred.
    #
    # Records that maturity happened, never how long is left. See the migration.
    is_ultimate = Column(Boolean, default=False, nullable=False, server_default="false")

    # Measurements
    leg_span_before = Column(Numeric(5, 2))  # inches, for every taxon (see CLAUDE.md, Molt measurements)
    leg_span_after = Column(Numeric(5, 2))
    weight_before = Column(Numeric(6, 2))  # in grams
    weight_after = Column(Numeric(6, 2))

    # --- Outcome (ADR-015, mol_20260731) -------------------------------------
    # Molting is the most dangerous thing a tarantula does and the most common
    # way one dies, and until now there was nowhere to say a molt went wrong.
    # Mirrors the husbandry-signal fields on shed_logs: a keeper logging a stuck
    # molt is reporting a humidity problem, not just a timestamp.
    #
    # Nullable with NO default. Defaulting to 'successful' would make every
    # existing row assert an outcome nobody recorded — "probably fine" and "the
    # keeper said it was fine" are different claims. NULL means not stated.
    outcome = Column(String(20), nullable=True, index=True)
    complication_notes = Column(Text, nullable=True)

    notes = Column(Text)
    image_url = Column(String(500))  # Photo of the molt

    created_at = Column(DateTime(timezone=True), server_default=func.now())

    # Relationships
    # passive_deletes=True — DB CASCADE handles deletion; nulling the parent
    # FK would violate the polymorphic one-parent CHECK and 500 (2026-06 fix).
    tarantula = relationship("Tarantula", backref=backref("molt_logs", passive_deletes=True))
    enclosure = relationship("Enclosure", back_populates="molt_logs")
    scorpion = relationship("Scorpion", backref=backref("molt_logs", passive_deletes=True))
    invert = relationship("Invert", backref=backref("molt_logs", passive_deletes=True))
    colony = relationship("Colony", backref=backref("molt_logs", passive_deletes=True))

    def __repr__(self):
        parent = (
            self.tarantula_id or self.enclosure_id or self.scorpion_id
            or self.invert_id or self.colony_id
        )
        return f"<MoltLog {parent} @ {self.molted_at}>"
