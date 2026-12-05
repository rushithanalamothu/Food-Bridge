"""Workbook acceptance, concurrency, lease fencing and scoped replay on real PostgreSQL."""

import os
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from threading import Barrier
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from alembic import command as migration
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.engine import make_url

from foodbridge.agents.intake.policy import evaluate
from foodbridge.agents.intake.service import IntakeService
from foodbridge.agents.matching.routing import FakeRouting, NoRoute
from foodbridge.agents.matching.service import LiveMatching
from foodbridge.agents.orchestrator.demo import DemoMatching
from foodbridge.agents.orchestrator.relay import dispatch_pending
from foodbridge.agents.orchestrator.service import WorkflowService
from foodbridge.agents.reservation.notifications import SandboxNotifications, deliver_pending
from foodbridge.agents.reservation.service import ReservationService
from foodbridge.api.main import create_app
from foodbridge.api.stream import StreamService, publish_stream
from foodbridge.applications.admin import DashboardService
from foodbridge.auth.identity import current_donor
from foodbridge.auth.workflow import current_actor
from foodbridge.db.base import Base
from foodbridge.db.models import (
    Donation,
    IntakeEvaluation,
    Membership,
    Organization,
    OutboxEvent,
    StatusHistory,
    User,
)
from foodbridge.db.session import engine_for, session_factory
from foodbridge.db.workflow import locked_donation, snapshot
from foodbridge.db.workflow_models import (
    Assignment,
    Capacity,
    Driver,
    Impact,
    MatchOffer,
    RecipientState,
    Reservation,
    TaskFailure,
    WorkflowStep,
)
from foodbridge.domain.contracts import (
    DonationInput,
    Location,
    PickupWindow,
    RecipientProfile,
    ReservationRequest,
)
from foodbridge.domain.errors import AppError
from foodbridge.domain.intake import (
    DonationSubmit,
    DonorIdentity,
    DraftCreate,
    DriverFacts,
    EligibilityCandidate,
)
from foodbridge.domain.workflow import (
    Actor,
    DeliveryConfirmation,
    DonationCommand,
    PickupConfirmation,
    VersionCommand,
)
from foodbridge.integrations.ports import RouteEstimate
from foodbridge.integrations.workflow import DependencyUnavailable, UnconfiguredMatching
from foodbridge.settings import Settings

NOW = datetime(2026, 10, 30, 22, tzinfo=UTC)
SYNTHETIC_PHOTO = bytes.fromhex("89504e470d0a1a0a") + b"synthetic-photo"
pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        os.getenv("FOODBRIDGE_RUN_INTEGRATION") != "1",
        reason="Run make integration with services up",
    ),
]


@pytest.fixture(scope="module")
def workflow_database():
    base = make_url(Settings().database_url)
    name = "foodbridge_workflow_test_" + uuid4().hex[:12]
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
        migration.downgrade(config, "36120ccc9d0d")
        migration.upgrade(config, "head")
        yield url
    finally:
        engine_for(url).dispose()
        patch.undo()
        with admin.connect() as connection:
            connection.exec_driver_sql(f'DROP DATABASE "{name}" WITH (FORCE)')
        admin.dispose()


@pytest.fixture
def env(workflow_database):
    sessions = session_factory(workflow_database)
    # Only this suite's uniquely named throwaway database is ever truncated.
    with sessions.begin() as session:
        session.execute(
            text(
                "TRUNCATE "
                + ",".join(f'"{t.name}"' for t in Base.metadata.sorted_tables)
                + " RESTART IDENTITY CASCADE"
            )
        )
    clock = SimpleNamespace(now=NOW)
    location = Location(address="Synthetic kitchen", latitude=37.332, longitude=-121.89)
    actors = {}
    drivers = []
    with sessions.begin() as session:
        for role in ("donor", "recipient", "recipient2", "driver", "driver2", "operator"):
            org_id, user_id = uuid4(), uuid4()
            if role == "operator":
                org_id = actors["donor"].organization_id
            else:
                session.add(
                    Organization(
                        id=org_id,
                        name=f"Synthetic {role}",
                        address=location.address,
                        timezone=location.timezone,
                        location="SRID=4326;POINT(-121.89 37.332)",
                        active=True,
                    )
                )
            session.add(
                User(
                    id=user_id,
                    oidc_subject=f"workflow-test:{user_id}",
                    display_name=role,
                    active=True,
                )
            )
            session.flush()
            actual_role = role.rstrip("2")
            session.add(Membership(user_id=user_id, organization_id=org_id, role=actual_role))
            actors[role] = Actor(user_id=user_id, organization_id=org_id, role=actual_role)
            if actual_role == "recipient":
                profile = RecipientProfile(
                    organization_id=org_id,
                    location=location,
                    accepted_categories=["prepared_meals"],
                    accepted_storage=["chilled"],
                    available_capacity_kg_by_storage={"chilled": 20},
                    rejected_allergens=["peanut"],
                    required_dietary_tags=["vegetarian"],
                    version=1,
                    receiving_window=PickupWindow(
                        start=NOW - timedelta(hours=1), end=NOW + timedelta(hours=6)
                    ),
                )
                session.add(
                    RecipientState(
                        organization_id=org_id,
                        profile=profile.model_dump(mode="json"),
                        version=1,
                        verified=True,
                    )
                )
                session.add(
                    Capacity(organization_id=org_id, storage="chilled", reported_free_kg=20)
                )
            elif actual_role == "driver":
                identifier = uuid4()
                facts = DriverFacts(
                    id=identifier,
                    available=True,
                    capacity_kg=40,
                    storage_types=["chilled"],
                    to_pickup_time_s=0,
                    window=PickupWindow(
                        start=NOW - timedelta(hours=1), end=NOW + timedelta(hours=6)
                    ),
                )
                session.add(
                    Driver(
                        id=identifier,
                        user_id=user_id,
                        organization_id=org_id,
                        facts=facts.model_dump(mode="json"),
                    )
                )
                drivers.append(identifier)
    donor = DonorIdentity(
        **actors["donor"].model_dump(exclude={"role"}),
        organization_name="Synthetic donor",
        display_name="Donor",
        pickup_location=location,
        mode="local_demo",
    )
    settings = Settings(
        database_url=workflow_database,
        enable_local_intake_demo=True,
        enable_local_workflow_demo=True,
        notification_mode="sandbox",
        ai_provider="rules",
    )

    def now():
        return clock.now

    app = create_app(settings)
    app.state.clock = now
    app.dependency_overrides[current_donor] = lambda: donor
    current = SimpleNamespace(actor=actors["recipient"])
    app.dependency_overrides[current_actor] = lambda: current.actor
    return SimpleNamespace(
        url=workflow_database,
        sessions=sessions,
        clock=clock,
        actors=actors,
        donor=donor,
        drivers=drivers,
        settings=settings,
        app=app,
        client=TestClient(app),
        current=current,
        intake=IntakeService(workflow_database, now, allow_synthetic=True),
        workflow=WorkflowService(workflow_database, now, allow_synthetic=True),
        reservation=ReservationService(workflow_database, now, allow_synthetic=True),
        gateway=DemoMatching(workflow_database, now),
    )


def submit(env, quantity=10):
    value = DonationInput(
        description="Synthetic vegetable rice, reviewed by donor",
        food_name="Rice",
        category="prepared_meals",
        quantity_kg=quantity,
        storage="chilled",
        dietary_tags=["vegetarian"],
        allergens=["soy"],
        pickup_location=env.donor.pickup_location,
        pickup_window=PickupWindow(start=NOW - timedelta(minutes=5), end=NOW + timedelta(hours=2)),
        safe_use_by=NOW + timedelta(hours=3),
    )
    draft_body = DraftCreate(description=value.description, pickup_location=value.pickup_location)
    from foodbridge.domain.intake import ExtractionResult, ProposedFields

    draft = env.intake.create_draft(
        env.donor,
        draft_body,
        ExtractionResult(
            fields=ProposedFields(),
            issues=[],
            provider="rules",
            model=None,
            prompt_version="test",
            request_id=uuid4(),
        ),
        uuid4(),
    )
    photo = env.intake.add_photo(env.donor, draft.id, SYNTHETIC_PHOTO, "image/png")
    return env.intake.submit(
        env.donor,
        DonationSubmit(
            draft_id=draft.id,
            expected_draft_version=draft.version,
            confirmed=True,
            donation=value,
            photo_ids=[photo.id],
        ),
        uuid4(),
        uuid4(),
    ).donation.id


def consume_all(env):
    with env.sessions() as session:
        ids = list(
            session.scalars(
                select(OutboxEvent.event_id).where(
                    OutboxEvent.event_type != "intake.evaluation_requested.v1"
                )
            )
        )
    for identifier in ids:
        env.workflow.consume(identifier)


