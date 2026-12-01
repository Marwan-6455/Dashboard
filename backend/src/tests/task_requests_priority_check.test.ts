import { describe, it, expect, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';

const NOW = '2026-11-01T10:00:00.000Z';

function insertCoreFixtures(db: DatabaseSync): void {
  db.prepare(`
    INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
    VALUES
      ('usr_owner', 'owner', 'Owner', 'owner@test.local', '', '["owner"]', 'ws_cindermarch', ?, ?),
      ('usr_dev', 'dev', 'Developer', 'dev@test.local', '', '["developer"]', 'ws_cindermarch', ?, ?)
  `).run(NOW, NOW, NOW, NOW);

  db.prepare(`
    INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
    VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
  `).run(NOW, NOW);

  db.prepare(`
    INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
    VALUES
      ('wm_owner', 'ws_cindermarch', 'usr_owner', 'owner', 'active', ?),
      ('wm_dev', 'ws_cindermarch', 'usr_dev', 'developer', 'active', ?)
  `).run(NOW, NOW);

  db.prepare(`
    INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
    VALUES ('proj_1', 'ws_cindermarch', 'Project 1', 'Desc', 'repo-1', ?)
  `).run(NOW);

  db.prepare(`
    INSERT INTO teams (id, workspace_id, name, slug, description, project_id, manager_id, created_at, updated_at)
    VALUES ('team_engine', 'ws_cindermarch', 'Engine', 'engine', 'Engine tech', 'proj_1', 'usr_owner', ?, ?)
  `).run(NOW, NOW);
}

function createLegacyTaskRequestsTable(db: DatabaseSync, withPriority: boolean): void {
  db.exec('DROP TABLE IF EXISTS task_requests;');
  db.exec(`
    CREATE TABLE task_requests (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
      requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      reason TEXT,
      ${withPriority ? "priority TEXT NOT NULL DEFAULT 'P2'," : ''}
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );

    CREATE INDEX idx_task_requests_ws ON task_requests(workspace_id, status);
    CREATE INDEX idx_task_requests_requester ON task_requests(requester_id);
  `);
}

function insertLegacyRequest(
  db: DatabaseSync,
  id: string,
  title: string,
  withPriority: boolean,
  priority?: string
): void {
  if (withPriority) {
    db.prepare(`
      INSERT INTO task_requests (
        id, workspace_id, project_id, team_id, requester_id,
        title, description, reason, priority, status, created_at
      ) VALUES (?, 'ws_cindermarch', 'proj_1', 'team_engine', 'usr_dev', ?, 'Legacy row', 'Scope', ?, 'pending', ?)
    `).run(id, title, priority ?? 'P2', NOW);
  } else {
    db.prepare(`
      INSERT INTO task_requests (
        id, workspace_id, project_id, team_id, requester_id,
        title, description, reason, status, created_at
      ) VALUES (?, 'ws_cindermarch', 'proj_1', 'team_engine', 'usr_dev', ?, 'Legacy row', 'Scope', 'pending', ?)
    `).run(id, title, NOW);
  }
}

function getTableSql(db: DatabaseSync): string {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_requests'")
    .get() as { sql: string | null } | undefined;
  return row?.sql || '';
}

describe('Task request priority CHECK migration', () => {
  it('creates the CHECK constraint and P2 default on a fresh database', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);

    expect(getTableSql(db)).toMatch(/CHECK\s*\(\s*priority\s+IN\s*\(\s*'P0'\s*,\s*'P1'\s*,\s*'P2'\s*\)\s*\)/i);

    const priorityCol = (db.prepare('PRAGMA table_info(task_requests)').all() as any[]).find(
      (c) => c.name === 'priority'
    );
    expect(priorityCol).toMatchObject({ notnull: 1, dflt_value: "'P2'" });

    insertCoreFixtures(db);
    db.prepare(`
      INSERT INTO task_requests (
        id, workspace_id, requester_id, title, description, status, created_at
      ) VALUES ('req_default', 'ws_cindermarch', 'usr_dev', 'Default priority', 'No priority supplied', 'pending', ?)
    `).run(NOW);
    expect(
      db.prepare("SELECT priority FROM task_requests WHERE id = 'req_default'").get()
    ).toMatchObject({ priority: 'P2' });

    expect(() => {
      db.prepare(`
        INSERT INTO task_requests (
          id, workspace_id, requester_id, title, description, priority, status, created_at
        ) VALUES ('req_bad', 'ws_cindermarch', 'usr_dev', 'Bad priority', 'P3 is invalid', 'P3', 'pending', ?)
      `).run(NOW);
    }).toThrow(/CHECK constraint failed/i);

    db.close();
    vi.restoreAllMocks();
  });

  it('adds priority and the CHECK constraint when the legacy table has no priority column', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db, 16);
    insertCoreFixtures(db);

    createLegacyTaskRequestsTable(db, false);
    insertLegacyRequest(db, 'req_legacy_1', 'Legacy one', false);
    insertLegacyRequest(db, 'req_legacy_2', 'Legacy two', false);

    runMigrations(db);

    const cols = db.prepare('PRAGMA table_info(task_requests)').all() as any[];
    expect(cols.some((c) => c.name === 'priority')).toBe(true);
    expect(getTableSql(db)).toMatch(/CHECK\s*\(\s*priority\s+IN/i);

    const rows = db
      .prepare('SELECT id, priority FROM task_requests ORDER BY id')
      .all() as Array<{ id: string; priority: string }>;
    expect(rows).toEqual([
      { id: 'req_legacy_1', priority: 'P2' },
      { id: 'req_legacy_2', priority: 'P2' }
    ]);

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_requests' AND sql IS NOT NULL")
      .all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name).sort()).toEqual([
      'idx_task_requests_requester',
      'idx_task_requests_ws'
    ]);

    db.exec('PRAGMA foreign_key_check;');
    expect(() => {
      db.prepare(`
        INSERT INTO task_requests (
          id, workspace_id, requester_id, title, description, priority, status, created_at
        ) VALUES ('req_bad', 'ws_cindermarch', 'usr_dev', 'Bad priority', 'Invalid', 'P3', 'pending', ?)
      `).run(NOW);
    }).toThrow(/CHECK constraint failed/i);

    db.close();
    vi.restoreAllMocks();
  });

  it('rebuilds a table whose priority column lacks the CHECK constraint and preserves valid rows', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db, 16);
    insertCoreFixtures(db);

    createLegacyTaskRequestsTable(db, true);
    insertLegacyRequest(db, 'req_p0', 'P0 request', true, 'P0');
    insertLegacyRequest(db, 'req_p1', 'P1 request', true, 'P1');
    insertLegacyRequest(db, 'req_p2', 'P2 request', true, 'P2');
    insertLegacyRequest(db, 'req_p3', 'Invalid legacy row', true, 'P3');

    expect(getTableSql(db)).not.toMatch(/CHECK\s*\(\s*priority\s+IN/i);

    runMigrations(db);

    expect(getTableSql(db)).toMatch(/CHECK\s*\(\s*priority\s+IN\s*\(\s*'P0'\s*,\s*'P1'\s*,\s*'P2'\s*\)\s*\)/i);

    const rows = db
      .prepare('SELECT id, priority, title FROM task_requests ORDER BY id')
      .all() as Array<{ id: string; priority: string; title: string }>;
    expect(rows).toEqual([
      { id: 'req_p0', priority: 'P0', title: 'P0 request' },
      { id: 'req_p1', priority: 'P1', title: 'P1 request' },
      { id: 'req_p2', priority: 'P2', title: 'P2 request' },
      { id: 'req_p3', priority: 'P2', title: 'Invalid legacy row' }
    ]);

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_requests' AND sql IS NOT NULL")
      .all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name).sort()).toEqual([
      'idx_task_requests_requester',
      'idx_task_requests_ws'
    ]);

    db.exec('PRAGMA foreign_key_check;');
    expect(() => {
      db.prepare(`
        INSERT INTO task_requests (
          id, workspace_id, requester_id, title, description, priority, status, created_at
        ) VALUES ('req_bad', 'ws_cindermarch', 'usr_dev', 'Bad priority', 'Invalid', 'P3', 'pending', ?)
      `).run(NOW);
    }).toThrow(/CHECK constraint failed/i);

    // The migration is idempotent through the runner.
    expect(() => runMigrations(db)).not.toThrow();
    expect(
      db.prepare("SELECT COUNT(*) AS c FROM task_requests").get()
    ).toMatchObject({ c: 4 });

    db.close();
    vi.restoreAllMocks();
  });
});
