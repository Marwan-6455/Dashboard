import { Router, Response } from 'express';
import { z } from 'zod';
import { AuthenticatedRequest, authMiddleware, checkWorkspaceSuspension, requireRole } from '../middleware/auth.js';
import {
  createTask,
  getTaskById,
  getTasks,
  updateTask,
  updateTaskStatus,
  addAcceptanceCriterion,
  toggleAcceptanceCriterion,
  addComment,
  deleteTask,
  requestDeadlineExtension,
  requestNewTask,
  getTaskRequests
} from '../services/taskService.js';
import { linkChangesetToTask, recordChangeset, unlinkChangesetFromTask } from '../services/uvcsService.js';
import { evaluateCompletionGates } from '../services/gateService.js';
import { extendTaskDeadline, exemptTaskDeadline } from '../services/strikeService.js';
import { TaskAuthService } from '../services/taskAuthService.js';
import { getDb } from '../db/connection.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { normalizeDeadlineInput } from '../utils/deadlineInput.js';

export const taskRouter = Router();

taskRouter.use(authMiddleware);
taskRouter.use(checkWorkspaceSuspension);

taskRouter.get('/', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const {
    status,
    ownerId,
    reviewerId,
    priority,
    tag,
    search,
    projectId,
    workspaceId,
    teamId,
    category,
    overdueOnly,
    myTasksOnly,
    sortBy,
    sortOrder
  } = req.query;

  // Always scope to user's active workspace; ignore ?workspaceId= query overrides
  const effectiveWorkspaceId = req.user?.workspace_id || 'ws_cindermarch';

  const tasks = await getTasks({
    status: status as string,
    ownerId: ownerId as string,
    reviewerId: reviewerId as string,
    priority: priority as string,
    tag: tag as string,
    search: search as string,
    projectId: projectId as string,
    workspaceId: effectiveWorkspaceId,
    teamId: teamId as string,
    category: category as string,
    overdueOnly: overdueOnly === 'true',
    myTasksUserId: myTasksOnly === 'true' ? req.user?.id : undefined,
    sortBy: sortBy as any,
    sortOrder: sortOrder as any
  });

  res.json({ tasks });
}));

taskRouter.get('/requests', requireRole(['owner', 'super_admin', 'admin', 'team_manager']), asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  // Workspace scoping comes from the authenticated user, never from the query.
  const workspaceId = req.user?.workspace_id || 'ws_cindermarch';
  const requests = await getTaskRequests(workspaceId);
  res.json({ requests });
}));

taskRouter.get('/:id', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const effectiveWorkspaceId = req.user?.workspace_id || 'ws_cindermarch';
  const task = await getTaskById(req.params.id);
  if (!task || (task.workspace_id || 'ws_cindermarch') !== effectiveWorkspaceId) {
    res.status(404).json({ error: `Task ${req.params.id} not found.` });
    return;
  }
  res.json({ task });
}));

taskRouter.get('/:id/gates', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const effectiveWorkspaceId = req.user?.workspace_id || 'ws_cindermarch';
  const task = await getTaskById(req.params.id);
  if (!task || (task.workspace_id || 'ws_cindermarch') !== effectiveWorkspaceId) {
    res.status(404).json({ error: `Task ${req.params.id} not found.` });
    return;
  }

  try {
    const gateStatus = await evaluateCompletionGates(req.params.id);
    res.json({ gateStatus });
  } catch (err: any) {
    res.status(404).json({ error: err.message });
  }
}));

const deadlineSchema = z
  .string()
  .nullable()
  .optional()
  .transform((val, ctx) => {
    if (val === undefined || val === null) {
      return val;
    }
    try {
      return normalizeDeadlineInput(val);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid deadline'
      });
      return z.NEVER;
    }
  });

const createTaskSchema = z.object({
  title: z.string().min(3, 'Title must be at least 3 characters').max(200, 'Title must be at most 200 characters'),
  description: z.string().min(5, 'Description must be at least 5 characters').max(10000, 'Description must be at most 10000 characters'),
  projectId: z.string().optional(),
  workspaceId: z.string().optional(),
  teamId: z.string().nullable().optional(),
  category: z.string().optional(),
  estimatedEffort: z.string().nullable().optional(),
  actualEffort: z.string().nullable().optional(),
  tags: z
    .array(z.string().max(50, 'Each tag must be at most 50 characters'))
    .max(20, 'At most 20 tags are allowed')
    .optional(),
  ownerId: z.string().nullable().optional(),
  reviewerId: z.string().nullable().optional(),
  priority: z.enum(['P0', 'P1', 'P2']).optional(),
  status: z.enum(['Backlog', 'In Progress']).optional(),
  deadline: deadlineSchema,
  acceptanceCriteria: z.array(z.string()).optional()
});

