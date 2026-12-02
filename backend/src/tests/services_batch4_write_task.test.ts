import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';

let uuidCounter = 0;
vi.mock('uuid', () => ({
  v4: () => {
    uuidCounter += 1;
    return `${String(uuidCounter).padStart(8, '0')}-0000-4000-8000-000000000000`;
  },
}));

import { asDb } from '../db/sqliteDb.js';
import type { Db, DbBatchStatement, DbRunResult } from '../db/db.js';
import {
  createTask,
  getTaskRow,
  updateTask,
  updateTaskStatus,
} from '../services/taskService.js';
import {
  buildBatch4ParityFixture,
  FIXED_NOW,
  FIXED_NOW_ISO,
  snapshotTable,
} from './helpers/parity.js';

function delegateDb(base: Db): Omit<Db, 'batch'> {
  return {
    get: (sql, params) => base.get(sql, params),
    all: (sql, params) => base.all(sql, params),
    run: (sql, params) => base.run(sql, params),
    exec: (sql) => base.exec(sql)
  };
}

describe('Batch 4 task write paths (Batch 4 step 12c)', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    uuidCounter = 0;
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    db = buildBatch4ParityFixture();
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  describe('workspace, team, and project scope', () => {
    it('enforces team scope and team requirements for creating tasks', async () => {
      await expect(
        createTask(
          { title: 'No Team', description: 'Manager without a team', projectId: 'terminal-6' },
          'usr_mgr',
          db
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      await expect(
        createTask(
          {
            title: 'Other Team',
            description: 'Manager outside the managed team',
            projectId: 'eclipsed',
            teamId: 'team_story'
          },
          'usr_mgr',
          db
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      const created = await createTask(
        {
          title: 'Managed Team Task',
          description: 'Created inside the managed team',
          projectId: 'terminal-6',
          teamId: 'team_engine'
        },
        'usr_mgr',
        db
      );
      expect(created.team_id).toBe('team_engine');
      expect(created.id).toBe('T6-ENG-001');

      const teamlessAdminTask = await createTask(
        {
          title: 'Admin Teamless Task',
          description: 'canManageAll may create team-less tasks',
          projectId: 'terminal-6'
        },
        'usr_admin',
        db
      );
      expect(teamlessAdminTask.team_id).toBeNull();
    });

    it('rejects a foreign workspace, unknown project, and accepts the default project', async () => {
      await expect(
        createTask(
          {
            title: 'Wrong Workspace',
            description: 'Body workspace differs from the actor workspace',
            workspaceId: 'ws_other',
            projectId: 'terminal-6',
            teamId: 'team_engine'
          },
          'usr_mgr',
          db
        )
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        createTask(
          {
            title: 'Unknown Project',
            description: 'Project does not exist',
            projectId: 'does-not-exist',
            teamId: 'team_engine'
          },
          'usr_mgr',
          db
        )
      ).rejects.toMatchObject({ statusCode: 400 });

      const created = await createTask(
        {
          title: 'Default Project Task',
          description: 'projectId omitted uses terminal-6',
          teamId: 'team_engine'
        },
        'usr_mgr',
        db
      );
      expect(created.project_id).toBe('terminal-6');
    });

    it('denies manager edits/status outside the managed team and hides cross-workspace tasks', async () => {
      await expect(
        updateTask('T6-B4-BLOCKED', { title: 'Manager Edit' }, 'usr_mgr', db)
      ).rejects.toMatchObject({ statusCode: 403 });

      await expect(
        updateTaskStatus('T6-B4-BLOCKED', 'In Progress', 'usr_mgr', db)
      ).rejects.toMatchObject({ statusCode: 403 });

      await expect(
        updateTask('T6-OTHER-WS', { title: 'Cross Workspace Edit' }, 'usr_admin', db)
      ).rejects.toMatchObject({ statusCode: 404 });

      await expect(
        updateTaskStatus('T6-OTHER-WS', 'In Progress', 'usr_admin', db)
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe('exemptions and extensions (Decision 2)', () => {
    it('rejects non-admin changes to each field with 403 and writes nothing', async () => {
      const attempts = [
        { isChangesetExempt: true, changesetExemptionReason: 'Design only' },
        { isTestExempt: true, testExemptionReason: 'No automated tests' },
        { isDeadlineExempt: true, deadlineExemptionReason: 'Policy exemption' },
        { extendedDeadline: '2026-12-31', deadlineExtensionReason: 'Slip' }
      ];

      for (const attempt of attempts) {
        await expect(
          updateTask('T6-B4-BACKLOG', attempt, 'usr_mgr', db)
        ).rejects.toMatchObject({ statusCode: 403 });
      }

      const row = await getTaskRow('T6-B4-BACKLOG', db);
      expect(row).toMatchObject({
        is_changeset_exempt: 0,
        changeset_exemption_reason: null,
        is_test_exempt: 0,
        test_exemption_reason: null,
        is_deadline_exempt: 0,
        deadline_exemption_reason: null,
        extended_deadline: '2026-12-10T18:00:00.000Z',
        deadline_extension_reason: null
      });
    });

    it('lets an admin change all fields, ignores body approvers, and logs one activity per field', async () => {
      const updated = await updateTask(
        'T6-B4-BACKLOG',
        {
          isChangesetExempt: true,
          changesetExemptionReason: 'Design only',
          changesetExemptApprovedBy: 'usr_owner',
          isTestExempt: true,
          testExemptionReason: 'No automated tests',
          testExemptApprovedBy: 'usr_owner',
          isDeadlineExempt: true,
          deadlineExemptionReason: 'Policy exemption',
          deadlineExemptApprovedBy: 'usr_owner',
          extendedDeadline: '2026-12-31',
          deadlineExtensionReason: 'Slip',
          deadlineExtensionApprovedBy: 'usr_owner'
        },
        'usr_admin',
        db
      );

      expect(updated).toMatchObject({
        is_changeset_exempt: 1,
        changeset_exemption_reason: 'Design only',
        changeset_exempt_approved_by: 'usr_admin',
        is_test_exempt: 1,
        test_exemption_reason: 'No automated tests',
        test_exempt_approved_by: 'usr_admin',
        is_deadline_exempt: 1,
        deadline_exemption_reason: 'Policy exemption',
        deadline_exempt_approved_by: 'usr_admin',
        extended_deadline: '2026-12-31T16:00:00.000Z',
        deadline_extension_reason: 'Slip',
        deadline_extension_approved_by: 'usr_admin'
      });

      const acts = snapshotTable(db, 'activity_events').filter(
        (a) =>
          a.related_task_id === 'T6-B4-BACKLOG' &&
          ['changeset_exemption_changed', 'test_exemption_changed', 'deadline_exempted', 'deadline_extended'].includes(
            String(a.action)
          )
      );
      expect(acts.map((a) => a.action).sort()).toEqual([
        'changeset_exemption_changed',
        'deadline_exempted',
        'deadline_extended',
        'test_exemption_changed'
      ]);
      for (const act of acts) {
        expect(JSON.parse(String(act.metadata_json))).toHaveProperty('reason');
      }
    });

    it('requires a reason and rejects an invalid extended deadline', async () => {
      await expect(
        updateTask('T6-B4-BACKLOG', { isTestExempt: true }, 'usr_admin', db)
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        updateTask('T6-B4-BACKLOG', { extendedDeadline: '2026-12-31' }, 'usr_admin', db)
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        updateTask(
          'T6-B4-BACKLOG',
          { extendedDeadline: 'not-a-date', deadlineExtensionReason: 'Slip' },
          'usr_admin',
          db
        )
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('clears reason and approver when an exemption is disabled or the extension is cleared', async () => {
      await updateTask(
        'T6-B4-BACKLOG',
        { isChangesetExempt: true, changesetExemptionReason: 'Design only' },
        'usr_admin',
        db
      );
      const clearedExemption = await updateTask(
        'T6-B4-BACKLOG',
        { isChangesetExempt: false },
        'usr_admin',
        db
      );
      expect(clearedExemption).toMatchObject({
        is_changeset_exempt: 0,
        changeset_exemption_reason: null,
        changeset_exempt_approved_by: null
      });

      const clearedExtension = await updateTask(
        'T6-B4-BACKLOG',
        { extendedDeadline: null },
        'usr_admin',
        db
      );
      expect(clearedExtension).toMatchObject({
        extended_deadline: null,
        deadline_extension_reason: null,
        deadline_extension_approved_by: null
      });
    });
  });

  describe('optimistic concurrency', () => {
    it('rejects a stale expectedUpdatedAt with 409', async () => {
      const row = await getTaskRow('T6-B4-BACKLOG', db);
      await expect(
        updateTask('T6-B4-BACKLOG', { priority: 'P0' }, 'usr_mgr', db, '2000-01-01T00:00:00.000Z')
      ).rejects.toMatchObject({ statusCode: 409 });

      const after = await getTaskRow('T6-B4-BACKLOG', db);
      expect(after?.updated_at).toBe(row?.updated_at);
      expect(after?.priority).toBe('P2');
    });

    it('aborts the batch when a competing update wins, leaving no activity or reminders behind', async () => {
      const base = asDb(db);
      const activityBefore = snapshotTable(db, 'activity_events').length;
      const remindersBefore = snapshotTable(db, 'scheduled_reminders');
      let raced = false;

      const racingDb: Db = {
        ...delegateDb(base),
        async batch(statements: DbBatchStatement[]): Promise<DbRunResult[]> {
          if (!raced) {
            raced = true;
            db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(
              '2099-01-01T00:00:00.000Z',
              'T6-B4-BACKLOG'
            );
          }
          return base.batch(statements);
        }
      };

      await expect(
        updateTask('T6-B4-BACKLOG', { priority: 'P0', deadline: '2026-12-25' }, 'usr_mgr', racingDb)
      ).rejects.toMatchObject({ statusCode: 409 });

      expect(raced).toBe(true);
      expect(snapshotTable(db, 'activity_events').length).toBe(activityBefore);
      expect(snapshotTable(db, 'scheduled_reminders')).toEqual(remindersBefore);

      const row = await getTaskRow('T6-B4-BACKLOG', db);
      expect(row?.priority).toBe('P2');
      expect(row?.deadline).toBe('2026-11-20T18:00:00.000Z');
      expect(row?.reassignment_required).toBe(1);
      expect(row?.reassignment_reason).toBe('Owner overloaded');
    });

    it('strictly increases updated_at even within the same millisecond', async () => {
      const first = await updateTask('T6-B4-BACKLOG', { actualEffort: '1h' }, 'usr_mgr', db);
      const second = await updateTask('T6-B4-BACKLOG', { actualEffort: '2h' }, 'usr_mgr', db);

      expect(Date.parse(second.updated_at)).toBeGreaterThan(Date.parse(first.updated_at));
      expect(Date.parse(second.updated_at) - Date.parse(first.updated_at)).toBe(1);
    });
  });

  describe('task id allocation', () => {
    it('retries after a tasks.id collision and succeeds with the next id', async () => {
      const base = asDb(db);
      let injected = false;

      const racingDb: Db = {
        ...delegateDb(base),
        async batch(statements: DbBatchStatement[]): Promise<DbRunResult[]> {
          if (!injected) {
            injected = true;
            const collidingId = statements[0].params?.[0] as string;
            db.prepare(`
              INSERT INTO tasks (
                id, title, description, project_id, workspace_id, team_id,
                priority, status, creator_id, created_at, updated_at
              ) VALUES (?, 'Competing Insert', 'Won the race', 'terminal-6', 'ws_cindermarch', 'team_engine', 'P1', 'Backlog', 'usr_mgr', ?, ?)
            `).run(collidingId, FIXED_NOW_ISO, FIXED_NOW_ISO);
          }
          return base.batch(statements);
        }
      };

      const created = await createTask(
        {
          title: 'Collision Retry Task',
          description: 'Must regenerate the id after a unique violation',
          projectId: 'terminal-6',
          teamId: 'team_engine'
        },
        'usr_mgr',
        racingDb
      );

      expect(created.id).toBe('T6-ENG-002');
      const ids = db.prepare("SELECT id FROM tasks WHERE id LIKE 'T6-ENG-%' ORDER BY id ASC").all() as Array<{ id: string }>;
      expect(ids.map((r) => r.id)).toEqual(['T6-ENG-001', 'T6-ENG-002']);
    });
  });

  describe('parity', () => {
    it('produces identical results for raw DatabaseSync and asDb(raw)', async () => {
      async function runScenarios(dbArg: DatabaseSync | Db) {
        uuidCounter = 0;
        const created = await createTask(
          {
            title: 'Parity Task',
            description: 'Parity across raw and wrapped databases',
            projectId: 'terminal-6',
            teamId: 'team_engine',
            ownerId: 'usr_dev',
            deadline: '2026-12-05',
            acceptanceCriteria: ['Criterion one']
          },
          'usr_mgr',
          dbArg
        );
        const updated = await updateTask(
          created.id,
          { priority: 'P0', actualEffort: '2h' },
          'usr_mgr',
          dbArg
        );
        const statused = await updateTaskStatus(created.id, 'In Progress', 'usr_mgr', dbArg);
        const row = await getTaskRow(created.id, dbArg);
        return { created, updated, statused, row };
      }

      const raw1 = buildBatch4ParityFixture();
      const raw2 = buildBatch4ParityFixture();

      try {
        const outRaw = await runScenarios(raw1);
        const outWrapped = await runScenarios(asDb(raw2));
        expect(outWrapped).toEqual(outRaw);
      } finally {
        raw1.close();
        raw2.close();
      }
    });
  });
});
