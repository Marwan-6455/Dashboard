import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { SCHEMA_SQL } from '../db/schema.js';
import { getDb } from '../db/connection.js';
import { app } from '../app.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

describe('Authentication & Protected Endpoints', () => {
  beforeEach(() => {
    enableDevAuth();
    const db = getDb();
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);

    const now = new Date().toISOString();

    // Ensure users table has lead test user
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES ('usr_lead', 'lead', 'Engine Lead', 'lead@cindermarch.internal', '', '["admin","developer","reviewer"]', ?, ?)
      ON CONFLICT(id) DO UPDATE SET email = excluded.email, roles = excluded.roles
    `).run(now, now);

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

    db.prepare(`
      INSERT OR IGNORE INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'ws_cindermarch', 'Terminal 6', 'Horror Game', 'Terminal6-Main@cindermarch', ?)
    `).run(now);
  });

  it('rejects unauthenticated requests to protected endpoints with 401', async () => {
    const res = await request(app).get('/api/tasks');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/Authentication required/);
  });

  it('authenticates in dev mode via x-dev-user-email and returns user on /api/auth/me', async () => {
    const res = await request(app)
      .get('/api/auth/me')
      .set(devAuthHeaders('lead@cindermarch.internal'));

    expect(res.status).toBe(200);
    expect(res.body.user).toBeTruthy();
    expect(res.body.user.username).toBe('lead');
  });

  it('ignores x-dev-user-email and returns 401 when ALLOW_DEV_AUTH is not enabled', async () => {
    delete process.env.ALLOW_DEV_AUTH;

    const res = await request(app)
      .get('/api/auth/me')
      .set(devAuthHeaders('lead@cindermarch.internal'));

    expect(res.status).toBe(401);
  });

  describe('Origin and custom header enforcement for mutations', () => {
    const taskBody = {
      title: 'CSRF protection test task',
      description: 'Created while verifying CSRF enforcement in auth middleware.'
    };

    it('rejects a POST without an Origin header', async () => {
      const res = await request(app)
        .post('/api/tasks')
        .set('x-dev-user-email', 'lead@cindermarch.internal')
        .set('x-cindermarch-request', '1')
        .send(taskBody);

      expect(res.status).toBe(403);
    });

    it('rejects a POST without x-cindermarch-request header', async () => {
      const res = await request(app)
        .post('/api/tasks')
        .set('x-dev-user-email', 'lead@cindermarch.internal')
        .set('Origin', 'http://localhost:5173')
        .send(taskBody);

      expect(res.status).toBe(403);
    });

    it('accepts a POST with devAuthHeaders', async () => {
      const res = await request(app)
        .post('/api/tasks')
        .set(devAuthHeaders('lead@cindermarch.internal'))
        .send(taskBody);

      expect(res.status).toBe(201);
      expect(res.body.task).toBeTruthy();
    });

    it('leaves GET requests unaffected by mutation header enforcement', async () => {
      const res = await request(app)
        .get('/api/tasks')
        .set('x-dev-user-email', 'lead@cindermarch.internal');

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.tasks)).toBe(true);
    });
  });
});
