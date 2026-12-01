import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';

let uuidCounter = 0;
vi.mock('uuid', () => ({
  v4: () => {
    uuidCounter += 1;
    return `${String(uuidCounter).padStart(8, '0')}-0000-4000-8000-000000000000`;
  },
}));

import {
  buildActivityStatement,
  buildGuardedActivityStatement,
  getActivities,
  recordActivity,
} from '../services/activityService.js';
import {
  createNotification,
  getUnreadNotificationCount,
  getUserNotifications,
  markAllNotificationsAsRead,
  markNotificationAsRead,
} from '../services/notificationService.js';
import {
  ackReminder,
  cancelTaskReminders,
  getDueReminders,
  getReminderStats,
  parseDeadline,
  scheduleTaskReminders,
} from '../services/reminderScheduler.js';
import { TaskAuthService } from '../services/taskAuthService.js';
import { evaluateCompletionGates } from '../services/gateService.js';
import {
  buildParityFixture,
  FIXED_NOW,
  FIXED_NOW_ISO,
  snapshotTable,
} from './helpers/parity.js';

describe('Batch 1 services golden characterization', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    uuidCounter = 0;
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    db = buildParityFixture();
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  describe('activityService', () => {
    it('buildActivityStatement and buildGuardedActivityStatement build deterministic SQL', () => {
      const s1 = buildActivityStatement({
        actorId: 'usr_dev',
        action: 'task_updated',
        relatedTaskId: 'T6-PASS',
        previousValue: 'A',
        newValue: 'B',
        source: 'application',
        metadata: { field: 'status' },
      });
      const s2 = buildGuardedActivityStatement(
        {
          actorId: null,
          action: 'system_sync',
        },
        'EXISTS (SELECT 1 FROM tasks WHERE id = ?)',
        ['T6-PASS']
      );

      expect({ s1, s2 }).toEqual({
        s1: {
          sql: '\n    INSERT INTO activity_events (id, actor_id, action, related_task_id, previous_value, new_value, source, metadata_json, created_at)\n    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)\n  ',
          params: [
            'act_1795867200000_00000001',
            'usr_dev',
            'task_updated',
            'T6-PASS',
            'A',
            'B',
            'application',
            '{"field":"status"}',
            '2026-11-28T12:00:00.000Z',
          ],
        },
        s2: {
          sql: '\n    INSERT INTO activity_events (id, actor_id, action, related_task_id, previous_value, new_value, source, metadata_json, created_at)\n    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?\n    WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ?)\n  ',
          params: [
            'act_1795867200000_00000002',
            null,
            'system_sync',
            null,
            null,
            null,
            'application',
            null,
            '2026-11-28T12:00:00.000Z',
            'T6-PASS',
          ],
        },
      });
    });

    it('recordActivity supports positional and options-object overloads and updates activity_events', async () => {
      const a1 = await recordActivity(
        'usr_dev',
        'task_updated',
        'T6-PASS',
        'Old',
        'New',
        'application',
        { step: 1 },
        db
      );
      const a2 = await recordActivity(
        {
          actorId: 'usr_rev',
          action: 'comment_added',
          relatedTaskId: 'T6-PASS',
          source: 'review',
          metadata: { note: 'lgtm' },
        },
        db
      );

      const tableSnap = snapshotTable(db, 'activity_events');
      expect({ a1, a2, tableSnap }).toEqual({
        a1: {
          id: 'act_1795867200000_00000001',
          actor_id: 'usr_dev',
          action: 'task_updated',
          related_task_id: 'T6-PASS',
          previous_value: 'Old',
          new_value: 'New',
          source: 'application',
          metadata_json: '{"step":1}',
          created_at: '2026-11-28T12:00:00.000Z',
        },
        a2: {
          id: 'act_1795867200000_00000002',
          actor_id: 'usr_rev',
          action: 'comment_added',
          related_task_id: 'T6-PASS',
          previous_value: null,
          new_value: null,
          source: 'review',
          metadata_json: '{"note":"lgtm"}',
          created_at: '2026-11-28T12:00:00.000Z',
        },
        tableSnap: [
          {
            id: 'act_1795867200000_00000001',
            actor_id: 'usr_dev',
            action: 'task_updated',
            related_task_id: 'T6-PASS',
            previous_value: 'Old',
            new_value: 'New',
            source: 'application',
            metadata_json: '{"step":1}',
            created_at: '2026-11-28T12:00:00.000Z',
          },
          {
            id: 'act_1795867200000_00000002',
            actor_id: 'usr_rev',
            action: 'comment_added',
            related_task_id: 'T6-PASS',
            previous_value: null,
            new_value: null,
            source: 'review',
            metadata_json: '{"note":"lgtm"}',
            created_at: '2026-11-28T12:00:00.000Z',
          },
          {
            id: 'act_seed_1',
            actor_id: 'usr_dev',
            action: 'task_created',
            related_task_id: 'T6-PASS',
            previous_value: null,
            new_value: 'In Progress',
            source: 'application',
            metadata_json: '{"k":"v"}',
            created_at: '2026-11-01T10:00:00.000Z',
          },
          {
            id: 'act_seed_2',
            actor_id: 'usr_rev',
            action: 'review_approved',
            related_task_id: 'T6-PASS',
            previous_value: 'Pending',
            new_value: 'Approved',
            source: 'review',
            metadata_json: null,
            created_at: '2026-11-10T10:00:00.000Z',
          },
        ],
      });
    });

    it('getActivities filters by taskId, actorId, source and paginates', async () => {
      const all = await getActivities({}, db);
      const byTask = await getActivities({ taskId: 'T6-PASS', limit: 1, offset: 0 }, db);
      const byActor = await getActivities({ actorId: 'usr_rev' }, db);
      const bySource = await getActivities({ source: 'application' }, db);

      expect({ all, byTask, byActor, bySource }).toEqual({
        all: {
          activities: [
            {
              id: 'act_seed_2',
              actor_id: 'usr_rev',
              action: 'review_approved',
              related_task_id: 'T6-PASS',
              previous_value: 'Pending',
              new_value: 'Approved',
              source: 'review',
              metadata_json: null,
              created_at: '2026-11-10T10:00:00.000Z',
              actor_name: 'Reviewer User',
              actor_username: 'rev',
              task_title: 'Passing Task',
            },
            {
              id: 'act_seed_1',
              actor_id: 'usr_dev',
              action: 'task_created',
              related_task_id: 'T6-PASS',
              previous_value: null,
              new_value: 'In Progress',
              source: 'application',
              metadata_json: '{"k":"v"}',
              created_at: '2026-11-01T10:00:00.000Z',
              actor_name: 'Developer User',
              actor_username: 'dev',
              task_title: 'Passing Task',
            },
          ],
          total: 2,
        },
        byTask: {
          activities: [
            {
              id: 'act_seed_2',
              actor_id: 'usr_rev',
              action: 'review_approved',
              related_task_id: 'T6-PASS',
              previous_value: 'Pending',
              new_value: 'Approved',
              source: 'review',
              metadata_json: null,
              created_at: '2026-11-10T10:00:00.000Z',
              actor_name: 'Reviewer User',
              actor_username: 'rev',
              task_title: 'Passing Task',
            },
          ],
          total: 2,
        },
        byActor: {
          activities: [
            {
              id: 'act_seed_2',
              actor_id: 'usr_rev',
              action: 'review_approved',
              related_task_id: 'T6-PASS',
              previous_value: 'Pending',
              new_value: 'Approved',
              source: 'review',
              metadata_json: null,
              created_at: '2026-11-10T10:00:00.000Z',
              actor_name: 'Reviewer User',
              actor_username: 'rev',
              task_title: 'Passing Task',
            },
          ],
          total: 1,
        },
        bySource: {
          activities: [
            {
              id: 'act_seed_1',
              actor_id: 'usr_dev',
              action: 'task_created',
              related_task_id: 'T6-PASS',
              previous_value: null,
              new_value: 'In Progress',
              source: 'application',
              metadata_json: '{"k":"v"}',
              created_at: '2026-11-01T10:00:00.000Z',
              actor_name: 'Developer User',
              actor_username: 'dev',
              task_title: 'Passing Task',
            },
          ],
          total: 1,
        },
      });
    });
  });

  describe('notificationService', () => {
    it('createNotification, getUserNotifications, getUnreadNotificationCount, markNotificationAsRead, markAllNotificationsAsRead', async () => {
      const n1 = await createNotification(
        'usr_dev',
        'mention',
        'Mentioned',
        'You were mentioned',
        'T6-PASS',
        db
      );
      const n2 = await createNotification(
        {
          userId: 'usr_dev',
          type: 'review_requested',
          title: 'Review',
          message: 'Please review',
          relatedTaskId: 'T6-PASS',
        },
        db
      );

      const unreadCountBefore = await getUnreadNotificationCount('usr_dev', db);
      const allNotifs = await getUserNotifications('usr_dev', false, 10, db);
      const unreadNotifs = await getUserNotifications('usr_dev', true, 10, db);

      const wrongUserRead = await markNotificationAsRead(n1.id, 'usr_rev', db);
      const rightUserRead = await markNotificationAsRead(n1.id, 'usr_dev', db);
      const unreadCountMid = await getUnreadNotificationCount('usr_dev', db);

      const markedAll = await markAllNotificationsAsRead('usr_dev', db);
      const unreadCountAfter = await getUnreadNotificationCount('usr_dev', db);
      const tableSnap = snapshotTable(db, 'notifications');

      expect({
        n1,
        n2,
        unreadCountBefore,
        allNotifs,
        unreadNotifs,
        wrongUserRead,
        rightUserRead,
        unreadCountMid,
        markedAll,
        unreadCountAfter,
        tableSnap,
      }).toEqual({
        n1: {
          id: 'notif_1795867200000_00000001',
          user_id: 'usr_dev',
          type: 'mention',
          title: 'Mentioned',
          message: 'You were mentioned',
          related_task_id: 'T6-PASS',
          is_read: 0,
          created_at: '2026-11-28T12:00:00.000Z',
        },
        n2: {
          id: 'notif_1795867200000_00000002',
          user_id: 'usr_dev',
          type: 'review_requested',
          title: 'Review',
          message: 'Please review',
          related_task_id: 'T6-PASS',
          is_read: 0,
          created_at: '2026-11-28T12:00:00.000Z',
        },
        unreadCountBefore: 3,
        allNotifs: [
          {
            id: 'notif_1795867200000_00000001',
            user_id: 'usr_dev',
            type: 'mention',
            title: 'Mentioned',
            message: 'You were mentioned',
            related_task_id: 'T6-PASS',
            is_read: 0,
            created_at: '2026-11-28T12:00:00.000Z',
            source_reminder_id: null,
          },
          {
            id: 'notif_1795867200000_00000002',
            user_id: 'usr_dev',
            type: 'review_requested',
            title: 'Review',
            message: 'Please review',
            related_task_id: 'T6-PASS',
            is_read: 0,
            created_at: '2026-11-28T12:00:00.000Z',
            source_reminder_id: null,
          },
          {
            id: 'notif_seed_2',
            user_id: 'usr_dev',
            type: 'review_decision',
            title: 'Approved',
            message: 'Approved T6-PASS',
            related_task_id: 'T6-PASS',
            is_read: 1,
            created_at: '2026-11-10T10:00:00.000Z',
            source_reminder_id: null,
          },
          {
            id: 'notif_seed_1',
            user_id: 'usr_dev',
            type: 'task_assigned',
            title: 'Assigned',
            message: 'Assigned T6-PASS',
            related_task_id: 'T6-PASS',
            is_read: 0,
            created_at: '2026-11-01T10:00:00.000Z',
            source_reminder_id: null,
          },
        ],
        unreadNotifs: [
          {
            id: 'notif_1795867200000_00000001',
            user_id: 'usr_dev',
            type: 'mention',
            title: 'Mentioned',
            message: 'You were mentioned',
            related_task_id: 'T6-PASS',
            is_read: 0,
            created_at: '2026-11-28T12:00:00.000Z',
            source_reminder_id: null,
          },
          {
            id: 'notif_1795867200000_00000002',
            user_id: 'usr_dev',
            type: 'review_requested',
            title: 'Review',
            message: 'Please review',
            related_task_id: 'T6-PASS',
            is_read: 0,
            created_at: '2026-11-28T12:00:00.000Z',
            source_reminder_id: null,
          },
          {
            id: 'notif_seed_1',
            user_id: 'usr_dev',
            type: 'task_assigned',
            title: 'Assigned',
            message: 'Assigned T6-PASS',
            related_task_id: 'T6-PASS',
            is_read: 0,
            created_at: '2026-11-01T10:00:00.000Z',
            source_reminder_id: null,
          },
        ],
        wrongUserRead: false,
        rightUserRead: true,
        unreadCountMid: 2,
        markedAll: 2,
        unreadCountAfter: 0,
        tableSnap: [
          {
            id: 'notif_1795867200000_00000001',
            user_id: 'usr_dev',
            type: 'mention',
            title: 'Mentioned',
            message: 'You were mentioned',
            related_task_id: 'T6-PASS',
            is_read: 1,
            created_at: '2026-11-28T12:00:00.000Z',
            source_reminder_id: null,
          },
          {
            id: 'notif_1795867200000_00000002',
            user_id: 'usr_dev',
            type: 'review_requested',
            title: 'Review',
            message: 'Please review',
            related_task_id: 'T6-PASS',
            is_read: 1,
            created_at: '2026-11-28T12:00:00.000Z',
            source_reminder_id: null,
          },
          {
            id: 'notif_seed_1',
            user_id: 'usr_dev',
            type: 'task_assigned',
            title: 'Assigned',
            message: 'Assigned T6-PASS',
            related_task_id: 'T6-PASS',
            is_read: 1,
            created_at: '2026-11-01T10:00:00.000Z',
            source_reminder_id: null,
          },
          {
            id: 'notif_seed_2',
            user_id: 'usr_dev',
            type: 'review_decision',
            title: 'Approved',
            message: 'Approved T6-PASS',
            related_task_id: 'T6-PASS',
            is_read: 1,
            created_at: '2026-11-10T10:00:00.000Z',
            source_reminder_id: null,
          },
        ],
      });
    });
  });

  describe('reminderScheduler', () => {
    it('parseDeadline parses ISO and date-only strings', () => {
      const iso = parseDeadline('2026-12-01T12:00:00.000Z').toISOString();
      const dateOnly = parseDeadline('2026-12-01').toISOString();
      expect({ iso, dateOnly }).toEqual({
        iso: '2026-12-01T12:00:00.000Z',
        dateOnly: '2026-12-01T16:00:00.000Z',
      });
    });

    it('scheduleTaskReminders schedules future reminders and cancels existing pending ones', async () => {
      const scheduled = await scheduleTaskReminders(
        'T6-PASS',
        '2026-12-01T12:00:00.000Z',
        'ws_cindermarch',
        db
      );
      const tableAfterSchedule = snapshotTable(db, 'scheduled_reminders');

      const nearTerm = await scheduleTaskReminders(
        'T6-DEP-OPEN',
        '2026-11-28T13:00:00.000Z',
        'ws_cindermarch',
        db
      );
      const cleared = await scheduleTaskReminders('T6-PASS', null, 'ws_cindermarch', db);
      const tableAfterClear = snapshotTable(db, 'scheduled_reminders');

      expect({
        scheduled,
        tableAfterSchedule,
        nearTerm,
        cleared,
        tableAfterClear,
      }).toEqual({
        scheduled: [
          {
            id: 'rem_T6-PASS_deadline_24h_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-11-30T12:00:00.000Z',
            status: 'pending',
            attempts: 0,
            created_at: '2026-11-28T12:00:00.000Z',
          },
          {
            id: 'rem_T6-PASS_deadline_2h_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_2h',
            scheduled_for: '2026-12-01T10:00:00.000Z',
            status: 'pending',
            attempts: 0,
            created_at: '2026-11-28T12:00:00.000Z',
          },
          {
            id: 'rem_T6-PASS_deadline_due_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-12-01T12:00:00.000Z',
            status: 'pending',
            attempts: 0,
            created_at: '2026-11-28T12:00:00.000Z',
          },
          {
            id: 'rem_T6-PASS_overdue_daily_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'overdue_daily',
            scheduled_for: '2026-12-02T12:00:00.000Z',
            status: 'pending',
            attempts: 0,
            created_at: '2026-11-28T12:00:00.000Z',
          },
        ],
        tableAfterSchedule: [
          {
            id: 'rem_T6-PASS_deadline_24h_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-11-30T12:00:00.000Z',
            status: 'pending',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-28T12:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_T6-PASS_deadline_2h_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_2h',
            scheduled_for: '2026-12-01T10:00:00.000Z',
            status: 'pending',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-28T12:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_T6-PASS_deadline_due_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-12-01T12:00:00.000Z',
            status: 'pending',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-28T12:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_T6-PASS_overdue_daily_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'overdue_daily',
            scheduled_for: '2026-12-02T12:00:00.000Z',
            status: 'pending',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-28T12:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_cancel_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'overdue_daily',
            scheduled_for: '2026-11-21T12:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_due_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-11-28T11:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_failed_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-11-22T12:00:00.000Z',
            status: 'failed',
            attempts: 4,
            last_error: 'max retries',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_future_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-12-04T12:00:00.000Z',
            status: 'pending',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_retry_3',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_2h',
            scheduled_for: '2026-11-28T11:30:00.000Z',
            status: 'cancelled',
            attempts: 3,
            last_error: 'prev err',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_sent_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-11-20T12:00:00.000Z',
            status: 'sent',
            attempts: 1,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: '2026-11-10T10:00:00.000Z',
          },
        ],
        nearTerm: [
          {
            id: 'rem_T6-DEP-OPEN_deadline_due_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-11-28T13:00:00.000Z',
            status: 'pending',
            attempts: 0,
            created_at: '2026-11-28T12:00:00.000Z',
          },
          {
            id: 'rem_T6-DEP-OPEN_overdue_daily_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'overdue_daily',
            scheduled_for: '2026-11-29T13:00:00.000Z',
            status: 'pending',
            attempts: 0,
            created_at: '2026-11-28T12:00:00.000Z',
          },
        ],
        cleared: [],
        tableAfterClear: [
          {
            id: 'rem_T6-DEP-OPEN_deadline_due_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-11-28T13:00:00.000Z',
            status: 'pending',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-28T12:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_T6-DEP-OPEN_overdue_daily_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'overdue_daily',
            scheduled_for: '2026-11-29T13:00:00.000Z',
            status: 'pending',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-28T12:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_T6-PASS_deadline_24h_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-11-30T12:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-28T12:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_T6-PASS_deadline_2h_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_2h',
            scheduled_for: '2026-12-01T10:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-28T12:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_T6-PASS_deadline_due_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-12-01T12:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-28T12:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_T6-PASS_overdue_daily_1795867200000_0000',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'overdue_daily',
            scheduled_for: '2026-12-02T12:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-28T12:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_cancel_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'overdue_daily',
            scheduled_for: '2026-11-21T12:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_due_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-11-28T11:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_failed_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-11-22T12:00:00.000Z',
            status: 'failed',
            attempts: 4,
            last_error: 'max retries',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_future_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-12-04T12:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_retry_3',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_2h',
            scheduled_for: '2026-11-28T11:30:00.000Z',
            status: 'cancelled',
            attempts: 3,
            last_error: 'prev err',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_sent_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-11-20T12:00:00.000Z',
            status: 'sent',
            attempts: 1,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: '2026-11-10T10:00:00.000Z',
          },
        ],
      });
    });

    it('cancelTaskReminders, getDueReminders, ackReminder, getReminderStats', async () => {
      const dueBefore = await getDueReminders(FIXED_NOW_ISO, db);
      const statsBefore = await getReminderStats(db);

      await ackReminder('rem_due_1', false, 'temp network error', db);
      await ackReminder('rem_retry_3', false, 'still failing', db);
      const tableAfterAckFail = snapshotTable(db, 'scheduled_reminders');

      await ackReminder('rem_due_1', true, null, db);
      const cancelled = await cancelTaskReminders('T6-DEP-OPEN', db);
      const statsAfter = await getReminderStats(db);
      const tableAfterAll = snapshotTable(db, 'scheduled_reminders');

      expect({
        dueBefore,
        statsBefore,
        tableAfterAckFail,
        cancelled,
        statsAfter,
        tableAfterAll,
      }).toEqual({
        dueBefore: [
          {
            id: 'rem_due_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-11-28T11:00:00.000Z',
            status: 'pending',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
            task_title: 'Passing Task',
            task_status: 'Ready to Integrate',
            task_priority: 'P0',
            task_deadline: '2026-12-01T12:00:00.000Z',
            task_owner_id: 'usr_dev',
            task_project_id: 'terminal-6',
            owner_name: 'Developer User',
          },
          {
            id: 'rem_retry_3',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_2h',
            scheduled_for: '2026-11-28T11:30:00.000Z',
            status: 'pending',
            attempts: 3,
            last_error: 'prev err',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
            task_title: 'Passing Task',
            task_status: 'Ready to Integrate',
            task_priority: 'P0',
            task_deadline: '2026-12-01T12:00:00.000Z',
            task_owner_id: 'usr_dev',
            task_project_id: 'terminal-6',
            owner_name: 'Developer User',
          },
        ],
        statsBefore: {
          pending: 3,
          sent: 1,
          cancelled: 1,
          failed: 1,
          nextDue: '2026-11-28T11:00:00.000Z',
        },
        tableAfterAckFail: [
          {
            id: 'rem_cancel_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'overdue_daily',
            scheduled_for: '2026-11-21T12:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_due_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-11-28T11:00:00.000Z',
            status: 'pending',
            attempts: 1,
            last_error: 'temp network error',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_failed_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-11-22T12:00:00.000Z',
            status: 'failed',
            attempts: 4,
            last_error: 'max retries',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_future_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-12-04T12:00:00.000Z',
            status: 'pending',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_retry_3',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_2h',
            scheduled_for: '2026-11-28T11:30:00.000Z',
            status: 'failed',
            attempts: 4,
            last_error: 'still failing',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_sent_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-11-20T12:00:00.000Z',
            status: 'sent',
            attempts: 1,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: '2026-11-10T10:00:00.000Z',
          },
        ],
        cancelled: 1,
        statsAfter: {
          pending: 0,
          sent: 2,
          cancelled: 2,
          failed: 2,
          nextDue: null,
        },
        tableAfterAll: [
          {
            id: 'rem_cancel_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'overdue_daily',
            scheduled_for: '2026-11-21T12:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_due_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-11-28T11:00:00.000Z',
            status: 'sent',
            attempts: 2,
            last_error: 'temp network error',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: '2026-11-28T12:00:00.000Z',
          },
          {
            id: 'rem_failed_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-11-22T12:00:00.000Z',
            status: 'failed',
            attempts: 4,
            last_error: 'max retries',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_future_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-DEP-OPEN',
            reminder_type: 'deadline_24h',
            scheduled_for: '2026-12-04T12:00:00.000Z',
            status: 'cancelled',
            attempts: 0,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_retry_3',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_2h',
            scheduled_for: '2026-11-28T11:30:00.000Z',
            status: 'failed',
            attempts: 4,
            last_error: 'still failing',
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: null,
          },
          {
            id: 'rem_sent_1',
            workspace_id: 'ws_cindermarch',
            task_id: 'T6-PASS',
            reminder_type: 'deadline_due',
            scheduled_for: '2026-11-20T12:00:00.000Z',
            status: 'sent',
            attempts: 1,
            last_error: null,
            created_at: '2026-11-01T10:00:00.000Z',
            sent_at: '2026-11-10T10:00:00.000Z',
          },
        ],
      });
    });
  });

  describe('taskAuthService', () => {
    it('getPermissions returns expected permissions for all fixture users', async () => {
      const userIds = [
        'usr_owner',
        'usr_super',
        'usr_admin',
        'usr_mgr',
        'usr_dev',
        'usr_rev',
        'usr_member',
        'usr_designer',
        'usr_qa',
        'usr_suspended',
        'usr_nonmember',
        'usr_missing',
      ];
      const permsByUser: Record<string, unknown> = {};
      for (const uid of userIds) {
        permsByUser[uid] = await TaskAuthService.getPermissions(uid, 'ws_cindermarch', db);
      }

      expect(permsByUser).toEqual({
        usr_owner: {
          userId: 'usr_owner',
          isActiveMember: true,
          isApexOwner: true,
          isSuperAdmin: false,
          isTeamManager: false,
          isDeveloper: false,
          canManageAll: true,
          managedTeamIds: ['team_engine', 'team_story'],
          managedProjectIds: ['terminal-6', 'eclipsed'],
        },
        usr_super: {
          userId: 'usr_super',
          isActiveMember: true,
          isApexOwner: false,
          isSuperAdmin: true,
          isTeamManager: false,
          isDeveloper: false,
          canManageAll: true,
          managedTeamIds: ['team_engine', 'team_story'],
          managedProjectIds: ['terminal-6', 'eclipsed'],
        },
        usr_admin: {
          userId: 'usr_admin',
          isActiveMember: true,
          isApexOwner: false,
          isSuperAdmin: true,
          isTeamManager: false,
          isDeveloper: false,
          canManageAll: true,
          managedTeamIds: ['team_engine', 'team_story'],
          managedProjectIds: ['terminal-6', 'eclipsed'],
        },
        usr_mgr: {
          userId: 'usr_mgr',
          isActiveMember: true,
          isApexOwner: false,
          isSuperAdmin: false,
          isTeamManager: true,
          isDeveloper: false,
          canManageAll: false,
          managedTeamIds: ['team_engine'],
          managedProjectIds: ['terminal-6'],
        },
        usr_dev: {
          userId: 'usr_dev',
          isActiveMember: true,
          isApexOwner: false,
          isSuperAdmin: false,
          isTeamManager: false,
          isDeveloper: true,
          canManageAll: false,
          managedTeamIds: [],
          managedProjectIds: [],
        },
        usr_rev: {
          userId: 'usr_rev',
          isActiveMember: true,
          isApexOwner: false,
          isSuperAdmin: false,
          isTeamManager: false,
          isDeveloper: true,
          canManageAll: false,
          managedTeamIds: [],
          managedProjectIds: [],
        },
        usr_member: {
          userId: 'usr_member',
          isActiveMember: true,
          isApexOwner: false,
          isSuperAdmin: false,
          isTeamManager: false,
          isDeveloper: true,
          canManageAll: false,
          managedTeamIds: [],
          managedProjectIds: [],
        },
        usr_designer: {
          userId: 'usr_designer',
          isActiveMember: true,
          isApexOwner: false,
          isSuperAdmin: false,
          isTeamManager: false,
          isDeveloper: true,
          canManageAll: false,
          managedTeamIds: [],
          managedProjectIds: [],
        },
        usr_qa: {
          userId: 'usr_qa',
          isActiveMember: true,
          isApexOwner: false,
          isSuperAdmin: false,
          isTeamManager: false,
          isDeveloper: true,
          canManageAll: false,
          managedTeamIds: [],
          managedProjectIds: [],
        },
        usr_suspended: {
          userId: 'usr_suspended',
          isActiveMember: false,
          isApexOwner: false,
          isSuperAdmin: false,
          isTeamManager: false,
          isDeveloper: false,
          canManageAll: false,
          managedTeamIds: [],
          managedProjectIds: [],
        },
        usr_nonmember: {
          userId: 'usr_nonmember',
          isActiveMember: false,
          isApexOwner: false,
          isSuperAdmin: false,
          isTeamManager: false,
          isDeveloper: false,
          canManageAll: false,
          managedTeamIds: [],
          managedProjectIds: [],
        },
        usr_missing: {
          userId: 'usr_missing',
          isActiveMember: false,
          isApexOwner: false,
          isSuperAdmin: false,
          isTeamManager: false,
          isDeveloper: false,
          canManageAll: false,
          managedTeamIds: [],
          managedProjectIds: [],
        },
      });
    });

    it('verifyCanCreateTask, verifyCanEditTask, verifyCanDeleteTask enforce rules', async () => {
      const taskPass = db.prepare('SELECT * FROM tasks WHERE id = ?').get('T6-PASS');
      const taskOther = db.prepare('SELECT * FROM tasks WHERE id = ?').get('T6-FAIL-TAC');

      const authResults = {
        createOwner: await TaskAuthService.verifyCanCreateTask(
          'usr_owner',
          { teamId: 'team_story', workspaceId: 'ws_cindermarch' },
          db
        ),
        createMgrOwn: await TaskAuthService.verifyCanCreateTask(
          'usr_mgr',
          { teamId: 'team_engine', workspaceId: 'ws_cindermarch' },
          db
        ),
        createMgrOther: await TaskAuthService.verifyCanCreateTask(
          'usr_mgr',
          { teamId: 'team_story', workspaceId: 'ws_cindermarch' },
          db
        ),
        createDev: await TaskAuthService.verifyCanCreateTask(
          'usr_dev',
          { teamId: 'team_engine', workspaceId: 'ws_cindermarch' },
          db
        ),
        editOwner: await TaskAuthService.verifyCanEditTask(
          'usr_owner',
          taskOther,
          { title: 'Renamed' },
          db
        ),
        editDevOwnedStatus: await TaskAuthService.verifyCanEditTask(
          'usr_dev',
          taskPass,
          { status: 'Ready for Review' },
          db
        ),
        editDevOwnedTitle: await TaskAuthService.verifyCanEditTask(
          'usr_dev',
          taskPass,
          { title: 'Hack' },
          db
        ),
        editDevOther: await TaskAuthService.verifyCanEditTask(
          'usr_dev',
          taskOther,
          { status: 'In Progress' },
          db
        ),
        deleteOwner: await TaskAuthService.verifyCanDeleteTask('usr_owner', taskPass, db),
        deleteDev: await TaskAuthService.verifyCanDeleteTask('usr_dev', taskPass, db),
      };

      expect(authResults).toEqual({
        createOwner: { allowed: true },
        createMgrOwn: { allowed: true },
        createMgrOther: {
          allowed: false,
          statusCode: 403,
          error: 'Access denied: You are not authorized to create tasks for a team you do not manage.',
        },
        createDev: {
          allowed: false,
          statusCode: 403,
          error:
            'Access denied: Developers are not permitted to create tasks. Only Team Managers and Studio Administrators can create tasks.',
        },
        editOwner: { allowed: true },
        editDevOwnedStatus: { allowed: true },
        editDevOwnedTitle: {
          allowed: false,
          statusCode: 403,
          error:
            'Access denied: Developers are not permitted to edit task definitions, priority, deadlines, or assignments (title).',
        },
        editDevOther: { allowed: true },
        deleteOwner: { allowed: true },
        deleteDev: {
          allowed: false,
          statusCode: 403,
          error: 'Access denied: Developers are not permitted to delete or archive tasks.',
        },
      });
    });
  });

  describe('gateService', () => {
    it('evaluateCompletionGates returns exact gate statuses for all fixture tasks', async () => {
      const taskIds = [
        'T6-PASS',
        'T6-FAIL-TAC',
        'T6-FAIL-CS',
        'T6-EXEMPT-CS',
        'T6-FAIL-REV',
        'T6-FAIL-SELFREV',
        'T6-FAIL-EV',
        'T6-FAIL-TEST',
        'T6-EXEMPT-TEST',
        'T6-FAIL-DEP',
      ];
      const gatesByTask: Record<string, unknown> = {};
      for (const tid of taskIds) {
        gatesByTask[tid] = await evaluateCompletionGates(tid, db);
      }

      expect(gatesByTask).toEqual({
        'T6-PASS': {
          passed: true,
          gates: {
            acceptanceCriteria: {
              passed: true,
              total: 1,
              satisfied: 1,
              detail: 'All 1 acceptance criteria satisfied.',
            },
            changesetLinked: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              count: 1,
              detail: '1 UVCS changeset(s) linked: cs:100',
            },
            peerReview: {
              passed: true,
              approved: true,
              reviewerId: 'usr_rev',
              reviewerName: 'Reviewer User',
              isSelfReview: false,
              decisionDate: '2026-11-10T10:00:00.000Z',
              detail: 'Approved by independent reviewer Reviewer User on 11/10/2026.',
            },
            evidence: {
              passed: true,
              count: 1,
              detail: '1 evidence artifact(s) attached.',
            },
            testReports: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              reportsCount: 7,
              allPassed: true,
              detail: '7 passing test report(s) found (Latest: Core on revision cs:100).',
            },
            dependencies: {
              passed: true,
              blockedBy: [],
              detail: 'All 1 prerequisite task dependencies are Verified Complete.',
            },
          },
          reasons: [],
        },
        'T6-FAIL-TAC': {
          passed: false,
          gates: {
            acceptanceCriteria: {
              passed: false,
              total: 0,
              satisfied: 0,
              detail: 'No acceptance criteria defined for this task. At least one criterion is required.',
            },
            changesetLinked: {
              passed: false,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              count: 0,
              detail: 'No UVCS changeset linked. At least one changeset must be recorded, or an authorized exemption must be filed.',
            },
            peerReview: {
              passed: false,
              approved: false,
              reviewerId: null,
              reviewerName: null,
              isSelfReview: false,
              decisionDate: null,
              detail: 'No peer reviews have been conducted for this task. An approved peer review is required.',
            },
            evidence: {
              passed: false,
              count: 0,
              detail: 'No verification evidence (screenshot, video, test/build log) attached to this task.',
            },
            testReports: {
              passed: false,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              reportsCount: 0,
              allPassed: false,
              detail: 'No test reports found for this task or its linked changesets. A passing test run is required.',
            },
            dependencies: {
              passed: true,
              blockedBy: [],
              detail: 'No blocking dependencies.',
            },
          },
          reasons: [
            'No acceptance criteria defined for this task. At least one criterion is required.',
            'No UVCS changeset linked. At least one changeset must be recorded, or an authorized exemption must be filed.',
            'No peer reviews have been conducted for this task. An approved peer review is required.',
            'No verification evidence (screenshot, video, test/build log) attached to this task.',
            'No test reports found for this task or its linked changesets. A passing test run is required.',
          ],
        },
        'T6-FAIL-CS': {
          passed: false,
          gates: {
            acceptanceCriteria: {
              passed: true,
              total: 1,
              satisfied: 1,
              detail: 'All 1 acceptance criteria satisfied.',
            },
            changesetLinked: {
              passed: false,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              count: 0,
              detail: 'No UVCS changeset linked. At least one changeset must be recorded, or an authorized exemption must be filed.',
            },
            peerReview: {
              passed: true,
              approved: true,
              reviewerId: 'usr_rev',
              reviewerName: 'Reviewer User',
              isSelfReview: false,
              decisionDate: '2026-11-10T10:00:00.000Z',
              detail: 'Approved by independent reviewer Reviewer User on 11/10/2026.',
            },
            evidence: {
              passed: true,
              count: 1,
              detail: '1 evidence artifact(s) attached.',
            },
            testReports: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              reportsCount: 1,
              allPassed: true,
              detail: '1 passing test report(s) found (Latest: Core on revision cs:100).',
            },
            dependencies: {
              passed: true,
              blockedBy: [],
              detail: 'No blocking dependencies.',
            },
          },
          reasons: [
            'No UVCS changeset linked. At least one changeset must be recorded, or an authorized exemption must be filed.',
          ],
        },
        'T6-EXEMPT-CS': {
          passed: true,
          gates: {
            acceptanceCriteria: {
              passed: true,
              total: 1,
              satisfied: 1,
              detail: 'All 1 acceptance criteria satisfied.',
            },
            changesetLinked: {
              passed: true,
              exempt: true,
              exemptionReason: 'Design doc only',
              exemptionApprovedBy: 'usr_owner',
              count: 0,
              detail: 'Changeset requirement exempt: "Design doc only" (Approved by: usr_owner)',
            },
            peerReview: {
              passed: true,
              approved: true,
              reviewerId: 'usr_rev',
              reviewerName: 'Reviewer User',
              isSelfReview: false,
              decisionDate: '2026-11-10T10:00:00.000Z',
              detail: 'Approved by independent reviewer Reviewer User on 11/10/2026.',
            },
            evidence: {
              passed: true,
              count: 1,
              detail: '1 evidence artifact(s) attached.',
            },
            testReports: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              reportsCount: 1,
              allPassed: true,
              detail: '1 passing test report(s) found (Latest: Core on revision cs:100).',
            },
            dependencies: {
              passed: true,
              blockedBy: [],
              detail: 'No blocking dependencies.',
            },
          },
          reasons: [],
        },
        'T6-FAIL-REV': {
          passed: false,
          gates: {
            acceptanceCriteria: {
              passed: true,
              total: 1,
              satisfied: 1,
              detail: 'All 1 acceptance criteria satisfied.',
            },
            changesetLinked: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              count: 1,
              detail: '1 UVCS changeset(s) linked: cs:100',
            },
            peerReview: {
              passed: false,
              approved: false,
              reviewerId: null,
              reviewerName: null,
              isSelfReview: false,
              decisionDate: null,
              detail: 'No peer reviews have been conducted for this task. An approved peer review is required.',
            },
            evidence: {
              passed: true,
              count: 1,
              detail: '1 evidence artifact(s) attached.',
            },
            testReports: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              reportsCount: 7,
              allPassed: true,
              detail: '7 passing test report(s) found (Latest: Core on revision cs:100).',
            },
            dependencies: {
              passed: true,
              blockedBy: [],
              detail: 'No blocking dependencies.',
            },
          },
          reasons: [
            'No peer reviews have been conducted for this task. An approved peer review is required.',
          ],
        },
        'T6-FAIL-SELFREV': {
          passed: false,
          gates: {
            acceptanceCriteria: {
              passed: true,
              total: 1,
              satisfied: 1,
              detail: 'All 1 acceptance criteria satisfied.',
            },
            changesetLinked: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              count: 1,
              detail: '1 UVCS changeset(s) linked: cs:100',
            },
            peerReview: {
              passed: false,
              approved: false,
              reviewerId: null,
              reviewerName: null,
              isSelfReview: true,
              decisionDate: null,
              detail: 'Self-approval rejected! Review was conducted by task owner (Developer User). An independent reviewer must approve this task.',
            },
            evidence: {
              passed: true,
              count: 1,
              detail: '1 evidence artifact(s) attached.',
            },
            testReports: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              reportsCount: 7,
              allPassed: true,
              detail: '7 passing test report(s) found (Latest: Core on revision cs:100).',
            },
            dependencies: {
              passed: true,
              blockedBy: [],
              detail: 'No blocking dependencies.',
            },
          },
          reasons: [
            'Self-approval rejected! Review was conducted by task owner (Developer User). An independent reviewer must approve this task.',
          ],
        },
        'T6-FAIL-EV': {
          passed: false,
          gates: {
            acceptanceCriteria: {
              passed: true,
              total: 1,
              satisfied: 1,
              detail: 'All 1 acceptance criteria satisfied.',
            },
            changesetLinked: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              count: 1,
              detail: '1 UVCS changeset(s) linked: cs:100',
            },
            peerReview: {
              passed: true,
              approved: true,
              reviewerId: 'usr_rev',
              reviewerName: 'Reviewer User',
              isSelfReview: false,
              decisionDate: '2026-11-10T10:00:00.000Z',
              detail: 'Approved by independent reviewer Reviewer User on 11/10/2026.',
            },
            evidence: {
              passed: false,
              count: 0,
              detail: 'No verification evidence (screenshot, video, test/build log) attached to this task.',
            },
            testReports: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              reportsCount: 7,
              allPassed: true,
              detail: '7 passing test report(s) found (Latest: Core on revision cs:100).',
            },
            dependencies: {
              passed: true,
              blockedBy: [],
              detail: 'No blocking dependencies.',
            },
          },
          reasons: [
            'No verification evidence (screenshot, video, test/build log) attached to this task.',
          ],
        },
        'T6-FAIL-TEST': {
          passed: false,
          gates: {
            acceptanceCriteria: {
              passed: true,
              total: 1,
              satisfied: 1,
              detail: 'All 1 acceptance criteria satisfied.',
            },
            changesetLinked: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              count: 1,
              detail: '1 UVCS changeset(s) linked: cs:100',
            },
            peerReview: {
              passed: true,
              approved: true,
              reviewerId: 'usr_rev',
              reviewerName: 'Reviewer User',
              isSelfReview: false,
              decisionDate: '2026-11-10T10:00:00.000Z',
              detail: 'Approved by independent reviewer Reviewer User on 11/10/2026.',
            },
            evidence: {
              passed: true,
              count: 1,
              detail: '1 evidence artifact(s) attached.',
            },
            testReports: {
              passed: false,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              reportsCount: 8,
              allPassed: false,
              detail:
                'Latest test run failed: Core on revision cs:fail (this task). A later passing report is required.',
            },
            dependencies: {
              passed: true,
              blockedBy: [],
              detail: 'No blocking dependencies.',
            },
          },
          reasons: [
            'Latest test run failed: Core on revision cs:fail (this task). A later passing report is required.',
          ],
        },
        'T6-EXEMPT-TEST': {
          passed: true,
          gates: {
            acceptanceCriteria: {
              passed: true,
              total: 1,
              satisfied: 1,
              detail: 'All 1 acceptance criteria satisfied.',
            },
            changesetLinked: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              count: 1,
              detail: '1 UVCS changeset(s) linked: cs:100',
            },
            peerReview: {
              passed: true,
              approved: true,
              reviewerId: 'usr_rev',
              reviewerName: 'Reviewer User',
              isSelfReview: false,
              decisionDate: '2026-11-10T10:00:00.000Z',
              detail: 'Approved by independent reviewer Reviewer User on 11/10/2026.',
            },
            evidence: {
              passed: true,
              count: 1,
              detail: '1 evidence artifact(s) attached.',
            },
            testReports: {
              passed: true,
              exempt: true,
              exemptionReason: 'No automated test',
              exemptionApprovedBy: 'usr_owner',
              reportsCount: 7,
              allPassed: true,
              detail: 'Automated test requirement exempt: "No automated test" (Approved by: usr_owner)',
            },
            dependencies: {
              passed: true,
              blockedBy: [],
              detail: 'No blocking dependencies.',
            },
          },
          reasons: [],
        },
        'T6-FAIL-DEP': {
          passed: false,
          gates: {
            acceptanceCriteria: {
              passed: true,
              total: 1,
              satisfied: 1,
              detail: 'All 1 acceptance criteria satisfied.',
            },
            changesetLinked: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              count: 1,
              detail: '1 UVCS changeset(s) linked: cs:100',
            },
            peerReview: {
              passed: true,
              approved: true,
              reviewerId: 'usr_rev',
              reviewerName: 'Reviewer User',
              isSelfReview: false,
              decisionDate: '2026-11-10T10:00:00.000Z',
              detail: 'Approved by independent reviewer Reviewer User on 11/10/2026.',
            },
            evidence: {
              passed: true,
              count: 1,
              detail: '1 evidence artifact(s) attached.',
            },
            testReports: {
              passed: true,
              exempt: false,
              exemptionReason: null,
              exemptionApprovedBy: null,
              reportsCount: 7,
              allPassed: true,
              detail: '7 passing test report(s) found (Latest: Core on revision cs:100).',
            },
            dependencies: {
              passed: false,
              blockedBy: ['T6-DEP-OPEN'],
              detail: 'Task is blocked by 1 incomplete dependenc(ies): T6-DEP-OPEN (In Progress)',
            },
          },
          reasons: ['Task is blocked by 1 incomplete dependenc(ies): T6-DEP-OPEN (In Progress)'],
        },
      });

      await expect((async () => evaluateCompletionGates('T6-MISSING', db))()).rejects.toThrow(
        'Task T6-MISSING not found.'
      );
    });
  });
});
