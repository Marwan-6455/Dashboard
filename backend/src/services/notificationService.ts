import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db, DbBatchStatement } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { NotificationItem } from '../types/index.js';

export interface NotificationParams {
  userId: string;
  type: NotificationItem['type'];
  title: string;
  message: string;
  relatedTaskId?: string | null;
  /** When set, ties the notification to its originating scheduled reminder. */
  sourceReminderId?: string | null;
}

export function buildNotificationStatement(params: NotificationParams): DbBatchStatement {
  const id = `notif_${Date.now()}_${uuidv4().slice(0, 8)}`;
  const now = new Date().toISOString();
  const taskId = params.relatedTaskId || null;
  const sourceReminderId = params.sourceReminderId || null;

  // Reminder-generated notifications are idempotent per source reminder, so a
  // duplicate insert (e.g. a retried delivery) is ignored rather than failing.
  const verb = sourceReminderId ? 'INSERT OR IGNORE' : 'INSERT';

  return {
    sql: `
    ${verb} INTO notifications (id, user_id, type, title, message, related_task_id, is_read, created_at, source_reminder_id)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
  `,
    params: [id, params.userId, params.type, params.title, params.message, taskId, now, sourceReminderId]
  };
}

export function buildGuardedNotificationStatement(
  params: NotificationParams,
  existsClause: string,
  existsParams: unknown[] = []
): DbBatchStatement {
  const built = buildNotificationStatement(params);
  const p = built.params as unknown[];
  const sourceReminderId = p[7] ?? null;
  const verb = sourceReminderId ? 'INSERT OR IGNORE' : 'INSERT';

  return {
    sql: `
    ${verb} INTO notifications (id, user_id, type, title, message, related_task_id, is_read, created_at, source_reminder_id)
    SELECT ?, ?, ?, ?, ?, ?, 0, ?, ?
    WHERE ${existsClause}
  `,
    params: [p[0], p[1], p[2], p[3], p[4], p[5], p[6], sourceReminderId, ...existsParams]
  };
}

export async function createNotification(
  userIdOrOptions: string | {
    userId: string;
    type: NotificationItem['type'];
    title: string;
    message: string;
    relatedTaskId?: string | null;
    sourceReminderId?: string | null;
  },
  typeOrDb?: NotificationItem['type'] | Db | DatabaseSync,
  title?: string,
  message?: string,
  relatedTaskId: string | null = null,
  dbPassed?: Db | DatabaseSync
): Promise<NotificationItem> {
  let userId = '';
  let type: NotificationItem['type'] = 'overdue_warning';
  let notifTitle = '';
  let notifMessage = '';
  let taskId: string | null = null;
  let sourceReminderId: string | null = null;
  let db: Db;

  if (typeof userIdOrOptions === 'object' && userIdOrOptions !== null) {
    userId = userIdOrOptions.userId;
    type = userIdOrOptions.type;
    notifTitle = userIdOrOptions.title;
    notifMessage = userIdOrOptions.message;
    taskId = userIdOrOptions.relatedTaskId || null;
    sourceReminderId = userIdOrOptions.sourceReminderId || null;
    db = asDb((typeOrDb as Db | DatabaseSync) || getDb());
  } else {
    userId = userIdOrOptions;
    type = typeOrDb as NotificationItem['type'];
    notifTitle = title || '';
    notifMessage = message || '';
    taskId = relatedTaskId || null;
    db = asDb(dbPassed || getDb());
  }

  const built = buildNotificationStatement({
    userId,
    type,
    title: notifTitle,
    message: notifMessage,
    relatedTaskId: taskId,
    sourceReminderId
  });

  await db.run(built.sql, built.params);

  const [id, , , , , , now] = built.params as [
    string,
    string,
    NotificationItem['type'],
    string,
    string,
    string | null,
    string
  ];

  return {
    id,
    user_id: userId,
    type,
    title: notifTitle,
    message: notifMessage,
    related_task_id: taskId,
    is_read: 0,
    created_at: now
  };
}

export async function getUserNotifications(
  userId: string,
  unreadOnly = false,
  limit = 30,
  dbInput: Db | DatabaseSync = getDb()
): Promise<NotificationItem[]> {
  const db = asDb(dbInput);
  const query = unreadOnly
    ? 'SELECT * FROM notifications WHERE user_id = ? AND is_read = 0 ORDER BY created_at DESC LIMIT ?'
    : 'SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?';

  return await db.all<NotificationItem>(query, [userId, limit]);
}

export async function getUnreadNotificationCount(
  userId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<number> {
  const db = asDb(dbInput);
  const result = await db.get<{ count: number }>(
    'SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND is_read = 0',
    [userId]
  );
  return result?.count || 0;
}

export async function markNotificationAsRead(
  notificationId: string,
  userId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<boolean> {
  const db = asDb(dbInput);
  const result = await db.run(
    'UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?',
    [notificationId, userId]
  );
  return Number(result.changes || 0) > 0;
}

export async function markAllNotificationsAsRead(
  userId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<number> {
  const db = asDb(dbInput);
  const result = await db.run(
    'UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0',
    [userId]
  );
  return Number(result.changes || 0);
}
