import { describe, it, expect } from 'vitest';
import {
  getRelativeDeadline,
  getEffectiveDeadline
} from '../../../frontend/src/utils/studioDateTime.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REF = Date.parse('2026-12-01T12:00:00.000Z');

function at(offsetMs: number): string {
  return new Date(REF + offsetMs).toISOString();
}

describe('getRelativeDeadline exact thresholds', () => {
  it('marks one millisecond overdue as critical', () => {
    expect(getRelativeDeadline(at(-1), REF)).toEqual({
      label: '1m overdue',
      severity: 'critical'
    });
  });

  it('marks exactly zero milliseconds remaining as due now, not overdue', () => {
    expect(getRelativeDeadline(at(0), REF)).toEqual({
      label: 'Due now',
      severity: 'warning'
    });
  });

  it('marks one millisecond remaining as warning', () => {
    expect(getRelativeDeadline(at(1), REF)).toEqual({
      label: 'Due in 1m',
      severity: 'warning'
    });
  });

  it('marks exactly 24 hours remaining as warning', () => {
    expect(getRelativeDeadline(at(DAY), REF)).toEqual({
      label: 'Due in 24h',
      severity: 'warning'
    });
  });

  it('marks 24 hours plus one millisecond remaining as normal', () => {
    expect(getRelativeDeadline(at(DAY + 1), REF)).toEqual({
      label: 'Due in 1d',
      severity: 'normal'
    });
  });

  it('shows 23 hours overdue in hours', () => {
    expect(getRelativeDeadline(at(-23 * HOUR), REF)).toEqual({
      label: '23h overdue',
      severity: 'critical'
    });
  });

  it('shows 30 hours overdue as one whole day', () => {
    expect(getRelativeDeadline(at(-30 * HOUR), REF)).toEqual({
      label: '1d overdue',
      severity: 'critical'
    });
  });

  it('handles invalid deadline input without throwing', () => {
    expect(getRelativeDeadline('not-a-date', REF)).toEqual({
      label: 'No date',
      severity: 'normal'
    });
  });

  it('never renders a whole-day label for a partial day', () => {
    const result = getRelativeDeadline(at(-25 * HOUR), REF);
    expect(result.label).toBe('1d overdue');
    expect(result.label).not.toBe('2d overdue');
  });
});

describe('getEffectiveDeadline', () => {
  it('prefers an approved extension over the original deadline', () => {
    expect(
      getEffectiveDeadline({
        deadline: '2026-12-01T12:00:00.000Z',
        extended_deadline: '2026-12-05T12:00:00.000Z'
      })
    ).toBe('2026-12-05T12:00:00.000Z');
  });

  it('falls back to the original deadline when no extension exists', () => {
    expect(
      getEffectiveDeadline({
        deadline: '2026-12-01T12:00:00.000Z',
        extended_deadline: null
      })
    ).toBe('2026-12-01T12:00:00.000Z');
  });

  it('returns null when no deadline is set', () => {
    expect(getEffectiveDeadline({ deadline: null, extended_deadline: null })).toBeNull();
  });
});
