import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { ManualUVCSProvider } from '../integrations/ManualUVCSProvider.js';
import { UVCSChangeset } from '../types/index.js';
import { buildActivityStatement, buildGuardedActivityStatement } from './activityService.js';
import { normalizeOptionalHttpUrl } from '../utils/safeUrl.js';

const uvcsProvider = new ManualUVCSProvider();

export function getUVCSProvider() {
  return uvcsProvider;
}

export async function recordChangeset(
  data: {
    repositoryId?: string;
    changesetId: string;
    branch?: string | null;
    comment: string;
    author: string;
    timestamp?: string;
    affectedFiles?: string[];
    externalLink?: string | null;
    taskId?: string | null;
  },
  userId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<UVCSChangeset> {
  const db = asDb(dbInput);
  const linkCheck = normalizeOptionalHttpUrl(data.externalLink);
  if (!linkCheck.valid) {
    const err = new Error(linkCheck.error) as Error & { statusCode: number };
    err.statusCode = 400;
    throw err;
  }
  const repoId = data.repositoryId || 'Terminal6-Main@cindermarch';
  const cleanCsId = data.changesetId.trim();
  const now = new Date().toISOString();
  const timestamp = data.timestamp || now;
  const affectedFilesJson = data.affectedFiles ? JSON.stringify(data.affectedFiles) : null;

  // Check if this changeset already exists in repository
  const existing = await db.get<any>(
    'SELECT * FROM uvcs_changesets WHERE repository_id = ? AND changeset_id = ?',
    [repoId, cleanCsId]
  );

  let changesetId: string;

  if (existing) {
    changesetId = existing.id;
  } else {
    changesetId = `cs_${Date.now()}_${uuidv4().slice(0, 8)}`;
    const insertResult = await db.run(`
      INSERT INTO uvcs_changesets (
        id, repository_id, changeset_id, branch, comment, author,
        timestamp, affected_files_json, source, validation_status,
        external_link, created_by, created_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'manual', 'unverified_manual', ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM uvcs_changesets WHERE repository_id = ? AND changeset_id = ?
      )
    `, [
      changesetId,
      repoId,
      cleanCsId,
      data.branch || null,
      data.comment.trim(),
      data.author.trim(),
      timestamp,
      affectedFilesJson,
      linkCheck.url,
      userId,
      now,
      repoId,
      cleanCsId
    ]);

    if (insertResult.changes === 0) {
      const raced = await db.get<{ id: string }>(
        'SELECT id FROM uvcs_changesets WHERE repository_id = ? AND changeset_id = ?',
        [repoId, cleanCsId]
      );
      if (raced) {
        changesetId = raced.id;
      }
    }
  }

  // Link to task if specified
  if (data.taskId) {
    await linkChangesetToTask(data.taskId, changesetId, userId, db);
  }

  return (await db.get<UVCSChangeset>('SELECT * FROM uvcs_changesets WHERE id = ?', [changesetId]))!;
}

export async function linkChangesetToTask(
  taskId: string,
  changesetId: string,
  userId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<void> {
  const db = asDb(dbInput);
  const existing = await db.get(
    'SELECT * FROM task_changesets WHERE task_id = ? AND changeset_id = ?',
    [taskId, changesetId]
  );

  if (!existing) {
    const id = `tc_${uuidv4().slice(0, 8)}`;
    const now = new Date().toISOString();
    const cs = await db.get<{ changeset_id: string }>(
      'SELECT changeset_id FROM uvcs_changesets WHERE id = ?',
      [changesetId]
    );

    const activityStmt = buildGuardedActivityStatement(
      {
        actorId: userId,
        action: 'changeset_linked',
        relatedTaskId: taskId,
        previousValue: null,
        newValue: cs?.changeset_id || changesetId,
        source: 'application',
        metadata: { changesetId, repoChangeset: cs?.changeset_id }
      },
      'EXISTS (SELECT 1 FROM task_changesets WHERE id = ?)',
      [id]
    );

    await db.batch([
      {
        sql: `
          INSERT INTO task_changesets (id, task_id, changeset_id, linked_by, created_at)
          SELECT ?, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM task_changesets WHERE task_id = ? AND changeset_id = ?
          )
        `,
        params: [id, taskId, changesetId, userId, now, taskId, changesetId]
      },
      activityStmt
    ]);
  }
}

export async function unlinkChangesetFromTask(
  taskId: string,
  changesetId: string,
  userId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<void> {
  const db = asDb(dbInput);
  const cs = await db.get<{ changeset_id: string }>(
    'SELECT changeset_id FROM uvcs_changesets WHERE id = ?',
    [changesetId]
  );

  const activityStmt = buildActivityStatement({
    actorId: userId,
    action: 'changeset_unlinked',
    relatedTaskId: taskId,
    previousValue: cs?.changeset_id || changesetId,
    newValue: null,
    source: 'application',
    metadata: { changesetId }
  });

  await db.batch([
    {
      sql: 'DELETE FROM task_changesets WHERE task_id = ? AND changeset_id = ?',
      params: [taskId, changesetId]
    },
    activityStmt
  ]);
}

export async function getChangesets(
  filters: {
    taskId?: string;
    author?: string;
  } = {},
  dbInput: Db | DatabaseSync = getDb()
): Promise<any[]> {
  const db = asDb(dbInput);
  const conditions: string[] = [];
  const params: any[] = [];

  if (filters.taskId) {
    conditions.push('cs.id IN (SELECT changeset_id FROM task_changesets WHERE task_id = ?)');
    params.push(filters.taskId);
  }
  if (filters.author) {
    conditions.push('cs.author = ?');
    params.push(filters.author);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  return await db.all(`
    SELECT 
      cs.*,
      u.display_name as creator_name,
      (SELECT COUNT(*) FROM task_changesets tc WHERE tc.changeset_id = cs.id) as linked_tasks_count
    FROM uvcs_changesets cs
    LEFT JOIN users u ON cs.created_by = u.id
    ${whereClause}
    ORDER BY cs.timestamp DESC
  `, params);
}
