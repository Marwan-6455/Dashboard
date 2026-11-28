import { Router, Response } from 'express';
import { AuthenticatedRequest, authMiddleware } from '../middleware/auth.js';
import { getActivities } from '../services/activityService.js';
import { asyncHandler } from '../utils/asyncHandler.js';

export const activityRouter = Router();

activityRouter.use(authMiddleware);

activityRouter.get('/', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { taskId, actorId, source, limit, offset } = req.query;

  const result = await getActivities({
    taskId: taskId as string,
    actorId: actorId as string,
    source: source as string,
    limit: limit ? parseInt(limit as string, 10) : 50,
    offset: offset ? parseInt(offset as string, 10) : 0
  });

  res.json(result);
}));
