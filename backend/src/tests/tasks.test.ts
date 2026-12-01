import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.js';
import { createTask, generateTaskId, toggleAcceptanceCriterion, updateTask } from '../services/taskService.js';

describe('Task Management & Safe Sequential ID Generation', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);

    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES 
        ('usr_lead', 'lead', 'Engine Lead', 'lead@cindermarch.internal', 'hash', '["admin","developer"]', ?, ?)
    `).run(now, now);

    // Workspace + active membership so task permissions resolve for usr_lead
    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_lead', 'usr_lead', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at, is_suspended)
      VALUES ('wm_lead', 'ws_cindermarch', 'usr_lead', 'admin', 'active', ?, 0)
    `).run(now);

    db.prepare(`
      INSERT INTO projects (id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'Terminal 6', 'Horror Game', 'Terminal6-Main@cindermarch', ?)
    `).run(now);
  });

  it('generates sequential unique task IDs (T6-ENG-001, T6-ENG-002, etc.)', async () => {
    const id1 = await generateTaskId(db);
    expect(id1).toBe('T6-ENG-001');

    await createTask({ title: 'Task One', description: 'Desc One' }, 'usr_lead', db);

    const id2 = await generateTaskId(db);
    expect(id2).toBe('T6-ENG-002');

    await createTask({ title: 'Task Two', description: 'Desc Two' }, 'usr_lead', db);

    const id3 = await generateTaskId(db);
    expect(id3).toBe('T6-ENG-003');
  });

  it('creates task with acceptance criteria and logs activity event', async () => {
    const task = await createTask(
      {
        title: 'Player Flashlight Battery Drain',
        description: 'Implement non-linear discharge curve when uv filter is engaged.',
        priority: 'P0',
        acceptanceCriteria: ['Battery drains 2x faster in UV mode', 'Flicker animation triggers under 15%']
      },
      'usr_lead',
      db
    );

    expect(task.id).toBe('T6-ENG-001');
    expect(task.priority).toBe('P0');
    expect(task.acceptance_criteria.length).toBe(2);

    // Verify activity event was created
    const actStmt = db.prepare('SELECT * FROM activity_events WHERE related_task_id = ?');
    const activities = actStmt.all('T6-ENG-001') as any[];
    expect(activities.length).toBeGreaterThan(0);
    expect(activities[0].action).toBe('task_created');

    // Toggle criterion
    const critId = task.acceptance_criteria[0].id;
    const toggled = await toggleAcceptanceCriterion(critId, true, 'usr_lead', db);
    expect(toggled.is_satisfied).toBe(1);
    expect(toggled.satisfied_by).toBe('usr_lead');
  });
});

