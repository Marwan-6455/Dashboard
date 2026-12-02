import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { Priority, Task, TaskStatus } from '../types/index.js';
import { evaluateCompletionGates } from './gateService.js';
import { recordActivity, buildActivityStatement } from './activityService.js';
import { asDb } from '../db/sqliteDb.js';
import { createNotification } from './notificationService.js';
import { scheduleTaskReminders, cancelTaskReminders } from './reminderScheduler.js';
import { TaskAuthService, assertActiveMember } from './taskAuthService.js';
import { normalizeDeadlineInput } from '../utils/deadlineInput.js';
import { getDeadlineWindows } from '../utils/deadlineWindows.js';

export async function generateTaskId(
  projectIdOrDb?: string | any,
  maybeDb?: any
): Promise<string> {
  let projectId = 'terminal-6';
  let dbInput: Db | DatabaseSync;

  if (typeof projectIdOrDb === 'string') {
    projectId = projectIdOrDb;
    dbInput = maybeDb || getDb();
  } else if (projectIdOrDb && typeof projectIdOrDb === 'object') {
    dbInput = projectIdOrDb;
  } else {
    dbInput = maybeDb || getDb();
  }

  const db = asDb(dbInput);
  const prefix = projectId === 'eclipsed' ? 'ECL-ENG' : 'T6-ENG';
  const rows = await db.all<{ id: string }>('SELECT id FROM tasks WHERE id LIKE ?', [`${prefix}-%`]);

  let maxNumber = 0;
  for (const row of rows) {
    const suffix = row.id.slice(prefix.length + 1);
    if (/^\d+$/.test(suffix)) {
      maxNumber = Math.max(maxNumber, parseInt(suffix, 10));
    }
  }

  // Uniqueness under concurrency is enforced by the insert guard added in 12c.
  return `${prefix}-${String(maxNumber + 1).padStart(3, '0')}`;
}


