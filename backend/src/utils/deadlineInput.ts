import { zonedTimeToUtc } from './deadlineWindows.js';

const DEFAULT_TIME_ZONE = 'Africa/Cairo';

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const ZONED_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/i;

function resolveTimeZone(timeZone: string): string {
  const requested = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: requested });
    return requested;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() + 1 === month &&
    check.getUTCDate() === day
  );
}

function invalidDeadlineError(input: string): Error {
  return new Error(`Invalid deadline: ${input}`);
}

/**
 * Normalize a deadline input ('YYYY-MM-DD', 'YYYY-MM-DDTHH:mm[:ss]', or zoned ISO)
 * into a full UTC ISO string using the studio time zone for wall-clock inputs.
 */
export function normalizeDeadlineInput(
  input: string,
  timeZone: string = process.env.STUDIO_TIMEZONE || DEFAULT_TIME_ZONE
): string {
  const trimmed = typeof input === 'string' ? input.trim() : '';
  if (!trimmed) {
    throw invalidDeadlineError(input);
  }

  const safeZone = resolveTimeZone(timeZone);

  const dateOnly = trimmed.match(DATE_ONLY_RE);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isValidCalendarDate(year, month, day)) {
      throw invalidDeadlineError(input);
    }
    return zonedTimeToUtc({ year, month, day }, 18, 0, safeZone).toISOString();
  }

  const localDt = trimmed.match(LOCAL_DATETIME_RE);
  if (localDt) {
    const year = Number(localDt[1]);
    const month = Number(localDt[2]);
    const day = Number(localDt[3]);
    const hour = Number(localDt[4]);
    const minute = Number(localDt[5]);
    const second = localDt[6] !== undefined ? Number(localDt[6]) : 0;

    if (
      !isValidCalendarDate(year, month, day) ||
      hour < 0 ||
      hour > 23 ||
      minute < 0 ||
      minute > 59 ||
      second < 0 ||
      second > 59
    ) {
      throw invalidDeadlineError(input);
    }

    return zonedTimeToUtc({ year, month, day }, hour, minute, safeZone).toISOString();
  }

  const zonedIso = trimmed.match(ZONED_ISO_RE);
  if (zonedIso) {
    const year = Number(zonedIso[1]);
    const month = Number(zonedIso[2]);
    const day = Number(zonedIso[3]);
    const hour = Number(zonedIso[4]);
    const minute = Number(zonedIso[5]);
    const second = zonedIso[6] !== undefined ? Number(zonedIso[6]) : 0;
    const offsetHour = zonedIso[7] !== undefined ? Number(zonedIso[7]) : 0;
    const offsetMin = zonedIso[8] !== undefined ? Number(zonedIso[8]) : 0;

    if (
      !isValidCalendarDate(year, month, day) ||
      hour < 0 ||
      hour > 23 ||
      minute < 0 ||
      minute > 59 ||
      second < 0 ||
      second > 59 ||
      offsetHour > 23 ||
      offsetMin > 59
    ) {
      throw invalidDeadlineError(input);
    }

    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw invalidDeadlineError(input);
    }
    const utcYear = parsed.getUTCFullYear();
    if (utcYear < 2000 || utcYear > 2100) {
      throw invalidDeadlineError(input);
    }
    return parsed.toISOString();
  }

  throw invalidDeadlineError(input);
}
