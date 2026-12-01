import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import { runMigrations } from '../db/migrations.js';
import { setDbForTesting } from '../db/connection.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';
import { taskRouter } from '../routes/taskRoutes.js';

const WS = 'ws_cindermarch';

describe('Task requests, priority persistence, and tag filters', () => {
  let db: DatabaseSync;
  let app: express.Express;
  let ownerHeaders: Record<string, string>;
  let adminHeaders: Record<string, string>;
  let devHeaders: Record<string, string>;
  let emptyMgrHeaders: Record<string, string>;

  function insertTask(
    id: string,
    title: string,
    description: string,
    tags: string[] | null
  ): void {
    db.prepare(`
      INSERT INTO tasks (
        id, title, description, project_id, workspace_id, team_id,
        priority, status, tags_json, creator_id, created_at, updated_at
      ) VALUES (?, ?, ?, 'proj_1', ?, 'team_engine', 'P1', 'In Progress', ?, 'usr_owner', ?, ?)
    `).run(id, title, description, WS, tags ? JSON.stringify(tags) : null, NOW, NOW);
  }

  const NOW = '2026-11-01T10:00:00.000Z';

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES
        ('usr_owner', 'owner', 'Owner', 'owner@test.local', '', '["owner"]', ?, ?, ?),
        ('usr_admin', 'admin', 'Studio Admin', 'admin@test.local', '', '["admin"]', ?, ?, ?),
        ('usr_mgr', 'mgr', 'Team Manager', 'mgr@test.local', '', '["team_manager"]', ?, ?, ?),
        ('usr_dev', 'dev', 'Developer', 'dev@test.local', '', '["developer"]', ?, ?, ?),
        ('usr_dev2', 'dev2', 'Other Developer', 'dev2@test.local', '', '["developer"]', ?, ?, ?),
        ('usr_other', 'other', 'Other Workspace Owner', 'other@test.local', '', '["owner"]', ?, ?, ?),
        ('usr_empty_mgr', 'empty_mgr', 'Empty Manager', 'empty_mgr@test.local', '', '["team_manager"]', ?, ?, ?)
    `).run(
      WS, NOW, NOW,
      WS, NOW, NOW,
      WS, NOW, NOW,
      WS, NOW, NOW,
      WS, NOW, NOW,
      'ws_other', NOW, NOW,
      'ws_empty', NOW, NOW
    );

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES
        (?, 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?),
        ('ws_other', 'Other Studio', 'other-studio', 'usr_other', 'usr_other', ?, ?),
        ('ws_empty', 'Empty Studio', 'empty-studio', 'usr_owner', 'usr_owner', ?, ?)
    `).run(WS, NOW, NOW, NOW, NOW, NOW, NOW);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
      VALUES
        ('wm_owner', ?, 'usr_owner', 'owner', 'active', ?),
        ('wm_admin', ?, 'usr_admin', 'admin', 'active', ?),
        ('wm_mgr', ?, 'usr_mgr', 'team_manager', 'active', ?),
        ('wm_dev', ?, 'usr_dev', 'developer', 'active', ?),
        ('wm_other', 'ws_other', 'usr_other', 'owner', 'active', ?),
        ('wm_empty_mgr', 'ws_empty', 'usr_empty_mgr', 'team_manager', 'active', ?)
    `).run(WS, NOW, WS, NOW, WS, NOW, WS, NOW, NOW, NOW);

    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES
        ('proj_1', ?, 'Project 1', 'Desc', 'repo-1', ?),
        ('proj_2', ?, 'Project 2', 'Desc', 'repo-2', ?),
        ('proj_other', 'ws_other', 'Other Project', 'Desc', 'repo-other', ?)
    `).run(WS, NOW, WS, NOW, NOW);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, project_id, manager_id, created_at, updated_at)
      VALUES
        ('team_engine', ?, 'Engine Team', 'engine', 'Engine tech', 'proj_1', 'usr_mgr', ?, ?),
        ('team_other', 'ws_other', 'Other Team', 'other-team', 'Other tech', 'proj_other', 'usr_other', ?, ?)
    `).run(WS, NOW, NOW, NOW, NOW);

    db.prepare(`
      INSERT INTO task_requests (
        id, workspace_id, project_id, team_id, requester_id,
        title, description, reason, priority, status, created_at
      ) VALUES (
        'treq_other', 'ws_other', 'proj_other', 'team_other', 'usr_other',
        'Other workspace request', 'Should stay isolated', NULL, 'P1', 'pending', ?
      )
    `).run(NOW);

    db.prepare(`
      INSERT INTO team_members (id, team_id, user_id, role, joined_at)
      VALUES
        ('tm_mgr', 'team_engine', 'usr_mgr', 'manager', ?),
        ('tm_dev', 'team_engine', 'usr_dev', 'member', ?)
    `).run(NOW, NOW);

    insertTask('TASK-PHYSICS', 'Locomotive traction', 'Tune wheel grip', ['physics']);
    insertTask('TASK-PHYSICS2', 'Second traction pass', 'Tune wheel grip again', ['physics-2']);
    insertTask('TASK-TITLEONLY', 'Physics engine rewrite', 'No matching label here', []);
    insertTask('TASK-SHADER', 'Render pipeline review', 'Review the render pipeline', ['shader']);
    insertTask('TASK-NO-TAGS', 'Untagged work', 'Nothing to match', null);

    enableDevAuth();
    ownerHeaders = devAuthHeaders('owner@test.local');
    adminHeaders = devAuthHeaders('admin@test.local');
    devHeaders = devAuthHeaders('dev@test.local');
    emptyMgrHeaders = devAuthHeaders('empty_mgr@test.local');

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/tasks', taskRouter);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setDbForTesting(null);
    db.close();
  });

  it('persists P0, P1, and P2 on POST /api/tasks/request', async () => {
    for (const priority of ['P0', 'P1', 'P2']) {
      const res = await request(app)
        .post('/api/tasks/request')
        .set(devHeaders)
        .send({
          title: `Request ${priority}`,
          description: 'Proposed engine scope',
          reason: 'Unblocks milestone',
          teamId: 'team_engine',
          projectId: 'proj_1',
          priority
        });

      expect(res.status).toBe(201);
      expect(res.body.request.priority).toBe(priority);

      const row = db
        .prepare('SELECT priority, requester_id, status FROM task_requests WHERE id = ?')
        .get(res.body.request.id) as { priority: string; requester_id: string; status: string };
      expect(row).toMatchObject({
        priority,
        requester_id: 'usr_dev',
        status: 'pending'
      });
    }
  });

  it('defaults an omitted priority to P2', async () => {
    const res = await request(app)
      .post('/api/tasks/request')
      .set(devHeaders)
      .send({
        title: 'Default priority',
        description: 'No priority supplied',
        reason: 'Standard scope'
      });

    expect(res.status).toBe(201);
    expect(res.body.request.priority).toBe('P2');
  });

  it('rejects an invalid priority such as P3 with 400 and stores nothing', async () => {
    const res = await request(app)
      .post('/api/tasks/request')
      .set(devHeaders)
      .send({
        title: 'Invalid priority',
        description: 'P3 is no longer supported',
        reason: 'Should be rejected',
        priority: 'P3'
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/P0|P1|P2/);

    const count = db
      .prepare("SELECT COUNT(*) AS count FROM task_requests WHERE title = 'Invalid priority'")
      .get() as { count: number };
    expect(count.count).toBe(0);
  });

  it('filters by exact label with GET /api/tasks?tag=physics', async () => {
    const res = await request(app)
      .get('/api/tasks?tag=physics')
      .set(ownerHeaders);

    expect(res.status).toBe(200);
    const ids = (res.body.tasks as Array<{ id: string }>).map((t) => t.id).sort();
    expect(ids).toEqual(['TASK-PHYSICS']);
  });

  it('matches tag values in search even when the title and description do not match', async () => {
    const res = await request(app)
      .get('/api/tasks?search=shader')
      .set(ownerHeaders);

    expect(res.status).toBe(200);
    const ids = (res.body.tasks as Array<{ id: string }>).map((t) => t.id);
    expect(ids).toContain('TASK-SHADER');
    expect(ids).not.toContain('TASK-PHYSICS');
  });

  it('treats null tags_json as an empty tag array', async () => {
    const tagRes = await request(app).get('/api/tasks?tag=physics').set(ownerHeaders);
    expect(tagRes.status).toBe(200);
    expect((tagRes.body.tasks as Array<{ id: string }>).map((t) => t.id)).not.toContain('TASK-NO-TAGS');

    const searchRes = await request(app).get('/api/tasks?search=physics').set(ownerHeaders);
    expect(searchRes.status).toBe(200);
    expect((searchRes.body.tasks as Array<{ id: string }>).map((t) => t.id)).not.toContain('TASK-NO-TAGS');
  });

  it('does not fail tag queries when stored tags_json is malformed', async () => {
    db.prepare(`
      INSERT INTO tasks (
        id, title, description, project_id, workspace_id, team_id,
        priority, status, tags_json, creator_id, created_at, updated_at
      ) VALUES (
        'TASK-BADJSON', 'Broken tags row', 'Should not break queries', 'proj_1', ?, 'team_engine',
        'P1', 'In Progress', '{not-json', 'usr_owner', ?, ?
      )
    `).run(WS, NOW, NOW);

    const tagRes = await request(app).get('/api/tasks?tag=physics').set(ownerHeaders);
    expect(tagRes.status).toBe(200);
    const tagIds = (tagRes.body.tasks as Array<{ id: string }>).map((t) => t.id);
    expect(tagIds).toEqual(['TASK-PHYSICS']);
    expect(tagIds).not.toContain('TASK-BADJSON');

    const searchRes = await request(app).get('/api/tasks?search=physics').set(ownerHeaders);
    expect(searchRes.status).toBe(200);
    const searchIds = (searchRes.body.tasks as Array<{ id: string }>).map((t) => t.id);
    expect(searchIds).toContain('TASK-PHYSICS');
    expect(searchIds).not.toContain('TASK-BADJSON');
  });

  it('rejects a team from another workspace with 403 and persists nothing', async () => {
    const res = await request(app)
      .post('/api/tasks/request')
      .set(devHeaders)
      .send({
        title: 'Cross workspace team',
        description: 'Should not be stored',
        teamId: 'team_other'
      });

    expect(res.status).toBe(403);
    expect(res.body.error).not.toMatch(/team_other/);
    expect(db.prepare('SELECT COUNT(*) AS c FROM task_requests').get()).toMatchObject({ c: 1 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM activity_events WHERE action = 'task_assignment_requested'").get()).toMatchObject({ c: 0 });
    expect(db.prepare('SELECT COUNT(*) AS c FROM notifications').get()).toMatchObject({ c: 0 });
  });

  it('rejects a project from another workspace with 403 and persists nothing', async () => {
    const res = await request(app)
      .post('/api/tasks/request')
      .set(devHeaders)
      .send({
        title: 'Cross workspace project',
        description: 'Should not be stored',
        projectId: 'proj_other'
      });

    expect(res.status).toBe(403);
    expect(db.prepare('SELECT COUNT(*) AS c FROM task_requests').get()).toMatchObject({ c: 1 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM activity_events WHERE action = 'task_assignment_requested'").get()).toMatchObject({ c: 0 });
    expect(db.prepare('SELECT COUNT(*) AS c FROM notifications').get()).toMatchObject({ c: 0 });
  });

  it('rejects a team and project that do not belong together', async () => {
    const res = await request(app)
      .post('/api/tasks/request')
      .set(devHeaders)
      .send({
        title: 'Mismatched scope',
        description: 'Team and project conflict',
        teamId: 'team_engine',
        projectId: 'proj_2'
      });

    expect(res.status).toBe(400);
    expect(db.prepare("SELECT COUNT(*) AS c FROM task_requests WHERE title = 'Mismatched scope'").get()).toMatchObject({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM activity_events WHERE action = 'task_assignment_requested'").get()).toMatchObject({ c: 0 });
    expect(db.prepare('SELECT COUNT(*) AS c FROM notifications').get()).toMatchObject({ c: 0 });
  });

  it('rejects an unknown team without revealing whether it exists', async () => {
    const res = await request(app)
      .post('/api/tasks/request')
      .set(devHeaders)
      .send({
        title: 'Unknown team',
        description: 'No such team',
        teamId: 'team_missing'
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Access denied: Invalid team or project scope for this workspace.');
    expect(db.prepare("SELECT COUNT(*) AS c FROM task_requests WHERE title = 'Unknown team'").get()).toMatchObject({ c: 0 });
  });

  it('rejects an unauthenticated or unprovisioned actor without creating a request', async () => {
    const res = await request(app)
      .post('/api/tasks/request')
      .set(devAuthHeaders('ghost@test.local'))
      .send({
        title: 'Ghost request',
        description: 'No actor record',
        teamId: 'team_engine'
      });

    expect(res.status).toBe(403);
    expect(db.prepare("SELECT COUNT(*) AS c FROM task_requests WHERE title = 'Ghost request'").get()).toMatchObject({ c: 0 });
  });

  it('rolls back the request when the activity insert fails and emits no notification', async () => {
    db.exec(`
      CREATE TRIGGER trg_fail_request_activity
      BEFORE INSERT ON activity_events
      WHEN NEW.action = 'task_assignment_requested'
      BEGIN
        SELECT RAISE(ABORT, 'Forced activity failure');
      END;
    `);

    const res = await request(app)
      .post('/api/tasks/request')
      .set(devHeaders)
      .send({
        title: 'Atomic rollback request',
        description: 'Activity insert must fail',
        teamId: 'team_engine'
      });

    expect(res.status).toBe(400);
    expect(db.prepare("SELECT COUNT(*) AS c FROM task_requests WHERE title = 'Atomic rollback request'").get()).toMatchObject({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM activity_events WHERE action = 'task_assignment_requested'").get()).toMatchObject({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE user_id = 'usr_mgr'").get()).toMatchObject({ c: 0 });

    db.exec('DROP TRIGGER trg_fail_request_activity;');
  });

  it('persists the request and notifies the team manager after commit', async () => {
    const res = await request(app)
      .post('/api/tasks/request')
      .set(devHeaders)
      .send({
        title: 'Notify manager',
        description: 'Valid request',
        teamId: 'team_engine',
        priority: 'P0'
      });

    expect(res.status).toBe(201);
    const requestRow = db
      .prepare("SELECT priority, workspace_id FROM task_requests WHERE title = 'Notify manager'")
      .get() as { priority: string; workspace_id: string };
    expect(requestRow).toMatchObject({ priority: 'P0', workspace_id: WS });

    const notification = db
      .prepare("SELECT user_id, message FROM notifications WHERE user_id = 'usr_mgr'")
      .get() as { user_id: string; message: string } | undefined;
    expect(notification?.user_id).toBe('usr_mgr');
    expect(notification?.message).toContain('P0');
  });

  it('allows a manager to read their workspace requests newest first', async () => {
    for (const [index, title] of ['First request', 'Second request'].entries()) {
      await request(app)
        .post('/api/tasks/request')
        .set(devHeaders)
        .send({
          title,
          description: 'Leadership review',
          teamId: 'team_engine',
          priority: index === 0 ? 'P1' : 'P0'
        });
    }

    const res = await request(app).get('/api/tasks/requests').set(devAuthHeaders('mgr@test.local'));
    expect(res.status).toBe(200);
    const requests = res.body.requests as Array<{ id: string; title: string; team_name: string; requester_name: string }>;
    expect(requests.map((r) => r.title)).toEqual(['Second request', 'First request']);
    expect(requests[0]).toMatchObject({ team_name: 'Engine Team', requester_name: 'Developer' });
  });

  it('allows admins and owners to read workspace requests', async () => {
    const adminRes = await request(app).get('/api/tasks/requests').set(adminHeaders);
    expect(adminRes.status).toBe(200);
    expect(Array.isArray(adminRes.body.requests)).toBe(true);

    const ownerRes = await request(app).get('/api/tasks/requests').set(ownerHeaders);
    expect(ownerRes.status).toBe(200);
    expect(Array.isArray(ownerRes.body.requests)).toBe(true);
  });

  it('denies ordinary developers access to the request list', async () => {
    const res = await request(app).get('/api/tasks/requests').set(devHeaders);
    expect(res.status).toBe(403);
  });

  it('never returns requests from another workspace and ignores workspace query overrides', async () => {
    const res = await request(app)
      .get('/api/tasks/requests?workspaceId=ws_other')
      .set(ownerHeaders);

    expect(res.status).toBe(200);
    const titles = (res.body.requests as Array<{ title: string }>).map((r) => r.title);
    expect(titles).not.toContain('Other workspace request');
  });

  it('returns an empty collection for a workspace without requests', async () => {
    const res = await request(app).get('/api/tasks/requests').set(emptyMgrHeaders);
    expect(res.status).toBe(200);
    expect(res.body.requests).toEqual([]);
  });
});
