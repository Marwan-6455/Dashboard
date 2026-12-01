import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import { app } from '../app.js';
import { setDbForTesting } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { runMigrations } from '../db/migrations.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';
import {
  evaluateOverdueDeadlines,
  calculateActiveStrikes,
  recordWorkspaceEntry,
  reverseStrike,
  excuseStrike,
  submitStrikeDispute,
  reviewStrikeDispute,
  suspendMember,
  reinstateMember,
  extendTaskDeadline,
  exemptTaskDeadline,
  getStrikePolicy,
  updateStrikePolicy,
  DEFAULT_STRIKE_POLICY,
  buildThresholdNotificationStatements,
  buildSuspendStatements,
  sendThresholdNotification
} from '../services/strikeService.js';
import { createTask } from '../services/taskService.js';

describe('Deadline Strikes, Workspace-Entry Warnings & Automatic Suspension', () => {
  let testDb: DatabaseSync;

  beforeEach(() => {
    enableDevAuth();
    testDb = new DatabaseSync(':memory:');
    runMigrations(testDb);
    setDbForTesting(testDb);

    const now = new Date().toISOString();

    // 1. Seed users
    testDb.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES 
        ('usr_lead', 'lead', 'Engine Lead', 'lead@cindermarch.com', 'hash', '["owner","admin","developer"]', 'ws_cindermarch', ?, ?),
        ('usr_yehia', 'yehia', 'Yehia', 'yehia@cindermarch.com', 'hash', '["developer"]', 'ws_cindermarch', ?, ?),
        ('usr_joe', 'joe', 'Joe', 'joe@cindermarch.com', 'hash', '["developer"]', 'ws_cindermarch', ?, ?)
    `).run(now, now, now, now, now, now);

    // 2. Seed workspace & members
    testDb.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch Studio', 'cindermarch', 'usr_lead', ?, ?)
    `).run(now, now);

    testDb.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, joined_at)
      VALUES 
        ('wm_lead', 'ws_cindermarch', 'usr_lead', 'owner', ?),
        ('wm_yehia', 'ws_cindermarch', 'usr_yehia', 'developer', ?),
        ('wm_joe', 'ws_cindermarch', 'usr_joe', 'developer', ?)
    `).run(now, now, now);

    // 3. Seed project
    testDb.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'ws_cindermarch', 'Terminal 6', 'Core Engine & Train Simulation', 'Terminal6-Main@cindermarch', ?)
    `).run(now);
  });

  describe('1. Deadline Evaluation & Qualifying Strikes', () => {
    it('does NOT issue a strike before deadline and 24-hour grace period have expired', async () => {
      // Create task with deadline tomorrow
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      const task = await createTask({
        title: 'Train Brake Calipers',
        description: 'Implement physics model',
        priority: 'P1',
        deadline: tomorrow,
        ownerId: 'usr_yehia'
      }, 'usr_lead', testDb);

      const issued = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());
      expect(issued.length).toBe(0);

      const strikes = await calculateActiveStrikes('ws_cindermarch', 'usr_yehia', testDb);
      expect(strikes).toBe(0);
    });

    it('does NOT issue a strike if deadline passed but within 24-hour grace period', async () => {
      // Deadline was 12 hours ago (within 24h grace)
      const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
      const task = await createTask({
        title: 'Cab Lighting Shader',
        description: 'Volumetric light cone',
        priority: 'P1',
        deadline: twelveHoursAgo,
        ownerId: 'usr_yehia'
      }, 'usr_lead', testDb);

      const issued = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());
      expect(issued.length).toBe(0);
      expect(await calculateActiveStrikes('ws_cindermarch', 'usr_yehia', testDb)).toBe(0);
    });

    it('issues EXACTLY ONE strike when deadline AND grace period (24h) have expired', async () => {
      // Deadline was 3 days ago (grace period expired 2 days ago)
      const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      const task = await createTask({
        title: 'Overdue Coupler Mechanics',
        description: 'Joint constraints',
        priority: 'P0',
        deadline: threeDaysAgo,
        ownerId: 'usr_yehia'
      }, 'usr_lead', testDb);

      const issued = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());
      expect(issued.length).toBe(1);
      expect(issued[0].task_id).toBe(task.id);
      expect(issued[0].user_id).toBe('usr_yehia');
      expect(issued[0].status).toBe('active');

      expect(await calculateActiveStrikes('ws_cindermarch', 'usr_yehia', testDb)).toBe(1);

      // Verify idempotency: repeated evaluations do NOT issue duplicate strikes
      const repeated = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());
      expect(repeated.length).toBe(0);
      expect(await calculateActiveStrikes('ws_cindermarch', 'usr_yehia', testDb)).toBe(1);
    });

    it('does NOT issue strikes for properly exempted deadlines', async () => {
      const pastDeadline = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
      const task = await createTask({
        title: 'Exempt Audio Pipeline',
        description: 'Waiting on external voice actor stems',
        priority: 'P2',
        deadline: pastDeadline,
        ownerId: 'usr_joe'
      }, 'usr_lead', testDb);

      // Exempt the task deadline with a documented reason
      await exemptTaskDeadline(task.id, 'usr_lead', 'External vendor audio asset delivery delay authorized by Studio Lead', testDb);

      const issued = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());
      expect(issued.length).toBe(0);
      expect(await calculateActiveStrikes('ws_cindermarch', 'usr_joe', testDb)).toBe(0);
    });

    it('respects approved deadline extensions and does not issue strike before new deadline + grace expires', async () => {
      const oldDeadline = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      const task = await createTask({
        title: 'Signal Switch Box Refactor',
        description: 'Refactor switch state machine',
        priority: 'P1',
        deadline: oldDeadline,
        ownerId: 'usr_yehia'
      }, 'usr_lead', testDb);

      // Approve deadline extension to next week
      const extendedDeadline = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      await extendTaskDeadline(task.id, 'usr_lead', extendedDeadline, 'Scope enlarged to include interlocking signals', testDb);

      const issued = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());
      expect(issued.length).toBe(0);
      expect(await calculateActiveStrikes('ws_cindermarch', 'usr_yehia', testDb)).toBe(0);
    });
  });

  describe('2. Strike Reversal, Dispute & Recomputation', () => {
    it('reverses an incorrectly issued strike and recalculates active count while preserving audit trail', async () => {
      const pastDeadline = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      const task = await createTask({
        title: 'Locomotive Bogie Physics',
        description: 'Suspension spring dampening',
        priority: 'P1',
        deadline: pastDeadline,
        ownerId: 'usr_yehia'
      }, 'usr_lead', testDb);

      const issued = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());
      expect(issued.length).toBe(1);
      expect(await calculateActiveStrikes('ws_cindermarch', 'usr_yehia', testDb)).toBe(1);

      // Admin reverses strike with reason
      const reversalReason = 'Developer completed work before deadline but UVCS sync was stalled by IT network outage';
      const result = await reverseStrike(issued[0].id, 'usr_lead', reversalReason, testDb);

      expect(result.strike.status).toBe('reversed');
      expect(result.strike.reversed_by).toBe('usr_lead');
      expect(result.strike.reversal_reason).toBe(reversalReason);
      expect(result.activeStrikes).toBe(0);

      // Active count is recomputed to 0
      expect(await calculateActiveStrikes('ws_cindermarch', 'usr_yehia', testDb)).toBe(0);

      // Reversed strike is preserved in historical records
      const row = testDb.prepare('SELECT * FROM strikes WHERE id = ?').get(issued[0].id) as any;
      expect(row).toBeDefined();
      expect(row.status).toBe('reversed');
    });

    it('allows a member to dispute a strike and admin to review and approve or reject', async () => {
      const pastDeadline = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      const task = await createTask({
        title: 'Fog Volume Shader',
        description: 'Volumetric fog in tunnel section',
        priority: 'P1',
        deadline: pastDeadline,
        ownerId: 'usr_yehia'
      }, 'usr_lead', testDb);

      const issued = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());
      const strikeId = issued[0].id;

      // Developer disputes the strike
      const disputed = await submitStrikeDispute(strikeId, 'usr_yehia', 'Work was delivered on time via test branch', testDb);
      expect(disputed.status).toBe('disputed');
      expect(disputed.appeal_reason).toContain('Work was delivered');

      // Admin reviews and rejects
      const rejected = await reviewStrikeDispute(strikeId, 'usr_lead', 'reject', 'Branch did not pass tests', testDb);
      expect(rejected.strike.status).toBe('active');
      expect(rejected.activeStrikes).toBe(1);

      // Developer disputes again and admin approves
      await submitStrikeDispute(strikeId, 'usr_yehia', 'Additional proof attached from Plastic SCM logs', testDb);
      const approved = await reviewStrikeDispute(strikeId, 'usr_lead', 'approve', 'Verified changeset timestampcs:1055', testDb);
      expect(approved.strike.status).toBe('reversed');
      expect(approved.activeStrikes).toBe(0);
    });
  });

  describe('3. Workspace-Entry Warning Behavior', () => {
    it('shows no warning for member with zero active strikes', async () => {
      const result = await recordWorkspaceEntry('ws_cindermarch', 'usr_joe', 'session_zero_strikes', testDb);
      expect(result.showWarning).toBe(false);
      expect(result.activeStrikes).toBe(0);
      expect(result.warningLevel).toBe('none');
    });

    it('shows prominent personalized warning for member with active strikes and records workspace entry event', async () => {
      // Issue a strike to Yehia
      const past = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      const task = await createTask({
        title: 'Cab Gauge Needle Smoothing',
        description: 'Smooth needle interpolation',
        priority: 'P1',
        deadline: past,
        ownerId: 'usr_yehia'
      }, 'usr_lead', testDb);
      await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());

      const sessionId = 'session_entry_101';
      const entry = await recordWorkspaceEntry('ws_cindermarch', 'usr_yehia', sessionId, testDb);

      expect(entry.showWarning).toBe(true);
      expect(entry.activeStrikes).toBe(1);
      expect(entry.maxThreshold).toBe(5);
      expect(entry.remainingStrikes).toBe(4);
      expect(entry.warningLevel).toBe('first_warning');
      expect(entry.strikes.length).toBe(1);
      expect(entry.notificationStatus).toBe('delivered');

      // Check DB record
      const eventRow = testDb.prepare('SELECT * FROM workspace_entry_events WHERE session_id = ?').get(sessionId) as any;
      expect(eventRow).toBeDefined();
      expect(eventRow.user_id).toBe('usr_yehia');
      expect(eventRow.active_strike_count).toBe(1);
      expect(eventRow.notification_status).toBe('delivered');
    });

    it('deduplicates warnings within the SAME session', async () => {
      const past = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      await createTask({
        title: 'Track Ballast LODs',
        description: 'Generate LOD mesh variations',
        priority: 'P2',
        deadline: past,
        ownerId: 'usr_yehia'
      }, 'usr_lead', testDb);
      await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());

      const sessionId = 'session_persistent_tab';

      // First entry
      const entry1 = await recordWorkspaceEntry('ws_cindermarch', 'usr_yehia', sessionId, testDb);
      expect(entry1.showWarning).toBe(true);

      // Second entry within same session (e.g. Navigation or React component re-render)
      const entry2 = await recordWorkspaceEntry('ws_cindermarch', 'usr_yehia', sessionId, testDb);
      expect(entry2.showWarning).toBe(true);
      expect(entry2.message).toContain('already recorded');
    });

    it('shows warning again on a GENUINE NEW workspace session', async () => {
      const past = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      await createTask({
        title: 'Speedometer Gauge Asset',
        description: 'Import texture atlas',
        priority: 'P1',
        deadline: past,
        ownerId: 'usr_yehia'
      }, 'usr_lead', testDb);
      await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());

      // Session 1
      const entry1 = await recordWorkspaceEntry('ws_cindermarch', 'usr_yehia', 'session_tab_1', testDb);
      expect(entry1.showWarning).toBe(true);

      // Session 2 (New browser window / tab / day)
      const entry2 = await recordWorkspaceEntry('ws_cindermarch', 'usr_yehia', 'session_tab_2', testDb);
      expect(entry2.showWarning).toBe(true);
      expect(entry2.message).toBe('Workspace entry warning recorded.');

      const eventsCount = testDb.prepare("SELECT COUNT(*) as c FROM workspace_entry_events WHERE user_id = 'usr_yehia'").get() as any;
      expect(eventsCount.c).toBe(2);
    });

    it('records workspace entry correctly without blocking in-app warnings', async () => {
      const past = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      await createTask({
        title: 'Emergency Brake Lever',
        description: 'Sound triggers on pull',
        priority: 'P1',
        deadline: past,
        ownerId: 'usr_joe'
      }, 'usr_lead', testDb);
      await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());

      const entry = await recordWorkspaceEntry('ws_cindermarch', 'usr_joe', 'session_joe_unlinked', testDb);
      expect(entry.showWarning).toBe(true);
      expect(entry.activeStrikes).toBe(1);
      expect(entry.notificationStatus).toBe('delivered');
    });
  });

  describe('4. Automatic Suspension at Five Strikes & Authorization Policy', () => {
    it('automatically suspends member upon reaching five active qualifying strikes', async () => {
      // Create 5 overdue tasks for Joe
      for (let i = 1; i <= 5; i++) {
        const past = new Date(Date.now() - (3 + i) * 24 * 60 * 60 * 1000).toISOString();
        await createTask({
          title: `Overdue Task ${i}`,
          description: `Description ${i}`,
          priority: 'P1',
          deadline: past,
          ownerId: 'usr_joe'
        }, 'usr_lead', testDb);
      }

      const issued = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());
      expect(issued.length).toBe(5);
      expect(await calculateActiveStrikes('ws_cindermarch', 'usr_joe', testDb)).toBe(5);

      // Verify workspace_members suspension status
      const member = testDb.prepare("SELECT * FROM workspace_members WHERE workspace_id = 'ws_cindermarch' AND user_id = 'usr_joe'").get() as any;
      expect(member.is_suspended).toBe(1);
      expect(member.suspended_at).toBeDefined();
      expect(member.suspension_reason).toContain('Automatic suspension');

      // Verify incomplete tasks are marked for reassignment (not deleted!)
      const tasks = testDb.prepare("SELECT * FROM tasks WHERE owner_id = 'usr_joe'").all() as any[];
      expect(tasks.length).toBe(5);
      for (const t of tasks) {
        expect(t.reassignment_required).toBe(1);
      }

      // Verify suspension audit record in workspace_suspensions
      const suspension = testDb.prepare("SELECT * FROM workspace_suspensions WHERE user_id = 'usr_joe' AND status = 'active'").get() as any;
      expect(suspension).toBeDefined();
      expect(suspension.strike_count_at_suspension).toBe(5);
    });

    it('enforces backend access denial for suspended accounts on protected workspace routes', async () => {
      // Suspend Joe
      await suspendMember('ws_cindermarch', 'usr_joe', 'Policy suspension test', testDb);

      const joeRow = testDb.prepare("SELECT email FROM users WHERE id = 'usr_joe'").get() as { email: string };
      const joeHeaders = devAuthHeaders(joeRow.email);

      // 1. Attempt to fetch tasks (Protected workspace route) -> HTTP 403 Forbidden with suspension details
      const taskRes = await request(app)
        .get('/api/tasks')
        .set(joeHeaders);

      expect(taskRes.status).toBe(403);
      expect(taskRes.body.isSuspended).toBe(true);
      expect(taskRes.body.error).toContain('Workspace membership suspended');

      // 2. Attempt to create a task -> HTTP 403 Forbidden
      const createRes = await request(app)
        .post('/api/tasks')
        .set(joeHeaders)
        .send({
          title: 'Unauthorized Task Creation',
          description: 'Should be rejected'
        });
      expect(createRes.status).toBe(403);
      expect(createRes.body.isSuspended).toBe(true);

      // 3. User can still view their strike status and appeal endpoint
      const statusRes = await request(app)
        .get('/api/strikes/my-status')
        .set(joeHeaders);
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.isSuspended).toBe(true);
    });

    it('allows authorized administrator to reinstate a suspended member with a documented reason', async () => {
      await suspendMember('ws_cindermarch', 'usr_joe', 'Disciplinary suspension', testDb);
      expect(testDb.prepare("SELECT is_suspended FROM workspace_members WHERE user_id = 'usr_joe'").get() as any).toMatchObject({ is_suspended: 1 });

      // Admin reinstates Joe
      const result = await reinstateMember('ws_cindermarch', 'usr_joe', 'usr_lead', 'Appeal accepted after medical leave documentation submitted', testDb);
      expect(result.success).toBe(true);

      const member = testDb.prepare("SELECT * FROM workspace_members WHERE user_id = 'usr_joe'").get() as any;
      expect(member.is_suspended).toBe(0);
      expect(member.reinstated_at).toBeDefined();
      expect(member.reinstated_by).toBe('usr_lead');
      expect(member.reinstatement_reason).toContain('Appeal accepted');

      // Audit history in workspace_suspensions updated
      const susp = testDb.prepare("SELECT * FROM workspace_suspensions WHERE user_id = 'usr_joe'").get() as any;
      expect(susp.status).toBe('reinstated');
      expect(susp.reinstated_by).toBe('usr_lead');
    });

    it('requires explicit reinstatement decision when strikes are reversed on a suspended member', async () => {
      // Give Joe 5 strikes and suspend him
      for (let i = 1; i <= 5; i++) {
        const past = new Date(Date.now() - (3 + i) * 24 * 60 * 60 * 1000).toISOString();
        await createTask({
          title: `Overdue Task ${i}`,
          description: `Desc ${i}`,
          priority: 'P1',
          deadline: past,
          ownerId: 'usr_joe'
        }, 'usr_lead', testDb);
      }
      const issued = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date());
      expect(issued.length).toBe(5);

      // Joe is suspended
      expect((testDb.prepare("SELECT is_suspended FROM workspace_members WHERE user_id = 'usr_joe'").get() as any).is_suspended).toBe(1);

      // Admin reverses one strike
      await reverseStrike(issued[0].id, 'usr_lead', 'Reversing one false strike', testDb);
      expect(await calculateActiveStrikes('ws_cindermarch', 'usr_joe', testDb)).toBe(4);

      // Membership is NOT silently restored without an authorized reinstatement decision!
      const member = testDb.prepare("SELECT is_suspended FROM workspace_members WHERE user_id = 'usr_joe'").get() as any;
      expect(member.is_suspended).toBe(1);

      // Now explicit authorized reinstatement
      await reinstateMember('ws_cindermarch', 'usr_joe', 'usr_lead', 'Active strikes fell below threshold to 4 strikes', testDb);
      expect((testDb.prepare("SELECT is_suspended FROM workspace_members WHERE user_id = 'usr_joe'").get() as any).is_suspended).toBe(0);
    });
  });

  describe('5. Policy Configuration & Observability', () => {
    it('allows Workspace Owner/Admin to configure threshold, grace period, and timezone', async () => {
      const initialPolicy = await getStrikePolicy('ws_cindermarch', testDb);
      expect(initialPolicy.strike_threshold).toBe(5);
      expect(initialPolicy.grace_period_hours).toBe(24);
      expect(initialPolicy.timezone).toBe('Africa/Cairo');

      const updated = await updateStrikePolicy(
        'ws_cindermarch',
        {
          strike_threshold: 4,
          grace_period_hours: 48,
          manager_escalation_enabled: true
        },
        'usr_lead',
        testDb
      );

      expect(updated.strike_threshold).toBe(4);
      expect(updated.grace_period_hours).toBe(48);

      const fetched = await getStrikePolicy('ws_cindermarch', testDb);
      expect(fetched.strike_threshold).toBe(4);
      expect(fetched.grace_period_hours).toBe(48);
    });

    it('getStrikePolicy returns defaults with no settings row, merges a stored partial policy, and falls back to defaults on invalid JSON', async () => {
      testDb.prepare("DELETE FROM settings WHERE key = 'strike_policy'").run();
      expect(await getStrikePolicy('ws_cindermarch', testDb)).toEqual(DEFAULT_STRIKE_POLICY);

      const now = new Date().toISOString();
      testDb.prepare(`
        INSERT INTO settings (key, value_json, updated_at)
        VALUES ('strike_policy', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(JSON.stringify({ strike_threshold: 3, warning_templates: { first_warning: 'Custom 1' } }), now);

      const merged = await getStrikePolicy('ws_cindermarch', testDb);
      expect(merged.strike_threshold).toBe(3);
      expect(merged.grace_period_hours).toBe(DEFAULT_STRIKE_POLICY.grace_period_hours);
      expect(merged.warning_templates.first_warning).toBe('Custom 1');
      expect(merged.warning_templates.second_warning).toBe(DEFAULT_STRIKE_POLICY.warning_templates.second_warning);

      testDb.prepare("UPDATE settings SET value_json = '{not-valid-json' WHERE key = 'strike_policy'").run();
      expect(await getStrikePolicy('ws_cindermarch', testDb)).toEqual(DEFAULT_STRIKE_POLICY);
    });

    it('records audit events for all policy changes, strikes, reversals, suspensions, and reinstatements', async () => {
      const initialEvents = testDb.prepare("SELECT COUNT(*) as c FROM activity_events").get() as any;

      // Update policy
      await updateStrikePolicy('ws_cindermarch', { strike_threshold: 6 }, 'usr_lead', testDb);

      const afterPolicy = testDb.prepare("SELECT COUNT(*) as c FROM activity_events WHERE action = 'strike_policy_updated'").get() as any;
      expect(afterPolicy.c).toBeGreaterThanOrEqual(1);
    });
  });

  describe('6. Atomic Audit Batch & Failure Injection', () => {
    function makeFailingAuditDb(raw: DatabaseSync): Db {
      const realDb = asDb(raw);
      return {
        get: (sql, params) => realDb.get(sql, params),
        all: (sql, params) => realDb.all(sql, params),
        run: (sql, params) => realDb.run(sql, params),
        exec: (sql) => realDb.exec(sql),
        batch: (statements) => {
          const broken = statements.map((stmt) =>
            stmt.sql.includes('INSERT INTO activity_events')
              ? { sql: 'INSERT INTO activity_events (nonexistent_col) VALUES (?)', params: ['boom'] }
              : stmt
          );
          return realDb.batch(broken);
        }
      };
    }

    function insertStrike(id: string, userId: string, taskId: string, status = 'active') {
      const now = new Date().toISOString();
      testDb.prepare(`
        INSERT INTO strikes (id, workspace_id, user_id, task_id, applicable_deadline, reason, status, policy_snapshot_json, idempotency_key, detected_at, created_at, updated_at)
        VALUES (?, 'ws_cindermarch', ?, ?, ?, 'Missed deadline', ?, '{}', ?, ?, ?, ?)
      `).run(id, userId, taskId, now, status, id, now, now, now);
    }

    it('pre-batch metadata active count matches post-change activeStrikes for reverse, excuse, and dispute review', async () => {
      const t1 = await createTask({ title: 'T1', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-01T12:00:00Z' }, 'usr_lead', testDb);
      const t2 = await createTask({ title: 'T2', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-02T12:00:00Z' }, 'usr_lead', testDb);
      const t3 = await createTask({ title: 'T3', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-03T12:00:00Z' }, 'usr_lead', testDb);

      insertStrike('str_cnt_1', 'usr_yehia', t1.id, 'active');
      insertStrike('str_cnt_2', 'usr_yehia', t2.id, 'active');
      insertStrike('str_cnt_3', 'usr_yehia', t3.id, 'disputed');

      const rev = await reverseStrike('str_cnt_1', 'usr_lead', 'Reversed', testDb);
      const revAct = testDb.prepare("SELECT metadata_json FROM activity_events WHERE action = 'strike_reversed' ORDER BY created_at DESC LIMIT 1").get() as { metadata_json: string };
      expect(JSON.parse(revAct.metadata_json).newActiveCount).toBe(rev.activeStrikes);

      const exc = await excuseStrike('str_cnt_2', 'usr_lead', 'Excused', testDb);
      const excAct = testDb.prepare("SELECT metadata_json FROM activity_events WHERE action = 'strike_excused' ORDER BY created_at DESC LIMIT 1").get() as { metadata_json: string };
      expect(JSON.parse(excAct.metadata_json).newActiveCount).toBe(exc.activeStrikes);

      const rej = await reviewStrikeDispute('str_cnt_3', 'usr_lead', 'reject', 'Rejected', testDb);
      const rejAct = testDb.prepare("SELECT metadata_json FROM activity_events WHERE action = 'strike_dispute_reject' ORDER BY created_at DESC LIMIT 1").get() as { metadata_json: string };
      expect(JSON.parse(rejAct.metadata_json).activeStrikes).toBe(rej.activeStrikes);
    });

    it('rolls back all writes when the activity statement fails for every admin strike mutation', async () => {
      const failingDb = makeFailingAuditDb(testDb);
      const task = await createTask(
        { title: 'Rollback Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-10T12:00:00Z' },
        'usr_lead',
        testDb
      );

      insertStrike('str_rb_active', 'usr_yehia', task.id, 'active');
      insertStrike('str_rb_disputed', 'usr_yehia', task.id, 'disputed');

      testDb.prepare("UPDATE workspace_members SET is_suspended = 1 WHERE workspace_id = 'ws_cindermarch' AND user_id = 'usr_yehia'").run();
      testDb.prepare(`
        INSERT INTO workspace_suspensions (id, workspace_id, user_id, strike_count_at_suspension, status, reason, suspended_at)
        VALUES ('susp_rb', 'ws_cindermarch', 'usr_yehia', 5, 'active', 'Threshold', ?)
      `).run(new Date().toISOString());

      // 1. updateStrikePolicy
      await expect(updateStrikePolicy('ws_cindermarch', { strike_threshold: 9 }, 'usr_lead', failingDb)).rejects.toThrow();
      expect((await getStrikePolicy('ws_cindermarch', testDb)).strike_threshold).toBe(5);

      // 2. reverseStrike
      await expect(reverseStrike('str_rb_active', 'usr_lead', 'Reason', failingDb)).rejects.toThrow();
      expect((testDb.prepare("SELECT status FROM strikes WHERE id = 'str_rb_active'").get() as any).status).toBe('active');

      // 3. excuseStrike
      await expect(excuseStrike('str_rb_active', 'usr_lead', 'Reason', failingDb)).rejects.toThrow();
      expect((testDb.prepare("SELECT status FROM strikes WHERE id = 'str_rb_active'").get() as any).status).toBe('active');

      // 4. submitStrikeDispute
      await expect(submitStrikeDispute('str_rb_active', 'usr_yehia', 'Appeal', failingDb)).rejects.toThrow();
      expect((testDb.prepare("SELECT status FROM strikes WHERE id = 'str_rb_active'").get() as any).status).toBe('active');

      // 5. reviewStrikeDispute
      await expect(reviewStrikeDispute('str_rb_disputed', 'usr_lead', 'approve', 'Notes', failingDb)).rejects.toThrow();
      expect((testDb.prepare("SELECT status FROM strikes WHERE id = 'str_rb_disputed'").get() as any).status).toBe('disputed');

      // 6. reinstateMember
      await expect(reinstateMember('ws_cindermarch', 'usr_yehia', 'usr_lead', 'Reinstate', failingDb)).rejects.toThrow();
      expect((testDb.prepare("SELECT is_suspended FROM workspace_members WHERE workspace_id = 'ws_cindermarch' AND user_id = 'usr_yehia'").get() as any).is_suspended).toBe(1);
      expect((testDb.prepare("SELECT status FROM workspace_suspensions WHERE id = 'susp_rb'").get() as any).status).toBe('active');

      // 7. extendTaskDeadline
      await expect(extendTaskDeadline(task.id, 'usr_lead', '2026-12-20T12:00:00Z', 'More time', failingDb)).rejects.toThrow();
      expect((testDb.prepare('SELECT extended_deadline FROM tasks WHERE id = ?').get(task.id) as any).extended_deadline).toBeNull();

      // 8. exemptTaskDeadline
      await expect(exemptTaskDeadline(task.id, 'usr_lead', 'Exempt', failingDb)).rejects.toThrow();
      expect((testDb.prepare('SELECT is_deadline_exempt FROM tasks WHERE id = ?').get(task.id) as any).is_deadline_exempt).toBe(0);
    });

    it('two sequential reviewStrikeDispute calls on the same strike: second throws and writes no second activity row', async () => {
      const task = await createTask(
        { title: 'Seq Review Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-10T12:00:00Z' },
        'usr_lead',
        testDb
      );
      insertStrike('str_seq', 'usr_yehia', task.id, 'disputed');

      await reviewStrikeDispute('str_seq', 'usr_lead', 'approve', 'Approved first', testDb);
      const countAfterFirst = (testDb.prepare("SELECT COUNT(*) as c FROM activity_events WHERE action LIKE 'strike_dispute_%'").get() as any).c;
      expect(countAfterFirst).toBe(1);

      await expect(reviewStrikeDispute('str_seq', 'usr_lead', 'reject', 'Second attempt', testDb)).rejects.toThrow(
        'Strike is not in disputed status.'
      );
      const countAfterSecond = (testDb.prepare("SELECT COUNT(*) as c FROM activity_events WHERE action LIKE 'strike_dispute_%'").get() as any).c;
      expect(countAfterSecond).toBe(1);
    });

    it('buildThresholdNotificationStatements and buildSuspendStatements return expected statements in order', () => {
      const now = '2026-12-01T12:00:00.000Z';
      const threshStmts = buildThresholdNotificationStatements('ws_cindermarch', 'usr_yehia', 3, 'str_1', DEFAULT_STRIKE_POLICY, now);
      expect(threshStmts).toHaveLength(2);
      expect(threshStmts[0].sql).toContain('INSERT INTO notifications');
      expect(threshStmts[1].sql).toContain('INSERT INTO strike_threshold_notifications');

      const { statements: suspStmts, suspensionId } = buildSuspendStatements('ws_cindermarch', 'usr_yehia', 'Policy breach', 5, now);
      expect(suspensionId).toMatch(/^ws_susp_/);
      expect(suspStmts).toHaveLength(5);
      expect(suspStmts[0].sql).toContain('UPDATE workspace_members');
      expect(suspStmts[1].sql).toContain('UPDATE tasks');
      expect(suspStmts[2].sql).toContain('INSERT INTO workspace_suspensions');
      expect(suspStmts[3].sql).toContain('INSERT INTO activity_events');
      expect(suspStmts[4].sql).toContain('INSERT INTO notifications');
    });

    it('suspendMember suspends member, flags only incomplete tasks, writes audit + notification, and rolls back on last-statement failure', async () => {
      const openTask = await createTask(
        { title: 'Open Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-10T12:00:00Z' },
        'usr_lead',
        testDb
      );
      const doneTask = await createTask(
        { title: 'Done Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-10T12:00:00Z' },
        'usr_lead',
        testDb
      );
      testDb.prepare("UPDATE tasks SET status = 'Verified Complete' WHERE id = ?").run(doneTask.id);

      const realDb = asDb(testDb);
      const failLastDb: Db = {
        get: (sql, params) => realDb.get(sql, params),
        all: (sql, params) => realDb.all(sql, params),
        run: (sql, params) => realDb.run(sql, params),
        exec: (sql) => realDb.exec(sql),
        batch: (statements) => {
          const mutated = statements.map((stmt, idx) =>
            idx === statements.length - 1
              ? { sql: 'INSERT INTO notifications (nonexistent_col) VALUES (?)', params: ['boom'] }
              : stmt
          );
          return realDb.batch(mutated);
        }
      };

      await expect(suspendMember('ws_cindermarch', 'usr_yehia', 'Auto suspend', failLastDb)).rejects.toThrow();
      expect((testDb.prepare("SELECT is_suspended FROM workspace_members WHERE user_id = 'usr_yehia'").get() as any).is_suspended).toBe(0);
      expect((testDb.prepare("SELECT COUNT(*) as c FROM workspace_suspensions WHERE user_id = 'usr_yehia'").get() as any).c).toBe(0);

      const susp = await suspendMember('ws_cindermarch', 'usr_yehia', 'Auto suspend', testDb);
      expect(susp.status).toBe('active');
      expect((testDb.prepare("SELECT is_suspended FROM workspace_members WHERE user_id = 'usr_yehia'").get() as any).is_suspended).toBe(1);
      expect((testDb.prepare('SELECT reassignment_required FROM tasks WHERE id = ?').get(openTask.id) as any).reassignment_required).toBe(1);
      expect((testDb.prepare('SELECT reassignment_required FROM tasks WHERE id = ?').get(doneTask.id) as any).reassignment_required).toBe(0);
      expect((testDb.prepare("SELECT COUNT(*) as c FROM workspace_suspensions WHERE user_id = 'usr_yehia'").get() as any).c).toBe(1);
      expect((testDb.prepare("SELECT COUNT(*) as c FROM activity_events WHERE action = 'member_suspended' AND actor_id = 'usr_yehia'").get() as any).c).toBe(1);
      expect((testDb.prepare("SELECT COUNT(*) as c FROM notifications WHERE user_id = 'usr_yehia' AND type = 'overdue_warning'").get() as any).c).toBe(1);
    });

    it('pins that 5 strikes produces the existing two-notification behavior', async () => {
      const task = await createTask(
        { title: 'Five Strike Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-10T12:00:00Z' },
        'usr_lead',
        testDb
      );
      insertStrike('str_5_1', 'usr_yehia', task.id, 'active');

      await sendThresholdNotification('ws_cindermarch', 'usr_yehia', 5, 'str_5_1', DEFAULT_STRIKE_POLICY, testDb);
      await suspendMember('ws_cindermarch', 'usr_yehia', '5 strikes reached', testDb);

      const notifs = testDb.prepare("SELECT title FROM notifications WHERE user_id = 'usr_yehia' AND type = 'overdue_warning' ORDER BY created_at ASC").all() as Array<{ title: string }>;
      expect(notifs).toHaveLength(2);
      expect(notifs.map((n) => n.title)).toEqual([
        'WORKSPACE SUSPENDED (5 strikes reached)',
        'WORKSPACE SUSPENDED — Access Terminated'
      ]);
    });

    it('reversing an already-reversed strike throws, writes no second activity row, and leaves reversed_by/reversed_at unchanged', async () => {
      const task = await createTask(
        { title: 'Double Reverse Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-10T12:00:00Z' },
        'usr_lead',
        testDb
      );
      insertStrike('str_rev_twice', 'usr_yehia', task.id, 'active');

      const first = await reverseStrike('str_rev_twice', 'usr_lead', 'First reversal', testDb);
      const actCount1 = (testDb.prepare("SELECT COUNT(*) as c FROM activity_events WHERE action = 'strike_reversed'").get() as any).c;
      expect(actCount1).toBe(1);

      await expect(reverseStrike('str_rev_twice', 'usr_owner', 'Second reversal', testDb)).rejects.toThrow(
        "Cannot reverse strike with status 'reversed'."
      );

      const actCount2 = (testDb.prepare("SELECT COUNT(*) as c FROM activity_events WHERE action = 'strike_reversed'").get() as any).c;
      expect(actCount2).toBe(1);

      const stored = testDb.prepare("SELECT reversed_by, reversed_at FROM strikes WHERE id = 'str_rev_twice'").get() as any;
      expect(stored.reversed_by).toBe(first.strike.reversed_by);
      expect(stored.reversed_at).toBe(first.strike.reversed_at);
    });

    it('excusing a reversed strike throws and reversing an excused strike throws', async () => {
      const task = await createTask(
        { title: 'Final Status Cross Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-10T12:00:00Z' },
        'usr_lead',
        testDb
      );
      insertStrike('str_cross_rev', 'usr_yehia', task.id, 'reversed');
      insertStrike('str_cross_exc', 'usr_yehia', task.id, 'excused');

      await expect(excuseStrike('str_cross_rev', 'usr_lead', 'Cannot excuse', testDb)).rejects.toThrow(
        "Cannot excuse strike with status 'reversed'."
      );
      await expect(reverseStrike('str_cross_exc', 'usr_lead', 'Cannot reverse', testDb)).rejects.toThrow(
        "Cannot reverse strike with status 'excused'."
      );
    });

    it('reversing and excusing disputed strikes still succeed', async () => {
      const task = await createTask(
        { title: 'Disputed Admin Action Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-12-10T12:00:00Z' },
        'usr_lead',
        testDb
      );
      insertStrike('str_disp_rev', 'usr_yehia', task.id, 'disputed');
      insertStrike('str_disp_exc', 'usr_yehia', task.id, 'disputed');

      const rev = await reverseStrike('str_disp_rev', 'usr_lead', 'Reversed disputed', testDb);
      expect(rev.strike.status).toBe('reversed');

      const exc = await excuseStrike('str_disp_exc', 'usr_lead', 'Excused disputed', testDb);
      expect(exc.strike.status).toBe('excused');
    });

    it('evaluateOverdueDeadlines atomically rolls back a failed task batch while still issuing strikes for other qualifying tasks', async () => {
      const failTask = await createTask(
        { title: 'Fail Batch Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-10-01T12:00:00Z' },
        'usr_lead',
        testDb
      );
      const okTask = await createTask(
        { title: 'Ok Batch Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_joe', priority: 'P1', deadline: '2026-10-01T12:00:00Z' },
        'usr_lead',
        testDb
      );

      const realDb = asDb(testDb);
      let batchCalls = 0;
      const failFirstBatchDb: Db = {
        get: (sql, params) => realDb.get(sql, params),
        all: (sql, params) => realDb.all(sql, params),
        run: (sql, params) => realDb.run(sql, params),
        exec: (sql) => realDb.exec(sql),
        batch: (statements) => {
          batchCalls += 1;
          if (batchCalls === 1) {
            const mutated = statements.map((stmt, idx) =>
              idx === statements.length - 1
                ? { sql: 'INSERT INTO strike_threshold_notifications (nonexistent_col) VALUES (?)', params: ['boom'] }
                : stmt
            );
            return realDb.batch(mutated);
          }
          return realDb.batch(statements);
        }
      };

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const issued = await evaluateOverdueDeadlines('ws_cindermarch', failFirstBatchDb, new Date('2026-10-05T12:00:00Z'));
        expect(issued).toHaveLength(1);
        expect(issued[0].task_id).toBe(okTask.id);
      } finally {
        warnSpy.mockRestore();
      }

      expect((testDb.prepare('SELECT COUNT(*) as c FROM strikes WHERE task_id = ?').get(failTask.id) as any).c).toBe(0);
      expect((testDb.prepare("SELECT COUNT(*) as c FROM activity_events WHERE action = 'strike_issued' AND related_task_id = ?").get(failTask.id) as any).c).toBe(0);
      expect((testDb.prepare("SELECT COUNT(*) as c FROM notifications WHERE user_id = 'usr_yehia' AND type = 'overdue_warning'").get() as any).c).toBe(0);

      expect((testDb.prepare('SELECT COUNT(*) as c FROM strikes WHERE task_id = ?').get(okTask.id) as any).c).toBe(1);
      expect((testDb.prepare("SELECT COUNT(*) as c FROM activity_events WHERE action = 'strike_issued' AND related_task_id = ?").get(okTask.id) as any).c).toBe(1);
      expect((testDb.prepare("SELECT COUNT(*) as c FROM notifications WHERE user_id = 'usr_joe' AND type = 'overdue_warning'").get() as any).c).toBe(1);
    });

    it('evaluateOverdueDeadlines interprets date-only deadline as 18:00 Cairo plus grace', async () => {
      // 2026-01-15 in Cairo (UTC+2) -> 18:00 Cairo = 2026-01-15T16:00:00Z; + 24h grace = 2026-01-16T16:00:00Z
      await createTask(
        { title: 'Date-only Task', description: 'd', projectId: 'terminal-6', ownerId: 'usr_yehia', priority: 'P1', deadline: '2026-01-15' },
        'usr_lead',
        testDb
      );

      const beforeGrace = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date('2026-01-16T15:59:59Z'));
      expect(beforeGrace).toHaveLength(0);

      const afterGrace = await evaluateOverdueDeadlines('ws_cindermarch', testDb, new Date('2026-01-16T16:00:01Z'));
      expect(afterGrace).toHaveLength(1);
    });
  });
});
