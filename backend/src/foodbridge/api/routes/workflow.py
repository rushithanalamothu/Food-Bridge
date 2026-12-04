"""Authorized workflow commands, snapshots, operations and fetch-SSE."""

import asyncio
import base64
import json
import time
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import exists, func, select, tuple_

from foodbridge.agents.orchestrator.service import WorkflowService
from foodbridge.agents.reservation.service import ReservationService
from foodbridge.api.stream import StreamService
from foodbridge.applications.service import ApplicationService
from foodbridge.auth.workflow import current_actor
from foodbridge.db.models import Donation, IntakeEvaluation, StatusHistory
from foodbridge.db.session import session_factory
from foodbridge.db.workflow import require_role, snapshot
from foodbridge.db.workflow_models import (
    Assignment,
    Driver,
    Impact,
    MatchOffer,
    Notification,
    TaskFailure,
    WorkflowStep,
)
from foodbridge.domain.contracts import DonationRead, ReservationRequest
from foodbridge.domain.errors import AppError
from foodbridge.domain.orchestration import OrchestrationAudit
from foodbridge.domain.workflow import (
    Actor,
    DeliveryConfirmation,
    DonationCommand,
    FailurePage,
    FailureRead,
    HistoryEntry,
    HistoryPage,
    OfferPage,
    OfferRead,
    OperationsDonationPage,
    OperationsSummary,
    PickupConfirmation,
    PickupPage,
    PickupRead,
    ReplayResult,
    ReservationRead,
    VersionCommand,
)
from foodbridge.integrations.workflow import pickup_routing

router = APIRouter(prefix="/api/v1", tags=["workflow"])
Identity = Annotated[Actor, Depends(current_actor)]
Key = Annotated[UUID, Header(alias="Idempotency-Key")]
Limit = Annotated[int, Query(ge=1, le=100)]


def reservation(request):
    return ReservationService(
        request.app.state.settings.database_url,
        request.app.state.clock,
        allow_synthetic=request.app.state.settings.enable_local_workflow_demo,
        routing=pickup_routing(request.app.state.settings),
    )


def coordinator(request):
    return WorkflowService(
        request.app.state.settings.database_url,
        request.app.state.clock,
        allow_synthetic=request.app.state.settings.enable_local_workflow_demo,
    )


def page_query(query, model, limit, cursor, session, order="oldest"):
    if cursor:
        try:
            value = json.loads(base64.urlsafe_b64decode(cursor.encode()))
            stamp, identifier = datetime.fromisoformat(value[0]), UUID(value[1])
            if stamp.tzinfo is None:
                raise ValueError
        except (ValueError, TypeError, IndexError, KeyError) as exc:
            raise AppError("invalid_cursor", "Invalid page cursor.", 400) from exc
        query = query.where(
            tuple_(model.created_at, model.id) < tuple_(stamp, identifier)
            if order == "newest"
            else tuple_(model.created_at, model.id) > tuple_(stamp, identifier)
        )
    rows = list(
        session.scalars(
            query.order_by(
                model.created_at.desc() if order == "newest" else model.created_at,
                model.id.desc() if order == "newest" else model.id,
            ).limit(limit + 1)
        )
    )
    has_more = len(rows) > limit
    rows = rows[:limit]
    next_cursor = (
        base64.urlsafe_b64encode(
            json.dumps([rows[-1].created_at.isoformat(), str(rows[-1].id)]).encode()
        ).decode()
        if has_more
        else None
    )
    return rows, next_cursor


@router.get("/session", response_model=Actor)
def session_identity(actor: Identity):
    return actor


@router.post("/reservations", response_model=ReservationRead, status_code=201)
def reserve(body: ReservationRequest, request: Request, actor: Identity, key: Key):
    return reservation(request).reserve(actor, body, key, request.state.request_id)


@router.post("/matches/{identifier}/decline", response_model=DonationRead)
def decline(identifier: UUID, body: VersionCommand, request: Request, actor: Identity, key: Key):
    return reservation(request).decline(actor, identifier, body, key, request.state.request_id)


