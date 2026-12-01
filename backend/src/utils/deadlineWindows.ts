const DEFAULT_TIME_ZONE = 'Africa/Cairo';

// Number of days to subtract to reach the most recent Saturday.
const DAYS_SINCE_SATURDAY: Record<string, number> = {
  Sat: 0,
  Sun: 1,
  Mon: 2,
  Tue: 3,
  Wed: 4,
  Thu: 5,
  Fri: 6
};

export interface DeadlineWindows {
  nowIso: string;
  startOfTodayIso: string;
  startOfTomorrowIso: string;
  startOfWeekIso: string;
  endOfWeekIso: string;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });

  const result: Record<string, number> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      result[part.type] = Number(part.value);
    }
  }

  return result as unknown as ZonedParts;
}

function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = getZonedParts(date, timeZone);
  const wallClockAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  // Ignore milliseconds so the offset is an exact whole-second value.
  const actualUtc = date.getTime() - date.getMilliseconds();
  return wallClockAsUtc - actualUtc;
}

// Converts a local calendar date and time in the given time zone to its UTC instant.
// The offset is recalculated at each candidate instant so DST switches are
// handled without hard-coding a fixed offset.
export function zonedTimeToUtc(
  date: CalendarDate,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const wallClockAsUtc = Date.UTC(date.year, date.month - 1, date.day, hour, minute, 0);
  let candidate = wallClockAsUtc;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const offset = getTimeZoneOffsetMs(new Date(candidate), timeZone);
    const next = wallClockAsUtc - offset;
    if (next === candidate) {
      break;
    }
    candidate = next;
  }

  return new Date(candidate);
}

function zonedMidnightToUtc(date: CalendarDate, timeZone: string): Date {
  return zonedTimeToUtc(date, 0, 0, timeZone);
}

function addCalendarDays(date: CalendarDate, days: number): CalendarDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day));
  shifted.setUTCDate(shifted.getUTCDate() + days);

  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate()
  };
}

function computeWindows(now: Date, timeZone: string): DeadlineWindows {
  const parts = getZonedParts(now, timeZone);
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone }).format(now);
  const daysSinceSaturday = DAYS_SINCE_SATURDAY[weekday] ?? 0;

  const today: CalendarDate = { year: parts.year, month: parts.month, day: parts.day };
  const tomorrow = addCalendarDays(today, 1);
  const weekStart = addCalendarDays(today, -daysSinceSaturday);
  const weekEnd = addCalendarDays(today, -daysSinceSaturday + 7);

  return {
    nowIso: now.toISOString(),
    startOfTodayIso: zonedMidnightToUtc(today, timeZone).toISOString(),
    startOfTomorrowIso: zonedMidnightToUtc(tomorrow, timeZone).toISOString(),
    startOfWeekIso: zonedMidnightToUtc(weekStart, timeZone).toISOString(),
    endOfWeekIso: zonedMidnightToUtc(weekEnd, timeZone).toISOString()
  };
}

/**
 * Returns deadline window boundaries as ISO UTC strings.
 * The week runs Saturday 00:00 to the following Saturday 00:00 in the studio
 * time zone, so Friday 23:59:59 is the last included moment.
 */
export function getDeadlineWindows(
  now: Date = new Date(),
  timeZone: string = process.env.STUDIO_TIMEZONE || DEFAULT_TIME_ZONE
): DeadlineWindows {
  const safeNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const requestedZone = typeof timeZone === 'string' && timeZone.trim() ? timeZone : DEFAULT_TIME_ZONE;

  try {
    return computeWindows(safeNow, requestedZone);
  } catch {
    // Invalid input (e.g. an unknown time zone) must never break callers.
    return computeWindows(safeNow, 'UTC');
  }
}
