import { Router, Response } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { AuthenticatedRequest, authMiddleware, checkWorkspaceSuspension } from '../middleware/auth.js';
import { uploadMiddleware } from '../middleware/upload.js';
import {
  createEvidence,
  deleteEvidence,
  getAuthorizedEvidenceById,
  getEvidence
} from '../services/evidenceService.js';
import { EvidenceType } from '../types/index.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { normalizeOptionalHttpUrl } from '../utils/safeUrl.js';

export const evidenceRouter = Router();

// Only these types are safe to render in the browser. Everything else — text,
// logs, archives, unknown or missing content types — is forced to download.
const INLINE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'video/mp4',
  'video/webm'
]);

evidenceRouter.use(authMiddleware);
evidenceRouter.use(checkWorkspaceSuspension);

function currentWorkspaceId(req: AuthenticatedRequest): string {
  return req.user?.workspace_id || 'ws_cindermarch';
}

function sendServiceError(res: Response, err: any): void {
  const statusCode = err?.statusCode || err?.status || 400;
  res.status(statusCode).json({ error: err?.message || 'Evidence request failed.' });
}

evidenceRouter.get('/', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { taskId, evidenceType } = req.query;
  const items = await getEvidence({
    taskId: taskId as string,
    evidenceType: evidenceType as string,
    workspaceId: currentWorkspaceId(req),
    userId: req.user!.id
  });
  res.json({ evidence: items });
}));

evidenceRouter.get('/:id', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const item = await getAuthorizedEvidenceById(req.params.id, req.user!.id, currentWorkspaceId(req));
    res.json({ evidence: item });
  } catch (err: any) {
    sendServiceError(res, err);
  }
}));

evidenceRouter.get('/:id/file', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  let item: any;
  try {
    item = await getAuthorizedEvidenceById(req.params.id, req.user!.id, currentWorkspaceId(req));
  } catch (err: any) {
    sendServiceError(res, err);
    return;
  }

  // Prevent path traversal
  const safeFilename = path.basename(item.stored_filename);
  const filePath = path.resolve(process.cwd(), 'uploads', safeFilename);

  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Stored evidence file not found on disk.' });
    return;
  }

  // Security headers
  const contentType = (item.content_type || 'application/octet-stream').toLowerCase();
  const disposition = INLINE_MIME_TYPES.has(contentType) ? 'inline' : 'attachment';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `${disposition}; filename="${encodeURIComponent(item.original_filename)}"`);

  const stream = fs.createReadStream(filePath);
  stream.pipe(res);
}));

evidenceRouter.post('/upload', uploadMiddleware.single('file'), asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if ((req as any).fileValidationError) {
    res.status(400).json({ error: (req as any).fileValidationError });
    return;
  }

  try {
    const file = req.file;
    const { taskId, description, evidenceType, externalUrl, relatedChangesetId } = req.body;

    if (!description || !description.trim()) {
      res.status(400).json({ error: 'Evidence description is required.' });
      return;
    }

    const urlCheck = normalizeOptionalHttpUrl(externalUrl);
    if (!urlCheck.valid) {
      if (file?.path && fs.existsSync(file.path)) {
        try {
          fs.unlinkSync(file.path);
        } catch {}
      }
      res.status(400).json({ error: urlCheck.error });
      return;
    }

    if (file) {
      const ext = path.extname(file.originalname).toLowerCase();
      let detectedType: EvidenceType = 'document';
      if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
        detectedType = 'screenshot';
      } else if (['.mp4', '.webm'].includes(ext)) {
        detectedType = 'video';
      } else if (['.log', '.txt'].includes(ext)) {
        detectedType = 'test_log';
      }

      const item = await createEvidence(
        {
          taskId: taskId || null,
          originalFilename: file.originalname,
          storedFilename: file.filename,
          filePath: `uploads/${file.filename}`,
          contentType: file.mimetype,
          fileSize: file.size,
          evidenceType: (evidenceType as EvidenceType) || detectedType,
          description: description.trim(),
          externalUrl: urlCheck.url,
          relatedChangesetId: relatedChangesetId || null
        },
        req.user!.id,
        currentWorkspaceId(req)
      );

      res.status(201).json({ evidence: item });
    } else if (urlCheck.url) {
      // Artifact link
      const item = await createEvidence(
        {
          taskId: taskId || null,
          originalFilename: 'external_link',
          storedFilename: '',
          filePath: '',
          contentType: 'text/uri-list',
          fileSize: 0,
          evidenceType: 'external_link',
          description: description.trim(),
          externalUrl: urlCheck.url,
          relatedChangesetId: relatedChangesetId || null
        },
        req.user!.id,
        currentWorkspaceId(req)
      );
      res.status(201).json({ evidence: item });
    } else {
      res.status(400).json({ error: 'Either a file upload or externalUrl is required.' });
    }
  } catch (err: any) {
    sendServiceError(res, err);
  }
}));

evidenceRouter.delete('/:id', asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    await deleteEvidence(req.params.id, req.user!.id, currentWorkspaceId(req));
    res.json({ message: 'Evidence deleted successfully.' });
  } catch (err: any) {
    sendServiceError(res, err);
  }
}));
