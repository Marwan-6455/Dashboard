import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { app } from '../app.js';
import { setDbForTesting } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

const WS = 'ws_cindermarch';
const NOW = '2026-11-01T10:00:00.000Z';

describe('Task create/update validation and gate bypass prevention', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);
    enableDevAuth();

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES
        ('usr_owner', 'owner', 'Owner', 'owner@test.local', '', '["owner"]', ?, ?, ?),
        ('usr_mgr', 'mgr', 'Manager', 'mgr@test.local', '', '["team_manager"]', ?, ?, ?),
        ('usr_dev', 'dev', 'Developer', 'dev@test.local', '', '["developer"]', ?, ?, ?)
    `).run(WS, NOW, NOW, WS, NOW, NOW, WS, NOW, NOW);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES (?, 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
    `).run(WS, NOW, NOW);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES
        ('wm_owner', ?, 'usr_owner', 'owner', 'active', 0, ?),
        ('wm_mgr', ?, 'usr_mgr', 'team_manager', 'active', 0, ?),
        ('wm_dev', ?, 'usr_dev', 'developer', 'active', 0, ?)
    `).run(WS, NOW, WS, NOW, WS, NOW);

    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('terminal-6', ?, 'Terminal 6', 'Horror Game', 'Terminal6-Main@cindermarch', ?)
    `).run(WS, NOW);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES ('team_engine', ?, 'Engine', 'engine', 'Core Engine', 'usr_mgr', 'terminal-6', ?, ?)
    `).run(WS, NOW, NOW);
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
  });

  it('accepts the exact UI create payload with null effort fields as a manager', async () => {
    const res = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'UI Create Task',
        description: 'Created from the task modal with null optional fields.',
        projectId: 'terminal-6',
        category: 'Gameplay',
        priority: 'P1',
        status: 'Backlog',
        teamId: 'team_engine',
        ownerId: null,
        reviewerId: null,
        deadline: null,
        estimatedEffort: null,
        actualEffort: null,
        tags: [],
        acceptanceCriteria: []
      });

    expect(res.status).toBe(201);
    expect(res.body.task).toBeTruthy();
    expect(res.body.task.estimated_effort).toBeNull();
    expect(res.body.task.actual_effort).toBeNull();
  });

  it('blocks gate bypass: POST /api/tasks with status Verified Complete returns 400', async () => {
    const res = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'Bypass Attempt',
        description: 'Attempting to create directly as Verified Complete.',
        projectId: 'terminal-6',
        status: 'Verified Complete'
      });

    expect(res.status).toBe(400);
  });

  it('strips extendedDeadline, changesetExemptApprovedBy, and projectId on PATCH /api/tasks/:id', async () => {
    const created = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'Strip Fields Task',
        description: 'Checking that protected/unknown fields are stripped on PATCH.',
        projectId: 'terminal-6',
        teamId: 'team_engine'
      });
    expect(created.status).toBe(201);
    const taskId = created.body.task.id as string;

    const patched = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'Strip Fields Task Updated',
        projectId: 'other-proj',
        extendedDeadline: '2026-12-30T16:00:00.000Z',
        deadlineExtensionReason: 'Bypass',
        changesetExemptApprovedBy: 'usr_forged'
      });

    expect(patched.status).toBe(200);
    expect(patched.body.task.title).toBe('Strip Fields Task Updated');
    expect(patched.body.task.project_id).toBe('terminal-6');
    expect(patched.body.task.extended_deadline).toBeNull();
    expect(patched.body.task.deadline_extension_reason).toBeNull();
    expect(patched.body.task.changeset_exempt_approved_by).toBeNull();
  });

  it('enforces exemption reason, sets approver to actor, preserves existing approver, and clears on false', async () => {
    const created = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'Exemption Task',
        description: 'Testing exemption reason and approver handling.',
        projectId: 'terminal-6',
        teamId: 'team_engine'
      });
    expect(created.status).toBe(201);
    const taskId = created.body.task.id as string;

    const noReason = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set(devAuthHeaders('owner@test.local'))
      .send({ isChangesetExempt: true, changesetExemptionReason: '   ' });
    expect(noReason.status).toBe(400);

    const enabled = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set(devAuthHeaders('owner@test.local'))
      .send({ isChangesetExempt: true, changesetExemptionReason: 'Design only task' });
    expect(enabled.status).toBe(200);
    expect(enabled.body.task.is_changeset_exempt).toBe(1);
    expect(enabled.body.task.changeset_exemption_reason).toBe('Design only task');
    expect(enabled.body.task.changeset_exempt_approved_by).toBe('usr_owner');

    // Keep existing approver if already true when owner updates reason
    const updatedWhileExempt = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set(devAuthHeaders('owner@test.local'))
      .send({ isChangesetExempt: true, changesetExemptionReason: 'Updated reason' });
    expect(updatedWhileExempt.status).toBe(200);
    expect(updatedWhileExempt.body.task.changeset_exempt_approved_by).toBe('usr_owner');

    const cleared = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set(devAuthHeaders('owner@test.local'))
      .send({ isChangesetExempt: false });
    expect(cleared.status).toBe(200);
    expect(cleared.body.task.is_changeset_exempt).toBe(0);
    expect(cleared.body.task.changeset_exemption_reason).toBeNull();
    expect(cleared.body.task.changeset_exempt_approved_by).toBeNull();
  });

  it('rejects garbage deadline with 400 and stores date-only deadline as 18:00 Cairo ISO', async () => {
    const badCreate = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'Bad Deadline Task',
        description: 'Testing invalid deadline rejection.',
        projectId: 'terminal-6',
        deadline: 'garbage'
      });
    expect(badCreate.status).toBe(400);

    const goodCreate = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'Cairo Deadline Task',
        description: 'Testing date-only normalization on create and update.',
        projectId: 'terminal-6',
        teamId: 'team_engine',
        deadline: '2026-01-15'
      });
    expect(goodCreate.status).toBe(201);
    expect(goodCreate.body.task.deadline).toBe('2026-01-15T16:00:00.000Z');

    const badPatch = await request(app)
      .patch(`/api/tasks/${goodCreate.body.task.id}`)
      .set(devAuthHeaders('mgr@test.local'))
      .send({ deadline: 'garbage' });
    expect(badPatch.status).toBe(400);

    const goodPatch = await request(app)
      .patch(`/api/tasks/${goodCreate.body.task.id}`)
      .set(devAuthHeaders('mgr@test.local'))
      .send({ deadline: '2026-07-15' });
    expect(goodPatch.status).toBe(200);
    expect(goodPatch.body.task.deadline).toBe('2026-07-15T15:00:00.000Z');
  });

  it('rejects invalid status with 400 and blocks developer from setting Changes Requested or reopening Verified Complete', async () => {
    const created = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'Status Guard Task',
        description: 'Testing status validation and developer transition guards.',
        projectId: 'terminal-6',
        teamId: 'team_engine',
        ownerId: 'usr_dev'
      });
    const taskId = created.body.task.id as string;

    const badStatus = await request(app)
      .patch(`/api/tasks/${taskId}/status`)
      .set(devAuthHeaders('dev@test.local'))
      .send({ status: 'NotAStatus' });
    expect(badStatus.status).toBe(400);

    const devDisallowed = await request(app)
      .patch(`/api/tasks/${taskId}/status`)
      .set(devAuthHeaders('dev@test.local'))
      .send({ status: 'Changes Requested' });
    expect(devDisallowed.status).toBe(403);

    db.prepare("UPDATE tasks SET status = 'Verified Complete' WHERE id = ?").run(taskId);
    const devReopen = await request(app)
      .patch(`/api/tasks/${taskId}/status`)
      .set(devAuthHeaders('dev@test.local'))
      .send({ status: 'In Progress' });
    expect(devReopen.status).toBe(403);
  });

  it('denies manager outside project on extend-deadline and rejects garbage deadline on extend/request-extension', async () => {
    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('proj_other', ?, 'Other Project', 'Other', 'repo-other', ?)
    `).run(WS, NOW);

    const created = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('owner@test.local'))
      .send({
        title: 'Other Project Task',
        description: 'Task in project not managed by usr_mgr.',
        projectId: 'proj_other',
        ownerId: 'usr_dev'
      });
    const taskId = created.body.task.id as string;

    const outsideMgr = await request(app)
      .post(`/api/tasks/${taskId}/extend-deadline`)
      .set(devAuthHeaders('mgr@test.local'))
      .send({ newDeadline: '2026-12-20', reason: 'Need more time' });
    expect(outsideMgr.status).toBe(403);

    const badExtend = await request(app)
      .post(`/api/tasks/${taskId}/extend-deadline`)
      .set(devAuthHeaders('owner@test.local'))
      .send({ newDeadline: 'garbage', reason: 'Bad date' });
    expect(badExtend.status).toBe(400);

    const badRequestExt = await request(app)
      .post(`/api/tasks/${taskId}/request-extension`)
      .set(devAuthHeaders('dev@test.local'))
      .send({ requestedDeadline: 'garbage', reason: 'Bad date' });
    expect(badRequestExt.status).toBe(400);
  });

  it('returns 404 when toggling criterion of another task and when commenting on a missing task', async () => {
    const t1 = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'Task One',
        description: 'First task with acceptance criterion.',
        projectId: 'terminal-6',
        teamId: 'team_engine',
        acceptanceCriteria: ['First criterion']
      });
    const t2 = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'Task Two',
        description: 'Second task without that criterion.',
        projectId: 'terminal-6',
        teamId: 'team_engine'
      });

    const critId = t1.body.task.acceptance_criteria[0].id as string;

    const wrongTaskCrit = await request(app)
      .patch(`/api/tasks/${t2.body.task.id}/criteria/${critId}`)
      .set(devAuthHeaders('dev@test.local'))
      .send({ isSatisfied: true });
    expect(wrongTaskCrit.status).toBe(404);

    const missingTaskComment = await request(app)
      .post('/api/tasks/TASK-DOES-NOT-EXIST/comments')
      .set(devAuthHeaders('dev@test.local'))
      .send({ content: 'Hello' });
    expect(missingTaskComment.status).toBe(404);
  });

  it('scopes GET /api/tasks/:id to caller workspace (404 cross-workspace) and ignores ?workspaceId=', async () => {
    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_other', 'Other WS', 'other-ws', 'usr_owner', 'usr_owner', ?, ?)
    `).run(NOW, NOW);
    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('proj_ws_other', 'ws_other', 'Other WS Proj', 'Desc', 'repo-ws-other', ?)
    `).run(NOW);
    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, workspace_id, priority, status, creator_id, created_at, updated_at)
      VALUES ('T-OTHER-WS', 'Secret Other WS Task', 'Desc', 'proj_ws_other', 'ws_other', 'P1', 'Backlog', 'usr_owner', ?, ?)
    `).run(NOW, NOW);

    const listRes = await request(app)
      .get('/api/tasks?workspaceId=ws_other')
      .set(devAuthHeaders('dev@test.local'));
    expect(listRes.status).toBe(200);
    expect(listRes.body.tasks.some((t: any) => t.id === 'T-OTHER-WS')).toBe(false);

    const detailRes = await request(app)
      .get('/api/tasks/T-OTHER-WS')
      .set(devAuthHeaders('dev@test.local'));
    expect(detailRes.status).toBe(404);

    const gatesRes = await request(app)
      .get('/api/tasks/T-OTHER-WS/gates')
      .set(devAuthHeaders('dev@test.local'));
    expect(gatesRes.status).toBe(404);
  });

  it('denies exempt-deadline (403) when users.roles has admin but workspace_members.role is developer', async () => {
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES ('usr_stale_admin', 'stale_admin', 'Stale Admin', 'stale.admin@test.local', '', '["admin","developer"]', ?, ?, ?)
    `).run(WS, NOW, NOW);
    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES ('wm_stale_admin', ?, 'usr_stale_admin', 'developer', 'active', 0, ?)
    `).run(WS, NOW);

    const created = await request(app)
      .post('/api/tasks')
      .set(devAuthHeaders('mgr@test.local'))
      .send({
        title: 'Exempt Deadline Target',
        description: 'Task for testing exempt-deadline effective role check.',
        projectId: 'terminal-6',
        teamId: 'team_engine'
      });

    const res = await request(app)
      .post(`/api/tasks/${created.body.task.id}/exempt-deadline`)
      .set(devAuthHeaders('stale.admin@test.local'))
      .send({ reason: 'Should be forbidden' });
    expect(res.status).toBe(403);
  });
});
