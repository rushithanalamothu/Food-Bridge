import { describe, expect, it } from 'vitest';
import { donationSteps, formatRemaining } from './Delivery';

describe('formatRemaining', () => {
  it('shows minutes and seconds under an hour and hours beyond it', () => {
    expect(formatRemaining(14 * 60_000 + 32_000)).toBe('14:32');
    expect(formatRemaining(5_000)).toBe('0:05');
    expect(formatRemaining(72 * 60_000)).toBe('1h 12m');
  });
  it('reports expiry instead of a negative time', () => {
    expect(formatRemaining(0)).toBe('Expired');
    expect(formatRemaining(-1)).toBe('Expired');
  });
});

describe('donationSteps', () => {
  const states = (status: string) => donationSteps(status).map((step) => step.state);

  it('marks earlier stages done and the current stage in progress', () => {
    expect(states('offered')).toEqual(['done', 'current', 'todo', 'todo', 'todo', 'todo']);
    expect(states('pickup_assigned')).toEqual(['done', 'done', 'done', 'current', 'todo', 'todo']);
  });
  it('completes every stage once delivered', () => {
    expect(states('delivered').every((state) => state === 'done')).toBe(true);
  });
  it('stops after "Sent" for terminal outcomes instead of implying progress', () => {
    const steps = donationSteps('no_match');
    expect(steps.map((step) => step.label)).toEqual(['Sent', 'No organization could take it']);
    expect(steps.map((step) => step.state)).toEqual(['done', 'stopped']);
  });
  it('never shows a review hold as accepted', () => {
    const review = donationSteps('needs_review');
    expect(review[1].state).toBe('current');
    expect(review[2].state).toBe('todo');
  });
});
