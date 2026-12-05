import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { fixtures, org } from './fixtures';

const orgB = '00000000-0000-4000-8000-000000000009';
const userPending = '00000000-0000-4000-8000-000000000010';
const userAdmin = org;
const userNew = '00000000-0000-4000-8000-000000000012';
const userUnchosen = '00000000-0000-4000-8000-000000000013';
const orgC = '00000000-0000-4000-8000-000000000014';
type Membership = { organization_id: string; organization_name: string; role: string };
type AccountOrganization = { id: string; name: string; active: boolean; needs_review: boolean };

test('role-aware navigation hides Operations from regular donors and shows personal Home dashboard', async ({
  page,
}) => {
  const state = await fixtures(page);
  await page.route('**/api/v1/auth/session', (route) =>
    route.fulfill({
      json: {
        login_enabled: true,
        authenticated: true,
        mode: 'oidc',
        display_name: 'Maya Donor',
        platform_admin: false,
        memberships: [{ organization_id: org, organization_name: 'Campus Kitchen', role: 'donor' }],
      },
    }),
  );
  await page.route('**/api/v1/dashboard', (route) =>
    route.fulfill({
      json: {
        display_name: 'Maya Donor',
        platform_admin: false,
        memberships: [{ organization_id: org, organization_name: 'Campus Kitchen', role: 'donor' }],
        donor: {
          active_donations_count: 2,
          delivered_count: 5,
          delivered_kg: 42.5,
          recent_donations: [state.donation],
        },
        recipient: null,
        driver: null,
        operations: null,
      },
    }),
  );

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome back, Maya Donor.' })).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Workspace' });
  await expect(nav.getByRole('link', { name: 'Dashboard', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Donor', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Operations', exact: true })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Receiver', exact: true })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Driver', exact: true })).toHaveCount(0);
  await expect(page.getByText('42.5 kg', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Synthetic rice bowls' })).toBeVisible();

  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(results.violations).toEqual([]);
  await page.setViewportSize({ width: 360, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('new member chooses an organization after sign-in, then waits for roles there', async ({
  page,
}) => {
  await fixtures(page);
  let organization: { id: string; name: string; active: boolean; needs_review: boolean } | null =
    null;
  const saved: unknown[] = [];
  await page.route('**/api/v1/auth/session', (route) =>
    route.fulfill({
      json: {
        login_enabled: true,
        authenticated: true,
        mode: 'oidc',
        user_id: userPending,
        display_name: 'New Member',
        platform_admin: false,
        organization,
        memberships: [],
      },
    }),
  );
  await page.route('**/api/v1/dashboard', (route) =>
    route.fulfill({ json: { display_name: 'New Member', platform_admin: false, memberships: [] } }),
  );
  await page.route('**/api/v1/account/organization-choices', (route) =>
    route.fulfill({
      json: {
        items: [
          { id: org, name: 'Campus Kitchen' },
          { id: orgB, name: 'Downtown Pantry' },
        ],
      },
    }),
  );
  await page.route('**/api/v1/account/organization', async (route) => {
    const request = route.request();
    expect(request.method()).toBe('PUT');
    expect(request.headers()['idempotency-key']).toBeTruthy();
    // Account-level: no workspace role or organization scope.
    expect(request.headers()['x-foodbridge-role']).toBeUndefined();
    const body = request.postDataJSON();
    saved.push(body);
    if (body.new_organization?.name === 'downtown pantry') {
      return route.fulfill({
        status: 409,
        json: {
          code: 'organization_exists',
          message: 'An organization with this name already exists. Choose it from the list.',
        },
      });
    }
    organization = body.organization_id
      ? {
          id: body.organization_id,
          name: body.organization_id === org ? 'Campus Kitchen' : 'Downtown Pantry',
          active: true,
          needs_review: false,
        }
      : { id: orgC, name: body.new_organization.name, active: true, needs_review: true };
    return route.fulfill({ json: { organization, can_change: true } });
  });

  await page.goto('/');

  await expect(
    page.getByRole('heading', { name: 'Which organization are you with?' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Waiting for workspace role assignment' }),
  ).toHaveCount(0);

  // Adding a name that already exists switches to joining it instead of a duplicate.
  await page.getByLabel('Add a new organization').check();
  await page.getByLabel('Organization name').fill('downtown pantry');
  await page.getByLabel('Street address').fill('200 S Market St, San Jose, CA');
  await page.getByLabel('Latitude').fill('37.3337');
  await page.getByLabel('Longitude').fill('-121.8907');
  await page.getByRole('button', { name: 'Add organization' }).click();
  await expect(page.getByText('downtown pantry is already on FoodBridge.')).toBeVisible();
  await expect(page.getByLabel('Organization', { exact: true })).toHaveValue(orgB);

  await page.getByLabel('Organization', { exact: true }).selectOption(org);
  await page.getByRole('button', { name: 'Join organization' }).click();
  await expect(
    page.getByRole('heading', { name: 'Waiting for workspace role assignment' }),
  ).toBeVisible();
  await expect(page.locator('.home-organization strong')).toHaveText('Campus Kitchen');
  await expect(page.locator('.dashboard-pending strong')).toHaveText('Campus Kitchen');
  await expect(page.locator('.header-org')).toHaveText('Campus Kitchen');
  expect(saved.at(-1)).toEqual({ organization_id: org });

  // Until roles are granted they can switch, including adding a brand-new organization.
  await page.getByRole('button', { name: 'Change organization' }).click();
  await page.getByLabel('Add a new organization').check();
  await page.getByLabel('Organization name').fill('Riverside Pantry');
  await page.getByLabel('Street address').fill('1 River Rd, San Jose, CA');
  await page.getByLabel('Latitude').fill('37.35');
  await page.getByLabel('Longitude').fill('-121.9');
  await page.getByRole('button', { name: 'Add organization' }).click();
  await expect(page.locator('.home-organization strong')).toHaveText('Riverside Pantry');
  await expect(page.getByText('an administrator will review it')).toBeVisible();

  const nav = page.getByRole('navigation', { name: 'Workspace' });
  await expect(nav.getByRole('link', { name: 'Operations', exact: true })).toHaveCount(0);
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(results.violations).toEqual([]);
});

test('organization operators keep Operations but never see the platform admin console', async ({
  page,
}) => {
  await fixtures(page);
  await page.route('**/api/v1/auth/session', (route) =>
    route.fulfill({
      json: {
        login_enabled: true,
        authenticated: true,
        mode: 'oidc',
        user_id: '00000000-0000-4000-8000-000000000011',
        display_name: 'Tej Member',
        platform_admin: false,
        memberships: [
          { organization_id: org, organization_name: 'Campus Kitchen', role: 'donor' },
          { organization_id: org, organization_name: 'Campus Kitchen', role: 'operator' },
        ],
      },
    }),
  );
  let adminCalls = 0;
  await page.route('**/api/v1/admin/**', (route) => {
    adminCalls++;
    return route.fulfill({ status: 403, json: { code: 'platform_admin_required' } });
  });

  await page.goto('/operations');
  const nav = page.getByRole('navigation', { name: 'Workspace' });
  await expect(nav.getByRole('link', { name: 'Operations', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Admin', exact: true })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Users & Roles' })).toHaveCount(0);

  await page.goto('/admin');
  await expect(
    page.getByRole('heading', { name: 'This area is for platform administrators.' }),
  ).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Users & Roles' })).toHaveCount(0);
  expect(adminCalls).toBe(0);
});

test('admin console manages users/roles, organizations, audit log, and live system health', async ({
  page,
}) => {
  await fixtures(page);
  // The administrator is a separate account with no donor/receiver/driver/operator role.
  await page.route('**/api/v1/auth/session', (route) =>
    route.fulfill({
      json: {
        login_enabled: true,
        authenticated: true,
        mode: 'oidc',
        user_id: userAdmin,
        display_name: 'Platform Admin',
        platform_admin: true,
        memberships: [],
      },
    }),
  );
  const users = [
    {
      id: userAdmin,
      oidc_subject: 'admin-sub-1',
      display_name: 'Platform Admin',
      active: true,
      platform_admin: true,
      memberships: [],
      notification_contact: null,
    },
    {
      id: userPending,
      oidc_subject: 'new-signup-sub-2',
      display_name: 'Alex Pending',
      active: true,
      platform_admin: false,
      organization: {
        id: org,
        name: 'Campus Kitchen',
        active: true,
        needs_review: false,
      } as AccountOrganization | null,
      memberships: [] as Membership[],
      notification_contact: null,
    },
    {
      id: userNew,
      oidc_subject: 'new-signup-sub-3',
      display_name: 'Jordan New',
      active: true,
      platform_admin: false,
      // Jordan added Downtown Pantry after signing in, so it is new and unreviewed.
      organization: {
        id: orgB,
        name: 'Downtown Pantry',
        active: true,
        needs_review: true,
      } as AccountOrganization | null,
      memberships: [] as Membership[],
      notification_contact: null,
    },
    {
      id: userUnchosen,
      oidc_subject: 'new-signup-sub-4',
      display_name: 'Sam Undecided',
      active: true,
      platform_admin: false,
      organization: null as AccountOrganization | null,
      memberships: [] as Membership[],
      notification_contact: null,
    },
  ];
  const orgs = [
    {
      id: org,
      name: 'Campus Kitchen',
      address: '1 Washington Sq, San Jose, CA',
      timezone: 'America/Los_Angeles',
      latitude: 37.3352,
      longitude: -121.8811,
      active: true,
      member_count: 1,
      roles_present: ['operator'],
      has_recipient_profile: false,
      recipient_verified: false,
      driver_count: 0,
      donation_count: 3,
      needs_review: false,
      registered_by_display_name: null as string | null,
    },
    {
      id: orgB,
      name: 'Downtown Pantry',
      address: '200 S Market St, San Jose, CA',
      timezone: 'America/Los_Angeles',
      latitude: 37.3337,
      longitude: -121.8907,
      active: true,
      member_count: 0,
      roles_present: [] as string[],
      has_recipient_profile: false,
      recipient_verified: false,
      driver_count: 0,
      donation_count: 0,
      needs_review: true,
      registered_by_display_name: 'Jordan New' as string | null,
    },
  ];
  const audits = [
    {
      id: 'audit-1',
      actor_user_id: userAdmin,
      actor_display_name: 'Platform Admin',
      action: 'membership.granted',
      target_type: 'membership',
      target_id: `${userPending}:${org}:donor`,
      before_state: { granted: false },
      after_state: { granted: true, role: 'donor' },
      reason: 'Onboarding',
      correlation_id: 'corr-1',
      occurred_at: new Date().toISOString(),
    },
  ];

  const grantedRoles: string[] = [];
  const grantKeys = new Set<string>();
  await page.route('**/api/v1/admin/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace('/api/v1/admin', '');
    // Administration is account-level: no workspace role or organization scope is sent.
    expect(request.headers()['x-foodbridge-role']).toBeUndefined();
    expect(request.headers()['x-organization-id']).toBeUndefined();
    if (path === '/users' && request.method() === 'GET') {
      return route.fulfill({ json: { items: users } });
    }
    const grant = path.match(/^\/users\/([^/]+)\/memberships$/);
    if (grant && request.method() === 'POST') {
      const body = request.postDataJSON();
      const user = users.find((item) => item.id === grant[1])!;
      expect(request.headers()['idempotency-key']).toBeTruthy();
      grantKeys.add(request.headers()['idempotency-key']);
      grantedRoles.push(`${user.display_name}:${body.organization_id}:${body.role}`);
      const target = orgs.find((item) => item.id === body.organization_id)!;
      user.memberships.push({
        organization_id: body.organization_id,
        organization_name: target.name,
        role: body.role,
      });
      // Granting a role at a member-added organization is the administrator's review.
      target.needs_review = false;
      if (user.organization?.id === target.id) user.organization.needs_review = false;
      return route.fulfill({ json: user });
    }
    if (path === '/organizations' && request.method() === 'GET') {
      return route.fulfill({ json: { items: orgs } });
    }
    if (path === '/organizations' && request.method() === 'POST') {
      const body = request.postDataJSON();
      const created = {
        id: orgC,
        ...body,
        active: true,
        member_count: 0,
        roles_present: [],
        has_recipient_profile: false,
        recipient_verified: false,
        driver_count: 0,
        donation_count: 0,
      };
      orgs.push(created);
      return route.fulfill({ status: 201, json: created });
    }
    if (path === '/audit-logs') {
      return route.fulfill({ json: { items: audits, next_cursor: null } });
    }
    if (path === '/health') {
      return route.fulfill({
        json: {
          overall_status: 'ok',
          api_version: '0.1.0',
          checked_at: new Date().toISOString(),
          services: [
            { name: 'api', status: 'ok', detail: 'FoodBridge API 0.1.0' },
            { name: 'database', status: 'ok', detail: 'PostgreSQL + PostGIS reachable' },
            { name: 'redis', status: 'ok', detail: 'Redis broker & session store reachable' },
            { name: 'identity', status: 'ok', detail: 'OIDC discovery reachable' },
          ],
          agents: [
            { queue: 'intake', queue_depth: 0, workers_online: 1, status: 'ok' },
            { queue: 'matching', queue_depth: 1, workers_online: 1, status: 'ok' },
            { queue: 'orchestrator', queue_depth: 0, workers_online: 1, status: 'ok' },
            { queue: 'reservation', queue_depth: 0, workers_online: 1, status: 'ok' },
          ],
          outbox_pending: 0,
          workflow_overdue_seconds: 0,
          steps_by_status: { pending: 0, running: 0, completed: 4, stale: 0, failed: 0 },
          notifications_by_status: { pending: 0, sending: 0, sent: 4, failed: 0 },
          open_failures: 0,
          grafana_url: 'http://localhost:3000',
        },
      });
    }
    return route.fulfill({ status: 404, json: { code: 'not_found', message: 'Not found' } });
  });

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Workspace' });
  await expect(nav.getByRole('link', { name: 'Admin', exact: true })).toBeVisible();
  for (const workspace of ['Donor', 'Receiver', 'Driver', 'Operations']) {
    await expect(nav.getByRole('link', { name: workspace, exact: true })).toHaveCount(0);
  }

  // Platform overview (default tab): decisions link to the tab that resolves them.
  await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByRole('heading', { name: 'Platform overview' })).toBeVisible();
  await expect(page.getByText('Downtown Pantry needs review')).toBeVisible();
  await expect(page.getByText('Alex Pending is waiting for a role')).toBeVisible();
  await expect(page.getByText('Sam Undecided is waiting for a role')).toBeVisible();
  await expect(page.getByText('All systems healthy')).toBeVisible();
  const overviewAudit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(overviewAudit.violations).toEqual([]);
  await page.getByRole('button', { name: 'Assign role' }).first().click();

  // Users & Roles
  await expect(page.getByRole('tab', { name: 'Users & Roles' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page).toHaveURL(/\/admin\?tab=users$/);
  const adminCard = page.locator('article').filter({ hasText: 'admin-sub-1' });
  await expect(adminCard.getByText('Pending access')).toHaveCount(0);
  await expect(adminCard.getByRole('button', { name: 'Deactivate user' })).toHaveCount(0);
  // No organization picker anywhere: roles go to the organization named at sign-up.
  await expect(page.getByRole('heading', { name: 'Jordan New' })).toBeVisible();
  await expect(page.locator('article').getByRole('combobox')).toHaveCount(0);
  await expect(adminCard.getByRole('button', { name: /Grant/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Alex Pending' })).toBeVisible();
  await page.getByRole('button', { name: /Pending access/ }).click();
  const pendingCard = page.locator('article').filter({ hasText: 'Alex Pending' });
  // Roles go to the organization named at sign-up; there is no organization picker.
  await expect(pendingCard.locator('.account-organization strong')).toHaveText('Campus Kitchen');
  await expect(pendingCard.getByText('Roles are granted at Campus Kitchen.')).toBeVisible();
  await expect(pendingCard.getByRole('combobox')).toHaveCount(0);
  // Several roles in one organization are granted together, one membership each.
  await pendingCard.getByRole('checkbox', { name: 'Donor' }).check();
  await pendingCard.getByRole('checkbox', { name: 'Driver' }).check();
  await pendingCard.getByRole('button', { name: 'Grant 2 roles' }).click();
  await expect(
    page.getByText('Granted Donor, Driver roles to Alex Pending at Campus Kitchen.'),
  ).toBeVisible();
  expect(grantedRoles).toEqual([`Alex Pending:${org}:donor`, `Alex Pending:${org}:driver`]);
  expect(grantKeys.size).toBe(2);
  await page.getByRole('button', { name: /^All/ }).click();
  const grantedCard = page.locator('article').filter({ hasText: 'Alex Pending' });
  await expect(grantedCard.getByRole('checkbox', { name: /Donor/ })).toBeDisabled();
  await expect(grantedCard.getByRole('checkbox', { name: /Driver/ })).toBeDisabled();
  await expect(grantedCard.getByRole('checkbox', { name: /Receiver/ })).toBeEnabled();
  await expect(grantedCard.getByRole('button', { name: 'Grant role' })).toBeDisabled();

  // An account that has not chosen an organization cannot be granted roles yet.
  const undecidedCard = page.locator('article').filter({ hasText: 'Sam Undecided' });
  await expect(undecidedCard.getByText('Not chosen yet')).toBeVisible();
  await expect(undecidedCard.getByText('haven’t chosen an organization yet')).toBeVisible();
  await expect(undecidedCard.getByRole('checkbox')).toHaveCount(0);

  // A member-added organization is marked New until the administrator grants a role there.
  const newCard = page.locator('article').filter({ hasText: 'Jordan New' });
  await expect(newCard.locator('.account-organization strong')).toHaveText('Downtown Pantry');
  await expect(newCard.locator('.account-organization').getByText('New')).toBeVisible();
  await expect(newCard.getByText('granting a role marks it as reviewed')).toBeVisible();
  await newCard.getByRole('checkbox', { name: 'Receiver' }).check();
  await newCard.getByRole('button', { name: 'Grant role' }).click();
  await expect(
    page.getByText('Granted Receiver role to Jordan New at Downtown Pantry.'),
  ).toBeVisible();
  expect(grantedRoles.at(-1)).toBe(`Jordan New:${orgB}:recipient`);
  await expect(newCard.locator('.account-organization').getByText('New')).toHaveCount(0);

  // Organizations
  await page.getByRole('tab', { name: 'Organizations' }).click();
  await expect(page.getByRole('heading', { name: 'Campus Kitchen' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Downtown Pantry' })).toBeVisible();
  await page.getByRole('button', { name: 'Add organization' }).click();
  await page.getByLabel('Organization name').fill('Riverside Pantry');
  await page.getByLabel('Street address').fill('1 River Rd, San Jose, CA');
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page.getByRole('heading', { name: 'Riverside Pantry' })).toBeVisible();

  // Admin Audit Log
  await page.getByRole('tab', { name: 'Admin Audit Log' }).click();
  await expect(page.locator('article').getByText('Membership Granted')).toBeVisible();
  await expect(page.getByText('Reason: Onboarding')).toBeVisible();

  // System Health
  await page.getByRole('tab', { name: 'System Health' }).click();
  await expect(page.getByText('Overall platform status:')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Intake agent' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open Grafana' })).toBeVisible();

  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(results.violations).toEqual([]);
  await page.setViewportSize({ width: 360, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});
