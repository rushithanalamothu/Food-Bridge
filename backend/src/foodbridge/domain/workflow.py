"""Versioned workflow commands and read models. No infrastructure dependencies."""

from datetime import date
from typing import Literal
from uuid import UUID

from pydantic import AwareDatetime, Field, model_validator

from foodbridge.domain.contracts import (
    Contract,
    DonationRead,
    EventEnvelope,
    Location,
    MatchRecommendation,
    NonNegativeKg,
    RecipientProfile,
    Storage,
)
from foodbridge.domain.intake import RouteFacts
from foodbridge.domain.orchestration import OrchestrationAudit

Role = Literal["donor", "recipient", "driver", "operator"]


class Actor(Contract):
    user_id: UUID
    organization_id: UUID
    role: Role


class SessionMembership(Contract):
    organization_id: UUID
    organization_name: str
    role: Role


class AccountOrganizationRef(Contract):
    """The organization an account belongs to. Membership roles are granted separately."""

    id: UUID
    name: str
    active: bool
    needs_review: bool = False


class BrowserSessionRead(Contract):
    authenticated: bool
    login_enabled: bool
    registration_enabled: bool = False
    mode: Literal["oidc", "local_demo"] | None = None
    user_id: UUID | None = None
    display_name: str | None = None
    platform_admin: bool = False
    organization: AccountOrganizationRef | None = None
    memberships: list[SessionMembership]


class OrganizationChoice(Contract):
    id: UUID
    name: str


class OrganizationChoiceList(Contract):
    items: list[OrganizationChoice]


class NewOrganizationRequest(Contract):
    name: str = Field(min_length=2, max_length=200)
    address: str = Field(min_length=3, max_length=500)
    timezone: str = Field(min_length=2, max_length=100)
    latitude: float = Field(ge=-90, le=90, allow_inf_nan=False)
    longitude: float = Field(ge=-180, le=180, allow_inf_nan=False)


class AccountOrganizationUpdate(Contract):
    """Join an existing organization or add a new one; exactly one of the two."""

    organization_id: UUID | None = None
    new_organization: NewOrganizationRequest | None = None

    @model_validator(mode="after")
    def exactly_one_choice(self):
        if (self.organization_id is None) == (self.new_organization is None):
            raise ValueError("Choose an existing organization or add a new one, not both.")
        return self


class AccountOrganizationRead(Contract):
    organization: AccountOrganizationRef | None = None
    # Members choose their organization only until an administrator grants them a role.
    can_change: bool


class DriverOriginUpdate(Contract):
    expected_version: int = Field(ge=1)
    origin: Location


class DriverOriginRead(Contract):
    driver_id: UUID
    version: int
    origin: Location | None = None
    observed_at: AwareDatetime | None = None


class VersionCommand(Contract):
    expected_version: int = Field(ge=1)
    reason: str | None = Field(default=None, max_length=200)


class DonationCommand(Contract):
    expected_donation_version: int = Field(ge=1)
    reason: str | None = Field(default=None, max_length=200)


class PickupConfirmation(VersionCommand):
    handling_confirmed: Literal[True]
    observed_quantity_kg: float = Field(gt=0, allow_inf_nan=False)


class DeliveryConfirmation(VersionCommand):
    delivery_confirmed: Literal[True]


class ReservationRead(Contract):
    id: UUID
    donation_id: UUID
    match_id: UUID
    recipient_organization_id: UUID
    quantity_kg: float
    storage: str
    status: Literal["active", "released", "completed", "failed"]
    version: int
    donation_version: int
    created_at: AwareDatetime


class PickupRead(Contract):
    id: UUID
    donation_id: UUID
    reservation_id: UUID
    driver_id: UUID
    status: Literal[
        "assigned", "accepted", "declined", "collected", "delivered", "released", "failed"
    ]
    version: int
    start: AwareDatetime
    end: AwareDatetime
    donation: DonationRead
    recipient_organization_id: UUID | None = None
    delivery_location: Location | None = None
    route: RouteFacts | None = None
    destination: Location | None = None
    recipient_name: str | None = None


class PickupPage(Contract):
    items: list[PickupRead]
    next_cursor: str | None = None


class OfferRead(Contract):
    recommendation: MatchRecommendation
    status: Literal["offered", "accepted", "declined", "expired", "superseded"]
    version: int
    donation: DonationRead | None = None
    requires_revalidation: bool = False


class OfferPage(Contract):
    items: list[OfferRead]
    next_cursor: str | None = None


class FailureRead(Contract):
    id: UUID
    donation_id: UUID
    step_id: UUID
    code: str
    attempts: int
    created_at: AwareDatetime
    replay_count: int


