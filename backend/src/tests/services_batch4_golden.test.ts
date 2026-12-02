import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';

let uuidCounter = 0;
vi.mock('uuid', () => ({
  v4: () => {
    uuidCounter += 1;
    return `${String(uuidCounter).padStart(8, '0')}-0000-4000-8000-000000000000`;
  },
}));

import {
  addAcceptanceCriterion,
  addComment,
  createTask,
  deleteTask,
  generateTaskId,
  getTaskById,
  getTaskRequests,
  getTaskRow,
  getTasks,
  requestDeadlineExtension,
  requestNewTask,
  toggleAcceptanceCriterion,
  updateTask,
  updateTaskStatus,
} from '../services/taskService.js';
import { asDb } from '../db/sqliteDb.js';
import {
  buildBatch4ParityFixture,
  FIXED_NOW,
  FIXED_NOW_ISO,
  snapshotTable,
} from './helpers/parity.js';

describe('Batch 4 taskService golden characterization', () => {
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

  describe('generateTaskId', () => {
    it('returns T6-ENG-001 on an empty tasks table', async () => {
      const emptyDb = new DatabaseSync(':memory:');
      emptyDb.exec('PRAGMA foreign_keys = ON;');
      runMigrations(emptyDb);
      try {
        expect(await generateTaskId(emptyDb)).toBe('T6-ENG-001');
      } finally {
        emptyDb.close();
      }
    });

    it('increments from existing T6-ENG tasks', async () => {
      db.prepare("DELETE FROM tasks WHERE id NOT LIKE 'T6-ENG-%'").run();
      db.prepare(`
        INSERT INTO tasks (id, title, description, project_id, priority, status, creator_id, created_at, updated_at)
        VALUES ('T6-ENG-007', 'Existing', 'Desc', 'terminal-6', 'P1', 'Backlog', 'usr_mgr', ?, ?)
      `).run(FIXED_NOW_ISO, FIXED_NOW_ISO);

      expect(await generateTaskId('terminal-6', db)).toBe('T6-ENG-008');
    });

    it('uses ECL-ENG prefix for eclipsed project', async () => {
      expect(await generateTaskId('eclipsed', db)).toBe('ECL-ENG-002');
    });

    it('returns the next number from the numeric maximum when a non-numeric ID exists', async () => {
      db.prepare(`
        INSERT INTO tasks (id, title, description, project_id, priority, status, creator_id, created_at, updated_at)
        VALUES ('T6-ENG-ABC', 'Non numeric', 'Desc', 'terminal-6', 'P1', 'Backlog', 'usr_mgr', ?, ?)
      `).run(FIXED_NOW_ISO, FIXED_NOW_ISO);

      expect(await generateTaskId('terminal-6', db)).toBe('T6-ENG-001');
    });

    it('increments numerically past 999', async () => {
      db.prepare("DELETE FROM tasks WHERE id NOT LIKE 'T6-ENG-%'").run();
      db.prepare(`
        INSERT INTO tasks (id, title, description, project_id, priority, status, creator_id, created_at, updated_at)
        VALUES ('T6-ENG-999', 'Existing max', 'Desc', 'terminal-6', 'P1', 'Backlog', 'usr_mgr', ?, ?)
      `).run(FIXED_NOW_ISO, FIXED_NOW_ISO);

      expect(await generateTaskId('terminal-6', db)).toBe('T6-ENG-1000');
    });
  });

  describe('getTaskRow', () => {
    it('returns the bare tasks row and null for a missing ID, running one query', async () => {
      const wrapped = asDb(db);
      const spy = vi.spyOn(wrapped, 'get');

      const row = await getTaskRow('T6-PASS', wrapped);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toBe('SELECT * FROM tasks WHERE id = ?');
      expect(spy.mock.calls[0][1]).toEqual(['T6-PASS']);
      expect(row).toMatchObject({ id: 'T6-PASS', title: 'Passing Task', project_id: 'terminal-6' });
      expect(row).not.toHaveProperty('acceptance_criteria');
      expect(row).not.toHaveProperty('team_name');

      spy.mockClear();
      expect(await getTaskRow('T6-DOES-NOT-EXIST', wrapped)).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('getTasks', () => {
    it('filters by status, ownerId, reviewerId, priority, projectId, workspaceId, teamId, category, and myTasksUserId', async () => {
      const byStatus = await getTasks({ workspaceId: 'ws_cindermarch', status: 'Blocked' }, db);
      expect(byStatus.map((t) => t.id)).toEqual(['T6-B4-BLOCKED']);

      const byOwner = await getTasks({ workspaceId: 'ws_cindermarch', ownerId: 'usr_designer' }, db);
      expect(byOwner.map((t) => t.id)).toEqual(['T6-B4-BLOCKED']);

      const byReviewer = await getTasks({ workspaceId: 'ws_cindermarch', reviewerId: 'usr_dev' }, db);
      expect(byReviewer.map((t) => t.id)).toEqual(['T6-FAIL-SELFREV']);

      const byPriority = await getTasks({ workspaceId: 'ws_cindermarch', priority: 'P0' }, db);
      expect(byPriority.map((t) => t.id)).toEqual(['T6-B4-OVERDUE-EXT', 'T6-PASS']);

      const byProject = await getTasks({ workspaceId: 'ws_cindermarch', projectId: 'eclipsed' }, db);
      expect(byProject.map((t) => t.id)).toEqual(['ECL-ENG-001', 'T6-B4-BLOCKED']);

      const byTeamId = await getTasks({ workspaceId: 'ws_cindermarch', teamId: 'team_story' }, db);
      expect(byTeamId.map((t) => t.id)).toEqual(['ECL-ENG-001', 'T6-B4-BLOCKED']);

      const byTeamSlug = await getTasks({ workspaceId: 'ws_cindermarch', teamId: 'story' }, db);
      expect(byTeamSlug.map((t) => t.id)).toEqual(['ECL-ENG-001', 'T6-B4-BLOCKED']);

      const byCategory = await getTasks({ workspaceId: 'ws_cindermarch', category: 'Audio' }, db);
      expect(byCategory.map((t) => t.id)).toEqual(['T6-B4-BACKLOG']);

      const byMyTasks = await getTasks({ workspaceId: 'ws_cindermarch', myTasksUserId: 'usr_designer' }, db);
      expect(byMyTasks.map((t) => t.id)).toEqual(['T6-B4-BLOCKED']);

      const otherWs = await getTasks({ workspaceId: 'ws_other' }, db);
      expect(otherWs.map((t) => t.id)).toEqual(['T6-OTHER-WS']);
    });

    it('supports search and tag filter', async () => {
      const searched = await getTasks({ workspaceId: 'ws_cindermarch', search: 'FMOD' }, db);
      expect(searched.map((t) => t.id)).toEqual(['T6-B4-BACKLOG']);

      const withTag = await getTasks({ workspaceId: 'ws_cindermarch', tag: 'audio' } as any, db);
      expect(withTag.map((t) => t.id)).toEqual(['T6-B4-BACKLOG']);
    });

    it('honors extended_deadline for overdueOnly', async () => {
      const overdue = await getTasks({ workspaceId: 'ws_cindermarch', overdueOnly: true }, db);
      // T6-B4-BACKLOG has past deadline but future extended_deadline -> excluded
      // T6-B4-OVERDUE-EXT has future deadline but past extended_deadline -> included
      expect(overdue.map((t) => t.id)).toEqual(['T6-B4-OVERDUE-EXT']);
    });

    it('sorts by priority, deadline, updated_at, and created_at', async () => {
      const prioAsc = await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'priority', sortOrder: 'ASC' }, db);
      expect(prioAsc.slice(0, 2).map((t) => t.priority)).toEqual(['P0', 'P0']);

      const updatedDesc = await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'updated_at', sortOrder: 'DESC' }, db);
      expect(updatedDesc.slice(0, 5).map((t) => t.id)).toEqual([
        'T6-DEL-OK',
        'ECL-ENG-001',
        'T6-B4-BLOCKED',
        'T6-B4-OVERDUE-EXT',
        'T6-B4-BACKLOG',
      ]);

      const createdAsc = await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'created_at', sortOrder: 'ASC' }, db);
      expect(createdAsc.length).toBe(19);

      const deadlineDesc = await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'deadline', sortOrder: 'DESC' }, db);
      expect(deadlineDesc[0].id).toBe('T6-DEL-OK');
    });

    it('sorts by effective deadline with nulls last in both directions and breaks ties by id', async () => {
      db.prepare('DELETE FROM tasks').run();
      db.prepare(`
        INSERT INTO tasks (id, title, description, project_id, workspace_id, priority, status, deadline, extended_deadline, creator_id, created_at, updated_at)
        VALUES
          ('T6-TIE-B', 'Tie B', 'Desc', 'terminal-6', 'ws_cindermarch', 'P1', 'Backlog', '2026-12-05T12:00:00.000Z', NULL, 'usr_mgr', ?, ?),
          ('T6-TIE-A', 'Tie A', 'Desc', 'terminal-6', 'ws_cindermarch', 'P1', 'Backlog', '2026-12-05T12:00:00.000Z', NULL, 'usr_mgr', ?, ?),
          ('T6-EXT', 'Extended', 'Desc', 'terminal-6', 'ws_cindermarch', 'P1', 'Backlog', '2026-12-01T12:00:00.000Z', '2026-12-09T12:00:00.000Z', 'usr_mgr', ?, ?),
          ('T6-NULL-B', 'Null B', 'Desc', 'terminal-6', 'ws_cindermarch', 'P1', 'Backlog', NULL, NULL, 'usr_mgr', ?, ?),
          ('T6-NULL-A', 'Null A', 'Desc', 'terminal-6', 'ws_cindermarch', 'P1', 'Backlog', NULL, NULL, 'usr_mgr', ?, ?)
      `).run(FIXED_NOW_ISO, FIXED_NOW_ISO, FIXED_NOW_ISO, FIXED_NOW_ISO, FIXED_NOW_ISO, FIXED_NOW_ISO, FIXED_NOW_ISO, FIXED_NOW_ISO, FIXED_NOW_ISO, FIXED_NOW_ISO);

      const asc = await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'deadline', sortOrder: 'ASC' }, db);
      expect(asc.map((t) => t.id)).toEqual(['T6-TIE-A', 'T6-TIE-B', 'T6-EXT', 'T6-NULL-A', 'T6-NULL-B']);

      const desc = await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'deadline', sortOrder: 'DESC' }, db);
      expect(desc.map((t) => t.id)).toEqual(['T6-EXT', 'T6-TIE-A', 'T6-TIE-B', 'T6-NULL-A', 'T6-NULL-B']);
    });
  });

  describe('getTaskById', () => {
    it('returns full task shape with nested relations and gate status', async () => {
      const task = await getTaskById('T6-PASS', db);
      expect(task).toMatchObject({
        id: 'T6-PASS',
        title: 'Passing Task',
        project_id: 'terminal-6',
        workspace_id: 'ws_cindermarch',
        team_id: 'team_engine',
        team_name: 'Engine',
        team_slug: 'engine',
        owner_id: 'usr_dev',
        owner_name: 'Developer User',
        reviewer_id: 'usr_rev',
        reviewer_name: 'Reviewer User',
        creator_name: 'Team Manager',
        priority: 'P0',
        status: 'Ready to Integrate',
      });
      expect(task.acceptance_criteria).toHaveLength(1);
      expect(task.changesets).toHaveLength(1);
      expect(task.reviews).toHaveLength(1);
      expect(task.evidence).toHaveLength(1);
      expect(task.test_reports).toHaveLength(7);
      expect(task.comments).toHaveLength(1);
      expect(task.dependencies).toHaveLength(1);
      expect(task.blocks).toEqual([]);
      expect(task.completion_gate_status.passed).toBe(true);
    });

    it('returns null for a missing task', async () => {
      const missing = await getTaskById('T6-DOES-NOT-EXIST', db);
      expect(missing).toBeNull();
    });
  });

  describe('createTask', () => {
    it('creates a task with criteria, schedules reminders for deadline, and notifies assignee', async () => {
      const beforeNotifs = snapshotTable(db, 'notifications').length;
      const beforeReminders = snapshotTable(db, 'scheduled_reminders').length;

      const created = await createTask(
        {
          title: 'New Shader Task',
          description: 'Implement fog shader pass',
          projectId: 'terminal-6',
          workspaceId: 'ws_cindermarch',
          teamId: 'team_engine',
          ownerId: 'usr_dev',
          reviewerId: 'usr_rev',
          priority: 'P0',
          status: 'In Progress',
          deadline: '2026-12-05',
          tags: ['graphics', 'shader'],
          acceptanceCriteria: ['Compiles cleanly', 'Runs under 2ms'],
        },
        'usr_mgr',
        db
      );

      expect(created.id).toBe('T6-ENG-001');
      expect(created.status).toBe('In Progress');
      expect(created.deadline).toBe('2026-12-05T16:00:00.000Z');
      expect(created.acceptance_criteria).toHaveLength(2);

      const reminders = snapshotTable(db, 'scheduled_reminders').filter((r) => r.task_id === created.id);
      expect(reminders.length).toBeGreaterThan(0);
      expect(snapshotTable(db, 'scheduled_reminders').length).toBeGreaterThan(beforeReminders);

      const notifs = snapshotTable(db, 'notifications').filter((n) => n.related_task_id === created.id);
      expect(notifs).toHaveLength(1);
      expect(notifs[0]).toMatchObject({
        user_id: 'usr_dev',
        type: 'task_assigned',
        title: 'New Task Assigned',
      });
      expect(snapshotTable(db, 'notifications').length).toBe(beforeNotifs + 1);

      const acts = snapshotTable(db, 'activity_events').filter((a) => a.related_task_id === created.id);
      expect(acts.map((a) => a.action)).toEqual(['task_created']);
    });

    it('rejects bad status (400) and bad deadline (400)', async () => {
      await expect(
        createTask(
          {
            title: 'Bad Status',
            description: 'Cannot start verified',
            projectId: 'terminal-6',
            workspaceId: 'ws_cindermarch',
            teamId: 'team_engine',
            status: 'Verified Complete',
          },
          'usr_mgr',
          db
        )
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        createTask(
          {
            title: 'Bad Deadline',
            description: 'Invalid date input',
            projectId: 'terminal-6',
            workspaceId: 'ws_cindermarch',
            teamId: 'team_engine',
            deadline: '2026-02-31',
          },
          'usr_mgr',
          db
        )
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('denies developer (403) and manager outside their team (403)', async () => {
      await expect(
        createTask(
          {
            title: 'Dev Attempt',
            description: 'Should fail',
            projectId: 'terminal-6',
            workspaceId: 'ws_cindermarch',
            teamId: 'team_engine',
          },
          'usr_dev',
          db
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      await expect(
        createTask(
          {
            title: 'Out of Scope Manager',
            description: 'Should fail for team_story',
            projectId: 'eclipsed',
            workspaceId: 'ws_cindermarch',
            teamId: 'team_story',
          },
          'usr_mgr',
          db
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('denies a team manager creating a task with no teamId (403)', async () => {
      await expect(
        createTask(
          {
            title: 'Teamless Manager Task',
            description: 'Team managers must pick a managed team.',
            projectId: 'terminal-6',
            workspaceId: 'ws_cindermarch',
          },
          'usr_mgr',
          db
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  describe('updateTask', () => {
    it('records priority activity, reschedules reminders on deadline change, notifies new owner, and clears reassignment_required', async () => {
      const updated = await updateTask(
        'T6-B4-BACKLOG',
        {
          priority: 'P0',
          deadline: '2026-12-20',
          ownerId: 'usr_designer',
        },
        'usr_mgr',
        db
      );

      expect(updated.priority).toBe('P0');
      expect(updated.deadline).toBe('2026-12-20T16:00:00.000Z');
      expect(updated.owner_id).toBe('usr_designer');
      expect(updated.reassignment_required).toBe(0);
      expect(updated.reassignment_reason).toBeNull();

      const acts = snapshotTable(db, 'activity_events')
        .filter((a) => a.related_task_id === 'T6-B4-BACKLOG')
        .map((a) => a.action);
      expect(acts).toEqual(['priority_changed', 'deadline_changed', 'task_assigned']);

      const notifs = snapshotTable(db, 'notifications').filter((n) => n.related_task_id === 'T6-B4-BACKLOG');
      expect(notifs).toHaveLength(1);
      expect(notifs[0]).toMatchObject({
        user_id: 'usr_designer',
        type: 'task_assigned',
        title: 'Task Assigned to You',
      });

      const reminders = snapshotTable(db, 'scheduled_reminders').filter(
        (r) => r.task_id === 'T6-B4-BACKLOG' && r.status === 'pending'
      );
      expect(reminders.length).toBeGreaterThan(0);
    });

    it('requires documented reason for exemptions and enforces developer restricted fields', async () => {
      await expect(
        updateTask('T6-B4-BACKLOG', { isChangesetExempt: true }, 'usr_admin', db)
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        updateTask('T6-B4-BACKLOG', { title: 'Dev Rename Attempt' }, 'usr_dev', db)
      ).rejects.toMatchObject({ statusCode: 403 });

      const devAllowed = await updateTask('T6-B4-BACKLOG', { actualEffort: '3h' }, 'usr_dev', db);
      expect(devAllowed.actual_effort).toBe('3h');
    });

    it('rejects a team manager changing a deadline exemption (403) and writes nothing', async () => {
      await expect(
        updateTask(
          'T6-B4-BACKLOG',
          { isDeadlineExempt: true, deadlineExemptionReason: 'Manager cannot exempt' },
          'usr_mgr',
          db
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      const row = await getTaskRow('T6-B4-BACKLOG', db);
      expect(row?.is_deadline_exempt).toBe(0);
      expect(row?.deadline_exemption_reason).toBeNull();
    });

    it('rejects a concurrent update with a stale expectedUpdatedAt and keeps a single write', async () => {
      const before = await getTaskRow('T6-B4-BACKLOG', db);
      const first = await updateTask('T6-B4-BACKLOG', { priority: 'P0' }, 'usr_mgr', db, before!.updated_at);
      expect(first.priority).toBe('P0');

      await expect(
        updateTask('T6-B4-BACKLOG', { priority: 'P2' }, 'usr_mgr', db, before!.updated_at)
      ).rejects.toMatchObject({ statusCode: 409 });

      const row = await getTaskRow('T6-B4-BACKLOG', db);
      expect(row?.priority).toBe('P0');
      const priorityActs = snapshotTable(db, 'activity_events').filter(
        (a) => a.related_task_id === 'T6-B4-BACKLOG' && a.action === 'priority_changed'
      );
      expect(priorityActs).toHaveLength(1);
    });
  });

  describe('updateTaskStatus', () => {
    it('enforces developer transition rules and blocks Verified Complete on 0-of-4 gates with 422 + gateStatus', async () => {
      await expect(
        updateTaskStatus('T6-B4-BACKLOG', 'Verified Complete', 'usr_dev', db)
      ).rejects.toMatchObject({ statusCode: 403 });

      const inProg = await updateTaskStatus('T6-B4-BACKLOG', 'In Progress', 'usr_dev', db);
      expect(inProg.status).toBe('In Progress');

      const gateErr = await updateTaskStatus('T6-FAIL-TAC', 'Verified Complete', 'usr_admin', db).catch((e) => e);
      expect(gateErr.statusCode).toBe(422);
      expect(gateErr.gateStatus.passed).toBe(false);
    });

    it('completing sets completed_at, cancels reminders, notifies creator, and reopening clears completed_at', async () => {
      const completed = await updateTaskStatus('T6-PASS', 'Verified Complete', 'usr_admin', db);
      expect(completed.status).toBe('Verified Complete');
      expect(completed.completed_at).toBe(FIXED_NOW_ISO);

      const pendingAfter = snapshotTable(db, 'scheduled_reminders').filter(
        (r) => r.task_id === 'T6-PASS' && r.status === 'pending'
      );
      expect(pendingAfter).toHaveLength(0);

      const completedNotif = snapshotTable(db, 'notifications').find(
        (n) => n.related_task_id === 'T6-PASS' && n.type === 'task_completed'
      );
      expect(completedNotif).toMatchObject({
        user_id: 'usr_mgr',
        type: 'task_completed',
      });

      const reopened = await updateTaskStatus('T6-PASS', 'In Progress', 'usr_admin', db);
      expect(reopened.status).toBe('In Progress');
      expect(reopened.completed_at).toBeNull();

      const reopenAct = snapshotTable(db, 'activity_events').find(
        (a) => a.related_task_id === 'T6-PASS' && a.action === 'task_reopened'
      );
      expect(reopenAct).toBeDefined();
    });

    it('denies a team manager changing the status of another team task (403)', async () => {
      await expect(
        updateTaskStatus('T6-B4-BLOCKED', 'In Progress', 'usr_mgr', db)
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  describe('addAcceptanceCriterion', () => {
    it('adds a criterion when called by an authorized manager', async () => {
      const crit = await addAcceptanceCriterion('T6-B4-BACKLOG', 'Verify audio ducking', 'usr_mgr', db);
      expect(crit).toEqual({
        id: 'tac_00000001',
        task_id: 'T6-B4-BACKLOG',
        title: 'Verify audio ducking',
        is_satisfied: 0,
        created_at: FIXED_NOW_ISO,
      });
    });
  });

  describe('toggleAcceptanceCriterion', () => {
    it('allows owner, reviewer, and scoped manager; denies outsider (403) and wrong expectedTaskId (404)', async () => {
      const byOwner = await toggleAcceptanceCriterion('tac_del_1', true, 'usr_dev', db, 'T6-DEL-OK');
      expect(byOwner.is_satisfied).toBe(1);

      const byReviewer = await toggleAcceptanceCriterion('tac_del_1', false, 'usr_rev', db, 'T6-DEL-OK');
      expect(byReviewer.is_satisfied).toBe(0);

      const byMgr = await toggleAcceptanceCriterion('tac_del_1', true, 'usr_mgr', db, 'T6-DEL-OK');
      expect(byMgr.is_satisfied).toBe(1);

      await expect(
        toggleAcceptanceCriterion('tac_del_1', false, 'usr_designer', db, 'T6-DEL-OK')
      ).rejects.toMatchObject({ statusCode: 403 });

      await expect(
        toggleAcceptanceCriterion('tac_del_1', false, 'usr_admin', db, 'T6-PASS')
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe('addComment', () => {
    it('inserts comment, logs activity, and notifies task owner when commented by someone else', async () => {
      const comment = await addComment('T6-B4-BACKLOG', 'usr_rev', 'Looks ready for pass', db);
      expect(comment).toMatchObject({
        id: 'comm_00000001',
        task_id: 'T6-B4-BACKLOG',
        user_id: 'usr_rev',
        content: 'Looks ready for pass',
        user_name: 'Reviewer User',
        user_username: 'rev',
      });

      const notif = snapshotTable(db, 'notifications').find(
        (n) => n.related_task_id === 'T6-B4-BACKLOG' && n.type === 'comment_added'
      );
      expect(notif).toMatchObject({
        user_id: 'usr_dev',
        type: 'comment_added',
      });
    });
  });

  describe('requestDeadlineExtension', () => {
    it('posts formatted comment, records activity, and notifies task creator', async () => {
      const res = await requestDeadlineExtension(
        'T6-B4-BACKLOG',
        'usr_dev',
        '2026-12-22T16:00:00.000Z',
        'Need extra time for profiling',
        db
      );
      expect(res).toEqual({
        success: true,
        message: 'Deadline extension request submitted to team leadership for review.',
      });

      const act = snapshotTable(db, 'activity_events').find(
        (a) => a.related_task_id === 'T6-B4-BACKLOG' && a.action === 'deadline_extension_requested'
      );
      expect(act).toBeDefined();

      const notif = snapshotTable(db, 'notifications').find(
        (n) => n.related_task_id === 'T6-B4-BACKLOG' && n.type === 'deadline_warning'
      );
      expect(notif).toMatchObject({
        user_id: 'usr_mgr',
        type: 'deadline_warning',
      });
    });
  });

  describe('deleteTask', () => {
    it('deletes a task that only has comments, criteria, dependencies, and changesets', async () => {
      const res = await deleteTask('T6-DEL-OK', 'usr_mgr', db);
      expect(res).toEqual({ success: true });

      expect(await getTaskById('T6-DEL-OK', db)).toBeNull();
      expect(snapshotTable(db, 'task_comments').filter((r) => r.task_id === 'T6-DEL-OK')).toEqual([]);
      expect(snapshotTable(db, 'task_acceptance_criteria').filter((r) => r.task_id === 'T6-DEL-OK')).toEqual([]);
      expect(snapshotTable(db, 'task_dependencies').filter((r) => r.task_id === 'T6-DEL-OK')).toEqual([]);
      expect(snapshotTable(db, 'task_changesets').filter((r) => r.task_id === 'T6-DEL-OK')).toEqual([]);
      expect(
        snapshotTable(db, 'scheduled_reminders').filter((r) => r.task_id === 'T6-DEL-OK' && r.status === 'pending')
      ).toEqual([]);
    });

    it.todo('deleteTask on a task with evidence, reviews, or strikes should cleanly cascade or unlink without FK errors or orphaned rows');
  });

  describe('requestNewTask & getTaskRequests', () => {
    it('persists a new task request atomically with activity and lists workspace-scoped requests', async () => {
      const created = await requestNewTask(
        'usr_dev',
        {
          title: 'Memory Leak Investigation',
          description: 'Investigate audio bank leak on level reload',
          teamId: 'team_engine',
          projectId: 'terminal-6',
          reason: 'OOM on Xbox',
          priority: 'P0',
        },
        db
      );

      expect(created.success).toBe(true);
      expect(created.request).toMatchObject({
        id: `treq_${FIXED_NOW.getTime()}_00000001`,
        workspace_id: 'ws_cindermarch',
        project_id: 'terminal-6',
        team_id: 'team_engine',
        requester_id: 'usr_dev',
        title: 'Memory Leak Investigation',
        priority: 'P0',
        status: 'pending',
      });

      const list = await getTaskRequests('ws_cindermarch', db);
      expect(list.map((r) => r.id)).toEqual([
        `treq_${FIXED_NOW.getTime()}_00000001`,
        'treq_seed_2',
        'treq_seed_1',
      ]);
      expect(list.every((r) => r.workspace_id === 'ws_cindermarch')).toBe(true);
    });
  });
});
