"""Unit tests for the Phase 1 Admin Console, Dashboard, and System Health boundaries."""

import asyncio
from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError

from foodbridge.api.main import create_app
from foodbridge.applications import admin as admin_mod
from foodbridge.applications.admin import (
    AdminService,
    PlatformAdminActor,
    require_platform_admin,
    resolve_platform_admin,
    sync_oidc_user,
)
from foodbridge.domain.errors import AppError
from foodbridge.domain.workflow import (
    AdminContactUpdate,
    AdminOrganizationCreate,
    AdminOrganizationStatusUpdate,
    AdminUserStatusUpdate,
    ServiceHealthItem,
)
from foodbridge.settings import Settings


class FakeSession:
    def __init__(self, rows=None):
        self.rows = rows or {}
        self.added = []
        self.deleted = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def get(self, model, key, **kwargs):
        return self.rows.get((model, key))

    def add(self, item):
        self.added.append(item)

    def delete(self, item):
        self.deleted.append(item)

    def flush(self):
        return None

    def scalar(self, *args, **kwargs):
        return 0


def _fake_session_factory(session):
    def factory():
        return session

    factory.begin = lambda: session
    return factory


def test_require_platform_admin_depends_only_on_the_user_flag():
    """Admin rights belong to the account; no organization membership or role is involved."""
    from foodbridge.db.models import User

    user_id = uuid4()
    actor = PlatformAdminActor(user_id=user_id)
    with pytest.raises(AppError) as exc:
        require_platform_admin(FakeSession(), actor)
    assert exc.value.status == 403 and exc.value.code == "platform_admin_required"

    regular = SimpleNamespace(id=user_id, active=True, platform_admin=False)
    with pytest.raises(AppError) as exc:
        require_platform_admin(FakeSession({(User, user_id): regular}), actor)
    assert exc.value.status == 403 and exc.value.code == "platform_admin_required"

    inactive_admin = SimpleNamespace(id=user_id, active=False, platform_admin=True)
    with pytest.raises(AppError) as exc:
        require_platform_admin(FakeSession({(User, user_id): inactive_admin}), actor)
    assert exc.value.status == 403

    platform_admin = SimpleNamespace(id=user_id, active=True, platform_admin=True)
    assert require_platform_admin(FakeSession({(User, user_id): platform_admin}), actor) is (
        platform_admin
    )


def test_resolve_platform_admin_rejects_regular_accounts(monkeypatch):
    admin_id = uuid4()

    class Lookup(FakeSession):
        def __init__(self, found):
            super().__init__()
            self.found = found

        def scalar(self, *args, **kwargs):
            return self.found

    monkeypatch.setattr(
        admin_mod, "session_factory", lambda _url: _fake_session_factory(Lookup(admin_id))
    )
    assert resolve_platform_admin("postgresql+psycopg://unused/db", "sub-admin") == (
        PlatformAdminActor(user_id=admin_id)
    )

    # A donor/recipient/operator member without the platform flag is not found by the query.
    monkeypatch.setattr(
        admin_mod, "session_factory", lambda _url: _fake_session_factory(Lookup(None))
    )
    with pytest.raises(AppError) as exc:
        resolve_platform_admin("postgresql+psycopg://unused/db", "sub-donor")
    assert exc.value.status == 403 and exc.value.code == "platform_admin_required"


def test_admin_self_lockout_guards_reject_destructive_self_edits(monkeypatch):
    from foodbridge.db.models import Organization, User

    admin_id, org_id = uuid4(), uuid4()
    actor = PlatformAdminActor(user_id=admin_id)
    admin_user = SimpleNamespace(
        id=admin_id,
        oidc_subject="sub-admin",
        display_name="Platform Admin",
        active=True,
        platform_admin=True,
    )
    org = SimpleNamespace(id=org_id, name="Main Org", active=True)
    fake = FakeSession({(User, admin_id): admin_user, (Organization, org_id): org})
    service = AdminService("postgresql+psycopg://unused/db", clock=lambda: datetime.now(UTC))
    service.sessions = _fake_session_factory(fake)
    monkeypatch.setattr(
        admin_mod,
        "command",
        lambda sessions, actor, action, key, body, clock, cb: cb(fake, clock()),
    )

    with pytest.raises(AppError) as exc:
        service.update_user_status(
            actor,
            admin_id,
            AdminUserStatusUpdate(active=False),
            uuid4(),
            uuid4(),
        )
    assert exc.value.status == 409 and exc.value.code == "self_lockout_prevented"

    with pytest.raises(AppError) as exc:
        service.update_user_status(
            actor,
            admin_id,
            AdminUserStatusUpdate(active=True, platform_admin=False),
            uuid4(),
            uuid4(),
        )
    assert exc.value.status == 409 and exc.value.code == "self_lockout_prevented"

    # Platform rights do not come from a membership, so deactivating an organization the admin
    # also belongs to cannot lock them out of the console and is allowed.
    audits = []
    monkeypatch.setattr(admin_mod, "record_admin_audit", lambda _s, **kw: audits.append(kw))
    monkeypatch.setattr(
        admin_mod, "_organization_view", lambda _s, oid: SimpleNamespace(model_dump=lambda **k: oid)
    )
    service.update_organization_status(
        actor, org_id, AdminOrganizationStatusUpdate(active=False), uuid4(), uuid4()
    )
    assert org.active is False
    assert audits[0]["action"] == "organization.updated"
    assert audits[0]["actor_user_id"] == admin_id


