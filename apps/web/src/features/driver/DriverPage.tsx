import { WorkflowProgress } from '../../components/WorkflowProgress';
import { Button } from '../../components/Button';
import { useEffect, useRef, useState } from 'react';
import { getPickups, pickupCommand } from '../../api/workflow';
import type { PickupRead } from '../../api/generated/workflow';
import { DonationTimeline } from '../../components/DonationTimeline';
import { DriverOrigin } from './DriverOrigin';
import { RouteMap, type MapPoint } from '../../components/RouteMap';
import { FoodTile } from '../../components/WorkspaceIcon';
import { CircleCheck, Clock, Info, PackageCheck, Truck } from 'lucide-react';
import './driver.css';
import { useWorkspace, useCommand } from '../../hooks/useWorkspace';
import {
  WorkspaceHeader,
  ActionError,
  Notice,
  EmptyState,
  Stats,
  StatusBadge,
  formatTime,
  ConfirmAction,
  humanize,
  useNow,
} from '../../components/Workspace';

export function DriverPage() {
  const view = useWorkspace('driver', getPickups);
  const latestSnapshot = useRef(view.data);
  latestSnapshot.current = view.data;
  const action = useCommand();
  const now = useNow();
  const [message, setMessage] = useState('');
  const [history, setHistory] = useState<string>();
  const [extra, setExtra] = useState<PickupRead[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>();
  const [paging, setPaging] = useState(false);
  useEffect(() => {
    setExtra([]);
    setCursor(undefined);
  }, [view.data]);
  const pickups = [
    ...(view.data?.items ?? []),
    ...extra.filter((p) => !view.data?.items.some((first) => first.id === p.id)),
  ];
  async function act(pickup: PickupRead, verb: string, details = {}) {
    view.setError('');
    setMessage('');
    const body = { expected_version: pickup.version, ...details };
    try {
      await action.run(`${pickup.id}:${verb}:${JSON.stringify(body)}`, (key) =>
        pickupCommand(pickup.id, verb, body, key),
      );
      setMessage('Your update is confirmed.');
      setExtra([]);
      setCursor(undefined);
      await view.refresh();
    } catch (e) {
      await view.refresh();
      view.setError((e as Error).message);
    }
  }
  return (
    <section>
      <WorkspaceHeader
        eyebrow="Driver workspace"
        title="Every pickup makes a difference."
        {...view}
      >
        <p>Accept a task, check handling details, and confirm each handoff.</p>
      </WorkspaceHeader>
      {action.busy && (
        <p className="pending-feedback" role="status">
          <span className="button-spinner" aria-hidden="true" />
          Saving your request…
        </p>
      )}
      {view.error && <ActionError message={view.error} dismiss={() => view.setError('')} />}
      {message && <Notice tone="success">{message}</Notice>}
      <Stats
        items={[
          {
            label: 'Awaiting your response',
            value: pickups.filter((p) => p.status === 'assigned').length,
            icon: <Clock size={15} aria-hidden="true" />,
          },
          {
            label: 'Active on this page',
            value: pickups.filter((p) => ['accepted', 'collected'].includes(p.status)).length,
            icon: <Truck size={15} aria-hidden="true" />,
          },
          {
            label: 'Delivered on this page',
            value: pickups.filter((p) => p.status === 'delivered').length,
            icon: <PackageCheck size={15} aria-hidden="true" />,
          },
        ]}
      />
      <DriverOrigin />
      <div className="section-heading">
        <h2>Your assignments</h2>
        <span className="muted">Pickup-location times</span>
      </div>
      {view.loading && !view.data && (
        <p role="status" className="loading-status">
          Loading assignments…
        </p>
      )}
      {view.data && !pickups.length && (
        <EmptyState title="You’re all caught up">
          New assignments will appear here automatically. Availability changes are managed by your
          coordinator.
        </EmptyState>
      )}
      <div className="run-list">
        {pickups.map((pickup) => {
          const food = pickup.donation;
          const timezone = food.pickup_location.timezone;
          const expired =
            Math.min(
              Date.parse(pickup.end),
              Date.parse(food.pickup_window.end),
              Date.parse(food.safe_use_by),
            ) <= now;
          const points: MapPoint[] = [
            {
              id: 'pickup',
              kind: 'pickup',
              label: 'Pickup',
              latitude: food.pickup_location.latitude,
              longitude: food.pickup_location.longitude,
              pulse: ['assigned', 'accepted'].includes(pickup.status),
            },
          ];
          if (pickup.destination)
            points.push({
              id: 'dropoff',
              kind: 'dropoff',
              label: 'Drop-off',
              latitude: pickup.destination.latitude,
              longitude: pickup.destination.longitude,
              pulse: pickup.status === 'collected',
            });
          return (
            <article className={`run-card is-${pickup.status}`} key={pickup.id}>
              <div className="run-body">
                <div className="run-head">
                  <FoodTile category={food.category} />
                  <div>
                    <span className="eyebrow">Pickup {pickup.id.slice(0, 8)}</span>
                    <h3>{food.food_name}</h3>
                    <p>
                      {food.quantity_kg} kg · {humanize(food.storage)} ·{' '}
                      {food.packaging_type
                        ? humanize(food.packaging_type)
                        : 'Packaging unspecified'}
                    </p>
                  </div>
                  <StatusBadge status={pickup.status} />
                </div>
                {['assigned', 'accepted', 'collected', 'delivered'].includes(pickup.status) && (
                  <WorkflowProgress
                    steps={['Accept', 'Pick up', 'Deliver']}
                    current={
                      pickup.status === 'assigned' ? 0 : pickup.status === 'accepted' ? 1 : 2
                    }
                    complete={pickup.status === 'delivered'}
                    label={`Delivery progress for ${food.food_name}`}
                  />
                )}
                <ol className="run-stops">
                  <li>
                    <span className="stop-marker" aria-hidden="true">
                      1
                    </span>
                    <div>
                      <strong>Pickup location</strong>
                      <p className="address">{food.pickup_location.address}</p>
                      <p className="muted">
                        {formatTime(food.pickup_window.start, timezone)} –{' '}
                        {formatTime(food.pickup_window.end, timezone)}
                      </p>
                    </div>
                  </li>
                  {pickup.destination && (
                    <li>
                      <span className="stop-marker is-dropoff" aria-hidden="true">
                        2
                      </span>
                      <div>
                        <strong>Deliver to {pickup.recipient_name}</strong>
                        <p className="address">{pickup.destination.address}</p>
                        <a
                          href={
                            'https://www.openstreetmap.org/?mlat=' +
                            pickup.destination.latitude +
                            '&mlon=' +
                            pickup.destination.longitude +
                            '#map=16/' +
                            pickup.destination.latitude +
                            '/' +
                            pickup.destination.longitude
                          }
                          target="_blank"
                          rel="noreferrer"
                        >
                          View delivery location on map
                        </a>
                      </div>
                    </li>
                  )}
                </ol>
                <dl className="detail-grid">
                  <div>
                    <dt>Safe use by</dt>
                    <dd>{formatTime(food.safe_use_by, timezone)}</dd>
                  </div>
                  <div>
                    <dt>Allergens</dt>
                    <dd>{food.allergens.join(', ') || 'None declared'}</dd>
                  </div>
                  <div>
                    <dt>Time zone</dt>
                    <dd>{timezone}</dd>
                  </div>
                </dl>
                <div className="notebox">
                  <Info size={16} aria-hidden="true" />
                  <p>
                    <strong>Handling notes:</strong> {food.handling_notes || 'No additional notes.'}
                  </p>
                </div>
                {expired && ['assigned', 'accepted'].includes(pickup.status) && (
                  <Notice tone="warning">
                    This assignment’s pickup window has elapsed. Refresh for reassignment or expiry
                    status.
                  </Notice>
                )}
                {pickup.status === 'assigned' && (
                  <div className="actions run-actions">
                    <Button
                      disabled={action.busy || expired}
                      onClick={() => void act(pickup, 'accept')}
                    >
                      Accept assignment
                    </Button>
                    <ConfirmAction
                      label="Decline assignment"
                      danger
                      disabled={action.busy || expired}
                      onConfirm={() => void act(pickup, 'decline')}
                    >
                      Another driver will be considered while the receiver’s reservation is retained
                      where feasible.
                    </ConfirmAction>
                  </div>
                )}
                {pickup.status === 'accepted' && (
                  <>
                    <form
                      className="pickup-check"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const values = new FormData(event.currentTarget);
                        void act(pickup, 'confirm-pickup', {
                          observed_quantity_kg: Number(values.get('quantity')),
                          handling_confirmed: true,
                        });
                      }}
                    >
                      <h4>Check before you leave</h4>
                      <label className="checkbox confirmation">
                        <input type="checkbox" required />I checked storage, allergens and handling
                        instructions.
                      </label>
                      <label htmlFor={`quantity-${pickup.id}`}>Observed weight (kg)</label>
                      <input
                        id={`quantity-${pickup.id}`}
                        name="quantity"
                        type="number"
                        min="0.001"
                        step="0.001"
                        defaultValue={food.quantity_kg}
                        required
                      />
                      <p className="muted">
                        Posted as {food.quantity_kg} kg. If the weight differs, contact your
                        coordinator before collection.
                      </p>
                      <div className="actions form-actions">
                        <Button
                          type="submit"
                          disabled={
                            action.busy || expired || now < Date.parse(food.pickup_window.start)
                          }
                        >
                          Confirm pickup
                        </Button>
                      </div>
                    </form>
                    <div className="actions card-actions">
                      <ConfirmAction
                        label="Decline assignment"
                        danger
                        disabled={action.busy || expired}
                        onConfirm={() => void act(pickup, 'decline')}
                      >
                        Release this assignment for another driver before collecting food. The
                        receiver keeps its reservation where feasible.
                      </ConfirmAction>
                    </div>
                  </>
                )}
                {pickup.status === 'collected' && (
                  <div className="actions run-actions">
                    <ConfirmAction
                      label="Confirm delivery"
                      disabled={action.busy || now >= Date.parse(food.safe_use_by)}
                      onConfirm={() =>
                        void act(pickup, 'confirm-delivery', { delivery_confirmed: true })
                      }
                    >
                      Confirm the full donation has reached the receiver and the handoff is
                      complete.
                    </ConfirmAction>
                  </div>
                )}
                {pickup.status === 'collected' && now >= Date.parse(food.safe_use_by) && (
                  <Notice error>
                    The safe-use deadline has passed. Contact your coordinator for a handling
                    exception.
                  </Notice>
                )}
                {pickup.status === 'delivered' && (
                  <p className="run-complete">
                    <CircleCheck size={20} aria-hidden="true" />
                    Handoff complete. Thank you for this run.
                  </p>
                )}
                <div className="actions card-actions">
                  <Button variant="ghost" onClick={() => setHistory(food.id)}>
                    View donation history
                  </Button>
                </div>
              </div>
              <div className="run-map">
                <RouteMap
                  points={points}
                  routes={
                    pickup.destination
                      ? [
                          {
                            from: 'pickup',
                            to: 'dropoff',
                            dashed: !['collected', 'delivered'].includes(pickup.status),
                          },
                        ]
                      : []
                  }
                  height={300}
                  label={`Route for ${food.food_name}: pickup${pickup.destination ? ' then drop-off' : ''}`}
                />
              </div>
            </article>
          );
        })}
      </div>
      {(cursor === undefined ? view.data?.next_cursor : cursor) && (
        <div className="load-more">
          <Button
            variant="secondary"
            busy={paging}
            onClick={async () => {
              setPaging(true);
              view.setError('');
              const requestedSnapshot = view.data;
              try {
                const page = await getPickups(
                  cursor === undefined ? view.data?.next_cursor : cursor,
                );
                if (latestSnapshot.current !== requestedSnapshot) return;
                setExtra((old) => [...old, ...page.items]);
                setCursor(page.next_cursor ?? null);
              } catch (e) {
                if (latestSnapshot.current === requestedSnapshot)
                  view.setError((e as Error).message);
              } finally {
                setPaging(false);
              }
            }}
          >
            Load older assignments
          </Button>
        </div>
      )}
      {history && (
        <DonationTimeline
          role="driver"
          id={history}
          version={view.snapshotVersion}
          onClose={() => setHistory(undefined)}
        />
      )}
    </section>
  );
}
