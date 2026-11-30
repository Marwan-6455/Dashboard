import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';

let uuidCounter = 0;
vi.mock('uuid', () => ({
  v4: () => {
    uuidCounter += 1;
    return `${String(uuidCounter).padStart(8, '0')}-0000-4000-8000-000000000000`;
  },
}));

import { setDbForTesting } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import {
  getChangesets,
  linkChangesetToTask,
  recordChangeset,
  unlinkChangesetFromTask,
} from '../services/uvcsService.js';
import {
  createTestReport,
  getTestReportById,
  getTestReports,
} from '../services/testReportService.js';
import {
  createReviewRequest,
  getReviewById,
  getReviews,
  submitReviewDecision,
} from '../services/reviewService.js';
import {
  createEvidence,
  deleteEvidence,
  getAuthorizedEvidenceById,
  getEvidence,
  getEvidenceById,
} from '../services/evidenceService.js';
import {
  buildBatch2ParityFixture,
  FIXED_NOW,
  snapshotBatch2Tables,
} from './helpers/parity.js';

async function runBatch2Scenarios(rawDb: DatabaseSync, dbArg?: Db | DatabaseSync) {
  uuidCounter = 0;

  // 1. uvcsService
  const createdCs =
    dbArg === undefined
      ? await recordChangeset(
          {
            changesetId: 'cs:300',
            branch: '/main/feature',
            comment: 'Add shader',
            author: 'dev',
            affectedFiles: ['Assets/Shader.shader'],
            externalLink: 'https://uvcs.example/300',
            taskId: 'T6-REV-INPROG',
          },
          'usr_dev'
        )
      : await recordChangeset(
          {
            changesetId: 'cs:300',
            branch: '/main/feature',
            comment: 'Add shader',
            author: 'dev',
            affectedFiles: ['Assets/Shader.shader'],
            externalLink: 'https://uvcs.example/300',
            taskId: 'T6-REV-INPROG',
          },
          'usr_dev',
          dbArg
        );

  const duplicateCs =
    dbArg === undefined
      ? await recordChangeset(
          {
            changesetId: 'cs:300',
            comment: 'Ignored duplicate',
            author: 'dev',
            taskId: 'T6-REV-INPROG',
          },
          'usr_dev'
        )
      : await recordChangeset(
          {
            changesetId: 'cs:300',
            comment: 'Ignored duplicate',
            author: 'dev',
            taskId: 'T6-REV-INPROG',
          },
          'usr_dev',
          dbArg
        );

  if (dbArg === undefined) {
    await linkChangesetToTask('T6-REV-INPROG', 'cs_seed_b2_2', 'usr_mgr');
    await linkChangesetToTask('T6-REV-INPROG', 'cs_seed_b2_2', 'usr_mgr');
    await unlinkChangesetFromTask('T6-REV-INPROG', 'cs_seed_b2_2', 'usr_mgr');
  } else {
    await linkChangesetToTask('T6-REV-INPROG', 'cs_seed_b2_2', 'usr_mgr', dbArg);
    await linkChangesetToTask('T6-REV-INPROG', 'cs_seed_b2_2', 'usr_mgr', dbArg);
    await unlinkChangesetFromTask('T6-REV-INPROG', 'cs_seed_b2_2', 'usr_mgr', dbArg);
  }

  const allCs = dbArg === undefined ? await getChangesets({}) : await getChangesets({}, dbArg);

  // 2. testReportService
  const manualRpt =
    dbArg === undefined
      ? await createTestReport(
          {
            taskId: 'T6-REV-INPROG',
            revision: 'cs:201',
            unityVersion: '6000.0.25f1',
            testSuite: 'Smoke',
            result: 'Passed',
            passedCount: 5,
            failedCount: 0,
            skippedCount: 1,
            runnerIdentity: 'DevMachine',
            source: 'manual',
          },
          'usr_dev'
        )
      : await createTestReport(
          {
            taskId: 'T6-REV-INPROG',
            revision: 'cs:201',
            unityVersion: '6000.0.25f1',
            testSuite: 'Smoke',
            result: 'Passed',
            passedCount: 5,
            failedCount: 0,
            skippedCount: 1,
            runnerIdentity: 'DevMachine',
            source: 'manual',
          },
          'usr_dev',
          dbArg
        );

  const autoRpt =
    dbArg === undefined
      ? await createTestReport(
          {
            taskId: 'T6-REV-READY',
            revision: 'cs:200',
            unityVersion: '6000.0.25f1',
            testSuite: 'Regression',
            result: 'Failed',
            passedCount: 10,
            failedCount: 2,
            buildResult: 'Failed',
            runnerIdentity: 'CI-Agent',
            source: 'utf_runner',
          },
          'usr_mgr'
        )
      : await createTestReport(
          {
            taskId: 'T6-REV-READY',
            revision: 'cs:200',
            unityVersion: '6000.0.25f1',
            testSuite: 'Regression',
            result: 'Failed',
            passedCount: 10,
            failedCount: 2,
            buildResult: 'Failed',
            runnerIdentity: 'CI-Agent',
            source: 'utf_runner',
          },
          'usr_mgr',
          dbArg
        );

  const allReports = dbArg === undefined ? await getTestReports({}) : await getTestReports({}, dbArg);
  const reportById =
    dbArg === undefined
      ? await getTestReportById(manualRpt.id)
      : await getTestReportById(manualRpt.id, dbArg);

  // 3. reviewService
  const createdReview =
    dbArg === undefined
      ? await createReviewRequest(
          {
            taskId: 'T6-REV-INPROG',
            developerId: 'usr_dev',
            reviewerId: 'usr_rev',
            changesetId: 'cs_seed_b2_2',
          },
          'usr_dev'
        )
      : await createReviewRequest(
          {
            taskId: 'T6-REV-INPROG',
            developerId: 'usr_dev',
            reviewerId: 'usr_rev',
            changesetId: 'cs_seed_b2_2',
          },
          'usr_dev',
          dbArg
        );

  const approvedReview =
    dbArg === undefined
      ? await submitReviewDecision(
          'rev_seed_pending_1',
          { decision: 'Approved', findings: 'Looks clean' },
          'usr_rev'
        )
      : await submitReviewDecision(
          'rev_seed_pending_1',
          { decision: 'Approved', findings: 'Looks clean' },
          'usr_rev',
          dbArg
        );

  const changesReview =
    dbArg === undefined
      ? await submitReviewDecision(
          'rev_seed_pending_2',
          { decision: 'Changes Requested', findings: 'Fix null check', requiredFixes: 'Guard null' },
          'usr_rev'
        )
      : await submitReviewDecision(
          'rev_seed_pending_2',
          { decision: 'Changes Requested', findings: 'Fix null check', requiredFixes: 'Guard null' },
          'usr_rev',
          dbArg
        );

  const rejectedReview =
    dbArg === undefined
      ? await submitReviewDecision(
          'rev_seed_pending_3',
          { decision: 'Rejected', findings: 'Wrong approach' },
          'usr_rev'
        )
      : await submitReviewDecision(
          'rev_seed_pending_3',
          { decision: 'Rejected', findings: 'Wrong approach' },
          'usr_rev',
          dbArg
        );

  const allReviews = dbArg === undefined ? await getReviews({}) : await getReviews({}, dbArg);
  const reviewById =
    dbArg === undefined
      ? await getReviewById('rev_seed_pending_1')
      : await getReviewById('rev_seed_pending_1', dbArg);

  // 4. evidenceService
  const createdTaskEv =
    dbArg === undefined
      ? await createEvidence(
          {
            taskId: 'T6-REV-READY',
            originalFilename: 'shot.png',
            storedFilename: '',
            filePath: '',
            contentType: 'image/png',
            fileSize: 512,
            evidenceType: 'screenshot',
            description: 'UI screenshot',
          },
          'usr_dev',
          'ws_cindermarch'
        )
      : await createEvidence(
          {
            taskId: 'T6-REV-READY',
            originalFilename: 'shot.png',
            storedFilename: '',
            filePath: '',
            contentType: 'image/png',
            fileSize: 512,
            evidenceType: 'screenshot',
            description: 'UI screenshot',
          },
          'usr_dev',
          'ws_cindermarch',
          dbArg
        );

  const createdStandalone =
    dbArg === undefined
      ? await createEvidence(
          {
            taskId: null,
            originalFilename: 'notes.txt',
            storedFilename: '',
            filePath: '',
            contentType: 'text/plain',
            fileSize: 64,
            evidenceType: 'test_log',
            description: 'Dev notes',
          },
          'usr_dev',
          'ws_cindermarch'
        )
      : await createEvidence(
          {
            taskId: null,
            originalFilename: 'notes.txt',
            storedFilename: '',
            filePath: '',
            contentType: 'text/plain',
            fileSize: 64,
            evidenceType: 'test_log',
            description: 'Dev notes',
          },
          'usr_dev',
          'ws_cindermarch',
          dbArg
        );

  const adminEv =
    dbArg === undefined
      ? await getEvidence({ workspaceId: 'ws_cindermarch', userId: 'usr_admin' })
      : await getEvidence({ workspaceId: 'ws_cindermarch', userId: 'usr_admin' }, dbArg);
  const memberEv =
    dbArg === undefined
      ? await getEvidence({ workspaceId: 'ws_cindermarch', userId: 'usr_member' })
      : await getEvidence({ workspaceId: 'ws_cindermarch', userId: 'usr_member' }, dbArg);
  const suspendedEv =
    dbArg === undefined
      ? await getEvidence({ workspaceId: 'ws_cindermarch', userId: 'usr_suspended' })
      : await getEvidence({ workspaceId: 'ws_cindermarch', userId: 'usr_suspended' }, dbArg);
  const evById =
    dbArg === undefined
      ? await getEvidenceById(createdTaskEv.id)
      : await getEvidenceById(createdTaskEv.id, dbArg);
  const authEv =
    dbArg === undefined
      ? await getAuthorizedEvidenceById('ev_seed_notask', 'usr_admin', 'ws_cindermarch')
      : await getAuthorizedEvidenceById('ev_seed_notask', 'usr_admin', 'ws_cindermarch', dbArg);

  if (dbArg === undefined) {
    await deleteEvidence('ev_seed_notask', 'usr_dev', 'ws_cindermarch');
    await deleteEvidence(createdTaskEv.id, 'usr_mgr', 'ws_cindermarch');
  } else {
    await deleteEvidence('ev_seed_notask', 'usr_dev', 'ws_cindermarch', dbArg);
    await deleteEvidence(createdTaskEv.id, 'usr_mgr', 'ws_cindermarch', dbArg);
  }

  return {
    results: {
      createdCs,
      duplicateCs,
      allCs,
      manualRpt,
      autoRpt,
      allReports,
      reportById,
      createdReview,
      approvedReview,
      changesReview,
      rejectedReview,
      allReviews,
      reviewById,
      createdTaskEv,
      createdStandalone,
      adminEv,
      memberEv,
      suspendedEv,
      evById,
      authEv,
    },
    tables: snapshotBatch2Tables(rawDb),
  };
}

describe('Batch 2 services parity (DatabaseSync vs SqliteDb vs default getDb)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    setDbForTesting(null);
    vi.useRealTimers();
  });

  it('produces identical return values and table snapshots for raw DatabaseSync, asDb(raw), and no-db (setDbForTesting)', async () => {
    const raw1 = buildBatch2ParityFixture();
    const raw2 = buildBatch2ParityFixture();
    const raw3 = buildBatch2ParityFixture();

    try {
      const outRaw = await runBatch2Scenarios(raw1, raw1);
      const outWrapped = await runBatch2Scenarios(raw2, asDb(raw2));

      setDbForTesting(raw3);
      const outDefault = await runBatch2Scenarios(raw3, undefined);
      setDbForTesting(null);

      expect(outWrapped.results).toEqual(outRaw.results);
      expect(outWrapped.tables).toEqual(outRaw.tables);

      expect(outDefault.results).toEqual(outRaw.results);
      expect(outDefault.tables).toEqual(outRaw.tables);
    } finally {
      raw1.close();
      raw2.close();
      raw3.close();
    }
  });
});
