import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db, DbBatchStatement } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { ScheduledReminder, ScheduledReminderType } from '../types/index.js';
import { buildNotificationStatement, type NotificationParams } from './notificationService.js';
import { zonedTimeToUtc } from '../utils/deadlineWindows.js';

/**
 * Standard Studio Timezone: Africa/Cairo (UTC+2 / UTC+3)
 */
export const DEFAULT_STUDIO_TIMEZONE = 'Africa/Cairo';

const DEADLINE_REMINDER_OFFSETS: ReadonlyArray<{ type: ScheduledReminderType; offsetMs: number }> = [
  { type: 'deadline_24h', offsetMs: -24 * 60 * 60 * 1000 },
  { type: 'deadline_2h', offsetMs: -2 * 60 * 60 * 1000 },
  { type: 'deadline_due', offsetMs: 0 },
  { type: 'overdue_daily', offsetMs: 24 * 60 * 60 * 1000 }
];

const DEADLINE_REMINDER_TYPES: ReadonlyArray<ScheduledReminderType> = DEADLINE_REMINDER_OFFSETS.map((entry) => entry.type);

/**
 * Parse a deadline string (YYYY-MM-DD or ISO) into a Date object.
 * If date only, sets deadline to 18:00 (studio end of workday) in the configured timezone.
 */
export function parseDeadline(deadlineStr: string, timezone = DEFAULT_STUDIO_TIMEZONE): Date {
  if (!deadlineStr) throw new Error('Deadline string cannot be empty.');

  // If it's already an ISO timestamp with time
  if (deadlineStr.includes('T')) {
    const d = new Date(deadlineStr);
    if (!isNaN(d.getTime())) return d;
  }

  // If it's YYYY-MM-DD
  const dateMatch = deadlineStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);

    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() + 1 !== month ||
      check.getUTCDate() !== day
    ) {
      throw new Error(`Invalid deadline date format: ${deadlineStr}`);
    }

    const requestedZone = typeof timezone === 'string' && timezone.trim() ? timezone.trim() : DEFAULT_STUDIO_TIMEZONE;
    let safeZone = DEFAULT_STUDIO_TIMEZONE;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: requestedZone });
      safeZone = requestedZone;
    } catch {
      safeZone = DEFAULT_STUDIO_TIMEZONE;
    }

    return zonedTimeToUtc({ year, month, day }, 18, 0, safeZone);
  }

  const parsed = new Date(deadlineStr);
  if (isNaN(parsed.getTime())) {
    throw new Error(`Invalid deadline date format: ${deadlineStr}`);
  }
  return parsed;
}

export interface ReminderGuard {
  taskId: string;
  updatedAt: string;
}

function guardedExistsClause(guard?: ReminderGuard): { sql: string; params: unknown[] } {
  if (!guard) return { sql: '', params: [] };
  return {
    sql: ' AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND updated_at = ?)',
    params: [guard.taskId, guard.updatedAt]
  };
}

/**
 * Build the statements that cancel and reschedule a task's deadline reminders.
 * Throws if the deadline cannot be parsed.
 */