def test_admin_input_validation_rejects_bad_email_and_timezone():
    admin_id = uuid4()
    actor = PlatformAdminActor(user_id=admin_id)
    service = AdminService("postgresql+psycopg://unused/db", clock=lambda: datetime.now(UTC))

    with pytest.raises(AppError) as exc:
        service.update_user_contact(
            actor,
            uuid4(),
            AdminContactUpdate(
                email="bad\r\nBcc:victim@example.test",
                enabled=True,
                consent_attested=True,
            ),
            uuid4(),
            uuid4(),
        )
    assert exc.value.status == 422 and exc.value.code == "invalid_email"

    with pytest.raises(AppError) as exc:
        service.create_organization(
            actor,
            AdminOrganizationCreate(
                name="Test Org",
                address="123 Main St",
                timezone="Not/A_Real_Zone",
                latitude=37.3,
                longitude=-121.9,
            ),
            uuid4(),
            uuid4(),
        )
    assert exc.value.status == 422 and exc.value.code == "invalid_timezone"


def test_audit_log_rejects_invalid_cursor():
    from foodbridge.db.models import User

    admin_id = uuid4()
    actor = PlatformAdminActor(user_id=admin_id)
    admin_user = SimpleNamespace(id=admin_id, active=True, platform_admin=True)
    service = AdminService("postgresql+psycopg://unused/db", clock=lambda: datetime.now(UTC))
    service.sessions = _fake_session_factory(FakeSession({(User, admin_id): admin_user}))

    with pytest.raises(AppError) as exc:
        service.list_audit_logs(actor, cursor="not-valid-base64")
    assert exc.value.status == 400 and exc.value.code == "invalid_cursor"


def test_system_health_reports_ok_degraded_and_unavailable(monkeypatch):
    from foodbridge.db.models import User

    admin_id = uuid4()
    actor = PlatformAdminActor(user_id=admin_id)
    admin_user = SimpleNamespace(id=admin_id, active=True, platform_admin=True)
    now = datetime(2026, 12, 3, 18, 0, tzinfo=UTC)
    service = AdminService("postgresql+psycopg://unused/db", clock=lambda: now)
    service.sessions = _fake_session_factory(FakeSession({(User, admin_id): admin_user}))
    settings = Settings(
        _env_file=None, ai_provider="rules", observability_grafana_url="http://localhost:3000"
    )

    async def deps_ok(_settings):
        return {"database": "ok", "redis": "ok"}

    monkeypatch.setattr(admin_mod, "check_dependencies", deps_ok)
    monkeypatch.setattr(
        admin_mod,
        "_probe_identity",
        lambda _s: ServiceHealthItem(name="identity", status="ok", detail="ok"),
    )
    monkeypatch.setattr(
        admin_mod,
        "_probe_redis_queues",
        lambda _url: {"intake": 0, "matching": 0, "orchestrator": 0, "reservation": 0},
    )
    monkeypatch.setattr(
        admin_mod,
        "_inspect_celery_queues",
        lambda _url: {"intake": 1, "matching": 1, "orchestrator": 1, "reservation": 1},
    )
    result = asyncio.run(service.system_health(actor, settings))
    assert result.overall_status == "ok"
    assert result.grafana_url == "http://localhost:3000"
    assert all(agent.status == "ok" and agent.workers_online == 1 for agent in result.agents)

    # Workers offline -> degraded
    monkeypatch.setattr(
        admin_mod,
        "_inspect_celery_queues",
        lambda _url: {"intake": 0, "matching": 1, "orchestrator": 1, "reservation": 1},
    )
    degraded = asyncio.run(service.system_health(actor, settings))
    assert degraded.overall_status == "degraded"
    assert next(a for a in degraded.agents if a.queue == "intake").status == "degraded"

    # Redis down -> unavailable
    async def deps_down(_settings):
        return {"database": "ok", "redis": "unavailable"}

    monkeypatch.setattr(admin_mod, "check_dependencies", deps_down)
    down = asyncio.run(service.system_health(actor, settings))
    assert down.overall_status == "unavailable"
    assert all(agent.status == "unavailable" for agent in down.agents)


