import { v4 as uuidv4 } from 'uuid';
import path from 'node:path';
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db, DbBatchStatement } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { Evidence, EvidenceType } from '../types/index.js';
import { buildActivityStatement } from './activityService.js';
import { TaskAuthService, assertActiveMember } from './taskAuthService.js';
import { normalizeOptionalHttpUrl } from '../utils/safeUrl.js';

interface ScopedFilters {
  taskId?: string;
  evidenceType?: string;
  workspaceId: string;
  userId: string;
}

function httpError(statusCode: number, message: string): Error {
  const err = new Error(message) as Error & { statusCode: number; status: number };
  err.statusCode = statusCode;
  err.status = statusCode;
  return err;
}

async function isActiveWorkspaceMember(
  userId: string,
  workspaceId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<boolean> {
  const db = asDb(dbInput);
  const row = await db.get(`
    SELECT 1 FROM workspace_members
    WHERE workspace_id = ? AND user_id = ? AND is_suspended = 0 AND status = 'active'
  `, [workspaceId, userId]);

  return Boolean(row);
}

async function isWorkspaceMember(
  userId: string,
  workspaceId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<boolean> {
  const db = asDb(dbInput);
  const row = await db.get(`
    SELECT 1 FROM workspace_members
    WHERE workspace_id = ? AND user_id = ?
  `, [workspaceId, userId]);

  return Boolean(row);
}

function taskBelongsToWorkspace(evidence: any, workspaceId: string): boolean {
  if (evidence.task_workspace_id === null && workspaceId !== 'ws_cindermarch') {
    return false;
  }
  return (evidence.task_workspace_id ?? 'ws_cindermarch') === workspaceId;
}

async function canViewEvidence(
  evidence: any,
  userId: string,
  workspaceId: string,
  perms: Awaited<ReturnType<typeof TaskAuthService.getPermissions>>,
  dbInput: Db | DatabaseSync = getDb()
): Promise<boolean> {
  const db = asDb(dbInput);
  if (!(await isActiveWorkspaceMember(userId, workspaceId, db))) {
    return false;
  }

  if (evidence.task_id) {
    return taskBelongsToWorkspace(evidence, workspaceId);
  }

  if (evidence.uploader_id === userId) {
    return true;
  }

  if (!(await isWorkspaceMember(evidence.uploader_id, workspaceId, db))) {
    return false;
  }

  return perms.canManageAll;
}

export async function createEvidence(
  data: {
    taskId?: string | null;
    originalFilename: string;
    storedFilename: string;
    filePath: string;
    contentType: string;
    fileSize: number;
    evidenceType: EvidenceType;
    description: string;
    externalUrl?: string | null;
    relatedChangesetId?: string | null;
  },
  uploaderId: string,
  workspaceIdOrDb: string | Db | DatabaseSync = 'ws_cindermarch',
  dbArg?: Db | DatabaseSync
): Promise<Evidence> {
  const workspaceId = typeof workspaceIdOrDb === 'string' ? workspaceIdOrDb : 'ws_cindermarch';
  const db = asDb(typeof workspaceIdOrDb === 'string' ? dbArg || getDb() : workspaceIdOrDb);

  assertActiveMember(await TaskAuthService.getPermissions(uploaderId, workspaceId, db));

  const urlCheck = normalizeOptionalHttpUrl(data.externalUrl);
  if (!urlCheck.valid) {
    throw httpError(400, urlCheck.error);
  }
  const normalizedExternalUrl = urlCheck.url;

  if (data.taskId) {
    const task = await db.get<{ id: string; workspace_id: string | null }>(
      'SELECT id, workspace_id FROM tasks WHERE id = ?',
      [data.taskId]
    );

    if (!task) {
      throw httpError(404, `Task ${data.taskId} not found.`);
    }

    if ((task.workspace_id || 'ws_cindermarch') !== workspaceId) {
      throw httpError(403, 'Access denied: Task belongs to a different workspace.');
    }
  }

  const id = `ev_${Date.now()}_${uuidv4().slice(0, 8)}`;
  const now = new Date().toISOString();

  const statements: DbBatchStatement[] = [
    {
      sql: `
        INSERT INTO evidence (
          id, task_id, uploader_id, original_filename, stored_filename,
          file_path, content_type, file_size, evidence_type,
          description, external_url, related_changeset_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      params: [
        id,
        data.taskId || null,
        uploaderId,
        data.originalFilename,
        data.storedFilename,
        data.filePath,
        data.contentType,
        data.fileSize,
        data.evidenceType,
        data.description,
        normalizedExternalUrl,
        data.relatedChangesetId || null,
        now
      ]
    }
  ];

  if (data.taskId) {
    statements.push(
      buildActivityStatement({
        actorId: uploaderId,
        action: 'evidence_uploaded',
        relatedTaskId: data.taskId,
        previousValue: null,
        newValue: data.originalFilename,
        source: 'application',
        metadata: { evidenceId: id, evidenceType: data.evidenceType, size: data.fileSize }
      })
    );
  }

  await db.batch(statements);

  return {
    id,
    task_id: data.taskId || null,
    uploader_id: uploaderId,
    original_filename: data.originalFilename,
    stored_filename: data.storedFilename,
    file_path: data.filePath,
    content_type: data.contentType,
    file_size: data.fileSize,
    evidence_type: data.evidenceType,
    description: data.description,
    external_url: normalizedExternalUrl,
    related_changeset_id: data.relatedChangesetId || null,
    created_at: now
  };
}

export async function getEvidence(
  filters: ScopedFilters,
  dbInput: Db | DatabaseSync = getDb()
): Promise<any[]> {
  const db = asDb(dbInput);
  if (!(await isActiveWorkspaceMember(filters.userId, filters.workspaceId, db))) {
    return [];
  }

  const perms = await TaskAuthService.getPermissions(filters.userId, filters.workspaceId, db);
  // The isActiveWorkspaceMember guard above already returned [] for inactive callers;
  // this keeps the explicit active-member check next to the permission it depends on.
  assertActiveMember(perms);
  const conditions: string[] = [];
  const params: any[] = [];

  if (filters.taskId) {
    conditions.push('e.task_id = ?');
    params.push(filters.taskId);
  }
  if (filters.evidenceType) {
    conditions.push('e.evidence_type = ?');
    params.push(filters.evidenceType);
  }

  conditions.push(`
    (
      (e.task_id IS NOT NULL AND COALESCE(t.workspace_id, 'ws_cindermarch') = ?)
      OR (
        e.task_id IS NULL
        AND (
          e.uploader_id = ?
          OR (? = 1 AND EXISTS (
            SELECT 1 FROM workspace_members wm
            WHERE wm.workspace_id = ? AND wm.user_id = e.uploader_id
          ))
        )
      )
    )
  `);
  params.push(filters.workspaceId, filters.userId, perms.canManageAll ? 1 : 0, filters.workspaceId);

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  return await db.all(`
    SELECT 
      e.*,
      u.display_name as uploader_name,
      u.username as uploader_username,
      t.title as task_title
    FROM evidence e
    JOIN users u ON e.uploader_id = u.id
    LEFT JOIN tasks t ON e.task_id = t.id
    ${whereClause}
    ORDER BY e.created_at DESC
  `, params);
}

export async function getEvidenceById(id: string, dbInput: Db | DatabaseSync = getDb()): Promise<any> {
  const db = asDb(dbInput);
  return await db.get(`
    SELECT 
      e.*,
      u.display_name as uploader_name,
      u.username as uploader_username,
      t.title as task_title,
      t.workspace_id as task_workspace_id,
      t.team_id as task_team_id
    FROM evidence e
    JOIN users u ON e.uploader_id = u.id
    LEFT JOIN tasks t ON e.task_id = t.id
    WHERE e.id = ?
  `, [id]);
}

export async function getAuthorizedEvidenceById(
  id: string,
  userId: string,
  workspaceId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<any> {
  const db = asDb(dbInput);
  const evidence = await getEvidenceById(id, db);
  if (!evidence) {
    throw httpError(404, `Evidence ${id} not found.`);
  }

  const perms = await TaskAuthService.getPermissions(userId, workspaceId, db);
  assertActiveMember(perms);
  if (!(await canViewEvidence(evidence, userId, workspaceId, perms, db))) {
    throw httpError(403, 'Access denied: You do not have permission to access this evidence.');
  }

  return evidence;
}

export async function deleteEvidence(
  id: string,
  actorId: string,
  workspaceId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<void> {
  const db = asDb(dbInput);
  const evidence = await getEvidenceById(id, db);
  if (!evidence) {
    throw httpError(404, `Evidence ${id} not found.`);
  }

  const perms = await TaskAuthService.getPermissions(actorId, workspaceId, db);
  assertActiveMember(perms);

  const belongsToWorkspace = evidence.task_id
    ? taskBelongsToWorkspace(evidence, workspaceId)
    : await isWorkspaceMember(evidence.uploader_id, workspaceId, db);

  if (!belongsToWorkspace) {
    throw httpError(403, 'Access denied: Evidence belongs to a different workspace.');
  }

  const isUploader = evidence.uploader_id === actorId;
  const managesTaskTeam = Boolean(
    perms.isTeamManager &&
      evidence.task_team_id &&
      perms.managedTeamIds.includes(evidence.task_team_id)
  );

  if (!isUploader && !perms.canManageAll && !managesTaskTeam) {
    throw httpError(403, 'Access denied: You are not authorized to delete this evidence.');
  }

  const statements: DbBatchStatement[] = [
    {
      sql: 'DELETE FROM evidence WHERE id = ?',
      params: [id]
    }
  ];

  if (evidence.task_id) {
    statements.push(
      buildActivityStatement({
        actorId,
        action: 'evidence_removed',
        relatedTaskId: evidence.task_id,
        previousValue: evidence.original_filename,
        newValue: null,
        source: 'application',
        metadata: { evidenceId: id }
      })
    );
  }

  await db.batch(statements);

  // Best-effort file removal after DB deletion, only if no other row references the file
  if (evidence.stored_filename) {
    const otherRef = await db.get<{ id: string }>(
      'SELECT id FROM evidence WHERE stored_filename = ? LIMIT 1',
      [evidence.stored_filename]
    );
    if (!otherRef) {
      const safeFilename = path.basename(evidence.stored_filename);
      const fullPath = path.resolve(process.cwd(), 'uploads', safeFilename);
      if (fs.existsSync(fullPath)) {
        try {
          fs.unlinkSync(fullPath);
        } catch (err) {
          console.warn(`Could not delete file from disk: ${fullPath}`, err);
        }
      }
    }
  }
}
