import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../db/migrations.js';

export const FIXED_NOW_ISO = '2026-11-28T12:00:00.000Z';
export const FIXED_NOW = new Date(FIXED_NOW_ISO);

export const BATCH1_SNAPSHOT_TABLES = [
  'activity_events',
  'notifications',
  'scheduled_reminders',
  'tasks',
  'task_acceptance_criteria',
  'uvcs_changesets',
  'task_changesets',
  'reviews',
  'evidence',
  'test_reports',
  'task_dependencies',
  'workspace_members',
  'users',
  'teams',
  'team_members'
] as const;

export function buildParityFixture(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  runMigrations(db);

  const t0 = '2026-11-01T10:00:00.000Z';
  const t1 = '2026-11-10T10:00:00.000Z';

  db.prepare(`
    INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
    VALUES
      ('usr_owner', 'owner', 'Owner User', 'owner@example.test', '', '["owner"]', 'ws_cindermarch', ?, ?),
      ('usr_super', 'super', 'Super Admin', 'super@example.test', '', '["super_admin"]', 'ws_cindermarch', ?, ?),
      ('usr_admin', 'admin', 'Admin User', 'admin@example.test', '', '["admin"]', 'ws_cindermarch', ?, ?),
      ('usr_mgr', 'mgr', 'Team Manager', 'mgr@example.test', '', '["team_manager"]', 'ws_cindermarch', ?, ?),
      ('usr_dev', 'dev', 'Developer User', 'dev@example.test', '', '["developer"]', 'ws_cindermarch', ?, ?),
      ('usr_rev', 'rev', 'Reviewer User', 'rev@example.test', '', '["reviewer"]', 'ws_cindermarch', ?, ?),
      ('usr_member', 'member', 'Team Member', 'member@example.test', '', '["team_member"]', 'ws_cindermarch', ?, ?),
      ('usr_designer', 'designer', 'Designer User', 'designer@example.test', '', '["designer"]', 'ws_cindermarch', ?, ?),
      ('usr_qa', 'qa', 'QA User', 'qa@example.test', '', '["qa"]', 'ws_cindermarch', ?, ?),
      ('usr_suspended', 'suspended', 'Suspended User', 'suspended@example.test', '', '["developer"]', 'ws_cindermarch', ?, ?),
      ('usr_nonmember', 'nonmember', 'Non Member', 'nonmember@example.test', '', '["developer"]', NULL, ?, ?)
  `).run(
    t0, t0, t0, t0, t0, t0, t0, t0, t0, t0,
    t0, t0, t0, t0, t0, t0, t0, t0, t0, t0,
    t0, t0
  );

  db.prepare(`
    INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
    VALUES ('ws_cindermarch', 'Cindermarch Studio', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
  `).run(t0, t0);

  db.prepare(`
    INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
    VALUES
      ('wm_owner', 'ws_cindermarch', 'usr_owner', 'owner', 'active', 0, ?),
      ('wm_super', 'ws_cindermarch', 'usr_super', 'super_admin', 'active', 0, ?),
      ('wm_admin', 'ws_cindermarch', 'usr_admin', 'admin', 'active', 0, ?),
      ('wm_mgr', 'ws_cindermarch', 'usr_mgr', 'team_manager', 'active', 0, ?),
      ('wm_dev', 'ws_cindermarch', 'usr_dev', 'developer', 'active', 0, ?),
      ('wm_rev', 'ws_cindermarch', 'usr_rev', 'reviewer', 'active', 0, ?),
      ('wm_member', 'ws_cindermarch', 'usr_member', 'team_member', 'active', 0, ?),
      ('wm_designer', 'ws_cindermarch', 'usr_designer', 'designer', 'active', 0, ?),
      ('wm_qa', 'ws_cindermarch', 'usr_qa', 'qa', 'active', 0, ?),
      ('wm_suspended', 'ws_cindermarch', 'usr_suspended', 'developer', 'suspended', 1, ?)
  `).run(t0, t0, t0, t0, t0, t0, t0, t0, t0, t0);

  db.prepare(`
    INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
    VALUES
      ('terminal-6', 'ws_cindermarch', 'Terminal 6', 'Horror Game', 'Terminal6-Main@cindermarch', ?),
      ('eclipsed', 'ws_cindermarch', 'Eclipsed', 'RPG', 'Eclipsed-Main@cindermarch', ?)
    ON CONFLICT(id) DO UPDATE SET
      workspace_id = excluded.workspace_id,
      name = excluded.name,
      description = excluded.description,
      repository_id = excluded.repository_id
  `).run(t0, t0);

  db.prepare(`
    INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
    VALUES
      ('team_engine', 'ws_cindermarch', 'Engine', 'engine', 'Core Engine', 'usr_mgr', 'terminal-6', ?, ?),
      ('team_story', 'ws_cindermarch', 'Story', 'story', 'Narrative', NULL, 'eclipsed', ?, ?)
  `).run(t0, t0, t0, t0);

  db.prepare(`
    INSERT INTO team_members (id, team_id, user_id, role, joined_at)
    VALUES
      ('tm_mgr', 'team_engine', 'usr_mgr', 'manager', ?),
      ('tm_dev', 'team_engine', 'usr_dev', 'member', ?)
  `).run(t0, t0);

  // Tasks covering gate paths and reminder paths
  db.prepare(`
    INSERT INTO tasks (
      id, title, description, project_id, workspace_id, team_id, owner_id, reviewer_id,
      priority, status, deadline, creator_id,
      is_changeset_exempt, changeset_exemption_reason, changeset_exempt_approved_by,
      is_test_exempt, test_exemption_reason, test_exempt_approved_by,
      created_at, updated_at
    ) VALUES
      ('T6-DEP-DONE', 'Done Dep', 'Completed dep', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'Verified Complete', NULL, 'usr_mgr', 0, NULL, NULL, 0, NULL, NULL, ?, ?),
      ('T6-DEP-OPEN', 'Open Dep', 'Incomplete dep', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'In Progress', '2026-12-05T12:00:00.000Z', 'usr_mgr', 0, NULL, NULL, 0, NULL, NULL, ?, ?),
      ('T6-PASS', 'Passing Task', 'All gates pass', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P0', 'Ready to Integrate', '2026-12-01T12:00:00.000Z', 'usr_mgr', 0, NULL, NULL, 0, NULL, NULL, ?, ?),
      ('T6-FAIL-TAC', 'No Criteria', 'Missing criteria', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'In Progress', NULL, 'usr_mgr', 0, NULL, NULL, 0, NULL, NULL, ?, ?),
      ('T6-FAIL-CS', 'No Changeset', 'Missing changeset', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'In Progress', NULL, 'usr_mgr', 0, NULL, NULL, 0, NULL, NULL, ?, ?),
      ('T6-EXEMPT-CS', 'Exempt CS', 'CS exempt', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'Ready to Integrate', NULL, 'usr_mgr', 1, 'Design doc only', 'usr_owner', 0, NULL, NULL, ?, ?),
      ('T6-FAIL-REV', 'No Review', 'Missing review', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'In Progress', NULL, 'usr_mgr', 0, NULL, NULL, 0, NULL, NULL, ?, ?),
      ('T6-FAIL-SELFREV', 'Self Review', 'Self approved', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_dev', 'P1', 'Ready for Review', NULL, 'usr_mgr', 0, NULL, NULL, 0, NULL, NULL, ?, ?),
      ('T6-FAIL-EV', 'No Evidence', 'Missing evidence', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'In Progress', NULL, 'usr_mgr', 0, NULL, NULL, 0, NULL, NULL, ?, ?),
      ('T6-FAIL-TEST', 'Failed Test', 'Test failed', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'In Progress', NULL, 'usr_mgr', 0, NULL, NULL, 0, NULL, NULL, ?, ?),
      ('T6-EXEMPT-TEST', 'Exempt Test', 'Test exempt', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'Ready to Integrate', NULL, 'usr_mgr', 0, NULL, NULL, 1, 'No automated test', 'usr_owner', ?, ?),
      ('T6-FAIL-DEP', 'Blocked Dep', 'Open dependency', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'In Progress', NULL, 'usr_mgr', 0, NULL, NULL, 0, NULL, NULL, ?, ?)
  `).run(
    t0, t0, t0, t0, t0, t0, t0, t0, t0, t0, t0, t0,
    t0, t0, t0, t0, t0, t0, t0, t0, t0, t0, t0, t0
  );

  // Criteria for every gate-tested task except T6-FAIL-TAC
  const tacTasks = [
    'T6-PASS', 'T6-FAIL-CS', 'T6-EXEMPT-CS', 'T6-FAIL-REV',
    'T6-FAIL-SELFREV', 'T6-FAIL-EV', 'T6-FAIL-TEST', 'T6-EXEMPT-TEST', 'T6-FAIL-DEP'
  ];
  for (const tid of tacTasks) {
    db.prepare(`
      INSERT INTO task_acceptance_criteria (id, task_id, title, is_satisfied, satisfied_at, satisfied_by, created_at)
      VALUES (?, ?, 'Criterion 1', 1, ?, 'usr_dev', ?)
    `).run(`tac_${tid}`, tid, t1, t0);
  }

  // Changeset
  db.prepare(`
    INSERT INTO uvcs_changesets (id, repository_id, changeset_id, branch, comment, author, timestamp, source, validation_status, created_by, created_at)
    VALUES ('cs_pass', 'Terminal6-Main@cindermarch', 'cs:100', 'main', 'Implement', 'dev', ?, 'manual', 'unverified_manual', 'usr_dev', ?)
  `).run(t1, t1);

  const csTasks = [
    'T6-PASS', 'T6-FAIL-REV', 'T6-FAIL-SELFREV', 'T6-FAIL-EV',
    'T6-FAIL-TEST', 'T6-EXEMPT-TEST', 'T6-FAIL-DEP'
  ];
  for (const tid of csTasks) {
    db.prepare(`
      INSERT INTO task_changesets (id, task_id, changeset_id, linked_by, created_at)
      VALUES (?, ?, 'cs_pass', 'usr_dev', ?)
    `).run(`tc_${tid}`, tid, t1);
  }

  // Reviews
  const approvedTasks = [
    'T6-PASS', 'T6-FAIL-CS', 'T6-EXEMPT-CS', 'T6-FAIL-EV',
    'T6-FAIL-TEST', 'T6-EXEMPT-TEST', 'T6-FAIL-DEP'
  ];
  for (const tid of approvedTasks) {
    db.prepare(`
      INSERT INTO reviews (id, task_id, developer_id, reviewer_id, checklist_json, decision, findings, created_at, decision_at)
      VALUES (?, ?, 'usr_dev', 'usr_rev', '[]', 'Approved', 'Looks good', ?, ?)
    `).run(`rev_${tid}`, tid, t1, t1);
  }
  db.prepare(`
    INSERT INTO reviews (id, task_id, developer_id, reviewer_id, checklist_json, decision, findings, created_at, decision_at)
    VALUES ('rev_T6-FAIL-SELFREV', 'T6-FAIL-SELFREV', 'usr_dev', 'usr_dev', '[]', 'Approved', 'Self ok', ?, ?)
  `).run(t1, t1);

  // Evidence
  const evTasks = [
    'T6-PASS', 'T6-FAIL-CS', 'T6-EXEMPT-CS', 'T6-FAIL-REV',
    'T6-FAIL-SELFREV', 'T6-FAIL-TEST', 'T6-EXEMPT-TEST', 'T6-FAIL-DEP'
  ];
  for (const tid of evTasks) {
    db.prepare(`
      INSERT INTO evidence (id, task_id, uploader_id, original_filename, stored_filename, file_path, content_type, file_size, evidence_type, description, created_at)
      VALUES (?, ?, 'usr_dev', 'proof.png', 'proof.png', 'uploads/proof.png', 'image/png', 100, 'screenshot', 'Proof', ?)
    `).run(`ev_${tid}`, tid, t1);
  }

  // Test reports
  const passReportTasks = ['T6-PASS', 'T6-FAIL-CS', 'T6-EXEMPT-CS', 'T6-FAIL-REV', 'T6-FAIL-SELFREV', 'T6-FAIL-EV', 'T6-FAIL-DEP'];
  for (const tid of passReportTasks) {
    db.prepare(`
      INSERT INTO test_reports (id, task_id, repository_id, revision, unity_version, test_suite, result, build_result, runner_identity, source, verification_state, start_time, end_time, created_by, created_at)
      VALUES (?, ?, 'Terminal6-Main@cindermarch', 'cs:100', '6000.0.25f1', 'Core', 'Passed', 'Success', 'Runner', 'manual', 'manual_unverified', ?, ?, 'usr_dev', ?)
    `).run(`rpt_${tid}`, tid, t1, t1, t1);
  }
  db.prepare(`
    INSERT INTO test_reports (id, task_id, repository_id, revision, unity_version, test_suite, result, build_result, runner_identity, source, verification_state, start_time, end_time, created_by, created_at)
    VALUES ('rpt_T6-FAIL-TEST', 'T6-FAIL-TEST', 'Terminal6-Main@cindermarch', 'cs:fail', '6000.0.25f1', 'Core', 'Failed', 'Failed', 'Runner', 'manual', 'manual_unverified', ?, ?, 'usr_dev', ?)
  `).run(t1, t1, t1);

  // Dependencies
  db.prepare(`
    INSERT INTO task_dependencies (id, task_id, depends_on_task_id, created_at)
    VALUES
      ('dep_pass', 'T6-PASS', 'T6-DEP-DONE', ?),
      ('dep_fail', 'T6-FAIL-DEP', 'T6-DEP-OPEN', ?)
  `).run(t0, t0);

  // Existing activities
  db.prepare(`
    INSERT INTO activity_events (id, actor_id, action, related_task_id, previous_value, new_value, source, metadata_json, created_at)
    VALUES
      ('act_seed_1', 'usr_dev', 'task_created', 'T6-PASS', NULL, 'In Progress', 'application', '{"k":"v"}', ?),
      ('act_seed_2', 'usr_rev', 'review_approved', 'T6-PASS', 'Pending', 'Approved', 'review', NULL, ?)
  `).run(t0, t1);

  // Existing notifications
  db.prepare(`
    INSERT INTO notifications (id, user_id, type, title, message, related_task_id, is_read, created_at)
    VALUES
      ('notif_seed_1', 'usr_dev', 'task_assigned', 'Assigned', 'Assigned T6-PASS', 'T6-PASS', 0, ?),
      ('notif_seed_2', 'usr_dev', 'review_decision', 'Approved', 'Approved T6-PASS', 'T6-PASS', 1, ?)
  `).run(t0, t1);

  // Existing reminders in each status
  db.prepare(`
    INSERT INTO scheduled_reminders (id, workspace_id, task_id, reminder_type, scheduled_for, status, attempts, last_error, created_at, sent_at)
    VALUES
      ('rem_due_1', 'ws_cindermarch', 'T6-PASS', 'deadline_24h', '2026-11-28T11:00:00.000Z', 'pending', 0, NULL, ?, NULL),
      ('rem_retry_3', 'ws_cindermarch', 'T6-PASS', 'deadline_2h', '2026-11-28T11:30:00.000Z', 'pending', 3, 'prev err', ?, NULL),
      ('rem_future_1', 'ws_cindermarch', 'T6-DEP-OPEN', 'deadline_24h', '2026-12-04T12:00:00.000Z', 'pending', 0, NULL, ?, NULL),
      ('rem_sent_1', 'ws_cindermarch', 'T6-PASS', 'deadline_due', '2026-11-20T12:00:00.000Z', 'sent', 1, NULL, ?, ?),
      ('rem_cancel_1', 'ws_cindermarch', 'T6-PASS', 'overdue_daily', '2026-11-21T12:00:00.000Z', 'cancelled', 0, NULL, ?, NULL),
      ('rem_failed_1', 'ws_cindermarch', 'T6-DEP-OPEN', 'deadline_due', '2026-11-22T12:00:00.000Z', 'failed', 4, 'max retries', ?, NULL)
  `).run(t0, t0, t0, t0, t1, t0, t0);

  return db;
}

