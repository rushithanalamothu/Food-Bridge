import { Button } from '../../components/Button';
import { DonationTimeline } from '../../components/DonationTimeline';
import { useEffect, useRef, useState } from 'react';
import {
  getSummary,
  getFailures,
  getDecisions,
  replayFailure,
  getDonationBoard,
  getDonationDetail,
} from '../../api/workflow';
import type { OrchestrationAudit, FailureRead, DonationRead } from '../../api/generated/workflow';
import { useWorkspace, useCommand } from '../../hooks/useWorkspace';
import {
  WorkspaceHeader,
  ActionError,
  Notice,
  Stats,
  EmptyState,
  StatusBadge,
  humanize,
  formatTime,
  ConfirmAction,
} from '../../components/Workspace';
import { RouteMap, type MapPoint, type MapTone } from '../../components/RouteMap';
import { FoodTile } from '../../components/WorkspaceIcon';
import {
  Activity,
  BellRing,
  CircleCheck,
  Hourglass,
  Scale,
  ServerCrash,
  TriangleAlert,
} from 'lucide-react';
import './operations.css';

const IN_PROGRESS = [
  'submitted',
  'matching',
  'offered',
  'reserved',
  'pickup_assigned',
  'picked_up',
];
const STATUS_TONE: Record<string, MapTone> = {
  submitted: 'muted',
  matching: 'warning',
  offered: 'warning',
  needs_review: 'violet',
  reserved: 'info',
  pickup_assigned: 'info',
  picked_up: 'info',
  delivered: 'brand',
};
const LEGEND: { tone: MapTone; color: string; label: string }[] = [
  { tone: 'warning', color: '#dc6803', label: 'Finding an organization' },
  { tone: 'info', color: '#175cd3', label: 'Reserved or on the road' },
  { tone: 'violet', color: '#6941c6', label: 'Needs review' },
  { tone: 'brand', color: '#048a5b', label: 'Delivered' },
  { tone: 'danger', color: '#d92d20', label: 'Stopped or failing' },
];

