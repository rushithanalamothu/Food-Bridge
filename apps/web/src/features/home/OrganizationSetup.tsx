import { useEffect, useState } from 'react';
import { getOrganizationChoices, setAccountOrganization } from '../../api/account';
import type { AccountOrganizationUpdate, OrganizationChoice } from '../../api/generated/workflow';
import { IntakeApiError } from '../../api/intake';
import { Button } from '../../components/Button';
import { ActionError } from '../../components/Workspace';
import { useCommand } from '../../hooks/useWorkspace';
import { Plus, Search, ShieldCheck } from 'lucide-react';
import { RouteMap } from '../../components/RouteMap';

const sameName = (a: string, b: string) =>
  a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();
const browserTimezone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Los_Angeles';
  } catch {
    return 'America/Los_Angeles';
  }
};

/**
 * Tells FoodBridge which organization a signed-in person is with: join one that exists, or add a
 * new one. Choosing grants no workspace role; a FoodBridge administrator assigns roles there.
 */
export function OrganizationSetup({
  currentId,
  onSaved,
  onCancel,
}: {
  currentId?: string;
  onSaved: () => void;
  onCancel?: () => void;
}) {
  const action = useCommand();
  const [choices, setChoices] = useState<OrganizationChoice[]>();
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'join' | 'new'>('join');
  const [selected, setSelected] = useState(currentId ?? '');
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [timezone, setTimezone] = useState(browserTimezone);
  const [locating, setLocating] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError('');
    getOrganizationChoices(controller.signal)
      .then((list) => {
        setChoices(list.items);
        if (!list.items.length) setMode('new');
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setLoadError(e instanceof Error ? e.message : 'Could not load organizations.');
      });
    return () => controller.abort();
  }, [reload]);

  function fillCurrentLocation() {
    setError('');
    if (!navigator.geolocation) {
      setError('This browser cannot share a location. Enter the coordinates instead.');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLatitude(position.coords.latitude.toFixed(6));
        setLongitude(position.coords.longitude.toFixed(6));
        setLocating(false);
      },
      () => {
        setError('Location was not shared. Enter the coordinates instead.');
        setLocating(false);
      },
      { enableHighAccuracy: false, timeout: 10000 },
    );
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    let body: AccountOrganizationUpdate;
    if (mode === 'join') {
      if (!selected) return;
      body = { organization_id: selected };
    } else {
      const lat = Number.parseFloat(latitude);
      const lng = Number.parseFloat(longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        setError('Add the organization’s location: use your current location or enter it.');
        return;
      }
      body = {
        new_organization: {
          name: name.trim(),
          address: address.trim(),
          timezone: timezone.trim(),
          latitude: lat,
          longitude: lng,
        },
      };
    }
    try {
      await action.run(`account-organization:${JSON.stringify(body)}`, (key) =>
        setAccountOrganization(body, key),
      );
      onSaved();
    } catch (e) {
      if (e instanceof IntakeApiError && e.code === 'organization_exists') {
        // Someone already added it: switch to joining it instead of creating a duplicate.
        const match = choices?.find((choice) => sameName(choice.name, name));
        setMode('join');
        if (match) setSelected(match.id);
        else setReload((value) => value + 1);
        setError(`${name.trim()} is already on FoodBridge. Choose it from the list to join it.`);
        return;
      }
      setError(e instanceof Error ? e.message : 'Could not save your organization.');
    }
  }

  return (
    <section className="card organization-setup" aria-labelledby="organization-setup-title">
      <p className="eyebrow">Your organization</p>
      <h2 id="organization-setup-title">Which organization are you with?</h2>
      <p className="muted">
        A FoodBridge administrator assigns your workspace roles at this organization.
      </p>
      {loadError && (
        <ActionError message={loadError} dismiss={() => setReload((value) => value + 1)} />
      )}
      {error && <ActionError message={error} dismiss={() => setError('')} />}
      <form onSubmit={submit}>
        <fieldset className="organization-mode">
          <legend className="sr-only">How do you want to continue?</legend>
          <label
            className={`mode-option${mode === 'join' ? ' is-selected' : ''}${!choices?.length ? ' is-disabled' : ''}`}
          >
            <input
              type="radio"
              name="organization-mode"
              checked={mode === 'join'}
              disabled={!choices?.length}
              onChange={() => setMode('join')}
            />
            <span className="mode-icon" aria-hidden="true">
              <Search size={18} />
            </span>
            <span>
              <strong>Join an existing organization</strong>
              <small>It’s already on FoodBridge</small>
            </span>
          </label>
          <label className={`mode-option${mode === 'new' ? ' is-selected' : ''}`}>
            <input
              type="radio"
              name="organization-mode"
              checked={mode === 'new'}
              onChange={() => setMode('new')}
            />
            <span className="mode-icon" aria-hidden="true">
              <Plus size={18} />
            </span>
            <span>
              <strong>Add a new organization</strong>
              <small>It isn’t listed yet</small>
            </span>
          </label>
        </fieldset>

        {mode === 'join' ? (
          <div className="organization-join">
            <label htmlFor="organization-choice">Organization</label>
            <select
              id="organization-choice"
              required
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
            >
              <option value="">{choices ? 'Choose your organization' : 'Loading…'}</option>
              {(choices ?? []).map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.name}
                </option>
              ))}
            </select>
            <p className="muted field-hint">Not listed? Choose “Add a new organization”.</p>
          </div>
        ) : (
          <div className="organization-new">
            <div className="organization-row-2">
              <div>
                <label htmlFor="new-organization-name">Organization name</label>
                <input
                  id="new-organization-name"
                  required
                  minLength={2}
                  maxLength={200}
                  autoComplete="organization"
                  placeholder="e.g. San Jose Community Kitchen"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div>
                <label htmlFor="new-organization-address">Street address</label>
                <input
                  id="new-organization-address"
                  required
                  minLength={3}
                  maxLength={500}
                  autoComplete="street-address"
                  placeholder="1 Washington Sq, San Jose, CA"
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                />
              </div>
            </div>
            <div className="organization-location-bar">
              <p className="organization-location-label">Location for pickups and matching</p>
              <Button
                variant="secondary"
                busy={locating}
                disabled={locating}
                onClick={fillCurrentLocation}
              >
                Use my current location
              </Button>
            </div>
            <div className="organization-row-3">
              <div>
                <label htmlFor="new-organization-latitude">Latitude</label>
                <input
                  id="new-organization-latitude"
                  required
                  inputMode="decimal"
                  placeholder="37.3352"
                  value={latitude}
                  onChange={(event) => setLatitude(event.target.value)}
                />
              </div>
              <div>
                <label htmlFor="new-organization-longitude">Longitude</label>
                <input
                  id="new-organization-longitude"
                  required
                  inputMode="decimal"
                  placeholder="-121.8811"
                  value={longitude}
                  onChange={(event) => setLongitude(event.target.value)}
                />
              </div>
              <div>
                <label htmlFor="new-organization-timezone">Time zone</label>
                <input
                  id="new-organization-timezone"
                  required
                  value={timezone}
                  onChange={(event) => setTimezone(event.target.value)}
                />
              </div>
            </div>
            {Number.isFinite(Number.parseFloat(latitude)) &&
              Number.isFinite(Number.parseFloat(longitude)) && (
                <div className="organization-map">
                  <RouteMap
                    height={200}
                    label={`Location preview for ${name.trim() || 'the new organization'}`}
                    points={[
                      {
                        id: 'organization',
                        latitude: Number.parseFloat(latitude),
                        longitude: Number.parseFloat(longitude),
                        kind: 'pickup',
                        label: name.trim() || 'New organization',
                        pulse: true,
                      },
                    ]}
                  />
                </div>
              )}
            <p className="organization-note">
              <ShieldCheck size={16} aria-hidden="true" />
              New organizations are reviewed by an administrator before anyone gets access.
            </p>
          </div>
        )}

        <div className="actions organization-submit-row">
          <Button type="submit" busy={action.busy} disabled={action.busy}>
            {mode === 'join' ? 'Join organization' : 'Add organization'}
          </Button>
          {onCancel && (
            <Button variant="ghost" onClick={onCancel} disabled={action.busy}>
              Cancel
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}
