import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import type { NotificationItem, ScheduledReminderType } from '../types/index.js';
import { createNotification, type NotificationParams } from './notificationService.js';
import { ackReminder, getDueReminders } from './reminderScheduler.js';

export const DEFAULT_REMINDER_INTERVAL_MS = 60 * 1000;
export const DEFAULT_REMINDER_STALE_TICK_MS = 5 * 60 * 1000;

const VERIFIED_COMPLETE_STATUS = 'Verified Complete';

interface ReminderMessageTemplate {
  type: NotificationItem['type'];
  title: string;
  buildMessage: (taskTitle: string, deadline: string | null) => string;
}

/**
 * Notification mapping for deadline reminders. Reminder types not listed here
 * (task_assigned, review_pending, escalation) are not delivered by this worker.
 */
const REMINDER_MESSAGE_TEMPLATES: Partial<Record<ScheduledReminderType, ReminderMessageTemplate>> = {
  deadline_24h: {
    type: 'deadline_warning',
    title: 'Task due in 24 hours',
    buildMessage: (taskTitle, deadline) =>
      `"${taskTitle}" is due in 24 hours${deadline ? ` (deadline: ${deadline})` : ''}.`
  },
  deadline_2h: {
    type: 'deadline_warning',
    title: 'Task due in 2 hours',
    buildMessage: (taskTitle, deadline) =>
      `"${taskTitle}" is due in 2 hours${deadline ? ` (deadline: ${deadline})` : ''}.`
  },
  deadline_due: {
    type: 'deadline_warning',
    title: 'Task deadline reached',
    buildMessage: (taskTitle, deadline) =>
      `"${taskTitle}" has reached its deadline${deadline ? ` (${deadline})` : ''}.`
  },
  overdue_daily: {
    type: 'overdue_warning',
    title: 'Task overdue',
    buildMessage: (taskTitle, deadline) =>
      `"${taskTitle}" is overdue${deadline ? ` (deadline was ${deadline})` : ''}.`
  }
};

export interface DueReminderRow {
  id: string;
  task_id: string;
  reminder_type: ScheduledReminderType;
  task_title?: string | null;
  task_status?: string | null;
  task_deadline?: string | null;
  task_owner_id?: string | null;
}

export interface ReminderTickDeps {
  db?: Db | DatabaseSync;
  getDue?: (nowIso: string, db: Db) => Promise<DueReminderRow[]>;
  acknowledge?: (reminderId: string, success: boolean, errorMessage: string | null, db: Db) => Promise<void>;
  notify?: (params: NotificationParams, db: Db) => Promise<NotificationItem>;
  staleAfterMs?: number;
}

interface ResolvedReminderDeps {
  db: Db;
  acknowledge: NonNullable<ReminderTickDeps['acknowledge']>;
  notify: NonNullable<ReminderTickDeps['notify']>;
}

let workerInterval: NodeJS.Timeout | null = null;
let activeTick: { id: number; startedAt: number } | null = null;
let nextTickId = 1;

function errorName(err: any): string {
  return err?.name || 'Error';
}

function errorMessage(err: any): string {
  return err?.message || 'Unknown error';
}

/**
 * Deliver a single reminder: create the in-app notification when appropriate and
 * acknowledge the reminder so it is not delivered again. Never throws.
 */
async function deliverReminder(reminder: DueReminderRow, deps: ResolvedReminderDeps): Promise<void> {
  try {
    const template = REMINDER_MESSAGE_TEMPLATES[reminder.reminder_type];

    if (!template) {
      // Unsupported reminder types are acknowledged without a notification so they
      // are not retried forever, and logged so the gap stays visible.
      console.warn(
        `[ReminderWorker] Unsupported reminder type "${reminder.reminder_type}" for reminder ${reminder.id}; acknowledging without notification.`
      );
      await deps.acknowledge(reminder.id, true, null, deps.db);
      return;
    }

    if (reminder.task_status === VERIFIED_COMPLETE_STATUS) {
      await deps.acknowledge(reminder.id, true, null, deps.db);
      return;
    }

    if (!reminder.task_owner_id) {
      await deps.acknowledge(reminder.id, true, null, deps.db);
      return;
    }

    const taskTitle = reminder.task_title || reminder.task_id;

    await deps.notify(
      {
        userId: reminder.task_owner_id,
        type: template.type,
        title: template.title,
        message: template.buildMessage(taskTitle, reminder.task_deadline ?? null),
        relatedTaskId: reminder.task_id
      },
      deps.db
    );

    await deps.acknowledge(reminder.id, true, null, deps.db);
  } catch (err: any) {
    const message = errorMessage(err);
    console.error(
      `[ReminderWorker] Failed to deliver reminder ${reminder.id} (${errorName(err)}): ${message}`
    );
    try {
      await deps.acknowledge(reminder.id, false, message, deps.db);
    } catch (ackErr: any) {
      console.error(
        `[ReminderWorker] Failed to record delivery failure for reminder ${reminder.id} (${errorName(ackErr)}): ${errorMessage(ackErr)}`
      );
    }
  }
}

/**
 * Run a single reminder delivery tick.
 * Skips if a non-stale tick is still in flight, supersedes a stale tick with a
 * warning, and logs errors without throwing.
 */
export async function runReminderTick(deps: ReminderTickDeps = {}): Promise<void> {
  const now = Date.now();
  const staleAfterMs = deps.staleAfterMs ?? DEFAULT_REMINDER_STALE_TICK_MS;

  if (activeTick) {
    const ageMs = now - activeTick.startedAt;
    if (ageMs <= staleAfterMs) {
      return;
    }
    console.warn(`[ReminderWorker] Superseding stale tick #${activeTick.id} (age: ${ageMs}ms).`);
  }

  const tickId = nextTickId++;
  activeTick = { id: tickId, startedAt: now };

  try {
    const db = asDb(deps.db ?? getDb());
    const getDue = deps.getDue ?? getDueReminders;
    const resolved: ResolvedReminderDeps = {
      db,
      acknowledge: deps.acknowledge ?? ackReminder,
      notify: deps.notify ?? createNotification
    };

    const nowIso = new Date().toISOString();
    const reminders = await getDue(nowIso, db);

    for (const reminder of reminders) {
      await deliverReminder(reminder, resolved);
    }
  } catch (err: any) {
    console.error(`[ReminderWorker] Tick error (${errorName(err)}): ${errorMessage(err)}`);
  } finally {
    if (activeTick?.id === tickId) {
      activeTick = null;
    }
  }
}

/**
 * Start the periodic in-app reminder delivery worker.
 */
export function startReminderWorker(intervalMs = DEFAULT_REMINDER_INTERVAL_MS): void {
  if (workerInterval) {
    clearInterval(workerInterval);
  }

  console.log(`[ReminderWorker] Starting deadline reminder delivery (interval: ${intervalMs / 1000}s)...`);

  // Run initial tick immediately
  void runReminderTick();

  workerInterval = setInterval(() => {
    void runReminderTick();
  }, intervalMs);

  // Unref so worker doesn't prevent graceful exit if needed
  workerInterval.unref?.();
}

/**
 * Stop the reminder worker cleanly
 */
export function stopReminderWorker(): void {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
    console.log('[ReminderWorker] Reminder delivery worker stopped.');
  }
}
