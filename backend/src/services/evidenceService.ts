import { v4 as uuidv4 } from 'uuid';
import path from 'node:path';
import fs from 'node:fs';
import { getDb } from '../db/connection.js';
import { Evidence, EvidenceType } from '../types/index.js';
import { recordActivity } from './activityService.js';
import { TaskAuthService, assertActiveMember } from './taskAuthService.js';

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

function isActiveWorkspaceMember(userId: string, workspaceId: string, db = getDb()): boolean {
  const row = db.prepare(`
    SELECT 1 FROM workspace_members
    WHERE workspace_id = ? AND user_id = ? AND is_suspended = 0 AND status = 'active'
  `).get(workspaceId, userId);

  return Boolean(row);
}

function isWorkspaceMember(userId: string, workspaceId: string, db = getDb()): boolean {
  const row = db.prepare(`
    SELECT 1 FROM workspace_members
    WHERE workspace_id = ? AND user_id = ?
  `).get(workspaceId, userId);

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
  db = getDb()
): Promise<boolean> {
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
  workspaceIdOrDb: string | ReturnType<typeof getDb> = 'ws_cindermarch',
  dbArg?: ReturnType<typeof getDb>
): Promise<Evidence> {
  const workspaceId = typeof workspaceIdOrDb === 'string' ? workspaceIdOrDb : 'ws_cindermarch';
  const db = typeof workspaceIdOrDb === 'string' ? dbArg || getDb() : workspaceIdOrDb;

  assertActiveMember(await TaskAuthService.getPermissions(uploaderId, workspaceId, db));

  if (data.taskId) {
    const task = db.prepare('SELECT id, workspace_id FROM tasks WHERE id = ?').get(data.taskId) as
      | { id: string; workspace_id: string | null }
      | undefined;

    if (!task) {
      throw httpError(404, `Task ${data.taskId} not found.`);
    }

    if ((task.workspace_id || 'ws_cindermarch') !== workspaceId) {
      throw httpError(403, 'Access denied: Task belongs to a different workspace.');
    }
  }

  const id = `ev_${Date.now()}_${uuidv4().slice(0, 8)}`;
  const now = new Date().toISOString();

  const stmt = db.prepare(`
    INSERT INTO evidence (
      id, task_id, uploader_id, original_filename, stored_filename,
      file_path, content_type, file_size, evidence_type,
      description, external_url, related_changeset_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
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
    data.externalUrl || null,
    data.relatedChangesetId || null,
    now
  );

  if (data.taskId) {
    await recordActivity(
      uploaderId,
      'evidence_uploaded',
      data.taskId,
      null,
      data.originalFilename,
      'application',
      { evidenceId: id, evidenceType: data.evidenceType, size: data.fileSize },
      db
    );
  }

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
    external_url: data.externalUrl || null,
    related_changeset_id: data.relatedChangesetId || null,
    created_at: now
  };
}

export async function getEvidence(filters: ScopedFilters, db = getDb()): Promise<any[]> {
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

  const stmt = db.prepare(`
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
  `);

  return stmt.all(...params);
}

export function getEvidenceById(id: string, db = getDb()): any {
  const stmt = db.prepare(`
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
  `);
  return stmt.get(id);
}

export async function getAuthorizedEvidenceById(
  id: string,
  userId: string,
  workspaceId: string,
  db = getDb()
): Promise<any> {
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

export async function deleteEvidence(id: string, actorId: string, workspaceId: string, db = getDb()): Promise<void> {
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

  // Delete file from disk if stored locally
  if (evidence.stored_filename) {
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

  db.prepare('DELETE FROM evidence WHERE id = ?').run(id);

  if (evidence.task_id) {
    await recordActivity(
      actorId,
      'evidence_removed',
      evidence.task_id,
      evidence.original_filename,
      null,
      'application',
      { evidenceId: id },
      db
    );
  }
}