def offer(env, identifier=None, gateway=None):
    identifier = identifier or submit(env)
    gateway = gateway or env.gateway
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(
            select(WorkflowStep).where(
                WorkflowStep.donation_id == identifier,
                WorkflowStep.kind == "eligibility",
                WorkflowStep.status == "pending",
            )
        )
    env.workflow.run_step(step.id, gateway)
    with env.sessions() as session:
        evaluation = session.scalar(
            select(IntakeEvaluation)
            .where(
                IntakeEvaluation.donation_id == identifier,
                IntakeEvaluation.batch["expected_donation_version"].as_integer()
                == step.input_version,
            )
            .order_by(IntakeEvaluation.created_at.desc())
        )
    env.intake.process_evaluation(evaluation.id)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(
            select(WorkflowStep).where(
                WorkflowStep.donation_id == identifier,
                WorkflowStep.kind == "matching",
                WorkflowStep.status == "pending",
            )
        )
    env.workflow.run_step(step.id, gateway)
    with env.sessions() as session:
        row = session.scalar(
            select(MatchOffer).where(
                MatchOffer.donation_id == identifier, MatchOffer.status == "offered"
            )
        )
        return row


def recipient_for(env, match):
    return next(
        a
        for a in env.actors.values()
        if a.role == "recipient" and a.organization_id == match.recipient_organization_id
    )


def test_driver_origin_is_scoped_versioned_and_idempotent(env):
    env.current.actor = env.actors["driver"]
    before = env.client.get("/api/v1/driver-origin")
    assert before.status_code == 200
    assert before.json()["origin"] is None
    body = {"expected_version": 1, "origin": env.donor.pickup_location.model_dump(mode="json")}
    key = str(uuid4())
    response = env.client.post("/api/v1/driver-origin", json=body, headers={"Idempotency-Key": key})
    assert response.status_code == 200
    assert response.json()["version"] == 2
    assert (
        env.client.post("/api/v1/driver-origin", json=body, headers={"Idempotency-Key": key}).json()
        == response.json()
    )
    assert env.client.get("/api/v1/driver-origin").json()["observed_at"]
    assert (
        env.client.post(
            "/api/v1/driver-origin",
            json=body,
            headers={"Idempotency-Key": str(uuid4())},
        ).status_code
        == 409
    )
    env.current.actor = env.actors["recipient"]
    assert env.client.get("/api/v1/driver-origin").status_code == 403
    assert (
        env.client.post(
            "/api/v1/driver-origin",
            json=body,
            headers={"Idempotency-Key": str(uuid4())},
        ).status_code
        == 403
    )


def test_local_live_matching_seed_is_idempotent_and_requires_recipient_selection(env):
    from scripts.seed_matching_demo import recipient_id, seed

    settings = Settings(
        _env_file=None,
        database_url=env.url,
        enable_local_intake_demo=True,
        enable_local_matching_demo=True,
        routing_base_url="http://routing:5000",
        ai_provider="rules",
    )
    seed(settings)
    with env.sessions.begin() as session:
        capacity = session.get(Capacity, (recipient_id(0), "chilled"))
        capacity.reported_free_kg = 12
    seed(settings)
    with env.sessions() as session:
        assert session.get(Capacity, (recipient_id(0), "chilled")).reported_free_kg == 12
        assert session.scalar(select(func.count()).select_from(RecipientState)) == 4
    client = TestClient(create_app(settings))
    assert (
        client.get("/api/v1/session", headers={"X-FoodBridge-Role": "recipient"}).status_code == 409
    )
    chosen = client.get(
        "/api/v1/session",
        headers={"X-FoodBridge-Role": "recipient", "X-Organization-ID": str(recipient_id(0))},
    )
    assert chosen.status_code == 200
    assert chosen.json()["organization_id"] == str(recipient_id(0))
    assert (
        client.get(
            "/api/v1/session",
            headers={"X-FoodBridge-Role": "recipient", "Authorization": "Basic invalid"},
        ).status_code
        == 401
    )


def test_live_postgis_candidates_and_offer_use_real_capacity_and_driver_origin(env):
    identifier = submit(env)
    with env.sessions.begin() as session:
        row = session.get(Driver, env.drivers[0])
        row.facts = {
            **row.facts,
            "routing_origin": env.donor.pickup_location.model_dump(mode="json"),
            "routing_origin_observed_at": NOW.isoformat(),
        }
        distant = env.actors["recipient2"].organization_id
        session.get(Organization, distant).location = "SRID=4326;POINT(-122.6 38.0)"
        capacity = session.get(Capacity, (env.actors["recipient"].organization_id, "chilled"))
        capacity.reported_free_kg = 10
    point = env.donor.pickup_location
    key = (point.latitude, point.longitude, point.latitude, point.longitude)
    gateway = LiveMatching(
        Settings(database_url=env.url, ai_provider="rules", matching_algorithm="distance_only"),
        FakeRouting({key: (1200, 250)}),
        clock=lambda: env.clock.now,
    )
    with env.sessions() as session:
        donation = snapshot(session.get(Donation, identifier), env.clock.now)
    batch = gateway.candidates(donation, set(), set())
    assert len(batch.candidates) == 1  # PostGIS excludes the distant organization.
    assert batch.candidates[0].recipient.available_capacity_kg_by_storage["chilled"] == 10
    assert batch.candidates[0].driver.id == env.drivers[0]
    assert batch.candidates[0].route.distance_m == 1200
    assert (
        gateway.candidates(donation, {env.actors["recipient"].organization_id}, set()).candidates
        == []
    )
    assert gateway.candidates(donation, set(), {env.drivers[0]}).candidates[0].driver is None
    matched = offer(env, identifier, gateway)
    assert matched is not None
    assert matched.recommendation["ranking_evidence"]["features"]["distance_m"] == 1200
    assert matched.recipient_organization_id == env.actors["recipient"].organization_id


def test_missing_driver_location_never_invents_pickup_eta(env):
    identifier = submit(env)
    with env.sessions() as session:
        donation = snapshot(session.get(Donation, identifier), NOW)
    point = donation.pickup_location
    key = (point.latitude, point.longitude, point.latitude, point.longitude)
    gateway = LiveMatching(
        Settings(database_url=env.url, ai_provider="rules"),
        FakeRouting({key: (1000, 200)}),
        clock=lambda: NOW,
    )
    batch = gateway.candidates(donation, set(), set())
    assert batch.candidates
    assert all(candidate.driver is None for candidate in batch.candidates)
    assert not any(
        decision.eligible for decision in evaluate(donation, batch, NOW, gateway.policy).decisions
    )


def reserve(env, match):
    with env.sessions() as session:
        version = session.get(Donation, match.donation_id).version
    return env.reservation.reserve(
        recipient_for(env, match),
        ReservationRequest(match_id=match.id, expected_donation_version=version),
        uuid4(),
        uuid4(),
    )


def assign(env, match):
    reserve(env, match)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(
            select(WorkflowStep).where(
                WorkflowStep.donation_id == match.donation_id,
                WorkflowStep.kind == "assignment",
                WorkflowStep.status == "pending",
            )
        )
    env.workflow.run_step(step.id, env.gateway)
    with env.sessions() as session:
        return session.scalar(
            select(Assignment).where(
                Assignment.donation_id == match.donation_id, Assignment.status == "assigned"
            )
        )


def driver_for(env, assignment):
    with env.sessions() as session:
        driver = session.get(Driver, assignment.driver_id)
    return next(a for a in env.actors.values() if a.user_id == driver.user_id)


def test_at1_at2_valid_offer_and_hard_filter(env):
    with env.sessions.begin() as session:
        row = session.get(RecipientState, env.actors["recipient2"].organization_id)
        row.profile = {**row.profile, "rejected_allergens": ["soy"]}
    match = offer(env)
    assert match.recipient_organization_id == env.actors["recipient"].organization_id
    assert "SYNTHETIC" in match.recommendation["explanation"]
    with env.sessions() as session:
        result = session.get(IntakeEvaluation, match.evaluation_id).result
        assert any("allergen_conflict" in d["reasons"] for d in result["decisions"])
        assert session.get(Donation, match.donation_id).status == "offered"


def test_at3_concurrent_accept_exactly_one_success(env):
    match = offer(env)

    def accept(_):
        try:
            return reserve(env, match)
        except AppError as exc:
            return exc.status

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(accept, range(2)))
    assert sum(isinstance(x, dict) for x in results) == 1
    assert 409 in results
    with env.sessions() as session:
        assert session.scalar(select(func.count()).select_from(Reservation)) == 1
        cap = session.get(Capacity, (match.recipient_organization_id, "chilled"))
        assert cap.committed_inbound_kg == 10


def test_same_key_replays_original_response_and_changed_body_conflicts(env):
    match = offer(env)
    actor = recipient_for(env, match)
    body = ReservationRequest(
        match_id=match.id, expected_donation_version=match.recommendation["donation_version"]
    )
    key = uuid4()
    first = env.reservation.reserve(actor, body, key, uuid4())
    assert env.reservation.reserve(actor, body, key, uuid4()) == first
    with pytest.raises(AppError, match="different details"):
        env.reservation.reserve(
            actor, body.model_copy(update={"expected_donation_version": 999}), key, uuid4()
        )


def test_two_donations_compete_for_recipient_capacity(env):
    # Both precomputed offers fit; the second acceptance must recheck current capacity.
    with env.sessions.begin() as session:
        session.get(RecipientState, env.actors["recipient2"].organization_id).verified = False
        session.get(
            Capacity, (env.actors["recipient"].organization_id, "chilled")
        ).reported_free_kg = 15
    first, second = offer(env), offer(env)
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(reserve, env, match) for match in (first, second)]
        results = []
        for future in futures:
            try:
                results.append(future.result())
            except AppError as exc:
                results.append(exc.status)
    assert sum(isinstance(x, dict) for x in results) == 1
    assert 409 in results
    with env.sessions() as session:
        cap = session.get(Capacity, (env.actors["recipient"].organization_id, "chilled"))
        assert cap.committed_inbound_kg == 10 and cap.reported_free_kg == 15


