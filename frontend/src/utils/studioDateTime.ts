export const DEFAULT_STUDIO_TIMEZONE = 'Africa/Cairo';

function parseStudioDate(isoString: string | null | undefined): Date | null {
  if (!isoString || typeof isoString !== 'string') return null;
  const trimmed = isoString.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Convert a UTC ISO timestamp into the `YYYY-MM-DDTHH:mm` value expected by a
 * `datetime-local` input, expressed in studio wall-clock time.
 */
export function utcIsoToStudioDatetimeLocal(
  isoString: string | null | undefined,
  timeZone = DEFAULT_STUDIO_TIMEZONE
): string {
  const date = parseStudioDate(isoString);
  if (!date) return '';

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);

  const values: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }

  // Some ICU builds report midnight as hour 24 when using hour12: false.
  const hour = values.hour === '24' ? '00' : values.hour;
  return `${values.year}-${values.month}-${values.day}T${hour}:${values.minute}`;
}

/**
 * Format a UTC ISO timestamp as a human-readable studio date and time,
 * e.g. `Oct 20, 2026, 06:00 PM`.
 */
export function formatStudioDateTime(
  isoString: string | null | undefined,
  timeZone = DEFAULT_STUDIO_TIMEZONE
): string {
  const date = parseStudioDate(isoString);
  if (!date) return '';

  return date.toLocaleString('en-US', {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });
}

export interface RelativeDeadline {
  label: string;
  severity: 'critical' | 'warning' | 'normal';
}

export interface DeadlineFields {
  deadline?: string | null;
  extended_deadline?: string | null;
}

/**
 * The approved extension supersedes the original deadline wherever a task's
 * effective schedule is displayed.
 */
export function getEffectiveDeadline(task: DeadlineFields): string | null {
  return task.extended_deadline || task.deadline || null;
}

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Human-readable span using whole units, rounded down except that a
 * sub-minute span never renders as `0m`.
 */
function formatSpan(absMs: number): string {
  if (absMs < HOUR_MS) {
    return `${Math.max(1, Math.floor(absMs / MINUTE_MS))}m`;
  }
  if (absMs < DAY_MS) {
    return `${Math.floor(absMs / HOUR_MS)}h`;
  }
  return `${Math.floor(absMs / DAY_MS)}d`;
}

/**
 * Describe how far a deadline is from now, e.g. `23h overdue`, `Due in 5h`.
 * Severity uses exact millisecond comparisons against the reference time;
 * rounding is applied only when producing the human-readable label.
 */
export function getRelativeDeadline(
  deadlineStr: string,
  referenceTimeMs: number = Date.now()
): RelativeDeadline {
  const due = new Date(deadlineStr).getTime();
  if (Number.isNaN(due)) {
    return { label: 'No date', severity: 'normal' };
  }

  const diffMs = due - referenceTimeMs;

  if (diffMs < 0) {
    return {
      label: `${formatSpan(Math.abs(diffMs))} overdue`,
      severity: 'critical'
    };
  }
  if (diffMs === 0) {
    return { label: 'Due now', severity: 'warning' };
  }
  if (diffMs <= DAY_MS) {
    return {
      label:
        diffMs < HOUR_MS
          ? `Due in ${Math.max(1, Math.floor(diffMs / MINUTE_MS))}m`
          : `Due in ${Math.floor(diffMs / HOUR_MS)}h`,
      severity: 'warning'
    };
  }
  return {
    label: `Due in ${Math.round(diffMs / DAY_MS)}d`,
    severity: 'normal'
  };
}

/**
 * Format a UTC ISO timestamp as a date-only studio string, e.g. `Oct 20, 2026`.
 */
export function formatStudioDate(
  isoString: string | null | undefined,
  timeZone = DEFAULT_STUDIO_TIMEZONE
): string {
  const date = parseStudioDate(isoString);
  if (!date) return '';

  return date.toLocaleDateString('en-US', {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}