export const BATCH2_SNAPSHOT_TABLES = [
  'uvcs_changesets',
  'task_changesets',
  'reviews',
  'evidence',
  'test_reports',
  'tasks',
  'activity_events',
  'notifications'
] as const;

export function buildBatch2ParityFixture(): DatabaseSync {
  const db = buildParityFixture();
  const t0 = '2026-11-01T10:00:00.000Z';
  const t1 = '2026-11-10T10:00:00.000Z';

  // Second workspace + project + task for cross-workspace scoping tests
  db.prepare(`
    INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
    VALUES ('ws_other', 'Other Studio', 'other-studio', 'usr_owner', 'usr_owner', ?, ?)
  `).run(t0, t0);

  db.prepare(`
    INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
    VALUES ('other-proj', 'ws_other', 'Other Project', 'External', 'Other-Main@other', ?)
  `).run(t0);

  db.prepare(`
    INSERT INTO tasks (
      id, title, description, project_id, workspace_id, team_id, owner_id, reviewer_id,
      priority, status, deadline, creator_id, created_at, updated_at
    ) VALUES
      ('T6-OTHER-WS', 'Other Workspace Task', 'Desc', 'other-proj', 'ws_other', NULL, 'usr_owner', NULL, 'P1', 'In Progress', '2026-12-05T12:00:00.000Z', 'usr_owner', ?, ?),
      ('T6-REV-READY', 'Review Ready Task', 'Desc', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'Ready for Review', '2026-12-05T12:00:00.000Z', 'usr_mgr', ?, ?),
      ('T6-REV-INPROG', 'Review In Progress Task', 'Desc', 'terminal-6', 'ws_cindermarch', 'team_engine', 'usr_dev', 'usr_rev', 'P1', 'In Progress', '2026-12-05T12:00:00.000Z', 'usr_mgr', ?, ?)
  `).run(t0, t0, t0, t0, t0, t0);

  // Additional changesets & links
  db.prepare(`
    INSERT INTO uvcs_changesets (id, repository_id, changeset_id, branch, comment, author, timestamp, source, validation_status, created_by, created_at)
    VALUES
      ('cs_seed_b2_1', 'Terminal6-Main@cindermarch', 'cs:200', '/main', 'Seeded changeset 200', 'dev', ?, 'manual', 'unverified_manual', 'usr_dev', ?),
      ('cs_seed_b2_2', 'Terminal6-Main@cindermarch', 'cs:201', '/main/feat', 'Seeded changeset 201', 'mgr', ?, 'manual', 'unverified_manual', 'usr_mgr', ?)
  `).run(t1, t1, t1, t1);

  db.prepare(`
    INSERT INTO task_changesets (id, task_id, changeset_id, linked_by, created_at)
    VALUES ('tc_seed_b2_1', 'T6-REV-READY', 'cs_seed_b2_1', 'usr_dev', ?)
  `).run(t1);

  // Reviews in Pending, Approved, Changes Requested
  db.prepare(`
    INSERT INTO reviews (id, task_id, developer_id, reviewer_id, changeset_id, checklist_json, decision, findings, required_fixes, created_at, decision_at)
    VALUES
      ('rev_seed_pending_1', 'T6-REV-READY', 'usr_dev', 'usr_rev', 'cs_seed_b2_1', '[{"id":"chk_scope","label":"Scope","passed":true}]', 'Pending', NULL, NULL, ?, NULL),
      ('rev_seed_pending_2', 'T6-REV-READY', 'usr_dev', 'usr_rev', 'cs_seed_b2_1', '[]', 'Pending', NULL, NULL, ?, NULL),
      ('rev_seed_pending_3', 'T6-REV-INPROG', 'usr_dev', 'usr_rev', NULL, '[]', 'Pending', NULL, NULL, ?, NULL),
      ('rev_seed_changes_1', 'T6-REV-INPROG', 'usr_dev', 'usr_rev', NULL, '[]', 'Changes Requested', 'Needs tests', 'Add unit tests', ?, ?)
  `).run(t0, t1, t1, t0, t1);

  // Evidence rows (no stored_filename on disk so deleteEvidence never touches filesystem)
  db.prepare(`
    INSERT INTO evidence (id, task_id, uploader_id, original_filename, stored_filename, file_path, content_type, file_size, evidence_type, description, external_url, related_changeset_id, created_at)
    VALUES
      ('ev_seed_link', 'T6-REV-READY', 'usr_mgr', 'build-link.txt', '', '', 'text/plain', 0, 'external_link', 'External build', 'https://example.test/build', 'cs_seed_b2_1', ?),
      ('ev_seed_notask', NULL, 'usr_dev', 'standalone.log', '', '', 'text/plain', 128, 'test_log', 'Standalone log', NULL, NULL, ?),
      ('ev_seed_other_ws', 'T6-OTHER-WS', 'usr_owner', 'other.png', '', '', 'image/png', 256, 'screenshot', 'Other workspace evidence', NULL, NULL, ?)
  `).run(t0, t1, t1);

  // Test reports of each result and source
  db.prepare(`
    INSERT INTO test_reports (id, task_id, repository_id, revision, unity_version, test_suite, result, passed_count, failed_count, skipped_count, build_result, runner_identity, source, verification_state, start_time, end_time, created_by, created_at)
    VALUES
      ('rpt_seed_auto_pass', 'T6-REV-READY', 'Terminal6-Main@cindermarch', 'cs:200', '6000.0.25f1', 'PlayMode', 'Passed', 12, 0, 0, 'Success', 'CI-Runner', 'utf_runner', 'automated_verified', ?, ?, 'usr_dev', ?),
      ('rpt_seed_err', 'T6-REV-INPROG', 'Terminal6-Main@cindermarch', 'cs:201', '6000.0.25f1', 'EditMode', 'Error', 0, 1, 0, 'Failed', 'LocalRunner', 'manual', 'manual_unverified', ?, ?, 'usr_mgr', ?)
  `).run(t0, t0, t0, t1, t1, t1);

  return db;
}

