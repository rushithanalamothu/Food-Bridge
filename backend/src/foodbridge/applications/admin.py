"""Platform admin console and role-aware personal Home dashboard services.

Platform administration belongs to a user account (``User.platform_admin``), not to an
organization membership: an administrator need not be a donor, recipient, driver or operator.
Every admin operation re-verifies that flag inside its transaction, mutations are idempotent,
and each change writes an immutable AdminAuditLog entry without credentials or raw contact
values.
"""

import asyncio
import base64
import json
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from geoalchemy2 import Geometry
from redis import Redis
from redis.exceptions import RedisError
from sqlalchemy import cast, func, select, tuple_
from sqlalchemy.exc import OperationalError

from foodbridge import __version__
from foodbridge.agents.intake.service import utcnow
from foodbridge.applications.service import ApplicationService
from foodbridge.db.health import check_dependencies
from foodbridge.db.models import Donation, Membership, Organization, OutboxEvent, User
from foodbridge.db.session import session_factory
from foodbridge.db.workflow import command, snapshot
from foodbridge.db.workflow_models import (
    AdminAuditLog,
    Assignment,
    Capacity,
    Driver,
    Impact,
    MatchOffer,
    Notification,
    NotificationContact,
    RecipientState,
    Reservation,
    TaskFailure,
    WorkflowStep,
)
from foodbridge.domain.contracts import Location, PickupWindow, RecipientProfile
from foodbridge.domain.errors import AppError
from foodbridge.domain.intake import DriverFacts
from foodbridge.domain.states import TRANSITIONS
from foodbridge.domain.workflow import (
    AccountOrganizationRef,
    AdminAuditLogPage,
    AdminAuditLogRead,
    AdminContactSummary,
    AdminOrganizationList,
    AdminOrganizationRead,
    AdminUserList,
    AdminUserRead,
    AgentQueueHealth,
    DonorDashboardSummary,
    DriverDashboardSummary,
    HomeDashboardRead,
    OperationsDashboardSummary,
    RecipientDashboardSummary,
    ServiceHealthItem,
    SessionMembership,
    SystemHealthRead,
    WeeklyDelivery,
)
from foodbridge.integrations.email import valid_email

AGENT_QUEUES = ("intake", "matching", "orchestrator", "reservation")
TERMINAL_STATUS_VALUES = tuple(
    status.value for status, targets in TRANSITIONS.items() if not targets
)


@dataclass(frozen=True)
class PlatformAdminActor:
    """A signed-in user acting with platform administration rights (no organization scope)."""

    user_id: UUID


def resolve_platform_admin(database_url: str, subject: str) -> PlatformAdminActor:
    with session_factory(database_url)() as session:
        user_id = session.scalar(
            select(User.id).where(
                User.oidc_subject == subject,
                User.active.is_(True),
                User.platform_admin.is_(True),
            )
        )
    if user_id is None:
        raise AppError(
            "platform_admin_required",
            "Platform administrator access is required for this control.",
            403,
        )
    return PlatformAdminActor(user_id=user_id)


def require_platform_admin(session, actor) -> User:
    user = session.get(User, actor.user_id)
    if user is None or not user.active or not user.platform_admin:
        raise AppError(
            "platform_admin_required",
            "Platform administrator access is required for this control.",
            403,
        )
    return user


def record_admin_audit(
    session,
    *,
    actor_user_id: UUID,
    action: str,
    target_type: str,
    target_id: str,
    before_state: dict | None,
    after_state: dict | None,
    reason: str | None,
    correlation_id: UUID,
    occurred_at: datetime,
) -> None:
    session.add(
        AdminAuditLog(
            id=uuid4(),
            actor_user_id=actor_user_id,
            action=action,
            target_type=target_type,
            target_id=target_id,
            before_state=before_state,
            after_state=after_state,
            reason=reason.strip() if reason and reason.strip() else None,
            correlation_id=correlation_id,
            occurred_at=occurred_at,
        )
    )


def account_organization_ref(
    session, organization_id: UUID | None
) -> AccountOrganizationRef | None:
    """The organization an account joined or added; ``None`` until they choose one."""
    if organization_id is None:
        return None
    org = session.get(Organization, organization_id)
    if org is None:
        return None
    return AccountOrganizationRef(
        id=org.id, name=org.name, active=org.active, needs_review=org.needs_review
    )


def _user_view(session, user: User) -> AdminUserRead:
    memberships = session.execute(
        select(Membership, Organization.name)
        .join(Organization, Organization.id == Membership.organization_id)
        .where(Membership.user_id == user.id)
        .order_by(Organization.name, Membership.role)
    ).all()
    contact = session.get(NotificationContact, user.id)
    return AdminUserRead(
        id=user.id,
        oidc_subject=user.oidc_subject,
        display_name=user.display_name,
        active=user.active,
        platform_admin=user.platform_admin,
        organization=account_organization_ref(session, user.organization_id),
        memberships=[
            SessionMembership(
                organization_id=membership.organization_id,
                organization_name=org_name,
                role=membership.role,
            )
            for membership, org_name in memberships
        ],
        notification_contact=(
            AdminContactSummary(
                email=contact.email,
                enabled=contact.enabled,
                version=contact.version,
                updated_at=contact.updated_at,
            )
            if contact is not None
            else None
        ),
    )


