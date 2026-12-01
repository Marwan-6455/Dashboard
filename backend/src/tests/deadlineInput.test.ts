import { describe, it, expect } from 'vitest';
import { normalizeDeadlineInput } from '../utils/deadlineInput.js';

const CAIRO = 'Africa/Cairo';

describe('normalizeDeadlineInput', () => {
  it('normalizes date-only inputs to 18:00 Cairo across winter and summer DST', () => {
    expect(normalizeDeadlineInput('2026-01-15', CAIRO)).toBe('2026-01-15T16:00:00.000Z');
    expect(normalizeDeadlineInput('2026-07-15', CAIRO)).toBe('2026-07-15T15:00:00.000Z');
  });

  it('normalizes datetime-local inputs without offset in studio time (ignoring seconds)', () => {
    expect(normalizeDeadlineInput('2026-01-15T09:30', CAIRO)).toBe('2026-01-15T07:30:00.000Z');
    expect(normalizeDeadlineInput('2026-07-15T09:30', CAIRO)).toBe('2026-07-15T06:30:00.000Z');
    expect(normalizeDeadlineInput('2026-07-15T09:30:45', CAIRO)).toBe('2026-07-15T06:30:00.000Z');
  });

  it('preserves Z and offset ISO inputs as full UTC ISO strings', () => {
    expect(normalizeDeadlineInput('2026-10-20T18:00:00Z', CAIRO)).toBe('2026-10-20T18:00:00.000Z');
    expect(normalizeDeadlineInput('2026-01-15T12:00:00+02:00', CAIRO)).toBe('2026-01-15T10:00:00.000Z');
    expect(normalizeDeadlineInput('  2026-07-15T12:00:00-04:00  ', CAIRO)).toBe('2026-07-15T16:00:00.000Z');
  });

  it('throws Invalid deadline for empty, impossible, out-of-range, or unparseable inputs', () => {
    const invalidInputs = [
      '',
      '   ',
      '2026-02-31',
      '2026-01-15T25:00',
      '2026-01-15T10:61',
      '1999-12-31',
      '2101-01-01',
      'not-a-deadline',
      '2026/01/15'
    ];

    for (const bad of invalidInputs) {
      expect(() => normalizeDeadlineInput(bad, CAIRO)).toThrow(`Invalid deadline: ${bad}`);
    }
  });

  it('falls back to Africa/Cairo when given an invalid time zone', () => {
    expect(normalizeDeadlineInput('2026-07-15', 'Not/A_Zone')).toBe('2026-07-15T15:00:00.000Z');
    expect(normalizeDeadlineInput('2026-01-15T09:30', 'Invalid/Zone')).toBe('2026-01-15T07:30:00.000Z');
  });
});
