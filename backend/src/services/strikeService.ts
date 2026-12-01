import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db, DbBatchStatement } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { parseDeadline } from './reminderScheduler.js';
import { buildNotificationStatement } from './notificationService.js';
import { buildActivityStatement, buildGuardedActivityStatement } from './activityService.js';
import {
  Strike,
  StrikePolicy,
  StrikeStatus,
  WarningLevel,
  WorkspaceEntryEvent,
  WorkspaceSuspension
} from '../types/index.js';

export const DEFAULT_STRIKE_POLICY: StrikePolicy = {
  strike_threshold: 5,
  grace_period_hours: 24,
  timezone: 'Africa/Cairo',
  manager_escalation_enabled: true,
  allow_member_disputes: true,
  reinstatement_requires_admin: true,
  warning_templates: {
    first_warning: 'DEADLINE WARNING — You currently have 1 of 5 strikes. A task deadline was missed. Review the task and keep future deadlines on track.',
    second_warning: 'DEADLINE WARNING — You currently have 2 of 5 strikes. Ensure outstanding deadlines are managed promptly.',
    escalation: 'DEADLINE ALERT — You currently have 3 of 5 strikes. Repeated missed deadlines may lead to workspace suspension. Please review your outstanding tasks and upcoming deadlines.',
    final_warning: 'FINAL WARNING — You currently have 4 of 5 strikes. One additional qualifying missed deadline will trigger workspace suspension under the current policy. Review your deadlines immediately.',
    suspended: 'WORKSPACE SUSPENDED — Your account has reached the five-strike threshold. Workspace access is suspended. Contact the Workspace Owner/Admin to request a review.'
  }
};

/**
 * Retrieve current strike policy for workspace
 */
export async function getStrikePolicy(
  workspaceId = 'ws_cindermarch',
  dbInput: Db | DatabaseSync = getDb()
): Promise<StrikePolicy> {
  try {
    const db = asDb(dbInput);
    const row = await db.get<{ value_json: string }>(
      'SELECT value_json FROM settings WHERE key = ?',
      ['strike_policy']
    );
    if (row?.value_json) {
      const parsed = JSON.parse(row.value_json);
      return {
        ...DEFAULT_STRIKE_POLICY,
        ...parsed,
        warning_templates: {
          ...DEFAULT_STRIKE_POLICY.warning_templates,
          ...(parsed.warning_templates || {})
        }
      };
    }
  } catch {}
  return DEFAULT_STRIKE_POLICY;
}

/**
 * Update strike policy (Admin only, audited)
 */
