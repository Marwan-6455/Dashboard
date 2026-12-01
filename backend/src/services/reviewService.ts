import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db, DbBatchStatement } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { Review, ReviewChecklistItem, ReviewDecision } from '../types/index.js';
import { buildActivityStatement, buildGuardedActivityStatement } from './activityService.js';
import { getEffectiveRoles } from './effectiveRoles.js';

export const DEFAULT_REVIEW_CHECKLIST: ReviewChecklistItem[] = [
  { id: 'chk_scope', label: 'Correct task and scope alignment', passed: false },
  { id: 'chk_changeset', label: 'UVCS Changeset reference recorded and valid', passed: false },
  { id: 'chk_code', label: 'Relevant source code & shaders inspected', passed: false },
  { id: 'chk_criteria', label: 'All task acceptance criteria verified', passed: false },
  { id: 'chk_edge_cases', label: 'Edge cases and error states tested', passed: false },
  { id: 'chk_console', label: 'No new Unity Console warnings or runtime errors', passed: false },
  { id: 'chk_tests', label: 'Automated test suite results verified', passed: false },
  { id: 'chk_evidence', label: 'Visual/log evidence inspected and accessible', passed: false },
  { id: 'chk_integration', label: 'Integration requirements & dependencies satisfied', passed: false }
];

export async function createReviewRequest(
  data: {
    taskId: string;
    developerId: string;
    reviewerId: string;
    changesetId?: string | null;
    checklist?: ReviewChecklistItem[];
  },
  requesterId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<Review> {
  const db = asDb(dbInput);
  // Check self-review restriction on creation
  if (data.reviewerId === data.developerId) {
    throw new Error('Self-review violation: A developer cannot be assigned to review their own work.');
  }

  const reviewId = `rev_${Date.now()}_${uuidv4().slice(0, 8)}`;
  const now = new Date().toISOString();
  const checklist = data.checklist || DEFAULT_REVIEW_CHECKLIST;
  const checklistJson = JSON.stringify(checklist);

  const task = await db.get<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [data.taskId]);

  const activityStmt = buildActivityStatement({
    actorId: requesterId,
    action: 'review_requested',
    relatedTaskId: data.taskId,
    previousValue: task?.status || null,
    newValue: 'Ready for Review',
    source: 'review',
    metadata: { reviewId, reviewerId: data.reviewerId, developerId: data.developerId }
  });

  const notifId = `notif_${Date.now()}_${uuidv4().slice(0, 8)}`;
  const notifNow = new Date().toISOString();

  const statements: DbBatchStatement[] = [
    {
      sql: `
        INSERT INTO reviews (
          id, task_id, developer_id, reviewer_id, changeset_id,
          checklist_json, decision, findings, required_fixes, created_at, decision_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'Pending', null, null, ?, null)
      `,
      params: [
        reviewId,
        data.taskId,
        data.developerId,
        data.reviewerId,
        data.changesetId || null,
        checklistJson,
        now
      ]
    },
    {
      sql: `
        UPDATE tasks
        SET status = ?, updated_at = ?
        WHERE id = ? AND status IN ('In Progress', 'Changes Requested', 'Backlog')
      `,
      params: ['Ready for Review', now, data.taskId]
    },
    activityStmt,
    {
      sql: `
        INSERT INTO notifications (id, user_id, type, title, message, related_task_id, is_read, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      `,
      params: [
        notifId,
        data.reviewerId,
        'review_requested',
        'Review Requested',
        `You were assigned as reviewer for task ${data.taskId}`,
        data.taskId,
        notifNow
      ]
    }
  ];

  await db.batch(statements);

  return {
    id: reviewId,
    task_id: data.taskId,
    developer_id: data.developerId,
    reviewer_id: data.reviewerId,
    changeset_id: data.changesetId || null,
    checklist_json: checklistJson,
    decision: 'Pending',
    findings: null,
    required_fixes: null,
    created_at: now,
    decision_at: null
  };
}