const updateTaskSchema = z.object({
  title: z.string().min(3, 'Title must be at least 3 characters').max(200, 'Title must be at most 200 characters').optional(),
  description: z.string().min(5, 'Description must be at least 5 characters').max(10000, 'Description must be at most 10000 characters').optional(),
  category: z.string().nullable().optional(),
  priority: z.enum(['P0', 'P1', 'P2']).optional(),
  teamId: z.string().nullable().optional(),
  ownerId: z.string().nullable().optional(),
  reviewerId: z.string().nullable().optional(),
  deadline: deadlineSchema,
  estimatedEffort: z.string().nullable().optional(),
  actualEffort: z.string().nullable().optional(),
  tags: z
    .array(z.string().max(50, 'Each tag must be at most 50 characters'))
    .max(20, 'At most 20 tags are allowed')
    .nullable()
    .optional(),
  isChangesetExempt: z.boolean().optional(),
  changesetExemptionReason: z.string().nullable().optional(),
  isTestExempt: z.boolean().optional(),
  testExemptionReason: z.string().nullable().optional(),
  isDeadlineExempt: z.boolean().optional(),
  deadlineExemptionReason: z.string().nullable().optional(),
  expectedUpdatedAt: z.string().optional()
});

taskRouter.post('/', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parseResult = createTaskSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ error: parseResult.error.errors[0].message });
    return;
  }

  const taskData = {
    ...parseResult.data,
    workspaceId: parseResult.data.workspaceId || req.user?.workspace_id || 'ws_cindermarch'
  };

  try {
    const task = await createTask(taskData, req.user!.id);
    res.status(201).json({ task });
  } catch (err: any) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
}));

taskRouter.patch('/:id', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parseResult = updateTaskSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ error: parseResult.error.errors[0].message });
    return;
  }

  try {
    const updated = await updateTask(
      req.params.id,
      parseResult.data,
      req.user!.id,
      undefined,
      parseResult.data.expectedUpdatedAt
    );
    res.json({ task: updated });
  } catch (err: any) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
}));

taskRouter.delete('/:id', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    await deleteTask(req.params.id, req.user!.id);
    res.json({ success: true, message: `Task ${req.params.id} deleted successfully.` });
  } catch (err: any) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
}));

const taskRequestSchema = z.object({
  title: z.string().trim().min(1, 'Title is required.'),
  description: z.string().trim().min(1, 'Description is required.'),
  teamId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  priority: z.enum(['P0', 'P1', 'P2']).optional().default('P2')
});

taskRouter.post('/request', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parseResult = taskRequestSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ error: parseResult.error.errors[0].message });
    return;
  }

  const { title, description, teamId, projectId, reason, priority } = parseResult.data;
  try {
    const result = await requestNewTask(req.user!.id, {
      title,
      description,
      teamId,
      projectId,
      reason,
      priority
    });
    res.status(201).json(result);
  } catch (err: any) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
}));

const updateTaskStatusSchema = z.object({
  status: z.enum([
    'Backlog',
    'In Progress',
    'Ready for Review',
    'Changes Requested',
    'Ready to Integrate',
    'Verified Complete',
    'Blocked'
  ]),
  expectedUpdatedAt: z.string().optional()
});

taskRouter.patch('/:id/status', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parseResult = updateTaskStatusSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ error: parseResult.error.errors[0].message });
    return;
  }

  try {
    const updated = await updateTaskStatus(
      req.params.id,
      parseResult.data.status,
      req.user!.id,
      undefined,
      parseResult.data.expectedUpdatedAt
    );
    res.json({ task: updated });
  } catch (err: any) {
    if (err.statusCode === 422) {
      res.status(422).json({
        error: err.message,
        gateStatus: err.gateStatus
      });
      return;
    }
    res.status(err.statusCode || 400).json({ error: err.message });
  }
}));

taskRouter.post('/:id/criteria', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { title } = req.body;
  if (!title || !title.trim()) {
    res.status(400).json({ error: 'Acceptance criterion title is required.' });
    return;
  }

  try {
    const criterion = await addAcceptanceCriterion(req.params.id, title, req.user!.id);
    res.status(201).json({ criterion });
  } catch (err: any) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
}));

taskRouter.patch('/:id/criteria/:critId', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { isSatisfied } = req.body;
  if (isSatisfied === undefined) {
    res.status(400).json({ error: 'isSatisfied boolean is required.' });
    return;
  }

  try {
    const updated = await toggleAcceptanceCriterion(req.params.critId, !!isSatisfied, req.user!.id, getDb(), req.params.id);
    res.json({ criterion: updated });
  } catch (err: any) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
}));

