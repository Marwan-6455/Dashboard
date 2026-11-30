import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import request from 'supertest';
import { app } from '../app.js';
import { setDbForTesting } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { getEffectiveRoles } from '../services/effectiveRoles.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

const WS = 'ws_cindermarch';

describe('Effective roles from the active workspace membership', () => {
  let db: DatabaseSync;
  let reviewerApp: express.Express;

  const addUser = (id: string, roles: string[]) => {
    const now = '2026-11-01T10:00:00.000Z';
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)
    `).run(id, id, id, `${id}@test.local`, JSON.stringify(roles), WS, now, now);
  };

  const addMember = (
    id: string,
    userId: string,
    role: string,
    status = 'active',
    isSuspended = 0
  ) => {
    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES (?, ?, ?, ?, ?, ?, '2026-11-01T10:00:00.000Z')
    `).run(id, WS, userId, role, status, isSuspended);
  };

  const auth = (userId: string) => devAuthHeaders(`${userId}@test.local`);

  const patchGates = (userId: string) =>
    request(app).patch('/api/settings/gates').set(auth(userId)).send({});

  const reviewerRoute = (userId: string) =>
    request(reviewerApp).patch('/reviewer-only').set(auth(userId)).send({});

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);
    enableDevAuth();

    addUser('usr_owner', ['owner']);
    addUser('usr_super_admin', ['developer']);
    addUser('usr_admin', ['developer']);
    addUser('usr_team_manager', ['developer']);
    addUser('usr_stale_admin', ['admin']);
    addUser('usr_demoted', ['admin']);
    addUser('usr_developer', ['developer', 'reviewer']);
    addUser('usr_profile_roles', ['developer', 'reviewer', 'designer', 'qa', 'team_member', 'owner', 'super_admin', 'admin', 'team_manager']);
    addUser('usr_suspended', ['admin']);
    addUser('usr_pending', ['admin']);
    addUser('usr_rejected', ['admin']);
    addUser('usr_nonmember', ['admin']);

    const now = '2026-11-01T10:00:00.000Z';
    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES (?, 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
    `).run(WS, now, now);

    addMember('wm_owner', 'usr_owner', 'owner');
    addMember('wm_super_admin', 'usr_super_admin', 'super_admin');
    addMember('wm_admin', 'usr_admin', 'admin');
    addMember('wm_team_manager', 'usr_team_manager', 'team_manager');
    addMember('wm_stale_admin', 'usr_stale_admin', 'team_member');
    addMember('wm_demoted', 'usr_demoted', 'admin');
    addMember('wm_developer', 'usr_developer', 'developer');
    addMember('wm_profile_roles', 'usr_profile_roles', 'developer');
    addMember('wm_suspended', 'usr_suspended', 'admin', 'suspended', 1);
    addMember('wm_pending', 'usr_pending', 'admin', 'pending_approval');
    addMember('wm_rejected', 'usr_rejected', 'admin', 'rejected');

    reviewerApp = express();
    reviewerApp.use(express.json());
    reviewerApp.patch(
      '/reviewer-only',
      authMiddleware,
      requireRole(['reviewer']),
      (_req, res) => {
        res.json({ ok: true });
      }
    );
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
  });

  it('denies a user whose users.roles says admin but whose membership is team_member (403)', async () => {
    const res = await patchGates('usr_stale_admin');
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Access denied. Requires one of the following roles: admin');
  });

  it('loses admin access after demotion in workspace_members while users.roles stays admin', async () => {
    const allowed = await patchGates('usr_demoted');
    expect(allowed.status).toBe(200);

    db.prepare('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND user_id = ?')
      .run('team_member', WS, 'usr_demoted');

    const denied = await patchGates('usr_demoted');
    expect(denied.status).toBe(403);

    const user = db.prepare('SELECT roles FROM users WHERE id = ?').get('usr_demoted') as any;
    expect(JSON.parse(user.roles)).toEqual(['admin']);
  });

  it('denies suspended, pending_approval, rejected and non-member users', async () => {
    for (const userId of ['usr_suspended', 'usr_pending', 'usr_rejected', 'usr_nonmember']) {
      const res = await patchGates(userId);
      expect(res.status).toBe(403);
    }
  });

  it('allows an active admin and an active owner', async () => {
    expect((await patchGates('usr_admin')).status).toBe(200);
    expect((await patchGates('usr_owner')).status).toBe(200);
  });

  it('allows an active developer with reviewer in users.roles through a requireRole([reviewer]) route', async () => {
    const res = await reviewerRoute('usr_developer');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('denies the primary owner when their membership is suspended', async () => {
    db.prepare(`
      UPDATE workspace_members SET status = 'suspended', is_suspended = 1
      WHERE workspace_id = ? AND user_id = ?
    `).run(WS, 'usr_owner');

    const res = await patchGates('usr_owner');
    expect(res.status).toBe(403);
    expect(await getEffectiveRoles('usr_owner', WS, db)).toEqual(new Set());
  });

  it('returns the expected effective role sets for each tier', async () => {
    expect(await getEffectiveRoles('usr_owner', WS, db)).toEqual(
      new Set(['owner', 'super_admin', 'admin', 'team_manager'])
    );
    expect(await getEffectiveRoles('usr_super_admin', WS, db)).toEqual(
      new Set(['super_admin', 'admin', 'team_manager', 'developer'])
    );
    expect(await getEffectiveRoles('usr_admin', WS, db)).toEqual(
      new Set(['admin', 'team_manager', 'developer'])
    );
    expect(await getEffectiveRoles('usr_team_manager', WS, db)).toEqual(
      new Set(['team_manager', 'developer'])
    );
    expect(await getEffectiveRoles('usr_developer', WS, db)).toEqual(
      new Set(['developer', 'reviewer'])
    );
    expect(await getEffectiveRoles('usr_profile_roles', WS, db)).toEqual(
      new Set(['developer', 'reviewer', 'designer', 'qa', 'team_member'])
    );
    expect(await getEffectiveRoles('usr_stale_admin', WS, db)).toEqual(new Set(['team_member']));
    expect(await getEffectiveRoles('usr_nonmember', WS, db)).toEqual(new Set());
  });

  it('treats a primary owner with a team_member membership as owner', async () => {
    db.prepare('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND user_id = ?')
      .run('team_member', WS, 'usr_owner');

    expect(await getEffectiveRoles('usr_owner', WS, db)).toEqual(
      new Set(['owner', 'super_admin', 'admin', 'team_manager'])
    );
    expect((await patchGates('usr_owner')).status).toBe(200);
  });
});