export async function updateStrikePolicy(
  workspaceId: string,
  updates: Partial<StrikePolicy>,
  adminId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<StrikePolicy> {
  const db = asDb(dbInput);
  const current = await getStrikePolicy(workspaceId, db);
  const updated: StrikePolicy = {
    ...current,
    ...updates,
    warning_templates: {
      ...current.warning_templates,
      ...(updates.warning_templates || {})
    }
  };

  const now = new Date().toISOString();
  await db.batch([
    {
      sql: `
        INSERT INTO settings (key, value_json, updated_at)
        VALUES ('strike_policy', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `,
      params: [JSON.stringify(updated), now]
    },
    buildActivityStatement({
      actorId: adminId,
      action: 'strike_policy_updated',
      previousValue: JSON.stringify(current),
      newValue: JSON.stringify(updated),
      source: 'application',
      metadata: { workspaceId }
    })
  ]);

  return updated;
}

/**
 * Authoritatively calculate active qualifying strike count for a user
 */
export async function calculateActiveStrikes(
  workspaceId: string,
  userId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<number> {
  const db = asDb(dbInput);
  const row = await db.get<{ count: number }>(
    `
      SELECT COUNT(*) as count
      FROM strikes
      WHERE workspace_id = ? AND user_id = ? AND status = 'active'
    `,
    [workspaceId, userId]
  );

  return row ? Number(row.count) : 0;
}

/**
 * Get warning level from active strike count and threshold
 */
export function getWarningLevel(activeStrikes: number, threshold = 5): WarningLevel {
  if (activeStrikes <= 0) return 'none';
  if (activeStrikes >= threshold) return 'suspended';
  if (activeStrikes === threshold - 1) return 'final_warning';
  if (activeStrikes === 3) return 'escalation';
  if (activeStrikes === 2) return 'second_warning';
  return 'first_warning';
}

/**
 * Build batch statements for threshold warning notification + deduplication row
 */
export function buildThresholdNotificationStatements(
  workspaceId: string,
  userId: string,
  thresholdLevel: number,
  strikeId: string,
  policy: StrikePolicy,
  now = new Date().toISOString()
): DbBatchStatement[] {
  const notifId = `stn_${Date.now()}_${uuidv4().slice(0, 6)}`;

  // Create in-app notification
  let title = `Deadline Alert: ${thresholdLevel} Active Strike(s)`;
  let message = `You have reached ${thresholdLevel} of ${policy.strike_threshold} strikes.`;
  if (thresholdLevel === 1) {
    title = 'Deadline Warning (1 of 5 strikes)';
    message = policy.warning_templates?.first_warning || 'First warning: A task deadline was missed.';
  } else if (thresholdLevel === 2) {
    title = 'Deadline Warning (2 of 5 strikes)';
    message = policy.warning_templates?.second_warning || 'Second warning: Ensure outstanding deadlines are managed.';
  } else if (thresholdLevel === 3) {
    title = 'Deadline Alert (3 of 5 strikes)';
    message = policy.warning_templates?.escalation || 'Escalated warning: Repeated missed deadlines may lead to suspension.';
  } else if (thresholdLevel === 4) {
    title = 'FINAL DEADLINE WARNING (4 of 5 strikes)';
    message = policy.warning_templates?.final_warning || 'FINAL WARNING: One additional missed deadline will trigger workspace suspension.';
  } else if (thresholdLevel >= 5) {
    title = 'WORKSPACE SUSPENDED (5 strikes reached)';
    message = policy.warning_templates?.suspended || 'Your workspace access is suspended.';
  }

  return [
    buildNotificationStatement({
      userId,
      type: 'overdue_warning',
      title,
      message,
      relatedTaskId: null
    }),
    {
      sql: `
        INSERT INTO strike_threshold_notifications (
          id, workspace_id, user_id, threshold_level, strike_id, channel, status, error, notified_at
        ) VALUES (?, ?, ?, ?, ?, 'in_app', 'delivered', null, ?)
      `,
      params: [notifId, workspaceId, userId, thresholdLevel, strikeId, now]
    }
  ];
}

/**
 * Send threshold warning if not already sent for this strike level
 */
export async function sendThresholdNotification(
  workspaceId: string,
  userId: string,
  thresholdLevel: number,
  strikeId: string,
  policy: StrikePolicy,
  dbInput: Db | DatabaseSync = getDb()
): Promise<void> {
  const db = asDb(dbInput);
  // Deduplicate: check if notification was already sent for this threshold level & strike
  const existing = await db.get<{ id: string }>(
    `
      SELECT id FROM strike_threshold_notifications
      WHERE workspace_id = ? AND user_id = ? AND threshold_level = ? AND strike_id = ?
    `,
    [workspaceId, userId, thresholdLevel, strikeId]
  );

  if (existing) {
    return;
  }

  const now = new Date().toISOString();
  await db.batch(
    buildThresholdNotificationStatements(workspaceId, userId, thresholdLevel, strikeId, policy, now)
  );
}

/**
 * Build batch statements for automatic workspace suspension
 */
export function buildSuspendStatements(
  workspaceId: string,
  userId: string,
  reason: string,
  activeStrikes: number,
  now = new Date().toISOString()
): { statements: DbBatchStatement[]; suspensionId: string } {
  const suspensionId = `ws_susp_${Date.now()}_${uuidv4().slice(0, 6)}`;

  const statements: DbBatchStatement[] = [
    // 1. Update workspace membership
    {
      sql: `
        UPDATE workspace_members
        SET is_suspended = 1,
            suspended_at = ?,
            suspension_reason = ?
        WHERE workspace_id = ? AND user_id = ?
      `,
      params: [now, reason, workspaceId, userId]
    },
    // 2. Mark user's incomplete tasks for reassignment (do not delete them!)
    {
      sql: `
        UPDATE tasks
        SET reassignment_required = 1,
            reassignment_reason = ?
        WHERE workspace_id = ? AND owner_id = ? AND status != 'Verified Complete'
      `,
      params: [`Member suspended: ${reason}`, workspaceId, userId]
    },
    // 3. Create suspension audit record
    {
      sql: `
        INSERT INTO workspace_suspensions (
          id, workspace_id, user_id, strike_count_at_suspension, status, reason, suspended_at
        ) VALUES (?, ?, ?, ?, 'active', ?, ?)
      `,
      params: [suspensionId, workspaceId, userId, activeStrikes, reason, now]
    },
    // 4. Activity log
    buildActivityStatement({
      actorId: userId,
      action: 'member_suspended',
      previousValue: 'active',
      newValue: 'suspended',
      source: 'application',
      metadata: {
        workspaceId,
        reason,
        activeStrikes,
        suspensionId
      }
    }),
    // 5. In-App notification
    buildNotificationStatement({
      userId,
      type: 'overdue_warning',
      title: 'WORKSPACE SUSPENDED — Access Terminated',
      message: reason,
      relatedTaskId: null
    })
  ];

  return { statements, suspensionId };
}

/**
 * Automatically suspend member from private workspace
 */
export async function suspendMember(
  workspaceId: string,
  userId: string,
  reason: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<WorkspaceSuspension> {
  const db = asDb(dbInput);
  const now = new Date().toISOString();
  const activeStrikes = await calculateActiveStrikes(workspaceId, userId, db);

  // Access is denied on every request by the workspace membership checks in
  // authMiddleware, so suspension takes effect immediately without sessions.
  const { statements, suspensionId } = buildSuspendStatements(workspaceId, userId, reason, activeStrikes, now);
  await db.batch(statements);

  return {
    id: suspensionId,
    workspace_id: workspaceId,
    user_id: userId,
    strike_count_at_suspension: activeStrikes,
    status: 'active',
    reason,
    suspended_at: now
  };
}

/**
 * Re-evaluate overdue deadlines across all tasks in a workspace and issue qualifying strikes
 */
export async function evaluateOverdueDeadlines(
  workspaceId = 'ws_cindermarch',
  dbInput: Db | DatabaseSync = getDb(),
  referenceTime = new Date()
): Promise<Strike[]> {
  const db = asDb(dbInput);
  const policy = await getStrikePolicy(workspaceId, db);
  const nowMs = referenceTime.getTime();
  const gracePeriodMs = policy.grace_period_hours * 60 * 60 * 1000;

  // Query candidate tasks:
  // - Has deadline or extended_deadline
  // - Has owner_id (assignee identified)
  // - Status is NOT 'Verified Complete'
  // - Not deadline exempt
  const query = `
    SELECT 
      t.id, t.title, t.priority, t.status, t.owner_id, t.workspace_id,
      t.deadline, t.extended_deadline, t.is_deadline_exempt
    FROM tasks t
    WHERE (t.workspace_id = ? OR t.workspace_id IS NULL)
      AND t.owner_id IS NOT NULL
      AND t.status != 'Verified Complete'
      AND (t.is_deadline_exempt IS NULL OR t.is_deadline_exempt = 0)
      AND (t.deadline IS NOT NULL OR t.extended_deadline IS NOT NULL)
  `;

  const tasks = await db.all<any>(query, [workspaceId]);
  const newlyIssued: Strike[] = [];

  for (const t of tasks) {
    const effectiveDeadline = t.extended_deadline || t.deadline;
    if (!effectiveDeadline) continue;

    let deadlineDate: Date;
    try {
      deadlineDate = parseDeadline(effectiveDeadline, policy.timezone);
    } catch {
      continue;
    }

    const graceExpiresAtMs = deadlineDate.getTime() + gracePeriodMs;
    // If current time is strictly BEFORE deadline + grace period has expired, NO strike
    if (nowMs < graceExpiresAtMs) {
      continue;
    }

    // Check idempotency: Has a strike already been issued for this task + deadline?
    const idempotencyKey = `${workspaceId}:${t.id}:${effectiveDeadline}`;
    const existing = await db.get<{ id: string }>(
      'SELECT id FROM strikes WHERE idempotency_key = ?',
      [idempotencyKey]
    );
    if (existing) {
      // Exactly one strike for a qualifying missed deadline (not once per day)
      continue;
    }

    // Issue strike
    const strikeId = `strk_${Date.now()}_${uuidv4().slice(0, 6)}`;
    const nowIso = referenceTime.toISOString();
    const reason = `Missed deadline for task ${t.id} (${t.title}). Applicable deadline: ${effectiveDeadline}. Grace period (${policy.grace_period_hours}h) expired.`;

    const snapshot = JSON.stringify({
      threshold: policy.strike_threshold,
      grace_period_hours: policy.grace_period_hours,
      timezone: policy.timezone
    });

    const evidence = JSON.stringify({
      taskId: t.id,
      title: t.title,
      priority: t.priority,
      status: t.status,
      originalDeadline: t.deadline,
      extendedDeadline: t.extended_deadline
    });

    const priorActive = await calculateActiveStrikes(workspaceId, t.owner_id, db);
    const newActive = priorActive + 1;

    const statements: DbBatchStatement[] = [
      {
        sql: `
          INSERT INTO strikes (
            id, workspace_id, user_id, task_id, applicable_deadline,
            detected_at, reason, status, evidence_references, notification_history_json,
            policy_snapshot_json, idempotency_key, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, '[]', ?, ?, ?, ?)
        `,
        params: [
          strikeId,
          workspaceId,
          t.owner_id,
          t.id,
          effectiveDeadline,
          nowIso,
          reason,
          evidence,
          snapshot,
          idempotencyKey,
          nowIso,
          nowIso
        ]
      },
      buildActivityStatement({
        actorId: t.owner_id,
        action: 'strike_issued',
        relatedTaskId: t.id,
        newValue: `Strike issued for task ${t.id} (${effectiveDeadline})`,
        source: 'application',
        metadata: {
          strikeId,
          workspaceId,
          effectiveDeadline
        }
      }),
      ...buildThresholdNotificationStatements(workspaceId, t.owner_id, newActive, strikeId, policy, nowIso)
    ];

    if (newActive >= policy.strike_threshold) {
      const { statements: suspendStmts } = buildSuspendStatements(
        workspaceId,
        t.owner_id,
        `Automatic suspension: reached ${newActive} active strikes (threshold: ${policy.strike_threshold}) under Cindermarch deadline policy.`,
        newActive,
        nowIso
      );
      statements.push(...suspendStmts);
    }

    try {
      await db.batch(statements);

      const createdStrike: Strike = {
        id: strikeId,
        workspace_id: workspaceId,
        user_id: t.owner_id,
        task_id: t.id,
        applicable_deadline: effectiveDeadline,
        detected_at: nowIso,
        reason,
        status: 'active',
        evidence_references: evidence,
        notification_history_json: '[]',
        policy_snapshot_json: snapshot,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
        updated_at: nowIso
      };

      newlyIssued.push(createdStrike);
    } catch (err: any) {
      // Ignore if concurrent worker inserted
      console.warn(`[Strikes] Could not insert strike for ${idempotencyKey}:`, err.message);
    }
  }

  return newlyIssued;
}

/**
 * Record workspace entry and handle in-app-only warnings
 */
export async function recordWorkspaceEntry(
  workspaceId: string,
  userId: string,
  sessionId: string,
  dbInput: Db | DatabaseSync = getDb(),
  clientOrigin = process.env.CLIENT_ORIGIN || 'http://localhost:5173'
): Promise<{
  activeStrikes: number;
  maxThreshold: number;
  remainingStrikes: number;
  warningLevel: WarningLevel;
  isSuspended: boolean;
  showWarning: boolean;
  strikes: any[];
  notificationStatus: 'delivered' | 'skipped';
  message: string;
}> {
  const db = asDb(dbInput);
  const policy = await getStrikePolicy(workspaceId, db);
  const now = new Date().toISOString();

  // Authoritative strike count directly from backend
  const activeStrikes = await calculateActiveStrikes(workspaceId, userId, db);
  const warningLevel = getWarningLevel(activeStrikes, policy.strike_threshold);
  const remainingStrikes = Math.max(0, policy.strike_threshold - activeStrikes);

  // Check suspension status from workspace_members
  const memberRow = await db.get<{ is_suspended: number; suspension_reason: string; suspended_at: string }>(
    `
      SELECT is_suspended, suspension_reason, suspended_at
      FROM workspace_members
      WHERE workspace_id = ? AND user_id = ?
    `,
    [workspaceId, userId]
  );

  const isSuspended = (memberRow?.is_suspended === 1) || (activeStrikes >= policy.strike_threshold);

  // Fetch active strikes with task info
  const strikes = await db.all<any>(
    `
      SELECT 
        s.*,
        t.title as task_title,
        t.priority as task_priority,
        t.status as task_status
      FROM strikes s
      LEFT JOIN tasks t ON s.task_id = t.id
      WHERE s.workspace_id = ? AND s.user_id = ? AND s.status = 'active'
      ORDER BY s.detected_at DESC
    `,
    [workspaceId, userId]
  );

  // If no strikes and not suspended, no warning needed
  if (activeStrikes === 0 && !isSuspended) {
    return {
      activeStrikes: 0,
      maxThreshold: policy.strike_threshold,
      remainingStrikes: policy.strike_threshold,
      warningLevel: 'none',
      isSuspended: false,
      showWarning: false,
      strikes: [],
      notificationStatus: 'skipped',
      message: 'No active strikes.'
    };
  }

  // Check if this session was already recorded in this workspace
  const existingEvent = await db.get<any>(
    `
      SELECT * FROM workspace_entry_events
      WHERE workspace_id = ? AND user_id = ? AND session_id = ?
    `,
    [workspaceId, userId, sessionId]
  );

  if (existingEvent) {
    // Return existing warning data
    return {
      activeStrikes,
      maxThreshold: policy.strike_threshold,
      remainingStrikes,
      warningLevel,
      isSuspended,
      showWarning: true,
      strikes,
      notificationStatus: existingEvent.notification_status,
      message: 'Workspace entry already recorded for this session.'
    };
  }

  // Genuine new workspace-entry session!
  const notificationStatus = 'delivered';

  // Record workspace entry event
  const eventId = `wee_${Date.now()}_${uuidv4().slice(0, 6)}`;
  try {
    await db.run(
      `
        INSERT INTO workspace_entry_events (
          id, workspace_id, user_id, session_id, active_strike_count,
          warning_level, notification_status, entered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        eventId,
        workspaceId,
        userId,
        sessionId,
        activeStrikes,
        warningLevel,
        notificationStatus,
        now
      ]
    );
  } catch (err: any) {
    console.warn(`[WorkspaceEntry] Could not record entry event: ${err.message}`);
  }

  return {
    activeStrikes,
    maxThreshold: policy.strike_threshold,
    remainingStrikes,
    warningLevel,
    isSuspended,
    showWarning: true,
    strikes,
    notificationStatus,
    message: isSuspended ? 'Workspace suspended.' : 'Workspace entry warning recorded.'
  };
}

/**
 * Reverse an incorrectly issued strike (Admin only, requires reason, recalculates active strikes)
 */
export async function reverseStrike(
  strikeId: string,
  adminId: string,
  reversalReason: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<{ strike: Strike; activeStrikes: number }> {
  if (!reversalReason || !reversalReason.trim()) {
    throw new Error('A documented reason is required to reverse a strike.');
  }

  const db = asDb(dbInput);
  const strike = await db.get<Strike>('SELECT * FROM strikes WHERE id = ?', [strikeId]);
  if (!strike) {
    throw new Error('Strike not found.');
  }

  const otherActiveRow = await db.get<{ count: number }>(
    "SELECT COUNT(*) as count FROM strikes WHERE workspace_id = ? AND user_id = ? AND status = 'active' AND id != ?",
    [strike.workspace_id, strike.user_id, strikeId]
  );
  const expectedActiveCount = otherActiveRow ? Number(otherActiveRow.count) : 0;

  const now = new Date().toISOString();
  const results = await db.batch([
    {
      sql: `
        UPDATE strikes
        SET status = 'reversed',
            reversed_by = ?,
            reversed_at = ?,
            reversal_reason = ?,
            updated_at = ?
        WHERE id = ? AND status IN ('active', 'disputed')
      `,
      params: [adminId, now, reversalReason.trim(), now, strikeId]
    },
    buildGuardedActivityStatement(
      {
        actorId: adminId,
        action: 'strike_reversed',
        relatedTaskId: strike.task_id,
        previousValue: strike.status,
        newValue: 'reversed',
        source: 'application',
        metadata: {
          strikeId,
          userId: strike.user_id,
          reversalReason: reversalReason.trim(),
          newActiveCount: expectedActiveCount
        }
      },
      'changes() = 1'
    )
  ]);

  if (results[0]?.changes === 0) {
    throw new Error(`Cannot reverse strike with status '${strike.status}'.`);
  }

  const activeStrikes = await calculateActiveStrikes(strike.workspace_id, strike.user_id, db);
  const updatedStrike = (await db.get<Strike>('SELECT * FROM strikes WHERE id = ?', [strikeId]))!;
  return { strike: updatedStrike, activeStrikes };
}

/**
 * Excuse a missed deadline / strike (Admin only, requires reason)
 */
export async function excuseStrike(
  strikeId: string,
  adminId: string,
  reason: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<{ strike: Strike; activeStrikes: number }> {
  if (!reason || !reason.trim()) {
    throw new Error('A documented reason is required to excuse a strike.');
  }

  const db = asDb(dbInput);
  const strike = await db.get<Strike>('SELECT * FROM strikes WHERE id = ?', [strikeId]);
  if (!strike) {
    throw new Error('Strike not found.');
  }

  const otherActiveRow = await db.get<{ count: number }>(
    "SELECT COUNT(*) as count FROM strikes WHERE workspace_id = ? AND user_id = ? AND status = 'active' AND id != ?",
    [strike.workspace_id, strike.user_id, strikeId]
  );
  const expectedActiveCount = otherActiveRow ? Number(otherActiveRow.count) : 0;

  const now = new Date().toISOString();
  const results = await db.batch([
    {
      sql: `
        UPDATE strikes
        SET status = 'excused',
            reviewed_by = ?,
            reviewed_at = ?,
            appeal_outcome = ?,
            updated_at = ?
        WHERE id = ? AND status IN ('active', 'disputed')
      `,
      params: [adminId, now, reason.trim(), now, strikeId]
    },
    buildGuardedActivityStatement(
      {
        actorId: adminId,
        action: 'strike_excused',
        relatedTaskId: strike.task_id,
        previousValue: strike.status,
        newValue: 'excused',
        source: 'application',
        metadata: { strikeId, reason: reason.trim(), newActiveCount: expectedActiveCount }
      },
      'changes() = 1'
    )
  ]);

  if (results[0]?.changes === 0) {
    throw new Error(`Cannot excuse strike with status '${strike.status}'.`);
  }

  const activeStrikes = await calculateActiveStrikes(strike.workspace_id, strike.user_id, db);
  const updatedStrike = (await db.get<Strike>('SELECT * FROM strikes WHERE id = ?', [strikeId]))!;
  return { strike: updatedStrike, activeStrikes };
}

/**
 * Submit dispute for an active strike (Member)
 */
export async function submitStrikeDispute(
  strikeId: string,
  userId: string,
  appealReason: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<Strike> {
  if (!appealReason || !appealReason.trim()) {
    throw new Error('Please provide a reason for disputing this strike.');
  }

  const db = asDb(dbInput);
  const strike = await db.get<Strike>('SELECT * FROM strikes WHERE id = ?', [strikeId]);
  if (!strike) {
    throw new Error('Strike not found.');
  }
  if (strike.user_id !== userId) {
    throw new Error('You may only dispute your own strikes.');
  }
  if (strike.status !== 'active') {
    throw new Error(`Cannot dispute strike with status '${strike.status}'.`);
  }

  const now = new Date().toISOString();
  const results = await db.batch([
    {
      sql: `
        UPDATE strikes
        SET status = 'disputed',
            appeal_reason = ?,
            appealed_at = ?,
            updated_at = ?
        WHERE id = ? AND status = 'active'
      `,
      params: [appealReason.trim(), now, now, strikeId]
    },
    buildGuardedActivityStatement(
      {
        actorId: userId,
        action: 'strike_disputed',
        relatedTaskId: strike.task_id,
        newValue: appealReason.trim(),
        source: 'application',
        metadata: { strikeId }
      },
      'changes() = 1'
    )
  ]);

  if (results[0]?.changes === 0) {
    const latest = await db.get<Strike>('SELECT * FROM strikes WHERE id = ?', [strikeId]);
    throw new Error(`Cannot dispute strike with status '${latest?.status ?? strike.status}'.`);
  }

  return (await db.get<Strike>('SELECT * FROM strikes WHERE id = ?', [strikeId]))!;
}

/**
 * Review strike dispute (Admin only)
 */
export async function reviewStrikeDispute(
  strikeId: string,
  adminId: string,
  action: 'approve' | 'reject',
  notes: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<{ strike: Strike; activeStrikes: number }> {
  const db = asDb(dbInput);
  const strike = await db.get<Strike>('SELECT * FROM strikes WHERE id = ?', [strikeId]);
  if (!strike) {
    throw new Error('Strike not found.');
  }
  if (strike.status !== 'disputed') {
    throw new Error('Strike is not in disputed status.');
  }

  const now = new Date().toISOString();
  const nextStatus: StrikeStatus = action === 'approve' ? 'reversed' : 'active';
  const otherActiveRow = await db.get<{ count: number }>(
    "SELECT COUNT(*) as count FROM strikes WHERE workspace_id = ? AND user_id = ? AND status = 'active' AND id != ?",
    [strike.workspace_id, strike.user_id, strikeId]
  );
  const expectedActiveStrikes = (otherActiveRow ? Number(otherActiveRow.count) : 0) + (nextStatus === 'active' ? 1 : 0);

  const results = await db.batch([
    {
      sql: `
        UPDATE strikes
        SET status = ?,
            reviewed_by = ?,
            reviewed_at = ?,
            appeal_outcome = ?,
            reversed_by = CASE WHEN ? = 'approve' THEN ? ELSE reversed_by END,
            reversed_at = CASE WHEN ? = 'approve' THEN ? ELSE reversed_at END,
            reversal_reason = CASE WHEN ? = 'approve' THEN ? ELSE reversal_reason END,
            updated_at = ?
        WHERE id = ? AND status = 'disputed'
      `,
      params: [
        nextStatus,
        adminId,
        now,
        notes,
        action,
        adminId,
        action,
        now,
        action,
        notes,
        now,
        strikeId
      ]
    },
    buildGuardedActivityStatement(
      {
        actorId: adminId,
        action: `strike_dispute_${action}`,
        relatedTaskId: strike.task_id,
        newValue: action,
        source: 'application',
        metadata: { strikeId, notes, activeStrikes: expectedActiveStrikes }
      },
      'changes() = 1'
    )
  ]);

  if (results[0]?.changes === 0) {
    throw new Error('Strike is not in disputed status.');
  }

  const activeStrikes = await calculateActiveStrikes(strike.workspace_id, strike.user_id, db);
  const updatedStrike = (await db.get<Strike>('SELECT * FROM strikes WHERE id = ?', [strikeId]))!;
  return { strike: updatedStrike, activeStrikes };
}

/**
 * Reinstate a suspended member (Admin only, requires reason)
 */
export async function reinstateMember(
  workspaceId: string,
  userId: string,
  adminId: string,
  reason: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<{ success: boolean; activeStrikes: number; message: string }> {
  if (!reason || !reason.trim()) {
    throw new Error('A documented reason is required to reinstate a suspended member.');
  }

  const db = asDb(dbInput);
  const now = new Date().toISOString();
  const activeStrikes = await calculateActiveStrikes(workspaceId, userId, db);

  await db.batch([
    {
      sql: `
        UPDATE workspace_members
        SET is_suspended = 0,
            reinstated_at = ?,
            reinstated_by = ?,
            reinstatement_reason = ?
        WHERE workspace_id = ? AND user_id = ?
      `,
      params: [now, adminId, reason.trim(), workspaceId, userId]
    },
    {
      sql: `
        UPDATE workspace_suspensions
        SET status = 'reinstated',
            reinstated_at = ?,
            reinstated_by = ?,
            reinstatement_reason = ?
        WHERE workspace_id = ? AND user_id = ? AND status = 'active'
      `,
      params: [now, adminId, reason.trim(), workspaceId, userId]
    },
    buildActivityStatement({
      actorId: adminId,
      action: 'member_reinstated',
      previousValue: 'suspended',
      newValue: 'active',
      source: 'application',
      metadata: {
        workspaceId,
        userId,
        reason: reason.trim(),
        activeStrikes
      }
    }),
    buildNotificationStatement({
      userId,
      type: 'overdue_warning',
      title: 'Workspace Membership Reinstated',
      message: `Your Cindermarch workspace access has been reinstated. Reason: ${reason.trim()}`,
      relatedTaskId: null
    })
  ]);

  return {
    success: true,
    activeStrikes,
    message: 'Member workspace access reinstated successfully.'
  };
}

/**
 * Approve a deadline extension for a task (Admin only, requires reason)
 */
export async function extendTaskDeadline(
  taskId: string,
  adminId: string,
  newDeadline: string,
  reason: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<any> {
  if (!newDeadline) throw new Error('New deadline date is required.');
  if (!reason || !reason.trim()) throw new Error('A documented reason is required to approve a deadline extension.');

  const db = asDb(dbInput);
  const task = await db.get<any>('SELECT * FROM tasks WHERE id = ?', [taskId]);
  if (!task) throw new Error('Task not found.');

  const now = new Date().toISOString();
  await db.batch([
    {
      sql: `
        UPDATE tasks
        SET extended_deadline = ?,
            deadline_extension_reason = ?,
            deadline_extension_approved_by = ?,
            updated_at = ?
        WHERE id = ?
      `,
      params: [newDeadline, reason.trim(), adminId, now, taskId]
    },
    buildActivityStatement({
      actorId: adminId,
      action: 'deadline_extended',
      relatedTaskId: taskId,
      previousValue: task.extended_deadline || task.deadline,
      newValue: newDeadline,
      source: 'application',
      metadata: { reason: reason.trim() }
    })
  ]);

  return await db.get<any>('SELECT * FROM tasks WHERE id = ?', [taskId]);
}

/**
 * Exempt a task from deadline accountability policy (Admin only, requires reason)
 */
export async function exemptTaskDeadline(
  taskId: string,
  adminId: string,
  reason: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<any> {
  if (!reason || !reason.trim()) throw new Error('A documented reason is required to exempt a task deadline.');

  const db = asDb(dbInput);
  const task = await db.get<any>('SELECT * FROM tasks WHERE id = ?', [taskId]);
  if (!task) throw new Error('Task not found.');

  const now = new Date().toISOString();
  await db.batch([
    {
      sql: `
        UPDATE tasks
        SET is_deadline_exempt = 1,
            deadline_exemption_reason = ?,
            deadline_exempt_approved_by = ?,
            updated_at = ?
        WHERE id = ?
      `,
      params: [reason.trim(), adminId, now, taskId]
    },
    buildActivityStatement({
      actorId: adminId,
      action: 'deadline_exempted',
      relatedTaskId: taskId,
      newValue: reason.trim(),
      source: 'application',
      metadata: { reason: reason.trim() }
    })
  ]);

  return await db.get<any>('SELECT * FROM tasks WHERE id = ?', [taskId]);
}