export function buildTaskReminderStatements(
  taskId: string,
  deadlineStr: string | null,
  workspaceId: string | null = 'ws_cindermarch',
  now = new Date(),
  guard?: ReminderGuard
): { statements: DbBatchStatement[]; scheduled: ScheduledReminder[] } {
  const exists = guardedExistsClause(guard);

  // 1. Cancel existing pending deadline reminders for this task to avoid duplicates/obsolete jobs
  const cancelStatement: DbBatchStatement = {
    sql: `
      UPDATE scheduled_reminders
      SET status = 'cancelled'
      WHERE task_id = ? AND status = 'pending' AND reminder_type IN (?, ?, ?, ?)${exists.sql}
    `,
    params: [taskId, ...DEADLINE_REMINDER_TYPES, ...exists.params]
  };

  if (!deadlineStr) {
    return { statements: [cancelStatement], scheduled: [] };
  }

  const deadlineDate = parseDeadline(deadlineStr);
  const deadlineMs = deadlineDate.getTime();
  const createdNow = now.toISOString();

  // Intervals:
  // 1. 24h before deadline
  // 2. 2h before deadline
  // 3. At deadline (due now)
  // 4. Overdue daily (24h after deadline)
  const reminderConfigs: Array<{ type: ScheduledReminderType; timeMs: number }> = DEADLINE_REMINDER_OFFSETS.map(
    ({ type, offsetMs }) => ({
      type,
      timeMs: deadlineMs + offsetMs
    })
  );

  const scheduled: ScheduledReminder[] = [];
  const statements: DbBatchStatement[] = [cancelStatement];
  const insertSql = guard
    ? `
      INSERT INTO scheduled_reminders (
        id, workspace_id, task_id, reminder_type, scheduled_for,
        status, attempts, last_error, created_at, sent_at
      ) SELECT ?, ?, ?, ?, ?, 'pending', 0, null, ?, null
        WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ? AND updated_at = ?)
    `
    : `
      INSERT INTO scheduled_reminders (
        id, workspace_id, task_id, reminder_type, scheduled_for,
        status, attempts, last_error, created_at, sent_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', 0, null, ?, null)
    `;

  for (const config of reminderConfigs) {
    // Only schedule if target time is in the future (or if overdue_daily and task is still incomplete)
    if (config.timeMs > now.getTime()) {
      const scheduledFor = new Date(config.timeMs).toISOString();
      const id = `rem_${taskId}_${config.type}_${Date.now()}_${uuidv4().slice(0, 4)}`;
      const params: unknown[] = [
        id,
        workspaceId,
        taskId,
        config.type,
        scheduledFor,
        createdNow
      ];
      if (guard) {
        params.push(guard.taskId, guard.updatedAt);
      }

      statements.push({ sql: insertSql, params });

      scheduled.push({
        id,
        workspace_id: workspaceId,
        task_id: taskId,
        reminder_type: config.type,
        scheduled_for: scheduledFor,
        status: 'pending',
        attempts: 0,
        created_at: createdNow
      });
    }
  }

  return { statements, scheduled };
}

/**
 * Schedule persistent reminders for a task's deadline
 */
export async function scheduleTaskReminders(
  taskId: string,
  deadlineStr: string | null,
  workspaceId: string | null = 'ws_cindermarch',
  dbInput: Db | DatabaseSync = getDb()
): Promise<ScheduledReminder[]> {
  const db = asDb(dbInput);

  let built: { statements: DbBatchStatement[]; scheduled: ScheduledReminder[] };
  try {
    built = buildTaskReminderStatements(taskId, deadlineStr, workspaceId);
  } catch (err) {
    console.error(`Failed to parse deadline ${deadlineStr} for task ${taskId}:`, err);
    built = buildTaskReminderStatements(taskId, null, workspaceId);
  }

  await db.batch(built.statements);

  return built.scheduled;
}

/**
 * Build the statement that cancels every pending reminder for a task.
 */
export function buildCancelTaskRemindersStatement(
  taskId: string,
  guard?: ReminderGuard
): DbBatchStatement {
  const exists = guardedExistsClause(guard);
  return {
    sql: `
      UPDATE scheduled_reminders
      SET status = 'cancelled'
      WHERE task_id = ? AND status = 'pending'${exists.sql}
    `,
    params: [taskId, ...exists.params]
  };
}

/**
 * Cancel all pending reminders for a task (e.g. When Verified Complete or Blocked/Deleted)
 */