@router.post("/reservations/{identifier}/release", response_model=ReservationRead)
def release(identifier: UUID, body: VersionCommand, request: Request, actor: Identity, key: Key):
    return reservation(request).release(actor, identifier, body, key, request.state.request_id)


@router.post("/donations/{identifier}/cancel", response_model=DonationRead)
def cancel(identifier: UUID, body: DonationCommand, request: Request, actor: Identity, key: Key):
    return reservation(request).cancel(actor, identifier, body, key, request.state.request_id)


@router.post("/pickups/{identifier}/accept", response_model=PickupRead)
def accept_pickup(
    identifier: UUID, body: VersionCommand, request: Request, actor: Identity, key: Key
):
    return reservation(request).pickup_command(
        actor, identifier, "accept", body, key, request.state.request_id
    )


@router.post("/pickups/{identifier}/decline", response_model=PickupRead)
def decline_pickup(
    identifier: UUID, body: VersionCommand, request: Request, actor: Identity, key: Key
):
    return reservation(request).pickup_command(
        actor, identifier, "decline", body, key, request.state.request_id
    )


@router.post("/pickups/{identifier}/confirm-pickup", response_model=PickupRead)
def confirm_pickup(
    identifier: UUID, body: PickupConfirmation, request: Request, actor: Identity, key: Key
):
    return reservation(request).pickup_command(
        actor, identifier, "confirm-pickup", body, key, request.state.request_id
    )


@router.post("/pickups/{identifier}/confirm-delivery", response_model=PickupRead)
def confirm_delivery(
    identifier: UUID, body: DeliveryConfirmation, request: Request, actor: Identity, key: Key
):
    return reservation(request).pickup_command(
        actor, identifier, "confirm-delivery", body, key, request.state.request_id
    )


@router.get("/matches", response_model=OfferPage)
def offers(
    request: Request,
    actor: Identity,
    limit: Limit = 25,
    cursor: str | None = None,
    order: Literal["oldest", "newest"] = "oldest",
):
    require_role(actor, "recipient")
    with session_factory(request.app.state.settings.database_url)() as session:
        rows, next_cursor = page_query(
            select(MatchOffer).where(MatchOffer.recipient_organization_id == actor.organization_id),
            MatchOffer,
            limit,
            cursor,
            session,
            order,
        )
        return OfferPage(
            items=[
                ApplicationService(
                    request.app.state.settings.database_url, request.app.state.clock
                ).offer_view(session, row)
                for row in rows
            ],
            next_cursor=next_cursor,
        )


@router.get("/matches/{identifier}", response_model=OfferRead)
def get_offer(identifier: UUID, request: Request, actor: Identity):
    require_role(actor, "recipient")
    with session_factory(request.app.state.settings.database_url)() as session:
        row = session.get(MatchOffer, identifier)
        if row is None or row.recipient_organization_id != actor.organization_id:
            raise AppError("not_found", "Not found.", 404)
        return ApplicationService(
            request.app.state.settings.database_url, request.app.state.clock
        ).offer_view(session, row)


@router.get("/pickups", response_model=PickupPage)
def pickups(
    request: Request,
    actor: Identity,
    limit: Limit = 25,
    cursor: str | None = None,
    order: Literal["oldest", "newest"] = "oldest",
):
    require_role(actor, "driver")
    with session_factory(request.app.state.settings.database_url)() as session:
        query = (
            select(Assignment)
            .join(Driver, Driver.id == Assignment.driver_id)
            .where(Driver.user_id == actor.user_id, Driver.organization_id == actor.organization_id)
        )
        rows, next_cursor = page_query(query, Assignment, limit, cursor, session, order)
        service = ApplicationService(
            request.app.state.settings.database_url, request.app.state.clock
        )
        return PickupPage(
            items=[service.pickup_view(session, r) for r in rows],
            next_cursor=next_cursor,
        )


