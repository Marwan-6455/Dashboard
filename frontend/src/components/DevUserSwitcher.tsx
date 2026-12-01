import React, { useState } from 'react';
import { getDevUserEmailOverride, setDevUserEmailOverride } from '../api/devUser.js';
import { useAuth } from '../context/AuthContext.js';

const DEV_USER_OPTIONS = [
  'owner@example.test',
  'lead@example.test',
  'yehia@example.test',
  'joe@example.test'
];
const OTHER_OPTION = '__other__';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Local-development-only identity switcher. Rendered from a dev-only branch in
 * App, so production builds never include it.
 */
export const DevUserSwitcher: React.FC = () => {
  const { user } = useAuth();
  const [storedEmail] = useState<string>(() => getDevUserEmailOverride());
  const currentEmail = (storedEmail || user?.email || '').trim().toLowerCase();

  const value = currentEmail || DEV_USER_OPTIONS[0];
  const hasCustomEmail = Boolean(currentEmail && !DEV_USER_OPTIONS.includes(currentEmail));

  const handleChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const next = event.target.value;

    if (next === OTHER_OPTION) {
      const entered = window.prompt(
        'Dev user email',
        currentEmail || DEV_USER_OPTIONS[0]
      );
      if (entered === null) {
        return;
      }

      const email = entered.trim().toLowerCase();
      if (!EMAIL_RE.test(email)) {
        window.alert(`"${entered.trim()}" is not a valid email address.`);
        return;
      }

      setDevUserEmailOverride(email);
    } else {
      setDevUserEmailOverride(next);
    }

    window.location.reload();
  };

  return (
    <div
      style={{
        position: 'fixed',
        left: '12px',
        bottom: '12px',
        zIndex: 1000,
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '6px 10px',
        borderRadius: '6px',
        border: '1px solid var(--border-subtle, #333)',
        backgroundColor: 'rgba(0, 0, 0, 0.75)',
        color: 'var(--text-secondary, #ccc)',
        fontFamily: 'var(--font-mono, monospace)',
        fontSize: '11px'
      }}
    >
      <label htmlFor="dev-user-switcher">Dev user</label>
      <select
        id="dev-user-switcher"
        value={value}
        onChange={handleChange}
        style={{
          background: 'transparent',
          color: 'var(--text-white, #fff)',
          border: '1px solid var(--border-subtle, #333)',
          borderRadius: '4px',
          padding: '2px 4px',
          fontFamily: 'inherit',
          fontSize: 'inherit'
        }}
      >
        {DEV_USER_OPTIONS.map((email) => (
          <option key={email} value={email}>
            {email}
          </option>
        ))}
        {hasCustomEmail && (
          <option value={currentEmail}>{currentEmail}</option>
        )}
        <option value={OTHER_OPTION}>Other…</option>
      </select>
    </div>
  );
};