export async function cancelTaskReminders(
  taskId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<number> {
  const db = asDb(dbInput);
  const statement = buildCancelTaskRemindersStatement(taskId);
  const result = await db.run(statement.sql, statement.params);

  return Number(result.changes || 0);
}

/**
 * Query due pending reminders ready to be sent
 */
export async function getDueReminders(
  nowIso = new Date().toISOString(),
  dbInput: Db | DatabaseSync = getDb()
): Promise<any[]> {
  const db = asDb(dbInput);
  return await db.all(`
    SELECT 
      r.*,
      t.title as task_title,
      t.status as task_status,
      t.priority as task_priority,
      t.deadline as task_deadline,
      t.owner_id as task_owner_id,
      t.project_id as task_project_id,
      u.display_name as owner_name
    FROM scheduled_reminders r
    JOIN tasks t ON r.task_id = t.id
    LEFT JOIN users u ON t.owner_id = u.id
    WHERE r.status = 'pending' AND r.scheduled_for <= ?
    ORDER BY r.scheduled_for ASC
    LIMIT 50
  `, [nowIso]);
}

/**
 * Acknowledge reminder delivery result
 */
export async function ackReminder(
  reminderId: string,
  success: boolean,
  errorMessage: string | null = null,
  dbInput: Db | DatabaseSync = getDb()
): Promise<void> {
  const db = asDb(dbInput);
  const now = new Date().toISOString();
  if (success) {
    await db.run(`
      UPDATE scheduled_reminders
      SET status = 'sent', sent_at = ?, attempts = attempts + 1
      WHERE id = ?
    `, [now, reminderId]);
  } else {
    await db.run(`
      UPDATE scheduled_reminders
      SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
          attempts = attempts + 1,
          last_error = ?
      WHERE id = ?
    `, [errorMessage, reminderId]);
  }
}

export interface ReminderDeliveryResult {
  notificationId: string;
  /** True when a notification for this reminder already existed (idempotent replay). */
  alreadyDelivered: boolean;
  /** True when the reminder row existed and ends in the sent state. */
  reminderMarkedSent: boolean;
}

/**
 * Atomically deliver a reminder: create its in-app notification and mark the
 * reminder as sent in a single database transaction.
 *
 * Idempotency is enforced by the unique notifications(source_reminder_id) index:
 * reprocessing a reminder that already has a notification is a no-op for the
 * insert, and attempts is only incremented when this call actually inserted the
 * notification. Throws if either write fails, leaving both writes rolled back.
 */
export async function deliverReminderNotification(
  params: NotificationParams,
  dbInput: Db | DatabaseSync = getDb()
): Promise<ReminderDeliveryResult> {
  const sourceReminderId = params.sourceReminderId || null;
  if (!sourceReminderId) {
    throw new Error('deliverReminderNotification requires sourceReminderId.');
  }

  const db = asDb(dbInput);
  const built = buildNotificationStatement({ ...params, sourceReminderId });
  const notificationId = built.params?.[0] as string;
  const sentAt = new Date().toISOString();

  const results = await db.batch([
    built,
    {
      sql: `
        UPDATE scheduled_reminders
        SET status = 'sent',
            sent_at = ?,
            attempts = attempts + (
              SELECT COUNT(*) FROM notifications
              WHERE id = ? AND source_reminder_id = ?
            )
        WHERE id = ?
      `,
      params: [sentAt, notificationId, sourceReminderId, sourceReminderId]
    }
  ]);

  return {
    notificationId,
    alreadyDelivered: (results[0]?.changes ?? 0) === 0,
    reminderMarkedSent: (results[1]?.changes ?? 0) > 0
  };
}

/**
 * Get aggregated reminder statistics for observability
 */
export async function getReminderStats(dbInput: Db | DatabaseSync = getDb()): Promise<{
  pending: number;
  sent: number;
  cancelled: number;
  failed: number;
  nextDue: string | null;
}> {
  const db = asDb(dbInput);
  const rows = await db.all<{ status: string; count: number }>(`
    SELECT status, COUNT(*) as count
    FROM scheduled_reminders
    GROUP BY status
  `);
  const stats = { pending: 0, sent: 0, cancelled: 0, failed: 0, nextDue: null as string | null };

  for (const r of rows) {
    if (r.status === 'pending') stats.pending = r.count;
    if (r.status === 'sent') stats.sent = r.count;
    if (r.status === 'cancelled') stats.cancelled = r.count;
    if (r.status === 'failed') stats.failed = r.count;
  }

  const nextRow = await db.get<{ scheduled_for: string }>(`
    SELECT scheduled_for FROM scheduled_reminders
    WHERE status = 'pending'
    ORDER BY scheduled_for ASC LIMIT 1
  `);
  if (nextRow) {
    stats.nextDue = nextRow.scheduled_for;
  }

  return stats;
}