def test_at4_decline_rematches_other_recipient(env):
    first = offer(env)
    env.reservation.decline(
        recipient_for(env, first), first.id, VersionCommand(expected_version=1), uuid4(), uuid4()
    )
    second = offer(env, first.donation_id)
    assert first.recipient_organization_id != second.recipient_organization_id
    assert second.matching_round == 2


def test_at5_duplicate_delivery_and_publish_crash_are_recoverable(env):
    identifier = submit(env)

    def sent_then_crashed(event_id):
        env.workflow.consume(UUID(event_id))
        raise OSError("crash after send")

    assert (
        dispatch_pending(env.settings, publish=sent_then_crashed, clock=lambda: env.clock.now) == 0
    )
    env.clock.now += timedelta(seconds=31)
    dispatch_pending(
        env.settings,
        publish=lambda value: env.workflow.consume(UUID(value)),
        clock=lambda: env.clock.now,
    )
    consume_all(env)
    with env.sessions() as session:
        assert (
            session.scalar(
                select(func.count())
                .select_from(WorkflowStep)
                .where(WorkflowStep.donation_id == identifier)
            )
            == 1
        )
        assert (
            session.scalar(
                select(func.count())
                .select_from(StatusHistory)
                .where(StatusHistory.donation_id == identifier)
            )
            == 2
        )


def test_worker_lease_fences_old_results(env):
    identifier = submit(env)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(select(WorkflowStep).where(WorkflowStep.donation_id == identifier))
    old, donation, _, _ = env.workflow.claim(step.id)
    env.clock.now += timedelta(seconds=76)
    fresh, donation, _, _ = env.workflow.claim(step.id)
    batch = env.gateway.candidates(donation, set(), set())
    env.workflow.finish(old, batch)
    with env.sessions() as session:
        assert session.scalar(select(func.count()).select_from(IntakeEvaluation)) == 0
    env.workflow.finish(fresh, batch)
    env.workflow.finish(fresh, batch)
    with env.sessions() as session:
        assert session.scalar(select(func.count()).select_from(IntakeEvaluation)) == 1


def test_at6_unavailable_provider_exhausts_into_audited_replay(env):
    identifier = submit(env)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(select(WorkflowStep).where(WorkflowStep.donation_id == identifier))
    for _ in range(3):
        env.workflow.run_step(step.id, UnconfiguredMatching())
        env.clock.now += timedelta(seconds=35)
    with env.sessions() as session:
        failure = session.scalar(select(TaskFailure))
        donation = session.get(Donation, identifier)
        assert failure.attempts == 3
        assert session.scalar(select(func.count()).select_from(MatchOffer)) == 0
    env.workflow.replay(
        env.actors["operator"],
        failure.id,
        VersionCommand(expected_version=donation.version),
        uuid4(),
    )
    env.workflow.run_step(step.id, env.gateway)
    with env.sessions() as session:
        assert session.get(WorkflowStep, step.id).attempts == 4
        assert session.get(TaskFailure, failure.id).replay_count == 1


def test_at7_no_candidate_and_deadline_never_force_match(env):
    with env.sessions.begin() as session:
        for row in session.scalars(select(RecipientState)):
            row.verified = False
    identifier = submit(env)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(select(WorkflowStep).where(WorkflowStep.donation_id == identifier))
    env.workflow.run_step(step.id, env.gateway)
    with env.sessions() as session:
        evaluation = session.scalar(select(IntakeEvaluation))
    env.intake.process_evaluation(evaluation.id)
    consume_all(env)
    with env.sessions() as session:
        match_step = session.scalar(select(WorkflowStep).where(WorkflowStep.kind == "matching"))
    env.workflow.run_step(match_step.id, env.gateway)
    with env.sessions() as session:
        assert session.get(Donation, identifier).status == "no_match"
    another = submit(env)
    env.clock.now += timedelta(hours=3)
    env.workflow.sweep()
    with env.sessions() as session:
        assert session.get(Donation, another).status == "expired"
        assert session.scalar(select(func.count()).select_from(MatchOffer)) == 0


def test_full_reservation_pickup_delivery_and_impact_exactly_once(env):
    match = offer(env)
    assignment = assign(env, match)
    actor = driver_for(env, assignment)
    accepted = env.reservation.pickup_command(
        actor, assignment.id, "accept", VersionCommand(expected_version=1), uuid4(), uuid4()
    )
    picked = env.reservation.pickup_command(
        actor,
        assignment.id,
        "confirm-pickup",
        PickupConfirmation(
            expected_version=accepted["version"], handling_confirmed=True, observed_quantity_kg=10
        ),
        uuid4(),
        uuid4(),
    )
    body = DeliveryConfirmation(expected_version=picked["version"], delivery_confirmed=True)
    key = uuid4()
    delivered = env.reservation.pickup_command(
        actor, assignment.id, "confirm-delivery", body, key, uuid4()
    )
    assert delivered["donation"]["status"] == "delivered"
    assert (
        env.reservation.pickup_command(actor, assignment.id, "confirm-delivery", body, key, uuid4())
        == delivered
    )
    with env.sessions() as session:
        assert session.scalar(select(func.count()).select_from(Impact)) == 1
        cap = session.get(Capacity, (match.recipient_organization_id, "chilled"))
        assert cap.reported_free_kg == 10 and cap.committed_inbound_kg == 0
    consume_all(env)
    assert deliver_pending(env.url, SandboxNotifications(), clock=lambda: env.clock.now) > 0
    assert deliver_pending(env.url, SandboxNotifications(), clock=lambda: env.clock.now) == 0
    # The donor organization's operator sees the delivery in the current, partial UTC week.
    with env.sessions() as session:
        subject = session.get(User, env.actors["operator"].user_id).oidc_subject
    dashboard = DashboardService(env.url, clock=lambda: env.clock.now).home_dashboard(subject)
    weeks = dashboard.operations.delivered_by_week
    assert len(weeks) == 8
    assert weeks[-1].week_start == date(2026, 10, 26)
    assert (weeks[-1].delivered_kg, weeks[-1].delivered_count) == (10, 1)
    assert all(week.delivered_count == 0 for week in weeks[:-1])


def accepted_pickup(env):
    match = offer(env)
    assignment = assign(env, match)
    actor = driver_for(env, assignment)
    accepted = env.reservation.pickup_command(
        actor, assignment.id, "accept", VersionCommand(expected_version=1), uuid4(), uuid4()
    )
    return (
        assignment,
        actor,
        PickupConfirmation(
            expected_version=accepted["version"], handling_confirmed=True, observed_quantity_kg=10
        ),
    )


def test_delayed_pickup_refreshes_route_without_transaction_and_replays_offline(env):
    assignment, actor, body = accepted_pickup(env)
    env.clock.now += timedelta(seconds=301)
    calls = []

    def estimate(origin, destination):
        assert engine_for(env.url).pool.checkedout() == 0
        calls.append((origin, destination))
        return RouteEstimate(distance_m=1200, travel_time_s=240, provider="osrm")

    env.reservation.routing = SimpleNamespace(estimate=estimate)
    key = uuid4()
    picked = env.reservation.pickup_command(
        actor, assignment.id, "confirm-pickup", body, key, uuid4()
    )
    assert picked["donation"]["status"] == "picked_up"
    assert picked["route"]["source"] == "routing_provider"
    assert picked["route"]["travel_time_s"] == 240
    with env.sessions() as session:
        stored = session.get(Assignment, assignment.id)
        assert stored.candidate["route"] == picked["route"]
        assert stored.end > assignment.end
    # The receipt must win even when routing is no longer configured.
    env.reservation.routing = None
    assert (
        env.reservation.pickup_command(actor, assignment.id, "confirm-pickup", body, key, uuid4())
        == picked
    )
    assert len(calls) == 1


def test_refreshed_pickup_eta_cannot_overlap_the_drivers_next_assignment(env):
    assignment, actor, body = accepted_pickup(env)
    other = assign(env, offer(env))
    with env.sessions.begin() as session:
        # A future commitment that did not overlap the original saved ETA.
        future = session.get(Assignment, other.id)
        future.driver_id = assignment.driver_id
        future.start = assignment.end + timedelta(seconds=1)
        future.end = assignment.end + timedelta(minutes=30)
    env.clock.now += timedelta(seconds=301)
    env.reservation.routing = SimpleNamespace(
        estimate=lambda *_: RouteEstimate(distance_m=1200, travel_time_s=240, provider="osrm")
    )
    with pytest.raises(AppError) as error:
        env.reservation.pickup_command(
            actor, assignment.id, "confirm-pickup", body, uuid4(), uuid4()
        )
    assert error.value.code == "driver_busy"
    with env.sessions() as session:
        stored = session.get(Assignment, assignment.id)
        assert stored.status == "accepted"
        assert stored.end == assignment.end


