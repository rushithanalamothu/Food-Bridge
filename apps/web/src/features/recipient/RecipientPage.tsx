import { Button } from '../../components/Button';
import { useEffect, useRef, useState } from 'react';
import {
  BellRing,
  CalendarClock,
  Clock,
  MapPin,
  Sparkles,
  TriangleAlert,
  Truck,
} from 'lucide-react';
import { IntakeApiError } from '../../api/intake';
import {
  getOffers,
  getReservations,
  getReceivingProfile,
  reserve,
  declineOffer,
  releaseReservation,
} from '../../api/workflow';
import type { OfferRead, ReservationDetail } from '../../api/generated/workflow';
import { useWorkspace, useCommand } from '../../hooks/useWorkspace';
import {
  WorkspaceHeader,
  ActionError,
  Notice,
  EmptyState,
  Stats,
  StatusBadge,
  formatTime,
  useNow,
  ConfirmAction,
  humanize,
} from '../../components/Workspace';
import { DonationTimeline } from '../../components/DonationTimeline';
import { CountdownRing } from '../../components/Delivery';
import { FoodTile } from '../../components/WorkspaceIcon';
import { ReceivingProfile, StorageIcon } from './ReceivingProfile';
import './recipient.css';
const load = async () => {
  const [offers, reservations, profile] = await Promise.all([
    getOffers(),
    getReservations(),
    getReceivingProfile(),
  ]);
  return { offers, reservations, profile };
};
export function RecipientPage() {
  const view = useWorkspace('recipient', load);
  const latestSnapshot = useRef(view.data);
  latestSnapshot.current = view.data;
  const action = useCommand();
  const now = useNow();
  const [extra, setExtra] = useState<OfferRead[]>([]);
  const [holds, setHolds] = useState<ReservationDetail[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>();
  const [holdCursor, setHoldCursor] = useState<string | null | undefined>();
  const [paging, setPaging] = useState(false);
  const [message, setMessage] = useState('');
  const [history, setHistory] = useState<string>();
  const [invalidOffers, setInvalidOffers] = useState<Set<string>>(() => new Set());
  const previousProfile = useRef<{ version: number; offerIds: string[] } | undefined>(undefined);
  useEffect(() => {
    setExtra([]);
    setHolds([]);
    setCursor(undefined);
    setHoldCursor(undefined);
  }, [view.data]);
  const offers = [
    ...(view.data?.offers.items ?? []),
    ...extra.filter(
      (item) =>
        !view.data?.offers.items.some(
          (first) => first.recommendation.id === item.recommendation.id,
        ),
    ),
  ];
  // Older gateways lack server-side validity. Keep the legacy observation guard
  // only for those offers; independently loaded profile/offer snapshots may differ
  // briefly, so an explicit server flag must not poison a fresh replacement ID.
  useEffect(() => {
    if (!view.data) return;
    const version = view.data.profile.profile.version;
    const previous = previousProfile.current;
    if (previous && previous.version !== version) {
      setInvalidOffers((old) => new Set([...old, ...previous.offerIds]));
    }
    previousProfile.current = {
      version,
      offerIds: offers
        .filter((offer) => offer.status === 'offered' && offer.requires_revalidation === undefined)
        .map((offer) => offer.recommendation.id),
    };
  }, [view.data, extra]);

  function invalidateCurrentOffers() {
    setInvalidOffers(
      (old) =>
        new Set([
          ...old,
          ...offers
            .filter((offer) => offer.status === 'offered')
            .map((offer) => offer.recommendation.id),
        ]),
    );
  }

  const reservations = [
    ...(view.data?.reservations.items ?? []),
    ...holds.filter(
      (item) =>
        !view.data?.reservations.items.some(
          (first) => first.reservation.id === item.reservation.id,
        ),
    ),
  ];
  async function act(id: string, version: number, verb: 'accept' | 'decline' | 'release') {
    setMessage('');
    view.setError('');
    try {
      await action.run<unknown>(`${id}:${version}:${verb}`, (key) =>
        verb === 'accept'
          ? reserve({ match_id: id, expected_donation_version: version }, key)
          : verb === 'decline'
            ? declineOffer(id, version, key)
            : releaseReservation(id, version, key),
      );
      setMessage(
        verb === 'accept'
          ? 'Reservation confirmed. Driver coordination is underway.'
          : verb === 'decline'
            ? 'Offer declined.'
            : 'Reservation released.',
      );
      await view.refresh();
    } catch (e) {
      if (
        verb === 'accept' &&
        e instanceof IntakeApiError &&
        e.code === 'recipient_profile_changed'
      ) {
        setInvalidOffers((old) => new Set([...old, id]));
        await view.refresh();
        view.setError(
          'Receiving preferences changed. This offer needs revalidation before it can be accepted. Refresh for updated offers or contact your coordinator.',
        );
      } else {
        await view.refresh();
        view.setError((e as Error).message);
      }
    }
  }
  const zone = view.data?.profile.profile.location.timezone;
  const capacity = view.data?.profile;
  const openOffers = offers.filter(
    (o) =>
      o.status === 'offered' &&
      !o.requires_revalidation &&
      !invalidOffers.has(o.recommendation.id) &&
      Date.parse(o.recommendation.offer_expires_at) > now,
  ).length;
  return (
    <section className="recipient-workspace">
      <WorkspaceHeader eyebrow="Receiver workspace" title="Good food. Ready to receive." {...view}>
        <p>Review eligible offers, manage receiving preferences, and follow each delivery.</p>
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
            label: 'Open offers on this page',
            value: openOffers,
            icon: <BellRing size={15} aria-hidden="true" />,
            hint: openOffers ? 'Waiting for your answer' : 'New offers ring in here',
          },
          {
            label: 'Active holds on this page',
            value: reservations.filter((r) => r.reservation.status === 'active').length,
            icon: <Truck size={15} aria-hidden="true" />,
          },
          ...(capacity
            ? capacity.profile.accepted_storage.map((storage) => ({
                label: `${humanize(storage)} space free`,
                value: `${capacity.profile.available_capacity_kg_by_storage[storage] ?? 0} kg`,
                icon: <StorageIcon storage={storage} size={15} />,
                hint: `${capacity.committed_inbound_kg_by_storage[storage] ?? 0} kg already promised`,
                tone:
                  (capacity.profile.available_capacity_kg_by_storage[storage] ?? 0) <= 0
                    ? ('warning' as const)
                    : undefined,
              }))
            : [{ label: 'Receiving capacity', value: '—' }]),
        ]}
      />
      <div className="recipient-layout">
        <div className="recipient-main">
          <div className="section-heading">
            <h2>Incoming offers</h2>
            <span className="muted">Newest first · receiving-location times</span>
          </div>
          {view.loading && !view.data && (
            <p role="status" className="loading-status">
              Loading your offers…
            </p>
          )}
          {view.data && !offers.length && (
            <EmptyState title="No offers just yet">
              Eligible food offers will appear here automatically.
            </EmptyState>
          )}
          <div className="offer-list">
            {offers.map((offer) => {
              const match = offer.recommendation;
              const food = offer.donation;
              const expired = Date.parse(match.offer_expires_at) <= now;
              const needsRevalidation = offer.requires_revalidation || invalidOffers.has(match.id);
              const open = offer.status === 'offered' && !expired;
              const free = food
                ? capacity?.profile.available_capacity_kg_by_storage[food.storage]
                : undefined;
              return (
                <article className={`offer-card${open ? ' is-open' : ''}`} key={match.id}>
                  <FoodTile category={food?.category ?? 'other'} large />
                  <div className="offer-body">
                    <div className="offer-tags">
                      <StatusBadge
                        status={offer.status === 'offered' && expired ? 'expired' : offer.status}
                      />
                      {open && <span className="pill pill--brand">New food offer</span>}
                      <span className="muted">Round {match.matching_round}</span>
                    </div>
                    <h3>{food?.food_name ?? `Donation ${match.donation_id.slice(0, 8)}`}</h3>
                    {food && (
                      <p className="offer-summary">
                        {food.quantity_kg} kg · {food.portions ?? 'Unspecified'} portions ·{' '}
                        {humanize(food.storage)}
                      </p>
                    )}
                    <dl className="offer-facts">
                      <div>
                        <dt>
                          <MapPin size={14} aria-hidden="true" />
                          Route distance
                        </dt>
                        <dd>{(match.distance_m / 1000).toFixed(1)} km</dd>
                      </div>
                      <div>
                        <dt>
                          <Truck size={14} aria-hidden="true" />
                          Travel estimate
                        </dt>
                        <dd>{Math.ceil(match.travel_time_s / 60)} min</dd>
                      </div>
                      <div>
                        <dt>
                          <Clock size={14} aria-hidden="true" />
                          Accept before
                        </dt>
                        <dd>{formatTime(match.offer_expires_at, zone)}</dd>
                      </div>
                      {food && (
                        <div>
                          <dt>
                            <CalendarClock size={14} aria-hidden="true" />
                            Safe use by
                          </dt>
                          <dd>{formatTime(food.safe_use_by, zone)}</dd>
                        </div>
                      )}
                    </dl>
                    {food && (
                      <ul className="chip-row offer-chips" aria-label="Food details">
                        <li className={food.allergens.length ? 'pill pill--warning' : 'pill'}>
                          <TriangleAlert size={13} aria-hidden="true" />
                          Allergens: {food.allergens.join(', ') || 'None declared'}
                        </li>
                        <li className="pill">
                          Diet: {food.dietary_tags?.join(', ') || 'Not specified'}
                        </li>
                        <li className="pill">
                          Handling: {food.handling_notes || 'No additional notes'}
                        </li>
                      </ul>
                    )}
                    <div className="rationale">
                      <Sparkles size={16} aria-hidden="true" />
                      <div>
                        <p>{match.explanation}</p>
                        <small>
                          Why you got this offer · eligibility was checked by the matching rules
                        </small>
                      </div>
                    </div>
                    {open && needsRevalidation && (
                      <Notice>
                        Receiving preferences changed. This offer needs revalidation before it can
                        be accepted. Refresh for updated offers or contact your coordinator if it
                        remains here.
                      </Notice>
                    )}
                  </div>
                  <div className="offer-side">
                    {open && <CountdownRing until={match.offer_expires_at} now={now} />}
                    {open && (
                      <div className="offer-decision">
                        <ConfirmAction
                          label="Accept offer"
                          disabled={action.busy || needsRevalidation}
                          onConfirm={() =>
                            void act(match.id, food?.version ?? match.donation_version, 'accept')
                          }
                        >
                          Accept the full donation? Capacity and eligibility will be checked again.
                        </ConfirmAction>
                        <ConfirmAction
                          label="Decline offer"
                          danger
                          disabled={action.busy}
                          onConfirm={() => void act(match.id, offer.version, 'decline')}
                        >
                          Declining allows another receiver to be considered.
                        </ConfirmAction>
                      </div>
                    )}
                    {open && food && free !== undefined && (
                      <p className="offer-fit muted">
                        Uses {food.quantity_kg} of your {free} kg {food.storage} space
                      </p>
                    )}
                    <Button variant="ghost" onClick={() => setHistory(match.donation_id)}>
                      View donation history
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
          {(cursor === undefined ? view.data?.offers.next_cursor : cursor) && (
            <div className="load-more">
              <Button
                variant="secondary"
                busy={paging}
                onClick={async () => {
                  setPaging(true);
                  view.setError('');
                  const requestedSnapshot = view.data;
                  try {
                    const page = await getOffers(
                      cursor === undefined ? view.data?.offers.next_cursor : cursor,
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
                Load older offers
              </Button>
            </div>
          )}
          <div className="section-heading">
            <h2>Your reservations</h2>
            <span className="muted">On the way and received</span>
          </div>
          {view.data && !reservations.length && (
            <p className="muted">
              Accepted donations will appear here and remain available after a reload.
            </p>
          )}
          <div className="row-list reservation-list">
            {reservations.map(({ reservation: hold, donation }) => (
              <article className="list-row reservation-row" key={hold.id}>
                <FoodTile category={donation.category} />
                <div className="row-main">
                  <h3>{donation.food_name}</h3>
                  <p>
                    <strong>{hold.quantity_kg} kg reserved</strong> · {humanize(hold.storage)}
                  </p>
                  <p className="muted">Hold status: {humanize(hold.status)}</p>
                </div>
                <div className="row-side">
                  <StatusBadge status={donation.status} />
                  <div className="actions">
                    {hold.status === 'active' &&
                      ['reserved', 'pickup_assigned'].includes(donation.status) && (
                        <ConfirmAction
                          label="Release reservation"
                          danger
                          disabled={action.busy}
                          onConfirm={() => void act(hold.id, hold.version, 'release')}
                        >
                          Release this hold and return its capacity before pickup?
                        </ConfirmAction>
                      )}
                    <Button variant="ghost" onClick={() => setHistory(donation.id)}>
                      View donation history
                    </Button>
                  </div>
                </div>
              </article>
            ))}
          </div>
          {(holdCursor === undefined ? view.data?.reservations.next_cursor : holdCursor) && (
            <div className="load-more">
              <Button
                variant="secondary"
                busy={paging}
                onClick={async () => {
                  setPaging(true);
                  view.setError('');
                  const requestedSnapshot = view.data;
                  try {
                    const page = await getReservations(
                      holdCursor === undefined ? view.data?.reservations.next_cursor : holdCursor,
                    );
                    if (latestSnapshot.current !== requestedSnapshot) return;
                    setHolds((old) => [...old, ...page.items]);
                    setHoldCursor(page.next_cursor ?? null);
                  } catch (e) {
                    if (latestSnapshot.current === requestedSnapshot)
                      view.setError((e as Error).message);
                  } finally {
                    setPaging(false);
                  }
                }}
              >
                Load older reservations
              </Button>
            </div>
          )}
        </div>
        <aside className="recipient-aside">
          {view.data && (
            <ReceivingProfile
              value={view.data.profile}
              refresh={view.refresh}
              onSaved={invalidateCurrentOffers}
            />
          )}
        </aside>
      </div>
      {history && (
        <DonationTimeline
          role="recipient"
          id={history}
          version={view.snapshotVersion}
          onClose={() => setHistory(undefined)}
        />
      )}
    </section>
  );
}
