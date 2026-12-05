import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Building2,
  Car,
  CircleCheck,
  Headset,
  House,
  OctagonAlert,
  Package,
  Scale,
  ServerCrash,
  Store,
  TriangleAlert,
  UserRoundPlus,
  Users,
} from 'lucide-react';
import {
  getAdminAuditLogs,
  getAdminOrganizations,
  getAdminUsers,
  getHomeDashboard,
  getSystemHealth,
} from '../../api/admin';
import type {
  AdminAuditLogRead,
  AdminOrganizationRead,
  AdminUserRead,
  OperationsDashboardSummary,
  SystemHealthRead,
} from '../../api/generated/workflow';
import { Button } from '../../components/Button';
import { RouteMap, type MapPoint } from '../../components/RouteMap';
import { Notice, Stats, formatTime, humanize } from '../../components/Workspace';
import { Avatar } from '../../components/WorkspaceIcon';
import { getCachedPanel, setCachedPanel } from '../../hooks/useWorkspace';
import { WeeklyDeliveryChart } from './WeeklyDeliveryChart';

export type OverviewTarget = 'users' | 'organizations' | 'audit' | 'health';

type Overview = {
  operations?: OperationsDashboardSummary | null;
  users?: AdminUserRead[];
  organizations?: AdminOrganizationRead[];
  health?: SystemHealthRead;
  audit?: AdminAuditLogRead[];
  failed: string[];
};

const waitingForRole = (user: AdminUserRead) =>
  user.active && !user.platform_admin && (user.memberships ?? []).length === 0;

const MAP_LEGEND = [
  { color: '#161616', label: 'Donor' },
  { color: '#048a5b', label: 'Receiver' },
  { color: '#175cd3', label: 'Drivers only' },
  { color: '#dc6803', label: 'Needs review' },
  { color: '#8c8c86', label: 'Inactive' },
];

async function loadOverview(): Promise<Overview> {
  const [dashboard, users, organizations, health, audit] = await Promise.allSettled([
    getHomeDashboard(),
    getAdminUsers(),
    getAdminOrganizations(),
    getSystemHealth(),
    getAdminAuditLogs(),
  ]);
  const failed: string[] = [];
  const value = <T,>(result: PromiseSettledResult<T>, name: string) => {
    if (result.status === 'fulfilled') return result.value;
    failed.push(name);
    return undefined;
  };
  const overview: Overview = {
    operations: value(dashboard, 'delivery numbers')?.operations,
    users: value(users, 'accounts')?.items,
    organizations: value(organizations, 'organizations')?.items,
    health: value(health, 'system health'),
    audit: value(audit, 'admin activity')?.items,
    failed,
  };
  // The tabs reuse these lists, so switching to one shows them at once while it refreshes.
  if (overview.users) setCachedPanel('admin-users', overview.users);
  if (overview.organizations) setCachedPanel('admin-orgs', overview.organizations);
  return overview;
}

