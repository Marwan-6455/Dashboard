import { Router, Request, Response } from 'express';
import { getDb } from '../db/connection.js';
import { AuthenticatedRequest, authMiddleware } from '../middleware/auth.js';
import { getChangesets, getUVCSProvider, recordChangeset } from '../services/uvcsService.js';
import { createTestReport } from '../services/testReportService.js';
import { recordActivity } from '../services/activityService.js';

export const integrationRouter = Router();

// 1. UVCS Provider Endpoints
integrationRouter.get('/uvcs/status', authMiddleware, async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  const status = await getUVCSProvider().getStatus();
  res.json({ uvcs: status });
});

integrationRouter.post('/uvcs/test', authMiddleware, async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  const result = await getUVCSProvider().testConnection();
  res.json({ result });
});

integrationRouter.get('/uvcs/changesets', authMiddleware, (req: AuthenticatedRequest, res: Response): void => {
  const { taskId, author } = req.query;
  const changesets = getChangesets({
    taskId: taskId as string,
    author: author as string
  });
  res.json({ changesets });
});

integrationRouter.post('/uvcs/changesets', authMiddleware, (req: AuthenticatedRequest, res: Response): void => {
  const { changesetId, repositoryId, branch, comment, author, affectedFiles, externalLink, taskId } = req.body;

  if (!changesetId || !comment || !author) {
    res.status(400).json({ error: 'Changeset ID, comment, and author are required.' });
    return;
  }

  const cs = recordChangeset(
    {
      changesetId,
      repositoryId,
      branch,
      comment,
      author,
      affectedFiles,
      externalLink,
      taskId
    },
    req.user!.id
  );

  res.status(201).json({ changeset: cs });
});

// 2. Unity Test Framework / CI Ingestion Endpoint
// Supports API Key authentication so CI or Unity editor can push test reports directly
integrationRouter.post('/unity-test-report', (req: Request, res: Response): void => {
  const db = getDb();
  const cfgStmt = db.prepare('SELECT value_json FROM integration_configs WHERE key = ?');
  const cfgRow = cfgStmt.get('unity_test_runner') as { value_json: string } | undefined;
  const config = cfgRow ? JSON.parse(cfgRow.value_json) : {};

  const apiKeyHeader = req.headers['x-api-key'] || req.query.apiKey;
  const expectedKey = config.apiToken || 'cm-test-ingest-token-t6-dev';

  if (!apiKeyHeader || apiKeyHeader !== expectedKey) {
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

  const report = createTestReport(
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
});