@router.get("/operations/donations", response_model=OperationsDonationPage)
def operations_donations(
    request: Request, actor: Identity, limit: Limit = 25, cursor: str | None = None
):
    require_role(actor, "operator")
    with session_factory(request.app.state.settings.database_url)() as session:
        rows, next_cursor = page_query(
            select(Donation).where(Donation.donor_organization_id == actor.organization_id),
            Donation,
            limit,
            cursor,
            session,
        )
        return OperationsDonationPage(
            items=[snapshot(row, request.app.state.clock()) for row in rows],
            next_cursor=next_cursor,
        )


@router.get("/operations/donations/{identifier}", response_model=DonationRead)
def operations_donation(identifier: UUID, request: Request, actor: Identity):
    require_role(actor, "operator")
    with session_factory(request.app.state.settings.database_url)() as session:
        row = session.get(Donation, identifier)
        if row is None or row.donor_organization_id != actor.organization_id:
            raise AppError("not_found", "Not found.", 404)
        return snapshot(row, request.app.state.clock())


@router.get("/operations/donations/{identifier}/history", response_model=HistoryPage)
def operations_history(
    identifier: UUID,
    request: Request,
    actor: Identity,
    after_version: Annotated[int, Query(ge=0)] = 0,
    limit: Limit = 100,
):
    require_role(actor, "operator")
    with session_factory(request.app.state.settings.database_url)() as session:
        donation = session.get(Donation, identifier)
        if donation is None or donation.donor_organization_id != actor.organization_id:
            raise AppError("not_found", "Not found.", 404)
        rows = list(
            session.scalars(
                select(StatusHistory)
                .where(
                    StatusHistory.donation_id == identifier,
                    StatusHistory.aggregate_version > after_version,
                )
                .order_by(StatusHistory.aggregate_version)
                .limit(limit + 1)
            )
        )
        return HistoryPage(
            items=[
                HistoryEntry(
                    version=row.aggregate_version,
                    previous_status=row.previous_status,
                    status=row.next_status,
                    reason=row.reason,
                    occurred_at=row.occurred_at,
                )
                for row in rows[:limit]
            ],
            next_version=rows[limit - 1].aggregate_version if len(rows) > limit else None,
        )


@router.get("/operations/orchestrator/decisions/{identifier}", response_model=OrchestrationAudit)
def orchestrator_decisions(identifier: UUID, request: Request, actor: Identity):
    require_role(actor, "operator")
    with session_factory(request.app.state.settings.database_url)() as session:
        step = session.get(WorkflowStep, identifier)
        donation = session.get(Donation, step.donation_id) if step else None
        if donation is None or donation.donor_organization_id != actor.organization_id:
            raise AppError("not_found", "Not found.", 404)
        return OrchestrationAudit(
            step_id=step.id,
            donation_id=donation.id,
            status=step.status,
            decisions=step.data.get("orchestrator", {}).get("decisions", []),
        )


@router.get("/operations/orchestrator/decisions", response_model=list[OrchestrationAudit])
def donation_orchestrator_decisions(
    donation_id: UUID, request: Request, actor: Identity, limit: Limit = 25
):
    require_role(actor, "operator")
    with session_factory(request.app.state.settings.database_url)() as session:
        donation = session.get(Donation, donation_id)
        if donation is None or donation.donor_organization_id != actor.organization_id:
            raise AppError("not_found", "Not found.", 404)
        steps = list(
            session.scalars(
                select(WorkflowStep)
                .where(WorkflowStep.donation_id == donation_id)
                .order_by(
                    WorkflowStep.matching_round.desc(),
                    WorkflowStep.input_version.desc(),
                    WorkflowStep.id,
                )
                .limit(limit)
            )
        )
        return [
            OrchestrationAudit(
                step_id=s.id,
                donation_id=donation_id,
                status=s.status,
                decisions=s.data.get("orchestrator", {}).get("decisions", []),
            )
            for s in steps
        ]


