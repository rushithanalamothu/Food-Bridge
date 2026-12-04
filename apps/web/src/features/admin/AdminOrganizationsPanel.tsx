import { useCallback, useEffect, useState } from 'react';
import {
  createAdminOrganization,
  getAdminOrganizations,
  updateOrganizationStatus,
} from '../../api/admin';
import type { AdminOrganizationRead } from '../../api/generated/workflow';
import { Button } from '../../components/Button';
import {
  ActionError,
  ConfirmAction,
  EmptyState,
  Notice,
  humanize,
} from '../../components/Workspace';
import { getCachedPanel, setCachedPanel, useCommand } from '../../hooks/useWorkspace';

export function AdminOrganizationsPanel() {
  const action = useCommand();
  const cachedOrgs = getCachedPanel<AdminOrganizationRead[]>('admin-orgs');
  const [orgs, setOrgs] = useState<AdminOrganizationRead[]>(cachedOrgs ?? []);
  const [loading, setLoading] = useState(!cachedOrgs);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [timezone, setTimezone] = useState('America/Los_Angeles');
  const [latitude, setLatitude] = useState('37.3352');
  const [longitude, setLongitude] = useState('-121.8811');

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    setError('');
    try {
      const result = await getAdminOrganizations();
      setCachedPanel('admin-orgs', result.items);
      setOrgs(result.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load organizations.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function submitCreate(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    setMessage('');
    const lat = Number.parseFloat(latitude);
    const lng = Number.parseFloat(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      setError('Enter valid numeric latitude and longitude coordinates.');
      return;
    }
    try {
      const created = await action.run(`create-org:${name}:${Date.now()}`, (key) =>
        createAdminOrganization(
          {
            name: name.trim(),
            address: address.trim(),
            timezone: timezone.trim(),
            latitude: lat,
            longitude: lng,
          },
          key,
        ),
      );
      setOrgs((old) => [...old, created].sort((a, b) => a.name.localeCompare(b.name)));
      setMessage(`Created organization "${created.name}".`);
      setName('');
      setAddress('');
      setCreating(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not create organization.');
    }
  }

  return (
    <section className="admin-panel" aria-labelledby="admin-orgs-heading">
      <div className="section-heading">
        <div>
          <h2 id="admin-orgs-heading">Organizations</h2>
          <p className="muted">
            Create partner kitchens, shelters, or fleet hubs and inspect active memberships and
            receiving profiles.
          </p>
        </div>
        <div className="actions">
          <Button onClick={() => setCreating((open) => !open)}>
            {creating ? 'Cancel new organization' : 'Add organization'}
          </Button>
          <Button variant="secondary" busy={refreshing} onClick={() => void load(true)}>
            Refresh organizations
          </Button>
        </div>
      </div>

      {error && <ActionError message={error} dismiss={() => setError('')} />}
      {message && <Notice tone="success">{message}</Notice>}

      {creating && (
        <form className="card admin-create-form" onSubmit={(e) => void submitCreate(e)}>
          <h3>Register organization</h3>
          <div className="detail-grid">
            <div>
              <label htmlFor="org-name">Organization name</label>
              <input
                id="org-name"
                required
                minLength={2}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="San Jose Community Kitchen"
              />
            </div>
            <div>
              <label htmlFor="org-tz">IANA timezone</label>
              <input
                id="org-tz"
                required
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                placeholder="America/Los_Angeles"
              />
            </div>
          </div>
          <label htmlFor="org-address">Street address</label>
          <input
            id="org-address"
            required
            minLength={3}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="1 Washington Sq, San Jose, CA 95192"
          />
          <div className="detail-grid">
            <div>
              <label htmlFor="org-lat">Latitude</label>
              <input
                id="org-lat"
                type="number"
                step="any"
                min={-90}
                max={90}
                required
                value={latitude}
                onChange={(e) => setLatitude(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="org-lng">Longitude</label>
              <input
                id="org-lng"
                type="number"
                step="any"
                min={-180}
                max={180}
                required
                value={longitude}
                onChange={(e) => setLongitude(e.target.value)}
              />
            </div>
          </div>
          <div className="actions form-actions">
            <Button type="submit" busy={action.busy}>
              Create organization
            </Button>
            <Button type="button" variant="secondary" onClick={() => setCreating(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {loading && !orgs.length && (
        <p role="status" className="loading-status">
          Loading organizations…
        </p>
      )}
      {!loading && !orgs.length && (
        <EmptyState title="No organizations registered">
          Add an organization to begin assigning donor, receiver, driver, and operator memberships.
        </EmptyState>
      )}

      <div className="card-grid">
        {orgs.map((org) => {
          return (
            <article className="card admin-card" key={org.id}>
              <div className="card-heading">
                <h3>{org.name}</h3>
                <div className="badge-row">
                  <span
                    className={`status-badge ${org.active ? 'status-delivered' : 'status-cancelled'}`}
                  >
                    {org.active ? 'Active' : 'Inactive'}
                  </span>
                  {org.needs_review && (
                    <span className="status-badge status-needs_review">New</span>
                  )}
                  {org.has_recipient_profile && (
                    <span className="status-badge">
                      {org.recipient_verified ? 'Verified receiver' : 'Receiver profile'}
                    </span>
                  )}
                </div>
              </div>
              {org.needs_review && (
                <p className="muted">
                  Added by {org.registered_by_display_name ?? 'a member'}. Granting a role here
                  marks it as reviewed.
                </p>
              )}
              <p>{org.address}</p>
              <p className="muted">
                {org.timezone} · {org.latitude.toFixed(4)}, {org.longitude.toFixed(4)}
              </p>
              <dl className="detail-grid compact-grid">
                <div>
                  <dt>Members</dt>
                  <dd>{org.member_count}</dd>
                </div>
                <div>
                  <dt>Donations posted</dt>
                  <dd>{org.donation_count}</dd>
                </div>
                <div>
                  <dt>Drivers</dt>
                  <dd>{org.driver_count}</dd>
                </div>
                <div>
                  <dt>Roles</dt>
                  <dd>
                    {(org.roles_present ?? []).length
                      ? (org.roles_present ?? []).map((r) => humanize(r)).join(', ')
                      : 'None'}
                  </dd>
                </div>
              </dl>
              <div className="actions card-actions">
                <ConfirmAction
                  label={org.active ? 'Deactivate organization' : 'Reactivate organization'}
                  disabled={action.busy}
                  danger={org.active}
                  onConfirm={() => {
                    setError('');
                    setMessage('');
                    void action
                      .run(`org-status:${org.id}:${!org.active}:${Date.now()}`, (key) =>
                        updateOrganizationStatus(org.id, { active: !org.active }, key),
                      )
                      .then((updated) => {
                        setOrgs((old) =>
                          old.map((item) => (item.id === updated.id ? updated : item)),
                        );
                        setMessage(
                          updated.active
                            ? `Reactivated "${updated.name}".`
                            : `Deactivated "${updated.name}".`,
                        );
                      })
                      .catch((e) =>
                        setError(e instanceof Error ? e.message : 'Status update failed.'),
                      );
                  }}
                >
                  {org.active
                    ? `Deactivating "${org.name}" hides its memberships until reactivated.`
                    : `Reactivate "${org.name}" and restore member access?`}
                </ConfirmAction>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
