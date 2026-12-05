"""Intake wire contracts. Proposals are never donor-confirmed donations."""

from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import AwareDatetime, Field, model_validator

from foodbridge.domain.contracts import (
    Contract,
    DonationInput,
    DonationRead,
    FoodCategory,
    Location,
    PickupWindow,
    PositiveKg,
    RecipientProfile,
    Storage,
)

SAFETY_FIELDS = (
    "food_name",
    "category",
    "quantity_kg",
    "storage",
    "allergens",
    "pickup_window",
    "safe_use_by",
)
RequiredField = Literal[
    "food_name",
    "category",
    "quantity_kg",
    "storage",
    "allergens",
    "pickup_window",
    "safe_use_by",
    "packaging_type",
    "portions",
    "handling_notes",
]

NonNegativeNumber = Annotated[float, Field(ge=0, allow_inf_nan=False)]
PhotoType = Literal["image/jpeg", "image/png", "image/webp"]


class IntakePolicy(Contract):
    version: str = Field(default="eligibility-v2", min_length=1)
    handling_buffer_s: int = Field(default=900, ge=0, le=86400)
    route_max_age_s: int = Field(default=300, gt=0, le=86400)
    critical_window_s: int = Field(default=7200, gt=0)
    high_window_s: int = Field(default=21600, gt=0)
    urgency_horizon_s: int = Field(default=21600, gt=0)

    max_description_length: int = Field(default=2000, ge=1, le=4000)
    accepted_quantity_units: list[Literal["kg", "g", "lb", "meal", "serving", "box"]] = Field(
        default_factory=lambda: ["kg", "g", "lb", "meal", "serving", "box"], min_length=1
    )
    required_fields: list[RequiredField] = Field(default_factory=lambda: list(SAFETY_FIELDS))
    # Every donation must show the food; the minimum cannot be configured below one.
    min_photos: int = Field(default=1, ge=1, le=12)
    max_photos: int = Field(default=6, ge=1, le=12)
    max_photo_bytes: int = Field(default=5_000_000, ge=10_000, le=15_000_000)

    @model_validator(mode="after")
    def ordered_windows(self) -> Self:
        if not self.critical_window_s <= self.high_window_s <= self.urgency_horizon_s:
            raise ValueError("urgency windows must be in increasing order")
        if self.min_photos > self.max_photos:
            raise ValueError("min_photos cannot exceed max_photos")
        if not set(SAFETY_FIELDS) <= set(self.required_fields):
            raise ValueError("required_fields cannot disable mandatory safety fields")
        return self


class ProposedFields(Contract):
    food_name: str | None = Field(default=None, max_length=200)
    category: FoodCategory | None = None
    quantity_kg: PositiveKg | None = None
    packaging_type: Literal["boxed", "sealed", "bulk", "other"] | None = None
    portions: int | None = Field(default=None, gt=0)
    storage: Storage | None = None
    dietary_tags: list[str] | None = None
    allergens: list[str] | None = None
    pickup_window: PickupWindow | None = None
    safe_use_by: AwareDatetime | None = None
    handling_notes: str = Field(default="", max_length=1000)


class ReviewIssue(Contract):
    field: str
    code: Literal["missing", "uncertain", "provider_unavailable", "source_mismatch"]
    message: str


class ExtractionResult(Contract):
    fields: ProposedFields
    provider: Literal["rules", "openai", "gemini", "anthropic", "openai_compatible"]
    model: str | None = None
    prompt_version: str = "intake-extraction-v2"
    request_id: UUID | None = None
    evidence: dict[str, str] = Field(default_factory=dict)
    issues: list[ReviewIssue] = Field(default_factory=list)


class PhotoRead(Contract):
    """Metadata for a donor-uploaded food photo; bytes are served by the photo endpoint."""

    id: UUID
    content_type: PhotoType
    size_bytes: int = Field(gt=0)
    created_at: AwareDatetime


class DraftCreate(Contract):
    description: str = Field(min_length=1, max_length=4000)
    pickup_location: Location