const load = async () => {
  const [summary, failures, board] = await Promise.all([
    getSummary(),
    getFailures(),
    getDonationBoard(),
  ]);
  return { summary, failures, board };
};
export function OperationsPage() {
  const view = useWorkspace('operator', load);
  const latestSnapshot = useRef(view.data);
  latestSnapshot.current = view.data;
  const action = useCommand();
  const [audit, setAudit] = useState<OrchestrationAudit[]>();
  const [auditId, setAuditId] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const [message, setMessage] = useState('');
  const [history, setHistory] = useState<string>();
  const [currentVersion, setCurrentVersion] = useState(0);
  const reviewRequest = useRef(0);
  useEffect(
    () => () => {
      reviewRequest.current++;
    },
    [],
  );
  const [boardExtra, setBoardExtra] = useState<DonationRead[]>([]);
  const [boardCursor, setBoardCursor] = useState<string | null | undefined>();
  const [extra, setExtra] = useState<FailureRead[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>();
  const [paging, setPaging] = useState(false);
  useEffect(() => {
    setExtra([]);
    setBoardExtra([]);
    setBoardCursor(undefined);
    setCursor(undefined);
  }, [view.data]);
  const summary = view.data?.summary;
  const failures = [
    ...(view.data?.failures.items ?? []),
    ...extra.filter((item) => !view.data?.failures.items.some((first) => first.id === item.id)),
  ];
  async function review(id: string) {
    setMessage('');
    const request = ++reviewRequest.current;
    view.setError('');
    setCurrentVersion(0);
    setReviewing(true);
    setAudit(undefined);
    setAuditId(id);
    try {
      const [decisions, detail] = await Promise.all([
        getDecisions(id),
        getDonationDetail('operator', id),
      ]);
      if (request !== reviewRequest.current) return;
      setAudit(decisions);
      setCurrentVersion(detail.donation.version);
    } catch (e) {
      if (request === reviewRequest.current) {
        setAudit(undefined);
        setCurrentVersion(0);
        view.setError((e as Error).message);
      }
    } finally {
      if (request === reviewRequest.current) setReviewing(false);
    }
  }
  const version = currentVersion;
  const board = [
    ...(view.data?.board.items ?? []),
    ...boardExtra.filter((item) => !view.data?.board.items.some((first) => first.id === item.id)),
  ];
  const failing = new Set(failures.map((failure) => failure.donation_id));
  const boardPoints: MapPoint[] = board.map((donation) => ({
    id: donation.id,
    kind: 'dot',
    latitude: donation.pickup_location.latitude,
    longitude: donation.pickup_location.longitude,
    tone: failing.has(donation.id) ? 'danger' : (STATUS_TONE[donation.status] ?? 'danger'),
    pulse: failing.has(donation.id),
  }));
  const mapLabel = `Pickup locations for ${board.length} donations, coloured by status`;
  return (
    <section>
      <WorkspaceHeader
        eyebrow="Operations workspace"
        title="The whole picture. Every handoff."
        {...view}
      >
        <p>Monitor your organization’s donations and recover work that needs attention.</p>
      </WorkspaceHeader>
      {action.busy && (
        <p className="pending-feedback" role="status">
          <span className="button-spinner" aria-hidden="true" />
          Saving your request…
        </p>
      )}
      {view.error && <ActionError message={view.error} dismiss={() => view.setError('')} />}
      {message && <Notice tone="success">{message}</Notice>}
      {summary?.synthetic && (
        <Notice>
          Synthetic demonstration data · these figures do not represent real food rescued.
        </Notice>
      )}
      {view.loading && !view.data && (
        <p role="status" className="loading-status">
          Loading operations…
        </p>
      )}
      <Stats
        items={[
          {
            label: 'Donations recorded',
            value: summary
              ? Object.values(summary.counts_by_status).reduce((a, b) => a + b, 0)
              : '—',
            icon: <Activity size={15} aria-hidden="true" />,
          },
          {
            label: 'In progress',
            value: summary
              ? IN_PROGRESS.reduce(
                  (total, status) => total + (summary.counts_by_status[status] ?? 0),
                  0,
                )
              : '—',
            icon: <Hourglass size={15} aria-hidden="true" />,
            hint: 'Posted, matching, reserved or on the road',
          },
          {
            label: 'Needs attention',
            value: view.data ? failures.length : '—',
            icon: <TriangleAlert size={15} aria-hidden="true" />,
            tone: failures.length ? 'danger' : undefined,
            hint: failures.length ? 'Workflow failures on this page' : 'Nothing failing',
          },
          {
            label: 'Delivered',
            value: summary?.delivered_count ?? '—',
            icon: <CircleCheck size={15} aria-hidden="true" />,
          },
          {
            label: summary?.synthetic ? 'Synthetic delivered weight' : 'Recorded delivered weight',
            value: summary ? summary.delivered_kg + ' kg' : '—',
            icon: <Scale size={15} aria-hidden="true" />,
          },
        ]}
      />
      <div className="ops-grid">
        <section className="panel ops-map" aria-labelledby="ops-map-title">
          <div className="panel-heading">
            <h2 id="ops-map-title">Pickups on the board</h2>
            <span className="muted">{board.length} on this page</span>
          </div>
          {board.length ? (
            <RouteMap points={boardPoints} height={340} label={mapLabel} />
          ) : (
            <p className="muted">Pickup locations appear here as your organization posts food.</p>
          )}
          <ul className="map-legend">
            {LEGEND.map((item) => (
              <li key={item.tone}>
                <i style={{ background: item.color }} aria-hidden="true" />
                {item.label}
              </li>
            ))}
          </ul>
        </section>
        <section className="panel ops-attention" aria-labelledby="ops-attention-title">
          <div className="panel-heading">
            <h2 id="ops-attention-title">Work needing attention</h2>
            {failures.length > 0 && <span className="pill pill--danger">{failures.length}</span>}
          </div>
          <p className="muted ops-attention-help">
            Each fix re-checks current state and deadlines. Replays never reopen terminal or expired
            donations.
          </p>
          {view.data && !failures.length && (
            <p className="all-clear">
              <CircleCheck size={18} aria-hidden="true" />
              No recorded workflow failures.
            </p>
          )}
          <div className="attention-list">
            {failures.map((failure) => {
              const donation = board.find((item) => item.id === failure.donation_id);
              return (
                <article className="attention-card" key={failure.id}>
                  <span className="attention-icon" aria-hidden="true">
                    <ServerCrash size={18} />
                  </span>
                  <div className="attention-body">
                    <h3>{humanize(failure.code)}</h3>
                    <p>
                      {donation ? donation.food_name + ' · ' : ''}Donation{' '}
                      {failure.donation_id.slice(0, 8)} · {failure.attempts} attempts ·{' '}
                      {failure.replay_count} replays
                    </p>
                    <p className="muted">{formatTime(failure.created_at)}</p>
                    <div className="actions">
                      <Button
                        variant="secondary"
                        disabled={reviewing || action.busy}
                        onClick={() => void review(failure.donation_id)}
                      >
                        Review workflow
                      </Button>
                      {auditId === failure.donation_id &&
                        audit !== undefined &&
                        !reviewing &&
                        version > 0 && (
                          <ConfirmAction
                            label="Replay failed work"
                            disabled={action.busy}
                            onConfirm={() => {
                              setMessage('');
                              view.setError('');
                              void (async () => {
                                try {
                                  await action.run(`${failure.id}:${version}:replay`, (key) =>
                                    replayFailure(failure.id, version, key),
                                  );
                                  setMessage(
                                    'Replay queued. This does not reopen terminal or expired donations.',
                                  );
                                  setAudit(undefined);
                                  setCurrentVersion(0);
                                  await view.refresh();
                                } catch (e) {
                                  await view.refresh();
                                  await review(failure.donation_id);
                                  view.setError((e as Error).message);
                                }
                              })();
                            }}
                          >
                            Queue another bounded attempt? Current state and deadline will be
                            checked by the service.
                          </ConfirmAction>
                        )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
          {(cursor === undefined ? view.data?.failures.next_cursor : cursor) && (
            <div className="load-more">
              <Button
                variant="secondary"
                busy={paging}
                onClick={async () => {
                  setPaging(true);
                  view.setError('');
                  const requestedSnapshot = view.data;
                  try {
                    const page = await getFailures(
                      cursor === undefined ? view.data?.failures.next_cursor : cursor,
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
                Load older failures
              </Button>
            </div>
          )}
          {audit && (
            <section className="audit-panel">
              <h2>Workflow decisions · {auditId.slice(0, 8)}</h2>
              {!audit.length && <p>No planning decisions recorded for this donation.</p>}
              {audit.map((step) => (
                <div key={step.step_id}>
                  <h3>{humanize(step.status)}</h3>
                  {step.decisions.map((decision) => (
                    <p key={decision.generation}>
                      <time>{formatTime(decision.decided_at)}</time> · {humanize(decision.mode)} ·{' '}
                      {humanize(decision.outcome)}
                      <br />
                      {decision.plan.summary}
                    </p>
                  ))}
                </div>
              ))}
            </section>
          )}
        </section>
      </div>
      <div className="section-heading">
        <h2>Donation status</h2>
        <span className="muted">Organization scope</span>
      </div>
      <ul className="status-strip">
        {summary &&
          Object.entries(summary.counts_by_status).map(([status, count]) => (
            <li key={status}>
              <StatusBadge status={status} />
              <strong className="board-count">{count}</strong>
            </li>
          ))}
      </ul>
      {summary && !Object.keys(summary.counts_by_status).length && (
        <EmptyState title="A clear board">
          Donation activity will appear as your organization starts posting food.
        </EmptyState>
      )}
      <div className="section-heading">
        <h2>Latest donations</h2>
        <span className="muted">Newest first</span>
      </div>
      <div className="row-list board-list">
        {board.map((donation) => (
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
              <Button variant="ghost" onClick={() => setHistory(donation.id)}>
                View donation history
              </Button>
            </div>
          </article>
        ))}
      </div>
      {(boardCursor === undefined ? view.data?.board.next_cursor : boardCursor) && (
        <div className="load-more">
          <Button
            variant="secondary"
            busy={paging}
            onClick={async () => {
              setPaging(true);
              view.setError('');
              const requestedSnapshot = view.data;
              try {
                const page = await getDonationBoard(
                  boardCursor === undefined ? view.data?.board.next_cursor : boardCursor,
                );
                if (latestSnapshot.current !== requestedSnapshot) return;
                setBoardExtra((old) => [...old, ...page.items]);
                setBoardCursor(page.next_cursor ?? null);
              } catch (e) {
                if (latestSnapshot.current === requestedSnapshot)
                  view.setError((e as Error).message);
              } finally {
                setPaging(false);
              }
            }}
          >
            Load older donations
          </Button>
        </div>
      )}
      {history && (
        <DonationTimeline
          role="operator"
          id={history}
          version={view.snapshotVersion}
          onClose={() => setHistory(undefined)}
        />
      )}
      <div className="ops-bottom">
        <section className="panel">
          <h2>Live activity</h2>
          <p className="muted">
            Events received during this session. Reconnecting also refreshes authoritative
            summaries.
          </p>
          <ol className="activity-list">
            {view.events.map((event) => (
              <li key={event.event_id}>
                <strong>
                  {humanize(event.event_type.replace('.v1', '').replaceAll('.', ' '))}
                </strong>
                <span>
                  {formatTime(event.occurred_at)} · {event.aggregate_id.slice(0, 8)}
                </span>
              </li>
            ))}
          </ol>
          {!view.events.length && <p className="muted">Waiting for new activity.</p>}
        </section>
        {summary && (
          <section className="panel notification-panel">
            <h2>
              <BellRing size={18} aria-hidden="true" />
              Notification delivery
            </h2>
            <dl className="count-rows">
              {Object.entries(summary.notification_counts_by_status ?? {}).map(
                ([status, count]) => (
                  <div key={status}>
                    <dt>{humanize(status)}</dt>
                    <dd>{count}</dd>
                  </div>
                ),
              )}
            </dl>
            {!Object.keys(summary.notification_counts_by_status ?? {}).length && (
              <p className="muted">No notifications recorded yet.</p>
            )}
            <p className="muted">A sandbox receipt does not indicate an email or SMS was sent.</p>
          </section>
        )}
      </div>
    </section>
  );
}
