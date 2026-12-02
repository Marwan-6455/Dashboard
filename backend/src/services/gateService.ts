import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { CompletionGateStatus, Task } from '../types/index.js';

export async function evaluateCompletionGates(
  taskId: string,
  dbInput: Db | DatabaseSync = getDb()
): Promise<CompletionGateStatus> {
  const db = asDb(dbInput);

  // 1. Fetch task
  const task = await db.get<Task>('SELECT * FROM tasks WHERE id = ?', [taskId]);

  if (!task) {
    throw new Error(`Task ${taskId} not found.`);
  }

  // Fetch hub settings for gate configuration
  const settingsRow = await db.get<{ value_json: string }>(
    'SELECT value_json FROM settings WHERE key = ?',
    ['completion_gates']
  );
  const config = settingsRow
    ? JSON.parse(settingsRow.value_json)
    : {
        requireAcceptanceCriteria: true,
        requireChangeset: true,
        requirePeerReview: true,
        requireEvidence: true,
        requirePassingTests: true,
        allowChangesetExemptions: true,
        allowTestExemptions: true
      };

  const coreGateReasons: string[] = [];
  const reasons: string[] = [];

  // Gate 1: Acceptance Criteria
  const criteria = await db.all<any>('SELECT * FROM task_acceptance_criteria WHERE task_id = ?', [taskId]);
  const totalCriteria = criteria.length;
  const satisfiedCriteria = criteria.filter((c) => c.is_satisfied === 1).length;

  let criteriaPassed = true;
  let criteriaDetail = '';

  if (config.requireAcceptanceCriteria) {
    if (totalCriteria === 0) {
      criteriaPassed = false;
      criteriaDetail = 'No acceptance criteria defined for this task. At least one criterion is required.';
      coreGateReasons.push(criteriaDetail);
    } else if (satisfiedCriteria < totalCriteria) {
      criteriaPassed = false;
      criteriaDetail = `${satisfiedCriteria} of ${totalCriteria} acceptance criteria satisfied. All criteria must be satisfied.`;
      coreGateReasons.push(criteriaDetail);
    } else {
      criteriaDetail = `All ${totalCriteria} acceptance criteria satisfied.`;
    }
  } else {
    criteriaDetail = 'Acceptance criteria verification is not enforced by hub policy.';
  }

  // Gate 2: UVCS Changeset Linked
  const changesets = await db.all<any>(`
    SELECT c.* FROM uvcs_changesets c
    JOIN task_changesets tc ON c.id = tc.changeset_id
    WHERE tc.task_id = ?
  `, [taskId]);
  const isChangesetExempt = task.is_changeset_exempt === 1;

  let changesetPassed = true;
  let changesetDetail = '';

  if (isChangesetExempt) {
    changesetPassed = true;
    changesetDetail = `Changeset requirement exempt: "${task.changeset_exemption_reason || 'No reason specified'}" (Approved by: ${task.changeset_exempt_approved_by || 'Admin'})`;
  } else if (config.requireChangeset) {
    if (changesets.length === 0) {
      changesetPassed = false;
      changesetDetail = 'No UVCS changeset linked. At least one changeset must be recorded, or an authorized exemption must be filed.';
      coreGateReasons.push(changesetDetail);
    } else {
      changesetDetail = `${changesets.length} UVCS changeset(s) linked: ${changesets.map((c) => c.changeset_id).join(', ')}`;
    }
  } else {
    changesetDetail = 'Changeset linking is optional by hub policy.';
  }

  // Gate 3: Peer Review (Crucial rule: No self-approval!)
  const reviews = await db.all<any>(`
    SELECT r.*, u.display_name as reviewer_name
    FROM reviews r
    JOIN users u ON r.reviewer_id = u.id
    WHERE r.task_id = ?
    ORDER BY r.created_at DESC
  `, [taskId]);

  let peerReviewPassed = false;
  let approvedReview: any = null;
  let isSelfReview = false;
  let peerReviewDetail = '';

  if (config.requirePeerReview) {
    if (reviews.length === 0) {
      peerReviewDetail = 'No peer reviews have been conducted for this task. An approved peer review is required.';
    } else {
      // Find latest approved review
      const latestApproved = reviews.find((r) => r.decision === 'Approved');

      if (!latestApproved) {
        const latestReview = reviews[0];
        peerReviewDetail = `Latest review decision is "${latestReview.decision}". Work must be Approved before completion.`;
      } else {
        // Check self-review restriction
        if (latestApproved.reviewer_id === task.owner_id) {
          isSelfReview = true;
          peerReviewPassed = false;
          peerReviewDetail = `Self-approval rejected! Review was conducted by task owner (${latestApproved.reviewer_name}). An independent reviewer must approve this task.`;
          reasons.push(peerReviewDetail);
        } else {
          peerReviewPassed = true;
          approvedReview = latestApproved;
          peerReviewDetail = `Approved by independent reviewer ${latestApproved.reviewer_name} on ${new Date(latestApproved.created_at).toLocaleDateString()}.`;
        }
      }
    }
  } else {
    peerReviewPassed = true;
    peerReviewDetail = 'Peer review is optional by hub policy.';
  }

  // Gate 4: Evidence Attachment
  const evidenceList = await db.all<any>('SELECT * FROM evidence WHERE task_id = ?', [taskId]);

  let evidencePassed = true;
  let evidenceDetail = '';

  if (config.requireEvidence) {
    if (evidenceList.length === 0) {
      evidencePassed = false;
      evidenceDetail = 'No verification evidence (screenshot, video, test/build log) attached to this task.';
      coreGateReasons.push(evidenceDetail);
    } else {
      evidenceDetail = `${evidenceList.length} evidence artifact(s) attached.`;
    }
  } else {
    evidenceDetail = 'Evidence attachment is optional by hub policy.';
  }

  // Gate 5: Test and Build Reports
  const reports = await db.all<any>(`
    SELECT * FROM test_reports
    WHERE task_id = ?
       OR revision IN (SELECT changeset_id FROM uvcs_changesets WHERE id IN (SELECT changeset_id FROM task_changesets WHERE task_id = ?))
    ORDER BY created_at DESC, id DESC
  `, [taskId, taskId]);
  const isTestExempt = task.is_test_exempt === 1;

  let testsPassed = true;
  let testDetail = '';

  if (isTestExempt) {
    testsPassed = true;
    testDetail = `Automated test requirement exempt: "${task.test_exemption_reason || 'Non-code or documentation task'}" (Approved by: ${task.test_exempt_approved_by || 'Admin'})`;
  } else if (config.requirePassingTests) {
    if (reports.length === 0) {
      testsPassed = false;
      testDetail = 'No test reports found for this task or its linked changesets. A passing test run is required.';
      coreGateReasons.push(testDetail);
    } else {
      // Only a real outcome is decisive; "Not Run" carries no signal either way.
      const isDecisive = (r: any) => r.result === 'Passed' || r.result === 'Failed' || r.result === 'Error';

      // Report streams. The reports above are already newest-first (created_at DESC, id DESC).
      //  - this task's own reports (task_id = taskId) form a single stream;
      //  - every report filed by another task, or with no task at all, belongs to the revision it
      //    was filed against, and each distinct revision forms its own stream (a shared revision is
      //    shared code: a failure there blocks every task on that revision, a pass does not excuse
      //    this task's own failing run).
      // The gate outcome is decided by the latest decisive report of each stream.
      type ReportStream = { scope: 'this task' | 'linked revision'; latest: any };

      const streams: ReportStream[] = [];
      const ownLatestDecisive = reports.find((r) => r.task_id === taskId && isDecisive(r));
      if (ownLatestDecisive) {
        streams.push({ scope: 'this task', latest: ownLatestDecisive });
      }

      const revisionLatestDecisive = new Map<string, any>();
      for (const r of reports) {
        if (r.task_id === taskId || !isDecisive(r)) continue;
        const key = r.revision == null ? '' : String(r.revision);
        if (!revisionLatestDecisive.has(key)) {
          revisionLatestDecisive.set(key, r);
        }
      }
      for (const latest of revisionLatestDecisive.values()) {
        streams.push({ scope: 'linked revision', latest });
      }

      const failedStreams = streams.filter((s) => s.latest.result === 'Failed' || s.latest.result === 'Error');
      const passedStreams = streams.filter((s) => s.latest.result === 'Passed');
      const passedReports = reports.filter((r) => r.result === 'Passed');

      if (failedStreams.length > 0) {
        // Failing streams win over passing ones: one red run on any stream blocks completion.
        const failed = failedStreams[0];
        testsPassed = false;
        testDetail = `Latest test run failed: ${failed.latest.test_suite} on revision ${failed.latest.revision} (${failed.scope}). A later passing report is required.`;
        coreGateReasons.push(testDetail);
      } else if (passedStreams.length === 0) {
        // Reports exist but none of them recorded a decisive outcome (all "Not Run").
        testsPassed = false;
        testDetail = 'No passing test report on record.';
        coreGateReasons.push(testDetail);
      } else {
        testsPassed = true;
        testDetail = `${passedReports.length} passing test report(s) found (Latest: ${passedReports[0].test_suite} on revision ${passedReports[0].revision}).`;
      }
    }
  } else {
    testDetail = 'Test report verification is optional by hub policy.';
  }

  // Gate 6: Dependencies
  const dependencies = await db.all<any>(`
    SELECT t.id, t.title, t.status
    FROM task_dependencies td
    JOIN tasks t ON td.depends_on_task_id = t.id
    WHERE td.task_id = ?
  `, [taskId]);
  const uncompletedDeps = dependencies.filter((d) => d.status !== 'Verified Complete');

  let dependenciesPassed = true;
  let depDetail = '';

  if (uncompletedDeps.length > 0) {
    dependenciesPassed = false;
    depDetail = `Task is blocked by ${uncompletedDeps.length} incomplete dependenc(ies): ${uncompletedDeps.map((d) => `${d.id} (${d.status})`).join(', ')}`;
    reasons.push(depDetail);
  } else if (dependencies.length > 0) {
    depDetail = `All ${dependencies.length} prerequisite task dependencies are Verified Complete.`;
  } else {
    depDetail = 'No blocking dependencies.';
  }

  const satisfiedCoreGatesCount = [criteriaPassed, changesetPassed, evidencePassed, testsPassed].filter(Boolean).length;
  const hasCoreGate = satisfiedCoreGatesCount >= 1;

  if (!hasCoreGate) {
    reasons.push(...coreGateReasons);
  }

  const canComplete = hasCoreGate && !isSelfReview && dependenciesPassed;

  return {
    passed: canComplete,
    gates: {
      acceptanceCriteria: {
        passed: criteriaPassed,
        total: totalCriteria,
        satisfied: satisfiedCriteria,
        detail: criteriaDetail
      },
      changesetLinked: {
        passed: changesetPassed,
        exempt: isChangesetExempt,
        exemptionReason: task.changeset_exemption_reason,
        exemptionApprovedBy: task.changeset_exempt_approved_by,
        count: changesets.length,
        detail: changesetDetail
      },
      peerReview: {
        passed: peerReviewPassed,
        approved: !!approvedReview,
        reviewerId: approvedReview?.reviewer_id || null,
        reviewerName: approvedReview?.reviewer_name || null,
        isSelfReview,
        decisionDate: approvedReview?.decision_at || approvedReview?.created_at || null,
        detail: peerReviewDetail
      },
      evidence: {
        passed: evidencePassed,
        count: evidenceList.length,
        detail: evidenceDetail
      },
      testReports: {
        passed: testsPassed,
        exempt: isTestExempt,
        exemptionReason: task.test_exemption_reason,
        exemptionApprovedBy: task.test_exempt_approved_by,
        reportsCount: reports.length,
        allPassed: testsPassed,
        detail: testDetail
      },
      dependencies: {
        passed: dependenciesPassed,
        blockedBy: uncompletedDeps.map((d) => d.id),
        detail: depDetail
      }
    },
    reasons
  };
}