export async function submitReviewDecision(
  reviewId: string,
  data: {
    decision: ReviewDecision;
    findings?: string | null;
    requiredFixes?: string | null;
    checklist?: ReviewChecklistItem[];
  },
  reviewerId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<any> {
  const db = asDb(dbInput);
  const review = await db.get<any>('SELECT * FROM reviews WHERE id = ?', [reviewId]);

  if (!review) {
    throw new Error(`Review ${reviewId} not found.`);
  }

  // SELF-APPROVAL REJECTION CHECK
  if (reviewerId === review.developer_id) {
    const err: any = new Error('Self-approval rejected! Developers cannot approve their own work.');
    err.statusCode = 403;
    throw err;
  }

  const task = await db.get<{ workspace_id: string | null }>(
    'SELECT workspace_id FROM tasks WHERE id = ?',
    [review.task_id]
  );
  const workspaceId = task?.workspace_id || 'ws_cindermarch';
  const effectiveRoles = await getEffectiveRoles(reviewerId, workspaceId, db);

  // An inactive or missing membership carries no review authority at all.
  if (effectiveRoles.size === 0) {
    const err: any = new Error('Unauthorized: You are not the assigned reviewer or an authorized reviewer.');
    err.statusCode = 403;
    throw err;
  }

  // If reviewerId does not match assigned reviewer_id, ensure reviewer has admin/reviewer authority
  if (review.reviewer_id !== reviewerId) {
    const isAuthorizedReviewer =
      effectiveRoles.has('reviewer') ||
      effectiveRoles.has('admin') ||
      effectiveRoles.has('super_admin') ||
      effectiveRoles.has('owner');

    if (!isAuthorizedReviewer) {
      const err: any = new Error('Unauthorized: You are not the assigned reviewer or an authorized reviewer.');
      err.statusCode = 403;
      throw err;
    }
  }

  // Validate explanation when Changes Requested
  if (data.decision === 'Changes Requested' && !data.findings?.trim() && !data.requiredFixes?.trim()) {
    throw new Error('A detailed explanation or list of required fixes is mandatory when requesting changes.');
  }

  const now = new Date().toISOString();
  const checklistJson = data.checklist ? JSON.stringify(data.checklist) : review.checklist_json;
  const reviewGuardClause = 'EXISTS (SELECT 1 FROM reviews WHERE id = ? AND decision = ? AND decision_at = ?)';
  const reviewGuardParams = [reviewId, data.decision, now];

  const statements: DbBatchStatement[] = [
    {
      sql: `
        UPDATE reviews
        SET decision = ?, findings = ?, required_fixes = ?, checklist_json = ?, reviewer_id = ?, decision_at = ?
        WHERE id = ? AND decision = 'Pending'
      `,
      params: [
        data.decision,
        data.findings?.trim() || null,
        data.requiredFixes?.trim() || null,
        checklistJson,
        reviewerId,
        now,
        reviewId
      ]
    }
  ];

  if (data.decision === 'Approved') {
    statements.push({
      sql: `
        UPDATE tasks
        SET status = 'Ready to Integrate', updated_at = ?
        WHERE id = ? AND status = 'Ready for Review' AND ${reviewGuardClause}
      `,
      params: [now, review.task_id, ...reviewGuardParams]
    });
  } else if (data.decision === 'Changes Requested') {
    statements.push({
      sql: `
        UPDATE tasks
        SET status = 'Changes Requested', updated_at = ?
        WHERE id = ? AND status = 'Ready for Review' AND ${reviewGuardClause}
      `,
      params: [now, review.task_id, ...reviewGuardParams]
    });
  } else if (data.decision === 'Rejected') {
    statements.push({
      sql: `
        UPDATE tasks
        SET status = 'Blocked', updated_at = ?
        WHERE id = ? AND status = 'Ready for Review' AND ${reviewGuardClause}
      `,
      params: [now, review.task_id, ...reviewGuardParams]
    });
  }

  // Record audit activity
  const actionName =
    data.decision === 'Approved'
      ? 'review_approved'
      : data.decision === 'Changes Requested'
      ? 'changes_requested'
      : 'review_rejected';

  statements.push(
    buildGuardedActivityStatement(
      {
        actorId: reviewerId,
        action: actionName,
        relatedTaskId: review.task_id,
        previousValue: review.decision,
        newValue: data.decision,
        source: 'review',
        metadata: { reviewId, findings: data.findings, requiredFixes: data.requiredFixes }
      },
      reviewGuardClause,
      reviewGuardParams
    )
  );

  const notifId = `notif_${Date.now()}_${uuidv4().slice(0, 8)}`;
  const notifNow = new Date().toISOString();
  statements.push({
    sql: `
      INSERT INTO notifications (id, user_id, type, title, message, related_task_id, is_read, created_at)
      SELECT ?, ?, ?, ?, ?, ?, 0, ?
      WHERE ${reviewGuardClause}
    `,
    params: [
      notifId,
      review.developer_id,
      'review_decision',
      `Review ${data.decision}`,
      `Review for ${review.task_id} has been marked: ${data.decision}`,
      review.task_id,
      notifNow,
      ...reviewGuardParams
    ]
  });

  const results = await db.batch(statements);
  if (results[0].changes !== 1) {
    const err: any = new Error(`Review ${reviewId} has already been decided.`);
    err.statusCode = 409;
    throw err;
  }

  return await getReviewById(reviewId, db);
}

export async function getReviews(
  filters: {
    taskId?: string;
    decision?: string;
    reviewerId?: string;
    developerId?: string;
  } = {},
  dbInput: Db | DatabaseSync = getDb()
): Promise<any[]> {
  const db = asDb(dbInput);
  const conditions: string[] = [];
  const params: any[] = [];

  if (filters.taskId) {
    conditions.push('r.task_id = ?');
    params.push(filters.taskId);
  }
  if (filters.decision) {
    conditions.push('r.decision = ?');
    params.push(filters.decision);
  }
  if (filters.reviewerId) {
    conditions.push('r.reviewer_id = ?');
    params.push(filters.reviewerId);
  }
  if (filters.developerId) {
    conditions.push('r.developer_id = ?');
    params.push(filters.developerId);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const rows = await db.all<any>(`
    SELECT 
      r.*,
      t.title as task_title,
      t.priority as task_priority,
      t.status as task_status,
      u_dev.display_name as developer_name,
      u_dev.username as developer_username,
      u_rev.display_name as reviewer_name,
      u_rev.username as reviewer_username,
      cs.changeset_id as cs_identifier,
      cs.comment as cs_comment
    FROM reviews r
    JOIN tasks t ON r.task_id = t.id
    JOIN users u_dev ON r.developer_id = u_dev.id
    JOIN users u_rev ON r.reviewer_id = u_rev.id
    LEFT JOIN uvcs_changesets cs ON r.changeset_id = cs.id
    ${whereClause}
    ORDER BY r.created_at DESC
  `, params);

  return rows.map((row: any) => ({
    ...row,
    checklist: JSON.parse(row.checklist_json || '[]')
  }));
}

export async function getReviewById(
  reviewId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<any> {
  const db = asDb(dbInput);
  const row = await db.get<any>(`
    SELECT 
      r.*,
      t.title as task_title,
      t.priority as task_priority,
      t.status as task_status,
      u_dev.display_name as developer_name,
      u_dev.username as developer_username,
      u_rev.display_name as reviewer_name,
      u_rev.username as reviewer_username,
      cs.changeset_id as cs_identifier,
      cs.comment as cs_comment
    FROM reviews r
    JOIN tasks t ON r.task_id = t.id
    JOIN users u_dev ON r.developer_id = u_dev.id
    JOIN users u_rev ON r.reviewer_id = u_rev.id
    LEFT JOIN uvcs_changesets cs ON r.changeset_id = cs.id
    WHERE r.id = ?
  `, [reviewId]);

  if (!row) return null;
  return {
    ...row,
    checklist: JSON.parse(row.checklist_json || '[]')
  };
}
