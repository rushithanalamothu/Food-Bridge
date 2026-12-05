"""Add donor-uploaded donation photos and their PostgreSQL byte store.

Revision ID: c3d5e7f9a1b2
Revises: b7e3f1a9c2d4

Additive. ``donation_photos`` holds metadata and the draft/donation link that the minimum-photo
rule checks at confirmation. ``photo_blobs`` holds the bytes for the default PostgreSQL photo
store; an object-store backend keeps the metadata table and leaves this one empty.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "c3d5e7f9a1b2"
down_revision = "b7e3f1a9c2d4"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "photo_blobs",
        sa.Column("key", sa.String(200), nullable=False),
        sa.Column("data", sa.LargeBinary(), nullable=False),
        sa.PrimaryKeyConstraint("key", name=op.f("pk_photo_blobs")),
    )
    op.create_table(
        "donation_photos",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("draft_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("donation_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("donor_organization_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("storage_key", sa.String(200), nullable=False),
        sa.Column("content_type", sa.String(30), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("size_bytes > 0", name=op.f("ck_donation_photos_size_positive")),
        sa.CheckConstraint(
            "content_type IN ('image/jpeg','image/png','image/webp')",
            name=op.f("ck_donation_photos_photo_type"),
        ),
        sa.ForeignKeyConstraint(
            ["draft_id"],
            ["donation_drafts.id"],
            name=op.f("fk_donation_photos_draft_id_donation_drafts"),
        ),
        sa.ForeignKeyConstraint(
            ["donation_id"],
            ["donations.id"],
            name=op.f("fk_donation_photos_donation_id_donations"),
        ),
        sa.ForeignKeyConstraint(
            ["donor_organization_id"],
            ["organizations.id"],
            name=op.f("fk_donation_photos_donor_organization_id_organizations"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_donation_photos")),
        sa.UniqueConstraint("draft_id", "sha256", name="uq_donation_photos_draft_sha256"),
        sa.UniqueConstraint("storage_key", name=op.f("uq_donation_photos_storage_key")),
    )
    op.create_index(op.f("ix_donation_photos_draft_id"), "donation_photos", ["draft_id"])
    op.create_index(op.f("ix_donation_photos_donation_id"), "donation_photos", ["donation_id"])
    op.create_index(
        op.f("ix_donation_photos_donor_organization_id"),
        "donation_photos",
        ["donor_organization_id"],
    )


def downgrade():
    op.drop_index(op.f("ix_donation_photos_donor_organization_id"), table_name="donation_photos")
    op.drop_index(op.f("ix_donation_photos_donation_id"), table_name="donation_photos")
    op.drop_index(op.f("ix_donation_photos_draft_id"), table_name="donation_photos")
    op.drop_table("donation_photos")
    op.drop_table("photo_blobs")
