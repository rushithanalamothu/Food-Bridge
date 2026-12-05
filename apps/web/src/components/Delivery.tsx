import { Check, X } from 'lucide-react';
import type { ReactNode } from 'react';

/** Remaining time as "14:32", "1h 12m" or "Expired". */
export function formatRemaining(ms: number) {
  if (ms <= 0) return 'Expired';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/**
 * A ring that empties as a deadline approaches. The ring is full at `windowMs` or more remaining,
 * so a long deadline reads as relaxed and the last minutes read as urgent.
 */
export function CountdownRing({
  until,
  now,
  caption = 'to respond',
  windowMs = 30 * 60 * 1000,
}: {
  until: string;
  now: number;
  caption?: string;
  windowMs?: number;
}) {
  const remaining = Date.parse(until) - now;
  const fraction = Math.max(0, Math.min(1, remaining / windowMs));
  const circumference = 2 * Math.PI * 52;
  const urgent = remaining > 0 && remaining < 5 * 60 * 1000;
  return (
    <div className={`countdown-ring${urgent ? ' is-urgent' : ''}`}>
      <svg viewBox="0 0 120 120" aria-hidden="true">
        <circle cx="60" cy="60" r="52" className="countdown-track" />
        <circle
          cx="60"
          cy="60"
          r="52"
          className="countdown-value"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - fraction)}
          transform="rotate(-90 60 60)"
        />
      </svg>
      <div className={`countdown-text${remaining >= 3600000 ? ' is-long' : ''}`}>
        <strong>{formatRemaining(remaining)}</strong>
        {remaining > 0 && <span>{caption}</span>}
      </div>
    </div>
  );
}

export type TrackerStep = {
  label: string;
  detail?: ReactNode;
  state: 'done' | 'current' | 'todo' | 'stopped';
};

/** Delivery-style vertical progress: what happened, what is happening now, what is next. */
export function StepTracker({ steps, label }: { steps: TrackerStep[]; label: string }) {
  return (
    <ol className="step-tracker" aria-label={label}>
      {steps.map((step) => (
        <li key={step.label} className={`is-${step.state}`}>
          <span className="tracker-dot" aria-hidden="true">
            {step.state === 'done' ? (
              <Check size={15} strokeWidth={3} />
            ) : step.state === 'stopped' ? (
              <X size={15} strokeWidth={3} />
            ) : null}
          </span>
          <div>
            <strong>{step.label}</strong>
            {step.state === 'current' && <span className="sr-only"> (current step)</span>}
            {step.detail && <p>{step.detail}</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

const DONATION_STAGES = [
  { status: 'submitted', label: 'Sent' },
  { status: 'matching', label: 'Finding an organization' },
  { status: 'reserved', label: 'Accepted by an organization' },
  { status: 'pickup_assigned', label: 'Driver assigned' },
  { status: 'picked_up', label: 'Picked up' },
  { status: 'delivered', label: 'Delivered' },
];
const STAGE_OF: Record<string, string> = {
  draft: 'submitted',
  submitted: 'submitted',
  needs_review: 'matching',
  matching: 'matching',
  offered: 'matching',
  reserved: 'reserved',
  pickup_assigned: 'pickup_assigned',
  picked_up: 'picked_up',
  delivered: 'delivered',
};
const STAGE_DETAIL: Record<string, string> = {
  needs_review: 'An operator is reviewing it before matching continues.',
  matching: 'Checking which nearby organizations can take it in time.',
  offered: 'An eligible organization has the offer and is deciding.',
  reserved: 'The organization confirmed. A driver is being arranged.',
  pickup_assigned: 'A volunteer driver has the pickup.',
  picked_up: 'On the way to the organization.',
  delivered: 'Delivered and confirmed by the driver.',
};
const TERMINAL_LABEL: Record<string, string> = {
  no_match: 'No organization could take it',
  expired: 'Expired before delivery',
  cancelled: 'Cancelled',
  failed: 'Stopped by a workflow failure',
};

/** Tracker steps for a donation status. Terminal states stop the tracker where they happened. */
export function donationSteps(status: string): TrackerStep[] {
  const terminal = TERMINAL_LABEL[status];
  const stage = STAGE_OF[status];
  const reached = stage ? DONATION_STAGES.findIndex((item) => item.status === stage) : 0;
  const steps: TrackerStep[] = DONATION_STAGES.map((item, index) => ({
    label: item.label,
    state:
      terminal !== undefined
        ? index === 0
          ? 'done'
          : 'todo'
        : index < reached || status === 'delivered'
          ? 'done'
          : index === reached
            ? 'current'
            : 'todo',
    detail: !terminal && index === reached ? STAGE_DETAIL[status] : undefined,
  }));
  if (terminal) {
    return [steps[0], { label: terminal, state: 'stopped' }];
  }
  return steps;
}
