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
  let devHeaders: Record<string, string>;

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
        ('usr_mgr', 'mgr', 'Team Manager', 'mgr@test.local', '', '["team_manager"]', ?, ?, ?),
        ('usr_dev', 'dev', 'Developer', 'dev@test.local', '', '["developer"]', ?, ?, ?),
        ('usr_dev2', 'dev2', 'Other Developer', 'dev2@test.local', '', '["developer"]', ?, ?, ?)
    `).run(WS, NOW, NOW, WS, NOW, NOW, WS, NOW, NOW, WS, NOW, NOW);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES (?, 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
    `).run(WS, NOW, NOW);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
      VALUES
        ('wm_owner', ?, 'usr_owner', 'owner', 'active', ?),
        ('wm_mgr', ?, 'usr_mgr', 'team_manager', 'active', ?),
        ('wm_dev', ?, 'usr_dev', 'developer', 'active', ?)
    `).run(WS, NOW, WS, NOW, WS, NOW);

    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('proj_1', ?, 'Project 1', 'Desc', 'repo-1', ?)
    `).run(WS, NOW);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, project_id, manager_id, created_at, updated_at)
      VALUES ('team_engine', ?, 'Engine Team', 'engine', 'Engine tech', 'proj_1', 'usr_mgr', ?, ?)
    `).run(WS, NOW, NOW);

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
    devHeaders = devAuthHeaders('dev@test.local');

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

    const count = db.prepare('SELECT COUNT(*) AS count FROM task_requests').get() as { count: number };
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
});
