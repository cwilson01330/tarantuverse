"""Offline mode: phone-made client_id on log creates.

Revision ID: cid_20261201_client_ids
Revises: hvr_20261118_hv_reminders
Create Date: 2026-12-01

Spec: docs/superpowers/specs/2026-12-01-offline-mode-design.md section 6.

A phone that lost its connection mid-request can't tell whether the server
saved the entry, so it retries. An optional `client_id` (a UUID the phone makes
once per entry) lets the server answer a retry with the first row instead of
writing a second one.

Adds a nullable `client_id` UUID to feeding_logs, molt_logs, shed_logs and
weight_logs, each with a unique partial index WHERE client_id IS NOT NULL
(uq_<table>_client_id). Additive: rows written before this, and by app versions
that don't send one, keep NULL and are never constrained.
"""
from typing import Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "cid_20261201_client_ids"
down_revision: Union[str, None] = "hvr_20261118_hv_reminders"
branch_labels = None
depends_on = None

TABLES = ("feeding_logs", "molt_logs", "shed_logs", "weight_logs")


def upgrade() -> None:
    for table in TABLES:
        op.add_column(table, sa.Column("client_id", postgresql.UUID(as_uuid=True), nullable=True))
        op.create_index(
            f"uq_{table}_client_id",
            table,
            ["client_id"],
            unique=True,
            postgresql_where=sa.text("client_id IS NOT NULL"),
        )


def downgrade() -> None:
    for table in reversed(TABLES):
        op.drop_index(f"uq_{table}_client_id", table_name=table)
        op.drop_column(table, "client_id")
