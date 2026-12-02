import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.js';
import { evaluateCompletionGates } from '../services/gateService.js';
import { updateTaskStatus } from '../services/taskService.js';

describe('Completion Gates & Verification Logic', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);

    const now = new Date().toISOString();

    // Seed test users
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES 
        ('usr_lead', 'lead', 'Engine Lead', 'lead@cindermarch.internal', 'hash', '["admin","developer","reviewer"]', ?, ?),
        ('usr_yehia', 'yehia', 'Yehia', 'yehia@cindermarch.internal', 'hash', '["developer","reviewer"]', ?, ?),
        ('usr_joe', 'joe', 'Joe', 'joe@cindermarch.internal', 'hash', '["developer"]', ?, ?)
    `).run(now, now, now, now, now, now);

    // Workspace + active membership so task permissions resolve for usr_lead
    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_lead', 'usr_lead', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at, is_suspended)
      VALUES ('wm_lead', 'ws_cindermarch', 'usr_lead', 'admin', 'active', ?, 0)
    `).run(now);

    // Seed project
    db.prepare(`
      INSERT INTO projects (id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'Terminal 6', 'Horror Game', 'Terminal6-Main@cindermarch', ?)
    `).run(now);

    // Seed settings
    db.prepare(`
      INSERT INTO settings (key, value_json, updated_at)
      VALUES ('completion_gates', ?, ?)
    `).run(
      JSON.stringify({
        requireAcceptanceCriteria: true,
        requireChangeset: true,
        requirePeerReview: true,
        requireEvidence: true,
        requirePassingTests: true,
        allowChangesetExemptions: true,
        allowTestExemptions: true
      }),
      now
    );
  });

  it('rejects completion if task has NO acceptance criteria', async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, owner_id, reviewer_id, priority, status, creator_id, created_at, updated_at)
      VALUES ('T6-ENG-101', 'Test Task', 'Description', 'terminal-6', 'usr_yehia', 'usr_lead', 'P1', 'In Progress', 'usr_lead', ?, ?)
    `).run(now, now);

    const gateStatus = await evaluateCompletionGates('T6-ENG-101', db);
    expect(gateStatus.passed).toBe(false);
    expect(gateStatus.gates.acceptanceCriteria.passed).toBe(false);
    expect(gateStatus.reasons.some((r) => r.includes('acceptance criteria'))).toBe(true);

    // Attempting to change status via task service must throw
    await expect(
      updateTaskStatus('T6-ENG-101', 'Verified Complete', 'usr_lead', db)
    ).rejects.toThrow(/cannot be marked Verified Complete/);
  });

  it('rejects completion if acceptance criteria are unsatisfied', async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, owner_id, reviewer_id, priority, status, creator_id, created_at, updated_at)
      VALUES ('T6-ENG-102', 'Test Task', 'Description', 'terminal-6', 'usr_yehia', 'usr_lead', 'P1', 'In Progress', 'usr_lead', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO task_acceptance_criteria (id, task_id, title, is_satisfied, created_at)
      VALUES ('tac_1', 'T6-ENG-102', 'Criterion 1', 0, ?)
    `).run(now);

    const gateStatus = await evaluateCompletionGates('T6-ENG-102', db);
    expect(gateStatus.passed).toBe(false);
    expect(gateStatus.gates.acceptanceCriteria.passed).toBe(false);
    expect(gateStatus.gates.acceptanceCriteria.satisfied).toBe(0);
    expect(gateStatus.gates.acceptanceCriteria.total).toBe(1);
  });

  it('rejects completion if SELF-APPROVAL was attempted by the task owner', async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, owner_id, reviewer_id, priority, status, creator_id, created_at, updated_at)
      VALUES ('T6-ENG-103', 'Self Review Task', 'Description', 'terminal-6', 'usr_yehia', 'usr_yehia', 'P1', 'Ready for Review', 'usr_yehia', ?, ?)
    `).run(now, now);

    // Satisfy acceptance criterion
    db.prepare(`
      INSERT INTO task_acceptance_criteria (id, task_id, title, is_satisfied, satisfied_at, satisfied_by, created_at)
      VALUES ('tac_2', 'T6-ENG-103', 'Criterion', 1, ?, 'usr_yehia', ?)
    `).run(now, now);

    // Link changeset
    db.prepare(`
      INSERT INTO uvcs_changesets (id, repository_id, changeset_id, comment, author, timestamp, source, validation_status, created_at)
      VALUES ('cs_1', 'Terminal6-Main@cindermarch', 'cs:999', 'Fix', 'Yehia', ?, 'manual', 'unverified_manual', ?)
    `).run(now, now);
    db.prepare(`
      INSERT INTO task_changesets (id, task_id, changeset_id, linked_by, created_at)
      VALUES ('tc_1', 'T6-ENG-103', 'cs_1', 'usr_yehia', ?)
    `).run(now);

    // Add evidence
    db.prepare(`
      INSERT INTO evidence (id, task_id, uploader_id, original_filename, stored_filename, file_path, content_type, file_size, evidence_type, description, created_at)
      VALUES ('ev_1', 'T6-ENG-103', 'usr_yehia', 'test.png', 'test.png', 'uploads/test.png', 'image/png', 100, 'screenshot', 'desc', ?)
    `).run(now);

    // Add passing test report
    db.prepare(`
      INSERT INTO test_reports (id, task_id, repository_id, revision, unity_version, test_suite, result, build_result, runner_identity, source, verification_state, start_time, end_time, created_at)
      VALUES ('rpt_1', 'T6-ENG-103', 'Terminal6-Main@cindermarch', 'cs:999', '6000.0.25f1', 'Suite', 'Passed', 'Success', 'Yehia', 'manual', 'manual_unverified', ?, ?, ?)
    `).run(now, now, now);

    // Simulate review where task owner approved their own work!
    db.prepare(`
      INSERT INTO reviews (id, task_id, developer_id, reviewer_id, checklist_json, decision, created_at, decision_at)
      VALUES ('rev_self', 'T6-ENG-103', 'usr_yehia', 'usr_yehia', '[]', 'Approved', ?, ?)
    `).run(now, now);

    const gateStatus = await evaluateCompletionGates('T6-ENG-103', db);
    expect(gateStatus.passed).toBe(false);
    expect(gateStatus.gates.peerReview.passed).toBe(false);
    expect(gateStatus.gates.peerReview.isSelfReview).toBe(true);
    expect(gateStatus.reasons.some((r) => r.includes('Self-approval rejected'))).toBe(true);
  });

  it('passes all completion gates when independent reviewer approves and all criteria, changeset, evidence, and tests exist', async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, owner_id, reviewer_id, priority, status, creator_id, created_at, updated_at)
      VALUES ('T6-ENG-104', 'Full Task', 'Description', 'terminal-6', 'usr_yehia', 'usr_lead', 'P1', 'Ready to Integrate', 'usr_yehia', ?, ?)
    `).run(now, now);

    // 1. Acceptance criteria (all satisfied)
    db.prepare(`
      INSERT INTO task_acceptance_criteria (id, task_id, title, is_satisfied, satisfied_at, satisfied_by, created_at)
      VALUES ('tac_3', 'T6-ENG-104', 'Done', 1, ?, 'usr_yehia', ?)
    `).run(now, now);

    // 2. Changeset linked
    db.prepare(`
      INSERT INTO uvcs_changesets (id, repository_id, changeset_id, comment, author, timestamp, source, validation_status, created_at)
      VALUES ('cs_2', 'Terminal6-Main@cindermarch', 'cs:1000', 'Fix', 'Yehia', ?, 'manual', 'unverified_manual', ?)
    `).run(now, now);
    db.prepare(`
      INSERT INTO task_changesets (id, task_id, changeset_id, linked_by, created_at)
      VALUES ('tc_2', 'T6-ENG-104', 'cs_2', 'usr_yehia', ?)
    `).run(now);

    // 3. Independent peer review by Engine Lead (not task owner)
    db.prepare(`
      INSERT INTO reviews (id, task_id, developer_id, reviewer_id, checklist_json, decision, created_at, decision_at)
      VALUES ('rev_ok', 'T6-ENG-104', 'usr_yehia', 'usr_lead', '[]', 'Approved', ?, ?)
    `).run(now, now);

    // 4. Evidence
    db.prepare(`
      INSERT INTO evidence (id, task_id, uploader_id, original_filename, stored_filename, file_path, content_type, file_size, evidence_type, description, created_at)
      VALUES ('ev_2', 'T6-ENG-104', 'usr_yehia', 'spec.png', 'spec.png', 'uploads/spec.png', 'image/png', 500, 'screenshot', 'desc', ?)
    `).run(now);

    // 5. Passing test report
    db.prepare(`
      INSERT INTO test_reports (id, task_id, repository_id, revision, unity_version, test_suite, result, build_result, runner_identity, source, verification_state, start_time, end_time, created_at)
      VALUES ('rpt_2', 'T6-ENG-104', 'Terminal6-Main@cindermarch', 'cs:1000', '6000.0.25f1', 'Suite', 'Passed', 'Success', 'Runner', 'manual', 'manual_unverified', ?, ?, ?)
    `).run(now, now, now);

    const gateStatus = await evaluateCompletionGates('T6-ENG-104', db);
    expect(gateStatus.passed).toBe(true);
    expect(gateStatus.reasons.length).toBe(0);

    // Marking task Verified Complete succeeds!
    const updated = await updateTaskStatus('T6-ENG-104', 'Verified Complete', 'usr_lead', db);
    expect(updated.status).toBe('Verified Complete');
    expect(updated.completed_at).toBeTruthy();
  });

  it('supports authorized exemptions for tasks that do not require code changes or test reports', async () => {
    const now = new Date().toISOString();
    // Task with changeset exemption and test exemption
    db.prepare(`
      INSERT INTO tasks (
        id, title, description, project_id, owner_id, reviewer_id,
        priority, status, creator_id,
        is_changeset_exempt, changeset_exemption_reason, changeset_exempt_approved_by,
        is_test_exempt, test_exemption_reason, test_exempt_approved_by,
        created_at, updated_at
      ) VALUES (
        'T6-ENG-105', 'Design Doc Task', 'Writing game design lore document', 'terminal-6', 'usr_joe', 'usr_lead',
        'P2', 'In Progress', 'usr_lead',
        1, 'Documentation only task - no code changes', 'usr_lead',
        1, 'Documentation only task - no Unity test suite applicable', 'usr_lead',
        ?, ?
      )
    `).run(now, now);

    // Criteria satisfied
    db.prepare(`
      INSERT INTO task_acceptance_criteria (id, task_id, title, is_satisfied, created_at)
      VALUES ('tac_4', 'T6-ENG-105', 'Lore approved', 1, ?)
    `).run(now);

    // Evidence
    db.prepare(`
      INSERT INTO evidence (id, task_id, uploader_id, original_filename, stored_filename, file_path, content_type, file_size, evidence_type, description, created_at)
      VALUES ('ev_3', 'T6-ENG-105', 'usr_joe', 'doc.pdf', 'doc.pdf', 'uploads/doc.pdf', 'application/pdf', 100, 'document', 'Lore PDF', ?)
    `).run(now);

    // Independent review
    db.prepare(`
      INSERT INTO reviews (id, task_id, developer_id, reviewer_id, checklist_json, decision, created_at, decision_at)
      VALUES ('rev_doc', 'T6-ENG-105', 'usr_joe', 'usr_lead', '[]', 'Approved', ?, ?)
    `).run(now, now);

    const gateStatus = await evaluateCompletionGates('T6-ENG-105', db);
    expect(gateStatus.gates.changesetLinked.exempt).toBe(true);
    expect(gateStatus.gates.changesetLinked.passed).toBe(true);
    expect(gateStatus.gates.testReports.exempt).toBe(true);
    expect(gateStatus.gates.testReports.passed).toBe(true);
    expect(gateStatus.passed).toBe(true);
  });

  describe('gate 5 — decisive test report streams', () => {
    const T0 = '2026-11-20T10:00:00.000Z';
    const EARLIER = '2026-11-20T09:00:00.000Z';
    const LATER = '2026-11-20T11:00:00.000Z';

    const insertTask = (id: string) => {
      db.prepare(`
        INSERT INTO tasks (id, title, description, project_id, owner_id, reviewer_id, priority, status, creator_id, created_at, updated_at)
        VALUES (?, ?, 'd', 'terminal-6', 'usr_yehia', 'usr_lead', 'P1', 'In Progress', 'usr_lead', ?, ?)
      `).run(id, id, T0, T0);
    };

    const insertReport = (
      id: string,
      taskId: string | null,
      revision: string,
      result: string,
      createdAt: string
    ) => {
      db.prepare(`
        INSERT INTO test_reports (id, task_id, repository_id, revision, unity_version, test_suite, result, build_result, runner_identity, source, verification_state, start_time, end_time, created_at)
        VALUES (?, ?, 'Terminal6-Main@cindermarch', ?, '6000.0.25f1', 'Core', ?, 'Not Applicable', 'Runner', 'manual', 'manual_unverified', ?, ?, ?)
      `).run(id, taskId, revision, result, createdAt, createdAt, createdAt);
    };

    const linkChangeset = (taskId: string, rowId: string, changesetId: string) => {
      db.prepare(`
        INSERT INTO uvcs_changesets (id, repository_id, changeset_id, comment, author, timestamp, source, validation_status, created_at)
        VALUES (?, 'Terminal6-Main@cindermarch', ?, 'Fix', 'Yehia', ?, 'manual', 'unverified_manual', ?)
      `).run(rowId, changesetId, T0, T0);
      db.prepare(`
        INSERT INTO task_changesets (id, task_id, changeset_id, linked_by, created_at)
        VALUES (?, ?, ?, 'usr_yehia', ?)
      `).run(`tc_${rowId}`, taskId, rowId, T0);
    };

    it('own latest Failed after an older Passed fails the gate', async () => {
      insertTask('T5-OWN-FAIL');
      insertReport('rpt_old_pass', 'T5-OWN-FAIL', 'rev-a', 'Passed', EARLIER);
      insertReport('rpt_new_fail', 'T5-OWN-FAIL', 'rev-b', 'Failed', LATER);

      const gateStatus = await evaluateCompletionGates('T5-OWN-FAIL', db);
      expect(gateStatus.gates.testReports.passed).toBe(false);
      expect(gateStatus.gates.testReports.allPassed).toBe(false);
      expect(gateStatus.gates.testReports.detail).toBe(
        'Latest test run failed: Core on revision rev-b (this task). A later passing report is required.'
      );
      expect(gateStatus.reasons).toContain(
        'Latest test run failed: Core on revision rev-b (this task). A later passing report is required.'
      );
    });

    it('own Failed followed by a later Passed passes', async () => {
      insertTask('T5-OWN-RECOVER');
      insertReport('rpt_fail_first', 'T5-OWN-RECOVER', 'rev-a', 'Failed', EARLIER);
      insertReport('rpt_pass_later', 'T5-OWN-RECOVER', 'rev-b', 'Passed', LATER);

      const gateStatus = await evaluateCompletionGates('T5-OWN-RECOVER', db);
      expect(gateStatus.gates.testReports.passed).toBe(true);
      expect(gateStatus.gates.testReports.allPassed).toBe(true);
      expect(gateStatus.gates.testReports.detail).toBe(
        '1 passing test report(s) found (Latest: Core on revision rev-b).'
      );
      expect(gateStatus.reasons.filter((r) => r.includes('test report') || r.includes('test run'))).toEqual([]);
    });

    it("another task's Passed on a shared revision no longer masks this task's own latest Failed", async () => {
      insertTask('T5-MASKED');
      insertTask('T5-OTHER');
      linkChangeset('T5-MASKED', 'cs_masked', 'cs:shared');
      // Another task filed a green run against the shared revision...
      insertReport('rpt_other_pass', 'T5-OTHER', 'cs:shared', 'Passed', EARLIER);
      // ...while this task's own latest run is red.
      insertReport('rpt_own_fail', 'T5-MASKED', 'cs:own', 'Failed', LATER);

      const gateStatus = await evaluateCompletionGates('T5-MASKED', db);
      expect(gateStatus.gates.testReports.passed).toBe(false);
      expect(gateStatus.gates.testReports.detail).toBe(
        'Latest test run failed: Core on revision cs:own (this task). A later passing report is required.'
      );
    });

    it("another task's latest Failed on a shared revision blocks", async () => {
      // A shared revision represents shared code: a failure filed against it blocks every task on
      // that revision, even when this task's own run against it is green. The green own run does not
      // excuse the red shared run, so completion stays blocked until the revision itself is green.
      insertTask('T5-SHARED-RED');
      insertTask('T5-OTHER-RED');
      linkChangeset('T5-SHARED-RED', 'cs_shared_red', 'cs:red');
      insertReport('rpt_own_pass', 'T5-SHARED-RED', 'cs:red', 'Passed', LATER);
      insertReport('rpt_other_fail', 'T5-OTHER-RED', 'cs:red', 'Failed', EARLIER);

      const gateStatus = await evaluateCompletionGates('T5-SHARED-RED', db);
      expect(gateStatus.gates.testReports.passed).toBe(false);
      expect(gateStatus.gates.testReports.detail).toBe(
        'Latest test run failed: Core on revision cs:red (linked revision). A later passing report is required.'
      );
      expect(gateStatus.passed).toBe(true);
      expect(gateStatus.reasons).toEqual([]);
    });

    it('Not Run after Passed still passes', async () => {
      insertTask('T5-NOTRUN-AFTER');
      insertReport('rpt_pass', 'T5-NOTRUN-AFTER', 'rev-green', 'Passed', EARLIER);
      insertReport('rpt_notrun', 'T5-NOTRUN-AFTER', 'rev-green', 'Not Run', LATER);

      const gateStatus = await evaluateCompletionGates('T5-NOTRUN-AFTER', db);
      expect(gateStatus.gates.testReports.passed).toBe(true);
      expect(gateStatus.gates.testReports.reportsCount).toBe(2);
      expect(gateStatus.gates.testReports.detail).toBe(
        '1 passing test report(s) found (Latest: Core on revision rev-green).'
      );
      expect(gateStatus.reasons.filter((r) => r.includes('test report') || r.includes('test run'))).toEqual([]);
    });

    it('only Not Run fails', async () => {
      insertTask('T5-NOTRUN-ONLY');
      insertReport('rpt_notrun_only', 'T5-NOTRUN-ONLY', 'rev-none', 'Not Run', T0);

      const gateStatus = await evaluateCompletionGates('T5-NOTRUN-ONLY', db);
      expect(gateStatus.gates.testReports.passed).toBe(false);
      expect(gateStatus.gates.testReports.allPassed).toBe(false);
      expect(gateStatus.gates.testReports.reportsCount).toBe(1);
      expect(gateStatus.gates.testReports.detail).toBe('No passing test report on record.');
      expect(gateStatus.reasons).toContain('No passing test report on record.');
    });

    it('identical created_at is decided by the larger id', async () => {
      insertTask('T5-TIE-PASS');
      insertTask('T5-TIE-FAIL');
      // Same timestamp: the report with the larger id wins.
      insertReport('rpt_tie_a', 'T5-TIE-PASS', 'rev-tie', 'Failed', T0);
      insertReport('rpt_tie_b', 'T5-TIE-PASS', 'rev-tie', 'Passed', T0);
      insertReport('rpt_tie_c', 'T5-TIE-FAIL', 'rev-tie', 'Passed', T0);
      insertReport('rpt_tie_d', 'T5-TIE-FAIL', 'rev-tie', 'Failed', T0);

      const passByTie = await evaluateCompletionGates('T5-TIE-PASS', db);
      expect(passByTie.gates.testReports.passed).toBe(true);
      expect(passByTie.gates.testReports.detail).toBe(
        '1 passing test report(s) found (Latest: Core on revision rev-tie).'
      );

      const failByTie = await evaluateCompletionGates('T5-TIE-FAIL', db);
      expect(failByTie.gates.testReports.passed).toBe(false);
      expect(failByTie.gates.testReports.detail).toBe(
        'Latest test run failed: Core on revision rev-tie (this task). A later passing report is required.'
      );
    });

    it('no reports at all keeps the original message', async () => {
      insertTask('T5-NO-REPORTS');

      const gateStatus = await evaluateCompletionGates('T5-NO-REPORTS', db);
      expect(gateStatus.gates.testReports.passed).toBe(false);
      expect(gateStatus.gates.testReports.reportsCount).toBe(0);
      expect(gateStatus.gates.testReports.detail).toBe(
        'No test reports found for this task or its linked changesets. A passing test run is required.'
      );
    });

    it('exempt tasks keep gate 5 passing without any report', async () => {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO tasks (id, title, description, project_id, owner_id, reviewer_id, priority, status, creator_id, is_test_exempt, test_exemption_reason, test_exempt_approved_by, created_at, updated_at)
        VALUES ('T5-EXEMPT-NO-REPORT', 'Exempt', 'd', 'terminal-6', 'usr_yehia', 'usr_lead', 'P1', 'In Progress', 'usr_lead', 1, 'Docs only', 'usr_lead', ?, ?)
      `).run(now, now);

      const gateStatus = await evaluateCompletionGates('T5-EXEMPT-NO-REPORT', db);
      expect(gateStatus.gates.testReports.exempt).toBe(true);
      expect(gateStatus.gates.testReports.passed).toBe(true);
      expect(gateStatus.gates.testReports.allPassed).toBe(true);
      expect(gateStatus.gates.testReports.detail).toBe(
        'Automated test requirement exempt: "Docs only" (Approved by: usr_lead)'
      );
      expect(gateStatus.reasons.filter((r) => r.includes('test report') || r.includes('test run'))).toEqual([]);
    });

    it('optional by hub policy keeps gate 5 passing', async () => {
      db.prepare('UPDATE settings SET value_json = ? WHERE key = ?').run(
        JSON.stringify({
          requireAcceptanceCriteria: false,
          requireChangeset: false,
          requirePeerReview: false,
          requireEvidence: false,
          requirePassingTests: false,
          allowChangesetExemptions: true,
          allowTestExemptions: true
        }),
        'completion_gates'
      );
      insertTask('T5-OPTIONAL');
      insertReport('rpt_optional_fail', 'T5-OPTIONAL', 'rev-opt', 'Failed', T0);

      const gateStatus = await evaluateCompletionGates('T5-OPTIONAL', db);
      expect(gateStatus.gates.testReports.passed).toBe(true);
      expect(gateStatus.gates.testReports.detail).toBe('Test report verification is optional by hub policy.');
      expect(gateStatus.reasons).toHaveLength(0);
      expect(gateStatus.passed).toBe(true);
    });
  });

  describe('at least 1 of 4 core completion gates policy', () => {
    it('blocks Verified Complete (422) when 0 of 4 core gates are satisfied', async () => {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO tasks (id, title, description, project_id, owner_id, reviewer_id, priority, status, creator_id, created_at, updated_at)
        VALUES ('T6-ENG-0OF4', 'Zero Gates Task', 'Description', 'terminal-6', 'usr_yehia', 'usr_lead', 'P1', 'In Progress', 'usr_lead', ?, ?)
      `).run(now, now);

      const gateStatus = await evaluateCompletionGates('T6-ENG-0OF4', db);
      expect(gateStatus.passed).toBe(false);
      expect(gateStatus.reasons).toHaveLength(4);

      await expect(
        updateTaskStatus('T6-ENG-0OF4', 'Verified Complete', 'usr_lead', db)
      ).rejects.toMatchObject({ statusCode: 422 });
    });

    it('allows Verified Complete when only Acceptance Criteria (1 of 4) is satisfied', async () => {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO tasks (id, title, description, project_id, owner_id, reviewer_id, priority, status, creator_id, created_at, updated_at)
        VALUES ('T6-ENG-1OF4-AC', 'Only Criteria Task', 'Description', 'terminal-6', 'usr_yehia', 'usr_lead', 'P1', 'In Progress', 'usr_lead', ?, ?)
      `).run(now, now);

      db.prepare(`
        INSERT INTO task_acceptance_criteria (id, task_id, title, is_satisfied, satisfied_at, satisfied_by, created_at)
        VALUES ('tac_1of4', 'T6-ENG-1OF4-AC', 'Done', 1, ?, 'usr_yehia', ?)
      `).run(now, now);

      const gateStatus = await evaluateCompletionGates('T6-ENG-1OF4-AC', db);
      expect(gateStatus.gates.acceptanceCriteria.passed).toBe(true);
      expect(gateStatus.gates.changesetLinked.passed).toBe(false);
      expect(gateStatus.gates.evidence.passed).toBe(false);
      expect(gateStatus.gates.testReports.passed).toBe(false);
      expect(gateStatus.passed).toBe(true);
      expect(gateStatus.reasons).toEqual([]);

      const updated = await updateTaskStatus('T6-ENG-1OF4-AC', 'Verified Complete', 'usr_lead', db);
      expect(updated.status).toBe('Verified Complete');
    });

    it('allows Verified Complete when only Evidence (1 of 4) is attached', async () => {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO tasks (id, title, description, project_id, owner_id, reviewer_id, priority, status, creator_id, created_at, updated_at)
        VALUES ('T6-ENG-1OF4-EV', 'Only Evidence Task', 'Description', 'terminal-6', 'usr_yehia', 'usr_lead', 'P1', 'In Progress', 'usr_lead', ?, ?)
      `).run(now, now);

      db.prepare(`
        INSERT INTO evidence (id, task_id, uploader_id, original_filename, stored_filename, file_path, content_type, file_size, evidence_type, description, created_at)
        VALUES ('ev_1of4', 'T6-ENG-1OF4-EV', 'usr_yehia', 'proof.png', 'proof.png', 'uploads/proof.png', 'image/png', 100, 'screenshot', 'Proof', ?)
      `).run(now);

      const gateStatus = await evaluateCompletionGates('T6-ENG-1OF4-EV', db);
      expect(gateStatus.gates.acceptanceCriteria.passed).toBe(false);
      expect(gateStatus.gates.changesetLinked.passed).toBe(false);
      expect(gateStatus.gates.evidence.passed).toBe(true);
      expect(gateStatus.gates.testReports.passed).toBe(false);
      expect(gateStatus.passed).toBe(true);
      expect(gateStatus.reasons).toEqual([]);

      const updated = await updateTaskStatus('T6-ENG-1OF4-EV', 'Verified Complete', 'usr_lead', db);
      expect(updated.status).toBe('Verified Complete');
    });
  });
});