def test_concurrent_delayed_pickup_retries_commit_one_collection(env):
    assignment, actor, body = accepted_pickup(env)
    env.clock.now += timedelta(seconds=301)
    barrier = Barrier(2)

    def estimate(origin, destination):
        barrier.wait(timeout=10)
        return RouteEstimate(distance_m=1200, travel_time_s=240, provider="osrm")

    env.reservation.routing = SimpleNamespace(estimate=estimate)
    key = uuid4()

    def pickup(_):
        return env.reservation.pickup_command(
            actor, assignment.id, "confirm-pickup", body, key, uuid4()
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(pickup, range(2)))
    assert results[0] == results[1]
    assert results[0]["donation"]["status"] == "picked_up"
    with env.sessions() as session:
        assert (
            session.scalar(
                select(func.count())
                .select_from(StatusHistory)
                .where(
                    StatusHistory.donation_id == assignment.donation_id,
                    StatusHistory.next_status == "picked_up",
                )
            )
            == 1
        )


@pytest.mark.parametrize(
    "failure,code",
    [
        ("outage", "routing_service_unavailable"),
        ("no_route", "pickup_infeasible"),
        ("unsafe_duration", "pickup_infeasible"),
        ("deadline", "donation_expired"),
        ("profile_changed", "route_inputs_changed"),
        ("synthetic", "synthetic_evaluation_disabled"),
    ],
)
def test_pickup_route_refresh_fails_closed_and_fences_changed_inputs(env, failure, code):
    assignment, actor, body = accepted_pickup(env)
    env.clock.now += timedelta(seconds=301)
    if failure == "synthetic":
        # A real evaluation must never acquire synthetic routes during refresh.
        with env.sessions.begin() as session:
            match = session.get(
                MatchOffer, session.get(Reservation, assignment.reservation_id).match_id
            )
            evaluation = session.get(IntakeEvaluation, match.evaluation_id)
            evaluation.batch = {**evaluation.batch, "synthetic": False}

    def estimate(origin, destination):
        assert engine_for(env.url).pool.checkedout() == 0
        if failure == "outage":
            raise DependencyUnavailable("routing_service_unavailable")
        if failure == "no_route":
            raise NoRoute
        if failure == "deadline":
            env.clock.now += timedelta(hours=8)
        if failure == "profile_changed":
            with env.sessions.begin() as session:
                profile = session.get(
                    RecipientState, assignment.candidate["recipient"]["organization_id"]
                )
                profile.version += 1
        return RouteEstimate(
            distance_m=1200,
            travel_time_s=86400 if failure == "unsafe_duration" else 240,
            provider="synthetic" if failure == "synthetic" else "osrm",
        )

    env.reservation.routing = SimpleNamespace(estimate=estimate)
    with pytest.raises(AppError) as error:
        env.reservation.pickup_command(
            actor, assignment.id, "confirm-pickup", body, uuid4(), uuid4()
        )
    assert error.value.code == code
    assert error.value.status == (503 if failure == "outage" else 409)
    with env.sessions() as session:
        assert session.get(Assignment, assignment.id).status == "accepted"
        assert session.get(Donation, assignment.donation_id).status == "pickup_assigned"
        assert session.scalar(select(func.count()).select_from(Impact)) == 0


def test_driver_decline_keeps_recipient_and_reassigns(env):
    match = offer(env)
    assignment = assign(env, match)
    actor = driver_for(env, assignment)
    env.reservation.pickup_command(
        actor, assignment.id, "decline", VersionCommand(expected_version=1), uuid4(), uuid4()
    )
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(
            select(WorkflowStep).where(
                WorkflowStep.kind == "assignment", WorkflowStep.status == "pending"
            )
        )
    env.workflow.run_step(step.id, env.gateway)
    with env.sessions() as session:
        active = session.scalar(select(Assignment).where(Assignment.status == "assigned"))
        assert active.driver_id != assignment.driver_id
        assert session.scalar(select(Reservation)).status == "active"
        assert (
            session.get(Capacity, (match.recipient_organization_id, "chilled")).committed_inbound_kg
            == 10
        )


def set_driver_role(env, driver_id, granted):
    with env.sessions.begin() as session:
        row = session.get(Driver, driver_id)
        if granted:
            session.add(
                Membership(user_id=row.user_id, organization_id=row.organization_id, role="driver")
            )
        else:
            session.delete(session.get(Membership, (row.user_id, row.organization_id, "driver")))


def test_revoked_driver_role_gets_no_new_pickups_until_granted_again(env):
    identifier = submit(env)
    with env.sessions.begin() as session:
        for driver_id in env.drivers:
            row = session.get(Driver, driver_id)
            row.facts = {
                **row.facts,
                "routing_origin": env.donor.pickup_location.model_dump(mode="json"),
                "routing_origin_observed_at": NOW.isoformat(),
            }
    with env.sessions() as session:
        donation = snapshot(session.get(Donation, identifier), env.clock.now)
    point = env.donor.pickup_location
    live = LiveMatching(
        Settings(database_url=env.url, ai_provider="rules"),
        FakeRouting(
            {(point.latitude, point.longitude, point.latitude, point.longitude): (900, 200)}
        ),
        clock=lambda: env.clock.now,
    )

    def drivers():
        # The driver profile stays behind after a revoke; only the role decides eligibility.
        return {
            candidate.driver.id if candidate.driver else None
            for gateway in (env.gateway, live)
            for candidate in gateway.candidates(donation, set(), set()).candidates
        }

    first = env.gateway.candidates(donation, set(), set()).candidates[0].driver.id
    second = next(driver_id for driver_id in env.drivers if driver_id != first)
    set_driver_role(env, first, granted=False)
    assert first not in drivers()
    assert second in drivers()
    set_driver_role(env, second, granted=False)
    assert drivers() == {None}
    set_driver_role(env, first, granted=True)
    assert first in drivers()
    assert second not in drivers()


def test_assignment_refuses_a_driver_whose_role_was_revoked_after_matching(env):
    match = offer(env)
    reserve(env, match)
    candidate = EligibilityCandidate.model_validate(match.candidate)
    set_driver_role(env, candidate.driver.id, granted=False)
    with pytest.raises(AppError) as error, env.sessions.begin() as session:
        env.reservation.assign(
            session,
            locked_donation(session, match.donation_id),
            session.get(MatchOffer, match.id),
            candidate,
            env.clock.now,
            uuid4(),
        )
    assert error.value.code == "driver_unavailable"
    with env.sessions() as session:
        assert session.scalar(select(func.count()).select_from(Assignment)) == 0
        assert session.get(Donation, match.donation_id).status == "reserved"


def test_cancel_vs_pickup_race_leaves_consistent_allocation(env):
    match = offer(env)
    assignment = assign(env, match)
    actor = driver_for(env, assignment)
    accepted = env.reservation.pickup_command(
        actor, assignment.id, "accept", VersionCommand(expected_version=1), uuid4(), uuid4()
    )
    with env.sessions() as session:
        version = session.get(Donation, match.donation_id).version

    def cancel():
        return env.reservation.cancel(
            env.actors["donor"],
            match.donation_id,
            DonationCommand(expected_donation_version=version),
            uuid4(),
            uuid4(),
        )

    def pickup():
        return env.reservation.pickup_command(
            actor,
            assignment.id,
            "confirm-pickup",
            PickupConfirmation(
                expected_version=accepted["version"],
                handling_confirmed=True,
                observed_quantity_kg=10,
            ),
            uuid4(),
            uuid4(),
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(cancel), pool.submit(pickup)]
        outcomes = []
        for job in jobs:
            try:
                outcomes.append(job.result())
            except AppError as exc:
                outcomes.append(exc.status)
    assert 409 in outcomes
    with env.sessions() as session:
        donation = session.get(Donation, match.donation_id)
        cap = session.get(Capacity, (match.recipient_organization_id, "chilled"))
        assert (donation.status, cap.committed_inbound_kg) in {
            ("cancelled", Decimal(0)),
            ("picked_up", Decimal(10)),
        }


def test_scoped_http_errors_and_stream_replay(env):
    match = offer(env)
    actor = recipient_for(env, match)
    env.current.actor = actor
    assert env.client.get(f"/api/v1/matches/{match.id}").status_code == 200
    env.current.actor = (
        env.actors["recipient2"] if actor == env.actors["recipient"] else env.actors["recipient"]
    )
    assert env.client.get(f"/api/v1/matches/{match.id}").status_code == 404
    assert env.client.get("/api/v1/operations/failures").status_code == 403
    assert publish_stream(env.url, clock=lambda: env.clock.now) > 0
    assert publish_stream(env.url, clock=lambda: env.clock.now) == 0
    stream = StreamService(env.url, clock=lambda: env.clock.now)
    rows = stream.read(actor, 0)
    assert rows and len({row["sequence"] for row in rows}) == len(rows)
    outsider = Actor(user_id=uuid4(), organization_id=uuid4(), role="recipient")
    assert stream.read(outsider, 0) == []
    assert stream.read(actor, rows[-1]["sequence"]) == []
    env.clock.now += timedelta(days=8)
    assert stream.prune() > 0
    with pytest.raises(AppError) as exc:
        stream.cursor("0")
    assert exc.value.code == "stream_cursor_expired"


def test_stale_matching_result_cannot_reopen_cancelled_donation(env):
    identifier = submit(env)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(select(WorkflowStep))
    claimed, donation, _, _ = env.workflow.claim(step.id)
    batch = env.gateway.candidates(donation, set(), set())
    env.reservation.cancel(
        env.actors["donor"],
        identifier,
        DonationCommand(expected_donation_version=donation.version),
        uuid4(),
        uuid4(),
    )
    env.workflow.finish(claimed, batch)
    with env.sessions() as session:
        assert session.get(Donation, identifier).status == "cancelled"
        assert session.get(WorkflowStep, step.id).status == "stale"
        assert session.scalar(select(func.count()).select_from(IntakeEvaluation)) == 0