def test_sync_oidc_user_tolerates_db_outage_and_creates_unprivileged_user(monkeypatch):
    from foodbridge.db.models import User

    settings = Settings(_env_file=None, ai_provider="rules")
    created = []

    class RecordingSession(FakeSession):
        def scalar(self, *args, **kwargs):
            return None

        def add(self, item):
            created.append(item)

    monkeypatch.setattr(
        admin_mod, "session_factory", lambda _url: _fake_session_factory(RecordingSession())
    )
    sync_oidc_user(settings, "oidc-sub-123", "Alex Rivera")
    assert len(created) == 1
    assert isinstance(created[0], User)
    assert created[0].oidc_subject == "oidc-sub-123"
    assert created[0].display_name == "Alex Rivera"
    assert created[0].active is True
    assert created[0].platform_admin is False

    def failing_factory(_url):
        class Broken:
            def begin(self):
                raise OperationalError("SELECT 1", {}, Exception("db down"))

        return Broken()

    monkeypatch.setattr(admin_mod, "session_factory", failing_factory)
    # Must never raise during OIDC callback
    sync_oidc_user(settings, "oidc-sub-456", "Fallback User")


def test_admin_and_dashboard_routes_require_authentication():
    settings = Settings(
        _env_file=None,
        ai_provider="rules",
        browser_auth_enabled=True,
        oidc_issuer="https://identity.example/realms/foodbridge",
        oidc_audience="foodbridge-api",
        oidc_jwks_url="https://identity.example/jwks",
        oidc_client_id="foodbridge-web",
    )
    client = TestClient(create_app(settings))
    for path in (
        "/api/v1/dashboard",
        "/api/v1/admin/users",
        "/api/v1/admin/organizations",
        "/api/v1/admin/audit-logs",
        "/api/v1/admin/health",
    ):
        assert client.get(path).status_code == 401


def test_grafana_url_settings_validation():
    ok = Settings(
        _env_file=None, ai_provider="rules", observability_grafana_url="https://grafana.example"
    )
    assert ok.observability_grafana_url == "https://grafana.example"
    with pytest.raises(ValueError):
        Settings(
            _env_file=None,
            ai_provider="rules",
            observability_grafana_url="https://user:pass@grafana.example",
        )
    with pytest.raises(ValueError):
        Settings(
            _env_file=None,
            ai_provider="rules",
            observability_grafana_url="javascript:alert(1)",
        )


def test_weekly_deliveries_fills_every_week_and_ignores_rows_outside_the_window():
    from datetime import date, timedelta
    from decimal import Decimal

    from foodbridge.applications.admin import delivery_trend_start, weekly_deliveries

    # Thursday 2026-12-03; the current UTC week starts Monday 2026-11-30.
    now = datetime(2026, 12, 3, 18, 0, tzinfo=UTC)
    rows = [
        (datetime(2026, 11, 30, 0, 0, tzinfo=UTC), Decimal("12.5")),
        (datetime(2026, 12, 2, 23, 59, tzinfo=UTC), Decimal("7.25")),
        (datetime(2026, 11, 29, 23, 59, tzinfo=UTC), Decimal("4")),
        # Sunday evening in Los Angeles is already Monday in UTC.
        (datetime.fromisoformat("2026-11-22T17:30:00-08:00"), Decimal("3")),
        # Older than the eight-week window.
        (datetime(2026, 10, 4, 12, 0, tzinfo=UTC), Decimal("99")),
    ]

    weeks = weekly_deliveries(rows, now)

    assert [week.week_start for week in weeks] == [
        date(2026, 10, 12) + timedelta(weeks=index) for index in range(8)
    ]
    assert weeks[-1].delivered_kg == 19.75
    assert weeks[-1].delivered_count == 2
    # The Sunday UTC row and the Los Angeles Sunday-evening row share the week of Nov 23.
    assert weeks[-2].week_start == date(2026, 11, 23)
    assert weeks[-2].delivered_kg == 7
    assert weeks[-2].delivered_count == 2
    assert weeks[-3].delivered_kg == 0
    assert sum(week.delivered_count for week in weeks) == 4
    assert delivery_trend_start(now) == datetime(2026, 10, 12, tzinfo=UTC)
