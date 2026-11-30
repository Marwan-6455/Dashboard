export const SAFE_URL_ERROR_MESSAGE = 'Only http and https links are allowed.';

export function parseHttpUrl(value: unknown, maxLength = 2048): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function normalizeOptionalHttpUrl(
  value: unknown,
  maxLength = 2048
): { valid: true; url: string | null } | { valid: false; error: string } {
  if (value === undefined || value === null) {
    return { valid: true, url: null };
  }
  if (typeof value === 'string' && value.trim() === '') {
    return { valid: true, url: null };
  }
  const parsed = parseHttpUrl(value, maxLength);
  if (!parsed) {
    return { valid: false, error: SAFE_URL_ERROR_MESSAGE };
  }
  return { valid: true, url: parsed };
}
