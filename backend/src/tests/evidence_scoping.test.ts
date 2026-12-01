import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.js';
import { runMigrations } from '../db/migrations.js';
import { setDbForTesting } from '../db/connection.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';
import { evidenceRouter } from '../routes/evidenceRoutes.js';
import {
  createEvidence,
  deleteEvidence,
  getAuthorizedEvidenceById,
  getEvidence,
  getEvidenceById
} from '../services/evidenceService.js';

const MAIN = 'ws_cindermarch';
const OTHER = 'ws_other';

describe('Evidence workspace scoping and authorization', () => {
  let db: DatabaseSync;
  let app: express.Express;

  beforeEach(() => {
    enableDevAuth();
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);
    runMigrations(db);
    setDbForTesting(db);

    const now = new Date().toISOString();
    const addUser = (id: string, roles: string, workspaceId: string) => {
      db.prepare(`
        INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'hash', ?, ?, ?, ?)
      `).run(id, id, id, `${id}@test.local`, roles, workspaceId, now, now);
    };
    addUser('usr_apex', '["owner","admin"]', MAIN);
    addUser('usr_dev', '["developer"]', MAIN);
    addUser('usr_dev2', '["developer"]', MAIN);
    addUser('usr_mgr', '["team_manager"]', MAIN);
    addUser('usr_other', '["owner","admin"]', OTHER);

    const addWorkspace = (id: string, ownerId: string) => {
      db.prepare(`
        INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, id, id, ownerId, ownerId, now, now);
    };
    addWorkspace(MAIN, 'usr_apex');
    addWorkspace(OTHER, 'usr_other');

    const addMember = (id: string, workspaceId: string, userId: string, role: string) => {
      db.prepare(`
        INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
        VALUES (?, ?, ?, ?, 'active', ?)
      `).run(id, workspaceId, userId, role, now);
    };
    addMember('wm_apex', MAIN, 'usr_apex', 'owner');
    addMember('wm_dev', MAIN, 'usr_dev', 'developer');
    addMember('wm_dev2', MAIN, 'usr_dev2', 'developer');
    addMember('wm_mgr', MAIN, 'usr_mgr', 'team_manager');
    addMember('wm_other', OTHER, 'usr_other', 'owner');

    db.prepare(`
      INSERT INTO projects (id, name, description, repository_id, created_at)
      VALUES ('p_main', 'Main', 'Main project', 'main@repo', ?)
    `).run(now);
    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('p_other', ?, 'Other', 'Other project', 'other@repo', ?)
    `).run(OTHER, now);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES ('team_a', ?, 'Team A', 'team-a', 'Team A', 'usr_mgr', 'p_main', ?, ?)
    `).run(MAIN, now, now);

    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, workspace_id, team_id, priority, status, creator_id, created_at, updated_at)
      VALUES ('task_main', 'Main task', 'Main task body', 'p_main', ?, 'team_a', 'P1', 'In Progress', 'usr_apex', ?, ?)
    `).run(MAIN, now, now);
    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, workspace_id, team_id, priority, status, creator_id, created_at, updated_at)
      VALUES ('task_other', 'Other task', 'Other task body', 'p_other', ?, NULL, 'P1', 'In Progress', 'usr_other', ?, ?)
    `).run(OTHER, now, now);

    const addEvidence = (id: string, taskId: string | null, uploaderId: string) => {
      db.prepare(`
        INSERT INTO evidence (
          id, task_id, uploader_id, original_filename, stored_filename, file_path,
          content_type, file_size, evidence_type, description, created_at
        ) VALUES (?, ?, ?, ?, '', '', 'image/png', 1, 'screenshot', ?, ?)
      `).run(id, taskId, uploaderId, `${id}.png`, id, now);
    };
    addEvidence('ev_main', 'task_main', 'usr_dev');
    addEvidence('ev_other', 'task_other', 'usr_other');
    addEvidence('ev_standalone_dev', null, 'usr_dev');
    addEvidence('ev_standalone_other', null, 'usr_other');

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/evidence', evidenceRouter);
  });

  afterEach(() => {
    setDbForTesting(null);
  });

  it('lists only task evidence from the caller workspace', async () => {
    const rows = await getEvidence({ workspaceId: MAIN, userId: 'usr_dev' }, db);
    const ids = rows.map((row) => row.id);

    expect(ids).toContain('ev_main');
    expect(ids).not.toContain('ev_other');
  });

  it('hides standalone evidence from other members but shows it to workspace admins', async () => {
    const developerRows = await getEvidence({ workspaceId: MAIN, userId: 'usr_dev2' }, db);
    expect(developerRows.map((row) => row.id)).not.toContain('ev_standalone_dev');
    expect(developerRows.map((row) => row.id)).not.toContain('ev_standalone_other');

    const adminRows = await getEvidence({ workspaceId: MAIN, userId: 'usr_apex' }, db);
    expect(adminRows.map((row) => row.id)).toContain('ev_standalone_dev');
    expect(adminRows.map((row) => row.id)).not.toContain('ev_standalone_other');

    const uploaderRows = await getEvidence({ workspaceId: MAIN, userId: 'usr_dev' }, db);
    expect(uploaderRows.map((row) => row.id)).toContain('ev_standalone_dev');
  });

  it('returns raw evidence rows with task workspace and team identifiers', async () => {
    const row = await getEvidenceById('ev_main', db);

    expect(row.task_workspace_id).toBe(MAIN);
    expect(row.task_team_id).toBe('team_a');
  });

  it('rejects evidence creation for a task in another workspace', async () => {
    expect.assertions(1);

    try {
      await createEvidence(
        {
          taskId: 'task_other',
          originalFilename: 'proof.png',
          storedFilename: '',
          filePath: '',
          contentType: 'image/png',
          fileSize: 1,
          evidenceType: 'screenshot',
          description: 'Cross-workspace proof'
        },
        'usr_dev',
        MAIN,
        db
      );
    } catch (err: any) {
      expect(err.statusCode).toBe(403);
    }
  });

  it('rejects evidence creation for a missing task', async () => {
    expect.assertions(1);

    try {
      await createEvidence(
        {
          taskId: 'task_missing',
          originalFilename: 'proof.png',
          storedFilename: '',
          filePath: '',
          contentType: 'image/png',
          fileSize: 1,
          evidenceType: 'screenshot',
          description: 'Missing task proof'
        },
        'usr_dev',
        MAIN,
        db
      );
    } catch (err: any) {
      expect(err.statusCode).toBe(404);
    }
  });

  it('allows only the uploader, admins and the managing team manager to delete evidence', async () => {
    await expect(deleteEvidence('ev_main', 'usr_dev', MAIN, db)).resolves.toBeUndefined();

    db.prepare(`
      INSERT INTO evidence (
        id, task_id, uploader_id, original_filename, stored_filename, file_path,
        content_type, file_size, evidence_type, description, created_at
      ) VALUES ('ev_main_2', 'task_main', 'usr_dev', 'ev_main_2.png', '', '', 'image/png', 1, 'screenshot', 'ev_main_2', ?)
    `).run(new Date().toISOString());

    await expect(deleteEvidence('ev_main_2', 'usr_dev2', MAIN, db)).rejects.toThrow(/not authorized/i);
    expect(await getEvidenceById('ev_main_2', db)).toBeTruthy();

    await expect(deleteEvidence('ev_main_2', 'usr_mgr', MAIN, db)).resolves.toBeUndefined();
  });

  it('lets a workspace admin delete standalone evidence but blocks unrelated developers', async () => {
    await expect(deleteEvidence('ev_standalone_dev', 'usr_dev2', MAIN, db)).rejects.toThrow(/not authorized/i);
    await expect(deleteEvidence('ev_standalone_dev', 'usr_apex', MAIN, db)).resolves.toBeUndefined();
  });

  it('blocks deleting evidence across workspaces', async () => {
    expect.assertions(1);

    try {
      await deleteEvidence('ev_other', 'usr_dev', MAIN, db);
    } catch (err: any) {
      expect(err.statusCode).toBe(403);
    }
  });

  it('returns 404 for a missing evidence row instead of a generic failure', async () => {
    expect.assertions(1);

    try {
      await deleteEvidence('ev_missing', 'usr_apex', MAIN, db);
    } catch (err: any) {
      expect(err.statusCode).toBe(404);
    }
  });

  it('authorizes individual evidence reads by workspace', async () => {
    expect((await getAuthorizedEvidenceById('ev_main', 'usr_dev', MAIN, db)).id).toBe('ev_main');

    expect.assertions(3);
    try {
      await getAuthorizedEvidenceById('ev_other', 'usr_dev', MAIN, db);
    } catch (err: any) {
      expect(err.statusCode).toBe(403);
    }

    try {
      await getAuthorizedEvidenceById('ev_missing', 'usr_dev', MAIN, db);
    } catch (err: any) {
      expect(err.statusCode).toBe(404);
    }
  });

  describe('HTTP routes', () => {
    function authHeaders(userId: string): Record<string, string> {
      const row = db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string };
      return devAuthHeaders(row.email);
    }

    it('returns 403 for cross-workspace evidence and 404 for missing evidence', async () => {
      const headers = authHeaders('usr_dev');

      const cross = await request(app).get('/api/evidence/ev_other').set(headers);
      expect(cross.status).toBe(403);

      const missing = await request(app).get('/api/evidence/ev_missing').set(headers);
      expect(missing.status).toBe(404);

      const own = await request(app).get('/api/evidence/ev_main').set(headers);
      expect(own.status).toBe(200);
      expect(own.body.evidence.id).toBe('ev_main');
    });

    it('does not leak cross-workspace evidence through the list endpoint', async () => {
      const headers = authHeaders('usr_dev');

      const res = await request(app).get('/api/evidence').set(headers);
      const ids = res.body.evidence.map((row: any) => row.id);

      expect(res.status).toBe(200);
      expect(ids).toContain('ev_main');
      expect(ids).not.toContain('ev_other');
    });

    it('enforces delete authorization with 403 and 404 responses', async () => {
      const headers2 = authHeaders('usr_dev2');

      const denied = await request(app).delete('/api/evidence/ev_main').set(headers2);
      expect(denied.status).toBe(403);

      const missing = await request(app).delete('/api/evidence/ev_missing').set(headers2);
      expect(missing.status).toBe(404);

      const uploaderHeaders = authHeaders('usr_dev');
      const allowed = await request(app)
        .delete('/api/evidence/ev_main')
        .set(uploaderHeaders);
      expect(allowed.status).toBe(200);
    });

    it('rejects uploads attached to a task in another workspace', async () => {
      const headers = authHeaders('usr_dev');

      const cross = await request(app)
        .post('/api/evidence/upload')
        .set(headers)
        .field('taskId', 'task_other')
        .field('description', 'Cross-workspace proof')
        .field('externalUrl', 'https://example.test/proof');
      expect(cross.status).toBe(403);
      expect(cross.body.error).toMatch(/different workspace/i);

      const missing = await request(app)
        .post('/api/evidence/upload')
        .set(headers)
        .field('taskId', 'task_missing')
        .field('description', 'Missing task proof')
        .field('externalUrl', 'https://example.test/proof');
      expect(missing.status).toBe(404);
      expect(missing.body.error).toMatch(/not found/i);

      const valid = await request(app)
        .post('/api/evidence/upload')
        .set(headers)
        .field('taskId', 'task_main')
        .field('description', 'Valid proof')
        .field('externalUrl', 'https://example.test/proof');
      expect(valid.status).toBe(201);
    });
  });

  describe('deleteEvidence file removal ordering', () => {
    const createdFiles: string[] = [];

    const createStoredFile = (prefix: string) => {
      const uploadsDir = path.resolve(process.cwd(), 'uploads');
      fs.mkdirSync(uploadsDir, { recursive: true });
      const filename = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`;
      const fullPath = path.join(uploadsDir, filename);
      fs.writeFileSync(fullPath, 'evidence content');
      createdFiles.push(fullPath);
      return { filename, fullPath };
    };

    afterAll(() => {
      for (const f of createdFiles) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {
          // Ignore cleanup errors
        }
      }
    });

    it('deletes DB row and unlinks stored file from uploads', async () => {
      const { filename, fullPath } = createStoredFile('del_ok');
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO evidence (id, task_id, uploader_id, original_filename, stored_filename, file_path, content_type, file_size, evidence_type, description, created_at)
        VALUES ('ev_file_1', 'task_main', 'usr_dev', 'test.txt', ?, ?, 'text/plain', 16, 'document', 'Test', ?)
      `).run(filename, `uploads/${filename}`, now);

      await deleteEvidence('ev_file_1', 'usr_dev', MAIN, db);

      expect(await getEvidenceById('ev_file_1', db)).toBeUndefined();
      expect(fs.existsSync(fullPath)).toBe(false);
    });

    it('skips unlinking stored file when another evidence row still references it', async () => {
      const { filename, fullPath } = createStoredFile('del_shared');
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO evidence (id, task_id, uploader_id, original_filename, stored_filename, file_path, content_type, file_size, evidence_type, description, created_at)
        VALUES
          ('ev_shared_1', 'task_main', 'usr_dev', 'test.txt', ?, ?, 'text/plain', 16, 'document', 'Shared 1', ?),
          ('ev_shared_2', 'task_main', 'usr_dev', 'test.txt', ?, ?, 'text/plain', 16, 'document', 'Shared 2', ?)
      `).run(filename, `uploads/${filename}`, now, filename, `uploads/${filename}`, now);

      await deleteEvidence('ev_shared_1', 'usr_dev', MAIN, db);

      expect(await getEvidenceById('ev_shared_1', db)).toBeUndefined();
      expect(await getEvidenceById('ev_shared_2', db)).toBeDefined();
      expect(fs.existsSync(fullPath)).toBe(true);
    });

    it('still deletes DB row and does not throw when fs.unlinkSync throws', async () => {
      const { filename, fullPath } = createStoredFile('del_err');
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO evidence (id, task_id, uploader_id, original_filename, stored_filename, file_path, content_type, file_size, evidence_type, description, created_at)
        VALUES ('ev_file_err', 'task_main', 'usr_dev', 'test.txt', ?, ?, 'text/plain', 16, 'document', 'Test err', ?)
      `).run(filename, `uploads/${filename}`, now);

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
        throw new Error('EACCES: simulated unlink failure');
      });

      try {
        await expect(deleteEvidence('ev_file_err', 'usr_dev', MAIN, db)).resolves.toBeUndefined();
        expect(await getEvidenceById('ev_file_err', db)).toBeUndefined();
        expect(unlinkSpy).toHaveBeenCalledWith(fullPath);
        expect(warnSpy).toHaveBeenCalled();
      } finally {
        unlinkSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it('leaves both DB row and stored file intact when authorization fails', async () => {
      const { filename, fullPath } = createStoredFile('del_unauth');
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO evidence (id, task_id, uploader_id, original_filename, stored_filename, file_path, content_type, file_size, evidence_type, description, created_at)
        VALUES ('ev_file_unauth', 'task_main', 'usr_dev', 'test.txt', ?, ?, 'text/plain', 16, 'document', 'Test unauth', ?)
      `).run(filename, `uploads/${filename}`, now);

      await expect(deleteEvidence('ev_file_unauth', 'usr_dev2', MAIN, db)).rejects.toMatchObject({ statusCode: 403 });

      expect(await getEvidenceById('ev_file_unauth', db)).toBeDefined();
      expect(fs.existsSync(fullPath)).toBe(true);
    });
  });
});
