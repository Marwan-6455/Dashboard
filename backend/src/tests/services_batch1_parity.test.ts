import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';

let uuidCounter = 0;
vi.mock('uuid', () => ({
  v4: () => {
    uuidCounter += 1;
    return `${String(uuidCounter).padStart(8, '0')}-0000-4000-8000-000000000000`;
  },
}));

import { setDbForTesting } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { getActivities, recordActivity } from '../services/activityService.js';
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
  scheduleTaskReminders,
} from '../services/reminderScheduler.js';
import { TaskAuthService } from '../services/taskAuthService.js';
import { evaluateCompletionGates } from '../services/gateService.js';
import {
  buildParityFixture,
  FIXED_NOW,
  FIXED_NOW_ISO,
  snapshotBatch1Tables,
} from './helpers/parity.js';

async function runBatch1Scenarios(
  rawDb: DatabaseSync,
  dbArg?: Db | DatabaseSync
) {
  uuidCounter = 0;

  // 1. activityService
  const a1 =
    dbArg === undefined
      ? await recordActivity(
          'usr_dev',
          'task_updated',
          'T6-PASS',
          'Old',
          'New',
          'application',
          { step: 1 }
        )
      : await recordActivity(
          'usr_dev',
          'task_updated',
          'T6-PASS',
          'Old',
          'New',
          'application',
          { step: 1 },
          dbArg
        );

  const a2 =
    dbArg === undefined
      ? await recordActivity({
          actorId: 'usr_rev',
          action: 'comment_added',
          relatedTaskId: 'T6-PASS',
          source: 'review',
          metadata: { note: 'lgtm' },
        })
      : await recordActivity(
          {
            actorId: 'usr_rev',
            action: 'comment_added',
            relatedTaskId: 'T6-PASS',
            source: 'review',
            metadata: { note: 'lgtm' },
          },
          dbArg
        );

  const activities =
    dbArg === undefined
      ? await getActivities({ taskId: 'T6-PASS', limit: 2, offset: 0 })
      : await getActivities({ taskId: 'T6-PASS', limit: 2, offset: 0 }, dbArg);

  // 2. notificationService
  const n1 =
    dbArg === undefined
      ? await createNotification('usr_dev', 'mention', 'Mentioned', 'You were mentioned', 'T6-PASS')
      : await createNotification(
          'usr_dev',
          'mention',
          'Mentioned',
          'You were mentioned',
          'T6-PASS',
          dbArg
        );

  const n2 =
    dbArg === undefined
      ? await createNotification({
          userId: 'usr_dev',
          type: 'review_requested',
          title: 'Review',
          message: 'Please review',
          relatedTaskId: 'T6-PASS',
        })
      : await createNotification(
          {
            userId: 'usr_dev',
            type: 'review_requested',
            title: 'Review',
            message: 'Please review',
            relatedTaskId: 'T6-PASS',
          },
          dbArg
        );

  const unreadBefore =
    dbArg === undefined
      ? await getUnreadNotificationCount('usr_dev')
      : await getUnreadNotificationCount('usr_dev', dbArg);
  const allNotifs =
    dbArg === undefined
      ? await getUserNotifications('usr_dev', false, 10)
      : await getUserNotifications('usr_dev', false, 10, dbArg);
  const wrongRead =
    dbArg === undefined
      ? await markNotificationAsRead(n1.id, 'usr_rev')
      : await markNotificationAsRead(n1.id, 'usr_rev', dbArg);
  const rightRead =
    dbArg === undefined
      ? await markNotificationAsRead(n1.id, 'usr_dev')
      : await markNotificationAsRead(n1.id, 'usr_dev', dbArg);
  const markedAll =
    dbArg === undefined
      ? await markAllNotificationsAsRead('usr_dev')
      : await markAllNotificationsAsRead('usr_dev', dbArg);
  const unreadAfter =
    dbArg === undefined
      ? await getUnreadNotificationCount('usr_dev')
      : await getUnreadNotificationCount('usr_dev', dbArg);

  // 3. reminderScheduler
  const dueBefore =
    dbArg === undefined
      ? await getDueReminders(FIXED_NOW_ISO)
      : await getDueReminders(FIXED_NOW_ISO, dbArg);
  const statsBefore =
    dbArg === undefined ? await getReminderStats() : await getReminderStats(dbArg);

  if (dbArg === undefined) {
    await ackReminder('rem_due_1', false, 'temp network error');
    await ackReminder('rem_retry_3', false, 'still failing');
  } else {
    await ackReminder('rem_due_1', false, 'temp network error', dbArg);
    await ackReminder('rem_retry_3', false, 'still failing', dbArg);
  }

  const scheduled =
    dbArg === undefined
      ? await scheduleTaskReminders('T6-PASS', '2026-12-01T12:00:00.000Z', 'ws_cindermarch')
      : await scheduleTaskReminders(
          'T6-PASS',
          '2026-12-01T12:00:00.000Z',
          'ws_cindermarch',
          dbArg
        );
  const cancelled =
    dbArg === undefined
      ? await cancelTaskReminders('T6-DEP-OPEN')
      : await cancelTaskReminders('T6-DEP-OPEN', dbArg);
  const statsAfter =
    dbArg === undefined ? await getReminderStats() : await getReminderStats(dbArg);

  // 4. taskAuthService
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
  const perms: Record<string, unknown> = {};
  for (const uid of userIds) {
    perms[uid] =
      dbArg === undefined
        ? await TaskAuthService.getPermissions(uid, 'ws_cindermarch')
        : await TaskAuthService.getPermissions(uid, 'ws_cindermarch', dbArg);
  }

  const taskPass = rawDb.prepare('SELECT * FROM tasks WHERE id = ?').get('T6-PASS');
  const taskOther = rawDb.prepare('SELECT * FROM tasks WHERE id = ?').get('T6-FAIL-TAC');

  const authChecks = {
    createOwner:
      dbArg === undefined
        ? await TaskAuthService.verifyCanCreateTask('usr_owner', {
            teamId: 'team_story',
            workspaceId: 'ws_cindermarch',
          })
        : await TaskAuthService.verifyCanCreateTask(
            'usr_owner',
            { teamId: 'team_story', workspaceId: 'ws_cindermarch' },
            dbArg
          ),
    createMgrOther:
      dbArg === undefined
        ? await TaskAuthService.verifyCanCreateTask('usr_mgr', {
            teamId: 'team_story',
            workspaceId: 'ws_cindermarch',
          })
        : await TaskAuthService.verifyCanCreateTask(
            'usr_mgr',
            { teamId: 'team_story', workspaceId: 'ws_cindermarch' },
            dbArg
          ),
    editDevOwnedTitle:
      dbArg === undefined
        ? await TaskAuthService.verifyCanEditTask('usr_dev', taskPass, { title: 'Hack' })
        : await TaskAuthService.verifyCanEditTask('usr_dev', taskPass, { title: 'Hack' }, dbArg),
    editOwner:
      dbArg === undefined
        ? await TaskAuthService.verifyCanEditTask('usr_owner', taskOther, { title: 'Renamed' })
        : await TaskAuthService.verifyCanEditTask(
            'usr_owner',
            taskOther,
            { title: 'Renamed' },
            dbArg
          ),
    deleteDev:
      dbArg === undefined
        ? await TaskAuthService.verifyCanDeleteTask('usr_dev', taskPass)
        : await TaskAuthService.verifyCanDeleteTask('usr_dev', taskPass, dbArg),
  };

  // 5. gateService
  const gateTaskIds = [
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
  const gates: Record<string, unknown> = {};
  for (const tid of gateTaskIds) {
    gates[tid] =
      dbArg === undefined
        ? await evaluateCompletionGates(tid)
        : await evaluateCompletionGates(tid, dbArg);
  }

  return {
    results: {
      a1,
      a2,
      activities,
      n1,
      n2,
      unreadBefore,
      allNotifs,
      wrongRead,
      rightRead,
      markedAll,
      unreadAfter,
      dueBefore,
      statsBefore,
      scheduled,
      cancelled,
      statsAfter,
      perms,
      authChecks,
      gates,
    },
    tables: snapshotBatch1Tables(rawDb),
  };
}

describe('Batch 1 services parity (DatabaseSync vs SqliteDb vs default getDb)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    setDbForTesting(null);
    vi.useRealTimers();
  });

  it('produces identical return values and table snapshots for raw DatabaseSync, asDb(raw), and no-db (setDbForTesting)', async () => {
    const raw1 = buildParityFixture();
    const raw2 = buildParityFixture();
    const raw3 = buildParityFixture();

    try {
      const outRaw = await runBatch1Scenarios(raw1, raw1);
      const outWrapped = await runBatch1Scenarios(raw2, asDb(raw2));

      setDbForTesting(raw3);
      const outDefault = await runBatch1Scenarios(raw3, undefined);
      setDbForTesting(null);

      expect(outWrapped.results).toEqual(outRaw.results);
      expect(outWrapped.tables).toEqual(outRaw.tables);

      expect(outDefault.results).toEqual(outRaw.results);
      expect(outDefault.tables).toEqual(outRaw.tables);
    } finally {
      raw1.close();
      raw2.close();
      raw3.close();
    }
  });
});
