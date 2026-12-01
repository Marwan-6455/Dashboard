import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { app } from '../app.js';
import { setDbForTesting } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

const WS = 'ws_cindermarch';
const NOW = '2026-11-01T10:00:00.000Z';

describe('Role write restrictions and effective roles in /me', () => {
  let db: DatabaseSync;

  const auth = (userId: string) => devAuthHeaders(`${userId}@test.local`);

  const addUser = (id: string, roles: string[]) => {
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)
    `).run(id, id, id, `${id}@test.local`, JSON.stringify(roles), WS, NOW, NOW);
  };

  const addMember = (userId: string, role: string) => {
    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES (?, ?, ?, ?, 'active', 0, ?)
    `).run(`wm_${userId}`, WS, userId, role, NOW);
  };

  const userRoles = (userId: string) =>
    JSON.parse((db.prepare('SELECT roles FROM users WHERE id = ?').get(userId) as any).roles);
  const membershipRole = (userId: string) =>
    (db.prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get(WS, userId) as any).role;

  const patchTeamProfile = (callerId: string, targetId: string, body: Record<string, unknown>) =>
    request(app).patch(`/api/team/${targetId}`).set(auth(callerId)).send(body);

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);
    enableDevAuth();

    addUser('usr_owner', ['owner']);
    addUser('usr_super', []);
    addUser('usr_admin', []);
    addUser('usr_admin2', []);
    addUser('usr_target', ['developer']);
    addUser('usr_stale', ['admin']);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES (?, 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
    `).run(WS, NOW, NOW);

    addMember('usr_owner', 'owner');
    addMember('usr_super', 'super_admin');
    addMember('usr_admin', 'admin');
    addMember('usr_admin2', 'admin');
    addMember('usr_target', 'developer');
    addMember('usr_stale', 'team_member');
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
  });

  it('an admin cannot grant owner, super_admin or admin through the team PATCH', async () => {
    for (const role of ['owner', 'super_admin', 'admin']) {
      const res = await patchTeamProfile('usr_admin', 'usr_target', { roles: [role] });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Role cannot be granted here.');
      expect(userRoles('usr_target')).toEqual(['developer']);
    }
  });

  it('an admin cannot modify an owner, super_admin or admin target', async () => {
    for (const targetId of ['usr_owner', 'usr_super', 'usr_admin2']) {
      const res = await patchTeamProfile('usr_admin', targetId, { roles: ['developer'] });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('Not authorized to update this user.');
    }

    expect(userRoles('usr_owner')).toEqual(['owner']);
    expect(userRoles('usr_super')).toEqual([]);
    expect(userRoles('usr_admin2')).toEqual([]);
  });

  it('an owner can assign team_manager', async () => {
    const res = await patchTeamProfile('usr_owner', 'usr_target', { roles: ['team_manager'] });
    expect(res.status).toBe(200);
    expect(res.body.user.roles).toEqual(['team_manager']);
    expect(userRoles('usr_target')).toEqual(['team_manager']);
  });

  it('an admin cannot grant admin through changeMemberRole', async () => {
    const res = await request(app)
      .post('/api/admin/members/usr_target/role')
      .set(auth('usr_admin'))
      .send({ role: 'admin' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Only workspace owners or super admins can assign the admin role.');
    expect(membershipRole('usr_target')).toBe('developer');
  });

  it('an admin cannot change an admin target through changeMemberRole', async () => {
    const res = await request(app)
      .post('/api/admin/members/usr_admin2/role')
      .set(auth('usr_admin'))
      .send({ role: 'developer' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Access denied: Admins cannot change owner, super admin or admin accounts.');
    expect(membershipRole('usr_admin2')).toBe('admin');
  });

  it('/me for a stale users.roles admin with a team_member membership does not report admin', async () => {
    const res = await request(app).get('/api/auth/me').set(auth('usr_stale'));

    expect(res.status).toBe(200);
    expect(res.body.user.roles).toEqual(['team_member']);
    expect(res.body.user.roles).not.toContain('admin');
  });

  it('/me for an active admin reports admin and team_manager', async () => {
    const res = await request(app).get('/api/auth/me').set(auth('usr_admin'));

    expect(res.status).toBe(200);
    expect(res.body.user.roles).toEqual(['admin', 'team_manager']);
  });

  it('PATCH /profile reports the same effective roles as /me', async () => {
    const res = await request(app)
      .patch('/api/auth/profile')
      .set(auth('usr_stale'))
      .send({ displayName: 'Stale Admin' });

    expect(res.status).toBe(200);
    expect(res.body.user.roles).toEqual(['team_member']);
  });
});
