import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';
import { SCHEMA_SQL } from '../db/schema.js';
import { getDb } from '../db/connection.js';
import { createSession } from '../middleware/auth.js';
import { app } from '../app.js';

describe('Authentication & Protected Endpoints', () => {
  beforeEach(() => {
    const db = getDb();
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);

    const now = new Date().toISOString();
    const hash = bcrypt.hashSync('Terminal6#Studio', 10);

    // Ensure users table has lead test user
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES ('usr_lead', 'lead', 'Engine Lead', 'lead@cindermarch.internal', ?, '["admin","developer","reviewer"]', ?, ?)
      ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash, roles = excluded.roles
    `).run(hash, now, now);

    // Ensure the test user has an active workspace membership
    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_lead', 'usr_lead', ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at, is_suspended)
      VALUES ('wm_lead_auth_test', 'ws_cindermarch', 'usr_lead', 'admin', 'active', ?, 0)
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = 'admin', status = 'active', is_suspended = 0
    `).run(now);
  });

  it('rejects unauthenticated requests to protected endpoints with 401', async () => {
    const res = await request(app).get('/api/tasks');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/Authentication required/);
  });

  it('authenticates with correct credentials and returns session & csrf cookies', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'lead', password: 'Terminal6#Studio' });

    expect(res.status).toBe(200);
    expect(res.body.user).toBeTruthy();
    expect(res.body.user.username).toBe('lead');
    expect(res.body.csrfToken).toBeTruthy();

    const cookies = res.headers['set-cookie'];
    expect(cookies).toBeDefined();
    expect(cookies.some((c: string) => c.includes('cm_session'))).toBe(true);
    expect(cookies.some((c: string) => c.includes('cm_csrf'))).toBe(true);
  });

  it('rejects incorrect password with 401', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'lead', password: 'WrongPassword' });

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/Invalid username or password/);
  });

  describe('CSRF enforcement for cookie-authenticated mutations', () => {
    const taskBody = {
      title: 'CSRF protection test task',
      description: 'Created while verifying CSRF enforcement in auth middleware.'
    };

    it('rejects a cookie session POST without an x-csrf-token header', async () => {
      const { sessionToken } = createSession('usr_lead');

      const res = await request(app)
        .post('/api/tasks')
        .set('Cookie', `cm_session=${sessionToken}`)
        .send(taskBody);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'Invalid or missing CSRF token.' });
    });

    it('rejects a cookie session POST with a wrong x-csrf-token header', async () => {
      const { sessionToken } = createSession('usr_lead');

      const res = await request(app)
        .post('/api/tasks')
        .set('Cookie', `cm_session=${sessionToken}`)
        .set('x-csrf-token', 'not-the-right-token')
        .send(taskBody);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'Invalid or missing CSRF token.' });
    });

    it('accepts a cookie session POST with the matching x-csrf-token header', async () => {
      const { sessionToken, csrfToken } = createSession('usr_lead');

      const res = await request(app)
        .post('/api/tasks')
        .set('Cookie', `cm_session=${sessionToken}`)
        .set('x-csrf-token', csrfToken)
        .send(taskBody);

      expect(res.status).toBe(201);
      expect(res.body.task).toBeTruthy();
    });

    it('rejects when only the cm_csrf cookie is sent without the header', async () => {
      const { sessionToken, csrfToken } = createSession('usr_lead');

      const res = await request(app)
        .post('/api/tasks')
        .set('Cookie', [`cm_session=${sessionToken}`, `cm_csrf=${csrfToken}`])
        .send(taskBody);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'Invalid or missing CSRF token.' });
    });

    it('allows an x-session-token POST without a CSRF header', async () => {
      const { sessionToken } = createSession('usr_lead');

      const res = await request(app)
        .post('/api/tasks')
        .set('x-session-token', sessionToken)
        .send(taskBody);

      expect(res.status).toBe(201);
      expect(res.body.task).toBeTruthy();
    });

    it('leaves GET requests unaffected by CSRF enforcement', async () => {
      const { sessionToken } = createSession('usr_lead');

      const res = await request(app)
        .get('/api/tasks')
        .set('Cookie', `cm_session=${sessionToken}`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.tasks)).toBe(true);
    });
  });
});