export function snapshotTable(db: DatabaseSync, table: string): Array<Record<string, unknown>> {
  const rows = db.prepare(`SELECT * FROM ${table} ORDER BY id ASC`).all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({ ...r }));
}

export function snapshotBatch1Tables(db: DatabaseSync): Record<string, Array<Record<string, unknown>>> {
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const table of BATCH1_SNAPSHOT_TABLES) {
    out[table] = snapshotTable(db, table);
  }
  return out;
}

export function snapshotBatch2Tables(db: DatabaseSync): Record<string, Array<Record<string, unknown>>> {
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const table of BATCH2_SNAPSHOT_TABLES) {
    out[table] = snapshotTable(db, table);
  }
  return out;
}

export const BATCH4_SNAPSHOT_TABLES = [
  'tasks',
  'task_acceptance_criteria',
  'task_comments',
  'task_dependencies',
  'task_changesets',
  'scheduled_reminders',
  'activity_events',
  'notifications',
  'task_requests'
] as const;

export function buildBatch4ParityFixture(): DatabaseSync {
  const db = buildBatch2ParityFixture();
  const t0 = '2026-11-01T10:00:00.000Z';
  const t1 = '2026-11-10T10:00:00.000Z';

  // Manager without a team
  db.prepare(`
    INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
    VALUES ('usr_mgr_noteam', 'mgr_noteam', 'Manager NoTeam', 'mgr_noteam@example.test', '', '["team_manager"]', 'ws_cindermarch', ?, ?)
  `).run(t0, t0);

  db.prepare(`
    INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
    VALUES ('wm_mgr_noteam', 'ws_cindermarch', 'usr_mgr_noteam', 'team_manager', 'active', 0, ?)
  `).run(t0);

  // Additional tasks across statuses, teams, projects, deadlines, extended_deadlines, tags, reassignment
  db.prepare(`
    INSERT INTO tasks (
      id, title, description, project_id, workspace_id, team_id, category,
      tags_json, owner_id, reviewer_id, priority, status,
      deadline, extended_deadline, reassignment_required, reassignment_reason,
      creator_id, created_at, updated_at
    ) VALUES
      ('T6-B4-BACKLOG', 'Audio Bus Setup', 'Configure FMOD spatial bus', 'terminal-6', 'ws_cindermarch', 'team_engine', 'Audio',
        '["audio","perf"]', 'usr_dev', 'usr_rev', 'P2', 'Backlog',
        '2026-11-20T18:00:00.000Z', '2026-12-10T18:00:00.000Z', 1, 'Owner overloaded',
        'usr_mgr', ?, ?),
      ('T6-B4-OVERDUE-EXT', 'Extended Past Due', 'Extended deadline is in the past', 'terminal-6', 'ws_cindermarch', 'team_engine', 'Engine',
        '["perf"]', 'usr_dev', 'usr_rev', 'P0', 'Changes Requested',
        '2026-12-15T18:00:00.000Z', '2026-11-25T18:00:00.000Z', 0, NULL,
        'usr_mgr', ?, ?),
      ('T6-B4-BLOCKED', 'Blocked Story Task', 'Waiting on lore', 'eclipsed', 'ws_cindermarch', 'team_story', 'Narrative',
        '["ui"]', 'usr_designer', 'usr_rev', 'P1', 'Blocked',
        NULL, NULL, 0, NULL,
        'usr_admin', ?, ?),
      ('ECL-ENG-001', 'Eclipsed Combat', 'Implement combat loop', 'eclipsed', 'ws_cindermarch', 'team_story', 'Gameplay',
        NULL, 'usr_dev', 'usr_rev', 'P1', 'In Progress',
        '2026-12-02T18:00:00.000Z', NULL, 0, NULL,
        'usr_admin', ?, ?),
      ('T6-DEL-OK', 'Deletable Task', 'Has only comments, criteria, deps, changesets', 'terminal-6', 'ws_cindermarch', 'team_engine', 'Gameplay',
        NULL, 'usr_dev', 'usr_rev', 'P2', 'Backlog',
        '2026-12-20T18:00:00.000Z', NULL, 0, NULL,
        'usr_mgr', ?, ?)
  `).run(
    t0, '2026-11-15T10:00:00.000Z',
    t0, '2026-11-16T10:00:00.000Z',
    t0, '2026-11-17T10:00:00.000Z',
    t0, '2026-11-18T10:00:00.000Z',
    t0, '2026-11-19T10:00:00.000Z'
  );

  // Comments
  db.prepare(`
    INSERT INTO task_comments (id, task_id, user_id, content, created_at)
    VALUES
      ('comm_seed_1', 'T6-PASS', 'usr_dev', 'Initial comment on T6-PASS', ?),
      ('comm_del_1', 'T6-DEL-OK', 'usr_dev', 'Comment on deletable task', ?)
  `).run(t1, t1);

  // Criteria, changeset link, dependency, and pending reminder for T6-DEL-OK
  db.prepare(`
    INSERT INTO task_acceptance_criteria (id, task_id, title, is_satisfied, created_at)
    VALUES ('tac_del_1', 'T6-DEL-OK', 'Deletable criterion', 0, ?)
  `).run(t0);

  db.prepare(`
    INSERT INTO task_changesets (id, task_id, changeset_id, linked_by, created_at)
    VALUES ('tc_del_1', 'T6-DEL-OK', 'cs_pass', 'usr_dev', ?)
  `).run(t1);

  db.prepare(`
    INSERT INTO task_dependencies (id, task_id, depends_on_task_id, created_at)
    VALUES ('dep_del_1', 'T6-DEL-OK', 'T6-DEP-DONE', ?)
  `).run(t0);

  db.prepare(`
    INSERT INTO scheduled_reminders (id, workspace_id, task_id, reminder_type, scheduled_for, status, attempts, last_error, created_at, sent_at)
    VALUES ('rem_del_1', 'ws_cindermarch', 'T6-DEL-OK', 'deadline_24h', '2026-12-19T18:00:00.000Z', 'pending', 0, NULL, ?, NULL)
  `).run(t0);

  // Task requests (two in ws_cindermarch, one in ws_other)
  db.prepare(`
    INSERT INTO task_requests (id, workspace_id, project_id, team_id, requester_id, title, description, reason, priority, status, created_at)
    VALUES
      ('treq_seed_1', 'ws_cindermarch', 'terminal-6', 'team_engine', 'usr_dev', 'Shader Profiling', 'Profile main pass', 'Frame drops', 'P1', 'pending', ?),
      ('treq_seed_2', 'ws_cindermarch', 'eclipsed', 'team_story', 'usr_designer', 'Dialog Tree', 'Act 2 dialog', NULL, 'P2', 'pending', ?),
      ('treq_other_ws', 'ws_other', 'other-proj', NULL, 'usr_owner', 'Other Request', 'External', NULL, 'P2', 'pending', ?)
  `).run(t0, t1, t1);

  return db;
}

export function snapshotBatch4Tables(db: DatabaseSync): Record<string, Array<Record<string, unknown>>> {
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const table of BATCH4_SNAPSHOT_TABLES) {
    out[table] = snapshotTable(db, table);
  }
  return out;
}