def _organization_view(session, org_id: UUID) -> AdminOrganizationRead:
    row = session.execute(
        select(
            Organization,
            func.ST_Y(cast(Organization.location, Geometry("POINT", srid=4326))),
            func.ST_X(cast(Organization.location, Geometry("POINT", srid=4326))),
        ).where(Organization.id == org_id)
    ).first()
    if row is None:
        raise AppError("not_found", "Organization not found.", 404)
    org, latitude, longitude = row
    member_count = (
        session.scalar(
            select(func.count(func.distinct(Membership.user_id))).where(
                Membership.organization_id == org.id
            )
        )
        or 0
    )
    roles_present = sorted(
        set(
            session.scalars(
                select(Membership.role).where(Membership.organization_id == org.id)
            ).all()
        )
    )
    recipient = session.get(RecipientState, org.id)
    driver_count = (
        session.scalar(
            select(func.count()).select_from(Driver).where(Driver.organization_id == org.id)
        )
        or 0
    )
    donation_count = (
        session.scalar(
            select(func.count())
            .select_from(Donation)
            .where(Donation.donor_organization_id == org.id)
        )
        or 0
    )
    return AdminOrganizationRead(
        id=org.id,
        name=org.name,
        address=org.address,
        timezone=org.timezone,
        latitude=float(latitude),
        longitude=float(longitude),
        active=org.active,
        member_count=member_count,
        roles_present=roles_present,
        has_recipient_profile=recipient is not None,
        recipient_verified=bool(recipient.verified) if recipient is not None else False,
        driver_count=driver_count,
        donation_count=donation_count,
        needs_review=org.needs_review,
        registered_by_display_name=(
            session.scalar(select(User.display_name).where(User.id == org.registered_by_user_id))
            if org.registered_by_user_id is not None
            else None
        ),
    )


def _inspect_celery_queues(redis_url: str) -> dict[str, int]:
    """Bounded worker inspection; returns zero counts cleanly when workers are offline."""
    counts = {queue: 0 for queue in AGENT_QUEUES}
    try:
        from foodbridge.agents.celery_app import celery_app

        celery_app.conf.broker_url = redis_url
        active = celery_app.control.inspect(timeout=0.5).active_queues() or {}
        for queues in active.values():
            for entry in queues or []:
                name = entry.get("name") if isinstance(entry, dict) else None
                if name in counts:
                    counts[name] += 1
    except Exception:
        return counts
    return counts


def _probe_identity(settings) -> ServiceHealthItem:
    if not settings.browser_auth_enabled:
        return ServiceHealthItem(
            name="identity",
            status="not_configured",
            detail="Browser OIDC login disabled (local demo mode)",
        )
    try:
        from foodbridge.auth.browser import discovery

        discovery(settings.oidc_issuer, settings.oidc_backchannel_base_url)
        return ServiceHealthItem(
            name="identity",
            status="ok",
            detail="OIDC discovery reachable",
        )
    except AppError:
        return ServiceHealthItem(
            name="identity",
            status="unavailable",
            detail="Identity provider discovery failed",
        )


def _probe_redis_queues(redis_url: str) -> dict[str, int] | None:
    try:
        with Redis.from_url(redis_url, socket_connect_timeout=2, socket_timeout=2) as client:
            return {queue: int(client.llen(queue)) for queue in AGENT_QUEUES}
    except (RedisError, OSError, ValueError):
        return None


def _ensure_recipient_profile(session, org: Organization, now: datetime) -> None:
    """Provision baseline receiving profile and capacity rows on first recipient grant."""
    if session.get(RecipientState, org.id) is not None:
        return
    coords = session.execute(
        select(
            func.ST_Y(cast(Organization.location, Geometry("POINT", srid=4326))),
            func.ST_X(cast(Organization.location, Geometry("POINT", srid=4326))),
        ).where(Organization.id == org.id)
    ).one()
    latitude, longitude = float(coords[0]), float(coords[1])
    accepted_storage = ["ambient", "chilled"]
    profile = RecipientProfile(
        organization_id=org.id,
        location=Location(
            address=org.address,
            latitude=latitude,
            longitude=longitude,
            timezone=org.timezone,
        ),
        accepted_categories=["prepared_meals", "produce", "bakery"],
        accepted_storage=accepted_storage,
        available_capacity_kg_by_storage={storage: 0 for storage in accepted_storage},
        rejected_allergens=[],
        required_dietary_tags=[],
        receiving_window=PickupWindow(start=now, end=now + timedelta(days=7)),
        version=1,
    )
    session.add(
        RecipientState(
            organization_id=org.id,
            profile=profile.model_dump(mode="json"),
            version=1,
            verified=True,
        )
    )
    for storage in accepted_storage:
        if session.get(Capacity, (org.id, storage)) is None:
            session.add(
                Capacity(
                    organization_id=org.id,
                    storage=storage,
                    reported_free_kg=Decimal("0"),
                    committed_inbound_kg=Decimal("0"),
                    version=1,
                )
            )


