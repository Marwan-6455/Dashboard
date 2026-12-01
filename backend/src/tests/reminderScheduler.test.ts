import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';
import { setDbForTesting } from '../db/connection.js';
import { scheduleTaskReminders, parseDeadline } from '../services/reminderScheduler.js';
import { recordActivity } from '../services/activityService.js';

const WS = 'ws_cindermarch';
const NOW = '2026-11-01T10:00:00.000Z';

describe('ReminderScheduler.scheduleTaskReminders', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES ('usr_owner', 'owner', 'Owner', 'owner@test.local', '', '["owner"]', ?, ?, ?)
    `).run(WS, NOW, NOW);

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
        ('TASK-2', 'Task 2', 'Desc 2', 'proj_1', ?, 'usr_owner', 'P1', 'In Progress', 'usr_owner', ?, ?)
    `).run(WS, NOW, NOW, WS, NOW, NOW);
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
  });

  it('cancels all prior pending deadline reminders including overdue_daily on reschedule and leaves other tasks untouched', async () => {
    const firstDeadline = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
    const otherDeadline = new Date(Date.now() + 120 * 60 * 60 * 1000).toISOString();
    const secondDeadline = new Date(Date.now() + 96 * 60 * 60 * 1000).toISOString();

    const firstScheduled = await scheduleTaskReminders('TASK-1', firstDeadline, WS, db);
    expect(firstScheduled).toHaveLength(4);
    const firstOverdueId = firstScheduled.find((r) => r.reminder_type === 'overdue_daily')!.id;

    const otherScheduled = await scheduleTaskReminders('TASK-2', otherDeadline, WS, db);
    expect(otherScheduled).toHaveLength(4);

    const secondScheduled = await scheduleTaskReminders('TASK-1', secondDeadline, WS, db);
    expect(secondScheduled).toHaveLength(4);

    const firstOverdueOld = db
      .prepare('SELECT status FROM scheduled_reminders WHERE id = ?')
      .get(firstOverdueId) as { status: string };
    expect(firstOverdueOld.status).toBe('cancelled');

    const task1Pending = db
      .prepare("SELECT id, reminder_type, scheduled_for FROM scheduled_reminders WHERE task_id = 'TASK-1' AND status = 'pending'")
      .all() as Array<{ id: string; reminder_type: string; scheduled_for: string }>;

    expect(task1Pending).toHaveLength(4);
    expect(task1Pending.map((r) => r.reminder_type).sort()).toEqual([
      'deadline_24h',
      'deadline_2h',
      'deadline_due',
      'overdue_daily'
    ]);
    expect(task1Pending.find((r) => r.reminder_type === 'overdue_daily')?.id).not.toBe(firstOverdueId);

    const task2Pending = db
      .prepare("SELECT id, status FROM scheduled_reminders WHERE task_id = 'TASK-2' AND status = 'pending'")
      .all() as Array<{ id: string; status: string }>;
    expect(task2Pending).toHaveLength(4);
    expect(task2Pending.map((r) => r.id).sort()).toEqual(otherScheduled.map((r) => r.id).sort());
  });

  it('parseDeadline resolves Cairo 18:00 across winter, summer, DST transitions, invalid dates, and invalid timezones', () => {
    expect(parseDeadline('2026-01-15').toISOString()).toBe('2026-01-15T16:00:00.000Z');
    expect(parseDeadline('2026-07-15').toISOString()).toBe('2026-07-15T15:00:00.000Z');
    expect(parseDeadline('2026-04-23').toISOString()).toBe('2026-04-23T16:00:00.000Z');
    expect(parseDeadline('2026-04-24').toISOString()).toBe('2026-04-24T15:00:00.000Z');
    expect(parseDeadline('2026-10-29').toISOString()).toBe('2026-10-29T15:00:00.000Z');
    expect(parseDeadline('2026-10-30').toISOString()).toBe('2026-10-30T16:00:00.000Z');

    expect(() => parseDeadline('2026-02-31')).toThrow(/Invalid deadline date format/);
    expect(parseDeadline('2026-07-15', 'Invalid/Zone').toISOString()).toBe('2026-07-15T15:00:00.000Z');
  });

  it('recordActivity preserves falsy string values "" and "0" for newValue and previousValue', async () => {
    const emptyAct = await recordActivity(
      {
        actorId: 'usr_owner',
        action: 'field_cleared',
        relatedTaskId: 'TASK-1',
        previousValue: '0',
        newValue: '',
        source: 'application'
      },
      db
    );
    const zeroAct = await recordActivity('usr_owner', 'counter_reset', 'TASK-1', '', '0', 'application', null, db);

    const emptyRow = db
      .prepare('SELECT previous_value, new_value FROM activity_events WHERE id = ?')
      .get(emptyAct.id) as { previous_value: string | null; new_value: string | null };
    expect(emptyRow.previous_value).toBe('0');
    expect(emptyRow.new_value).toBe('');

    const zeroRow = db
      .prepare('SELECT previous_value, new_value FROM activity_events WHERE id = ?')
      .get(zeroAct.id) as { previous_value: string | null; new_value: string | null };
    expect(zeroRow.previous_value).toBe('');
    expect(zeroRow.new_value).toBe('0');
  });
});
