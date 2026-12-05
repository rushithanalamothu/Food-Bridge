import { Button } from '../../components/Button';
import { useEffect, useState } from 'react';
import type {
  ReceivingProfileRead,
  ReceivingProfileUpdate,
  Storage,
  Category,
} from '../../api/generated/workflow';
import { saveReceivingProfile } from '../../api/workflow';
import { useCommand } from '../../hooks/useWorkspace';
import { locationInput, locationInstant } from '../../api/time';
import { Notice, formatTime, humanize } from '../../components/Workspace';
import { FoodTile } from '../../components/WorkspaceIcon';
import { Check, Clock, MapPin, Package, Snowflake, ThermometerSnowflake } from 'lucide-react';

/** Storage type icon shared by the receiver's capacity numbers and preferences. */
export function StorageIcon({ storage, size = 16 }: { storage: string; size?: number }) {
  const Icon =
    storage === 'chilled' ? Snowflake : storage === 'frozen' ? ThermometerSnowflake : Package;
  return <Icon size={size} aria-hidden="true" />;
}

const categories: Category[] = ['prepared_meals', 'produce', 'bakery', 'dairy', 'pantry', 'other'];
const storageTypes: Storage[] = ['ambient', 'chilled', 'frozen'];
export function ReceivingProfile({
  value,
  refresh,
  onSaved,
}: {
  value: ReceivingProfileRead;
  refresh: () => Promise<void>;
  onSaved: () => void;
}) {
  const action = useCommand();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  // Live updates never replace an in-progress form. Its expected versions protect the save.
  const [baseline, setBaseline] = useState(value);
  useEffect(() => {
    if (!editing) setBaseline(value);
  }, [value, editing]);
  const profile = baseline.profile;
  const zone = profile.location.timezone ?? 'America/Los_Angeles';
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setMessage('');
    const data = new FormData(event.currentTarget);
    const text = (key: string) => String(data.get(key) ?? '').trim();
    try {
      const accepted = data.getAll('storage') as [Storage, ...Storage[]];
      const selectedCategories = data.getAll('category') as [Category, ...Category[]];
      if (!accepted.length || !selectedCategories.length)
        throw new Error('Choose at least one category and storage type.');
      const capacities = Object.fromEntries(
        accepted.map((storage) => [storage, Number(text(storage))]),
      );
      const body: ReceivingProfileUpdate = {
        expected_version: profile.version,
        expected_capacity_versions: baseline.capacity_versions,
        profile: {
          ...profile,
          accepted_categories: selectedCategories,
          accepted_storage: accepted,
          available_capacity_kg_by_storage: capacities,
          rejected_allergens: text('allergens')
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean),
          required_dietary_tags: text('diet')
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean),
          receiving_window: {
            start: locationInstant(text('start'), zone),
            end: locationInstant(text('end'), zone),
          },
          location: { ...profile.location, address: text('address') },
        },
        reported_free_kg_by_storage: capacities,
      };
      if (!accepted.length || !body.profile.accepted_categories.length)
        throw new Error('Choose at least one category and storage type.');
      await action.run(JSON.stringify(body), (key) => saveReceivingProfile(body, key));
      onSaved();
      setEditing(false);
      setMessage('Receiving preferences saved.');
      await refresh();
    } catch (e) {
      setError((e as Error).message);
      await refresh();
    }
  }
  return (
    <section className="card receiving-profile" aria-labelledby="receiving-profile-title">
      <div className="profile-heading">
        <div>
          <p className="kicker">What we accept</p>
          <h2 id="receiving-profile-title">Receiving preferences</h2>
        </div>
        {!editing && (
          <Button
            variant="secondary"
            onClick={() => {
              setBaseline(value);
              setEditing(true);
              setMessage('');
            }}
          >
            Edit preferences
          </Button>
        )}
      </div>
      {message && <Notice tone="success">{message}</Notice>}
      {error && (
        <Notice error>
          {error}{' '}
          <Button
            variant="ghost"
            onClick={() => {
              setBaseline(value);
              setError('');
            }}
          >
            Reload current preferences
          </Button>
        </Notice>
      )}
      {editing && value.profile.version !== profile.version && (
        <Notice>
          Preferences changed while you were editing. Reload current preferences before saving.
        </Notice>
      )}
      {!editing ? (
        <>
          <p className="profile-address">
            <MapPin size={15} aria-hidden="true" />
            Receiving at {value.profile.location.address}
          </p>
          <h3 className="profile-subheading">Food we can take</h3>
          <ul className="category-tiles">
            {categories.map((category) => {
              const accepted = value.profile.accepted_categories.includes(category);
              return (
                <li key={category} className={accepted ? 'is-on' : 'is-off'}>
                  <FoodTile category={category} />
                  <span>{humanize(category)}</span>
                  {accepted && <Check size={15} className="category-check" aria-hidden="true" />}
                  <span className="sr-only">{accepted ? 'Accepted' : 'Not accepted'}</span>
                </li>
              );
            })}
          </ul>
          <h3 className="profile-subheading">Storage space right now</h3>
          <dl className="storage-rows">
            {Object.entries(value.profile.available_capacity_kg_by_storage).map(
              ([storage, capacity]) => (
                <div key={storage}>
                  <dt>
                    <StorageIcon storage={storage} />
                    {humanize(storage)} available
                  </dt>
                  <dd>{capacity} kg</dd>
                </div>
              ),
            )}
          </dl>
          <h3 className="profile-subheading">We can’t accept</h3>
          <ul className="chip-row">
            {value.profile.rejected_allergens.length ? (
              value.profile.rejected_allergens.map((allergen) => (
                <li key={allergen} className="pill pill--danger">
                  {allergen}
                </li>
              ))
            ) : (
              <li className="pill">No allergen limits</li>
            )}
            {value.profile.required_dietary_tags?.map((tag) => (
              <li key={tag} className="pill pill--info">
                Must be {tag}
              </li>
            ))}
          </ul>
          <p className="profile-hours muted">
            <Clock size={15} aria-hidden="true" />
            Receiving {formatTime(value.profile.receiving_window.start, zone)} –{' '}
            {formatTime(value.profile.receiving_window.end, zone)} · {zone}
          </p>
        </>
      ) : (
        <form
          className="profile-form"
          onSubmit={(event) => void submit(event)}
          key={`${profile.version}:${JSON.stringify(baseline.capacity_versions)}`}
        >
          <fieldset>
            <legend>Accepted food categories</legend>
            <div className="category-options">
              {categories.map((category) => (
                <label className="category-option" key={category}>
                  <input
                    type="checkbox"
                    name="category"
                    value={category}
                    defaultChecked={profile.accepted_categories.includes(category)}
                  />
                  <FoodTile category={category} />
                  {humanize(category)}
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset>
            <legend>Storage and capacity</legend>
            <p className="muted">
              Report free storage before outstanding inbound reservations. Committed food is
              subtracted automatically. Values cannot fall below committed inbound weight.
            </p>
            {storageTypes.map((storage) => (
              <div className="storage-option" key={storage}>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    name="storage"
                    value={storage}
                    defaultChecked={profile.accepted_storage.includes(storage)}
                  />
                  <StorageIcon storage={storage} />
                  Accept {storage} food
                </label>
                <label htmlFor={`capacity-${storage}`}>{humanize(storage)} free storage (kg)</label>
                <input
                  id={`capacity-${storage}`}
                  name={storage}
                  type="number"
                  min="0"
                  step="0.001"
                  defaultValue={baseline.reported_free_kg_by_storage[storage] ?? 0}
                />
                <p className="muted">
                  Committed inbound: {value.committed_inbound_kg_by_storage[storage] ?? 0} kg
                </p>
              </div>
            ))}
          </fieldset>
          <label htmlFor="receiving-address">Delivery instructions / receiving address</label>
          <textarea
            id="receiving-address"
            name="address"
            defaultValue={profile.location.address}
            maxLength={500}
            readOnly
            required
          />
          <label htmlFor="rejected-allergens">Rejected allergens (comma separated)</label>
          <input
            id="rejected-allergens"
            name="allergens"
            defaultValue={profile.rejected_allergens.join(', ')}
          />
          <label htmlFor="required-diet">Required dietary tags (comma separated)</label>
          <input
            id="required-diet"
            name="diet"
            defaultValue={profile.required_dietary_tags?.join(', ')}
          />
          <p className="muted">
            Receiving times use {zone}. Location coordinates and timezone changes require
            coordinator verification.
          </p>
          <label htmlFor="receiving-start">Receiving starts</label>
          <input
            id="receiving-start"
            name="start"
            type="datetime-local"
            defaultValue={locationInput(profile.receiving_window.start, zone)}
            required
          />
          <label htmlFor="receiving-end">Receiving ends</label>
          <input
            id="receiving-end"
            name="end"
            type="datetime-local"
            defaultValue={locationInput(profile.receiving_window.end, zone)}
            required
          />
          <div className="actions form-actions">
            <Button type="submit" busy={action.busy}>
              Save preferences
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={action.busy}
              onClick={() => {
                setEditing(false);
                setError('');
              }}
            >
              Cancel editing
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