class FailurePage(Contract):
    items: list[FailureRead]
    next_cursor: str | None = None


class ReplayResult(Contract):
    failure_id: UUID
    step_id: UUID
    status: Literal["queued"] = "queued"


class OperationsSummary(Contract):
    organization_id: UUID
    counts_by_status: dict[str, int]
    notification_counts_by_status: dict[str, int] = Field(default_factory=dict)
    delivered_kg: float
    delivered_count: int
    synthetic: bool


class StreamItem(Contract):
    sequence: int
    event: EventEnvelope


class MembershipRead(Contract):
    user_id: UUID
    organization_id: UUID
    organization_name: str
    role: Role


class DonationHistoryItem(Contract):
    aggregate_version: int
    previous_status: str | None
    next_status: str
    reason: str
    occurred_at: AwareDatetime


class DonationDetail(Contract):
    donation: DonationRead
    history: list[DonationHistoryItem]


class DonationBoard(Contract):
    items: list[DonationRead]
    next_cursor: str | None = None


class ReceivingProfileRead(Contract):
    profile: "RecipientProfile"
    reported_free_kg_by_storage: dict[str, float]
    committed_inbound_kg_by_storage: dict[str, float]
    capacity_versions: dict[str, int]
    verified: bool


class ReceivingProfileUpdate(Contract):
    expected_version: int = Field(ge=1)
    expected_capacity_versions: dict[str, int]
    profile: "RecipientProfile"
    reported_free_kg_by_storage: dict["Storage", "NonNegativeKg"]


class ReservationDetail(Contract):
    reservation: ReservationRead
    donation: DonationRead


class ReservationPage(Contract):
    items: list[ReservationDetail]
    next_cursor: str | None = None


class HistoryEntry(Contract):
    version: int
    previous_status: str | None
    status: str
    reason: str
    occurred_at: AwareDatetime


class HistoryPage(Contract):
    items: list[HistoryEntry]
    next_version: int | None = None


class DonorDashboardSummary(Contract):
    active_donations_count: int = Field(ge=0)
    delivered_count: int = Field(ge=0)
    delivered_kg: float = Field(ge=0)
    recent_donations: list[DonationRead] = Field(default_factory=list)


class RecipientDashboardSummary(Contract):
    pending_offers_count: int = Field(ge=0)
    active_reservations_count: int = Field(ge=0)
    received_count: int = Field(ge=0)
    received_kg: float = Field(ge=0)
    pending_offers: list[OfferRead] = Field(default_factory=list)


class DriverDashboardSummary(Contract):
    active_pickups_count: int = Field(ge=0)
    completed_deliveries_count: int = Field(ge=0)
    active_pickups: list[PickupRead] = Field(default_factory=list)


class WeeklyDelivery(Contract):
    """Delivered food for one UTC week starting on Monday."""

    week_start: date
    delivered_kg: float = Field(ge=0)
    delivered_count: int = Field(ge=0)


class OperationsDashboardSummary(Contract):
    total_organizations: int = Field(ge=0)
    active_organizations: int = Field(ge=0)
    total_users: int = Field(ge=0)
    pending_users_count: int = Field(ge=0)
    open_failures_count: int = Field(ge=0)
    active_donations_count: int = Field(ge=0)
    delivered_kg: float = Field(ge=0)
    # Oldest first; the last entry is the current, partial week.
    delivered_by_week: list[WeeklyDelivery] = Field(default_factory=list)


class HomeDashboardRead(Contract):
    display_name: str
    platform_admin: bool = False
    memberships: list[SessionMembership] = Field(default_factory=list)
    donor: DonorDashboardSummary | None = None
    recipient: RecipientDashboardSummary | None = None
    driver: DriverDashboardSummary | None = None
    operations: OperationsDashboardSummary | None = None


class AdminContactSummary(Contract):
    email: str
    enabled: bool
    version: int
    updated_at: AwareDatetime


class AdminUserRead(Contract):
    id: UUID
    oidc_subject: str
    display_name: str
    active: bool
    platform_admin: bool
    organization: AccountOrganizationRef | None = None
    memberships: list[SessionMembership] = Field(default_factory=list)
    notification_contact: AdminContactSummary | None = None


class AdminUserList(Contract):
    items: list[AdminUserRead]


class AdminMembershipGrant(Contract):
    organization_id: UUID
    role: Role
    reason: str | None = Field(default=None, max_length=250)


class AdminMembershipRevoke(Contract):
    organization_id: UUID
    role: Role
    reason: str | None = Field(default=None, max_length=250)


