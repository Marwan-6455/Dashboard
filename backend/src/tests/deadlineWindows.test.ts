import { describe, it, expect } from 'vitest';
import { getDeadlineWindows } from '../utils/deadlineWindows.js';

const CAIRO = 'Africa/Cairo';

describe('getDeadlineWindows', () => {
  it('resolves Cairo local midnight correctly across an evening boundary', () => {
    const windows = getDeadlineWindows(new Date('2026-11-17T21:30:00Z'), CAIRO);

    expect(windows.nowIso).toBe('2026-11-17T21:30:00.000Z');
    expect(windows.startOfTodayIso).toBe('2026-11-16T22:00:00.000Z');
    expect(windows.startOfTomorrowIso).toBe('2026-11-17T22:00:00.000Z');
  });

  it('starts the week on the same Saturday for a Saturday midday', () => {
    const windows = getDeadlineWindows(new Date('2026-11-21T10:00:00Z'), CAIRO);

    expect(windows.startOfWeekIso).toBe('2026-11-20T22:00:00.000Z');
    expect(windows.endOfWeekIso).toBe('2026-11-27T22:00:00.000Z');
  });

  it('keeps Friday 23:30 inside the current week', () => {
    const now = new Date('2026-11-20T21:30:00Z');
    const windows = getDeadlineWindows(now, CAIRO);

    expect(Date.parse(now.toISOString()) >= Date.parse(windows.startOfWeekIso)).toBe(true);
    expect(Date.parse(now.toISOString()) < Date.parse(windows.endOfWeekIso)).toBe(true);
  });

  it('drops the previous Friday once Saturday 00:30 begins', () => {
    const windows = getDeadlineWindows(new Date('2026-11-20T22:30:00Z'), CAIRO);
    const previousFriday = Date.parse('2026-11-20T21:30:00.000Z');

    expect(windows.startOfWeekIso).toBe('2026-11-20T22:00:00.000Z');
    expect(previousFriday < Date.parse(windows.startOfWeekIso)).toBe(true);
    expect(previousFriday < Date.parse(windows.nowIso)).toBe(true);
  });

  it('uses calendar days across a Cairo DST switch (167-hour week)', () => {
    const windows = getDeadlineWindows(new Date('2026-04-22T10:00:00Z'), CAIRO);

    expect(windows.startOfWeekIso).toBe('2026-04-17T22:00:00.000Z');
    expect(windows.endOfWeekIso).toBe('2026-04-24T21:00:00.000Z');
    expect((Date.parse(windows.endOfWeekIso) - Date.parse(windows.startOfWeekIso)) / 3600000).toBe(167);
  });

  it('looks back to Saturday from a Wednesday', () => {
    const windows = getDeadlineWindows(new Date('2026-11-18T10:00:00Z'), CAIRO);

    expect(windows.startOfWeekIso).toBe('2026-11-13T22:00:00.000Z');
    expect(windows.endOfWeekIso).toBe('2026-11-20T22:00:00.000Z');
  });

  it('falls back to UTC for an invalid time zone instead of throwing', () => {
    const windows = getDeadlineWindows(new Date('2026-11-21T10:00:00Z'), 'Not/AZone');

    expect(windows.startOfTodayIso).toBe('2026-11-21T00:00:00.000Z');
    expect(windows.startOfTomorrowIso).toBe('2026-11-22T00:00:00.000Z');
    expect(windows.startOfWeekIso).toBe('2026-11-21T00:00:00.000Z');
    expect(windows.endOfWeekIso).toBe('2026-11-28T00:00:00.000Z');
  });

  it('pins Egypt spring DST transition day (2026-04-24, 23h day)', () => {
    const nowIso = '2026-04-24T10:00:00.000Z';
    const windows = getDeadlineWindows(new Date(nowIso), CAIRO);

    expect(windows.startOfTodayIso).toBe('2026-04-23T22:00:00.000Z');
    expect(windows.startOfTomorrowIso).toBe('2026-04-24T21:00:00.000Z');
    expect(windows.startOfWeekIso).toBe('2026-04-17T22:00:00.000Z');
    expect(windows.endOfWeekIso).toBe('2026-04-24T21:00:00.000Z');

    const dayHours = (Date.parse(windows.startOfTomorrowIso) - Date.parse(windows.startOfTodayIso)) / 3600000;
    expect(dayHours).toBe(23);
    expect(Date.parse(windows.startOfTodayIso)).toBeLessThanOrEqual(Date.parse('2026-04-23T22:00:00Z'));
    expect(Date.parse(windows.startOfTodayIso)).toBeGreaterThanOrEqual(Date.parse('2026-04-23T21:00:00Z'));
    expect(Date.parse(windows.startOfTodayIso)).toBeLessThanOrEqual(Date.parse(nowIso));
    expect(Date.parse(nowIso)).toBeLessThan(Date.parse(windows.startOfTomorrowIso));
  });

  it('pins Egypt fall DST transition day (2026-10-29, 25h day) and following day (2026-10-30, 24h day)', () => {
    const fallNowIso = '2026-10-29T10:00:00.000Z';
    const fallWindows = getDeadlineWindows(new Date(fallNowIso), CAIRO);

    expect(fallWindows.startOfTodayIso).toBe('2026-10-28T21:00:00.000Z');
    expect(fallWindows.startOfTomorrowIso).toBe('2026-10-29T22:00:00.000Z');
    expect(fallWindows.startOfWeekIso).toBe('2026-10-23T21:00:00.000Z');
    expect(fallWindows.endOfWeekIso).toBe('2026-10-30T22:00:00.000Z');
    expect((Date.parse(fallWindows.startOfTomorrowIso) - Date.parse(fallWindows.startOfTodayIso)) / 3600000).toBe(25);
    expect(Date.parse(fallWindows.startOfTodayIso)).toBeLessThanOrEqual(Date.parse(fallNowIso));
    expect(Date.parse(fallNowIso)).toBeLessThan(Date.parse(fallWindows.startOfTomorrowIso));

    const nextNowIso = '2026-10-30T10:00:00.000Z';
    const nextWindows = getDeadlineWindows(new Date(nextNowIso), CAIRO);

    expect(nextWindows.startOfTodayIso).toBe('2026-10-29T22:00:00.000Z');
    expect(nextWindows.startOfTomorrowIso).toBe('2026-10-30T22:00:00.000Z');
    expect(nextWindows.startOfWeekIso).toBe('2026-10-23T21:00:00.000Z');
    expect(nextWindows.endOfWeekIso).toBe('2026-10-30T22:00:00.000Z');
    expect((Date.parse(nextWindows.startOfTomorrowIso) - Date.parse(nextWindows.startOfTodayIso)) / 3600000).toBe(24);
    expect(Date.parse(nextWindows.startOfTodayIso)).toBeLessThanOrEqual(Date.parse(nextNowIso));
    expect(Date.parse(nextNowIso)).toBeLessThan(Date.parse(nextWindows.startOfTomorrowIso));
  });
});