def test_expired_route_triggers_fresh_eligibility_round(env):
    identifier = submit(env)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(select(WorkflowStep).where(WorkflowStep.kind == "eligibility"))
    env.workflow.run_step(step.id, env.gateway)
    with env.sessions() as session:
        evaluation = session.scalar(select(IntakeEvaluation))
    env.intake.process_evaluation(evaluation.id)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(select(WorkflowStep).where(WorkflowStep.kind == "matching"))
    env.clock.now += timedelta(minutes=20)
    env.workflow.run_step(step.id, env.gateway)
    with env.sessions() as session:
        donation = session.get(Donation, identifier)
        assert donation.status == "matching" and donation.matching_round == 2
        assert session.get(WorkflowStep, step.id).status == "stale"


def test_abandoned_intake_delivery_is_republished_with_same_id(env):
    submit(env)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(select(WorkflowStep).where(WorkflowStep.kind == "eligibility"))
    env.workflow.run_step(step.id, env.gateway)
    with env.sessions.begin() as session:
        row = session.scalar(
            select(OutboxEvent).where(OutboxEvent.event_type == "intake.evaluation_requested.v1")
        )
        row.published_at = env.clock.now
        original = row.event_id
    env.clock.now += timedelta(seconds=76)
    env.workflow.recover_intake()
    with env.sessions() as session:
        assert session.get(OutboxEvent, original).published_at is None
        assert session.scalar(select(func.count()).select_from(IntakeEvaluation)) == 1


def test_unconsumed_acknowledged_broker_event_is_republished(env):
    identifier = submit(env)
    published = []
    dispatch_pending(env.settings, publish=published.append, clock=lambda: env.clock.now)
    env.clock.now += timedelta(seconds=76)
    dispatch_pending(env.settings, publish=published.append, clock=lambda: env.clock.now)
    assert len(published) == 2 and published[0] == published[1]
    env.workflow.consume(UUID(published[-1]))
    with env.sessions() as session:
        assert session.get(Donation, identifier).status == "matching"


def test_driver_commitment_race_uses_one_driver_lock(env):
    first, second = offer(env), offer(env)
    reserve(env, first)
    reserve(env, second)

    def allocate(match):
        with env.sessions.begin() as session:
            from foodbridge.db.workflow import locked_donation

            donation = locked_donation(session, match.donation_id)
            from foodbridge.domain.intake import EligibilityCandidate

            candidate = EligibilityCandidate.model_validate(match.candidate)
            candidate.driver = DriverFacts.model_validate(first.candidate["driver"])
            return env.reservation.assign(
                session,
                donation,
                session.get(MatchOffer, match.id),
                candidate,
                env.clock.now,
                uuid4(),
            )

    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(allocate, match) for match in (first, second)]
        results = []
        for job in jobs:
            try:
                results.append(job.result())
            except AppError as exc:
                results.append(exc.code)
    assert "driver_busy" in results
    with env.sessions() as session:
        assert session.scalar(select(func.count()).select_from(Assignment)) == 1


def test_accept_vs_offer_expiry_race_never_leaves_double_allocation(env):
    match = offer(env)
    with env.sessions.begin() as session:
        session.get(MatchOffer, match.id).expires_at = env.clock.now
    with ThreadPoolExecutor(max_workers=2) as pool:
        accept_job = pool.submit(reserve, env, match)
        sweep_job = pool.submit(env.workflow.sweep)
        with pytest.raises(AppError):
            accept_job.result()
        sweep_job.result()
    with env.sessions() as session:
        assert session.scalar(select(func.count()).select_from(Reservation)) == 0
        assert (
            session.get(Capacity, (match.recipient_organization_id, "chilled")).committed_inbound_kg
            == 0
        )


def test_stream_cursor_order_follows_publication_of_committed_rows(env):
    from foodbridge.agents.intake.service import _event

    target = [{"organization_id": str(env.actors["donor"].organization_id), "role": "donor"}]
    session_a = env.sessions()
    try:
        event_a = _event(session_a, uuid4(), 1, "donation.updated.v1", env.clock.now, uuid4(), {})
        event_a.audience = target
        session_a.flush()  # Deliberately leave the earlier business transaction uncommitted.
        with env.sessions.begin() as session_b:
            event_b = _event(
                session_b, uuid4(), 1, "donation.updated.v1", env.clock.now, uuid4(), {}
            )
            event_b.audience = target
        assert publish_stream(env.url, clock=lambda: env.clock.now) == 1
        session_a.commit()
        assert publish_stream(env.url, clock=lambda: env.clock.now) == 1
        stream = StreamService(env.url)
        items = stream.read(env.actors["donor"], 0)
        assert [x["event"]["event_id"] for x in items] == [
            str(event_b.event_id),
            str(event_a.event_id),
        ]
    finally:
        session_a.close()


def test_client_role_selector_cannot_grant_another_membership(env, monkeypatch):
    env.app.dependency_overrides.pop(current_actor)
    with env.sessions() as session:
        subject = session.get(User, env.actors["donor"].user_id).oidc_subject
    monkeypatch.setattr("foodbridge.auth.identity.verified_subject", lambda *_: subject)
    headers = {"Authorization": "Bearer test", "X-FoodBridge-Role": "recipient"}
    assert env.client.get("/api/v1/matches", headers=headers).status_code == 403
    headers["X-FoodBridge-Role"] = "donor"
    assert env.client.get("/api/v1/session", headers=headers).status_code == 200
    with env.sessions.begin() as session:
        session.get(User, env.actors["donor"].user_id).active = False
    assert env.client.get("/api/v1/session", headers=headers).status_code == 403


def pending_agent(env, *, model=True):
    from foodbridge.agents.orchestrator.agent import OrchestratorAgent

    identifier = submit(env)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(select(WorkflowStep).where(WorkflowStep.donation_id == identifier))
    settings = Settings(
        database_url=env.url,
        ai_provider="openai" if model else "rules",
        ai_api_key="test-key-only" if model else None,
        ai_model="test-model" if model else None,
        enable_local_workflow_demo=True,
        enable_local_intake_demo=True,
    )
    return OrchestratorAgent(settings, lambda: env.clock.now), step


def test_ai_orchestrator_uses_shared_model_client_and_dispatches_once(env):
    import json

    import httpx

    from foodbridge.agents.orchestrator.agent import DISPATCH_EVENT
    from foodbridge.integrations.ai import generate_structured

    agent, step = pending_agent(env)
    observed = []

    def response(request):
        body = json.loads(request.content)
        facts = json.loads(body["input"])
        observed.append(facts)
        assert "Orchestrator Agent" in body["instructions"]
        assert "Synthetic kitchen" not in body["input"] and "food_name" not in body["input"]
        plan = {
            "step_id": facts["step_id"],
            "donation_version": facts["donation_version"],
            "matching_round": facts["matching_round"],
            "tool": "prepare_candidates",
            "delay_s": 0,
            "summary": "Start candidate preparation while sufficient time remains.",
        }
        return httpx.Response(
            200,
            json={
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "content": [{"type": "output_text", "text": json.dumps(plan)}],
                    }
                ],
            },
        )

    def generate(settings, **kwargs):
        return generate_structured(settings, transport=httpx.MockTransport(response), **kwargs)

    agent.plan_step(step.id, generate=generate)
    agent.plan_step(step.id, generate=generate)  # Planning lease suppresses duplicate calls.
    assert len(observed) == 1
    with env.sessions() as session:
        meta = session.get(WorkflowStep, step.id).data["orchestrator"]
        assert meta["decisions"][0]["mode"] == "model"
        assert meta["decisions"][0]["model"] == "test-model"
        assert "test-key-only" not in json.dumps(meta)
        event = session.scalar(select(OutboxEvent).where(OutboxEvent.event_type == DISPATCH_EVENT))
        assert set(event.envelope["payload"]) == {"donation_id", "step_id", "dispatch_token"}
    calls = []
    agent.dispatch(event.event_id, publish=lambda task, args: calls.append((task, args)))
    agent.dispatch(event.event_id, publish=lambda task, args: calls.append((task, args)))
    assert len(calls) == 1 and calls[0][0] == "foodbridge.matching.prepare"
    token = calls[0][1][1]
    env.workflow.run_step(step.id, env.gateway, dispatch_token=token)
    env.workflow.run_step(step.id, env.gateway, dispatch_token=token)
    with env.sessions() as session:
        assert session.scalar(select(func.count()).select_from(IntakeEvaluation)) == 1
    env.current.actor = env.actors["operator"]
    audit = env.client.get(f"/api/v1/operations/orchestrator/decisions/{step.id}")
    assert audit.status_code == 200 and audit.json()["decisions"][0]["mode"] == "model"
    audits = env.client.get(
        f"/api/v1/operations/orchestrator/decisions?donation_id={step.donation_id}"
    )
    assert audits.status_code == 200 and audits.json()[0]["step_id"] == str(step.id)
    assert (
        env.client.get(
            f"/api/v1/operations/orchestrator/decisions?donation_id={uuid4()}"
        ).status_code
        == 404
    )
    env.current.actor = env.actors["recipient"]
    assert env.client.get(f"/api/v1/operations/orchestrator/decisions/{step.id}").status_code == 403


