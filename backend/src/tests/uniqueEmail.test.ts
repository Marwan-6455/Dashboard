import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import { app } from '../app.js';
import { runMigrations } from '../db/migrations.js';
import { setDbForTesting } from '../db/connection.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

describe('Unique & Immutable User Email', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    enableDevAuth();
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES ('usr_1', 'alice', 'Alice', 'alice@cindermarch.studio', '', '["developer"]', 'ws_cindermarch', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_1', 'usr_1', ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
      VALUES ('wm_1', 'ws_cindermarch', 'usr_1', 'owner', 'active', ?)
      ON CONFLICT(workspace_id, user_id) DO NOTHING
    `).run(now);
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
  });

  it('rejects duplicate emails differing only by case via the unique index', () => {
    const now = new Date().toISOString();
    expect(() => {
      db.prepare(`
        INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
        VALUES ('usr_2', 'alice2', 'Alice Two', 'Alice@Cindermarch.Studio', '', '["developer"]', ?, ?)
      `).run(now, now);
    }).toThrow(/UNIQUE constraint failed/i);
  });

  it('migration 016 fails clearly when existing DB has case-insensitive duplicate emails', () => {
    const legacyDb = new DatabaseSync(':memory:');
    legacyDb.exec('PRAGMA foreign_keys = ON;');
    runMigrations(legacyDb);
    legacyDb.exec("DROP INDEX IF EXISTS idx_users_email_lower; DELETE FROM _migrations WHERE name = '016_unique_lower_email';");

    const now = new Date().toISOString();
    legacyDb.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES
        ('u1', 'dup1', 'Dup 1', 'dup@cindermarch.studio', '', '["developer"]', ?, ?),
        ('u2', 'dup2', 'Dup 2', 'DUP@cindermarch.studio', '', '["developer"]', ?, ?)
    `).run(now, now, now, now);

    expect(() => runMigrations(legacyDb)).toThrow(/dup@cindermarch\.studio/i);
    legacyDb.close();
  });

  it('migrates an existing database without duplicates cleanly', () => {
    const existingDb = new DatabaseSync(':memory:');
    existingDb.exec('PRAGMA foreign_keys = ON;');
    runMigrations(existingDb);
    existingDb.exec("DROP INDEX IF EXISTS idx_users_email_lower; DELETE FROM _migrations WHERE name = '016_unique_lower_email';");

    const now = new Date().toISOString();
    existingDb.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES ('u1', 'clean', 'Clean User', 'clean@cindermarch.studio', '', '["developer"]', ?, ?)
    `).run(now, now);

    expect(() => runMigrations(existingDb)).not.toThrow();
    const mig = existingDb.prepare("SELECT name FROM _migrations WHERE name = '016_unique_lower_email'").get();
    expect(mig).toBeDefined();
    existingDb.close();
  });

  it('rejects attempts to change email via PATCH /api/auth/profile with 400', async () => {
    const res = await request(app)
      .patch('/api/auth/profile')
      .set(devAuthHeaders('alice@cindermarch.studio'))
      .send({ displayName: 'Alice Updated', email: 'attacker@cindermarch.studio' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/email/i);

    const row = db.prepare('SELECT email FROM users WHERE id = ?').get('usr_1') as { email: string };
    expect(row.email).toBe('alice@cindermarch.studio');
  });
});