class DraftRead(DraftCreate):
    id: UUID
    donor_organization_id: UUID
    version: int = Field(ge=1)
    status: Literal["review_required", "confirmed"]
    extraction: ExtractionResult
    created_at: AwareDatetime
    donation_id: UUID | None = None
    photos: list[PhotoRead] = Field(default_factory=list)


class DonationSubmit(Contract):
    draft_id: UUID
    expected_draft_version: int = Field(ge=1)
    confirmed: Literal[True]
    donation: DonationInput
    photo_ids: list[UUID] = Field(
        default_factory=list,
        description="Exactly the draft's current photos; between the policy minimum and maximum.",
    )


class UrgencyAssessment(Contract):
    priority: Literal["normal", "high", "critical", "expired"]
    deadline_at: AwareDatetime
    seconds_remaining: float
    score: float = Field(ge=0, le=1)
    policy_version: str = "eligibility-v2"
    basis: Literal["confirmed_deadline"] = "confirmed_deadline"


class IntakeDonationRead(Contract):
    donation: DonationRead
    urgency: UrgencyAssessment
    handoff: Literal["awaiting_orchestrator"] = "awaiting_orchestrator"
    photos: list[PhotoRead] = Field(default_factory=list)


class DonationPage(Contract):
    items: list[IntakeDonationRead]
    next_cursor: str | None


class DonorIdentity(Contract):
    user_id: UUID
    organization_id: UUID
    organization_name: str
    display_name: str
    pickup_location: Location
    mode: Literal["local_demo", "oidc"]


class RouteFacts(Contract):
    distance_m: NonNegativeNumber
    travel_time_s: NonNegativeNumber
    calculated_at: AwareDatetime
    source: Literal["routing_provider", "synthetic"]
    estimated: bool = False


class DriverFacts(Contract):
    id: UUID
    available: bool
    window: PickupWindow
    capacity_kg: PositiveKg
    storage_types: list[Storage] = Field(min_length=1)
    to_pickup_time_s: NonNegativeNumber


class EligibilityCandidate(Contract):
    recipient: RecipientProfile
    active_and_verified: bool
    route: RouteFacts | None
    driver: DriverFacts | None


class EligibilityBatch(Contract):
    donation_id: UUID
    expected_donation_version: int = Field(ge=1)
    candidates: list[EligibilityCandidate] = Field(max_length=100)
    synthetic: bool = False

    @model_validator(mode="after")
    def unique_recipients(self) -> Self:
        identifiers = [candidate.recipient.organization_id for candidate in self.candidates]
        if len(identifiers) != len(set(identifiers)):
            raise ValueError("candidate recipient IDs must be unique")
        return self


class EligibilityDecision(Contract):
    recipient_organization_id: UUID
    recipient_version: int
    eligible: bool
    reasons: list[str]
    pickup_at: AwareDatetime | None = None
    arrival_at: AwareDatetime | None = None
    slack_s: float | None = None


class EligibilityResult(Contract):
    donation_id: UUID
    donation_version: int
    evaluated_at: AwareDatetime
    policy_version: str = "eligibility-v2"
    synthetic: bool
    urgency: UrgencyAssessment
    donation_decision: Literal["eligible", "rejected", "needs_review"] = "needs_review"
    donation_reasons: list[str] = Field(default_factory=list)
    decisions: list[EligibilityDecision]


class EvaluationRead(Contract):
    id: UUID
    donation_id: UUID
    status: Literal["pending", "completed", "stale", "failed"]
    synthetic: bool
    result: EligibilityResult | None = None
    failure_code: str | None = None


class IntakeHandoff(Contract):
    """Internal read result, never a queue payload. Not a ranking or reservation."""

    evaluation_id: UUID
    donation: DonationRead
    result: EligibilityResult
    eligible_candidates: list[EligibilityCandidate]


class IntakeContracts(Contract):
    draft_create: DraftCreate
    draft: DraftRead
    submission: DonationSubmit
    donation: IntakeDonationRead
    donation_page: DonationPage
    identity: DonorIdentity
    extraction: ExtractionResult
    eligibility_batch: EligibilityBatch
    eligibility_result: EligibilityResult
    evaluation: EvaluationRead
    handoff: IntakeHandoff
    policy: IntakePolicy
    photo: PhotoRead
