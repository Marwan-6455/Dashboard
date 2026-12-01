// Dev-only identity override. The selected email is sent as x-dev-user-email so
// the backend can switch users in local development. Every storage access is
// guarded: a blocked/unavailable localStorage simply means "no override".
const DEV_USER_EMAIL_STORAGE_KEY = 'cindermarch_dev_user_email';

export function getDevUserEmailOverride(): string {
  try {
    const stored = localStorage.getItem(DEV_USER_EMAIL_STORAGE_KEY);
    return stored ? stored.trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

export function setDevUserEmailOverride(email: string): void {
  try {
    const value = email.trim().toLowerCase();
    if (value) {
      localStorage.setItem(DEV_USER_EMAIL_STORAGE_KEY, value);
    } else {
      localStorage.removeItem(DEV_USER_EMAIL_STORAGE_KEY);
    }
  } catch {
    // Ignore storage failures; the backend DEV_USER_EMAIL still applies.
  }
}
