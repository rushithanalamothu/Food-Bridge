import { afterEach, describe, expect, it, vi } from 'vitest';
import { setOrganization } from './session';
import {
  createAdminOrganization,
  getAdminAuditLogs,
  getHomeDashboard,
  getSystemHealth,
  grantUserMembership,
} from './admin';

describe('admin and dashboard API client', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setOrganization();
  });

  it('fetches the role-aware home dashboard without forcing a single role header', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          display_name: 'Maya',
          platform_admin: false,
          memberships: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const data = await getHomeDashboard();
    expect(data.display_name).toBe('Maya');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/dashboard');
    expect((init?.headers as Record<string, string>)['X-FoodBridge-Role']).toBeUndefined();
  });

  it('sends admin commands with an idempotency key but no workspace role or organization', async () => {
    // A workspace selected earlier must not scope account-level administration.
    setOrganization('org-selected');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'u-1',
          oidc_subject: 'sub-1',
          display_name: 'Sam',
          active: true,
          platform_admin: false,
          memberships: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await grantUserMembership('u-1', { organization_id: 'org-1', role: 'donor' }, 'key-123');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/admin/users/u-1/memberships');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['X-FoodBridge-Role']).toBeUndefined();
    expect((init?.headers as Record<string, string>)['X-Organization-ID']).toBeUndefined();
    expect((init?.headers as Record<string, string>)['Idempotency-Key']).toBe('key-123');
  });

  it('encodes audit filters and probes system health', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [], next_cursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            overall_status: 'ok',
            api_version: '0.1.0',
            checked_at: new Date().toISOString(),
            services: [],
            agents: [],
            outbox_pending: 0,
            workflow_overdue_seconds: 0,
            steps_by_status: {},
            notifications_by_status: {},
            open_failures: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    await getAdminAuditLogs('cur-1', 'membership.granted');
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/v1/admin/audit-logs?cursor=cur-1&action=membership.granted',
    );
    const health = await getSystemHealth();
    expect(health.overall_status).toBe('ok');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/v1/admin/health');
  });

  it('posts organization creation payloads', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'org-2',
          name: 'Campus Pantry',
          address: '1 Main St',
          timezone: 'America/Los_Angeles',
          latitude: 37.33,
          longitude: -121.88,
          active: true,
          member_count: 0,
          roles_present: [],
          has_recipient_profile: false,
          recipient_verified: false,
          driver_count: 0,
          donation_count: 0,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const org = await createAdminOrganization(
      {
        name: 'Campus Pantry',
        address: '1 Main St',
        timezone: 'America/Los_Angeles',
        latitude: 37.33,
        longitude: -121.88,
      },
      'org-key-1',
    );
    expect(org.name).toBe('Campus Pantry');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/admin/organizations');
  });
});
