"""Self-service organization choice for signed-in accounts.

After signing in, a person tells FoodBridge which organization they are with: they join an
existing organization or add a new one. This records ``users.organization_id`` only. It grants
no workspace role; a platform administrator grants memberships at that organization. Organizations
added here start with ``needs_review`` so administrators can spot duplicates or fakes.

A person may change their choice only until they hold a membership; after that their
organization is managed by administrators.
"""

from dataclasses import dataclass
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import exists, func, select

from foodbridge.agents.intake.service import utcnow
from foodbridge.applications.admin import account_organization_ref, record_admin_audit
from foodbridge.db.models import Membership, Organization, User
from foodbridge.db.session import session_factory
from foodbridge.db.workflow import command
from foodbridge.domain.errors import AppError
from foodbridge.domain.workflow import (
    AccountOrganizationRead,
    AccountOrganizationUpdate,
    OrganizationChoice,
    OrganizationChoiceList,
)


@dataclass(frozen=True)
class AccountActor:
    """A signed-in, active account acting on its own profile."""

    user_id: UUID


def normalized_organization_name(value: str) -> str:
    return " ".join(value.split()).lower()


def _normalized_column():
    return func.lower(func.regexp_replace(func.btrim(Organization.name), r"\s+", " ", "g"))


def resolve_account(database_url: str, subject: str) -> AccountActor:
    with session_factory(database_url)() as session:
        user_id = session.scalar(
            select(User.id).where(User.oidc_subject == subject, User.active.is_(True))
        )
    if user_id is None:
        raise AppError("account_unavailable", "Sign in again to continue.", 403)
    return AccountActor(user_id=user_id)


def _has_membership(session, user_id: UUID) -> bool:
    return bool(session.scalar(select(exists().where(Membership.user_id == user_id))))


class AccountService:
    def __init__(self, database_url: str, clock=utcnow):
        self.sessions = session_factory(database_url)
        self.clock = clock

    def organization(self, actor: AccountActor) -> AccountOrganizationRead:
        with self.sessions() as session:
            user = session.get(User, actor.user_id)
            return AccountOrganizationRead(
                organization=account_organization_ref(session, user.organization_id),
                can_change=not _has_membership(session, user.id),
            )

    def choices(self, actor: AccountActor) -> OrganizationChoiceList:
        """Active organization names (no addresses or members) for the join dropdown."""
        with self.sessions() as session:
            rows = session.execute(
                select(Organization.id, Organization.name)
                .where(Organization.active.is_(True))
                .order_by(func.lower(Organization.name))
            ).all()
        return OrganizationChoiceList(
            items=[OrganizationChoice(id=org_id, name=name) for org_id, name in rows]
        )

    def set_organization(
        self, actor: AccountActor, body: AccountOrganizationUpdate, key: UUID, correlation_id: UUID
    ):
        new = body.new_organization
        if new is not None:
            try:
                ZoneInfo(new.timezone.strip())
            except ZoneInfoNotFoundError as exc:
                raise AppError(
                    "invalid_timezone",
                    "Use a valid IANA timezone such as America/Los_Angeles.",
                    422,
                ) from exc

        def apply(session, now):
            user = session.get(User, actor.user_id, with_for_update=True)
            if user is None or not user.active:
                raise AppError("account_unavailable", "Sign in again to continue.", 403)
            if _has_membership(session, user.id):
                raise AppError(
                    "organization_locked",
                    "Your organization is managed by an administrator now that you have "
                    "workspace roles.",
                    409,
                )
            previous = user.organization_id
            before = {"organization_id": str(previous) if previous else None}
            if new is None:
                org = session.get(Organization, body.organization_id)
                if org is None or not org.active:
                    raise AppError(
                        "organization_unavailable",
                        "That organization is not available. Choose another one.",
                        404,
                    )
                user.organization_id = org.id
                record_admin_audit(
                    session,
                    actor_user_id=user.id,
                    action="account.organization_joined",
                    target_type="user",
                    target_id=str(user.id),
                    before_state=before,
                    after_state={"organization_id": str(org.id), "organization_name": org.name},
                    reason=None,
                    correlation_id=correlation_id,
                    occurred_at=now,
                )
            else:
                name = " ".join(new.name.split())
                address = " ".join(new.address.split())
                if len(name) < 2 or len(address) < 3:
                    raise AppError(
                        "invalid_organization", "Organization name and address are required.", 422
                    )
                normalized = normalized_organization_name(name)
                # Serialize additions of the same name so two people cannot create duplicates.
                session.execute(select(func.pg_advisory_xact_lock(func.hashtext(normalized))))
                if session.scalar(select(exists().where(_normalized_column() == normalized))):
                    raise AppError(
                        "organization_exists",
                        "An organization with this name already exists. Choose it from the list.",
                        409,
                    )
                org = Organization(
                    id=uuid4(),
                    name=name,
                    address=address,
                    timezone=new.timezone.strip(),
                    location=f"SRID=4326;POINT({new.longitude} {new.latitude})",
                    active=True,
                    needs_review=True,
                    registered_by_user_id=user.id,
                )
                session.add(org)
                session.flush()
                user.organization_id = org.id
                record_admin_audit(
                    session,
                    actor_user_id=user.id,
                    action="organization.registered",
                    target_type="organization",
                    target_id=str(org.id),
                    before_state=before,
                    after_state={
                        "name": name,
                        "timezone": org.timezone,
                        "needs_review": True,
                        "registered_by_user_id": str(user.id),
                    },
                    reason=None,
                    correlation_id=correlation_id,
                    occurred_at=now,
                )
            session.flush()
            return AccountOrganizationRead(
                organization=account_organization_ref(session, user.organization_id),
                can_change=True,
            ).model_dump(mode="json")

        return command(
            self.sessions,
            actor,
            "PUT /api/v1/account/organization",
            key,
            body.model_dump(mode="json"),
            self.clock,
            apply,
        )
