import type {
  AccountOrganizationRead,
  AccountOrganizationUpdate,
  OrganizationChoiceList,
} from './generated/workflow';
import { workflowRequest } from './workflow';

// The signed-in account's own organization. These are account-level requests: they carry the
// session credentials only, never a workspace role or organization scope.
export const getAccountOrganization = (signal?: AbortSignal) =>
  workflowRequest<AccountOrganizationRead>(null, '/account/organization', { signal });

export const getOrganizationChoices = (signal?: AbortSignal) =>
  workflowRequest<OrganizationChoiceList>(null, '/account/organization-choices', { signal });

// Keep the same key when retrying an uncertain response; a changed choice is a new command.
export const setAccountOrganization = (body: AccountOrganizationUpdate, key: string) =>
  workflowRequest<AccountOrganizationRead>(null, '/account/organization', {
    method: 'PUT',
    headers: { 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });
