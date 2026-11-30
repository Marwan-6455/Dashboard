import { Router, Request, Response } from 'express';
import crypto from 'node:crypto';
import { getDb } from '../db/connection.js';
import { AuthenticatedRequest, authMiddleware } from '../middleware/auth.js';
import { getChangesets, getUVCSProvider, recordChangeset } from '../services/uvcsService.js';
import { createTestReport } from '../services/testReportService.js';
import { recordActivity } from '../services/activityService.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { normalizeOptionalHttpUrl } from '../utils/safeUrl.js';

export const integrationRouter = Router();

// Constant-time comparison. Both values must have the same length before
// timingSafeEqual is called, otherwise it throws.
function apiKeysMatch(supplied: string, expected: string): boolean {
  const suppliedBuffer = Buffer.from(supplied, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (suppliedBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
}

// 1. UVCS Provider Endpoints
integrationRouter.get('/uvcs/status', authMiddleware, asyncHandler(async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  const status = await getUVCSProvider().getStatus();
  res.json({ uvcs: status });
}));

integrationRouter.post('/uvcs/test', authMiddleware, asyncHandler(async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  const result = await getUVCSProvider().testConnection();
  res.json({ result });
}));

integrationRouter.get('/uvcs/changesets', authMiddleware, asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { taskId, author } = req.query;
  const changesets = await getChangesets({
    taskId: taskId as string,
    author: author as string
  });
  res.json({ changesets });
}));

integrationRouter.post('/uvcs/changesets', authMiddleware, asyncHandler(async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { changesetId, repositoryId, branch, comment, author, affectedFiles, externalLink, taskId } = req.body;

  if (!changesetId || !comment || !author) {
    res.status(400).json({ error: 'Changeset ID, comment, and author are required.' });
    return;
  }

  const linkCheck = normalizeOptionalHttpUrl(externalLink);
  if (!linkCheck.valid) {
    res.status(400).json({ error: linkCheck.error });
    return;
  }

  const cs = await recordChangeset(
    {
      changesetId,
      repositoryId,
      branch,
      comment,
      author,
      affectedFiles,
      externalLink: linkCheck.url,
      taskId
    },
    req.user!.id
  );

  res.status(201).json({ changeset: cs });
}));

// 2. Unity Test Framework / CI Ingestion Endpoint
// Supports API Key authentication so CI or Unity editor can push test reports directly
integrationRouter.post('/unity-test-report', asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const db = getDb();
  const cfgStmt = db.prepare('SELECT value_json FROM integration_configs WHERE key = ?');
  const cfgRow = cfgStmt.get('unity_test_runner') as { value_json: string } | undefined;
  const config = cfgRow ? JSON.parse(cfgRow.value_json) : {};

  const apiKeyHeader = req.headers['x-api-key'] || req.query.apiKey;
  const envKey = typeof process.env.TEST_INGEST_API_KEY === 'string' ? process.env.TEST_INGEST_API_KEY.trim() : '';
  const configKey = typeof config.apiToken === 'string' ? config.apiToken.trim() : '';
  const expectedKey = envKey || configKey;

  if (!expectedKey) {
    res.status(503).json({ error: 'Test ingestion is not configured.' });
    return;
  }

  if (typeof apiKeyHeader !== 'string' || !apiKeysMatch(apiKeyHeader, expectedKey)) {
    res.status(401).json({ error: 'Invalid or missing API key for test report ingestion.' });
    return;
  }

  const {
    taskId,
    repositoryId,
    revision,
    unityVersion,
    testSuite,
    result,
    passedCount,
    failedCount,
    skippedCount,
    buildResult,
    runnerIdentity,
    startTime,
    endTime
  } = req.body;

  if (!revision || !unityVersion || !testSuite || !result) {
    res.status(400).json({
      error: 'Missing required fields: revision, unityVersion, testSuite, and result are mandatory.'
    });
    return;
  }

  const report = await createTestReport(
    {
      taskId: taskId || null,
      repositoryId: repositoryId || 'Terminal6-Main@cindermarch',
      revision,
      unityVersion,
      testSuite,
      result,
      passedCount: Number(passedCount) || 0,
      failedCount: Number(failedCount) || 0,
      skippedCount: Number(skippedCount) || 0,
      buildResult: buildResult || 'Success',
      runnerIdentity: runnerIdentity || 'Unity Test Framework CLI Runner',
      source: 'unity_ci',
      verificationState: 'automated_verified',
      startTime,
      endTime
    },
    null,
    db
  );

  res.status(201).json({
    message: 'Unity test report ingested and verified successfully.',
    report
  });
}));
