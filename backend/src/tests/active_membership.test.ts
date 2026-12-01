import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.js';
import { TaskAuthService, assertActiveMember } from '../services/taskAuthService.js';
import { createTask, deleteTask, updateTask, updateTaskStatus } from '../services/taskService.js';

const WS = 'ws_cindermarch';
const INACTIVE_MESSAGE = 'Access denied: You are not an active member of this workspace.';

describe('Active workspace membership gate for task permissions', () => {
  let db: DatabaseSync;

  const addMember = (
    id: string,
    userId: string,
    role: string,
    status = 'active',
    isSuspended = 0
  ) => {
    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at, is_suspended)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, WS, userId, role, status, '2026-11-01T10:00:00.000Z', isSuspended);
  };

  const expectInactive = (perms: {
    isActiveMember: boolean;
    isApexOwner: boolean;
    isSuperAdmin: boolean;
    isTeamManager: boolean;
    isDeveloper: boolean;
    canManageAll: boolean;
    managedTeamIds: string[];
    managedProjectIds: string[];
  }) => {
    expect(perms.isActiveMember).toBe(false);
    expect(perms.isApexOwner).toBe(false);
    expect(perms.isSuperAdmin).toBe(false);
    expect(perms.isTeamManager).toBe(false);
    expect(perms.isDeveloper).toBe(false);
    expect(perms.canManageAll).toBe(false);
    expect(perms.managedTeamIds).toEqual([]);
    expect(perms.managedProjectIds).toEqual([]);
  };

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);

    const now = '2026-11-01T10:00:00.000Z';

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES
        ('usr_owner', 'owner', 'Owner', 'owner@test.local', '', '["owner"]', ?, ?),
        ('usr_admin', 'admin', 'Admin', 'admin@test.local', '', '["admin"]', ?, ?),
        ('usr_mgr', 'mgr', 'Manager', 'mgr@test.local', '', '["team_manager"]', ?, ?),
        ('usr_dev', 'dev', 'Developer', 'dev@test.local', '', '["developer"]', ?, ?),
        ('usr_susp', 'susp', 'Suspended Owner', 'susp@test.local', '', '["developer"]', ?, ?),
        ('usr_pending', 'pending', 'Pending', 'pending@test.local', '', '["developer"]', ?, ?),
        ('usr_rejected', 'rejected', 'Rejected', 'rejected@test.local', '', '["developer"]', ?, ?),
        ('usr_nonmember', 'nonmember', 'Non Member', 'nonmember@test.local', '', '["developer"]', ?, ?)
    `).run(now, now, now, now, now, now, now, now, now, now, now, now, now, now, now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES (?, 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
    `).run(WS, now, now);

    addMember('wm_owner', 'usr_owner', 'owner');
    addMember('wm_admin', 'usr_admin', 'admin');
    addMember('wm_mgr', 'usr_mgr', 'team_manager');
    addMember('wm_dev', 'usr_dev', 'developer');
    addMember('wm_susp', 'usr_susp', 'developer', 'suspended', 1);
    addMember('wm_pending', 'usr_pending', 'developer', 'pending_approval');
    addMember('wm_rejected', 'usr_rejected', 'developer', 'rejected');

    db.prepare(`
      INSERT INTO projects (id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'Terminal 6', 'Horror Game', 'Terminal6-Main@cindermarch', ?)
    `).run(now);

    // The suspended user owns a task of their own.
    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, workspace_id, owner_id, reviewer_id, priority, status, creator_id, created_at, updated_at)
      VALUES ('T-SUSP', 'Suspended owner task', 'd', 'terminal-6', ?, 'usr_susp', 'usr_dev', 'P1', 'In Progress', 'usr_mgr', ?, ?)
    `).run(WS, now, now);
  });

  afterEach(() => {
    db.close();
  });

  it('a suspended user who owns a task cannot change its status (403)', async () => {
    const perms = await TaskAuthService.getPermissions('usr_susp', WS, db);
    expectInactive(perms);

    const err = await updateTaskStatus('T-SUSP', 'Ready for Review', 'usr_susp', db).catch((e) => e);
    expect(err.statusCode).toBe(403);
    expect(err.message).toBe(INACTIVE_MESSAGE);
  });

  it('a non-member cannot change a task status (403)', async () => {
    expectInactive(await TaskAuthService.getPermissions('usr_nonmember', WS, db));

    const err = await updateTaskStatus('T-SUSP', 'Ready for Review', 'usr_nonmember', db).catch((e) => e);
    expect(err.statusCode).toBe(403);
    expect(err.message).toBe(INACTIVE_MESSAGE);
  });

  it('a pending_approval member cannot change a task status (403)', async () => {
    expectInactive(await TaskAuthService.getPermissions('usr_pending', WS, db));

    const err = await updateTaskStatus('T-SUSP', 'Ready for Review', 'usr_pending', db).catch((e) => e);
    expect(err.statusCode).toBe(403);
    expect(err.message).toBe(INACTIVE_MESSAGE);
  });

  it('a rejected member cannot change a task status (403)', async () => {
    expectInactive(await TaskAuthService.getPermissions('usr_rejected', WS, db));

    const err = await updateTaskStatus('T-SUSP', 'Ready for Review', 'usr_rejected', db).catch((e) => e);
    expect(err.statusCode).toBe(403);
    expect(err.message).toBe(INACTIVE_MESSAGE);
  });

  it('a primary owner with a suspended membership is denied', async () => {
    // usr_owner is the workspace's primary owner, but the membership itself is suspended.
    db.prepare(`
      UPDATE workspace_members SET status = 'suspended', is_suspended = 1 WHERE workspace_id = ? AND user_id = ?
    `).run(WS, 'usr_owner');

    expectInactive(await TaskAuthService.getPermissions('usr_owner', WS, db));

    const err = await updateTaskStatus('T-SUSP', 'Ready for Review', 'usr_owner', db).catch((e) => e);
    expect(err.statusCode).toBe(403);
    expect(err.message).toBe(INACTIVE_MESSAGE);
  });

  it('active developer, team manager, admin and owner behave as before', async () => {
    const owner = await TaskAuthService.getPermissions('usr_owner', WS, db);
    expect(owner).toEqual({
      userId: 'usr_owner',
      isActiveMember: true,
      isApexOwner: true,
      isSuperAdmin: false,
      isTeamManager: false,
      isDeveloper: false,
      canManageAll: true,
      managedTeamIds: [],
      managedProjectIds: [],
    });
    expect(owner.isApexOwner).toBe(true);
    expect(owner.canManageAll).toBe(true);

    const admin = await TaskAuthService.getPermissions('usr_admin', WS, db);
    expect(admin.isActiveMember).toBe(true);
    expect(admin.isSuperAdmin).toBe(true);
    expect(admin.isApexOwner).toBe(false);
    expect(admin.canManageAll).toBe(true);

    const now = '2026-11-01T10:00:00.000Z';
    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES ('team_mgr', ?, 'Managed Team', 'managed-team', 'Team managed by usr_mgr', 'usr_mgr', 'terminal-6', ?, ?)
    `).run(WS, now, now);

    const manager = await TaskAuthService.getPermissions('usr_mgr', WS, db);
    expect(manager.isActiveMember).toBe(true);
    expect(manager.isTeamManager).toBe(true);
    expect(manager.isDeveloper).toBe(false);
    expect(manager.canManageAll).toBe(false);

    const developer = await TaskAuthService.getPermissions('usr_dev', WS, db);
    expect(developer.isActiveMember).toBe(true);
    expect(developer.isDeveloper).toBe(true);
    expect(developer.isApexOwner).toBe(false);
    expect(developer.isSuperAdmin).toBe(false);
    expect(developer.isTeamManager).toBe(false);
    expect(developer.canManageAll).toBe(false);

    expect(() => assertActiveMember(owner)).not.toThrow();
    expect(() => assertActiveMember(developer)).not.toThrow();
  });

  it('creating, editing and deleting tasks is denied for inactive users', async () => {
    const taskData = { title: 'Nope', description: 'd', workspaceId: WS, teamId: null, projectId: 'terminal-6' };

    for (const actor of ['usr_susp', 'usr_pending', 'usr_rejected', 'usr_nonmember']) {
      const createErr = await createTask(taskData, actor, db).catch((e) => e);
      expect(createErr.statusCode).toBe(403);
      expect(createErr.message).toBe(INACTIVE_MESSAGE);

      const editErr = await updateTask('T-SUSP', { title: 'Renamed' }, actor, db).catch((e) => e);
      expect(editErr.statusCode).toBe(403);
      expect(editErr.message).toBe(INACTIVE_MESSAGE);

      const deleteErr = await deleteTask('T-SUSP', actor, db).catch((e) => e);
      expect(deleteErr.statusCode).toBe(403);
      expect(deleteErr.message).toBe(INACTIVE_MESSAGE);
    }

    // The task is untouched.
    const row = db.prepare('SELECT title, status FROM tasks WHERE id = ?').get('T-SUSP') as any;
    expect(row.title).toBe('Suspended owner task');
    expect(row.status).toBe('In Progress');
  });

  it('assertActiveMember throws a 403 carrying the active-member message', async () => {
    const inactive = await TaskAuthService.getPermissions('usr_nonmember', WS, db);
    expect(() => assertActiveMember(inactive)).toThrow(INACTIVE_MESSAGE);
    try {
      assertActiveMember(inactive);
      expect.unreachable('assertActiveMember should have thrown');
    } catch (err: any) {
      expect(err.statusCode).toBe(403);
      expect(err.message).toBe(INACTIVE_MESSAGE);
    }
  });
});
