import React from 'react';
import { ShieldAlert, LogOut } from 'lucide-react';

export const AccessDeniedPage: React.FC = () => {
  return (
    <div
      style={{
        minHeight: '100vh',
        backgroundColor: 'var(--bg-black)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px'
      }}
    >
      <div
        className="card"
        style={{
          width: '100%',
          maxWidth: '460px',
          padding: '36px 32px',
          textAlign: 'center',
          boxShadow: '0 24px 48px rgba(0,0,0,0.85)'
        }}
      >
        <div
          style={{
            width: '56px',
            height: '56px',
            borderRadius: '50%',
            backgroundColor: 'rgba(239, 68, 68, 0.1)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            margin: '0 auto 16px',
            color: '#EF4444'
          }}
        >
          <ShieldAlert size={32} />
        </div>

        <h1
          style={{
            fontSize: '20px',
            fontWeight: 800,
            letterSpacing: '0.5px',
            color: 'var(--text-white)',
            marginBottom: '10px'
          }}
        >
          Workspace Access Denied
        </h1>

        <p
          style={{
            fontSize: '13px',
            color: 'var(--text-secondary)',
            lineHeight: 1.6,
            marginBottom: '24px'
          }}
        >
          Your email isn&apos;t registered in this workspace. Ask an admin to add it.
        </p>

        <a
          href="/cdn-cgi/access/logout"
          className="btn btn-primary"
          style={{
            width: '100%',
            justifyContent: 'center',
            height: '42px',
            fontSize: '14px',
            textDecoration: 'none'
          }}
        >
          <LogOut size={16} />
          Sign Out of Cloudflare Access
        </a>
      </div>
    </div>
  );
};
