import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getHomeDashboard } from '../../api/admin';
import type { HomeDashboardRead, Role } from '../../api/generated/workflow';
import { Button } from '../../components/Button';
import { useSession } from '../../components/SessionProvider';
import { getCachedPanel, setCachedPanel } from '../../hooks/useWorkspace';
import {
  EmptyState,
  Notice,
  Stats,
  StatusBadge,
  formatTime,
  humanize,
} from '../../components/Workspace';
import { OrganizationSetup } from './OrganizationSetup';
import './home.css';

const ROLE_LABELS: Record<Role, string> = {
  donor: 'Donor',
  recipient: 'Receiver',
  driver: 'Driver',
  operator: 'Operations',
};

function PublicLanding() {
  return (
    <>
      <section className="hero">
        <div>
          <p className="eyebrow">FROM SURPLUS TO SOMETHING GOOD</p>
          <h1>
            Less food wasted.
            <br />
            <em>More community nourished.</em>
          </h1>
          <p>
            A shared place for kitchens, receiving organizations and drivers to turn surplus food
            into a timely delivery.
          </p>
          <Link className="button" to="/donor">
            Share surplus food
          </Link>
        </div>
        <div className="journey" aria-label="Donation journey">
          <div>
            <span>01</span>
            <strong>Share</strong>
            <p>Describe your surplus and confirm the details.</p>
          </div>
          <div>
            <span>02</span>
            <strong>Connect</strong>
            <p>An eligible receiver accepts the offer.</p>
          </div>
          <div>
            <span>03</span>
            <strong>Deliver</strong>
            <p>A driver completes the handoff safely.</p>
          </div>
        </div>
      </section>
      <div className="section-heading">
        <h2>Find your workspace</h2>
        <span className="eyebrow">ONE CONNECTED COMMUNITY</span>
      </div>
      <div className="workspace-links">
        {[
          {
            path: 'donor',
            title: 'I have food to share',
            text: 'Post surplus and follow its journey.',
            number: '01',
          },
          {
            path: 'recipient',
            title: 'We receive donations',
            text: 'Review offers and manage acceptance.',
            number: '02',
          },
          {
            path: 'driver',
            title: 'I make the connection',
            text: 'Manage assignments and confirm delivery.',
            number: '03',
          },
          {
            path: 'operations',
            title: 'I coordinate the work',
            text: 'Monitor progress and resolve exceptions.',
            number: '04',
          },
        ].map((item) => (
          <Link key={item.path} to={'/' + item.path}>
            <span className="eyebrow">{item.number}</span>
            <h3>{item.title}</h3>
            <p>{item.text}</p>
          </Link>
        ))}
      </div>
    </>
  );
}

