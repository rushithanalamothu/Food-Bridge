import { useState } from 'react';
import type { WeeklyDelivery } from '../../api/generated/workflow';

const weekLabel = (weekStart: string) =>
  new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${weekStart}T00:00:00Z`),
  );
const formatKg = (kg: number) => `${kg.toLocaleString(undefined, { maximumFractionDigits: 1 })} kg`;

/** The smallest 1, 2 or 5 × 10ⁿ at or above `value`, so gridlines land on round numbers. */
function niceMax(value: number) {
  if (value <= 0) return 10;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const fraction = value / magnitude;
  return (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * magnitude;
}

/**
 * Delivered kilograms per UTC week, oldest first. The last week is still in progress, so it is
 * hatched and labelled "so far". One series, so the panel title names it and there is no legend.
 */
export function WeeklyDeliveryChart({ weeks }: { weeks: WeeklyDelivery[] }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const max = niceMax(Math.max(0, ...weeks.map((week) => week.delivered_kg)));
  const ticks = [0, max / 2, max];
  const current = weeks.at(-1);
  const lastFull = weeks.at(-2);
  return (
    <div className="weekly-chart">
      <div className="weekly-chart-head">
        <dl className="weekly-headline">
          {lastFull && (
            <div>
              <dt>Last full week</dt>
              <dd>{formatKg(lastFull.delivered_kg)}</dd>
            </div>
          )}
          {current && (
            <div>
              <dt>This week so far</dt>
              <dd>{formatKg(current.delivered_kg)}</dd>
            </div>
          )}
        </dl>
        <div className="segmented" role="group" aria-label="Show weekly deliveries as">
          <button type="button" aria-pressed={view === 'chart'} onClick={() => setView('chart')}>
            Chart
          </button>
          <button type="button" aria-pressed={view === 'table'} onClick={() => setView('table')}>
            Table
          </button>
        </div>
      </div>
      {view === 'chart' ? (
        <>
          <div className="bar-chart">
            {ticks.map((tick) => (
              <div
                key={tick}
                className={`gridline${tick === 0 ? ' is-zero' : ''}`}
                style={{ bottom: `${(tick / max) * 100}%` }}
                aria-hidden="true"
              >
                <span>{tick.toLocaleString(undefined, { maximumFractionDigits: 1 })}</span>
              </div>
            ))}
            <div className="bars">
              {weeks.map((week, index) => {
                const partial = index === weeks.length - 1;
                const summary = `${partial ? 'This week so far' : `Week of ${weekLabel(week.week_start)}`}: ${formatKg(week.delivered_kg)}, ${week.delivered_count} ${week.delivered_count === 1 ? 'delivery' : 'deliveries'}`;
                return (
                  <div
                    className="bar-column"
                    key={week.week_start}
                    role="img"
                    tabIndex={0}
                    aria-label={summary}
                  >
                    <span className="bar-tip" aria-hidden="true">
                      <strong>
                        {partial ? 'This week so far' : `Week of ${weekLabel(week.week_start)}`}
                      </strong>
                      {formatKg(week.delivered_kg)} · {week.delivered_count}{' '}
                      {week.delivered_count === 1 ? 'delivery' : 'deliveries'}
                    </span>
                    <span
                      className={`bar${partial ? ' is-partial' : ''}`}
                      style={{ height: `${(week.delivered_kg / max) * 100}%` }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
          <div className="bar-labels" aria-hidden="true">
            {weeks.map((week, index) => (
              <span key={week.week_start}>
                {index === weeks.length - 1 ? 'Now' : weekLabel(week.week_start)}
              </span>
            ))}
          </div>
          <p className="chart-note muted">
            kg delivered per week (Monday start, UTC) · hatched bar is still in progress
          </p>
        </>
      ) : (
        <table className="data-table">
          <caption className="sr-only">Food delivered per week</caption>
          <thead>
            <tr>
              <th scope="col">Week of</th>
              <th scope="col" className="num">
                Delivered
              </th>
              <th scope="col" className="num">
                Deliveries
              </th>
            </tr>
          </thead>
          <tbody>
            {weeks.map((week, index) => (
              <tr key={week.week_start}>
                <td>
                  {weekLabel(week.week_start)}
                  {index === weeks.length - 1 && <span className="muted"> · so far</span>}
                </td>
                <td className="num">{formatKg(week.delivered_kg)}</td>
                <td className="num">{week.delivered_count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
