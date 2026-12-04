import { useCallback, useEffect, useState } from 'react';
import { getSystemHealth } from '../../api/admin';
import type { SystemHealthRead } from '../../api/generated/workflow';
import { Button } from '../../components/Button';
import { ActionError, Notice, Stats, formatTime, humanize } from '../../components/Workspace';
import { getCachedPanel, setCachedPanel } from '../../hooks/useWorkspace';

type ServiceState = SystemHealthRead['overall_status'];

function HealthBadge({ status }: { status: ServiceState }) {
  const tone =
    status === 'ok'
      ? 'delivered'
      : status === 'unavailable'
        ? 'failed'
        : status === 'degraded'
          ? 'needs_review'
          : 'neutral';
  const label =
    status === 'ok'
      ? 'Healthy'
      : status === 'degraded'
        ? 'Degraded'
        : status === 'unavailable'
          ? 'Unavailable'
          : 'Not configured';
  return <span className={`status-badge status-${tone}`}>{label}</span>;
}

export function SystemHealthPanel() {
  const cached = getCachedPanel<SystemHealthRead>('admin-health');
  const [health, setHealth] = useState<SystemHealthRead | undefined>(cached);
  const [loading, setLoading] = useState(!cached);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    setError('');
    try {
      const data = await getSystemHealth();
      setCachedPanel('admin-health', data);
      setHealth(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not probe system health.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="admin-panel" aria-labelledby="system-health-heading">
      <div className="section-heading">
        <div>
          <h2 id="system-health-heading">Live Service &amp; Agent Health</h2>
          <p className="muted">
            Real-time probes across API, PostgreSQL/PostGIS, Redis, OIDC, and all 4 Celery agent
            queues.
          </p>
        </div>
        <div className="actions">
          {health?.grafana_url && (
            <a
              className="fb-button fb-button--secondary"
              href={health.grafana_url}
              target="_blank"
              rel="noreferrer"
            >
              Open Grafana
            </a>
          )}
          <Button variant="secondary" busy={refreshing} onClick={() => void load(true)}>
            Re-check health
          </Button>
        </div>
      </div>

      {error && <ActionError message={error} dismiss={() => setError('')} />}
      {loading && !health && (
        <p role="status" className="loading-status">
          Probing services and agent queues…
        </p>
      )}

      {health && (
        <>
          <Notice
            error={health.overall_status === 'unavailable'}
            tone={health.overall_status === 'ok' ? 'success' : 'warning'}
          >
            <span>
              Overall platform status: <strong>{humanize(health.overall_status)}</strong> · API v
              {health.api_version}
            </span>
            <span className="muted">Checked {formatTime(health.checked_at)}</span>
          </Notice>

          <Stats
            items={[
              { label: 'Unpublished outbox', value: health.outbox_pending },
              {
                label: 'Oldest overdue step',
                value: `${health.workflow_overdue_seconds}s`,
              },
              { label: 'Open workflow failures', value: health.open_failures },
            ]}
          />

          <h3>Core services</h3>
          <div className="card-grid">
            {health.services.map((service) => (
              <article className="card" key={service.name}>
                <div className="card-heading">
                  <h4>{humanize(service.name)}</h4>
                  <HealthBadge status={service.status} />
                </div>
                <p className="muted">{service.detail}</p>
              </article>
            ))}
          </div>

          <h3>Agent workers &amp; queues</h3>
          <div className="card-grid">
            {health.agents.map((agent) => (
              <article className="card" key={agent.queue}>
                <div className="card-heading">
                  <h4>{humanize(agent.queue)} agent</h4>
                  <HealthBadge status={agent.status} />
                </div>
                <dl className="detail-grid compact-grid">
                  <div>
                    <dt>Workers online</dt>
                    <dd>{agent.workers_online}</dd>
                  </div>
                  <div>
                    <dt>Queue depth</dt>
                    <dd>{agent.queue_depth}</dd>
                  </div>
                </dl>
              </article>
            ))}
          </div>

          <div className="card-grid">
            <article className="card">
              <h3>Workflow steps by status</h3>
              <dl className="detail-grid compact-grid">
                {Object.entries(health.steps_by_status ?? {}).map(([status, count]) => (
                  <div key={status}>
                    <dt>{humanize(status)}</dt>
                    <dd>{count}</dd>
                  </div>
                ))}
              </dl>
            </article>
            <article className="card">
              <h3>Notifications by status</h3>
              <dl className="detail-grid compact-grid">
                {Object.entries(health.notifications_by_status ?? {}).map(([status, count]) => (
                  <div key={status}>
                    <dt>{humanize(status)}</dt>
                    <dd>{count}</dd>
                  </div>
                ))}
              </dl>
            </article>
          </div>
        </>
      )}
    </section>
  );
}
