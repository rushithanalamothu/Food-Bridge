import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getHomeDashboard } from '../../api/admin';
import type { HomeDashboardRead, Role } from '../../api/generated/workflow';
import { Button } from '../../components/Button';
import { useSession } from '../../components/SessionProvider';
import { getCachedPanel, setCachedPanel } from '../../hooks/useWorkspace';
import { ArrowRight, Check, Clock, Hourglass, RefreshCw } from 'lucide-react';
import { EmptyState, Notice, StatusBadge, formatTime, humanize } from '../../components/Workspace';
import { FoodTile, WorkspaceIcon } from '../../components/WorkspaceIcon';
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

  const showOrganizationSetup =
    !loading &&
    effectiveMemberships.length === 0 &&
    !isPlatformAdmin &&
    (!accountOrganization || changingOrganization);
  const orgsFor = (role: Role) =>
    Array.from(
      new Set(effectiveMemberships.filter((m) => m.role === role).map((m) => m.organization_name)),
    ).join(', ');
  const today = new Intl.DateTimeFormat(undefined, {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  }).format(new Date());
  const waitingForRole =
    !loading &&
    effectiveMemberships.length === 0 &&
    !isPlatformAdmin &&
    accountOrganization &&
    !changingOrganization;

  return (
    <section className={`home-dashboard${showOrganizationSetup ? ' is-onboarding' : ''}`}>
      <div className="page-heading">
        <div>
          <div className="heading-meta">
            <p className="eyebrow">{showOrganizationSetup ? 'Almost there' : today}</p>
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
                  <span className="pill" key={role}>
                    <WorkspaceIcon name={role} size={13} />
                    {ROLE_LABELS[role]}
                  </span>
                ))
              ) : isPlatformAdmin ? null : (
                <span className="status-badge status-needs_review">Access pending</span>
              )}
              {isPlatformAdmin && (
                <span className="pill pill--dark">
                  <WorkspaceIcon name="admin" size={13} />
                  Platform Admin
                </span>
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

      {waitingForRole && accountOrganization && (
        <section className="access-pending dashboard-pending" aria-labelledby="pending-home-title">
          <span className="pending-icon" aria-hidden="true">
            <Hourglass size={34} />
          </span>
          <p className="eyebrow">Account ready</p>
          <h2 id="pending-home-title">Waiting for workspace role assignment</h2>
          <p>
            You’re with <strong>{accountOrganization.name}</strong>. Once a FoodBridge administrator
            assigns your Donor, Receiver, Driver, or Operations role there, your workspace tabs and
            live activity will appear here automatically.
          </p>
          <ol className="pending-steps">
            <li className="is-done">
              <span className="step-dot" aria-hidden="true">
                <Check size={15} strokeWidth={3} />
              </span>
              <span>
                <span className="step-title">Account created</span>
                <small>You’re signed in as {effectiveName}</small>
              </span>
            </li>
            <li className="is-done">
              <span className="step-dot" aria-hidden="true">
                <Check size={15} strokeWidth={3} />
              </span>
              <span>
                <span className="step-title">Organization chosen</span>
                <small>{accountOrganization.name}</small>
              </span>
            </li>
            <li>
              <span className="step-dot" aria-hidden="true">
                <Clock size={15} />
              </span>
              <span>
                <span className="step-title">Role assigned by an administrator</span>
                <small>Donor, Receiver, Driver or Operations</small>
              </span>
              <span className="pill pill--warning">Waiting</span>
            </li>
          </ol>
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
              <RefreshCw aria-hidden="true" />
              Check access again
            </Button>
            <Button variant="secondary" onClick={() => setChangingOrganization(true)}>
              Change organization
            </Button>
          </div>
        </section>
      )}

      {dashboard && (dashboard.donor || dashboard.recipient || dashboard.driver) && (
        <div className="workspace-cards">
          {dashboard.donor && (
            <article className="workspace-card">
              <div className="workspace-card-top">
                <span className="workspace-card-icon is-donor">
                  <WorkspaceIcon name="donor" size={20} />
                </span>
                <div>
                  <h2>Donor</h2>
                  <p>{orgsFor('donor')}</p>
                </div>
                {dashboard.donor.active_donations_count > 0 && (
                  <span className="pill pill--info">
                    {dashboard.donor.active_donations_count} in progress
                  </span>
                )}
              </div>
              <dl className="workspace-card-numbers">
                <div>
                  <dt>Active donations</dt>
                  <dd>{dashboard.donor.active_donations_count}</dd>
                </div>
                <div>
                  <dt>Delivered food</dt>
                  <dd>{`${dashboard.donor.delivered_kg} kg`}</dd>
                </div>
                <div>
                  <dt>Deliveries</dt>
                  <dd>{dashboard.donor.delivered_count}</dd>
                </div>
              </dl>
              <Link className="fb-button" to="/donor">
                Send food
              </Link>
            </article>
          )}
          {dashboard.recipient && (
            <article className="workspace-card">
              <div className="workspace-card-top">
                <span className="workspace-card-icon is-recipient">
                  <WorkspaceIcon name="recipient" size={20} />
                </span>
                <div>
                  <h2>Receiver</h2>
                  <p>{orgsFor('recipient')}</p>
                </div>
                {dashboard.recipient.pending_offers_count > 0 && (
                  <span className="pill pill--warning">
                    {dashboard.recipient.pending_offers_count} offer
                    {dashboard.recipient.pending_offers_count === 1 ? '' : 's'} waiting
                  </span>
                )}
              </div>
              <dl className="workspace-card-numbers">
                <div>
                  <dt>Pending offers</dt>
                  <dd>{dashboard.recipient.pending_offers_count}</dd>
                </div>
                <div>
                  <dt>Reserved</dt>
                  <dd>{dashboard.recipient.active_reservations_count}</dd>
                </div>
                <div>
                  <dt>Food received</dt>
                  <dd>{`${dashboard.recipient.received_kg} kg`}</dd>
                </div>
              </dl>
              <Link className="fb-button" to="/recipient">
                Review offers
              </Link>
            </article>
          )}
          {dashboard.driver && (
            <article className="workspace-card">
              <div className="workspace-card-top">
                <span className="workspace-card-icon is-driver">
                  <WorkspaceIcon name="driver" size={20} />
                </span>
                <div>
                  <h2>Driver</h2>
                  <p>{orgsFor('driver')}</p>
                </div>
                {dashboard.driver.active_pickups_count > 0 && (
                  <span className="pill pill--info">On a run</span>
                )}
              </div>
              <dl className="workspace-card-numbers">
                <div>
                  <dt>Active pickups</dt>
                  <dd>{dashboard.driver.active_pickups_count}</dd>
                </div>
                <div>
                  <dt>Completed deliveries</dt>
                  <dd>{dashboard.driver.completed_deliveries_count}</dd>
                </div>
              </dl>
              <Link className="fb-button" to="/driver">
                View pickups
              </Link>
            </article>
          )}
        </div>
      )}

      {dashboard?.operations && (
        <section
          className={`overview-banner${isPlatformAdmin ? ' is-admin' : ''}`}
          aria-labelledby="dash-ops-heading"
        >
          <span className="overview-icon" aria-hidden="true">
            <WorkspaceIcon name={isPlatformAdmin ? 'admin' : 'operator'} size={22} />
          </span>
          <div className="overview-title">
            <h2 id="dash-ops-heading">
              {isPlatformAdmin ? 'Platform overview' : 'Operations overview'}
            </h2>
            <p>
              {isPlatformAdmin
                ? 'Accounts, roles, organizations and system health.'
                : 'Donations and recovery work across your organizations.'}
            </p>
          </div>
          <dl className="overview-numbers">
            {isPlatformAdmin && (
              <div>
                <dt>Waiting for a role</dt>
                <dd>{dashboard.operations.pending_users_count}</dd>
              </div>
            )}
            <div>
              <dt>Active organizations</dt>
              <dd>{dashboard.operations.active_organizations}</dd>
            </div>
            <div>
              <dt>Active donations</dt>
              <dd>{dashboard.operations.active_donations_count}</dd>
            </div>
            <div>
              <dt>Open failures</dt>
              <dd>{dashboard.operations.open_failures_count}</dd>
            </div>
            <div>
              <dt>Delivered</dt>
              <dd>{`${dashboard.operations.delivered_kg} kg`}</dd>
            </div>
          </dl>
          <div className="actions">
            {roles.includes('operator') && (
              <Link
                className={`fb-button ${isPlatformAdmin ? 'fb-button--secondary' : ''}`}
                to="/operations"
              >
                Open Operations
              </Link>
            )}
            {isPlatformAdmin && (
              <Link className="fb-button fb-button--white" to="/admin">
                Open Admin Console
              </Link>
            )}
          </div>
        </section>
      )}

      {dashboard?.donor && (
        <section className="dashboard-section" aria-labelledby="dash-donor-heading">
          <div className="section-heading">
            <h2 id="dash-donor-heading">Food you shared</h2>
            <Link className="fb-button fb-button--ghost" to="/donor">
              Open Donor workspace
              <ArrowRight aria-hidden="true" />
            </Link>
          </div>
          {(dashboard.donor.recent_donations ?? []).length ? (
            <div className="row-list">
              {(dashboard.donor.recent_donations ?? []).map((donation) => (
                <article className="list-row" key={donation.id}>
                  <FoodTile category={donation.category} />
                  <div className="row-main">
                    <h3>{donation.food_name}</h3>
                    <p>
                      {donation.quantity_kg} kg · {humanize(donation.storage)} · Pickup by{' '}
                      {formatTime(donation.pickup_window.end, donation.pickup_location.timezone)}
                    </p>
                  </div>
                  <div className="row-side">
                    <StatusBadge status={donation.status} />
                  </div>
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
              <ArrowRight aria-hidden="true" />
            </Link>
          </div>
          {(dashboard.recipient.pending_offers ?? []).length ? (
            <div className="row-list">
              {(dashboard.recipient.pending_offers ?? []).map((offer) => (
                <article className="list-row" key={offer.recommendation.id}>
                  <FoodTile category={offer.donation?.category} />
                  <div className="row-main">
                    <h3>{offer.donation?.food_name ?? 'Surplus food offer'}</h3>
                    <p>
                      {offer.donation &&
                        `${offer.donation.quantity_kg} kg · ${humanize(offer.donation.storage)} · `}
                      Expires {formatTime(offer.recommendation.offer_expires_at)}
                    </p>
                  </div>
                  <div className="row-side">
                    <StatusBadge status={offer.status} />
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
              <ArrowRight aria-hidden="true" />
            </Link>
          </div>
          {(dashboard.driver.active_pickups ?? []).length ? (
            <div className="row-list">
              {(dashboard.driver.active_pickups ?? []).map((pickup) => (
                <article className="list-row" key={pickup.id}>
                  <FoodTile category={pickup.donation.category} />
                  <div className="row-main">
                    <h3>{pickup.donation.food_name}</h3>
                    <p>
                      {pickup.donation.quantity_kg} kg · Pickup from{' '}
                      {pickup.donation.pickup_location.address}
                      {pickup.recipient_name && ` · Deliver to ${pickup.recipient_name}`}
                    </p>
                  </div>
                  <div className="row-side">
                    <StatusBadge status={pickup.status} />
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
