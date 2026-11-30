import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import request from 'supertest';
import { app } from '../app.js';
import { setDbForTesting } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

describe('Evidence file download disposition', () => {
  let db: DatabaseSync;
  const savedEnv = { ...process.env };
  const storedFiles: string[] = [];
  const tempFiles: string[] = [];

  const auth = () => devAuthHeaders('dev@example.test');

  const uploadFile = async (filename: string) => {
    const tempFile = path.resolve(process.cwd(), filename);
    fs.writeFileSync(tempFile, 'test content');
    tempFiles.push(tempFile);

    const res = await request(app)
      .post('/api/evidence/upload')
      .set(auth())
      .field('description', `Upload of ${filename}`)
      .attach('file', tempFile);

    expect(res.status).toBe(201);
    const storedFilename = res.body.evidence.stored_filename as string;
    storedFiles.push(path.resolve(process.cwd(), 'uploads', storedFilename));
    return res.body.evidence;
  };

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
    for (const file of [...storedFiles, ...tempFiles]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    storedFiles.length = 0;
    tempFiles.length = 0;
    setDbForTesting(null);
    db.close();
    process.env = { ...savedEnv };
  });

  it('serves image uploads inline with nosniff', async () => {
    const evidence = await uploadFile('scratch_download_inline.png');

    const res = await request(app)
      .get(`/api/evidence/${evidence.id}/file`)
      .set(auth());

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^image\/png/);
    expect(res.headers['content-disposition']).toMatch(/^inline;/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('forces text uploads to download as attachments with nosniff', async () => {
    const evidence = await uploadFile('scratch_download_attachment.txt');

    const res = await request(app)
      .get(`/api/evidence/${evidence.id}/file`)
      .set(auth());

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});