def test_ai_orchestrator_can_wait_then_use_feedback_to_continue(env):
    from foodbridge.domain.orchestration import OrchestrationPlan

    agent, step = pending_agent(env)
    inputs = []

    def generate(_settings, **kwargs):
        import json

        obs = json.loads(kwargs["user_input"])
        inputs.append(obs)
        return OrchestrationPlan(
            step_id=obs["step_id"],
            donation_version=obs["donation_version"],
            matching_round=obs["matching_round"],
            tool="wait" if len(inputs) == 1 else "prepare_candidates",
            delay_s=10 if len(inputs) == 1 else 0,
            summary="Wait briefly for a transient dependency."
            if len(inputs) == 1
            else "Resume after waiting.",
        )

    agent.plan_step(step.id, generate=generate)
    with env.sessions() as session:
        row = session.get(WorkflowStep, step.id)
        assert row.next_attempt_at == NOW + timedelta(seconds=10)
        assert row.data["orchestrator"]["decisions"][0]["outcome"] == "deferred"
    agent.plan_step(step.id, generate=generate)
    assert len(inputs) == 1
    env.clock.now += timedelta(seconds=11)
    agent.plan_step(step.id, generate=generate)
    assert inputs[-1]["previous_decision"]["tool"] == "wait"
    with env.sessions() as session:
        assert session.get(WorkflowStep, step.id).data["orchestrator"]["status"] == "dispatched"


@pytest.mark.parametrize("invalid", ["version", "stage", "invented_tool"])
def test_ai_invalid_plan_escalates_without_executing_it(env, invalid):
    from foodbridge.agents.orchestrator.agent import DISPATCH_EVENT

    agent, step = pending_agent(env)

    def generate(_settings, **kwargs):
        import json

        obs = json.loads(kwargs["user_input"])
        return {
            "step_id": obs["step_id"],
            "donation_version": 999 if invalid == "version" else obs["donation_version"],
            "matching_round": obs["matching_round"],
            "tool": {"stage": "coordinate_pickup", "invented_tool": "confirm_delivery"}.get(
                invalid, "prepare_candidates"
            ),
            "delay_s": 0,
            "summary": "Invalid proposed action.",
        }

    agent.plan_step(step.id, generate=generate)
    with env.sessions() as session:
        row = session.get(WorkflowStep, step.id)
        assert row.status == "failed"
        assert row.data["orchestrator"]["decisions"][0]["mode"] == "rejected"
        assert (
            session.scalar(
                select(func.count())
                .select_from(OutboxEvent)
                .where(OutboxEvent.event_type == DISPATCH_EVENT)
            )
            == 0
        )
        assert session.scalar(select(func.count()).select_from(Reservation)) == 0
        assert session.scalar(select(TaskFailure)).code == "orchestrator_invalid_plan"


def test_ai_planning_holds_no_database_lock_and_cannot_override_cancellation(env):
    from foodbridge.agents.orchestrator.agent import DISPATCH_EVENT
    from foodbridge.domain.orchestration import OrchestrationPlan

    agent, step = pending_agent(env)

    def generate(_settings, **kwargs):
        import json

        obs = json.loads(kwargs["user_input"])
        # A separate connection can commit cancellation while the provider is running.
        with ThreadPoolExecutor(max_workers=1) as pool:
            pool.submit(
                env.reservation.cancel,
                env.actors["donor"],
                step.donation_id,
                DonationCommand(expected_donation_version=obs["donation_version"]),
                uuid4(),
                uuid4(),
            ).result(timeout=3)
        return OrchestrationPlan(
            step_id=step.id,
            donation_version=obs["donation_version"],
            matching_round=obs["matching_round"],
            tool="prepare_candidates",
            delay_s=0,
            summary="Continue.",
        )

    agent.plan_step(step.id, generate=generate)
    with env.sessions() as session:
        assert session.get(Donation, step.donation_id).status == "cancelled"
        assert session.get(WorkflowStep, step.id).data["orchestrator"]["status"] == "stale"
        assert (
            session.scalar(
                select(func.count())
                .select_from(OutboxEvent)
                .where(OutboxEvent.event_type == DISPATCH_EVENT)
            )
            == 0
        )


def test_ai_provider_failure_is_explicit_fallback_not_model_success(env):
    agent, step = pending_agent(env)

    def unavailable(*_args, **_kwargs):
        raise TimeoutError("sensitive provider exception")

    agent.plan_step(step.id, generate=unavailable)
    with env.sessions() as session:
        decision = session.get(WorkflowStep, step.id).data["orchestrator"]["decisions"][0]
        assert decision["mode"] == "fallback"
        assert decision["failure_code"] == "orchestrator_provider_unavailable"
        assert "sensitive" not in str(decision)


def test_rules_mode_never_claims_an_ai_decision(env):
    agent, step = pending_agent(env, model=False)

    def forbidden(*_args, **_kwargs):
        raise AssertionError("Rules mode must not call a model")

    agent.plan_step(step.id, generate=forbidden)
    with env.sessions() as session:
        assert (
            session.get(WorkflowStep, step.id).data["orchestrator"]["decisions"][0]["mode"]
            == "rules"
        )


def test_new_planning_lease_fences_old_plans_and_old_dispatch_tokens(env):
    from foodbridge.agents.orchestrator.agent import DISPATCH_EVENT, baseline_plan

    agent, step = pending_agent(env)
    old, old_token, old_generation = agent.observe(step.id)
    env.clock.now += timedelta(seconds=76)
    fresh, token, generation = agent.observe(step.id)
    agent.apply(old, old_token, old_generation, baseline_plan(old), "model", None)
    with env.sessions() as session:
        assert (
            session.scalar(
                select(func.count())
                .select_from(OutboxEvent)
                .where(OutboxEvent.event_type == DISPATCH_EVENT)
            )
            == 0
        )
    agent.apply(fresh, token, generation, baseline_plan(fresh), "model", None)
    assert env.workflow.claim(step.id, old_token) is None
    assert env.workflow.claim(step.id, token) is not None


def test_ai_dispatch_send_before_receipt_crash_redelivers_one_effect(env):
    from foodbridge.agents.orchestrator.agent import DISPATCH_EVENT

    agent, step = pending_agent(env, model=False)
    agent.plan_step(step.id)
    with env.sessions() as session:
        event = session.scalar(select(OutboxEvent).where(OutboxEvent.event_type == DISPATCH_EVENT))

    def sent_then_crashed(task, args):
        env.workflow.run_step(UUID(args[0]), env.gateway, dispatch_token=args[1])
        raise OSError("crash after publish")

    with pytest.raises(OSError):
        agent.dispatch(event.event_id, publish=sent_then_crashed)
    agent.dispatch(
        event.event_id,
        publish=lambda task, args: env.workflow.run_step(
            UUID(args[0]), env.gateway, dispatch_token=args[1]
        ),
    )
    with env.sessions() as session:
        assert session.scalar(select(func.count()).select_from(IntakeEvaluation)) == 1


def test_ai_can_request_fresh_eligibility_through_a_validated_tool(env):
    import json

    from foodbridge.domain.orchestration import OrchestrationPlan

    agent, first = pending_agent(env)
    env.workflow.run_step(first.id, env.gateway)
    with env.sessions() as session:
        evaluation = session.scalar(select(IntakeEvaluation))
    env.intake.process_evaluation(evaluation.id)
    consume_all(env)
    with env.sessions() as session:
        step = session.scalar(select(WorkflowStep).where(WorkflowStep.kind == "matching"))

    def generate(_settings, **kwargs):
        facts = json.loads(kwargs["user_input"])
        return OrchestrationPlan(
            step_id=facts["step_id"],
            donation_version=facts["donation_version"],
            matching_round=facts["matching_round"],
            tool="refresh_eligibility",
            delay_s=0,
            summary="Refresh candidate facts before another ranking attempt.",
        )

    agent.plan_step(step.id, generate=generate)
    with env.sessions() as session:
        assert session.get(Donation, step.donation_id).matching_round == 2
        row = session.get(WorkflowStep, step.id)
        assert row.status == "stale" and row.data["orchestrator"]["status"] == "revalidated"
        assert (
            session.scalar(
                select(WorkflowStep).where(
                    WorkflowStep.kind == "eligibility", WorkflowStep.matching_round == 2
                )
            ).status
            == "pending"
        )


def test_ai_replans_a_failed_worker_at_its_retry_time(env):
    agent, step = pending_agent(env, model=False)
    agent.plan_step(step.id)
    with env.sessions() as session:
        token = session.get(WorkflowStep, step.id).data["orchestrator"]["dispatch_token"]
    assert env.workflow.claim(step.id) is None  # A plan-managed step requires its token.
    env.workflow.run_step(step.id, UnconfiguredMatching(), dispatch_token=token)
    env.clock.now += timedelta(seconds=10)
    claim = agent.observe(step.id)
    assert claim is not None
    assert claim[0].attempts == 1
    assert claim[0].failure_code == "matching_service_unavailable"