export async function getTasks(
  filters: {
    status?: string;
    ownerId?: string;
    reviewerId?: string;
    priority?: string;
    tag?: string;
    search?: string;
    projectId?: string;
    workspaceId?: string;
    teamId?: string;
    category?: string;
    overdueOnly?: boolean;
    myTasksUserId?: string;
    sortBy?: 'priority' | 'deadline' | 'updated_at' | 'created_at';
    sortOrder?: 'ASC' | 'DESC';
  } = {},
  dbInput: Db | DatabaseSync = getDb()
): Promise<any[]> {
  const db = asDb(dbInput);
  const conditions: string[] = [];
  const params: any[] = [];

  if (filters.workspaceId) {
    conditions.push('(t.workspace_id = ? OR t.workspace_id IS NULL)');
    params.push(filters.workspaceId);
  }
  if (filters.teamId) {
    conditions.push('(t.team_id = ? OR tm.slug = ?)');
    params.push(filters.teamId, filters.teamId);
  }
  if (filters.category) {
    conditions.push('t.category = ?');
    params.push(filters.category);
  }
  if (filters.overdueOnly) {
    conditions.push(
      "(COALESCE(t.extended_deadline, t.deadline) IS NOT NULL AND COALESCE(t.extended_deadline, t.deadline) < ? AND t.status != 'Verified Complete')"
    );
    params.push(getDeadlineWindows().nowIso);
  }
  if (filters.myTasksUserId) {
    conditions.push('(t.owner_id = ? OR t.reviewer_id = ?)');
    params.push(filters.myTasksUserId, filters.myTasksUserId);
  }
  if (filters.status) {
    conditions.push('t.status = ?');
    params.push(filters.status);
  }
  if (filters.ownerId) {
    conditions.push('t.owner_id = ?');
    params.push(filters.ownerId);
  }
  if (filters.reviewerId) {
    conditions.push('t.reviewer_id = ?');
    params.push(filters.reviewerId);
  }
  if (filters.priority) {
    conditions.push('t.priority = ?');
    params.push(filters.priority);
  }
  if (filters.projectId) {
    conditions.push('t.project_id = ?');
    params.push(filters.projectId);
  }
  if (filters.tag) {
    conditions.push(
      "(t.tags_json IS NOT NULL AND json_valid(t.tags_json) AND EXISTS (SELECT 1 FROM json_each(t.tags_json) WHERE value = ?))"
    );
    params.push(filters.tag);
  }
  if (filters.search) {
    conditions.push(
      '(t.title LIKE ? OR t.description LIKE ? OR t.id LIKE ? OR (t.tags_json IS NOT NULL AND json_valid(t.tags_json) AND EXISTS (SELECT 1 FROM json_each(t.tags_json) WHERE LOWER(value) LIKE LOWER(?))))'
    );
    const searchTerm = `%${filters.search}%`;
    params.push(searchTerm, searchTerm, searchTerm, searchTerm);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const ALLOWED_SORT_COLUMNS = new Set(['priority', 'deadline', 'updated_at', 'created_at']);
  const ALLOWED_SORT_ORDERS = new Set(['ASC', 'DESC']);

  const requestedSortBy = (filters.sortBy || 'updated_at') as string;
  const requestedSortOrder = (filters.sortOrder || 'DESC') as string;

  const sortBy = ALLOWED_SORT_COLUMNS.has(requestedSortBy) ? requestedSortBy : 'updated_at';
  const sortOrder = ALLOWED_SORT_ORDERS.has(requestedSortOrder.toUpperCase())
    ? requestedSortOrder.toUpperCase()
    : 'DESC';

  const orderBy =
    sortBy === 'deadline'
      ? `CASE WHEN COALESCE(t.extended_deadline, t.deadline) IS NULL THEN 1 ELSE 0 END ASC, COALESCE(t.extended_deadline, t.deadline) ${sortOrder}, t.id ASC`
      : `t.${sortBy} ${sortOrder}, t.id ASC`;

  return await db.all(`
    SELECT 
      t.*,
      tm.name as team_name,
      tm.slug as team_slug,
      u_owner.display_name as owner_name,
      u_owner.username as owner_username,
      u_rev.display_name as reviewer_name,
      u_rev.username as reviewer_username,
      u_creator.display_name as creator_name,
      (SELECT COUNT(*) FROM task_acceptance_criteria tac WHERE tac.task_id = t.id) as criteria_total,
      (SELECT COUNT(*) FROM task_acceptance_criteria tac WHERE tac.task_id = t.id AND tac.is_satisfied = 1) as criteria_satisfied,
      (SELECT COUNT(*) FROM task_changesets tc WHERE tc.task_id = t.id) as changeset_count,
      (SELECT COUNT(*) FROM evidence e WHERE e.task_id = t.id) as evidence_count,
      (SELECT COUNT(*) FROM task_comments tc WHERE tc.task_id = t.id) as comment_count,
      (SELECT COUNT(*) FROM reviews r WHERE r.task_id = t.id) as review_count,
      (SELECT decision FROM reviews r WHERE r.task_id = t.id ORDER BY r.created_at DESC LIMIT 1) as latest_review_decision
    FROM tasks t
    LEFT JOIN teams tm ON t.team_id = tm.id
    LEFT JOIN users u_owner ON t.owner_id = u_owner.id
    LEFT JOIN users u_rev ON t.reviewer_id = u_rev.id
    LEFT JOIN users u_creator ON t.creator_id = u_creator.id
    ${whereClause}
    ORDER BY ${orderBy}
  `, params);
}

export async function getTaskRow(
  taskId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<Record<string, any> | null> {
  const db = asDb(dbInput);
  const row = await db.get<Record<string, any>>('SELECT * FROM tasks WHERE id = ?', [taskId]);
  return row ?? null;
}

export async function getTaskById(
  taskId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<any> {
  const db = asDb(dbInput);
  const task = await db.get<any>(`
    SELECT 
      t.*,
      tm.name as team_name,
      tm.slug as team_slug,
      u_owner.display_name as owner_name,
      u_owner.username as owner_username,
      u_rev.display_name as reviewer_name,
      u_rev.username as reviewer_username,
      u_creator.display_name as creator_name
    FROM tasks t
    LEFT JOIN teams tm ON t.team_id = tm.id
    LEFT JOIN users u_owner ON t.owner_id = u_owner.id
    LEFT JOIN users u_rev ON t.reviewer_id = u_rev.id
    LEFT JOIN users u_creator ON t.creator_id = u_creator.id
    WHERE t.id = ?
  `, [taskId]);
  if (!task) return null;

  const [criteria, changesets, reviews, evidence, testReports, comments, dependencies, blocks] =
    await Promise.all([
      db.all(`
        SELECT tac.*, u.display_name as satisfied_by_name
        FROM task_acceptance_criteria tac
        LEFT JOIN users u ON tac.satisfied_by = u.id
        WHERE tac.task_id = ?
        ORDER BY tac.created_at ASC
      `, [taskId]),
      db.all(`
        SELECT c.*, tc.created_at as linked_at, u.display_name as linked_by_name
        FROM uvcs_changesets c
        JOIN task_changesets tc ON c.id = tc.changeset_id
        JOIN users u ON tc.linked_by = u.id
        WHERE tc.task_id = ?
        ORDER BY tc.created_at DESC
      `, [taskId]),
      db.all(`
        SELECT r.*, u_dev.display_name as developer_name, u_rev.display_name as reviewer_name
        FROM reviews r
        JOIN users u_dev ON r.developer_id = u_dev.id
        JOIN users u_rev ON r.reviewer_id = u_rev.id
        WHERE r.task_id = ?
        ORDER BY r.created_at DESC
      `, [taskId]),
      db.all(`
        SELECT e.*, u.display_name as uploader_name
        FROM evidence e
        JOIN users u ON e.uploader_id = u.id
        WHERE e.task_id = ?
        ORDER BY e.created_at DESC
      `, [taskId]),
      db.all(`
        SELECT r.*, u.display_name as creator_name
        FROM test_reports r
        LEFT JOIN users u ON r.created_by = u.id
        WHERE r.task_id = ?
           OR r.revision IN (SELECT changeset_id FROM uvcs_changesets WHERE id IN (SELECT changeset_id FROM task_changesets WHERE task_id = ?))
        ORDER BY r.created_at DESC
      `, [taskId, taskId]),
      db.all(`
        SELECT c.*, u.display_name as user_name, u.username as user_username
        FROM task_comments c
        JOIN users u ON c.user_id = u.id
        WHERE c.task_id = ?
        ORDER BY c.created_at ASC
      `, [taskId]),
      db.all(`
        SELECT td.*, t.title as depends_on_title, t.status as depends_on_status
        FROM task_dependencies td
        JOIN tasks t ON td.depends_on_task_id = t.id
        WHERE td.task_id = ?
      `, [taskId]),
      db.all(`
        SELECT td.*, t.id as blocked_task_id, t.title as blocked_task_title, t.status as blocked_task_status
        FROM task_dependencies td
        JOIN tasks t ON td.task_id = t.id
        WHERE td.depends_on_task_id = ?
      `, [taskId])
    ]);

  task.acceptance_criteria = criteria;
  task.changesets = changesets;
  task.reviews = reviews.map((r: any) => ({
    ...r,
    checklist: JSON.parse(r.checklist_json || '[]')
  }));
  task.evidence = evidence;
  task.test_reports = testReports;
  task.comments = comments;
  task.dependencies = dependencies;
  task.blocks = blocks;

  // Evaluate gates
  task.completion_gate_status = await evaluateCompletionGates(taskId, db);

  return task;
}

export async function createTask(
  data: {
    title: string;
    description: string;
    projectId?: string;
    workspaceId?: string | null;
    teamId?: string | null;
    category?: string | null;
    estimatedEffort?: string | null;
    actualEffort?: string | null;
    tags?: string[] | null;
    ownerId?: string | null;
    reviewerId?: string | null;
    priority?: Priority;
    status?: TaskStatus;
    deadline?: string | null;
    acceptanceCriteria?: string[];
  },
  creatorId: string,
  db = getDb()
): Promise<any> {
  const auth = await TaskAuthService.verifyCanCreateTask(creatorId, data, db);
  if (!auth.allowed) {
    const err: any = new Error(auth.error);
    err.statusCode = auth.statusCode || 403;
    throw err;
  }

  const projectId = data.projectId || 'terminal-6';
  const id = await generateTaskId(projectId, db);
  const now = new Date().toISOString();

  let workspaceId = data.workspaceId || null;
  if (!workspaceId) {
    try {
      const wsCheck = db.prepare("SELECT id FROM workspaces WHERE id = 'ws_cindermarch'").get();
      if (wsCheck) {
        workspaceId = 'ws_cindermarch';
      }
    } catch {
      // Table might not exist or empty
    }
  }
  const category = data.category || 'Gameplay';
  const priority = data.priority || 'P1';
  const status = data.status || 'Backlog';
  if (status !== 'Backlog' && status !== 'In Progress') {
    const err: any = new Error("Tasks can only be created with status 'Backlog' or 'In Progress'.");
    err.statusCode = 400;
    throw err;
  }

  let normalizedDeadline: string | null = null;
  if (typeof data.deadline === 'string') {
    try {
      normalizedDeadline = normalizeDeadlineInput(data.deadline);
    } catch (err: any) {
      const badErr: any = new Error(err?.message || 'Invalid deadline');
      badErr.statusCode = 400;
      throw badErr;
    }
  }

  const tagsJson = data.tags ? JSON.stringify(data.tags) : null;

  const stmt = db.prepare(`
    INSERT INTO tasks (
      id, title, description, project_id, workspace_id, team_id, category,
      estimated_effort, actual_effort, tags_json, last_edited_by,
      owner_id, reviewer_id, priority, status, deadline, creator_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    data.title,
    data.description || '',
    projectId,
    workspaceId,
    data.teamId || null,
    category,
    data.estimatedEffort || null,
    data.actualEffort || null,
    tagsJson,
    creatorId,
    data.ownerId || null,
    data.reviewerId || null,
    priority,
    status,
    normalizedDeadline,
    creatorId,
    now,
    now
  );

  // Add acceptance criteria if provided
  if (data.acceptanceCriteria && Array.isArray(data.acceptanceCriteria)) {
    const tacStmt = db.prepare(`
      INSERT INTO task_acceptance_criteria (id, task_id, title, is_satisfied, created_at)
      VALUES (?, ?, ?, 0, ?)
    `);
    for (const title of data.acceptanceCriteria) {
      if (title.trim()) {
        tacStmt.run(`tac_${uuidv4().slice(0, 8)}`, id, title.trim(), now);
      }
    }
  }

  await recordActivity(
    creatorId,
    'task_created',
    id,
    null,
    status,
    'application',
    { title: data.title, priority, ownerId: data.ownerId, category },
    db
  );

  // Schedule persistent deadline reminders if deadline provided
  if (normalizedDeadline) {
    await scheduleTaskReminders(id, normalizedDeadline, workspaceId, db);
  }

  if (data.ownerId && data.ownerId !== creatorId) {
    await createNotification(
      data.ownerId,
      'task_assigned',
      'New Task Assigned',
      `You were assigned to ${id}: ${data.title}`,
      id,
      db
    );
  }

  return await getTaskById(id, db);
}

export async function updateTask(
  taskId: string,
  updates: Partial<{
    title: string;
    description: string;
    workspaceId: string | null;
    teamId: string | null;
    category: string | null;
    estimatedEffort: string | null;
    actualEffort: string | null;
    tags: string[] | null;
    ownerId: string | null;
    reviewerId: string | null;
    priority: Priority;
    deadline: string | null;
    isChangesetExempt: boolean;
    changesetExemptionReason: string | null;
    changesetExemptApprovedBy: string | null;
    isTestExempt: boolean;
    testExemptionReason: string | null;
    testExemptApprovedBy: string | null;
    isDeadlineExempt: boolean;
    deadlineExemptionReason: string | null;
    deadlineExemptApprovedBy: string | null;
    extendedDeadline: string | null;
    deadlineExtensionReason: string | null;
    deadlineExtensionApprovedBy: string | null;
  }>,
  actorId: string,
  db = getDb()
): Promise<any> {
  const existing = await getTaskRow(taskId, db);
  if (!existing) {
    const err: any = new Error(`Task ${taskId} not found.`);
    err.statusCode = 404;
    throw err;
  }

  const auth = await TaskAuthService.verifyCanEditTask(actorId, existing, updates, db);
  if (!auth.allowed) {
    const err: any = new Error(auth.error);
    err.statusCode = auth.statusCode || 403;
    throw err;
  }

  const now = new Date().toISOString();
  const tagsJson = updates.tags !== undefined ? (updates.tags ? JSON.stringify(updates.tags) : null) : existing.tags_json;

  let nextDeadline: string | null = existing.deadline;
  if (updates.deadline !== undefined) {
    if (updates.deadline === null) {
      nextDeadline = null;
    } else {
      try {
        nextDeadline = normalizeDeadlineInput(updates.deadline);
      } catch (err: any) {
        const badErr: any = new Error(err?.message || 'Invalid deadline');
        badErr.statusCode = 400;
        throw badErr;
      }
    }
  }

  const resolveExemption = (
    flag: boolean | undefined,
    reasonInput: string | null | undefined,
    approvedByInput: string | null | undefined,
    existingFlag: unknown,
    existingReason: string | null,
    existingApprovedBy: string | null
  ): { reason: string | null; approvedBy: string | null } => {
    const wasExempt = Boolean(existingFlag);
    if (flag === true) {
      const effectiveReason = reasonInput !== undefined ? reasonInput : existingReason;
      if (typeof effectiveReason !== 'string' || !effectiveReason.trim()) {
        const badErr: any = new Error('A documented reason is required when enabling an exemption.');
        badErr.statusCode = 400;
        throw badErr;
      }
      return {
        reason: effectiveReason.trim(),
        approvedBy: wasExempt ? (existingApprovedBy ?? actorId) : actorId
      };
    }
    if (flag === false) {
      return { reason: null, approvedBy: null };
    }
    return {
      reason: reasonInput !== undefined ? reasonInput : existingReason,
      approvedBy: approvedByInput !== undefined ? approvedByInput : existingApprovedBy
    };
  };

  const changesetEx = resolveExemption(
    updates.isChangesetExempt,
    updates.changesetExemptionReason,
    updates.changesetExemptApprovedBy,
    existing.is_changeset_exempt,
    existing.changeset_exemption_reason,
    existing.changeset_exempt_approved_by
  );
  const testEx = resolveExemption(
    updates.isTestExempt,
    updates.testExemptionReason,
    updates.testExemptApprovedBy,
    existing.is_test_exempt,
    existing.test_exemption_reason,
    existing.test_exempt_approved_by
  );
  const deadlineEx = resolveExemption(
    updates.isDeadlineExempt,
    updates.deadlineExemptionReason,
    updates.deadlineExemptApprovedBy,
    existing.is_deadline_exempt,
    existing.deadline_exemption_reason,
    existing.deadline_exempt_approved_by
  );

  const stmt = db.prepare(`
    UPDATE tasks SET
      title = COALESCE(?, title),
      description = COALESCE(?, description),
      workspace_id = COALESCE(?, workspace_id),
      team_id = ?,
      category = COALESCE(?, category),
      estimated_effort = COALESCE(?, estimated_effort),
      actual_effort = COALESCE(?, actual_effort),
      tags_json = ?,
      last_edited_by = ?,
      owner_id = ?,
      reviewer_id = ?,
      priority = COALESCE(?, priority),
      deadline = ?,
      is_changeset_exempt = COALESCE(?, is_changeset_exempt),
      changeset_exemption_reason = ?,
      changeset_exempt_approved_by = ?,
      is_test_exempt = COALESCE(?, is_test_exempt),
      test_exemption_reason = ?,
      test_exempt_approved_by = ?,
      is_deadline_exempt = COALESCE(?, is_deadline_exempt),
      deadline_exemption_reason = ?,
      deadline_exempt_approved_by = ?,
      extended_deadline = ?,
      deadline_extension_reason = ?,
      deadline_extension_approved_by = ?,
      updated_at = ?
    WHERE id = ?
  `);

  stmt.run(
    updates.title ?? null,
    updates.description ?? null,
    updates.workspaceId ?? null,
    updates.teamId !== undefined ? updates.teamId : existing.team_id,
    updates.category ?? null,
    updates.estimatedEffort ?? null,
    updates.actualEffort ?? null,
    tagsJson,
    actorId,
    updates.ownerId !== undefined ? updates.ownerId : existing.owner_id,
    updates.reviewerId !== undefined ? updates.reviewerId : existing.reviewer_id,
    updates.priority ?? null,
    nextDeadline,
    updates.isChangesetExempt !== undefined ? (updates.isChangesetExempt ? 1 : 0) : null,
    changesetEx.reason,
    changesetEx.approvedBy,
    updates.isTestExempt !== undefined ? (updates.isTestExempt ? 1 : 0) : null,
    testEx.reason,
    testEx.approvedBy,
    updates.isDeadlineExempt !== undefined ? (updates.isDeadlineExempt ? 1 : 0) : null,
    deadlineEx.reason,
    deadlineEx.approvedBy,
    updates.extendedDeadline !== undefined ? updates.extendedDeadline : existing.extended_deadline,
    updates.deadlineExtensionReason !== undefined ? updates.deadlineExtensionReason : existing.deadline_extension_reason,
    updates.deadlineExtensionApprovedBy !== undefined ? updates.deadlineExtensionApprovedBy : existing.deadline_extension_approved_by,
    now,
    taskId
  );

  // If task had reassignment_required and owner was changed, clear reassignment_required
  if (existing.reassignment_required === 1 && updates.ownerId !== undefined && updates.ownerId !== existing.owner_id) {
    db.prepare('UPDATE tasks SET reassignment_required = 0, reassignment_reason = NULL WHERE id = ?').run(taskId);
  }

  // Check changed fields and record activity & notifications
  if (updates.priority && updates.priority !== existing.priority) {
    await recordActivity(actorId, 'priority_changed', taskId, existing.priority, updates.priority, 'application', null, db);
  }

  // Handle deadline change & persistent reminder recalculation
  if (updates.deadline !== undefined && nextDeadline !== existing.deadline) {
    await recordActivity(actorId, 'deadline_changed', taskId, existing.deadline, nextDeadline, 'application', null, db);
    await scheduleTaskReminders(taskId, nextDeadline, existing.workspace_id, db);
  }

  if (updates.ownerId !== undefined && updates.ownerId !== existing.owner_id) {
    await recordActivity(actorId, 'task_assigned', taskId, existing.owner_id, updates.ownerId, 'application', null, db);
    if (updates.ownerId && updates.ownerId !== actorId) {
      await createNotification(
        updates.ownerId,
        'task_assigned',
        'Task Assigned to You',
        `You were assigned to ${taskId}: ${existing.title}`,
        taskId,
        db
      );
    }
  }

  return await getTaskById(taskId, db);
}

export async function updateTaskStatus(
  taskId: string,
  newStatus: TaskStatus,
  actorId: string,
  db = getDb()
): Promise<any> {
  const existing = await getTaskRow(taskId, db);
  if (!existing) {
    throw new Error(`Task ${taskId} not found.`);
  }

  if (existing.status === newStatus) {
    return await getTaskById(taskId, db);
  }

  // Developer assignment verification: developers can only change status of tasks assigned to them (or tasks they review)
  const perms = await TaskAuthService.getPermissions(actorId, existing.workspace_id || 'ws_cindermarch', db);
  assertActiveMember(perms);
  if (perms.isDeveloper) {
    if (existing.owner_id !== actorId && existing.reviewer_id !== actorId) {
      const err: any = new Error('Access denied: You are only permitted to update the status of tasks assigned to you.');
      err.statusCode = 403;
      throw err;
    }
    if (existing.status === 'Verified Complete') {
      const err: any = new Error('Access denied: Developers cannot reopen a Verified Complete task.');
      err.statusCode = 403;
      throw err;
    }
    if (!['Backlog', 'In Progress', 'Ready for Review', 'Blocked'].includes(newStatus)) {
      const err: any = new Error('Access denied: Developers can only set status to Backlog, In Progress, Ready for Review, or Blocked.');
      err.statusCode = 403;
      throw err;
    }
  }

  const now = new Date().toISOString();

  // COMPLETION GATE VALIDATION
  if (newStatus === 'Verified Complete') {
    const gateStatus = await evaluateCompletionGates(taskId, db);
    if (!gateStatus.passed) {
      const errorMsg = `Task ${taskId} cannot be marked Verified Complete. Unmet verification gates:\n` +
        gateStatus.reasons.map((r, i) => `${i + 1}. ${r}`).join('\n');
      const err: any = new Error(errorMsg);
      err.statusCode = 422;
      err.gateStatus = gateStatus;
      throw err;
    }
  }

  // Handle completion timestamp
  const completedAt = newStatus === 'Verified Complete' ? now : (existing.status === 'Verified Complete' ? null : existing.completed_at);

  const stmt = db.prepare(`
    UPDATE tasks 
    SET status = ?, completed_at = ?, updated_at = ?
    WHERE id = ?
  `);
  stmt.run(newStatus, completedAt, now, taskId);

  // If reopened, record special activity
  if (existing.status === 'Verified Complete' && newStatus !== 'Verified Complete') {
    await recordActivity(actorId, 'task_reopened', taskId, existing.status, newStatus, 'application', null, db);
  } else if (newStatus === 'Verified Complete') {
    // Cancel obsolete reminders upon verified completion
    await cancelTaskReminders(taskId, db);

    await recordActivity(actorId, 'task_verified_complete', taskId, existing.status, newStatus, 'application', { completionGatesPassed: true }, db);
    if (existing.creator_id && existing.creator_id !== actorId) {
      await createNotification(
        existing.creator_id,
        'task_completed',
        'Task Verified Complete',
        `Task ${taskId} (${existing.title}) has passed all completion gates and is Verified Complete.`,
        taskId,
        db
      );
    }
  } else if (newStatus === 'Blocked') {
    await recordActivity(actorId, 'status_changed', taskId, existing.status, newStatus, 'application', null, db);
  } else {
    await recordActivity(actorId, 'status_changed', taskId, existing.status, newStatus, 'application', null, db);
  }

  return await getTaskById(taskId, db);
}

export async function addAcceptanceCriterion(taskId: string, title: string, actorId?: string, db = getDb()): Promise<any> {
  if (actorId) {
    const existing = await getTaskRow(taskId, db);
    if (existing) {
      const perms = await TaskAuthService.getPermissions(actorId, existing.workspace_id || 'ws_cindermarch', db);
      assertActiveMember(perms);
      if (perms.isDeveloper) {
        const err: any = new Error('Access denied: Developers are not permitted to edit task definitions or acceptance criteria.');
        err.statusCode = 403;
        throw err;
      }
    }
  }

  const now = new Date().toISOString();
  const id = `tac_${uuidv4().slice(0, 8)}`;
  const stmt = db.prepare(`
    INSERT INTO task_acceptance_criteria (id, task_id, title, is_satisfied, created_at)
    VALUES (?, ?, ?, 0, ?)
  `);
  stmt.run(id, taskId, title.trim(), now);
  return { id, task_id: taskId, title: title.trim(), is_satisfied: 0, created_at: now };
}

export async function toggleAcceptanceCriterion(
  criterionId: string,
  isSatisfied: boolean,
  actorId: string,
  db = getDb(),
  expectedTaskId?: string
): Promise<any> {
  const existingCrit = db.prepare('SELECT * FROM task_acceptance_criteria WHERE id = ?').get(criterionId) as any;
  if (!existingCrit || (expectedTaskId !== undefined && existingCrit.task_id !== expectedTaskId)) {
    const err: any = new Error('Acceptance criterion not found.');
    err.statusCode = 404;
    throw err;
  }

  const task = await getTaskRow(existingCrit.task_id, db);
  if (!task) {
    const err: any = new Error('Task not found.');
    err.statusCode = 404;
    throw err;
  }

  const perms = await TaskAuthService.getPermissions(actorId, task.workspace_id || 'ws_cindermarch', db);
  assertActiveMember(perms);

  const isOwnerOrReviewer = task.owner_id === actorId || task.reviewer_id === actorId;
  const isManagedByTeamManager =
    perms.isTeamManager &&
    (!task.team_id || perms.managedTeamIds.includes(task.team_id)) &&
    (!task.project_id || perms.managedProjectIds.includes(task.project_id));

  if (!isOwnerOrReviewer && !perms.canManageAll && !isManagedByTeamManager) {
    const err: any = new Error(
      'Access denied: Only the task owner, designated reviewer, or an authorized manager can update acceptance criteria.'
    );
    err.statusCode = 403;
    throw err;
  }

  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE task_acceptance_criteria
    SET is_satisfied = ?, satisfied_at = ?, satisfied_by = ?
    WHERE id = ?
  `);
  stmt.run(isSatisfied ? 1 : 0, isSatisfied ? now : null, isSatisfied ? actorId : null, criterionId);

  const getStmt = db.prepare('SELECT * FROM task_acceptance_criteria WHERE id = ?');
  const row = getStmt.get(criterionId) as any;

  if (row) {
    await recordActivity(
      actorId,
      'acceptance_criteria_updated',
      row.task_id,
      isSatisfied ? 'unsatisfied' : 'satisfied',
      isSatisfied ? 'satisfied' : 'unsatisfied',
      'application',
      { criterionTitle: row.title },
      db
    );
  }

  return row;
}

export async function addComment(taskId: string, userId: string, content: string, db = getDb()): Promise<any> {
  const id = `comm_${uuidv4().slice(0, 8)}`;
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO task_comments (id, task_id, user_id, content, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  stmt.run(id, taskId, userId, content.trim(), now);

  const getStmt = db.prepare(`
    SELECT c.*, u.display_name as user_name, u.username as user_username
    FROM task_comments c
    JOIN users u ON c.user_id = u.id
    WHERE c.id = ?
  `);
  const comment = getStmt.get(id);

  await recordActivity(userId, 'comment_added', taskId, null, null, 'application', { commentId: id }, db);

  const task = db.prepare('SELECT owner_id, title FROM tasks WHERE id = ?').get(taskId) as { owner_id: string | null; title: string } | undefined;
  if (task && task.owner_id && task.owner_id !== userId) {
    await createNotification(
      task.owner_id,
      'comment_added',
      'New Comment on Task',
      `New comment added to ${taskId}: "${content.slice(0, 40)}..."`,
      taskId,
      db
    );
  }

  return comment;
}

/**
 * Delete a task (Authorized administrators and permitted team managers only)
 */
export async function deleteTask(taskId: string, actorId: string, db = getDb()): Promise<{ success: boolean }> {
  const existing = await getTaskRow(taskId, db);
  if (!existing) {
    const err: any = new Error(`Task ${taskId} not found.`);
    err.statusCode = 404;
    throw err;
  }

  const auth = await TaskAuthService.verifyCanDeleteTask(actorId, existing, db);
  if (!auth.allowed) {
    const err: any = new Error(auth.error);
    err.statusCode = auth.statusCode || 403;
    throw err;
  }

  await cancelTaskReminders(taskId, db);

  db.prepare('DELETE FROM task_comments WHERE task_id = ?').run(taskId);
  db.prepare('DELETE FROM task_acceptance_criteria WHERE task_id = ?').run(taskId);
  db.prepare('DELETE FROM task_dependencies WHERE task_id = ? OR depends_on_task_id = ?').run(taskId, taskId);
  db.prepare('DELETE FROM task_changesets WHERE task_id = ?').run(taskId);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);

  await recordActivity(actorId, 'task_deleted', taskId, existing.title, null, 'application', null, db);

  return { success: true };
}

/**
 * Request a deadline extension (Permitted for assigned developers without directly altering deadline)
 */
export async function requestDeadlineExtension(
  taskId: string,
  actorId: string,
  requestedDeadline: string,
  reason: string,
  db = getDb()
): Promise<{ success: boolean; message: string }> {
  const existing = await getTaskRow(taskId, db);
  if (!existing) {
    const err: any = new Error(`Task ${taskId} not found.`);
    err.statusCode = 404;
    throw err;
  }

  const formattedDate = new Date(requestedDeadline).toLocaleDateString();
  const content = `📅 [DEADLINE EXTENSION REQUESTED] Proposed deadline: ${formattedDate}. Reason: ${reason.trim()}`;
  await addComment(taskId, actorId, content, db);

  await recordActivity(
    actorId,
    'deadline_extension_requested',
    taskId,
    existing.deadline,
    requestedDeadline,
    'application',
    { requestedDeadline, reason: reason.trim() },
    db
  );

  if (existing.creator_id && existing.creator_id !== actorId) {
    await createNotification(
      existing.creator_id,
      'deadline_warning',
      'Deadline Extension Requested',
      `Extension requested on ${taskId}: ${reason.trim()} (Proposed: ${formattedDate})`,
      taskId,
      db
    );
  }

  return {
    success: true,
    message: 'Deadline extension request submitted to team leadership for review.'
  };
}

/**
 * Request a new task assignment (Permitted for developers to request work from their Team Manager)
 */
export interface TaskRequestRecord {
  id: string;
  workspace_id: string;
  project_id: string | null;
  team_id: string | null;
  requester_id: string;
  title: string;
  description: string;
  reason: string | null;
  priority: Priority;
  status: string;
  created_at: string;
}

export async function requestNewTask(
  actorId: string,
  data: {
    title: string;
    description: string;
    teamId?: string | null;
    projectId?: string | null;
    reason?: string | null;
    priority?: Priority | null;
  },
  dbInput = getDb()
): Promise<{ success: boolean; message: string; request: TaskRequestRecord }> {
  const db = asDb(dbInput);

  const user = await db.get<{ display_name: string | null; workspace_id: string | null }>(
    'SELECT display_name, workspace_id FROM users WHERE id = ?',
    [actorId]
  );
  if (!user) {
    const err: any = new Error('Access denied: You are not an active member of this workspace.');
    err.statusCode = 403;
    throw err;
  }

  // The workspace always comes from the authenticated actor, never the client.
  const workspaceId = user.workspace_id || 'ws_cindermarch';
  const perms = await TaskAuthService.getPermissions(actorId, workspaceId, db);
  assertActiveMember(perms);

  const userName = user.display_name || 'Developer';
  const priority: Priority = data.priority || 'P2';

  let teamName: string | null = null;
  let managerId: string | null = null;

  if (data.teamId) {
    const team = await db.get<{
      id: string;
      name: string;
      manager_id: string | null;
      workspace_id: string | null;
      project_id: string | null;
    }>('SELECT id, name, manager_id, workspace_id, project_id FROM teams WHERE id = ?', [data.teamId]);

    // Missing teams and teams in another workspace share the same generic
    // response so cross-workspace record existence is never revealed.
    if (!team || (team.workspace_id || 'ws_cindermarch') !== workspaceId) {
      const err: any = new Error('Access denied: Invalid team or project scope for this workspace.');
      err.statusCode = 403;
      throw err;
    }

    if (data.projectId && team.project_id && team.project_id !== data.projectId) {
      const err: any = new Error('The selected team does not belong to the selected project.');
      err.statusCode = 400;
      throw err;
    }

    teamName = team.name;
    managerId = team.manager_id;
  }

  if (data.projectId) {
    const project = await db.get<{ id: string; workspace_id: string | null }>(
      'SELECT id, workspace_id FROM projects WHERE id = ?',
      [data.projectId]
    );
    if (!project || (project.workspace_id || 'ws_cindermarch') !== workspaceId) {
      const err: any = new Error('Access denied: Invalid team or project scope for this workspace.');
      err.statusCode = 403;
      throw err;
    }
  }

  const request: TaskRequestRecord = {
    id: `treq_${Date.now()}_${uuidv4().slice(0, 8)}`,
    workspace_id: workspaceId,
    project_id: data.projectId || null,
    team_id: data.teamId || null,
    requester_id: actorId,
    title: data.title,
    description: data.description,
    reason: data.reason || null,
    priority,
    status: 'pending',
    created_at: new Date().toISOString()
  };

  // The request and its activity record are committed together, so a failed
  // activity insert never leaves an orphaned request behind.
  await db.batch([
    {
      sql: `
        INSERT INTO task_requests (
          id, workspace_id, project_id, team_id, requester_id,
          title, description, reason, priority, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      params: [
        request.id,
        request.workspace_id,
        request.project_id,
        request.team_id,
        request.requester_id,
        request.title,
        request.description,
        request.reason,
        request.priority,
        request.status,
        request.created_at
      ]
    },
    buildActivityStatement({
      actorId,
      action: 'task_assignment_requested',
      relatedTaskId: null,
      previousValue: null,
      newValue: data.title,
      source: 'application',
      metadata: {
        requestId: request.id,
        title: data.title,
        description: data.description,
        teamId: data.teamId || null,
        projectId: data.projectId || null,
        reason: data.reason || null,
        priority
      }
    })
  ]);

  // Notify only after the transaction commits, and never fail the request
  // because best-effort notification delivery failed.
  if (managerId) {
    try {
      await createNotification(
        managerId,
        'task_assigned',
        'New Task Assignment Request',
        `${userName} requested a ${priority} task assignment in ${teamName}: "${data.title}"`,
        null,
        db
      );
    } catch (notifyErr: any) {
      console.error(
        '[TaskRequest] Notification delivery failed:',
        notifyErr?.name || 'Error',
        notifyErr?.message || String(notifyErr)
      );
    }
  }

  return {
    success: true,
    message: 'Task assignment request submitted to team leadership.',
    request
  };
}

export interface TaskRequestListItem extends TaskRequestRecord {
  requester_name: string | null;
  requester_username: string | null;
  team_name: string | null;
  project_name: string | null;
}

/**
 * Read-only leadership view of persisted task requests, scoped to a workspace.
 */
export async function getTaskRequests(
  workspaceId: string,
  dbInput = getDb()
): Promise<TaskRequestListItem[]> {
  const db = asDb(dbInput);

  return await db.all<TaskRequestListItem>(`
    SELECT
      tr.id,
      tr.workspace_id,
      tr.project_id,
      tr.team_id,
      tr.requester_id,
      tr.title,
      tr.description,
      tr.reason,
      tr.priority,
      tr.status,
      tr.created_at,
      u.display_name AS requester_name,
      u.username AS requester_username,
      tm.name AS team_name,
      p.name AS project_name
    FROM task_requests tr
    LEFT JOIN users u ON tr.requester_id = u.id
    LEFT JOIN teams tm ON tr.team_id = tm.id
    LEFT JOIN projects p ON tr.project_id = p.id
    WHERE tr.workspace_id = ?
    ORDER BY tr.created_at DESC, tr.id DESC
  `, [workspaceId]);
}
