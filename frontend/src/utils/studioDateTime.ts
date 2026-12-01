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

/**
 * Describe how far a deadline is from now, e.g. `23h overdue`, `Due in 5h`.
 * Overdue hours are converted to whole days only after taking their absolute
 * value, so 23h shows hours and 30h shows one day.
 */
export function getRelativeDeadline(deadlineStr: string): RelativeDeadline {
  const due = new Date(deadlineStr).getTime();
  if (Number.isNaN(due)) {
    return { label: 'No date', severity: 'normal' };
  }

  const diffHours = Math.round((due - Date.now()) / (1000 * 60 * 60));

  if (diffHours < 0) {
    const absHours = Math.abs(diffHours);
    const overdueDays = Math.floor(absHours / 24);
    return {
      label: overdueDays === 0 ? `${absHours}h overdue` : `${overdueDays}d overdue`,
      severity: 'critical'
    };
  }
  if (diffHours <= 24) {
    return {
      label: diffHours === 0 ? 'Due now' : `Due in ${diffHours}h`,
      severity: 'warning'
    };
  }
  return {
    label: `Due in ${Math.round(diffHours / 24)}d`,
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