@router.get("/operations/failures", response_model=FailurePage)
def failures(
    request: Request,
    actor: Identity,
    limit: Limit = 25,
    cursor: str | None = None,
    order: Literal["oldest", "newest"] = "oldest",
):
    require_role(actor, "operator")
    with session_factory(request.app.state.settings.database_url)() as session:
        query = (
            select(TaskFailure)
            .join(Donation, Donation.id == TaskFailure.donation_id)
            .where(Donation.donor_organization_id == actor.organization_id)
        )
        rows, next_cursor = page_query(query, TaskFailure, limit, cursor, session, order)
        return FailurePage(
            items=[
                FailureRead(
                    id=r.id,
                    donation_id=r.donation_id,
                    step_id=r.step_id,
                    code=r.code,
                    attempts=r.attempts,
                    created_at=r.created_at,
                    replay_count=r.replay_count,
                )
                for r in rows
            ],
            next_cursor=next_cursor,
        )


@router.post(
    "/operations/failures/{identifier}/replay", response_model=ReplayResult, status_code=202
)
def replay(identifier: UUID, body: VersionCommand, request: Request, actor: Identity, key: Key):
    return coordinator(request).replay(actor, identifier, body, key, request.state.request_id)


@router.get("/operations/summary", response_model=OperationsSummary)
def summary(request: Request, actor: Identity):
    require_role(actor, "operator")
    with session_factory(request.app.state.settings.database_url)() as session:
        counts = dict(
            session.execute(
                select(Donation.status, func.count())
                .where(Donation.donor_organization_id == actor.organization_id)
                .group_by(Donation.status)
            ).all()
        )
        kg, count = session.execute(
            select(func.coalesce(func.sum(Impact.quantity_kg), 0), func.count())
            .join(Donation, Donation.id == Impact.donation_id)
            .where(Donation.donor_organization_id == actor.organization_id)
        ).one()
        return OperationsSummary(
            organization_id=actor.organization_id,
            counts_by_status=counts,
            notification_counts_by_status=dict(
                session.execute(
                    select(Notification.status, func.count())
                    .join(Donation, Donation.id == Notification.donation_id)
                    .where(Donation.donor_organization_id == actor.organization_id)
                    .group_by(Notification.status)
                ).all()
            ),
            delivered_kg=float(kg),
            delivered_count=count,
            synthetic=request.app.state.settings.enable_local_workflow_demo
            or bool(
                session.scalar(
                    select(
                        exists().where(
                            IntakeEvaluation.donation_id == Donation.id,
                            Donation.donor_organization_id == actor.organization_id,
                            IntakeEvaluation.batch["synthetic"].as_boolean().is_(True),
                        )
                    )
                )
            ),
        )


@router.get("/events", response_class=StreamingResponse)
async def events(
    request: Request,
    actor: Identity,
    last_event_id: Annotated[str | None, Header(alias="Last-Event-ID")] = None,
):
    service = StreamService(request.app.state.settings.database_url, request.app.state.clock)
    cursor = await asyncio.to_thread(service.cursor, last_event_id)

    async def stream():
        nonlocal cursor
        # Flush proxy/browser headers even when there are no new events yet.
        yield ": connected\n\n"
        heartbeat = time.monotonic()
        while not await request.is_disconnected():
            try:
                # Revalidate token expiry and membership throughout a long-lived connection.
                current = await asyncio.to_thread(current_actor, request, None)
                if current != actor:
                    return
                rows = await asyncio.to_thread(service.read, actor, cursor)
            except AppError:
                return
            for item in rows:
                cursor = item["sequence"]
                data = json.dumps(item["event"], separators=(",", ":"))
                yield f"id: {cursor}\nevent: status\ndata: {data}\n\n"
            if time.monotonic() - heartbeat >= 15:
                yield ": keepalive\n\n"
                heartbeat = time.monotonic()
            await asyncio.sleep(1)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
