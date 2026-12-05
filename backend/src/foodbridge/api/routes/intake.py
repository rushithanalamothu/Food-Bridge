"""Donor intake endpoints. The demo evaluation endpoint never accepts client recipient facts."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query, Request, Response
from starlette.concurrency import run_in_threadpool

from foodbridge.agents.intake.demo import demo_batch
from foodbridge.agents.intake.relay import dispatch_pending
from foodbridge.agents.intake.service import IntakeService
from foodbridge.auth.identity import current_donor
from foodbridge.domain.errors import AppError
from foodbridge.domain.intake import (
    DonationPage,
    DonationSubmit,
    DonorIdentity,
    DraftCreate,
    DraftRead,
    EvaluationRead,
    IntakeDonationRead,
    IntakePolicy,
    PhotoRead,
)
from foodbridge.integrations.extraction import extract
from foodbridge.integrations.photo_storage import photo_store, sniff_photo
from foodbridge.observability import timed

router = APIRouter(prefix="/api/v1", tags=["intake"])
Actor = Annotated[DonorIdentity, Depends(current_donor)]
Key = Annotated[UUID, Header(alias="Idempotency-Key")]


def service(request: Request) -> IntakeService:
    return IntakeService(
        request.app.state.settings.database_url,
        request.app.state.clock,
        allow_synthetic=request.app.state.settings.enable_local_intake_demo,
        photos=photo_store(request.app.state.settings),
    )


PHOTO_TYPES = ("image/jpeg", "image/png", "image/webp")


async def _photo_body(request: Request, limit: int) -> bytes:
    """Read at most ``limit`` bytes; refuse larger uploads before buffering them."""
    too_large = AppError("photo_too_large", f"Use a photo under {limit // 1_000_000} MB.", 413)
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise too_large
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > limit:
            raise too_large
    if not data:
        raise AppError("photo_missing", "Choose a photo to upload.", 422)
    return bytes(data)


@router.get("/me", response_model=DonorIdentity)
def me(actor: Actor) -> DonorIdentity:
    return actor


@router.post("/donation-drafts", response_model=DraftRead, status_code=201)
def create_draft(body: DraftCreate, request: Request, actor: Actor, key: Key) -> DraftRead:
    intake = service(request)
    replay = intake.replay_draft(actor, body, key)
    if replay:
        return replay
    if len(body.description) > intake.policy.max_description_length:
        raise AppError("description_too_long", "Shorten the food description.")
    proposal = extract(
        body.description,
        body.pickup_location.timezone,
        request.app.state.clock(),
        request.app.state.settings,
        request_id=request.state.request_id,
    )
    return intake.create_draft(actor, body, proposal, key)


@router.get("/intake/policy", response_model=IntakePolicy)
def get_policy(request: Request, actor: Actor) -> IntakePolicy:
    return service(request).policy


@router.get("/donation-drafts/{identifier}", response_model=DraftRead)
def get_draft(identifier: UUID, request: Request, actor: Actor) -> DraftRead:
    return service(request).get_draft(actor, identifier)


@router.post(
    "/donation-drafts/{identifier}/photos",
    response_model=PhotoRead,
    status_code=201,
    openapi_extra={
        "requestBody": {
            "required": True,
            "description": "The raw image bytes. The type is detected from the bytes.",
            "content": {
                kind: {"schema": {"type": "string", "format": "binary"}} for kind in PHOTO_TYPES
            },
        }
    },
)
async def upload_photo(identifier: UUID, request: Request, actor: Actor) -> PhotoRead:
    intake = service(request)
    data = await _photo_body(request, intake.policy.max_photo_bytes)
    kind = sniff_photo(data)
    if kind is None:
        raise AppError("unsupported_photo", "Use a JPEG, PNG or WebP photo.", 415)
    return await run_in_threadpool(intake.add_photo, actor, identifier, data, kind)


@router.delete("/donation-drafts/{identifier}/photos/{photo_id}", status_code=204)
def delete_photo(identifier: UUID, photo_id: UUID, request: Request, actor: Actor) -> Response:
    service(request).remove_photo(actor, identifier, photo_id)
    return Response(status_code=204)


@router.get(
    "/donation-photos/{identifier}",
    response_class=Response,
    responses={200: {"content": {kind: {} for kind in PHOTO_TYPES}}},
)
def get_photo(identifier: UUID, request: Request, actor: Actor) -> Response:
    content_type, data = service(request).load_photo(actor, identifier)
    return Response(
        content=data,
        media_type=content_type,
        headers={
            "Cache-Control": "private, max-age=86400, immutable",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Content-Disposition": "inline",
        },
    )


@router.post("/donations", response_model=IntakeDonationRead, status_code=202)
def submit(body: DonationSubmit, request: Request, actor: Actor, key: Key) -> IntakeDonationRead:
    with timed("confirmation"):
        return service(request).submit(actor, body, key, request.state.request_id)


@router.get("/donations", response_model=DonationPage)
def list_donations(
    request: Request,
    actor: Actor,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: str | None = None,
):
    return service(request).list_donations(actor, limit, cursor)


@router.get("/donations/{identifier}", response_model=IntakeDonationRead)
def get_donation(identifier: UUID, request: Request, actor: Actor) -> IntakeDonationRead:
    return service(request).get_donation(actor, identifier)


@router.post(
    "/donations/{identifier}/demo-eligibility", response_model=EvaluationRead, status_code=202
)
def demo_eligibility(identifier: UUID, request: Request, actor: Actor, key: Key) -> EvaluationRead:
    if not request.app.state.settings.enable_local_intake_demo or actor.mode != "local_demo":
        raise AppError("not_found", "Not found.", 404)
    intake = service(request)
    snapshot = intake.get_donation(actor, identifier)
    batch = demo_batch(snapshot, request.app.state.clock())
    # The request body is fixed by the server; route timestamps are not an idempotency input.
    # Use the existing pending/completed evaluation on a retry of this command key.
    result = intake.request_demo_evaluation(actor, batch, key, request.state.request_id)
    dispatch_pending(request.app.state.settings, limit=1, evaluation_id=result.id)
    return result


@router.get("/intake/evaluations/{identifier}", response_model=EvaluationRead)
def get_evaluation(identifier: UUID, request: Request, actor: Actor) -> EvaluationRead:
    return service(request).get_evaluation(actor, identifier)
