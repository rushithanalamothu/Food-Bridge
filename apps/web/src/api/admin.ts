import type {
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
} from './generated/workflow';
import { IntakeApiError } from './intake';
import { sessionHeaders } from './session';
import { command, workflowRequest } from './workflow';

// Platform administration belongs to the signed-in account, not to a workspace role or
// organization, so these requests carry only the session credentials.
const ACCOUNT = null;

export async function getHomeDashboard(signal?: AbortSignal): Promise<HomeDashboardRead> {
  const response = await fetch('/api/v1/dashboard', {
    signal,
    headers: sessionHeaders(),
  });
  let body;
  try {
    body = await response.json();
  } catch {
    throw new IntakeApiError(
      'invalid_response',
      'The service returned an unreadable response. Retry shortly.',
      response.status,
    );
  }
  if (!response.ok) {
    throw new IntakeApiError(
      body.code ?? 'request_failed',
      body.message ?? 'Request failed.',
      response.status,
      body.details ?? {},
    );
  }
  return body as HomeDashboardRead;
}

export const getAdminUsers = () => workflowRequest<AdminUserList>(ACCOUNT, '/admin/users');

export const grantUserMembership = (userId: string, body: AdminMembershipGrant, key: string) =>
  command<AdminUserRead>(
    ACCOUNT,
    `/admin/users/${encodeURIComponent(userId)}/memberships`,
    body,
    key,
  );

export const revokeUserMembership = (userId: string, body: AdminMembershipRevoke, key: string) =>
  command<AdminUserRead>(
    ACCOUNT,
    `/admin/users/${encodeURIComponent(userId)}/memberships/revoke`,
    body,
    key,
  );

export const updateUserStatus = (userId: string, body: AdminUserStatusUpdate, key: string) =>
  command<AdminUserRead>(ACCOUNT, `/admin/users/${encodeURIComponent(userId)}/status`, body, key);

export const updateUserContact = (userId: string, body: AdminContactUpdate, key: string) =>
  command<AdminUserRead>(ACCOUNT, `/admin/users/${encodeURIComponent(userId)}/contact`, body, key);

export const getAdminOrganizations = () =>
  workflowRequest<AdminOrganizationList>(ACCOUNT, '/admin/organizations');

export const createAdminOrganization = (body: AdminOrganizationCreate, key: string) =>
  command<AdminOrganizationRead>(ACCOUNT, '/admin/organizations', body, key);

export const updateOrganizationStatus = (
  orgId: string,
  body: AdminOrganizationStatusUpdate,
  key: string,
) =>
  command<AdminOrganizationRead>(
    ACCOUNT,
    `/admin/organizations/${encodeURIComponent(orgId)}/status`,
    body,
    key,
  );

export const getAdminAuditLogs = (cursor?: string | null, action?: string) => {
  const params = new URLSearchParams();
  if (cursor) params.set('cursor', cursor);
  if (action) params.set('action', action);
  const query = params.toString();
  return workflowRequest<AdminAuditLogPage>(
    ACCOUNT,
    `/admin/audit-logs${query ? `?${query}` : ''}`,
  );
};

export const getSystemHealth = () => workflowRequest<SystemHealthRead>(ACCOUNT, '/admin/health');