def _ensure_driver_profile(session, user_id: UUID, org_id: UUID, now: datetime) -> None:
    """Provision a baseline driver record when an admin grants the driver role."""
    existing = session.scalar(select(Driver).where(Driver.user_id == user_id))
    if existing is not None:
        return
    driver_id = uuid4()
    facts = DriverFacts(
        id=driver_id,
        available=True,
        window=PickupWindow(start=now, end=now + timedelta(days=7)),
        capacity_kg=50,
        storage_types=["ambient", "chilled"],
        to_pickup_time_s=0,
    )
    session.add(
        Driver(
            id=driver_id,
            user_id=user_id,
            organization_id=org_id,
            facts=facts.model_dump(mode="json"),
            version=1,
        )
    )


class AdminService:
    def __init__(self, database_url: str, clock=utcnow):
        self.sessions = session_factory(database_url)
        self.clock = clock

    def list_users(self, actor) -> AdminUserList:
        with self.sessions() as session:
            require_platform_admin(session, actor)
            users = list(session.scalars(select(User).order_by(User.display_name, User.id)))
            return AdminUserList(items=[_user_view(session, user) for user in users])

    def grant_membership(self, actor, user_id: UUID, body, key: UUID, correlation_id: UUID):
        def apply(session, now):
            require_platform_admin(session, actor)
            user = session.get(User, user_id, with_for_update=True)
            if user is None:
                raise AppError("not_found", "User not found.", 404)
            if not user.active:
                raise AppError("user_inactive", "Activate the user before granting roles.", 409)
            org = session.get(Organization, body.organization_id, with_for_update=True)
            if org is None or not org.active:
                raise AppError("organization_unavailable", "Active organization required.", 404)
            existing = session.get(Membership, (user.id, org.id, body.role))
            if user.organization_id is None:
                # Accounts that never chose an organization belong to the first one granted.
                user.organization_id = org.id
            if org.needs_review:
                # Granting a role at a member-added organization is the administrator's review.
                org.needs_review = False
                record_admin_audit(
                    session,
                    actor_user_id=actor.user_id,
                    action="organization.reviewed",
                    target_type="organization",
                    target_id=str(org.id),
                    before_state={"needs_review": True},
                    after_state={"needs_review": False, "name": org.name},
                    reason=None,
                    correlation_id=correlation_id,
                    occurred_at=now,
                )
            if existing is None:
                session.add(Membership(user_id=user.id, organization_id=org.id, role=body.role))
                session.flush()
                record_admin_audit(
                    session,
                    actor_user_id=actor.user_id,
                    action="membership.granted",
                    target_type="membership",
                    target_id=f"{user.id}:{org.id}:{body.role}",
                    before_state={"granted": False},
                    after_state={
                        "granted": True,
                        "user_id": str(user.id),
                        "organization_id": str(org.id),
                        "organization_name": org.name,
                        "role": body.role,
                    },
                    reason=body.reason,
                    correlation_id=correlation_id,
                    occurred_at=now,
                )
            if body.role == "recipient":
                _ensure_recipient_profile(session, org, now)
                session.flush()
            elif body.role == "driver":
                _ensure_driver_profile(session, user.id, org.id, now)
                session.flush()
            return _user_view(session, user).model_dump(mode="json")

        return command(
            self.sessions,
            actor,
            f"POST /api/v1/admin/users/{user_id}/memberships",
            key,
            body.model_dump(mode="json"),
            self.clock,
            apply,
        )

    def revoke_membership(self, actor, user_id: UUID, body, key: UUID, correlation_id: UUID):
        def apply(session, now):
            require_platform_admin(session, actor)
            user = session.get(User, user_id, with_for_update=True)
            if user is None:
                raise AppError("not_found", "User not found.", 404)
            existing = session.get(Membership, (user.id, body.organization_id, body.role))
            if existing is not None:
                org = session.get(Organization, body.organization_id)
                session.delete(existing)
                session.flush()
                record_admin_audit(
                    session,
                    actor_user_id=actor.user_id,
                    action="membership.revoked",
                    target_type="membership",
                    target_id=f"{user.id}:{body.organization_id}:{body.role}",
                    before_state={
                        "granted": True,
                        "user_id": str(user.id),
                        "organization_id": str(body.organization_id),
                        "organization_name": org.name if org else str(body.organization_id),
                        "role": body.role,
                    },
                    after_state={"granted": False},
                    reason=body.reason,
                    correlation_id=correlation_id,
                    occurred_at=now,
                )
            return _user_view(session, user).model_dump(mode="json")

        return command(
            self.sessions,
            actor,
            f"POST /api/v1/admin/users/{user_id}/memberships/revoke",
            key,
            body.model_dump(mode="json"),
            self.clock,
            apply,
        )

    def update_user_status(self, actor, user_id: UUID, body, key: UUID, correlation_id: UUID):
        def apply(session, now):
            require_platform_admin(session, actor)
            user = session.get(User, user_id, with_for_update=True)
            if user is None:
                raise AppError("not_found", "User not found.", 404)
            if user.id == actor.user_id and (not body.active or body.platform_admin is False):
                raise AppError(
                    "self_lockout_prevented",
                    "You cannot deactivate your own account or remove your own admin access.",
                    409,
                )
            before = {"active": user.active, "platform_admin": user.platform_admin}
            user.active = body.active
            if body.platform_admin is not None:
                user.platform_admin = body.platform_admin
            after = {"active": user.active, "platform_admin": user.platform_admin}
            if before != after:
                session.flush()
                record_admin_audit(
                    session,
                    actor_user_id=actor.user_id,
                    action="user.updated",
                    target_type="user",
                    target_id=str(user.id),
                    before_state=before,
                    after_state=after,
                    reason=body.reason,
                    correlation_id=correlation_id,
                    occurred_at=now,
                )
            return _user_view(session, user).model_dump(mode="json")

        return command(
            self.sessions,
            actor,
            f"POST /api/v1/admin/users/{user_id}/status",
            key,
            body.model_dump(mode="json"),
            self.clock,
            apply,
        )

    def update_user_contact(self, actor, user_id: UUID, body, key: UUID, correlation_id: UUID):
        try:
            valid_email(body.email)
        except ValueError as exc:
            raise AppError("invalid_email", "Provide a valid email address.", 422) from exc

        def apply(session, now):
            require_platform_admin(session, actor)
            user = session.get(User, user_id, with_for_update=True)
            if user is None:
                raise AppError("not_found", "User not found.", 404)
            contact = session.get(NotificationContact, user.id, with_for_update=True)
            before = (
                {"configured": True, "enabled": contact.enabled, "version": contact.version}
                if contact is not None
                else {"configured": False, "enabled": False}
            )
            if contact is None:
                contact = NotificationContact(
                    user_id=user.id,
                    email=body.email.strip(),
                    enabled=body.enabled,
                    version=1,
                    updated_at=now,
                )
                session.add(contact)
            else:
                contact.email = body.email.strip()
                contact.enabled = body.enabled
                contact.version += 1
                contact.updated_at = now
            session.flush()
            record_admin_audit(
                session,
                actor_user_id=actor.user_id,
                action="contact.updated",
                target_type="user",
                target_id=str(user.id),
                before_state=before,
                after_state={
                    "configured": True,
                    "enabled": contact.enabled,
                    "version": contact.version,
                },
                reason=body.reason,
                correlation_id=correlation_id,
                occurred_at=now,
            )
            return _user_view(session, user).model_dump(mode="json")

        return command(
            self.sessions,
            actor,
            f"POST /api/v1/admin/users/{user_id}/contact",
            key,
            body.model_dump(mode="json"),
            self.clock,
            apply,
        )

    def list_organizations(self, actor) -> AdminOrganizationList:
        with self.sessions() as session:
            require_platform_admin(session, actor)
            org_ids = list(
                session.scalars(
                    select(Organization.id).order_by(Organization.name, Organization.id)
                )
            )
            return AdminOrganizationList(
                items=[_organization_view(session, org_id) for org_id in org_ids]
            )

    def create_organization(self, actor, body, key: UUID, correlation_id: UUID):
        try:
            ZoneInfo(body.timezone.strip())
        except ZoneInfoNotFoundError as exc:
            raise AppError(
                "invalid_timezone",
                "Use a valid IANA timezone such as America/Los_Angeles.",
                422,
            ) from exc

        def apply(session, now):
            require_platform_admin(session, actor)
            name = body.name.strip()
            address = body.address.strip()
            timezone = body.timezone.strip()
            if len(name) < 2 or len(address) < 3:
                raise AppError("invalid_organization", "Name and address are required.", 422)
            org_id = uuid4()
            org = Organization(
                id=org_id,
                name=name,
                address=address,
                timezone=timezone,
                location=f"SRID=4326;POINT({body.longitude} {body.latitude})",
                active=True,
            )
            session.add(org)
            session.flush()
            record_admin_audit(
                session,
                actor_user_id=actor.user_id,
                action="organization.created",
                target_type="organization",
                target_id=str(org_id),
                before_state=None,
                after_state={"name": name, "timezone": timezone, "active": True},
                reason=body.reason,
                correlation_id=correlation_id,
                occurred_at=now,
            )
            return _organization_view(session, org_id).model_dump(mode="json")

        return command(
            self.sessions,
            actor,
            "POST /api/v1/admin/organizations",
            key,
            body.model_dump(mode="json"),
            self.clock,
            apply,
        )

    def update_organization_status(
        self, actor, org_id: UUID, body, key: UUID, correlation_id: UUID
    ):
        def apply(session, now):
            require_platform_admin(session, actor)
            org = session.get(Organization, org_id, with_for_update=True)
            if org is None:
                raise AppError("not_found", "Organization not found.", 404)
            before = {"active": org.active, "name": org.name}
            org.active = body.active
            after = {"active": org.active, "name": org.name}
            if before != after:
                session.flush()
                record_admin_audit(
                    session,
                    actor_user_id=actor.user_id,
                    action="organization.updated",
                    target_type="organization",
                    target_id=str(org.id),
                    before_state=before,
                    after_state=after,
                    reason=body.reason,
                    correlation_id=correlation_id,
                    occurred_at=now,
                )
            return _organization_view(session, org.id).model_dump(mode="json")

        return command(
            self.sessions,
            actor,
            f"POST /api/v1/admin/organizations/{org_id}/status",
            key,
            body.model_dump(mode="json"),
            self.clock,
            apply,
        )

    def list_audit_logs(
        self, actor, *, limit: int = 25, cursor: str | None = None, action: str | None = None
    ) -> AdminAuditLogPage:
        with self.sessions() as session:
            require_platform_admin(session, actor)
            query = select(AdminAuditLog)
            if action:
                query = query.where(AdminAuditLog.action == action)
            if cursor:
                try:
                    decoded = json.loads(base64.urlsafe_b64decode(cursor.encode()))
                    stamp, identifier = datetime.fromisoformat(decoded[0]), UUID(decoded[1])
                    if stamp.tzinfo is None:
                        raise ValueError
                except (ValueError, TypeError, IndexError, KeyError) as exc:
                    raise AppError("invalid_cursor", "Invalid page cursor.", 400) from exc
                query = query.where(
                    tuple_(AdminAuditLog.occurred_at, AdminAuditLog.id) < tuple_(stamp, identifier)
                )
            rows = list(
                session.scalars(
                    query.order_by(AdminAuditLog.occurred_at.desc(), AdminAuditLog.id.desc()).limit(
                        limit + 1
                    )
                )
            )
            has_more = len(rows) > limit
            rows = rows[:limit]
            actor_ids = {row.actor_user_id for row in rows}
            names = (
                dict(
                    session.execute(
                        select(User.id, User.display_name).where(User.id.in_(actor_ids))
                    ).all()
                )
                if actor_ids
                else {}
            )
            next_cursor = (
                base64.urlsafe_b64encode(
                    json.dumps([rows[-1].occurred_at.isoformat(), str(rows[-1].id)]).encode()
                ).decode()
                if has_more
                else None
            )
            return AdminAuditLogPage(
                items=[
                    AdminAuditLogRead(
                        id=row.id,
                        actor_user_id=row.actor_user_id,
                        actor_display_name=names.get(row.actor_user_id, "Administrator"),
                        action=row.action,
                        target_type=row.target_type,
                        target_id=row.target_id,
                        before_state=row.before_state,
                        after_state=row.after_state,
                        reason=row.reason,
                        correlation_id=row.correlation_id,
                        occurred_at=row.occurred_at,
                    )
                    for row in rows
                ],
                next_cursor=next_cursor,
            )

    async def system_health(self, actor, settings) -> SystemHealthRead:
        def load_db_metrics():
            with self.sessions() as session:
                require_platform_admin(session, actor)
                outbox_pending = (
                    session.scalar(
                        select(func.count())
                        .select_from(OutboxEvent)
                        .where(OutboxEvent.published_at.is_(None))
                    )
                    or 0
                )
                due = session.scalar(
                    select(func.min(WorkflowStep.next_attempt_at)).where(
                        WorkflowStep.status == "pending"
                    )
                )
                now = self.clock()
                overdue_s = max(0.0, (now - due).total_seconds()) if due else 0.0
                steps_by_status = {
                    status: int(
                        session.scalar(
                            select(func.count())
                            .select_from(WorkflowStep)
                            .where(WorkflowStep.status == status)
                        )
                        or 0
                    )
                    for status in ("pending", "running", "completed", "stale", "failed")
                }
                notifications_by_status = {
                    status: int(
                        session.scalar(
                            select(func.count())
                            .select_from(Notification)
                            .where(Notification.status == status)
                        )
                        or 0
                    )
                    for status in ("pending", "sending", "sent", "failed")
                }
                open_failures = session.scalar(select(func.count()).select_from(TaskFailure)) or 0
                return (
                    int(outbox_pending),
                    float(overdue_s),
                    steps_by_status,
                    notifications_by_status,
                    int(open_failures),
                    now,
                )

        (
            outbox_pending,
            overdue_s,
            steps_by_status,
            notifications_by_status,
            open_failures,
            checked_at,
        ) = await asyncio.to_thread(load_db_metrics)

        dependencies, identity_item, queue_depths = await asyncio.gather(
            check_dependencies(settings),
            asyncio.to_thread(_probe_identity, settings),
            asyncio.to_thread(_probe_redis_queues, settings.redis_url),
        )
        worker_counts = (
            await asyncio.to_thread(_inspect_celery_queues, settings.redis_url)
            if dependencies["redis"] == "ok"
            else {queue: 0 for queue in AGENT_QUEUES}
        )
        services = [
            ServiceHealthItem(name="api", status="ok", detail=f"FoodBridge API {__version__}"),
            ServiceHealthItem(
                name="database",
                status=dependencies["database"],
                detail=(
                    "PostgreSQL + PostGIS reachable"
                    if dependencies["database"] == "ok"
                    else "Database check failed"
                ),
            ),
            ServiceHealthItem(
                name="redis",
                status=dependencies["redis"],
                detail=(
                    "Redis broker & session store reachable"
                    if dependencies["redis"] == "ok"
                    else "Redis ping failed"
                ),
            ),
            identity_item,
        ]
        agents: list[AgentQueueHealth] = []
        for queue in AGENT_QUEUES:
            if dependencies["redis"] != "ok" or queue_depths is None:
                agents.append(
                    AgentQueueHealth(
                        queue=queue, queue_depth=0, workers_online=0, status="unavailable"
                    )
                )
            else:
                depth = queue_depths[queue]
                workers = worker_counts[queue]
                status = "ok" if workers > 0 and depth < 50 else "degraded"
                agents.append(
                    AgentQueueHealth(
                        queue=queue, queue_depth=depth, workers_online=workers, status=status
                    )
                )

        if dependencies["database"] != "ok" or dependencies["redis"] != "ok":
            overall = "unavailable"
        elif (
            identity_item.status == "unavailable"
            or any(agent.status != "ok" for agent in agents)
            or open_failures > 0
            or overdue_s > 60
        ):
            overall = "degraded"
        else:
            overall = "ok"

        return SystemHealthRead(
            overall_status=overall,
            api_version=__version__,
            checked_at=checked_at,
            services=services,
            agents=agents,
            outbox_pending=outbox_pending,
            workflow_overdue_seconds=round(overdue_s, 1),
            steps_by_status=steps_by_status,
            notifications_by_status=notifications_by_status,
            open_failures=open_failures,
            grafana_url=settings.observability_grafana_url,
        )


DELIVERY_TREND_WEEKS = 8


def week_start(moment: datetime) -> date:
    """Monday of the UTC week containing ``moment``."""
    day = moment.astimezone(UTC).date()
    return day - timedelta(days=day.weekday())


def delivery_trend_start(now: datetime, weeks: int = DELIVERY_TREND_WEEKS) -> datetime:
    first_week = week_start(now) - timedelta(weeks=weeks - 1)
    return datetime.combine(first_week, time.min, tzinfo=UTC)


def weekly_deliveries(
    rows, now: datetime, weeks: int = DELIVERY_TREND_WEEKS
) -> list[WeeklyDelivery]:
    """Bucket ``(delivered_at, quantity_kg)`` rows into the last ``weeks`` UTC weeks.

    Every week is present, oldest first, so a quiet week reads as zero rather than a gap.
    The last bucket is the current week so far. Rows outside the window are ignored.
    """
    current = week_start(now)
    starts = [current - timedelta(weeks=weeks - 1 - index) for index in range(weeks)]
    totals = {start: [Decimal(0), 0] for start in starts}
    for delivered_at, quantity_kg in rows:
        bucket = totals.get(week_start(delivered_at))
        if bucket is not None:
            bucket[0] += Decimal(quantity_kg)
            bucket[1] += 1
    return [
        WeeklyDelivery(
            week_start=start,
            delivered_kg=float(round(totals[start][0], 3)),
            delivered_count=totals[start][1],
        )
        for start in starts
    ]