def test_ai_decision_that_finishes_after_deadline_cannot_dispatch(env):
    import json

    from foodbridge.agents.orchestrator.agent import DISPATCH_EVENT
    from foodbridge.domain.orchestration import OrchestrationPlan

    agent, step = pending_agent(env)

    def generate(_settings, **kwargs):
        facts = json.loads(kwargs["user_input"])
        env.clock.now += timedelta(hours=3)
        return OrchestrationPlan(
            step_id=facts["step_id"],
            donation_version=facts["donation_version"],
            matching_round=facts["matching_round"],
            tool="prepare_candidates",
            delay_s=0,
            summary="Continue.",
        )

    agent.plan_step(step.id, generate=generate)
    with env.sessions() as session:
        assert session.get(WorkflowStep, step.id).data["orchestrator"]["status"] == "stale"
        assert (
            session.scalar(
                select(func.count())
                .select_from(OutboxEvent)
                .where(OutboxEvent.event_type == DISPATCH_EVENT)
            )
            == 0
        )
    env.workflow.sweep()
    with env.sessions() as session:
        assert session.get(Donation, step.donation_id).status == "expired"


def test_operations_snapshots_history_scope_and_pagination(env):
    first, second = submit(env), submit(env)
    env.current.actor = env.actors["operator"]
    page = env.client.get("/api/v1/operations/donations?limit=1")
    assert page.status_code == 200
    result = page.json()
    assert len(result["items"]) == 1 and result["next_cursor"]
    following = env.client.get(
        "/api/v1/operations/donations", params={"limit": 1, "cursor": result["next_cursor"]}
    ).json()
    assert {result["items"][0]["id"], following["items"][0]["id"]} == {str(first), str(second)}
    detail = env.client.get(f"/api/v1/operations/donations/{first}").json()
    history = env.client.get(f"/api/v1/operations/donations/{first}/history").json()
    assert detail["version"] == history["items"][-1]["version"]
    env.current.actor = Actor(user_id=uuid4(), organization_id=uuid4(), role="operator")
    assert env.client.get("/api/v1/operations/donations").json()["items"] == []
    assert env.client.get(f"/api/v1/operations/donations/{first}").status_code == 404
    assert env.client.get(f"/api/v1/operations/donations/{first}/history").status_code == 404


def test_driver_reads_include_delivery_destination_and_route(env):
    match = offer(env)
    assignment = assign(env, match)
    env.current.actor = driver_for(env, assignment)
    response = env.client.get("/api/v1/pickups")
    assert response.status_code == 200
    pickup = response.json()["items"][0]
    assert pickup["recipient_organization_id"] == str(match.recipient_organization_id)
    assert pickup["delivery_location"]["address"]
    assert pickup["route"]["source"] == "synthetic"


def test_smtp_destination_requires_contact_consent_and_current_audience(env):
    from foodbridge.db.workflow_models import Notification, NotificationContact
    from foodbridge.integrations.email import SMTPNotifications

    offer(env)
    consume_all(env)
    with env.sessions() as session:
        notification = session.scalar(select(Notification))
        identifier, user_id = notification.id, notification.user_id
    adapter = SMTPNotifications(env.settings)
    with pytest.raises(ValueError, match="unavailable"):
        adapter.destination(str(identifier), str(user_id))
    with env.sessions.begin() as session:
        session.add(
            NotificationContact(
                user_id=user_id,
                email="verified@example.test",
                enabled=True,
                updated_at=env.clock.now,
            )
        )
    assert adapter.destination(str(identifier), str(user_id)) == "verified@example.test"
    with env.sessions.begin() as session:
        session.get(User, user_id).active = False
    with pytest.raises(ValueError, match="unavailable"):
        adapter.destination(str(identifier), str(user_id))


def test_operator_release_is_scoped_to_donor_organization(env):
    match = offer(env)
    result = reserve(env, match)
    identifier = UUID(result["id"])
    outsider = Actor(user_id=uuid4(), organization_id=uuid4(), role="operator")
    with pytest.raises(AppError) as error:
        env.reservation.release(
            outsider, identifier, VersionCommand(expected_version=1), uuid4(), uuid4()
        )
    assert error.value.status == 404
    released = env.reservation.release(
        env.actors["operator"], identifier, VersionCommand(expected_version=1), uuid4(), uuid4()
    )
    assert released["status"] == "released"


def test_protected_metrics_expose_counts_without_actor_data(env):
    from pydantic import SecretStr

    env.app.state.settings = env.settings.model_copy(
        update={"metrics_token": SecretStr("test-monitoring")}
    )
    submit(env)
    assert env.client.get("/internal/metrics").status_code == 404
    result = env.client.get(
        "/internal/metrics", headers={"Authorization": "Bearer test-monitoring"}
    )
    assert result.status_code == 200
    assert "foodbridge_dependencies_available 1.0" in result.text
    assert str(env.actors["donor"].user_id) not in result.text
    assert "foodbridge_steps" in result.text


def test_donor_organization_selection_narrows_verified_memberships(env, monkeypatch):
    from foodbridge.auth.identity import current_donor

    actor = env.actors["donor"]
    other_org = env.actors["recipient2"].organization_id
    with env.sessions.begin() as session:
        subject = session.get(User, actor.user_id).oidc_subject
        session.add(Membership(user_id=actor.user_id, organization_id=other_org, role="donor"))
    monkeypatch.setattr("foodbridge.auth.identity.verified_subject", lambda *args: subject)
    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(settings=env.settings)),
        headers={"authorization": "Bearer verified-token"},
    )
    with pytest.raises(AppError) as error:
        current_donor(request, None)
    assert error.value.status == 409
    request.headers["x-organization-id"] = str(other_org)
    assert current_donor(request, None).organization_id == other_org
    request.headers["x-organization-id"] = str(uuid4())
    with pytest.raises(AppError) as error:
        current_donor(request, None)
    assert error.value.status == 403


def test_application_profile_update_is_versioned_idempotent_and_audited(env):
    env.current.actor = env.actors["recipient"]
    current = env.client.get("/api/v1/receiving-profile").json()
    body = {
        "expected_version": current["profile"]["version"],
        "expected_capacity_versions": current["capacity_versions"],
        "profile": current["profile"],
        "reported_free_kg_by_storage": {"chilled": 30},
    }
    key = str(uuid4())
    response = env.client.post(
        "/api/v1/receiving-profile", json=body, headers={"Idempotency-Key": key}
    )
    assert response.status_code == 200, response.text
    assert response.json()["profile"]["available_capacity_kg_by_storage"] == {"chilled": 30}
    assert response.json()["profile"]["version"] == 2
    assert (
        env.client.post(
            "/api/v1/receiving-profile", json=body, headers={"Idempotency-Key": key}
        ).json()
        == response.json()
    )
    assert (
        env.client.post(
            "/api/v1/receiving-profile", json=body, headers={"Idempotency-Key": str(uuid4())}
        ).status_code
        == 409
    )
    with env.sessions() as session:
        event = session.scalar(
            select(OutboxEvent).where(OutboxEvent.event_type == "recipient.updated.v1")
        )
        assert event and event.aggregate_version == 2
        assert "Synthetic kitchen" not in str(event.envelope)
    env.current.actor = env.actors["driver"]
    assert env.client.get("/api/v1/receiving-profile").status_code == 403


def edit_receiving_preferences(env, *, rejected=None):
    current = env.client.get("/api/v1/receiving-profile").json()
    profile = current["profile"]
    if rejected is not None:
        profile = {**profile, "rejected_allergens": rejected}
    response = env.client.post(
        "/api/v1/receiving-profile",
        json={
            "expected_version": current["profile"]["version"],
            "expected_capacity_versions": current["capacity_versions"],
            "profile": profile,
            "reported_free_kg_by_storage": current["reported_free_kg_by_storage"],
        },
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert response.status_code == 200, response.text
    return response.json()


def single_recipient_offer(env):
    with env.sessions.begin() as session:
        session.get(RecipientState, env.actors["recipient2"].organization_id).verified = False
    match = offer(env)
    env.current.actor = recipient_for(env, match)
    return match


def test_profile_edit_rematches_same_recipient_with_new_version_and_no_duplicate_steps(env):
    original = single_recipient_offer(env)
    edit_receiving_preferences(env, rejected=["peanut", "shellfish"])
    stale = env.client.get("/api/v1/matches").json()["items"][0]
    assert stale["requires_revalidation"] is True
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda _: env.workflow.sweep(), range(2)))
    env.workflow.sweep()
    with env.sessions() as session:
        donation = session.get(Donation, original.donation_id)
        assert donation.status == "matching" and donation.matching_round == 2
        assert session.get(MatchOffer, original.id).status == "superseded"
        assert (
            session.scalar(
                select(func.count())
                .select_from(WorkflowStep)
                .where(
                    WorkflowStep.donation_id == donation.id,
                    WorkflowStep.matching_round == 2,
                    WorkflowStep.kind == "eligibility",
                )
            )
            == 1
        )
    replacement = offer(env, original.donation_id)
    assert replacement.id != original.id
    assert replacement.recipient_organization_id == original.recipient_organization_id
    assert replacement.candidate["recipient"]["version"] == 2
    views = env.client.get("/api/v1/matches").json()["items"]
    assert (
        next(v for v in views if v["recommendation"]["id"] == str(replacement.id))[
            "requires_revalidation"
        ]
        is False
    )
    body = ReservationRequest(
        match_id=replacement.id,
        expected_donation_version=replacement.recommendation["donation_version"],
    )
    key = uuid4()
    result = env.reservation.reserve(env.current.actor, body, key, uuid4())
    assert env.reservation.reserve(env.current.actor, body, key, uuid4()) == result
    with env.sessions() as session:
        assert (
            session.get(
                Capacity, (env.current.actor.organization_id, "chilled")
            ).committed_inbound_kg
            == 10
        )