describe('Acceptance Criteria Authorization', () => {
  let db: DatabaseSync;
  let taskId: string;
  let critId: string;

  beforeEach(async () => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);

    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES
        ('usr_admin', 'admin', 'Studio Admin', 'admin@cindermarch.internal', 'hash', '["admin"]', ?, ?),
        ('usr_mgr_in', 'mgr_in', 'Scoped Manager', 'mgr_in@cindermarch.internal', 'hash', '["team_manager"]', ?, ?),
        ('usr_mgr_out', 'mgr_out', 'Out-of-Scope Manager', 'mgr_out@cindermarch.internal', 'hash', '["team_manager"]', ?, ?),
        ('usr_owner_dev', 'owner_dev', 'Task Owner', 'owner_dev@cindermarch.internal', 'hash', '["developer"]', ?, ?),
        ('usr_reviewer_dev', 'rev_dev', 'Designated Reviewer', 'rev_dev@cindermarch.internal', 'hash', '["developer"]', ?, ?),
        ('usr_other_dev', 'other_dev', 'Unrelated Developer', 'other_dev@cindermarch.internal', 'hash', '["admin","team_manager"]', ?, ?),
        ('usr_suspended', 'suspended', 'Suspended Owner', 'suspended@cindermarch.internal', 'hash', '["developer"]', ?, ?)
    `).run(now, now, now, now, now, now, now, now, now, now, now, now, now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_admin', 'usr_admin', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at, is_suspended)
      VALUES
        ('wm_admin', 'ws_cindermarch', 'usr_admin', 'admin', 'active', ?, 0),
        ('wm_mgr_in', 'ws_cindermarch', 'usr_mgr_in', 'team_manager', 'active', ?, 0),
        ('wm_mgr_out', 'ws_cindermarch', 'usr_mgr_out', 'team_manager', 'active', ?, 0),
        ('wm_owner_dev', 'ws_cindermarch', 'usr_owner_dev', 'developer', 'active', ?, 0),
        ('wm_reviewer_dev', 'ws_cindermarch', 'usr_reviewer_dev', 'developer', 'active', ?, 0),
        ('wm_other_dev', 'ws_cindermarch', 'usr_other_dev', 'developer', 'active', ?, 0),
        ('wm_suspended', 'ws_cindermarch', 'usr_suspended', 'developer', 'suspended', ?, 1)
    `).run(now, now, now, now, now, now, now);

    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES
        ('terminal-6', 'ws_cindermarch', 'Terminal 6', 'Horror Game', 'Terminal6-Main@cindermarch', ?),
        ('eclipsed', 'ws_cindermarch', 'Eclipsed', 'Side Project', 'Eclipsed-Main@cindermarch', ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES
        ('team_eng', 'ws_cindermarch', 'Engineering', 'eng', 'Eng team', 'usr_mgr_in', 'terminal-6', ?, ?),
        ('team_art', 'ws_cindermarch', 'Art', 'art', 'Art team', 'usr_mgr_out', 'eclipsed', ?, ?)
    `).run(now, now, now, now);

    const task = await createTask(
      {
        title: 'Scoped Task',
        description: 'Verify acceptance criteria permissions',
        projectId: 'terminal-6',
        workspaceId: 'ws_cindermarch',
        teamId: 'team_eng',
        ownerId: 'usr_owner_dev',
        reviewerId: 'usr_reviewer_dev',
        acceptanceCriteria: ['Criterion 1']
      },
      'usr_admin',
      db
    );
    taskId = task.id;
    critId = task.acceptance_criteria[0].id;
  });

  it('denies an unrelated developer with 403 even if users.roles has admin/team_manager', async () => {
    await expect(toggleAcceptanceCriterion(critId, true, 'usr_other_dev', db, taskId)).rejects.toMatchObject({
      statusCode: 403
    });
  });

  it('allows the task owner to toggle a criterion', async () => {
    const updated = await toggleAcceptanceCriterion(critId, true, 'usr_owner_dev', db, taskId);
    expect(updated.is_satisfied).toBe(1);
    expect(updated.satisfied_by).toBe('usr_owner_dev');
  });

  it('allows the designated reviewer to toggle a criterion', async () => {
    const updated = await toggleAcceptanceCriterion(critId, true, 'usr_reviewer_dev', db, taskId);
    expect(updated.is_satisfied).toBe(1);
    expect(updated.satisfied_by).toBe('usr_reviewer_dev');
  });

  it('allows a team manager within scope to toggle a criterion', async () => {
    const updated = await toggleAcceptanceCriterion(critId, true, 'usr_mgr_in', db, taskId);
    expect(updated.is_satisfied).toBe(1);
    expect(updated.satisfied_by).toBe('usr_mgr_in');
  });

  it('denies a team manager outside scope with 403', async () => {
    await expect(toggleAcceptanceCriterion(critId, true, 'usr_mgr_out', db, taskId)).rejects.toMatchObject({
      statusCode: 403
    });
  });

  it('allows a workspace admin to toggle a criterion', async () => {
    const updated = await toggleAcceptanceCriterion(critId, true, 'usr_admin', db, taskId);
    expect(updated.is_satisfied).toBe(1);
    expect(updated.satisfied_by).toBe('usr_admin');
  });

  it('denies an inactive workspace member with 403', async () => {
    await expect(toggleAcceptanceCriterion(critId, true, 'usr_suspended', db, taskId)).rejects.toMatchObject({
      statusCode: 403
    });
  });

  it('returns 404 when expectedTaskId does not match the criterion task', async () => {
    await expect(toggleAcceptanceCriterion(critId, true, 'usr_admin', db, 'T6-ENG-999')).rejects.toMatchObject({
      statusCode: 404
    });
  });
});
