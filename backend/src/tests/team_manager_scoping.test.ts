import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { app } from '../app.js';
import { setDbForTesting } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import { TaskAuthService } from '../services/taskAuthService.js';
import { provisionInvitedUserByEmail } from '../services/invitationService.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

const WS = 'ws_cindermarch';
const NOW = '2026-11-01T10:00:00.000Z';
const EXPIRES = '2027-11-01T10:00:00.000Z';

describe('Strict team-manager scoping and 403 role permission failures', () => {
  let db: DatabaseSync;

  const addUser = (id: string, roles: string[] = []) => {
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

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);
    enableDevAuth();

    addUser('usr_owner', ['owner']);
    addUser('usr_admin', ['admin']);
    addUser('usr_admin2', ['admin']);
    addUser('usr_mgr', ['team_manager']);
    addUser('usr_mgr_only_team_col', ['team_manager']);
    addUser('usr_mgr_only_tm_row', ['team_manager']);
    addUser('usr_mgr_noteam', ['team_manager']);
    addUser('usr_dev', ['developer']);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES (?, 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
    `).run(WS, NOW, NOW);

    addMember('usr_owner', 'owner');
    addMember('usr_admin', 'admin');
    addMember('usr_admin2', 'admin');
    addMember('usr_mgr', 'team_manager');
    addMember('usr_mgr_only_team_col', 'team_manager');
    addMember('usr_mgr_only_tm_row', 'team_manager');
    addMember('usr_mgr_noteam', 'team_manager');
    addMember('usr_dev', 'developer');

    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES
        ('proj_a', ?, 'Project A', 'Desc A', 'repo-a', ?),
        ('proj_b', ?, 'Project B', 'Desc B', 'repo-b', ?)
    `).run(WS, NOW, WS, NOW);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES
        ('team_a', ?, 'Team A', 'team-a', 'Team A', 'usr_mgr', 'proj_a', ?, ?),
        ('team_b', ?, 'Team B', 'team-b', 'Team B', NULL, 'proj_b', ?, ?),
        ('team_c', ?, 'Team C', 'team-c', 'Team C', 'usr_mgr_only_team_col', 'proj_a', ?, ?)
    `).run(WS, NOW, NOW, WS, NOW, NOW, WS, NOW, NOW);

    db.prepare(`
      INSERT INTO team_members (id, team_id, user_id, role, joined_at)
      VALUES
        ('tm_mgr_a', 'team_a', 'usr_mgr', 'manager', ?),
        ('tm_mgr_b_member', 'team_b', 'usr_mgr', 'member', ?),
        ('tm_only_tm_row', 'team_b', 'usr_mgr_only_tm_row', 'manager', ?),
        ('tm_noteam_member', 'team_b', 'usr_mgr_noteam', 'member', ?)
    `).run(NOW, NOW, NOW, NOW);
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
  });

  it('a manager of one team manages only that team and only that team project', async () => {
    const perms = await TaskAuthService.getPermissions('usr_mgr', WS, db);
    expect(perms.isTeamManager).toBe(true);
    expect(perms.isDeveloper).toBe(false);
    expect(perms.canManageAll).toBe(false);
    expect(perms.managedTeamIds).toEqual(['team_a']);
    expect(perms.managedProjectIds).toEqual(['proj_a']);

    const canCreateOwn = await TaskAuthService.verifyCanCreateTask('usr_mgr', { workspaceId: WS, teamId: 'team_a', projectId: 'proj_a' }, db);
    expect(canCreateOwn.allowed).toBe(true);

    const cannotCreateOtherTeam = await TaskAuthService.verifyCanCreateTask('usr_mgr', { workspaceId: WS, teamId: 'team_b', projectId: 'proj_b' }, db);
    expect(cannotCreateOtherTeam.allowed).toBe(false);
  });

  it('a manager via teams.manager_id only manages that team and its project', async () => {
    const perms = await TaskAuthService.getPermissions('usr_mgr_only_team_col', WS, db);
    expect(perms.isTeamManager).toBe(true);
    expect(perms.isDeveloper).toBe(false);
    expect(perms.managedTeamIds).toEqual(['team_c']);
    expect(perms.managedProjectIds).toEqual(['proj_a']);
  });

  it('a manager via team_members.role = manager only manages that team and its project', async () => {
    const perms = await TaskAuthService.getPermissions('usr_mgr_only_tm_row', WS, db);
    expect(perms.isTeamManager).toBe(true);
    expect(perms.isDeveloper).toBe(false);
    expect(perms.managedTeamIds).toEqual(['team_b']);
    expect(perms.managedProjectIds).toEqual(['proj_b']);
  });

  it('a manager with no team gets isTeamManager false, isDeveloper true, empty arrays, and cannot create or edit tasks outside their rights', async () => {
    const perms = await TaskAuthService.getPermissions('usr_mgr_noteam', WS, db);
    expect(perms.isTeamManager).toBe(false);
    expect(perms.isDeveloper).toBe(true);
    expect(perms.managedTeamIds).toEqual([]);
    expect(perms.managedProjectIds).toEqual([]);

    const createRes = await TaskAuthService.verifyCanCreateTask('usr_mgr_noteam', { workspaceId: WS, teamId: 'team_b', projectId: 'proj_b' }, db);
    expect(createRes.allowed).toBe(false);
    expect(createRes.statusCode).toBe(403);

    const editRes = await TaskAuthService.verifyCanEditTask(
      'usr_mgr_noteam',
      { id: 'T-1', workspace_id: WS, team_id: 'team_b', project_id: 'proj_b', owner_id: 'usr_dev', reviewer_id: 'usr_dev' },
      { title: 'Updated' },
      db
    );
    expect(editRes.allowed).toBe(false);
    expect(editRes.statusCode).toBe(403);
  });

  it('an invited team_manager with team_id ends up managing that team', async () => {
    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, team_id, status, invited_by, created_at, expires_at)
      VALUES ('inv_tm', ?, 'new.manager@test.local', 'tok_tm', 'team_manager', 'team_b', 'pending', 'usr_owner', ?, ?)
    `).run(WS, NOW, EXPIRES);

    const user = await provisionInvitedUserByEmail('new.manager@test.local', db);
    expect(user).not.toBeNull();

    const tmRow = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get('team_b', user!.id) as { role: string };
    expect(tmRow.role).toBe('manager');

    const perms = await TaskAuthService.getPermissions(user!.id, WS, db);
    expect(perms.isTeamManager).toBe(true);
    expect(perms.isDeveloper).toBe(false);
    expect(perms.managedTeamIds).toEqual(['team_b']);
    expect(perms.managedProjectIds).toEqual(['proj_b']);
  });

  it('an invited developer with team_id does not manage that team', async () => {
    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, team_id, status, invited_by, created_at, expires_at)
      VALUES ('inv_dev', ?, 'new.dev@test.local', 'tok_dev', 'developer', 'team_b', 'pending', 'usr_owner', ?, ?)
    `).run(WS, NOW, EXPIRES);

    const user = await provisionInvitedUserByEmail('new.dev@test.local', db);
    expect(user).not.toBeNull();

    const tmRow = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get('team_b', user!.id) as { role: string };
    expect(tmRow.role).toBe('member');

    const perms = await TaskAuthService.getPermissions(user!.id, WS, db);
    expect(perms.isTeamManager).toBe(false);
    expect(perms.isDeveloper).toBe(true);
    expect(perms.managedTeamIds).toEqual([]);
    expect(perms.managedProjectIds).toEqual([]);
  });

  it('an admin still manages everything', async () => {
    const perms = await TaskAuthService.getPermissions('usr_admin', WS, db);
    expect(perms.isSuperAdmin).toBe(true);
    expect(perms.canManageAll).toBe(true);
    expect(perms.isTeamManager).toBe(false);
    expect(perms.isDeveloper).toBe(false);
    expect(perms.managedTeamIds).toEqual(['team_a', 'team_b', 'team_c']);
    expect(perms.managedProjectIds).toEqual(['proj_a', 'proj_b']);
  });

  it('changeMemberRole by an admin on an admin target returns 403 at the route', async () => {
    const res = await request(app)
      .post('/api/admin/members/usr_admin2/role')
      .set(devAuthHeaders('usr_admin@test.local'))
      .send({ role: 'developer' });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Access denied: Admins cannot change owner, super admin or admin accounts.');
  });

  it('a manager through team_members.role = manager can add and remove members on their team', async () => {
    const addRes = await request(app)
      .post('/api/team/team_b/members')
      .set(devAuthHeaders('usr_mgr_only_tm_row@test.local'))
      .send({ userId: 'usr_dev', role: 'member' });

    expect(addRes.status).toBe(200);
    expect(addRes.body.success).toBe(true);

    const rowAfterAdd = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get('team_b', 'usr_dev') as { role: string } | undefined;
    expect(rowAfterAdd?.role).toBe('member');

    const delRes = await request(app)
      .delete('/api/team/team_b/members/usr_dev')
      .set(devAuthHeaders('usr_mgr_only_tm_row@test.local'));

    expect(delRes.status).toBe(200);
    expect(delRes.body.success).toBe(true);

    const rowAfterDel = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get('team_b', 'usr_dev');
    expect(rowAfterDel).toBeUndefined();
  });

  it('a manager through team_members.role = manager cannot add or remove members on another team', async () => {
    const addRes = await request(app)
      .post('/api/team/team_a/members')
      .set(devAuthHeaders('usr_mgr_only_tm_row@test.local'))
      .send({ userId: 'usr_dev', role: 'member' });

    expect(addRes.status).toBe(403);
    expect(addRes.body.error).toBe('Only workspace admins or the team manager can assign team members.');

    const delRes = await request(app)
      .delete('/api/team/team_a/members/usr_mgr')
      .set(devAuthHeaders('usr_mgr_only_tm_row@test.local'));

    expect(delRes.status).toBe(403);
    expect(delRes.body.error).toBe('Not authorized to remove members from this team.');
  });

  it('a suspended teams.manager_id user cannot manage members', async () => {
    db.prepare(`
      UPDATE workspace_members SET status = 'suspended', is_suspended = 1 WHERE workspace_id = ? AND user_id = ?
    `).run(WS, 'usr_mgr');

    const addRes = await request(app)
      .post('/api/team/team_a/members')
      .set(devAuthHeaders('usr_mgr@test.local'))
      .send({ userId: 'usr_dev', role: 'member' });
    expect(addRes.status).toBe(403);

    const delRes = await request(app)
      .delete('/api/team/team_a/members/usr_dev')
      .set(devAuthHeaders('usr_mgr@test.local'));
    expect(delRes.status).toBe(403);

    const patchRes = await request(app)
      .patch('/api/team/team_a')
      .set(devAuthHeaders('usr_mgr@test.local'))
      .send({ name: 'Renamed' });
    expect(patchRes.status).toBe(403);
  });

  it('a manager with teams cannot create a task for a team they do not manage or a project they do not manage', async () => {
    const wrongTeam = await TaskAuthService.verifyCanCreateTask(
      'usr_mgr',
      { workspaceId: WS, teamId: 'team_b', projectId: 'proj_a' },
      db
    );
    expect(wrongTeam.allowed).toBe(false);
    expect(wrongTeam.statusCode).toBe(403);

    const wrongProject = await TaskAuthService.verifyCanCreateTask(
      'usr_mgr',
      { workspaceId: WS, teamId: 'team_a', projectId: 'proj_b' },
      db
    );
    expect(wrongProject.allowed).toBe(false);
    expect(wrongProject.statusCode).toBe(403);
  });

  it('task-without-team allows create, edit and delete in managed project', async () => {
    const createNoTeam = await TaskAuthService.verifyCanCreateTask(
      'usr_mgr',
      { workspaceId: WS, teamId: null, projectId: 'proj_a' },
      db
    );
    expect(createNoTeam.allowed).toBe(true);

    const editNoTeam = await TaskAuthService.verifyCanEditTask(
      'usr_mgr',
      { id: 'T-NOTEAM', workspace_id: WS, team_id: null, project_id: 'proj_a', owner_id: 'usr_dev', reviewer_id: 'usr_dev' },
      { title: 'Updated' },
      db
    );
    expect(editNoTeam.allowed).toBe(true);

    const deleteNoTeam = await TaskAuthService.verifyCanDeleteTask(
      'usr_mgr',
      { id: 'T-NOTEAM', workspace_id: WS, team_id: null, project_id: 'proj_a', owner_id: 'usr_dev', reviewer_id: 'usr_dev' },
      db
    );
    expect(deleteNoTeam.allowed).toBe(true);
  });

  it('a manager cannot delete a task whose team_id they do not manage', async () => {
    const res = await TaskAuthService.verifyCanDeleteTask(
      'usr_mgr',
      { id: 'T-OTHER-TEAM', workspace_id: WS, team_id: 'team_b', project_id: 'proj_a', owner_id: 'usr_dev', reviewer_id: 'usr_dev' },
      db
    );
    expect(res.allowed).toBe(false);
    expect(res.statusCode).toBe(403);
  });

  it('a manager cannot delete a team-less task in an unmanaged project', async () => {
    const res = await TaskAuthService.verifyCanDeleteTask(
      'usr_mgr',
      { id: 'T-UNMANAGED-PROJ', workspace_id: WS, team_id: null, project_id: 'proj_b', owner_id: 'usr_dev', reviewer_id: 'usr_dev' },
      db
    );
    expect(res.allowed).toBe(false);
    expect(res.statusCode).toBe(403);
  });

  it('a manager cannot delete a task with a managed team_id but an unmanaged project_id', async () => {
    const res = await TaskAuthService.verifyCanDeleteTask(
      'usr_mgr',
      { id: 'T-MIXED', workspace_id: WS, team_id: 'team_a', project_id: 'proj_b', owner_id: 'usr_dev', reviewer_id: 'usr_dev' },
      db
    );
    expect(res.allowed).toBe(false);
    expect(res.statusCode).toBe(403);
  });

  it('a suspended manager cannot delete a task', async () => {
    db.prepare(`
      UPDATE workspace_members SET status = 'suspended', is_suspended = 1 WHERE workspace_id = ? AND user_id = ?
    `).run(WS, 'usr_mgr');

    const res = await TaskAuthService.verifyCanDeleteTask(
      'usr_mgr',
      { id: 'T-SUSP-MGR', workspace_id: WS, team_id: 'team_a', project_id: 'proj_a', owner_id: 'usr_dev', reviewer_id: 'usr_dev' },
      db
    );
    expect(res.allowed).toBe(false);
    expect(res.statusCode).toBe(403);
  });

  it('a developer cannot delete a task', async () => {
    const res = await TaskAuthService.verifyCanDeleteTask(
      'usr_dev',
      { id: 'T-DEV', workspace_id: WS, team_id: 'team_a', project_id: 'proj_a', owner_id: 'usr_dev', reviewer_id: 'usr_dev' },
      db
    );
    expect(res.allowed).toBe(false);
    expect(res.statusCode).toBe(403);
  });
});
