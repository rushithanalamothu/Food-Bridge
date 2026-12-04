"""Role-aware Home dashboard and platform admin console routes."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query, Request

from foodbridge.applications.admin import (
    AdminService,
    DashboardService,
    PlatformAdminActor,
    resolve_platform_admin,
)
from foodbridge.auth.identity import DEMO_SUBJECT, request_subject
from foodbridge.domain.errors import AppError
from foodbridge.domain.workflow import (
    AdminAuditLogPage,
    AdminContactUpdate,
    AdminMembershipGrant,
    AdminMembershipRevoke,
    AdminOrganizationCreate,
    AdminOrganizationList,
    AdminOrganizationRead,
    AdminOrganizationStatusUpdate,
    AdminUserList,
    AdminUserRead,
    AdminUserStatusUpdate,
    HomeDashboardRead,
    SystemHealthRead,
)

router = APIRouter(prefix="/api/v1", tags=["admin"])


def _local_demo(settings) -> bool:
    return (
        settings.environment == "local"
        and (settings.enable_local_workflow_demo or settings.enable_local_matching_demo)
        and not settings.browser_auth_enabled
    )


def platform_admin_actor(request: Request) -> PlatformAdminActor:
    """The signed-in user, who must hold platform administration rights.

    Rights come from the user account, not from an organization membership or role header.
    """
    settings = request.app.state.settings
    subject = request_subject(request)
    if subject is None:
        if not _local_demo(settings):
            raise AppError("authentication_required", "Sign in through the gateway.", 401)
        # Login-free local demo: the seeded demo operator is the local administrator.
        prefix = "matching-demo" if settings.enable_local_matching_demo else "workflow-demo"
        subject = f"foodbridge:{prefix}:operator"
    return resolve_platform_admin(settings.database_url, subject)


Admin = Annotated[PlatformAdminActor, Depends(platform_admin_actor)]
Key = Annotated[UUID, Header(alias="Idempotency-Key")]
Limit = Annotated[int, Query(ge=1, le=100)]


def admin_service(request: Request) -> AdminService:
    return AdminService(request.app.state.settings.database_url, request.app.state.clock)


def dashboard_service(request: Request) -> DashboardService:
    return DashboardService(request.app.state.settings.database_url, request.app.state.clock)


@router.get("/dashboard", response_model=HomeDashboardRead)
def home_dashboard(request: Request):
    settings = request.app.state.settings
    subject = request_subject(request)
    if subject is None:
        if _local_demo(settings):
            subject = DEMO_SUBJECT
        else:
            raise AppError("authentication_required", "Sign in through the gateway.", 401)
    return dashboard_service(request).home_dashboard(subject)


@router.get("/admin/users", response_model=AdminUserList)
def list_users(request: Request, actor: Admin):
    return admin_service(request).list_users(actor)


@router.post("/admin/users/{user_id}/memberships", response_model=AdminUserRead)
def grant_membership(
    user_id: UUID,
    body: AdminMembershipGrant,
    request: Request,
    actor: Admin,
    key: Key,
):
    return admin_service(request).grant_membership(
        actor, user_id, body, key, request.state.request_id
    )


@router.post("/admin/users/{user_id}/memberships/revoke", response_model=AdminUserRead)
def revoke_membership(
    user_id: UUID,
    body: AdminMembershipRevoke,
    request: Request,
    actor: Admin,
    key: Key,
):
    return admin_service(request).revoke_membership(
        actor, user_id, body, key, request.state.request_id
    )


@router.post("/admin/users/{user_id}/status", response_model=AdminUserRead)
def update_user_status(
    user_id: UUID,
    body: AdminUserStatusUpdate,
    request: Request,
    actor: Admin,
    key: Key,
):
    return admin_service(request).update_user_status(
        actor, user_id, body, key, request.state.request_id
    )


@router.post("/admin/users/{user_id}/contact", response_model=AdminUserRead)
def update_user_contact(
    user_id: UUID,
    body: AdminContactUpdate,
    request: Request,
    actor: Admin,
    key: Key,
):
    return admin_service(request).update_user_contact(
        actor, user_id, body, key, request.state.request_id
    )


@router.get("/admin/organizations", response_model=AdminOrganizationList)
def list_organizations(request: Request, actor: Admin):
    return admin_service(request).list_organizations(actor)


@router.post("/admin/organizations", response_model=AdminOrganizationRead, status_code=201)
def create_organization(
    body: AdminOrganizationCreate,
    request: Request,
    actor: Admin,
    key: Key,
):
    return admin_service(request).create_organization(actor, body, key, request.state.request_id)


@router.post("/admin/organizations/{org_id}/status", response_model=AdminOrganizationRead)
def update_organization_status(
    org_id: UUID,
    body: AdminOrganizationStatusUpdate,
    request: Request,
    actor: Admin,
    key: Key,
):
    return admin_service(request).update_organization_status(
        actor, org_id, body, key, request.state.request_id
    )


@router.get("/admin/audit-logs", response_model=AdminAuditLogPage)
def list_audit_logs(
    request: Request,
    actor: Admin,
    limit: Limit = 25,
    cursor: str | None = None,
    action: str | None = None,
):
    return admin_service(request).list_audit_logs(actor, limit=limit, cursor=cursor, action=action)


@router.get("/admin/health", response_model=SystemHealthRead)
async def system_health(request: Request, actor: Admin):
    return await admin_service(request).system_health(actor, request.app.state.settings)