def test_profile_edit_rechecks_hard_policy_instead_of_reissuing_ineligible_food(env):
    original = single_recipient_offer(env)
    edit_receiving_preferences(env, rejected=["soy"])
    env.workflow.sweep()
    assert offer(env, original.donation_id) is None
    with env.sessions() as session:
        assert session.get(Donation, original.donation_id).status == "no_match"
        assert session.get(MatchOffer, original.id).status == "superseded"
        assert session.scalar(select(func.count()).select_from(Reservation)) == 0


def test_profile_recovery_rolls_back_retirement_and_outbox_when_scheduling_fails(env, monkeypatch):
    original = single_recipient_offer(env)
    edit_receiving_preferences(env)
    schedule = env.workflow.schedule

    def fail(*args, **kwargs):
        raise RuntimeError("Interrupted before committing recovery")

    monkeypatch.setattr(env.workflow, "schedule", fail)
    with pytest.raises(RuntimeError):
        env.workflow.sweep()
    with env.sessions() as session:
        assert session.get(MatchOffer, original.id).status == "offered"
        assert session.get(Donation, original.donation_id).matching_round == 1
        assert (
            session.scalar(
                select(func.count())
                .select_from(StatusHistory)
                .where(
                    StatusHistory.donation_id == original.donation_id,
                    StatusHistory.reason == "recipient_profile_changed",
                )
            )
            == 0
        )
    monkeypatch.setattr(env.workflow, "schedule", schedule)
    env.workflow.sweep()
    assert offer(env, original.donation_id).candidate["recipient"]["version"] == 2


def test_profile_recovery_does_not_release_accepted_reservations(env):
    original = single_recipient_offer(env)
    held = env.reservation.reserve(
        env.current.actor,
        ReservationRequest(
            match_id=original.id,
            expected_donation_version=original.recommendation["donation_version"],
        ),
        uuid4(),
        uuid4(),
    )
    edit_receiving_preferences(env)
    env.workflow.sweep()
    with env.sessions() as session:
        assert session.get(Reservation, UUID(held["id"])).status == "active"
        assert session.get(Donation, original.donation_id).status == "reserved"
        assert (
            session.get(
                Capacity, (env.current.actor.organization_id, "chilled")
            ).committed_inbound_kg
            == 10
        )


def test_profile_recovery_is_bounded_per_sweep(env):
    first = single_recipient_offer(env)
    offer(env)
    offer(env)
    edit_receiving_preferences(env)
    env.workflow.sweep(limit=1)
    with env.sessions() as session:
        assert (
            session.scalar(
                select(func.count()).select_from(Donation).where(Donation.status == "matching")
            )
            == 1
        )
        assert (
            session.scalar(
                select(func.count()).select_from(MatchOffer).where(MatchOffer.status == "offered")
            )
            == 2
        )
    env.workflow.sweep(limit=1)
    env.workflow.sweep(limit=1)
    with env.sessions() as session:
        assert (
            session.scalar(
                select(func.count()).select_from(MatchOffer).where(MatchOffer.status == "offered")
            )
            == 0
        )
        assert session.get(Donation, first.donation_id).matching_round == 2


def test_profile_recovery_stops_at_revalidation_budget(env):
    original = single_recipient_offer(env)
    with env.sessions.begin() as session:
        session.get(Donation, original.donation_id).matching_round = 10
    edit_receiving_preferences(env)
    env.workflow.sweep()
    env.workflow.sweep()
    with env.sessions() as session:
        donation = session.get(Donation, original.donation_id)
        assert donation.status == "failed" and donation.matching_round == 10
        assert session.get(MatchOffer, original.id).status == "superseded"
        assert (
            session.scalar(
                select(func.count())
                .select_from(WorkflowStep)
                .where(
                    WorkflowStep.donation_id == donation.id,
                    WorkflowStep.matching_round > 1,
                )
            )
            == 0
        )


def test_profile_edit_cannot_overwrite_concurrent_reservation_capacity(env):
    match = offer(env)
    env.current.actor = recipient_for(env, match)
    current = env.client.get("/api/v1/receiving-profile").json()
    reserve(env, match)
    body = {
        "expected_version": current["profile"]["version"],
        "expected_capacity_versions": current["capacity_versions"],
        "profile": current["profile"],
        "reported_free_kg_by_storage": {"chilled": 5},
    }
    response = env.client.post(
        "/api/v1/receiving-profile", json=body, headers={"Idempotency-Key": str(uuid4())}
    )
    assert response.status_code == 409 and response.json()["code"] == "capacity_changed"
    fresh = env.client.get("/api/v1/receiving-profile").json()
    body["expected_capacity_versions"] = fresh["capacity_versions"]
    response = env.client.post(
        "/api/v1/receiving-profile", json=body, headers={"Idempotency-Key": str(uuid4())}
    )
    assert response.status_code == 409 and response.json()["code"] == "capacity_committed"
    body["reported_free_kg_by_storage"] = {"chilled": 25}
    response = env.client.post(
        "/api/v1/receiving-profile", json=body, headers={"Idempotency-Key": str(uuid4())}
    )
    assert response.status_code == 200, response.text
    assert response.json()["profile"]["available_capacity_kg_by_storage"] == {"chilled": 15}


def test_application_reads_persist_reservations_destinations_history_and_scope(env):
    match = offer(env)
    env.current.actor = recipient_for(env, match)
    offers = env.client.get("/api/v1/matches?order=newest").json()
    assert offers["items"][0]["donation"]["food_name"] == "Rice"
    assignment = assign(env, match)
    page = env.client.get("/api/v1/reservations").json()
    assert page["items"][0]["reservation"]["status"] == "active"
    identifier = page["items"][0]["reservation"]["id"]
    assert env.client.get(f"/api/v1/reservations/{identifier}").status_code == 200
    env.current.actor = (
        env.actors["recipient2"]
        if env.current.actor == env.actors["recipient"]
        else env.actors["recipient"]
    )
    assert env.client.get(f"/api/v1/reservations/{identifier}").status_code == 404
    assert env.client.get(f"/api/v1/workflow/donations/{match.donation_id}").status_code == 404
    env.current.actor = driver_for(env, assignment)
    pickups = env.client.get("/api/v1/pickups?order=newest").json()
    assert pickups["items"][0]["destination"]["address"] == "Synthetic kitchen"
    assert pickups["items"][0]["recipient_name"].startswith("Synthetic recipient")
    env.current.actor = env.actors["operator"]
    detail = env.client.get(f"/api/v1/workflow/donations/{match.donation_id}").json()
    assert detail["donation"]["status"] == "pickup_assigned"
    assert detail["history"][0]["next_status"] == "submitted"
    assert detail["history"][-1]["next_status"] == "pickup_assigned"
    assert env.client.get("/api/v1/workflow/donations").json()["items"]
    env.current.actor = Actor(user_id=uuid4(), organization_id=uuid4(), role="operator")
    assert env.client.get("/api/v1/workflow/donations").json()["items"] == []
    assert env.client.get(f"/api/v1/workflow/donations/{match.donation_id}").status_code == 404


def test_application_newest_pagination_has_stable_nonoverlapping_pages(env):
    first = submit(env)
    env.clock.now += timedelta(seconds=1)
    second = submit(env)
    env.current.actor = env.actors["operator"]
    newest = env.client.get("/api/v1/workflow/donations?limit=1&order=newest").json()
    assert newest["items"][0]["id"] == str(second)
    older = env.client.get(
        "/api/v1/workflow/donations",
        params={"limit": 1, "order": "newest", "cursor": newest["next_cursor"]},
    ).json()
    assert older["items"][0]["id"] == str(first) and older["next_cursor"] is None
    assert env.client.get("/api/v1/workflow/donations?cursor=broken").status_code == 400


def test_membership_choices_and_donor_selection_never_grant_unauthorized_org(env, monkeypatch):
    from foodbridge.auth import identity

    subject = f"workflow-test:{env.actors['donor'].user_id}"
    monkeypatch.setattr(identity, "verified_subject", lambda *_: subject)
    second = env.actors["recipient"].organization_id
    with env.sessions.begin() as session:
        session.add(
            Membership(user_id=env.actors["donor"].user_id, organization_id=second, role="donor")
        )
    env.app.dependency_overrides.pop(current_donor)
    headers = {"Authorization": "Bearer synthetic-verified-token"}
    memberships = env.client.get("/api/v1/memberships", headers=headers)
    assert memberships.status_code == 200
    assert {item["organization_id"] for item in memberships.json()} == {
        str(env.actors["donor"].organization_id),
        str(second),
    }
    assert env.client.get("/api/v1/me", headers=headers).status_code == 409
    assert env.client.get(
        "/api/v1/me", headers={**headers, "X-Organization-ID": str(second)}
    ).json()["organization_id"] == str(second)
    assert (
        env.client.get(
            "/api/v1/me", headers={**headers, "X-Organization-ID": str(uuid4())}
        ).status_code
        == 403
    )
