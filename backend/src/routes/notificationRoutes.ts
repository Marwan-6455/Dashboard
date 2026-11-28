import { Router, Response } from 'express';
import { AuthenticatedRequest, authMiddleware } from '../middleware/auth.js';
import {
  getUserNotifications,
  getUnreadNotificationCount,
  markNotificationAsRead,
  markAllNotificationsAsRead
} from '../services/notificationService.js';
import { asyncHandler } from '../utils/asyncHandler.js';

export const notificationRouter = Router();

notificationRouter.use(authMiddleware);

// GET /api/notifications
notificationRouter.get('/', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const unreadOnly = req.query.unreadOnly === 'true';
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 30;
  const notifications = await getUserNotifications(req.user.id, unreadOnly, limit);
  const unreadCount = await getUnreadNotificationCount(req.user.id);

  res.json({
    notifications,
    unreadCount
  });
}));

// PATCH /api/notifications/:id/read
notificationRouter.patch('/:id/read', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const updated = await markNotificationAsRead(req.params.id, req.user.id);
  if (!updated) {
    res.status(404).json({ error: 'Notification not found or unauthorized' });
    return;
  }

  const unreadCount = await getUnreadNotificationCount(req.user.id);
  res.json({ success: true, unreadCount });
}));

// POST /api/notifications/read-all
notificationRouter.post('/read-all', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const updatedCount = await markAllNotificationsAsRead(req.user.id);
  res.json({ success: true, updatedCount, unreadCount: 0 });
}));
