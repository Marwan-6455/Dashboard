import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import path from 'node:path';
import fs from 'node:fs';
import { SCHEMA_SQL } from '../db/schema.js';
import { runMigrations } from '../db/migrations.js';
import { getDb } from '../db/connection.js';
import { app } from '../app.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

describe('Evidence Upload Validation & Security', () => {
  const leadEmail = 'lead@cindermarch.internal';
  const storedFiles: string[] = [];

  afterAll(() => {
    for (const file of storedFiles) {
      try {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  beforeEach(async () => {
    enableDevAuth();
    const db = getDb();
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);
    runMigrations(db);

    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES ('usr_lead', 'lead', 'Engine Lead', ?, '', '["admin"]', ?, ?)
      ON CONFLICT(id) DO UPDATE SET email = excluded.email, roles = excluded.roles
    `).run(leadEmail, now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_lead', 'usr_lead', ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at, is_suspended)
      VALUES ('wm_lead_evidence_test', 'ws_cindermarch', 'usr_lead', 'admin', 'active', ?, 0)
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = 'admin', status = 'active', is_suspended = 0
    `).run(now);
  });

  it('rejects dangerous executable files (.exe, .bat, etc.)', async () => {
    const tempFile = path.resolve(process.cwd(), 'scratch_test_malicious.exe');
    fs.writeFileSync(tempFile, 'MZ fake binary');

    try {
      const res = await request(app)
        .post('/api/evidence/upload')
        .set(devAuthHeaders(leadEmail))
        .field('description', 'Attempted malicious upload')
        .attach('file', tempFile);

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/prohibited|unsupported/i);
    } finally {
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    }
  });

  it('accepts valid image uploads and records evidence metadata', async () => {
    const uniqueName = `scratch_test_valid_${Date.now()}_${Math.random().toString(36).slice(2)}.png`;
    const tempFile = path.resolve(process.cwd(), uniqueName);
    fs.writeFileSync(tempFile, 'PNG fake image content');

    try {
      const res = await request(app)
        .post('/api/evidence/upload')
        .set(devAuthHeaders(leadEmail))
        .field('description', 'Valid platform screenshot')
        .field('evidenceType', 'screenshot')
        .attach('file', tempFile);

      expect(res.status).toBe(201);
      expect(res.body.evidence).toBeTruthy();
      expect(res.body.evidence.original_filename).toBe(uniqueName);
      expect(res.body.evidence.evidence_type).toBe('screenshot');
      if (res.body.evidence.stored_filename) {
        storedFiles.push(path.resolve(process.cwd(), 'uploads', res.body.evidence.stored_filename));
      }
    } finally {
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    }
  });
});
