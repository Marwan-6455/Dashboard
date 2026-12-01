import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';
import type { NotificationItem } from '../types/index.js';
import { runReminderTick } from '../services/reminderWorker.js';

const WS = 'ws_cindermarch';
const NOW = '2026-11-01T10:00:00.000Z';

describe('reminderWorker.runReminderTick', () => {
  let db: DatabaseSync;

  function insertReminder(
    id: string,
    taskId: string,
    reminderType: string,
    options: { scheduledFor?: string; attempts?: number } = {}
  ): void {
    db.prepare(`
      INSERT INTO scheduled_reminders (
        id, workspace_id, task_id, reminder_type, scheduled_for,
        status, attempts, last_error, created_at, sent_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, ?, NULL)
    `).run(
      id,
      WS,
      taskId,
      reminderType,
      options.scheduledFor ?? '2026-11-01T09:00:00.000Z',
      options.attempts ?? 0,
      NOW
    );
  }

  function reminders(): Array<{
    id: string;
    status: string;
    attempts: number;
    last_error: string | null;
    sent_at: string | null;
  }> {
    return db.prepare('SELECT id, status, attempts, last_error, sent_at FROM scheduled_reminders').all() as any[];
  }

  function reminder(id: string) {
    return reminders().find((r) => r.id === id)!;
  }

  function notifications(): Array<NotificationItem & { source_reminder_id: string | null }> {
    return db.prepare('SELECT * FROM notifications ORDER BY created_at ASC').all() as any[];
  }

  function failNotificationInsertFor(taskId: string): void {
    db.exec(`
      CREATE TRIGGER trg_fail_notification
      BEFORE INSERT ON notifications
      FOR EACH ROW
      WHEN NEW.related_task_id = '${taskId}'
      BEGIN
        SELECT RAISE(ABORT, 'notification insert failed');
      END;
    `);
  }

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES
        ('usr_owner', 'owner', 'Owner', 'owner@test.local', '', '["owner"]', ?, ?, ?),
        ('usr_dev', 'dev', 'Developer', 'dev@test.local', '', '["developer"]', ?, ?, ?)
    `).run(WS, NOW, NOW, WS, NOW, NOW);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES (?, 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
    `).run(WS, NOW, NOW);

    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('proj_1', ?, 'Project 1', 'Desc', 'repo-1', ?)
    `).run(WS, NOW);

    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, workspace_id, owner_id, priority, status, creator_id, created_at, updated_at)
      VALUES
        ('TASK-1', 'Task 1', 'Desc 1', 'proj_1', ?, 'usr_owner', 'P1', 'In Progress', 'usr_owner', ?, ?),
        ('TASK-2', 'Task 2', 'Desc 2', 'proj_1', ?, 'usr_owner', 'P1', 'In Progress', 'usr_owner', ?, ?),
        ('TASK-DONE', 'Completed Task', 'Desc', 'proj_1', ?, 'usr_owner', 'P1', 'Verified Complete', 'usr_owner', ?, ?),
        ('TASK-UNOWNED', 'Unowned Task', 'Desc', 'proj_1', ?, NULL, 'P1', 'In Progress', 'usr_owner', ?, ?)
    `).run(WS, NOW, NOW, WS, NOW, NOW, WS, NOW, NOW, WS, NOW, NOW);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it('delivers a due deadline_24h reminder exactly once and marks it sent', async () => {
    insertReminder('rem_24h', 'TASK-1', 'deadline_24h');

    await runReminderTick({ db });

    const delivered = notifications();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      user_id: 'usr_owner',
      type: 'deadline_warning',
      title: 'Task due in 24 hours',
      related_task_id: 'TASK-1',
      source_reminder_id: 'rem_24h',
      is_read: 0
    });
    expect(delivered[0].message).toContain('Task 1');
    expect(delivered[0].message).toContain('24 hours');

    const rem = reminder('rem_24h');
    expect(rem.status).toBe('sent');
    expect(rem.attempts).toBe(1);
    expect(rem.sent_at).not.toBeNull();
  });

  it('delivers a due deadline_2h reminder as a deadline warning', async () => {
    insertReminder('rem_2h', 'TASK-1', 'deadline_2h');

    await runReminderTick({ db });

    const delivered = notifications();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      user_id: 'usr_owner',
      type: 'deadline_warning',
      title: 'Task due in 2 hours',
      related_task_id: 'TASK-1'
    });
    expect(delivered[0].message).toContain('2 hours');
    expect(reminder('rem_2h').status).toBe('sent');
  });

  it('delivers a due deadline_due reminder as a deadline warning', async () => {
    insertReminder('rem_due', 'TASK-1', 'deadline_due');

    await runReminderTick({ db });

    const delivered = notifications();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      type: 'deadline_warning',
      title: 'Task deadline reached',
      related_task_id: 'TASK-1'
    });
    expect(delivered[0].message).toContain('deadline');
    expect(reminder('rem_due').status).toBe('sent');
  });

  it('delivers a due overdue_daily reminder as an overdue warning', async () => {
    insertReminder('rem_overdue', 'TASK-1', 'overdue_daily');

    await runReminderTick({ db });

    const delivered = notifications();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      type: 'overdue_warning',
      title: 'Task overdue',
      related_task_id: 'TASK-1'
    });
    expect(delivered[0].message).toContain('overdue');
    expect(reminder('rem_overdue').status).toBe('sent');
  });

  it('creates no notification for a Verified Complete task and acknowledges the reminder', async () => {
    insertReminder('rem_done', 'TASK-DONE', 'deadline_2h');

    await runReminderTick({ db });

    expect(notifications()).toHaveLength(0);
    const rem = reminder('rem_done');
    expect(rem.status).toBe('sent');
    expect(rem.attempts).toBe(1);
  });

  it('creates no notification for a task without an owner and acknowledges the reminder', async () => {
    insertReminder('rem_unowned', 'TASK-UNOWNED', 'deadline_due');

    await runReminderTick({ db });

    expect(notifications()).toHaveLength(0);
    expect(reminder('rem_unowned').status).toBe('sent');
  });

  it('acks an unsupported reminder type without creating a notification and logs the type', async () => {
    insertReminder('rem_unsupported', 'TASK-1', 'task_assigned');

    await runReminderTick({ db });

    expect(notifications()).toHaveLength(0);

    const rem = reminder('rem_unsupported');
    expect(rem.status).toBe('sent');
    expect(rem.attempts).toBe(1);

    const warning = (console.warn as any).mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(warning).toContain('task_assigned');
    expect(warning).toContain('rem_unsupported');
  });

  it('rolls back the notification insert and keeps the reminder pending when it fails', async () => {
    insertReminder('rem_fail', 'TASK-1', 'deadline_24h');
    failNotificationInsertFor('TASK-1');

    await runReminderTick({ db });

    // The insert was rolled back, so no partial notification remains.
    expect(notifications()).toHaveLength(0);

    const rem = reminder('rem_fail');
    expect(rem.status).toBe('pending');
    expect(rem.attempts).toBe(1);
    expect(rem.last_error).toContain('notification insert failed');
    expect(rem.sent_at).toBeNull();
  });

  it('does not duplicate a successfully delivered reminder on a following tick', async () => {
    insertReminder('rem_24h', 'TASK-1', 'deadline_24h');

    await runReminderTick({ db });
    await runReminderTick({ db });

    expect(notifications()).toHaveLength(1);
    expect(reminder('rem_24h').status).toBe('sent');
    expect(reminder('rem_24h').attempts).toBe(1);
  });

  it('keeps processing other due reminders when one delivery fails', async () => {
    insertReminder('rem_first', 'TASK-1', 'deadline_24h', { scheduledFor: '2026-11-01T08:00:00.000Z' });
    insertReminder('rem_second', 'TASK-2', 'overdue_daily', { scheduledFor: '2026-11-01T08:30:00.000Z' });
    failNotificationInsertFor('TASK-1');

    await runReminderTick({ db });

    const task2Notifications = db
      .prepare("SELECT COUNT(*) AS count FROM notifications WHERE related_task_id = 'TASK-2'")
      .get() as { count: number };
    expect(task2Notifications.count).toBe(1);

    const first = reminder('rem_first');
    expect(first.status).toBe('pending');
    expect(first.attempts).toBe(1);
    expect(reminder('rem_second').status).toBe('sent');
  });

  it('does not start another tick while the previous tick is still running, even past the stale threshold', async () => {
    insertReminder('rem_24h', 'TASK-1', 'deadline_24h');

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(NOW));

      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      const getDue = vi.fn().mockImplementation(async (nowIso: string, dbArg: any) => {
        await gate;
        return dbArg.all(
          `SELECT r.*, t.title AS task_title, t.status AS task_status, t.deadline AS task_deadline, t.owner_id AS task_owner_id
           FROM scheduled_reminders r JOIN tasks t ON r.task_id = t.id
           WHERE r.status = 'pending' AND r.scheduled_for <= ?`,
          [nowIso]
        );
      });

      const firstTick = runReminderTick({ db, getDue, staleAfterMs: 60_000 });
      await runReminderTick({ db, getDue, staleAfterMs: 60_000 });
      expect(getDue).toHaveBeenCalledTimes(1);

      // The running tick is now well past the stale threshold; it must not be
      // superseded and no new getDue query may start.
      vi.setSystemTime(new Date('2026-11-01T10:10:00.000Z'));
      await runReminderTick({ db, getDue, staleAfterMs: 60_000 });
      expect(getDue).toHaveBeenCalledTimes(1);

      releaseFirst();
      await firstTick;
      expect(getDue).toHaveBeenCalledTimes(1);
      expect(notifications()).toHaveLength(1);

      // The lock is released once the first tick completed normally.
      await runReminderTick({ db, getDue, staleAfterMs: 60_000 });
      expect(getDue).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('creates exactly one notification for a reminder and marks it sent in one transaction', async () => {
    insertReminder('rem_atomic', 'TASK-1', 'deadline_24h');

    await runReminderTick({ db });

    const delivered = notifications();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].source_reminder_id).toBe('rem_atomic');

    const rem = reminder('rem_atomic');
    expect(rem.status).toBe('sent');
    expect(rem.attempts).toBe(1);
    expect(rem.sent_at).not.toBeNull();
  });

  it('rolls back both writes when the reminder acknowledgement fails inside the transaction', async () => {
    insertReminder('rem_boom', 'TASK-1', 'deadline_24h');
    db.exec(`
      CREATE TRIGGER trg_fail_reminder_ack
      BEFORE UPDATE ON scheduled_reminders
      FOR EACH ROW
      WHEN NEW.id = 'rem_boom'
      BEGIN
        SELECT RAISE(ABORT, 'simulated ack failure');
      END;
    `);

    await runReminderTick({ db });

    // The notification inserted before the failing update was rolled back.
    const inserted = db
      .prepare("SELECT COUNT(*) AS count FROM notifications WHERE source_reminder_id = 'rem_boom'")
      .get() as { count: number };
    expect(inserted.count).toBe(0);
    expect(reminder('rem_boom').status).toBe('pending');
    expect(reminder('rem_boom').sent_at).toBeNull();

    // Once the failure is gone, a retry delivers successfully.
    db.exec('DROP TRIGGER trg_fail_reminder_ack;');
    expect(reminder('rem_boom').status).toBe('pending');

    await runReminderTick({ db });

    const delivered = notifications();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].source_reminder_id).toBe('rem_boom');

    const rem = reminder('rem_boom');
    expect(rem.status).toBe('sent');
    expect(rem.sent_at).not.toBeNull();
  });

  it('treats a reminder with an existing notification as already delivered without duplicating it', async () => {
    insertReminder('rem_replay', 'TASK-1', 'deadline_24h');
    db.prepare(`
      INSERT INTO notifications (id, user_id, type, title, message, related_task_id, is_read, created_at, source_reminder_id)
      VALUES ('notif_existing', 'usr_owner', 'deadline_warning', 'Task due in 24 hours', 'Existing delivery', 'TASK-1', 0, ?, 'rem_replay')
    `).run(NOW);

    await runReminderTick({ db });

    expect(notifications()).toHaveLength(1);
    expect(notifications()[0].id).toBe('notif_existing');

    const rem = reminder('rem_replay');
    expect(rem.status).toBe('sent');
    expect(rem.sent_at).not.toBeNull();
    // An idempotent replay must not count as another delivery attempt.
    expect(rem.attempts).toBe(0);
  });
});
