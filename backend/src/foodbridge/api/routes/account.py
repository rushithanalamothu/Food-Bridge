"""Signed-in account routes: choose the organization you are with.

Available to any active signed-in account, including those without a workspace role. Choosing an
organization grants nothing; platform administrators grant roles there.
"""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Request

from foodbridge.applications.account import AccountActor, AccountService, resolve_account
from foodbridge.auth.identity import request_subject
from foodbridge.domain.errors import AppError
from foodbridge.domain.workflow import (
    AccountOrganizationRead,
    AccountOrganizationUpdate,
    OrganizationChoiceList,
)

router = APIRouter(prefix="/api/v1/account", tags=["account"])


def account_actor(request: Request) -> AccountActor:
    subject = request_subject(request)
    if subject is None:
        raise AppError("authentication_required", "Sign in through the gateway.", 401)
    return resolve_account(request.app.state.settings.database_url, subject)


Account = Annotated[AccountActor, Depends(account_actor)]
Key = Annotated[UUID, Header(alias="Idempotency-Key")]


def account_service(request: Request) -> AccountService:
    return AccountService(request.app.state.settings.database_url, request.app.state.clock)


@router.get("/organization", response_model=AccountOrganizationRead)
def get_organization(request: Request, actor: Account):
    return account_service(request).organization(actor)


@router.get("/organization-choices", response_model=OrganizationChoiceList)
def organization_choices(request: Request, actor: Account):
    return account_service(request).choices(actor)


@router.put("/organization", response_model=AccountOrganizationRead)
def set_organization(body: AccountOrganizationUpdate, request: Request, actor: Account, key: Key):
    return account_service(request).set_organization(actor, body, key, request.state.request_id)