taskRouter.post('/:id/comments', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { content } = req.body;
  if (!content || !content.trim()) {
    res.status(400).json({ error: 'Comment content cannot be empty.' });
    return;
  }

  const existing = await getTaskById(req.params.id);
  if (!existing) {
    res.status(404).json({ error: `Task ${req.params.id} not found.` });
    return;
  }

  const comment = await addComment(req.params.id, req.user!.id, content);
  res.status(201).json({ comment });
}));

taskRouter.post('/:id/changesets', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { changesetId, rawChangesetId, comment, author, branch, repositoryId } = req.body;

  try {
    if (changesetId) {
      // Existing changeset UUID linking
      await linkChangesetToTask(req.params.id, changesetId, req.user!.id);
    } else if (rawChangesetId && comment && author) {
      // Record new manual changeset and link
      await recordChangeset(
        {
          repositoryId,
          changesetId: rawChangesetId,
          comment,
          author,
          branch,
          taskId: req.params.id
        },
        req.user!.id
      );
    } else {
      res.status(400).json({ error: 'Must provide either existing changesetId or new changeset details (rawChangesetId, comment, author).' });
      return;
    }

    const task = await getTaskById(req.params.id);
    res.json({ task });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
}));

taskRouter.delete('/:id/changesets/:changesetId', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    await unlinkChangesetFromTask(req.params.id, req.params.changesetId, req.user!.id);
    const task = await getTaskById(req.params.id);
    res.json({ task });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
}));

// POST /api/tasks/:id/request-extension (Permitted for assigned developers)
taskRouter.post('/:id/request-extension', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { requestedDeadline, reason } = req.body;
  if (!requestedDeadline || typeof reason !== 'string' || !reason.trim()) {
    res.status(400).json({ error: 'Both requestedDeadline and a documented reason are required.' });
    return;
  }

  let normalizedRequestedDeadline: string;
  try {
    normalizedRequestedDeadline = normalizeDeadlineInput(requestedDeadline);
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Invalid deadline' });
    return;
  }

  try {
    const result = await requestDeadlineExtension(req.params.id, req.user!.id, normalizedRequestedDeadline, reason.trim());
    res.json(result);
  } catch (err: any) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
}));

// POST /api/tasks/:id/extend-deadline (Managers and Admins only)
taskRouter.post('/:id/extend-deadline', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const rawDeadline = req.body.newDeadline || req.body.extendedDeadline;
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  if (!rawDeadline || !reason) {
    res.status(400).json({ error: 'Both newDeadline and a documented reason are required.' });
    return;
  }

  let normalizedDeadline: string;
  try {
    normalizedDeadline = normalizeDeadlineInput(rawDeadline);
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Invalid deadline' });
    return;
  }

  const existing = await getTaskById(req.params.id);
  if (!existing) {
    res.status(404).json({ error: `Task ${req.params.id} not found.` });
    return;
  }

  const perms = await TaskAuthService.getPermissions(req.user!.id, existing.workspace_id || 'ws_cindermarch');
  if (!perms.isActiveMember) {
    res.status(403).json({ error: 'Access denied: You are not an active member of this workspace.' });
    return;
  }

  if (perms.isDeveloper) {
    res.status(403).json({ error: 'Access denied: Developers cannot directly change task deadlines. Please submit an extension request.' });
    return;
  }

  if (perms.isTeamManager && existing.team_id && !perms.managedTeamIds.includes(existing.team_id)) {
    res.status(403).json({ error: 'Access denied: You are not authorized to change deadlines for this team.' });
    return;
  }

  if (perms.isTeamManager && existing.project_id && !perms.managedProjectIds.includes(existing.project_id)) {
    res.status(403).json({ error: 'Access denied: You are not authorized to manage tasks for this project.' });
    return;
  }

  try {
    const updated = await extendTaskDeadline(req.params.id, req.user!.id, normalizedDeadline, reason);
    res.json({ success: true, task: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
}));

// POST /api/tasks/:id/exempt-deadline (Admin/Owner only)
taskRouter.post('/:id/exempt-deadline', requireRole(['admin']), asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { reason } = req.body;
  if (!reason) {
    res.status(400).json({ error: 'A documented reason is required to exempt a task deadline.' });
    return;
  }

  try {
    const updated = await exemptTaskDeadline(req.params.id, req.user!.id, reason);
    res.json({ success: true, task: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
}));
