import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  getAdminUsers,
  grantUserMembership,
  revokeUserMembership,
  updateUserContact,
  updateUserStatus,
} from '../../api/admin';
import type { AdminUserRead, Role } from '../../api/generated/workflow';
import { Button } from '../../components/Button';
import { useSession } from '../../components/SessionProvider';
import {
  ActionError,
  ConfirmAction,
  EmptyState,
  Notice,
  formatTime,
} from '../../components/Workspace';
import { Avatar } from '../../components/WorkspaceIcon';
import { getCachedPanel, setCachedPanel, useCommand } from '../../hooks/useWorkspace';

const ROLES: Role[] = ['donor', 'recipient', 'driver', 'operator'];
const ROLE_LABELS: Record<Role, string> = {
  donor: 'Donor',
  recipient: 'Receiver',
  driver: 'Driver',
  operator: 'Operator',
};
const roleList = (roles: Role[]) => roles.map((role) => ROLE_LABELS[role]).join(', ');

// Administrators need no organization role, so they are never waiting for access.
const waitingForRole = (user: AdminUserRead) =>
  (user.memberships ?? []).length === 0 && !user.platform_admin;

export function AdminUsersPanel() {
  const { userId } = useSession();
  const action = useCommand();
  const cachedUsers = getCachedPanel<AdminUserRead[]>('admin-users');
  const [users, setUsers] = useState<AdminUserRead[]>(cachedUsers ?? []);
  const [loading, setLoading] = useState(!cachedUsers);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [filter, setFilter] = useState<'all' | 'pending' | 'active' | 'inactive'>('all');
  const [search, setSearch] = useState('');
  const [grantRoles, setGrantRoles] = useState<Record<string, Role[]>>({});
  const [contactOpen, setContactOpen] = useState<string | null>(null);
  const [contactEmail, setContactEmail] = useState('');
  const [contactEnabled, setContactEnabled] = useState(true);
  const [contactConsent, setContactConsent] = useState(false);

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    setError('');
    try {
      const userList = await getAdminUsers();
      setCachedPanel('admin-users', userList.items);
      setUsers(userList.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load users.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const query = search.trim().toLowerCase();
  const filtered = users.filter((u) => {
    const memberships = u.memberships ?? [];
    if (filter === 'pending' && !waitingForRole(u)) return false;
    if (filter === 'active' && (!u.active || memberships.length === 0)) return false;
    if (filter === 'inactive' && u.active) return false;
    if (
      query &&
      !u.display_name.toLowerCase().includes(query) &&
      !u.oidc_subject.toLowerCase().includes(query) &&
      !(u.organization?.name ?? '').toLowerCase().includes(query)
    ) {
      return false;
    }
    return true;
  });

  async function runUpdate(
    identity: string,
    execute: (key: string) => Promise<AdminUserRead>,
    successText: string,
  ) {
    setError('');
    setMessage('');
    try {
      const updated = await action.run(identity, execute);
      setUsers((old) => old.map((item) => (item.id === updated.id ? updated : item)));
      setMessage(successText);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Update failed.');
    }
  }

  // One membership per role: each role is its own idempotent command, granted in order so a
  // failure part-way reports exactly which roles were applied.
  async function grantSelectedRoles(user: AdminUserRead, orgId: string, roles: Role[]) {
    setError('');
    setMessage('');
    const orgName = user.organization?.name ?? 'the organization';
    const granted: Role[] = [];
    for (const role of roles) {
      try {
        const updated = await action.run(`grant:${user.id}:${orgId}:${role}`, (key) =>
          grantUserMembership(user.id, { organization_id: orgId, role }, key),
        );
        setUsers((old) => old.map((item) => (item.id === updated.id ? updated : item)));
        granted.push(role);
      } catch (e) {
        const reason = e instanceof Error ? e.message : 'Update failed.';
        setError(
          granted.length
            ? `Granted ${roleList(granted)}, but ${ROLE_LABELS[role]} could not be granted: ${reason}`
            : reason,
        );
        setGrantRoles((old) => ({
          ...old,
          [user.id]: (old[user.id] ?? []).filter((item) => !granted.includes(item)),
        }));
        return;
      }
    }
    setGrantRoles((old) => ({ ...old, [user.id]: [] }));
    setMessage(
      `Granted ${roleList(granted)} ${granted.length === 1 ? 'role' : 'roles'} to ${user.display_name} at ${orgName}.`,
    );
  }

  return (
    <section className="admin-panel" aria-labelledby="admin-users-heading">
      <div className="section-heading">
        <div>
          <h2 id="admin-users-heading">Users &amp; Roles</h2>
          <p className="muted">
            Assign or revoke organization memberships, manage platform admins, and configure
            consent-attested notification emails.
          </p>
        </div>
        <Button variant="secondary" busy={refreshing} onClick={() => void load(true)}>
          Refresh users
        </Button>
      </div>

      {error && <ActionError message={error} dismiss={() => setError('')} />}
      {message && <Notice tone="success">{message}</Notice>}

      <div className="admin-toolbar">
        <div className="filter-pills" role="group" aria-label="Filter users">
          {(
            [
              ['all', `All (${users.length})`],
              ['pending', `Pending access (${users.filter(waitingForRole).length})`],
              [
                'active',
                `Assigned (${users.filter((u) => u.active && (u.memberships ?? []).length > 0).length})`,
              ],
              ['inactive', `Inactive (${users.filter((u) => !u.active).length})`],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={`filter-pill${filter === value ? ' is-active' : ''}`}
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="admin-search">
          <label htmlFor="admin-user-search" className="sr-only">
            Search users
          </label>
          <input
            id="admin-user-search"
            type="search"
            placeholder="Search by name or subject ID…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      </div>

      {loading && !users.length && (
        <p role="status" className="loading-status">
          Loading users…
        </p>
      )}
      {!loading && !filtered.length && (
        <EmptyState title="No matching users">
          Signed-in accounts appear here automatically so you can assign roles without running CLI
          scripts.
        </EmptyState>
      )}

      <div className="card-grid">
        {filtered.map((user) => {
          const isSelf = userId === user.id;
          const memberships = user.memberships ?? [];
          // Roles always go to the organization the person joined or added after signing in.
          const organization = user.organization ?? undefined;
          const selectedOrg = organization?.active ? organization.id : '';
          const heldRoles = new Set(
            memberships.filter((m) => m.organization_id === selectedOrg).map((m) => m.role),
          );
          const pickedRoles = (grantRoles[user.id] ?? []).filter((role) => !heldRoles.has(role));
          return (
            <article className="card admin-card" key={user.id}>
              <div className="card-heading">
                <div className="admin-card-who">
                  <Avatar name={user.display_name} size={36} />
                  <h3>{user.display_name}</h3>
                </div>
                <div className="badge-row">
                  <span
                    className={`status-badge ${user.active ? 'status-delivered' : 'status-cancelled'}`}
                  >
                    {user.active ? 'Active' : 'Inactive'}
                  </span>
                  {user.platform_admin && (
                    <span className="status-badge status-delivered">Platform Admin</span>
                  )}
                  {waitingForRole(user) && (
                    <span className="status-badge status-needs_review">Pending access</span>
                  )}
                </div>
              </div>
              <p className="account-organization">
                <span className="field-label">Organization</span>
                {organization ? (
                  <>
                    <strong>{organization.name}</strong>
                    {organization.needs_review && (
                      <span className="status-badge status-needs_review">New</span>
                    )}
                  </>
                ) : (
                  <span className="muted">
                    {user.platform_admin ? 'Not needed for administrators' : 'Not chosen yet'}
                  </span>
                )}
              </p>
              <p className="muted mono-id">Subject: {user.oidc_subject}</p>

              <div className="membership-section">
                <p className="field-label">Active memberships</p>
                {memberships.length ? (
                  <ul className="membership-list">
                    {memberships.map((m) => (
                      <li key={`${m.organization_id}:${m.role}`}>
                        <span>
                          <strong>{m.organization_name}</strong> · {ROLE_LABELS[m.role]}
                        </span>
                        <Button
                          variant="ghost"
                          tone="danger"
                          disabled={action.busy}
                          onClick={() =>
                            void runUpdate(
                              `revoke:${user.id}:${m.organization_id}:${m.role}:${Date.now()}`,
                              (key) =>
                                revokeUserMembership(
                                  user.id,
                                  { organization_id: m.organization_id, role: m.role },
                                  key,
                                ),
                              `Revoked ${m.role} role for ${user.display_name}.`,
                            )
                          }
                        >
                          Revoke
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">No workspace roles assigned yet.</p>
                )}
              </div>

              {user.active && !user.platform_admin && !organization && (
                <p className="muted inline-grant-form">
                  They haven’t chosen an organization yet. FoodBridge asks them on their dashboard
                  when they sign in; you can grant roles after that.
                </p>
              )}
              {user.active && !user.platform_admin && organization && !organization.active && (
                <div className="inline-grant-form">
                  <p>
                    <strong>{organization.name}</strong> is deactivated. Reactivate it to grant
                    roles.
                  </p>
                  <Link className="fb-button fb-button--secondary" to="/admin?tab=organizations">
                    Open organizations
                  </Link>
                </div>
              )}
              {user.active && !user.platform_admin && selectedOrg && (
                <form
                  className="inline-grant-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!selectedOrg || !pickedRoles.length) return;
                    void grantSelectedRoles(user, selectedOrg, pickedRoles);
                  }}
                >
                  <p className="muted">
                    Roles are granted at <strong>{organization?.name}</strong>.
                    {organization?.needs_review &&
                      ' They added this organization; granting a role marks it as reviewed.'}
                  </p>
                  <fieldset className="role-choices">
                    <legend>Roles</legend>
                    <div className="role-choice-list">
                      {ROLES.map((role) => {
                        const held = heldRoles.has(role);
                        return (
                          <label className="role-choice" key={role}>
                            <input
                              type="checkbox"
                              checked={held || pickedRoles.includes(role)}
                              disabled={held || action.busy}
                              onChange={(event) =>
                                setGrantRoles((old) => {
                                  const current = (old[user.id] ?? []).filter((r) => r !== role);
                                  return {
                                    ...old,
                                    [user.id]: event.target.checked ? [...current, role] : current,
                                  };
                                })
                              }
                            />
                            {ROLE_LABELS[role]}
                            {held && <span className="muted"> · granted</span>}
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                  <Button
                    type="submit"
                    busy={action.busy && pickedRoles.length > 0}
                    disabled={action.busy || !selectedOrg || !pickedRoles.length}
                  >
                    {pickedRoles.length > 1 ? `Grant ${pickedRoles.length} roles` : 'Grant role'}
                  </Button>
                </form>
              )}

              <div className="contact-summary">
                <p className="muted">
                  Notification contact:{' '}
                  {user.notification_contact
                    ? `${user.notification_contact.email} (${user.notification_contact.enabled ? 'enabled' : 'disabled'} · updated ${formatTime(user.notification_contact.updated_at)})`
                    : 'Not configured'}
                </p>
                <div className="actions card-actions">
                  <Button
                    variant="secondary"
                    disabled={action.busy}
                    onClick={() => {
                      if (contactOpen === user.id) {
                        setContactOpen(null);
                      } else {
                        setContactOpen(user.id);
                        setContactEmail(user.notification_contact?.email ?? '');
                        setContactEnabled(user.notification_contact?.enabled ?? true);
                        setContactConsent(false);
                      }
                    }}
                  >
                    {contactOpen === user.id ? 'Close contact form' : 'Configure contact'}
                  </Button>
                  {!isSelf && (
                    <ConfirmAction
                      label={user.platform_admin ? 'Revoke admin' : 'Make platform admin'}
                      disabled={action.busy}
                      danger={user.platform_admin}
                      onConfirm={() =>
                        void runUpdate(
                          `admin:${user.id}:${!user.platform_admin}:${Date.now()}`,
                          (key) =>
                            updateUserStatus(
                              user.id,
                              { active: user.active, platform_admin: !user.platform_admin },
                              key,
                            ),
                          user.platform_admin
                            ? `Removed platform admin from ${user.display_name}.`
                            : `Promoted ${user.display_name} to platform admin.`,
                        )
                      }
                    >
                      {user.platform_admin
                        ? `Remove platform administrator privileges from ${user.display_name}?`
                        : `Allow ${user.display_name} to manage users, roles, organizations, and system health across the platform?`}
                    </ConfirmAction>
                  )}
                  {!isSelf && (
                    <ConfirmAction
                      label={user.active ? 'Deactivate user' : 'Reactivate user'}
                      disabled={action.busy}
                      danger={user.active}
                      onConfirm={() =>
                        void runUpdate(
                          `active:${user.id}:${!user.active}:${Date.now()}`,
                          (key) => updateUserStatus(user.id, { active: !user.active }, key),
                          user.active
                            ? `Deactivated ${user.display_name}.`
                            : `Reactivated ${user.display_name}.`,
                        )
                      }
                    >
                      {user.active
                        ? `Deactivating ${user.display_name} immediately blocks all workspace access.`
                        : `Restore workspace access for ${user.display_name}?`}
                    </ConfirmAction>
                  )}
                </div>

                {contactOpen === user.id && (
                  <form
                    className="sub-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!contactConsent) return;
                      void runUpdate(
                        `contact:${user.id}:${Date.now()}`,
                        (key) =>
                          updateUserContact(
                            user.id,
                            {
                              email: contactEmail.trim(),
                              enabled: contactEnabled,
                              consent_attested: true,
                            },
                            key,
                          ),
                        `Saved notification contact for ${user.display_name}.`,
                      ).then(() => setContactOpen(null));
                    }}
                  >
                    <label htmlFor={`contact-email-${user.id}`}>Verified email address</label>
                    <input
                      id={`contact-email-${user.id}`}
                      type="email"
                      required
                      value={contactEmail}
                      onChange={(event) => setContactEmail(event.target.value)}
                      placeholder="member@organization.org"
                    />
                    <label className="checkbox">
                      <input
                        type="checkbox"
                        checked={contactEnabled}
                        onChange={(event) => setContactEnabled(event.target.checked)}
                      />
                      Enable workflow email notifications for this user
                    </label>
                    <label className="checkbox">
                      <input
                        type="checkbox"
                        required
                        checked={contactConsent}
                        onChange={(event) => setContactConsent(event.target.checked)}
                      />
                      I attest this email address is verified and the user consented to receive
                      FoodBridge alerts.
                    </label>
                    <div className="actions">
                      <Button type="submit" disabled={action.busy || !contactConsent}>
                        Save contact
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
