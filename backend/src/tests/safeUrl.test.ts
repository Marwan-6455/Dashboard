import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { app } from '../app.js';
import { setDbForTesting } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import { parseHttpUrl } from '../utils/safeUrl.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

describe('parseHttpUrl', () => {
  it('rejects dangerous schemes, obfuscated schemes, relative URLs, credentials, oversized values, and non-strings', () => {
    const invalidInputs: unknown[] = [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,x',
      'vbscript:x',
      'file:///etc/passwd',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      '//evil.test',
      '/relative/path',
      'https://user:pass@host.test/path',
      `https://example.test/${'a'.repeat(2040)}`,
      '',
      '   ',
      null,
      undefined,
      123,
      { url: 'https://example.test' },
    ];

    for (const input of invalidInputs) {
      expect(parseHttpUrl(input)).toBeNull();
    }
  });

  it('accepts and normalizes http and https URLs', () => {
    expect(parseHttpUrl('http://example.test/a')).toBe('http://example.test/a');
    expect(parseHttpUrl('  HTTPS://Example.test/a  ')).toBe('https://example.test/a');
  });
});

describe('Evidence upload externalUrl validation', () => {
  let db: DatabaseSync;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);
    enableDevAuth();

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES ('usr_dev', 'dev', 'Developer', 'dev@example.test', '', '["developer"]', 'ws_cindermarch', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_dev', 'usr_dev', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES ('wm_dev', 'ws_cindermarch', 'usr_dev', 'developer', 'active', 0, ?)
    `).run(now);
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
    process.env = { ...savedEnv };
  });

  it('returns 400 and creates no row when evidence upload receives a non-http(s) externalUrl', async () => {
    const res = await request(app)
      .post('/api/evidence/upload')
      .set(devAuthHeaders('dev@example.test'))
      .send({
        description: 'Malicious link',
        externalUrl: 'javascript:alert(1)',
      });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Only http and https links are allowed.' });

    const countRow = db.prepare('SELECT COUNT(*) AS count FROM evidence').get() as { count: number };
    expect(countRow.count).toBe(0);
  });
});
