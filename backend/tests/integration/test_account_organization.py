"""Members choose their organization; administrators grant roles there (real PostgreSQL)."""

import os
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from alembic import command as migration
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.engine import make_url

from foodbridge.api.main import create_app
from foodbridge.api.routes.account import account_actor
from foodbridge.applications.account import AccountActor, AccountService, resolve_account
from foodbridge.applications.admin import AdminService, PlatformAdminActor
from foodbridge.db.base import Base
from foodbridge.db.models import Membership, Organization, User
from foodbridge.db.session import engine_for, session_factory
from foodbridge.db.workflow_models import AdminAuditLog
from foodbridge.domain.errors import AppError
from foodbridge.domain.workflow import (
    AccountOrganizationUpdate,
    AdminMembershipGrant,
    NewOrganizationRequest,
)
from foodbridge.settings import Settings

NOW = datetime(2026, 12, 3, 20, tzinfo=UTC)
pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        os.getenv("FOODBRIDGE_RUN_INTEGRATION") != "1",
        reason="Run make integration with services up",
    ),
]


@pytest.fixture(scope="module")
def database():
    base = make_url(Settings().database_url)
    name = "foodbridge_account_test_" + uuid4().hex[:12]
    admin = create_engine(base, isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.exec_driver_sql(f'CREATE DATABASE "{name}"')
    url = base.set(database=name).render_as_string(hide_password=False)
    patch = pytest.MonkeyPatch()
    patch.setenv("FOODBRIDGE_DATABASE_URL", url)
    try:
        config = Config("backend/alembic.ini")
        migration.upgrade(config, "head")
        migration.check(config)
        migration.downgrade(config, "9c4a8d2e1f0b")
        migration.upgrade(config, "head")
        yield url
    finally:
        engine_for(url).dispose()
        patch.undo()
        with admin.connect() as connection:
            connection.exec_driver_sql(f'DROP DATABASE "{name}" WITH (FORCE)')
        admin.dispose()


@pytest.fixture
def env(database):
    sessions = session_factory(database)
    # Only this suite's uniquely named throwaway database is ever truncated.
    with sessions.begin() as session:
        session.execute(
            text(
                "TRUNCATE "
                + ",".join(f'"{t.name}"' for t in Base.metadata.sorted_tables)
                + " RESTART IDENTITY CASCADE"
            )
        )
    kitchen = uuid4()
    with sessions.begin() as session:
        session.add(
            Organization(
                id=kitchen,
                name="Campus Kitchen",
                address="1 Washington Sq",
                timezone="America/Los_Angeles",
                location="SRID=4326;POINT(-121.88 37.33)",
                active=True,
            )
        )
        session.add(
            Organization(
                id=uuid4(),
                name="Closed Pantry",
                address="2 Old St",
                timezone="America/Los_Angeles",
                location="SRID=4326;POINT(-121.88 37.33)",
                active=False,
            )
        )
        users = {}
        for label, admin_flag in (("member", False), ("other", False), ("admin", True)):
            users[label] = uuid4()
            session.add(
                User(
                    id=users[label],
                    oidc_subject=f"sub-{label}",
                    display_name=label.title(),
                    active=True,
                    platform_admin=admin_flag,
                )
            )
    return {
        "url": database,
        "sessions": sessions,
        "kitchen": kitchen,
        "users": users,
        "accounts": AccountService(database, clock=lambda: NOW),
        "admin": AdminService(database, clock=lambda: NOW),
    }


def _new(name="Downtown Pantry"):
    return AccountOrganizationUpdate(
        new_organization=NewOrganizationRequest(
            name=name,
            address="200 S Market St, San Jose",
            timezone="America/Los_Angeles",
            latitude=37.33,
            longitude=-121.89,
        )
    )


def test_member_joins_existing_organization_and_choices_hide_inactive(env):
    accounts, member = env["accounts"], AccountActor(env["users"]["member"])
    assert resolve_account(env["url"], "sub-member") == member
    before = accounts.organization(member)
    assert before.organization is None and before.can_change is True
    names = [item.name for item in accounts.choices(member).items]
    assert names == ["Campus Kitchen"]

    result = accounts.set_organization(
        member, AccountOrganizationUpdate(organization_id=env["kitchen"]), uuid4(), uuid4()
    )
    assert result["organization"]["name"] == "Campus Kitchen"
    with env["sessions"]() as session:
        assert session.get(User, member.user_id).organization_id == env["kitchen"]
        # Choosing an organization grants no role.
        assert (
            session.scalar(select(Membership).where(Membership.user_id == member.user_id)) is None
        )
        audit = session.scalar(select(AdminAuditLog))
        assert audit.action == "account.organization_joined"

    with env["sessions"]() as session:
        closed = session.scalar(select(Organization.id).where(Organization.active.is_(False)))
    with pytest.raises(AppError) as exc:
        accounts.set_organization(
            member, AccountOrganizationUpdate(organization_id=closed), uuid4(), uuid4()
        )
    assert exc.value.code == "organization_unavailable"


def test_new_organization_is_flagged_unique_and_idempotent(env):
    accounts = env["accounts"]
    member, other = AccountActor(env["users"]["member"]), AccountActor(env["users"]["other"])
    key = uuid4()
    first = accounts.set_organization(member, _new(), key, uuid4())
    # The same request retried returns the saved response without a second organization.
    assert accounts.set_organization(member, _new(), key, uuid4()) == first
    with env["sessions"]() as session:
        created = session.scalars(
            select(Organization).where(Organization.name == "Downtown Pantry")
        ).all()
        assert len(created) == 1
        assert created[0].needs_review is True
        assert created[0].registered_by_user_id == member.user_id
        assert session.get(User, member.user_id).organization_id == created[0].id
    assert first["organization"]["needs_review"] is True

    for duplicate in ("  downtown   PANTRY ", "Campus Kitchen", "closed pantry"):
        with pytest.raises(AppError) as exc:
            accounts.set_organization(other, _new(duplicate), uuid4(), uuid4())
        assert exc.value.code == "organization_exists" and exc.value.status == 409


def test_admin_grant_reviews_new_organization_and_locks_member_choice(env):
    accounts, admin = env["accounts"], env["admin"]
    member = AccountActor(env["users"]["member"])
    created = accounts.set_organization(member, _new(), uuid4(), uuid4())
    org_id = created["organization"]["id"]

    view = admin.grant_membership(
        PlatformAdminActor(env["users"]["admin"]),
        member.user_id,
        AdminMembershipGrant(organization_id=org_id, role="donor"),
        uuid4(),
        uuid4(),
    )
    assert view["organization"]["name"] == "Downtown Pantry"
    assert view["organization"]["needs_review"] is False
    with env["sessions"]() as session:
        actions = session.scalars(select(AdminAuditLog.action)).all()
        assert {"organization.registered", "organization.reviewed", "membership.granted"} <= set(
            actions
        )

    # Once an administrator has granted a role, the member can no longer switch organizations.
    assert accounts.organization(member).can_change is False
    with pytest.raises(AppError) as exc:
        accounts.set_organization(
            member, AccountOrganizationUpdate(organization_id=env["kitchen"]), uuid4(), uuid4()
        )
    assert exc.value.code == "organization_locked"


def test_admin_grant_assigns_organization_to_accounts_without_one(env):
    from foodbridge.applications.service import ApplicationService
    from foodbridge.domain.workflow import Actor

    other = env["users"]["other"]
    env["admin"].grant_membership(
        PlatformAdminActor(env["users"]["admin"]),
        other,
        AdminMembershipGrant(organization_id=env["kitchen"], role="driver"),
        uuid4(),
        uuid4(),
    )
    env["admin"].grant_membership(
        PlatformAdminActor(env["users"]["admin"]),
        other,
        AdminMembershipGrant(organization_id=env["kitchen"], role="recipient"),
        uuid4(),
        uuid4(),
    )
    with env["sessions"]() as session:
        assert session.get(User, other).organization_id == env["kitchen"]
    apps = ApplicationService(env["url"])
    origin = apps.driver_origin(Actor(user_id=other, organization_id=env["kitchen"], role="driver"))
    assert origin.version == 1
    profile = apps.profile(Actor(user_id=other, organization_id=env["kitchen"], role="recipient"))
    assert profile.verified is True
    assert profile.reported_free_kg_by_storage == {"ambient": 0.0, "chilled": 0.0}


def test_account_routes_require_sign_in_and_one_choice(env):
    app = create_app(Settings(_env_file=None, ai_provider="rules", database_url=env["url"]))
    client = TestClient(app)
    assert client.get("/api/v1/account/organization").status_code == 401

    app.dependency_overrides[account_actor] = lambda: AccountActor(env["users"]["member"])
    assert client.get("/api/v1/account/organization-choices").json()["items"][0]["name"] == (
        "Campus Kitchen"
    )
    both = {
        "organization_id": str(env["kitchen"]),
        "new_organization": _new().new_organization.model_dump(),
    }
    neither = {}
    for body in (both, neither):
        response = client.put(
            "/api/v1/account/organization", json=body, headers={"Idempotency-Key": str(uuid4())}
        )
        assert response.status_code == 422
    response = client.put(
        "/api/v1/account/organization",
        json={"organization_id": str(env["kitchen"])},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert response.status_code == 200
    assert response.json()["organization"]["name"] == "Campus Kitchen"
