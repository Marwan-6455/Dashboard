import { Router, Response } from 'express';
import { MarketingService } from '../services/marketingService.js';
import { authMiddleware, AuthenticatedRequest } from '../middleware/auth.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { normalizeOptionalHttpUrl } from '../utils/safeUrl.js';

export const marketingRouter = Router();

// List marketing items
marketingRouter.get('/', authMiddleware, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { projectId, channel, status } = req.query;
    const items = await MarketingService.getMarketingItems({
      projectId: projectId as string,
      channel: channel as string,
      status: status as string
    });
    res.json({ items });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}));

// Get single item
marketingRouter.get('/:id', authMiddleware, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  try {
    const item = await MarketingService.getMarketingItemById(req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Marketing item not found.' });
      return;
    }
    res.json({ item });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}));

// Create item
marketingRouter.post('/', authMiddleware, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { project_id, campaign, channel, title, copy, creative_asset_ids_json, scheduled_date, status, external_url, deliverables } = req.body;
    if (!project_id || !campaign || !channel || !title || !copy) {
      res.status(400).json({ error: 'Missing required marketing fields: project_id, campaign, channel, title, copy.' });
      return;
    }

    const urlCheck = normalizeOptionalHttpUrl(external_url);
    if (!urlCheck.valid) {
      res.status(400).json({ error: urlCheck.error });
      return;
    }

    const id = `mkt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const item = await MarketingService.createMarketingItem({
      id,
      project_id,
      campaign,
      channel,
      title,
      copy,
      creative_asset_ids_json: creative_asset_ids_json || null,
      scheduled_date: scheduled_date || null,
      status: status || 'Idea',
      owner_id: req.user!.id,
      external_url: urlCheck.url,
      deliverables: deliverables || null
    });

    res.status(201).json({ item });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}));

// Update item
marketingRouter.patch('/:id', authMiddleware, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  try {
    const updates = { ...req.body };
    const hasExternalUrl = Object.prototype.hasOwnProperty.call(req.body, 'external_url');
    let clearExternalUrl = false;
    if (hasExternalUrl) {
      const urlCheck = normalizeOptionalHttpUrl(updates.external_url);
      if (!urlCheck.valid) {
        res.status(400).json({ error: urlCheck.error });
        return;
      }
      updates.external_url = urlCheck.url;
      clearExternalUrl = urlCheck.url === null;
    }
    const item = await MarketingService.updateMarketingItem(req.params.id, updates, { clearExternalUrl });
    if (!item) {
      res.status(404).json({ error: 'Marketing item not found.' });
      return;
    }
    res.json({ item });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}));
