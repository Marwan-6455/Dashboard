import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';

describe('Migration 017 Integrity (designer & qa roles)', () => {
  it('preserves all rows, triggers, indexes, foreign keys, and enforces new + existing constraints', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');

    // 1. Apply migrations 001..016
    runMigrations(db, 16);

    const now = new Date().toISOString();
    const exp = new Date(Date.now() + 86400_000).toISOString();

    // 2. Insert realistic interconnected rows into all relevant tables
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES
        ('u_owner', 'owner', 'Owner', 'owner@example.test', '', '["owner"]', ?, ?),
        ('u_sa1', 'sa1', 'SA 1', 'sa1@example.test', '', '["super_admin"]', ?, ?),
        ('u_sa2', 'sa2', 'SA 2', 'sa2@example.test', '', '["super_admin"]', ?, ?),
        ('u_dev', 'dev', 'Dev', 'dev@example.test', '', '["developer"]', ?, ?)
    `).run(now, now, now, now, now, now, now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'u_owner', 'u_owner', ?, ?)
    `).run(now, now);

    db.prepare("UPDATE users SET workspace_id = 'ws_cindermarch'").run();

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
      VALUES
        ('wm_owner', 'ws_cindermarch', 'u_owner', 'owner', 'active', ?),
        ('wm_sa1', 'ws_cindermarch', 'u_sa1', 'super_admin', 'active', ?),
        ('wm_sa2', 'ws_cindermarch', 'u_sa2', 'super_admin', 'active', ?),
        ('wm_dev', 'ws_cindermarch', 'u_dev', 'developer', 'active', ?)
    `).run(now, now, now, now);

    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
      VALUES ('inv_1', 'ws_cindermarch', 'invitee@example.test', 'tok_1', 'reviewer', 'pending', 'u_owner', ?, ?)
    `).run(now, exp);

    db.prepare(`
      INSERT OR IGNORE INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'ws_cindermarch', 'Terminal 6', 'Test', 'repo_t6', ?)
    `).run(now);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES ('team_1', 'ws_cindermarch', 'Core', 'core', 'Core team', 'u_owner', 'terminal-6', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO team_members (id, team_id, user_id, role, joined_at)
      VALUES ('tm_1', 'team_1', 'u_dev', 'member', ?)
    `).run(now);

    const tablesToCheck = ['workspaces', 'users', 'workspace_members', 'workspace_invitations', 'team_members', 'teams'];
    const countRows = () =>
      Object.fromEntries(
        tablesToCheck.map((t) => [t, (db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c])
      );

    const getTriggersAndIndexes = () =>
      db
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('trigger', 'index') AND sql IS NOT NULL ORDER BY type, name")
        .all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>;

    const countsBefore = countRows();
    const objectsBefore = getTriggersAndIndexes();
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // 3. Apply migration 017
    runMigrations(db);

    const countsAfter = countRows();
    const objectsAfter = getTriggersAndIndexes();

    // Row counts unchanged
    expect(countsAfter).toEqual(countsBefore);

    // Trigger & index names identical
    expect(objectsAfter.map((o) => `${o.type}:${o.name}:${o.tbl_name}`)).toEqual(
      objectsBefore.map((o) => `${o.type}:${o.name}:${o.tbl_name}`)
    );

    // Foreign keys valid
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // designer and qa are now insertable in workspace_members and workspace_invitations
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES
        ('u_des', 'des', 'Designer', 'des@example.test', '', '["designer"]', 'ws_cindermarch', ?, ?),
        ('u_qa', 'qa', 'QA', 'qa@example.test', '', '["qa"]', 'ws_cindermarch', ?, ?)
    `).run(now, now, now, now);

    expect(() => {
      db.prepare(`
        INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
        VALUES
          ('wm_des', 'ws_cindermarch', 'u_des', 'designer', 'active', ?),
          ('wm_qa', 'ws_cindermarch', 'u_qa', 'qa', 'active', ?)
      `).run(now, now);
    }).not.toThrow();

    expect(() => {
      db.prepare(`
        INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
        VALUES
          ('inv_des', 'ws_cindermarch', 'des2@example.test', 'tok_des', 'designer', 'pending', 'u_owner', ?, ?),
          ('inv_qa', 'ws_cindermarch', 'qa2@example.test', 'tok_qa', 'qa', 'pending', 'u_owner', ?, ?)
      `).run(now, exp, now, exp);
    }).not.toThrow();

    // Invalid role still rejected
    expect(() => {
      db.prepare(`
        INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
        VALUES ('inv_bad', 'ws_cindermarch', 'bad@example.test', 'tok_bad', 'invalid_role', 'pending', 'u_owner', ?, ?)
      `).run(now, exp);
    }).toThrow(/CHECK constraint failed/i);

    // Super-admin cap trigger still fires (3 already exist: u_owner, u_sa1, u_sa2)
    expect(() => {
      db.prepare(`
        UPDATE workspace_members SET role = 'super_admin' WHERE id = 'wm_dev'
      `).run();
    }).toThrow(/Access control limit reached/i);

    db.close();
  });

  it('rolls back atomically if migration 017 fails after dropping tables and before committing', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db, 16);

    const now = new Date().toISOString();
    const exp = new Date(Date.now() + 86400_000).toISOString();

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES
        ('u_owner', 'owner', 'Owner', 'owner@example.test', '', '["owner"]', ?, ?),
        ('u_dev', 'dev', 'Dev', 'dev@example.test', '', '["developer"]', ?, ?)
    `).run(now, now, now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'u_owner', 'u_owner', ?, ?)
    `).run(now, now);

    db.prepare("UPDATE users SET workspace_id = 'ws_cindermarch'").run();

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
      VALUES
        ('wm_owner', 'ws_cindermarch', 'u_owner', 'owner', 'active', ?),
        ('wm_dev', 'ws_cindermarch', 'u_dev', 'developer', 'active', ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
      VALUES ('inv_1', 'ws_cindermarch', 'invitee@example.test', 'tok_1', 'reviewer', 'pending', 'u_owner', ?, ?)
    `).run(now, exp);

    db.prepare(`
      INSERT OR IGNORE INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'ws_cindermarch', 'Terminal 6', 'Test', 'repo_t6', ?)
    `).run(now);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES ('team_1', 'ws_cindermarch', 'Core', 'core', 'Core team', 'u_owner', 'terminal-6', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO team_members (id, team_id, user_id, role, joined_at)
      VALUES ('tm_1', 'team_1', 'u_dev', 'member', ?)
    `).run(now);

    const tablesToCheck = ['workspaces', 'users', 'workspace_members', 'workspace_invitations', 'team_members', 'teams'];
    const countRows = () =>
      Object.fromEntries(
        tablesToCheck.map((t) => [t, (db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c])
      );
    const getTriggersAndIndexes = () =>
      db
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('trigger', 'index') AND sql IS NOT NULL AND name != 'trg_force_fail_m17' ORDER BY type, name")
        .all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>;
    const getTableNames = () =>
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map(
        (r) => r.name
      );

    const countsBefore = countRows();
    const objectsBefore = getTriggersAndIndexes();
    const tablesBefore = getTableNames();

    // Force failure right before COMMIT (after DROP/RENAME of both tables & trigger/index recreation)
    db.exec(`
      CREATE TRIGGER trg_force_fail_m17
      BEFORE INSERT ON _migrations
      WHEN NEW.name = '017_add_designer_qa_roles'
      BEGIN
        SELECT RAISE(ABORT, 'Forced failure before commit');
      END;
    `);

    expect(() => runMigrations(db)).toThrow(/Forced failure before commit/);

    // Verify complete rollback
    expect(countRows()).toEqual(countsBefore);
    expect(getTriggersAndIndexes()).toEqual(objectsBefore);
    expect(getTableNames()).toEqual(tablesBefore);
    expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
    expect(db.prepare("SELECT name FROM _migrations WHERE name = '017_add_designer_qa_roles'").get()).toBeUndefined();

    // Old CHECK constraint still active
    expect(() => {
      db.prepare(`
        INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
        VALUES ('inv_des_fail', 'ws_cindermarch', 'des@example.test', 'tok_des_fail', 'designer', 'pending', 'u_owner', ?, ?)
      `).run(now, exp);
    }).toThrow(/CHECK constraint failed/i);

    // Remove failure trigger and re-run migrations -> 017 succeeds cleanly
    db.exec('DROP TRIGGER trg_force_fail_m17;');
    expect(() => runMigrations(db)).not.toThrow();

    expect(countRows()).toEqual(countsBefore);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare("SELECT name FROM _migrations WHERE name = '017_add_designer_qa_roles'").get()).toBeDefined();
    expect(() => {
      db.prepare(`
        INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
        VALUES ('inv_des_ok', 'ws_cindermarch', 'des@example.test', 'tok_des_ok', 'designer', 'pending', 'u_owner', ?, ?)
      `).run(now, exp);
    }).not.toThrow();

    db.close();
  });
});