class AdminUserStatusUpdate(Contract):
    active: bool
    platform_admin: bool | None = None
    reason: str | None = Field(default=None, max_length=250)


class AdminContactUpdate(Contract):
    email: str = Field(min_length=3, max_length=254)
    enabled: bool = True
    consent_attested: Literal[True]
    reason: str | None = Field(default=None, max_length=250)


class AdminOrganizationRead(Contract):
    id: UUID
    name: str
    address: str
    timezone: str
    latitude: float
    longitude: float
    active: bool
    member_count: int = Field(ge=0)
    roles_present: list[Role] = Field(default_factory=list)
    has_recipient_profile: bool = False
    recipient_verified: bool = False
    driver_count: int = Field(ge=0)
    donation_count: int = Field(ge=0)
    needs_review: bool = False
    registered_by_display_name: str | None = None


class AdminOrganizationList(Contract):
    items: list[AdminOrganizationRead]


class AdminOrganizationCreate(Contract):
    name: str = Field(min_length=2, max_length=200)
    address: str = Field(min_length=3, max_length=500)
    timezone: str = Field(min_length=2, max_length=100)
    latitude: float = Field(ge=-90, le=90, allow_inf_nan=False)
    longitude: float = Field(ge=-180, le=180, allow_inf_nan=False)
    reason: str | None = Field(default=None, max_length=250)


class AdminOrganizationStatusUpdate(Contract):
    active: bool
    reason: str | None = Field(default=None, max_length=250)


class AdminAuditLogRead(Contract):
    id: UUID
    actor_user_id: UUID
    actor_display_name: str
    action: str
    target_type: str
    target_id: str
    before_state: dict[str, object] | None = None
    after_state: dict[str, object] | None = None
    reason: str | None = None
    correlation_id: UUID
    occurred_at: AwareDatetime


class AdminAuditLogPage(Contract):
    items: list[AdminAuditLogRead]
    next_cursor: str | None = None


ServiceState = Literal["ok", "degraded", "unavailable", "not_configured"]


class ServiceHealthItem(Contract):
    name: str
    status: ServiceState
    detail: str = ""


class AgentQueueHealth(Contract):
    queue: Literal["intake", "matching", "orchestrator", "reservation"]
    queue_depth: int = Field(ge=0)
    workers_online: int = Field(ge=0)
    status: ServiceState


class SystemHealthRead(Contract):
    overall_status: ServiceState
    api_version: str
    checked_at: AwareDatetime
    services: list[ServiceHealthItem]
    agents: list[AgentQueueHealth]
    outbox_pending: int = Field(ge=0)
    workflow_overdue_seconds: float = Field(ge=0)
    steps_by_status: dict[str, int] = Field(default_factory=dict)
    notifications_by_status: dict[str, int] = Field(default_factory=dict)
    open_failures: int = Field(ge=0)
    grafana_url: str | None = None


OperationsDonationPage = DonationBoard


class WorkflowContracts(Contract):
    orchestrator_audit: OrchestrationAudit
    browser_session: BrowserSessionRead
    operations_donations: DonationBoard
    history: HistoryPage
    actor: Actor
    driver_origin_update: DriverOriginUpdate
    driver_origin: DriverOriginRead
    version_command: VersionCommand
    donation_command: DonationCommand
    pickup_confirmation: PickupConfirmation
    delivery_confirmation: DeliveryConfirmation
    reservation: ReservationRead
    pickup: PickupRead
    pickups: PickupPage
    offer: OfferRead
    offers: OfferPage
    failure: FailureRead
    failures: FailurePage
    replay: ReplayResult
    summary: OperationsSummary
    stream_item: StreamItem
    memberships: list[MembershipRead]
    donation_detail: DonationDetail
    donation_board: DonationBoard
    receiving_profile: ReceivingProfileRead
    receiving_profile_update: ReceivingProfileUpdate
    reservation_detail: ReservationDetail
    reservation_page: ReservationPage
    home_dashboard: HomeDashboardRead
    admin_user_list: AdminUserList
    admin_user: AdminUserRead
    admin_membership_grant: AdminMembershipGrant
    admin_membership_revoke: AdminMembershipRevoke
    admin_user_status_update: AdminUserStatusUpdate
    admin_contact_update: AdminContactUpdate
    admin_organization_list: AdminOrganizationList
    admin_organization: AdminOrganizationRead
    admin_organization_create: AdminOrganizationCreate
    admin_organization_status_update: AdminOrganizationStatusUpdate
    admin_audit_log_page: AdminAuditLogPage
    system_health: SystemHealthRead
    account_organization: AccountOrganizationRead
    account_organization_update: AccountOrganizationUpdate
    organization_choices: OrganizationChoiceList
