import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db, DbBatchStatement } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { ActivityEvent, ActivitySource } from '../types/index.js';

export interface ActivityParams {
  actorId?: string | null;
  action: string;
  relatedTaskId?: string | null;
  previousValue?: string | null;
  newValue?: string | null;
  source?: ActivitySource;
  metadata?: Record<string, any> | null;
}

export function buildActivityStatement(params: ActivityParams): DbBatchStatement {
  const eventId = `act_${Date.now()}_${uuidv4().slice(0, 8)}`;
  const now = new Date().toISOString();
  const metadataJson = params.metadata ? JSON.stringify(params.metadata) : null;

  return {
    sql: `
    INSERT INTO activity_events (id, actor_id, action, related_task_id, previous_value, new_value, source, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
    params: [
      eventId,
      params.actorId || null,
      params.action,
      params.relatedTaskId || null,
      params.previousValue ?? null,
      params.newValue ?? null,
      params.source || 'application',
      metadataJson,
      now
    ]
  };
}

export function buildGuardedActivityStatement(
  params: ActivityParams,
  existsClause: string,
  existsParams: unknown[] = []
): DbBatchStatement {
  const built = buildActivityStatement(params);
  return {
    sql: `
    INSERT INTO activity_events (id, actor_id, action, related_task_id, previous_value, new_value, source, metadata_json, created_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE ${existsClause}
  `,
    params: [...(built.params ?? []), ...existsParams]
  };
}

export async function recordActivity(
  actorIdOrOptions: string | null | ActivityParams,
  actionOrDb?: string | Db | DatabaseSync,
  relatedTaskId?: string | null,
  previousValue: string | null = null,
  newValue: string | null = null,
  source: ActivitySource = 'application',
  metadata: Record<string, any> | null = null,
  dbPassed?: Db | DatabaseSync
): Promise<ActivityEvent> {
  let actorId: string | null = null;
  let action = '';
  let taskId: string | null = null;
  let prevVal: string | null = null;
  let newVal: string | null = null;
  let src: ActivitySource = 'application';
  let meta: Record<string, any> | null = null;
  let db: Db;

  if (typeof actorIdOrOptions === 'object' && actorIdOrOptions !== null) {
    actorId = actorIdOrOptions.actorId || null;
    action = actorIdOrOptions.action;
    taskId = actorIdOrOptions.relatedTaskId || null;
    prevVal = actorIdOrOptions.previousValue || null;
    newVal = actorIdOrOptions.newValue || null;
    src = actorIdOrOptions.source || 'application';
    meta = actorIdOrOptions.metadata || null;
    db = asDb((actionOrDb as Db | DatabaseSync) || getDb());
  } else {
    actorId = actorIdOrOptions;
    action = (actionOrDb as string) || '';
    taskId = relatedTaskId || null;
    prevVal = previousValue;
    newVal = newValue;
    src = source;
    meta = metadata;
    db = asDb(dbPassed || getDb());
  }

  const built = buildActivityStatement({
    actorId,
    action,
    relatedTaskId: taskId,
    previousValue: prevVal,
    newValue: newVal,
    source: src,
    metadata: meta
  });

  await db.run(built.sql, built.params);

  const [eventId, , , , , , , metadataJson, now] = built.params as [
    string,
    string | null,
    string,
    string | null,
    string | null,
    string | null,
    ActivitySource,
    string | null,
    string
  ];

  return {
    id: eventId,
    actor_id: actorId,
    action,
    related_task_id: taskId,
    previous_value: prevVal,
    new_value: newVal,
    source: src,
    metadata_json: metadataJson,
    created_at: now
  };
}

export async function getActivities(options: {
  taskId?: string;
  actorId?: string;
  source?: string;
  limit?: number;
  offset?: number;
} = {}, dbInput: Db | DatabaseSync = getDb()): Promise<{ activities: any[]; total: number }> {
  const db = asDb(dbInput);
  const limit = options.limit || 50;
  const offset = options.offset || 0;

  const conditions: string[] = [];
  const params: any[] = [];

  if (options.taskId) {
    conditions.push('a.related_task_id = ?');
    params.push(options.taskId);
  }
  if (options.actorId) {
    conditions.push('a.actor_id = ?');
    params.push(options.actorId);
  }
  if (options.source) {
    conditions.push('a.source = ?');
    params.push(options.source);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countRes = (await db.get<{ count: number }>(
    `SELECT COUNT(*) as count FROM activity_events a ${whereClause}`,
    params
  )) ?? { count: 0 };

  const rows = await db.all(`
    SELECT a.*, u.display_name as actor_name, u.username as actor_username, t.title as task_title
    FROM activity_events a
    LEFT JOIN users u ON a.actor_id = u.id
    LEFT JOIN tasks t ON a.related_task_id = t.id
    ${whereClause}
    ORDER BY a.created_at DESC
    LIMIT ? OFFSET ?
  `, [...params, limit, offset]);

  return {
    activities: rows,
    total: countRes.count
  };
}
