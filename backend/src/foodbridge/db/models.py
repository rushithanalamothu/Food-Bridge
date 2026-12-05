"""Intake-owned persistence plus the minimal shared identity/outbox foundation."""

from datetime import datetime
from decimal import Decimal
from uuid import UUID, uuid4

from geoalchemy2 import Geography
from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Integer,
    LargeBinary,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, mapped_column

from foodbridge.db.base import Base


class Organization(Base):
    __tablename__ = "organizations"
    id: Mapped[UUID] = mapped_column(PGUUID, primary_key=True, default=uuid4)
    name: Mapped[str] = mapped_column(String(200))
    address: Mapped[str] = mapped_column(String(500))
    timezone: Mapped[str] = mapped_column(String(100))
    location = mapped_column(Geography("POINT", srid=4326, spatial_index=True), nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    # Added by a member after signing in (not by an administrator) and not yet reviewed.
    needs_review: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    registered_by_user_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("users.id", name="fk_organizations_registered_by_user_id", use_alter=True),
        nullable=True,
    )


class User(Base):
    __tablename__ = "users"
    id: Mapped[UUID] = mapped_column(PGUUID, primary_key=True, default=uuid4)
    oidc_subject: Mapped[str] = mapped_column(String(500), unique=True)
    display_name: Mapped[str] = mapped_column(String(200))
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    platform_admin: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # The organization the person joined or added. It grants no role by itself.
    organization_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("organizations.id", name="fk_users_organization_id"), nullable=True, index=True
    )


class Membership(Base):
    __tablename__ = "memberships"
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id"), primary_key=True)
    organization_id: Mapped[UUID] = mapped_column(ForeignKey("organizations.id"), primary_key=True)
    role: Mapped[str] = mapped_column(String(30), primary_key=True)


class DonationDraft(Base):
    __tablename__ = "donation_drafts"
    __table_args__ = (
        CheckConstraint("version >= 1", name="version_positive"),
        CheckConstraint("status IN ('review_required','confirmed')", name="draft_status"),
    )
    id: Mapped[UUID] = mapped_column(PGUUID, primary_key=True, default=uuid4)
    donor_organization_id: Mapped[UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    description: Mapped[str] = mapped_column(Text)
    pickup_location: Mapped[dict] = mapped_column(JSONB)
    extraction: Mapped[dict] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(30), default="review_required")
    version: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class Donation(Base):
    __tablename__ = "donations"
    __table_args__ = (
        CheckConstraint("version >= 1", name="version_positive"),
        CheckConstraint("quantity_kg > 0", name="quantity_positive"),
        CheckConstraint(
            "pickup_end > pickup_start AND safe_use_by >= pickup_end", name="time_order"
        ),
    )
    id: Mapped[UUID] = mapped_column(PGUUID, primary_key=True, default=uuid4)
    draft_id: Mapped[UUID] = mapped_column(ForeignKey("donation_drafts.id"), unique=True)
    donor_organization_id: Mapped[UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    confirmed_data: Mapped[dict] = mapped_column(JSONB)
    quantity_kg: Mapped[Decimal] = mapped_column(Numeric(12, 3))
    pickup_start: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    pickup_end: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    safe_use_by: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    status: Mapped[str] = mapped_column(String(30), default="submitted")
    version: Mapped[int] = mapped_column(Integer, default=1)
    matching_round: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)


class DonationPhoto(Base):
    """Photo metadata. Bytes live in the configured PhotoStore under ``storage_key``."""

    __tablename__ = "donation_photos"
    __table_args__ = (
        UniqueConstraint("draft_id", "sha256", name="uq_donation_photos_draft_sha256"),
        CheckConstraint("size_bytes > 0", name="size_positive"),
        CheckConstraint(
            "content_type IN ('image/jpeg','image/png','image/webp')", name="photo_type"
        ),
    )
    id: Mapped[UUID] = mapped_column(PGUUID, primary_key=True, default=uuid4)
    draft_id: Mapped[UUID] = mapped_column(ForeignKey("donation_drafts.id"), index=True)
    donation_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("donations.id"), nullable=True, index=True
    )
    donor_organization_id: Mapped[UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    storage_key: Mapped[str] = mapped_column(String(200), unique=True)
    content_type: Mapped[str] = mapped_column(String(30))
    size_bytes: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class PhotoBlob(Base):
    """Bytes for the PostgreSQL PhotoStore. An object-store backend leaves this table unused."""

    __tablename__ = "photo_blobs"
    key: Mapped[str] = mapped_column(String(200), primary_key=True)
    data: Mapped[bytes] = mapped_column(LargeBinary)


class StatusHistory(Base):
    __tablename__ = "status_history"
    __table_args__ = (UniqueConstraint("donation_id", "aggregate_version"),)
    id: Mapped[UUID] = mapped_column(PGUUID, primary_key=True, default=uuid4)
    donation_id: Mapped[UUID] = mapped_column(ForeignKey("donations.id"))
    aggregate_version: Mapped[int] = mapped_column(Integer)
    previous_status: Mapped[str | None] = mapped_column(String(30))
    next_status: Mapped[str] = mapped_column(String(30))
    actor_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id"))
    reason: Mapped[str] = mapped_column(String(100))
    correlation_id: Mapped[UUID] = mapped_column(PGUUID)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class OutboxEvent(Base):
    __tablename__ = "outbox_events"
    __table_args__ = (UniqueConstraint("aggregate_id", "aggregate_version", "event_type"),)
    event_id: Mapped[UUID] = mapped_column(PGUUID, primary_key=True, default=uuid4)
    aggregate_id: Mapped[UUID] = mapped_column(PGUUID, index=True)
    aggregate_version: Mapped[int] = mapped_column(Integer)
    event_type: Mapped[str] = mapped_column(String(100))
    envelope: Mapped[dict] = mapped_column(JSONB)
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    stream_published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    audience: Mapped[list | None] = mapped_column(JSONB)


class IdempotencyRecord(Base):
    __tablename__ = "idempotency_records"
    actor_id: Mapped[UUID] = mapped_column(ForeignKey("users.id"), primary_key=True)
    action: Mapped[str] = mapped_column(String(100), primary_key=True)
    key: Mapped[UUID] = mapped_column(PGUUID, primary_key=True)
    request_hash: Mapped[str] = mapped_column(String(64))
    response: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class IntakeEvaluation(Base):
    __tablename__ = "intake_evaluations"
    id: Mapped[UUID] = mapped_column(PGUUID, primary_key=True, default=uuid4)
    donor_organization_id: Mapped[UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    donation_id: Mapped[UUID] = mapped_column(ForeignKey("donations.id"))
    batch: Mapped[dict] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(30), default="pending")
    result: Mapped[dict | None] = mapped_column(JSONB)
    failure_code: Mapped[str | None] = mapped_column(String(100))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
