import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { app } from '../app.js';
import { setDbForTesting } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

const WS = 'ws_cindermarch';
const NOW = '2026-11-01T10:00:00.000Z';

describe('Management routes use effective membership roles', () => {
  let db: DatabaseSync;

  const auth = (userId: string) => devAuthHeaders(`${userId}@test.local`);

  const addUser = (id: string, roles: string[]) => {
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)
    `).run(id, id, id === 'usr_target' ? 'Target User' : id, `${id}@test.local`, JSON.stringify(roles), WS, NOW, NOW);
  };

  const addMember = (userId: string, role: string, status = 'active', isSuspended = 0) => {
    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(`wm_${userId}`, WS, userId, role, status, isSuspended, NOW);
  };

  const teamCount = () =>
    (db.prepare('SELECT COUNT(*) AS c FROM teams').get() as any).c;
  const teamMember = (userId: string) =>
    db.prepare('SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?').get('team_core', userId);
  const membershipRole = (userId: string) =>
    (db.prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get(WS, userId) as any).role;
  const displayName = (userId: string) =>
    (db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId) as any).display_name;
  const invitationStatus = (id: string) =>
    (db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get(id) as any).status;
  const invitationCount = () =>
    (db.prepare('SELECT COUNT(*) AS c FROM workspace_invitations').get() as any).c;

  const createTeam = (userId: string, name = 'New Team') =>
    request(app).post('/api/team/teams').set(auth(userId)).send({ name });

  const addTeamMember = (userId: string, target = 'usr_extra') =>
    request(app).post('/api/team/team_core/members').set(auth(userId)).send({ userId: target });

  const removeTeamMember = (userId: string, target = 'usr_remove') =>
    request(app).delete(`/api/team/team_core/members/${target}`).set(auth(userId));

  const editProfile = (userId: string) =>
    request(app).patch('/api/team/usr_target').set(auth(userId)).send({ displayName: 'Renamed By Admin' });

  const revokeInvitation = (userId: string) =>
    request(app).delete('/api/auth/invitations/inv_revoke').set(auth(userId));

  const createInvitation = (userId: string, email: string, role: string) =>
    request(app).post('/api/auth/workspace/invite').set(auth(userId)).send({ email, role });

  const changeMemberRole = (userId: string) =>
    request(app).post('/api/admin/members/usr_target/role').set(auth(userId)).send({ role: 'reviewer' });

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);
    enableDevAuth();

    addUser('usr_owner', ['owner']);
    addUser('usr_stale', ['admin']);
    addUser('usr_admin', []);
    addUser('usr_target', ['developer']);
    addUser('usr_remove', ['developer']);
    addUser('usr_extra', ['developer']);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES (?, 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
    `).run(WS, NOW, NOW);

    addMember('usr_owner', 'owner');
    addMember('usr_stale', 'team_member');
    addMember('usr_admin', 'admin');
    addMember('usr_target', 'developer');
    addMember('usr_remove', 'developer');
    addMember('usr_extra', 'developer');

    db.prepare(`
      INSERT INTO projects (id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'Terminal 6', 'Main studio game', 'Terminal6@cindermarch', ?)
    `).run(NOW);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES ('team_core', ?, 'Core Team', 'core', 'Core team', 'usr_owner', 'terminal-6', ?, ?)
    `).run(WS, NOW, NOW);

    db.prepare(`
      INSERT INTO team_members (id, team_id, user_id, role, joined_at)
      VALUES ('tm_remove', 'team_core', 'usr_remove', 'member', ?)
    `).run(NOW);

    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, team_id, status, invited_by, created_at, expires_at)
      VALUES ('inv_revoke', ?, 'pending@test.local', 'tok_revoke', 'developer', NULL, 'pending', 'usr_owner', ?, ?)
    `).run(WS, NOW, '2027-11-01T10:00:00.000Z');
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
  });

  it('denies team and profile management to a users.roles admin with a team_member membership', async () => {
    expect((await createTeam('usr_stale')).status).toBe(403);
    expect(teamCount()).toBe(1);

    expect((await addTeamMember('usr_stale')).status).toBe(403);
    expect(teamMember('usr_extra')).toBeUndefined();

    expect((await removeTeamMember('usr_stale')).status).toBe(403);
    expect(teamMember('usr_remove')).toBeDefined();

    expect((await editProfile('usr_stale')).status).toBe(403);
    expect(displayName('usr_target')).toBe('Target User');
  });

  it('denies invitation management to a users.roles admin with a team_member membership', async () => {
    expect((await revokeInvitation('usr_stale')).status).toBe(403);
    expect(invitationStatus('inv_revoke')).toBe('pending');

    expect((await createInvitation('usr_stale', 'new@test.local', 'developer')).status).toBe(403);
    expect(invitationCount()).toBe(1);

    expect((await createInvitation('usr_stale', 'newadmin@test.local', 'admin')).status).toBe(403);
    expect(invitationCount()).toBe(1);
  });

  it('denies the admin member-management route to a users.roles admin with a team_member membership', async () => {
    expect((await changeMemberRole('usr_stale')).status).toBe(403);
    expect(membershipRole('usr_target')).toBe('developer');
  });

  it('allows an active admin membership with empty users.roles to manage teams and profiles', async () => {
    expect((await createTeam('usr_admin')).status).toBe(201);
    expect(teamCount()).toBe(2);

    expect((await addTeamMember('usr_admin')).status).toBe(200);
    expect(teamMember('usr_extra')).toBeDefined();

    expect((await removeTeamMember('usr_admin')).status).toBe(200);
    expect(teamMember('usr_remove')).toBeUndefined();

    expect((await editProfile('usr_admin')).status).toBe(200);
    expect(displayName('usr_target')).toBe('Renamed By Admin');
  });

  it('allows an active admin membership to revoke and create invitations, but not invite an admin', async () => {
    expect((await revokeInvitation('usr_admin')).status).toBe(200);
    expect(invitationStatus('inv_revoke')).toBe('revoked');

    const created = await createInvitation('usr_admin', 'new@test.local', 'developer');
    expect(created.status).toBe(201);
    expect(invitationCount()).toBe(2);

    const deniedAdmin = await createInvitation('usr_admin', 'newadmin@test.local', 'admin');
    expect(deniedAdmin.status).toBe(403);
    expect(deniedAdmin.body.error).toBe('Only workspace owners or super admins can invite admin accounts.');
    expect(invitationCount()).toBe(2);
  });

  it('allows an active admin membership to use the admin member-management route', async () => {
    const res = await changeMemberRole('usr_admin');
    expect(res.status).toBe(200);
    expect(membershipRole('usr_target')).toBe('reviewer');
  });

  it('an admin demoted in workspace_members loses every management action while users.roles stays empty', async () => {
    expect((await createTeam('usr_admin')).status).toBe(201);

    const before = db.prepare('SELECT roles FROM users WHERE id = ?').get('usr_admin') as any;
    expect(JSON.parse(before.roles)).toEqual([]);

    db.prepare('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND user_id = ?')
      .run('team_member', WS, 'usr_admin');

    const teamsBefore = teamCount();
    const invitationsBefore = invitationCount();

    expect((await createTeam('usr_admin')).status).toBe(403);
    expect((await addTeamMember('usr_admin')).status).toBe(403);
    expect((await removeTeamMember('usr_admin')).status).toBe(403);
    expect((await editProfile('usr_admin')).status).toBe(403);
    expect((await revokeInvitation('usr_admin')).status).toBe(403);
    expect((await createInvitation('usr_admin', 'after@test.local', 'developer')).status).toBe(403);
    expect((await changeMemberRole('usr_admin')).status).toBe(403);

    expect(teamCount()).toBe(teamsBefore);
    expect(invitationCount()).toBe(invitationsBefore);
    expect(teamMember('usr_extra')).toBeUndefined();
    expect(teamMember('usr_remove')).toBeDefined();
    expect(invitationStatus('inv_revoke')).toBe('pending');
    expect(membershipRole('usr_target')).toBe('developer');

    const after = db.prepare('SELECT roles FROM users WHERE id = ?').get('usr_admin') as any;
    expect(JSON.parse(after.roles)).toEqual([]);
  });
});