class DashboardService:
    def __init__(self, database_url: str, clock=utcnow):
        self.sessions = session_factory(database_url)
        self.clock = clock
        self.app_service = ApplicationService(database_url, clock)

    def home_dashboard(self, subject: str) -> HomeDashboardRead:
        now = self.clock()
        with self.sessions() as session:
            user = session.scalar(select(User).where(User.oidc_subject == subject))
            if user is None or not user.active:
                return HomeDashboardRead(
                    display_name="FoodBridge member",
                    platform_admin=False,
                    memberships=[],
                )
            rows = session.execute(
                select(Membership, Organization)
                .join(Organization, Organization.id == Membership.organization_id)
                .where(Membership.user_id == user.id, Organization.active.is_(True))
                .order_by(Organization.name, Membership.role)
            ).all()
            memberships = [
                SessionMembership(
                    organization_id=org.id,
                    organization_name=org.name,
                    role=membership.role,
                )
                for membership, org in rows
            ]
            orgs_by_role: dict[str, list[UUID]] = {
                "donor": [],
                "recipient": [],
                "driver": [],
                "operator": [],
            }
            for membership, org in rows:
                if membership.role in orgs_by_role:
                    orgs_by_role[membership.role].append(org.id)

            donor_summary = None
            if orgs_by_role["donor"]:
                donor_orgs = orgs_by_role["donor"]
                active_count = (
                    session.scalar(
                        select(func.count())
                        .select_from(Donation)
                        .where(
                            Donation.donor_organization_id.in_(donor_orgs),
                            Donation.status.not_in(TERMINAL_STATUS_VALUES),
                        )
                    )
                    or 0
                )
                delivered_kg, delivered_count = session.execute(
                    select(func.coalesce(func.sum(Impact.quantity_kg), 0), func.count())
                    .join(Donation, Donation.id == Impact.donation_id)
                    .where(Donation.donor_organization_id.in_(donor_orgs))
                ).one()
                recent = list(
                    session.scalars(
                        select(Donation)
                        .where(Donation.donor_organization_id.in_(donor_orgs))
                        .order_by(Donation.created_at.desc(), Donation.id.desc())
                        .limit(5)
                    )
                )
                donor_summary = DonorDashboardSummary(
                    active_donations_count=int(active_count),
                    delivered_count=int(delivered_count),
                    delivered_kg=float(delivered_kg),
                    recent_donations=[snapshot(item, now) for item in recent],
                )

            recipient_summary = None
            if orgs_by_role["recipient"]:
                recipient_orgs = orgs_by_role["recipient"]
                pending_offers_rows = list(
                    session.scalars(
                        select(MatchOffer)
                        .where(
                            MatchOffer.recipient_organization_id.in_(recipient_orgs),
                            MatchOffer.status == "offered",
                            MatchOffer.expires_at > now,
                        )
                        .order_by(MatchOffer.expires_at.asc(), MatchOffer.id.asc())
                        .limit(5)
                    )
                )
                pending_offers_count = (
                    session.scalar(
                        select(func.count())
                        .select_from(MatchOffer)
                        .where(
                            MatchOffer.recipient_organization_id.in_(recipient_orgs),
                            MatchOffer.status == "offered",
                            MatchOffer.expires_at > now,
                        )
                    )
                    or 0
                )
                active_reservations_count = (
                    session.scalar(
                        select(func.count())
                        .select_from(Reservation)
                        .where(
                            Reservation.recipient_organization_id.in_(recipient_orgs),
                            Reservation.status == "active",
                        )
                    )
                    or 0
                )
                received_kg, received_count = session.execute(
                    select(func.coalesce(func.sum(Impact.quantity_kg), 0), func.count()).where(
                        Impact.recipient_organization_id.in_(recipient_orgs)
                    )
                ).one()
                recipient_summary = RecipientDashboardSummary(
                    pending_offers_count=int(pending_offers_count),
                    active_reservations_count=int(active_reservations_count),
                    received_count=int(received_count),
                    received_kg=float(received_kg),
                    pending_offers=[
                        self.app_service.offer_view(session, item) for item in pending_offers_rows
                    ],
                )

            driver_summary = None
            if orgs_by_role["driver"]:
                driver_orgs = orgs_by_role["driver"]
                active_pickups_rows = list(
                    session.scalars(
                        select(Assignment)
                        .join(Driver, Driver.id == Assignment.driver_id)
                        .where(
                            Driver.user_id == user.id,
                            Driver.organization_id.in_(driver_orgs),
                            Assignment.status.in_(["assigned", "accepted", "collected"]),
                        )
                        .order_by(Assignment.start.asc(), Assignment.id.asc())
                        .limit(5)
                    )
                )
                active_pickups_count = (
                    session.scalar(
                        select(func.count())
                        .select_from(Assignment)
                        .join(Driver, Driver.id == Assignment.driver_id)
                        .where(
                            Driver.user_id == user.id,
                            Driver.organization_id.in_(driver_orgs),
                            Assignment.status.in_(["assigned", "accepted", "collected"]),
                        )
                    )
                    or 0
                )
                completed_deliveries_count = (
                    session.scalar(
                        select(func.count())
                        .select_from(Assignment)
                        .join(Driver, Driver.id == Assignment.driver_id)
                        .where(
                            Driver.user_id == user.id,
                            Driver.organization_id.in_(driver_orgs),
                            Assignment.status == "delivered",
                        )
                    )
                    or 0
                )
                driver_summary = DriverDashboardSummary(
                    active_pickups_count=int(active_pickups_count),
                    completed_deliveries_count=int(completed_deliveries_count),
                    active_pickups=[
                        self.app_service.pickup_view(session, item) for item in active_pickups_rows
                    ],
                )

            operations_summary = None
            # Platform administrators see the platform-wide overview even without an
            # organization role; organization operators see only their own organizations.
            if orgs_by_role["operator"] or user.platform_admin:
                operator_orgs = orgs_by_role["operator"]
                if user.platform_admin:
                    total_orgs = session.scalar(select(func.count()).select_from(Organization)) or 0
                    active_orgs = (
                        session.scalar(
                            select(func.count())
                            .select_from(Organization)
                            .where(Organization.active.is_(True))
                        )
                        or 0
                    )
                    total_users = session.scalar(select(func.count()).select_from(User)) or 0
                    # Waiting for a role: active accounts with no membership. Administrators
                    # need no organization role, so they are never counted as waiting.
                    pending_users = (
                        session.scalar(
                            select(func.count())
                            .select_from(User)
                            .where(
                                User.active.is_(True),
                                User.platform_admin.is_(False),
                                ~select(Membership.user_id)
                                .where(Membership.user_id == User.id)
                                .exists(),
                            )
                        )
                        or 0
                    )
                    open_failures = (
                        session.scalar(select(func.count()).select_from(TaskFailure)) or 0
                    )
                    active_donations = (
                        session.scalar(
                            select(func.count())
                            .select_from(Donation)
                            .where(Donation.status.not_in(TERMINAL_STATUS_VALUES))
                        )
                        or 0
                    )
                    delivered_kg = (
                        session.scalar(select(func.coalesce(func.sum(Impact.quantity_kg), 0))) or 0
                    )
                    trend_rows = session.execute(
                        select(Impact.delivered_at, Impact.quantity_kg).where(
                            Impact.delivered_at >= delivery_trend_start(now)
                        )
                    ).all()
                else:
                    total_orgs = len(operator_orgs)
                    active_orgs = len(operator_orgs)
                    total_users = (
                        session.scalar(
                            select(func.count(func.distinct(Membership.user_id))).where(
                                Membership.organization_id.in_(operator_orgs)
                            )
                        )
                        or 0
                    )
                    pending_users = 0
                    open_failures = (
                        session.scalar(
                            select(func.count())
                            .select_from(TaskFailure)
                            .join(Donation, Donation.id == TaskFailure.donation_id)
                            .where(Donation.donor_organization_id.in_(operator_orgs))
                        )
                        or 0
                    )
                    active_donations = (
                        session.scalar(
                            select(func.count())
                            .select_from(Donation)
                            .where(
                                Donation.donor_organization_id.in_(operator_orgs),
                                Donation.status.not_in(TERMINAL_STATUS_VALUES),
                            )
                        )
                        or 0
                    )
                    delivered_kg = (
                        session.scalar(
                            select(func.coalesce(func.sum(Impact.quantity_kg), 0))
                            .join(Donation, Donation.id == Impact.donation_id)
                            .where(Donation.donor_organization_id.in_(operator_orgs))
                        )
                        or 0
                    )
                    trend_rows = session.execute(
                        select(Impact.delivered_at, Impact.quantity_kg)
                        .join(Donation, Donation.id == Impact.donation_id)
                        .where(
                            Donation.donor_organization_id.in_(operator_orgs),
                            Impact.delivered_at >= delivery_trend_start(now),
                        )
                    ).all()
                operations_summary = OperationsDashboardSummary(
                    total_organizations=int(total_orgs),
                    active_organizations=int(active_orgs),
                    total_users=int(total_users),
                    pending_users_count=int(pending_users),
                    open_failures_count=int(open_failures),
                    active_donations_count=int(active_donations),
                    delivered_kg=float(delivered_kg),
                    delivered_by_week=weekly_deliveries(trend_rows, now),
                )

            return HomeDashboardRead(
                display_name=user.display_name,
                platform_admin=user.platform_admin,
                memberships=memberships,
                donor=donor_summary,
                recipient=recipient_summary,
                driver=driver_summary,
                operations=operations_summary,
            )


def sync_oidc_user(settings, subject: str, display_name: str | None = None) -> None:
    """Record a verified OIDC account with zero memberships so admins can assign roles in UI."""
    label = (display_name or "").strip()[:200] or "FoodBridge member"
    try:
        with session_factory(settings.database_url).begin() as session:
            user = session.scalar(select(User).where(User.oidc_subject == subject))
            if user is None:
                session.add(
                    User(
                        id=uuid4(),
                        oidc_subject=subject,
                        display_name=label,
                        active=True,
                        platform_admin=False,
                    )
                )
            elif user.display_name == "FoodBridge member" and label != "FoodBridge member":
                user.display_name = label
    except OperationalError:
        # Never block OIDC callback if the database is temporarily unreachable.
        return