/** The platform administrator's landing view: what needs a decision, food moved, system health. */
export function AdminOverview({ open }: { open: (target: OverviewTarget) => void }) {
  const [data, setData] = useState<Overview | undefined>(() =>
    getCachedPanel<Overview>('admin-overview'),
  );
  const [loading, setLoading] = useState(!data);
  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const next = await loadOverview();
      setCachedPanel('admin-overview', next);
      setData(next);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const users = data?.users ?? [];
  const organizations = data?.organizations ?? [];
  const operations = data?.operations;
  const health = data?.health;
  const pendingUsers = users.filter(waitingForRole);
  const adminCount = users.filter((user) => user.platform_admin).length;
  const reviewOrganizations = organizations.filter((org) => org.needs_review);
  const activeOrganizations = organizations.filter((org) => org.active).length;
  const withRole = (role: string) =>
    organizations.filter((org) => (org.roles_present ?? []).includes(role as never));
  const receivers = withRole('recipient');
  const healthProblems = health
    ? [
        ...health.services
          .filter((item) => item.status !== 'ok')
          .map((item) => humanize(item.name)),
        ...health.agents
          .filter((item) => item.status !== 'ok')
          .map((item) => `${humanize(item.queue)} agent`),
      ]
    : [];
  const decisions =
    pendingUsers.length + reviewOrganizations.length + (healthProblems.length ? 1 : 0);
  const points: MapPoint[] = organizations.map((org) => {
    const roles = org.roles_present ?? [];
    return {
      id: org.id,
      latitude: org.latitude,
      longitude: org.longitude,
      kind: roles.includes('recipient')
        ? 'dropoff'
        : roles.includes('donor')
          ? 'pickup'
          : org.driver_count > 0
            ? 'driver'
            : 'dot',
      tone: !org.active ? 'muted' : org.needs_review ? 'warning' : undefined,
      pulse: Boolean(org.needs_review),
    };
  });

  return (
    <section className="admin-panel admin-overview" aria-labelledby="admin-overview-heading">
      <div className="section-heading">
        <div>
          <p className="kicker">
            {new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(new Date())}
          </p>
          <h2 id="admin-overview-heading">Platform overview</h2>
          <p className="muted">
            Everything across FoodBridge’s {organizations.length || 'registered'} organizations.
          </p>
        </div>
        <div className="actions">
          <Button variant="secondary" busy={refreshing} onClick={() => void load(true)}>
            Refresh overview
          </Button>
          <Button onClick={() => open('organizations')}>Register organization</Button>
        </div>
      </div>
      {loading && !data && (
        <p role="status" className="loading-status">
          Loading the platform overview…
        </p>
      )}
      {data && data.failed.length > 0 && (
        <Notice error>
          Could not load {data.failed.join(', ')}. The rest of the overview is current.
        </Notice>
      )}
      {health && (
        <div className={`health-banner is-${health.overall_status}`} role="status">
          {health.overall_status === 'ok' ? (
            <CircleCheck size={20} aria-hidden="true" />
          ) : (
            <TriangleAlert size={20} aria-hidden="true" />
          )}
          <p>
            <strong>
              {health.overall_status === 'ok'
                ? 'All systems healthy'
                : `System ${humanize(health.overall_status).toLowerCase()}`}
            </strong>
            {healthProblems.length > 0 && <> · Check {healthProblems.join(', ')}</>}
            <span className="muted"> · Checked {formatTime(health.checked_at)}</span>
          </p>
          <Button variant="ghost" onClick={() => open('health')}>
            View system health
          </Button>
        </div>
      )}
      {data && (
        <Stats
          items={[
            {
              label: 'Organizations',
              value: data.organizations ? organizations.length : '—',
              icon: <Building2 size={15} aria-hidden="true" />,
              hint: data.organizations
                ? `${activeOrganizations} active · ${reviewOrganizations.length} to review`
                : undefined,
            },
            {
              label: 'People',
              value: data.users ? users.length : '—',
              icon: <Users size={15} aria-hidden="true" />,
              hint: data.users
                ? `${adminCount} ${adminCount === 1 ? 'administrator' : 'administrators'}`
                : undefined,
            },
            {
              label: 'Waiting for a role',
              value: data.users ? pendingUsers.length : '—',
              icon: <UserRoundPlus size={15} aria-hidden="true" />,
              tone: pendingUsers.length ? 'warning' : undefined,
            },
            {
              label: 'Active donations',
              value: operations?.active_donations_count ?? '—',
              icon: <Package size={15} aria-hidden="true" />,
            },
            {
              label: 'Delivered in total',
              value: operations ? `${operations.delivered_kg} kg` : '—',
              icon: <Scale size={15} aria-hidden="true" />,
            },
            {
              label: 'Open failures',
              value: operations?.open_failures_count ?? health?.open_failures ?? '—',
              icon: <OctagonAlert size={15} aria-hidden="true" />,
              tone:
                (operations?.open_failures_count ?? health?.open_failures ?? 0) > 0
                  ? 'danger'
                  : undefined,
            },
          ]}
        />
      )}
      {data && (
        <div className="overview-grid">
          <section className="panel" aria-labelledby="overview-decisions">
            <div className="panel-heading">
              <h3 id="overview-decisions">Needs your decision</h3>
              {decisions > 0 && <span className="pill pill--warning">{decisions}</span>}
            </div>
            {!decisions && (
              <p className="all-clear">
                <CircleCheck size={18} aria-hidden="true" />
                Nothing is waiting for you.
              </p>
            )}
            <ul className="decision-list">
              {reviewOrganizations.map((org) => (
                <li key={org.id}>
                  <span className="decision-icon is-warning" aria-hidden="true">
                    <Building2 size={17} />
                  </span>
                  <div>
                    <strong>{org.name} needs review</strong>
                    <small>
                      {org.registered_by_display_name
                        ? `Added by ${org.registered_by_display_name}`
                        : 'Added by a member'}{' '}
                      · granting a role there marks it as reviewed
                    </small>
                  </div>
                  <Button variant="secondary" onClick={() => open('organizations')}>
                    Review organization
                  </Button>
                </li>
              ))}
              {pendingUsers.slice(0, 5).map((user) => (
                <li key={user.id}>
                  <Avatar name={user.display_name} size={36} />
                  <div>
                    <strong>{user.display_name} is waiting for a role</strong>
                    <small>
                      {user.organization
                        ? user.organization.name
                        : 'Has not chosen an organization'}
                    </small>
                  </div>
                  <Button variant="secondary" onClick={() => open('users')}>
                    Assign role
                  </Button>
                </li>
              ))}
              {pendingUsers.length > 5 && (
                <li className="decision-more muted">
                  {pendingUsers.length - 5} more accounts are waiting in Users &amp; Roles.
                </li>
              )}
              {healthProblems.length > 0 && (
                <li>
                  <span className="decision-icon is-danger" aria-hidden="true">
                    <ServerCrash size={17} />
                  </span>
                  <div>
                    <strong>{healthProblems.join(', ')} not healthy</strong>
                    <small>Matching and notifications may be delayed.</small>
                  </div>
                  <Button variant="secondary" onClick={() => open('health')}>
                    View health
                  </Button>
                </li>
              )}
            </ul>
          </section>
          <section className="panel" aria-labelledby="overview-trend">
            <div className="panel-heading">
              <h3 id="overview-trend">Food delivered per week</h3>
            </div>
            {operations?.delivered_by_week?.length ? (
              <WeeklyDeliveryChart weeks={operations.delivered_by_week} />
            ) : (
              <p className="muted">Weekly delivery numbers are not available yet.</p>
            )}
          </section>
        </div>
      )}
      {data && (
        <div className="overview-grid is-three">
          <section className="panel" aria-labelledby="overview-network">
            <div className="panel-heading">
              <h3 id="overview-network">Network</h3>
            </div>
            <dl className="network-rows">
              <div>
                <dt>
                  <span className="network-icon is-ink" aria-hidden="true">
                    <Store size={16} />
                  </span>
                  Donor kitchens
                </dt>
                <dd>{withRole('donor').length}</dd>
              </div>
              <div>
                <dt>
                  <span className="network-icon is-brand" aria-hidden="true">
                    <House size={16} />
                  </span>
                  Receiving organizations
                  <small>{receivers.filter((org) => org.recipient_verified).length} verified</small>
                </dt>
                <dd>{receivers.length}</dd>
              </div>
              <div>
                <dt>
                  <span className="network-icon is-info" aria-hidden="true">
                    <Car size={16} />
                  </span>
                  Volunteer drivers
                </dt>
                <dd>{organizations.reduce((total, org) => total + org.driver_count, 0)}</dd>
              </div>
              <div>
                <dt>
                  <span className="network-icon is-violet" aria-hidden="true">
                    <Headset size={16} />
                  </span>
                  Operator teams
                </dt>
                <dd>{withRole('operator').length}</dd>
              </div>
            </dl>
          </section>
          <section className="panel" aria-labelledby="overview-map">
            <div className="panel-heading">
              <h3 id="overview-map">Network map</h3>
              <Button variant="ghost" onClick={() => open('organizations')}>
                All organizations
              </Button>
            </div>
            {points.length ? (
              <RouteMap
                points={points}
                height={230}
                label={`Locations of ${points.length} organizations`}
              />
            ) : (
              <p className="muted">Organizations appear here once they are registered.</p>
            )}
            <ul className="map-legend">
              {MAP_LEGEND.map((item) => (
                <li key={item.label}>
                  <i style={{ background: item.color }} aria-hidden="true" />
                  {item.label}
                </li>
              ))}
            </ul>
          </section>
          <section className="panel" aria-labelledby="overview-activity">
            <div className="panel-heading">
              <h3 id="overview-activity">Recent admin activity</h3>
              <Button variant="ghost" onClick={() => open('audit')}>
                Audit log
              </Button>
            </div>
            {!data.audit?.length && <p className="muted">No administrative changes yet.</p>}
            <ul className="admin-activity">
              {(data.audit ?? []).slice(0, 5).map((entry) => (
                <li key={entry.id}>
                  <Avatar name={entry.actor_display_name} size={32} />
                  <div>
                    <p>
                      <strong>{entry.actor_display_name}</strong> ·{' '}
                      {humanize(entry.action.replaceAll('.', ' '))}
                    </p>
                    <small>
                      {formatTime(entry.occurred_at)}
                      {entry.reason ? ` · “${entry.reason}”` : ''}
                    </small>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
      <p className="overview-footnote muted">
        <Activity size={14} aria-hidden="true" />
        Counts come from the same records as each tab. Make changes in the tabs; every change is
        recorded in the admin audit log.
      </p>
    </section>
  );
}