function SignedInDashboard() {
  const {
    displayName,
    sessionMemberships,
    platformAdmin,
    accountOrganization,
    retryAccess,
    revision,
  } = useSession();
  const [changingOrganization, setChangingOrganization] = useState(false);
  const initial = getCachedPanel<HomeDashboardRead>('home-dashboard');
  const [dashboard, setDashboard] = useState<HomeDashboardRead | undefined>(initial);
  const [loading, setLoading] = useState(!initial);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (signal?: AbortSignal, manual = false) => {
    if (manual) setRefreshing(true);
    setError('');
    try {
      const data = await getHomeDashboard(signal);
      if (!signal?.aborted) {
        setCachedPanel('home-dashboard', data);
        setDashboard(data);
      }
    } catch (e) {
      if (!signal?.aborted) {
        setError(e instanceof Error ? e.message : 'Could not load your dashboard.');
      }
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, revision]);

  const effectiveMemberships = dashboard?.memberships ?? sessionMemberships;
  const effectiveName = dashboard?.display_name || displayName || 'FoodBridge member';
  const isPlatformAdmin = dashboard?.platform_admin ?? platformAdmin;
  const roles = Array.from(new Set(effectiveMemberships.map((m) => m.role)));

  const primaryAction = roles.includes('donor')
    ? { label: 'Share surplus food', to: '/donor' }
    : roles.includes('recipient')
      ? { label: 'Review offers', to: '/recipient' }
      : roles.includes('driver')
        ? { label: 'View pickups', to: '/driver' }
        : roles.includes('operator')
          ? { label: 'Open Operations', to: '/operations' }
          : isPlatformAdmin
            ? { label: 'Open Admin Console', to: '/admin' }
            : undefined;

  const stats: { label: string; value: string | number }[] = [];
  if (dashboard?.donor) {
    stats.push(
      { label: 'Active donations', value: dashboard.donor.active_donations_count },
      { label: 'Delivered food', value: `${dashboard.donor.delivered_kg} kg` },
    );
  }
  if (dashboard?.recipient) {
    stats.push(
      { label: 'Pending offers', value: dashboard.recipient.pending_offers_count },
      { label: 'Food received', value: `${dashboard.recipient.received_kg} kg` },
    );
  }
  if (dashboard?.driver) {
    stats.push(
      { label: 'Active pickups', value: dashboard.driver.active_pickups_count },
      { label: 'Completed deliveries', value: dashboard.driver.completed_deliveries_count },
    );
  }
  if (dashboard?.operations) {
    stats.push(
      { label: 'Active organizations', value: dashboard.operations.active_organizations },
      { label: 'Pending access', value: dashboard.operations.pending_users_count },
      { label: 'Open failures', value: dashboard.operations.open_failures_count },
    );
  }

  const showOrganizationSetup =
    !loading &&
    effectiveMemberships.length === 0 &&
    !isPlatformAdmin &&
    (!accountOrganization || changingOrganization);

  return (
    <section className={`home-dashboard${showOrganizationSetup ? ' is-onboarding' : ''}`}>
      <div className="page-heading">
        <div>
          <div className="heading-meta">
            <p className="eyebrow">Personal dashboard</p>
            {showOrganizationSetup && (
              <span className="status-badge status-needs_review">Access pending</span>
            )}
          </div>
          <h1>Welcome back, {effectiveName}.</h1>
          {accountOrganization && (
            <p className="home-organization">
              Organization: <strong>{accountOrganization.name}</strong>
            </p>
          )}
          {!showOrganizationSetup && (
            <div className="role-pill-row" aria-label="Active workspace roles">
              {roles.length > 0 ? (
                roles.map((role) => (
                  <span className="status-badge" key={role}>
                    {ROLE_LABELS[role]}
                  </span>
                ))
              ) : isPlatformAdmin ? null : (
                <span className="status-badge status-needs_review">Access pending</span>
              )}
              {isPlatformAdmin && (
                <span className="status-badge status-delivered">Platform Admin</span>
              )}
            </div>
          )}
        </div>
        <div className="actions">
          {primaryAction && (
            <Link className="fb-button" to={primaryAction.to}>
              {primaryAction.label}
            </Link>
          )}
          <Button variant="secondary" busy={refreshing} onClick={() => void load(undefined, true)}>
            Refresh
          </Button>
        </div>
      </div>

      {error && <Notice error>{error}</Notice>}
      {loading && !dashboard && (
        <p role="status" className="loading-status">
          Loading your dashboard…
        </p>
      )}

      {showOrganizationSetup && (
        <OrganizationSetup
          currentId={accountOrganization?.id}
          onSaved={() => {
            setChangingOrganization(false);
            retryAccess();
          }}
          onCancel={accountOrganization ? () => setChangingOrganization(false) : undefined}
        />
      )}

      {!loading &&
        effectiveMemberships.length === 0 &&
        !isPlatformAdmin &&
        accountOrganization &&
        !changingOrganization && (
          <section
            className="access-pending dashboard-pending"
            aria-labelledby="pending-home-title"
          >
            <p className="eyebrow">Account ready</p>
            <h2 id="pending-home-title">Waiting for workspace role assignment</h2>
            <p>
              You’re with <strong>{accountOrganization.name}</strong>. Once a FoodBridge
              administrator assigns your Donor, Receiver, Driver, or Operations role there, your
              workspace tabs and live activity will appear here automatically.
            </p>
            {accountOrganization.needs_review && (
              <p className="muted">
                You added this organization, so an administrator will review it when assigning your
                roles.
              </p>
            )}
            <div className="actions">
              <Button
                onClick={() => {
                  retryAccess();
                  void load();
                }}
              >
                Check access again
              </Button>
              <Button variant="secondary" onClick={() => setChangingOrganization(true)}>
                Change organization
              </Button>
            </div>
          </section>
        )}

      {stats.length > 0 && <Stats items={stats.slice(0, 6)} />}

      {dashboard?.donor && (
        <section className="dashboard-section" aria-labelledby="dash-donor-heading">
          <div className="section-heading">
            <h2 id="dash-donor-heading">Food you shared</h2>
            <Link className="fb-button fb-button--ghost" to="/donor">
              Open Donor workspace
            </Link>
          </div>
          {(dashboard.donor.recent_donations ?? []).length ? (
            <div className="card-grid">
              {(dashboard.donor.recent_donations ?? []).map((donation) => (
                <article className="card" key={donation.id}>
                  <StatusBadge status={donation.status} />
                  <h3>{donation.food_name}</h3>
                  <p>
                    {donation.quantity_kg} kg · {humanize(donation.storage)}
                  </p>
                  <p className="muted">
                    Pickup by{' '}
                    {formatTime(donation.pickup_window.end, donation.pickup_location.timezone)}
                  </p>
                </article>
              ))}
            </div>
          ) : (
            <EmptyState title="No donations posted yet">
              Ready to share surplus food? Head to the Donor workspace to post your first batch.
            </EmptyState>
          )}
        </section>
      )}

      {dashboard?.recipient && (
        <section className="dashboard-section" aria-labelledby="dash-recipient-heading">
          <div className="section-heading">
            <h2 id="dash-recipient-heading">Offers for your organization</h2>
            <Link className="fb-button fb-button--ghost" to="/recipient">
              Open Receiver workspace
            </Link>
          </div>
          {(dashboard.recipient.pending_offers ?? []).length ? (
            <div className="card-grid">
              {(dashboard.recipient.pending_offers ?? []).map((offer) => (
                <article className="card" key={offer.recommendation.id}>
                  <StatusBadge status={offer.status} />
                  <h3>{offer.donation?.food_name ?? 'Surplus food offer'}</h3>
                  {offer.donation && (
                    <p>
                      {offer.donation.quantity_kg} kg · {humanize(offer.donation.storage)}
                    </p>
                  )}
                  <p className="muted">
                    Expires {formatTime(offer.recommendation.offer_expires_at)}
                  </p>
                  <div className="actions card-actions">
                    <Link className="fb-button fb-button--secondary" to="/recipient">
                      Review &amp; respond
                    </Link>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <EmptyState title="No pending offers right now">
              You have {dashboard.recipient.active_reservations_count} active reservation(s) and{' '}
              {dashboard.recipient.received_kg} kg received to date.
            </EmptyState>
          )}
        </section>
      )}

      {dashboard?.driver && (
        <section className="dashboard-section" aria-labelledby="dash-driver-heading">
          <div className="section-heading">
            <h2 id="dash-driver-heading">Your active pickups</h2>
            <Link className="fb-button fb-button--ghost" to="/driver">
              Open Driver workspace
            </Link>
          </div>
          {(dashboard.driver.active_pickups ?? []).length ? (
            <div className="card-grid">
              {(dashboard.driver.active_pickups ?? []).map((pickup) => (
                <article className="card" key={pickup.id}>
                  <StatusBadge status={pickup.status} />
                  <h3>{pickup.donation.food_name}</h3>
                  <p>
                    {pickup.donation.quantity_kg} kg · Pickup from{' '}
                    {pickup.donation.pickup_location.address}
                  </p>
                  {pickup.recipient_name && (
                    <p className="muted">Deliver to {pickup.recipient_name}</p>
                  )}
                  <div className="actions card-actions">
                    <Link className="fb-button fb-button--secondary" to="/driver">
                      Manage pickup
                    </Link>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <EmptyState title="No active pickups assigned">
              Completed deliveries: {dashboard.driver.completed_deliveries_count}. New assignments
              will appear here as soon as a reservation is ready for pickup.
            </EmptyState>
          )}
        </section>
      )}

      {dashboard?.operations && (
        <section className="dashboard-section" aria-labelledby="dash-ops-heading">
          <div className="section-heading">
            <h2 id="dash-ops-heading">
              {isPlatformAdmin ? 'Platform overview' : 'Operations overview'}
            </h2>
            <Link
              className="fb-button fb-button--ghost"
              to={isPlatformAdmin ? '/admin' : '/operations'}
            >
              {isPlatformAdmin ? 'Open Admin Console' : 'Open Operations'}
            </Link>
          </div>
          <div className="card">
            <p>
              <strong>{dashboard.operations.active_donations_count}</strong> active donations in
              flight · <strong>{dashboard.operations.delivered_kg} kg</strong> delivered ·{' '}
              <strong>{dashboard.operations.total_users}</strong> registered users (
              <strong>{dashboard.operations.pending_users_count}</strong> waiting for role
              assignment).
            </p>
            <div className="actions card-actions">
              {roles.includes('operator') && (
                <Link className="fb-button fb-button--secondary" to="/operations">
                  Workflow &amp; Audit
                </Link>
              )}
              {isPlatformAdmin && (
                <>
                  <Link className="fb-button fb-button--secondary" to="/admin">
                    Users &amp; Roles
                  </Link>
                  <Link className="fb-button fb-button--secondary" to="/admin?tab=organizations">
                    Organizations
                  </Link>
                  <Link className="fb-button fb-button--secondary" to="/admin?tab=audit">
                    Admin Audit Log
                  </Link>
                  <Link className="fb-button fb-button--secondary" to="/admin?tab=health">
                    System Health
                  </Link>
                </>
              )}
            </div>
          </div>
        </section>
      )}
    </section>
  );
}

export function HomePage() {
  const { serverLogin, signedIn } = useSession();
  if (serverLogin && signedIn) {
    return <SignedInDashboard />;
  }
  return <PublicLanding />;
}
