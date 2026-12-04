import { useCallback, useEffect, useState } from 'react';
import { getAdminAuditLogs } from '../../api/admin';
import type { AdminAuditLogRead } from '../../api/generated/workflow';
import { Button } from '../../components/Button';
import { ActionError, EmptyState, formatTime, humanize } from '../../components/Workspace';
import { getCachedPanel, setCachedPanel } from '../../hooks/useWorkspace';

const ACTION_FILTERS = [
  '',
  'membership.granted',
  'membership.revoked',
  'user.updated',
  'contact.updated',
  'organization.created',
  'organization.updated',
  'failure.replayed',
];

function summarizeState(state: Record<string, unknown> | null | undefined) {
  if (!state || !Object.keys(state).length) return '—';
  return Object.entries(state)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(', ');
}

export function AdminAuditPanel() {
  const cached = getCachedPanel<{ items: AdminAuditLogRead[]; cursor: string | null }>(
    'admin-audit',
  );
  const [items, setItems] = useState<AdminAuditLogRead[]>(cached?.items ?? []);
  const [cursor, setCursor] = useState<string | null>(cached?.cursor ?? null);
  const [actionFilter, setActionFilter] = useState('');
  const [loading, setLoading] = useState(!cached);
  const [refreshing, setRefreshing] = useState(false);
  const [paging, setPaging] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (selectedAction: string, manual = false) => {
    if (manual) setRefreshing(true);
    setError('');
    try {
      const page = await getAdminAuditLogs(undefined, selectedAction || undefined);
      if (!selectedAction) {
        setCachedPanel('admin-audit', { items: page.items, cursor: page.next_cursor ?? null });
      }
      setItems(page.items);
      setCursor(page.next_cursor ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load audit log.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(actionFilter);
  }, [actionFilter, load]);

  return (
    <section className="admin-panel" aria-labelledby="admin-audit-heading">
      <div className="section-heading">
        <div>
          <h2 id="admin-audit-heading">Admin Audit Log</h2>
          <p className="muted">
            Immutable record of every role grant, revocation, organization update, and manual
            workflow replay.
          </p>
        </div>
        <Button variant="secondary" busy={refreshing} onClick={() => void load(actionFilter, true)}>
          Refresh audit log
        </Button>
      </div>

      {error && <ActionError message={error} dismiss={() => setError('')} />}

      <div className="admin-toolbar">
        <div>
          <label htmlFor="audit-action-filter">Filter by action</label>
          <select
            id="audit-action-filter"
            value={actionFilter}
            onChange={(event) => setActionFilter(event.target.value)}
          >
            {ACTION_FILTERS.map((value) => (
              <option key={value || 'all'} value={value}>
                {value ? humanize(value.replaceAll('.', ' ')) : 'All admin actions'}
              </option>
            ))}
          </select>
        </div>
      </div>

      {loading && !items.length && (
        <p role="status" className="loading-status">
          Loading audit entries…
        </p>
      )}
      {!loading && !items.length && (
        <EmptyState title="No audit events recorded">
          Role assignments, organization changes, and workflow replays will be logged here with
          actor, timestamp, and before/after state.
        </EmptyState>
      )}

      <div className="audit-list">
        {items.map((entry) => (
          <article className="card audit-entry" key={entry.id}>
            <div className="card-heading">
              <span className="status-badge">{humanize(entry.action.replaceAll('.', ' '))}</span>
              <time className="muted">{formatTime(entry.occurred_at)}</time>
            </div>
            <p>
              <strong>{entry.actor_display_name}</strong> acted on{' '}
              <code>
                {entry.target_type}:{entry.target_id}
              </code>
            </p>
            {entry.reason && <p className="muted">Reason: {entry.reason}</p>}
            <dl className="detail-grid compact-grid">
              <div>
                <dt>Before</dt>
                <dd>{summarizeState(entry.before_state)}</dd>
              </div>
              <div>
                <dt>After</dt>
                <dd>{summarizeState(entry.after_state)}</dd>
              </div>
            </dl>
          </article>
        ))}
      </div>

      {cursor && (
        <div className="load-more">
          <Button
            variant="secondary"
            busy={paging}
            onClick={async () => {
              setPaging(true);
              setError('');
              try {
                const page = await getAdminAuditLogs(cursor, actionFilter || undefined);
                setItems((old) => [
                  ...old,
                  ...page.items.filter((next) => !old.some((prev) => prev.id === next.id)),
                ]);
                setCursor(page.next_cursor ?? null);
              } catch (e) {
                setError(e instanceof Error ? e.message : 'Could not load older entries.');
              } finally {
                setPaging(false);
              }
            }}
          >
            Load older audit entries
          </Button>
        </div>
      )}
    </section>
  );
}
