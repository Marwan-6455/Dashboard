import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.js';
import { getDashboardOverview } from '../services/statsService.js';
import { getUVCSProvider } from '../services/uvcsService.js';

// Saturday 12:00 in Africa/Cairo (UTC+2). The studio week runs from Saturday
// 00:00 to the following Saturday 00:00 in that zone.
const NOW = new Date('2026-11-21T10:00:00Z');

const EXPECTED = {
  metrics: {
    totalTasks: 10,
    openTasks: 8,
    inProgress: 2,
    awaitingReview: 1,
    changesRequested: 1,
    readyToIntegrate: 1,
    blocked: 1,
    verifiedComplete: 2,
    dueToday: 1,
    dueThisWeek: 4,
    overdue: 1,
    failedTests: 2,
    passedTests: 2
  },
  teamWorkloads: [
    {
      id: 'team_alpha',
      name: 'Alpha Team',
      slug: 'alpha',
      description: 'Gameplay',
      member_count: 2,
      total_tasks: 5,
      complete: 1,
      in_progress: 1,
      review: 1,
      active_tasks_count: 4,
      overdue_count: 0
    },
    {
      id: 'team_beta',
      name: 'Beta Team',
      slug: 'beta',
      description: 'Engine',
      member_count: 1,
      total_tasks: 3,
      complete: 1,
      in_progress: 0,
      review: 0,
      active_tasks_count: 2,
      overdue_count: 1
    }
  ],
  workload: [
    {
      id: 'usr_dev1',
      display_name: 'Alice Dev',
      username: 'alice',
      roles: '["developer"]',
      avatar_url: 'https://example.test/alice.png',
      assigned_tasks: 5,
      in_progress_tasks: 1,
      review_tasks: 1,
      blocked_tasks: 0,
      completed_tasks: 1,
      pending_reviews_as_reviewer: 1
    },
    {
      id: 'usr_dev2',
      display_name: 'Bob Reviewer',
      username: 'bob',
      roles: '["reviewer"]',
      avatar_url: null,
      assigned_tasks: 3,
      in_progress_tasks: 0,
      review_tasks: 0,
      blocked_tasks: 1,
      completed_tasks: 1,
      pending_reviews_as_reviewer: 1
    },
    {
      id: 'usr_owner',
      display_name: 'Studio Owner',
      username: 'owner',
      roles: '["owner","admin"]',
      avatar_url: null,
      assigned_tasks: 1,
      in_progress_tasks: 0,
      review_tasks: 0,
      blocked_tasks: 0,
      completed_tasks: 0,
      pending_reviews_as_reviewer: 0
    },
    {
      id: 'usr_carol',
      display_name: 'Carol Suspended',
      username: 'carol',
      roles: '["team_member"]',
      avatar_url: null,
      assigned_tasks: 0,
      in_progress_tasks: 0,
      review_tasks: 0,
      blocked_tasks: 0,
      completed_tasks: 0,
      pending_reviews_as_reviewer: 0
    }
  ],
  upcomingDeadlines: [
    {
      id: 'T6-ENG-002',
      title: 'Overdue blocked',
      priority: 'P0',
      status: 'Blocked',
      deadline: '2026-11-20T08:00:00.000Z',
      extended_deadline: null,
      is_deadline_exempt: 0,
      deadline_exemption_reason: null,
      reassignment_required: 1,
      reassignment_reason: 'Needs reassignment',
      owner_name: 'Bob Reviewer'
    },
    {
      id: 'T6-ENG-001',
      title: 'Due today',
      priority: 'P0',
      status: 'In Progress',
      deadline: '2026-11-21T13:00:00.000Z',
      extended_deadline: null,
      is_deadline_exempt: 0,
      deadline_exemption_reason: null,
      reassignment_required: 0,
      reassignment_reason: null,
      owner_name: 'Alice Dev'
    },
    {
      id: 'T6-ENG-005',
      title: 'Exempt deadline this week',
      priority: 'P1',
      status: 'Changes Requested',
      deadline: '2026-11-22T08:00:00.000Z',
      extended_deadline: null,
      is_deadline_exempt: 1,
      deadline_exemption_reason: 'Approved exception',
      reassignment_required: 0,
      reassignment_reason: null,
      owner_name: 'Bob Reviewer'
    },
    {
      id: 'T6-ENG-003',
      title: 'Due this week',
      priority: 'P1',
      status: 'Ready for Review',
      deadline: '2026-11-25T10:00:00.000Z',
      extended_deadline: null,
      is_deadline_exempt: 0,
      deadline_exemption_reason: null,
      reassignment_required: 0,
      reassignment_reason: null,
      owner_name: 'Alice Dev'
    },
    {
      id: 'T6-ENG-006',
      title: 'Extended deadline',
      priority: 'P1',
      status: 'Ready to Integrate',
      deadline: '2026-11-24T09:00:00.000Z',
      extended_deadline: '2026-11-26T09:00:00.000Z',
      is_deadline_exempt: 0,
      deadline_exemption_reason: null,
      reassignment_required: 0,
      reassignment_reason: null,
      owner_name: 'Alice Dev'
    }
  ],
  recentReviews: [
    {
      id: 'rev_1',
      task_id: 'T6-ENG-001',
      decision: 'Pending',
      findings: 'Awaiting reviewer',
      created_at: '2026-11-20T10:00:00.000Z',
      decision_at: null,
      task_title: 'Due today',
      developer_name: 'Alice Dev',
      reviewer_name: 'Bob Reviewer'
    },
    {
      id: 'rev_2',
      task_id: 'T6-ENG-003',
      decision: 'Approved',
      findings: 'Looks good',
      created_at: '2026-11-19T10:00:00.000Z',
      decision_at: '2026-11-19T12:00:00.000Z',
      task_title: 'Due this week',
      developer_name: 'Alice Dev',
      reviewer_name: 'Studio Owner'
    },
    {
      id: 'rev_3',
      task_id: 'T6-ENG-002',
      decision: 'Pending',
      findings: 'Investigating',
      created_at: '2026-11-18T10:00:00.000Z',
      decision_at: null,
      task_title: 'Overdue blocked',
      developer_name: 'Bob Reviewer',
      reviewer_name: 'Alice Dev'
    }
  ],
  recentReports: [
    {
      id: 'rep_1',
      task_id: 'T6-ENG-001',
      revision: 'r1',
      unity_version: '2022.3.10f1',
      test_suite: 'PlayMode',
      result: 'Passed',
      passed_count: 12,
      failed_count: 0,
      build_result: 'Success',
      source: 'unity_ci',
      verification_state: 'automated_verified',
      created_at: '2026-11-20T09:10:00.000Z',
      task_title: 'Due today'
    },
    {
      id: 'rep_2',
      task_id: 'T6-ENG-002',
      revision: 'r2',
      unity_version: '2022.3.10f1',
      test_suite: 'EditMode',
      result: 'Failed',
      passed_count: 8,
      failed_count: 2,
      build_result: 'Failed',
      source: 'unity_ci',
      verification_state: 'automated_verified',
      created_at: '2026-11-19T09:10:00.000Z',
      task_title: 'Overdue blocked'
    },
    {
      id: 'rep_3',
      task_id: 'T6-ENG-003',
      revision: 'r3',
      unity_version: '2022.3.10f1',
      test_suite: 'PlayMode',
      result: 'Passed',
      passed_count: 10,
      failed_count: 0,
      build_result: 'Success',
      source: 'unity_ci',
      verification_state: 'automated_verified',
      created_at: '2026-11-18T09:10:00.000Z',
      task_title: 'Due this week'
    },
    {
      id: 'rep_4',
      task_id: 'T6-ENG-005',
      revision: 'r4',
      unity_version: '2022.3.10f1',
      test_suite: 'PlayMode',
      result: 'Error',
      passed_count: 0,
      failed_count: 1,
      build_result: 'Failed',
      source: 'unity_ci',
      verification_state: 'automated_verified',
      created_at: '2026-11-17T09:10:00.000Z',
      task_title: 'Exempt deadline this week'
    },
    {
      id: 'rep_5',
      task_id: null,
      revision: 'r5',
      unity_version: '2022.3.10f1',
      test_suite: 'PlayMode',
      result: 'Not Run',
      passed_count: 0,
      failed_count: 0,
      build_result: 'Not Applicable',
      source: 'manual',
      verification_state: 'manual_unverified',
      created_at: '2026-11-16T09:10:00.000Z',
      task_title: null
    }
  ],
  recentActivity: [
    {
      id: 'act_1',
      actor_id: 'usr_dev1',
      action: 'task_updated',
      related_task_id: 'T6-ENG-001',
      previous_value: 'Backlog',
      new_value: 'In Progress',
      source: 'application',
      metadata_json: '{"field":"status"}',
      created_at: '2026-11-20T11:00:00.000Z',
      actor_name: 'Alice Dev',
      task_title: 'Due today'
    },
    {
      id: 'act_2',
      actor_id: 'usr_dev2',
      action: 'review_submitted',
      related_task_id: 'T6-ENG-002',
      previous_value: null,
      new_value: 'Pending',
      source: 'review',
      metadata_json: null,
      created_at: '2026-11-19T11:00:00.000Z',
      actor_name: 'Bob Reviewer',
      task_title: 'Overdue blocked'
    },
    {
      id: 'act_3',
      actor_id: null,
      action: 'system_sweep',
      related_task_id: null,
      previous_value: null,
      new_value: null,
      source: 'application',
      metadata_json: null,
      created_at: '2026-11-18T11:00:00.000Z',
      actor_name: null,
      task_title: null
    }
  ],
  disciplinary: {
    activeStrikesCount: 2,
    suspendedMembersCount: 1,
    disputedStrikesCount: 1,
    maxStrikes: 5
  },
  integrations: {
    uvcs: {
      status: 'manual_mode',
      message: 'Operating in manual changeset linking mode. Changesets are recorded manually by developers.',
      provider: 'Manual / Plastic SCM Interface',
      organization: 'cindermarch',
      repository: 'Terminal6-Main',
      lastChecked: '2026-11-21T10:00:00.000Z'
    },
    unityTestRunner: {
      status: 'connected',
      lastRun: '2026-11-20T09:10:00.000Z'
    }
  }
};

describe('Dashboard overview characterization', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);

    vi.spyOn(getUVCSProvider(), 'getStatus').mockResolvedValue({
      status: 'manual_mode',
      message: 'Operating in manual changeset linking mode. Changesets are recorded manually by developers.',
      provider: 'Manual / Plastic SCM Interface',
      organization: 'cindermarch',
      repository: 'Terminal6-Main',
      lastChecked: '2026-11-21T10:00:00.000Z'
    });

    const createdAt = '2026-11-01T09:00:00.000Z';

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, avatar_url, created_at, updated_at)
      VALUES
        ('usr_owner', 'owner', 'Studio Owner', 'owner@cindermarch.studio', '', '["owner","admin"]', NULL, ?, ?),
        ('usr_dev1', 'alice', 'Alice Dev', 'alice@cindermarch.studio', '', '["developer"]', 'https://example.test/alice.png', ?, ?),
        ('usr_dev2', 'bob', 'Bob Reviewer', 'bob@cindermarch.studio', '', '["reviewer"]', NULL, ?, ?),
        ('usr_carol', 'carol', 'Carol Suspended', 'carol@cindermarch.studio', '', '["team_member"]', NULL, ?, ?),
        ('usr_cindermarch_assistant', 'assistant', 'Assistant', 'assistant@cindermarch.internal', 'LOCKED', '["bot"]', NULL, ?, ?)
    `).run(createdAt, createdAt, createdAt, createdAt, createdAt, createdAt, createdAt, createdAt, createdAt, createdAt);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
    `).run(createdAt, createdAt);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES
        ('wm_owner', 'ws_cindermarch', 'usr_owner', 'owner', 'active', 0, ?),
        ('wm_dev1', 'ws_cindermarch', 'usr_dev1', 'developer', 'active', 0, ?),
        ('wm_dev2', 'ws_cindermarch', 'usr_dev2', 'reviewer', 'active', 0, ?),
        ('wm_carol', 'ws_cindermarch', 'usr_carol', 'team_member', 'suspended', 1, ?)
    `).run(createdAt, createdAt, createdAt, createdAt);

    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'ws_cindermarch', 'Terminal 6', 'Horror game', 'Terminal6-Main@cindermarch', ?)
    `).run(createdAt);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES
        ('team_alpha', 'ws_cindermarch', 'Alpha Team', 'alpha', 'Gameplay', 'usr_dev1', 'terminal-6', ?, ?),
        ('team_beta', 'ws_cindermarch', 'Beta Team', 'beta', 'Engine', 'usr_dev2', 'terminal-6', ?, ?)
    `).run(createdAt, createdAt, createdAt, createdAt);

    db.prepare(`
      INSERT INTO team_members (id, team_id, user_id, role, joined_at)
      VALUES
        ('tm_a1', 'team_alpha', 'usr_dev1', 'manager', ?),
        ('tm_a2', 'team_alpha', 'usr_dev2', 'member', ?),
        ('tm_b1', 'team_beta', 'usr_dev2', 'manager', ?)
    `).run(createdAt, createdAt, createdAt);

    db.prepare(`
      INSERT INTO tasks (
        id, title, description, project_id, workspace_id, team_id, owner_id, priority, status,
        deadline, extended_deadline, is_deadline_exempt, deadline_exemption_reason,
        reassignment_required, reassignment_reason, creator_id, created_at, updated_at
      ) VALUES
        ('T6-ENG-001', 'Due today', 'Fixture', 'terminal-6', 'ws_cindermarch', 'team_alpha', 'usr_dev1', 'P0', 'In Progress',
          '2026-11-21T13:00:00.000Z', NULL, 0, NULL, 0, NULL, 'usr_owner', ?, ?),
        ('T6-ENG-002', 'Overdue blocked', 'Fixture', 'terminal-6', 'ws_cindermarch', 'team_beta', 'usr_dev2', 'P0', 'Blocked',
          '2026-11-20T08:00:00.000Z', NULL, 0, NULL, 1, 'Needs reassignment', 'usr_owner', ?, ?),
        ('T6-ENG-003', 'Due this week', 'Fixture', 'terminal-6', 'ws_cindermarch', 'team_alpha', 'usr_dev1', 'P1', 'Ready for Review',
          '2026-11-25T10:00:00.000Z', NULL, 0, NULL, 0, NULL, 'usr_owner', ?, ?),
        ('T6-ENG-004', 'Backlog owned by owner', 'Fixture', 'terminal-6', 'ws_cindermarch', NULL, 'usr_owner', 'P2', 'Backlog',
          NULL, NULL, 0, NULL, 0, NULL, 'usr_owner', ?, ?),
        ('T6-ENG-005', 'Exempt deadline this week', 'Fixture', 'terminal-6', 'ws_cindermarch', 'team_beta', 'usr_dev2', 'P1', 'Changes Requested',
          '2026-11-22T08:00:00.000Z', NULL, 1, 'Approved exception', 0, NULL, 'usr_owner', ?, ?),
        ('T6-ENG-006', 'Extended deadline', 'Fixture', 'terminal-6', 'ws_cindermarch', 'team_alpha', 'usr_dev1', 'P1', 'Ready to Integrate',
          '2026-11-24T09:00:00.000Z', '2026-11-26T09:00:00.000Z', 0, NULL, 0, NULL, 'usr_owner', ?, ?),
        ('T6-ENG-007', 'Verified with past deadline', 'Fixture', 'terminal-6', 'ws_cindermarch', 'team_alpha', 'usr_dev1', 'P2', 'Verified Complete',
          '2026-11-19T09:00:00.000Z', NULL, 0, NULL, 0, NULL, 'usr_owner', ?, ?),
        ('T6-ENG-008', 'Verified no deadline', 'Fixture', 'terminal-6', 'ws_cindermarch', 'team_beta', 'usr_dev2', 'P2', 'Verified Complete',
          NULL, NULL, 0, NULL, 0, NULL, 'usr_owner', ?, ?),
        ('T6-ENG-009', 'Unassigned in progress', 'Fixture', 'terminal-6', 'ws_cindermarch', NULL, NULL, 'P1', 'In Progress',
          NULL, NULL, 0, NULL, 0, NULL, 'usr_owner', ?, ?),
        ('T6-ENG-010', 'Backlog on alpha', 'Fixture', 'terminal-6', 'ws_cindermarch', 'team_alpha', 'usr_dev1', 'P2', 'Backlog',
          NULL, NULL, 0, NULL, 0, NULL, 'usr_owner', ?, ?)
    `).run(...Array(10).fill([createdAt, createdAt]).flat());

    db.prepare(`
      INSERT INTO reviews (id, task_id, developer_id, reviewer_id, checklist_json, decision, findings, created_at, decision_at)
      VALUES
        ('rev_1', 'T6-ENG-001', 'usr_dev1', 'usr_dev2', '[]', 'Pending', 'Awaiting reviewer', '2026-11-20T10:00:00.000Z', NULL),
        ('rev_2', 'T6-ENG-003', 'usr_dev1', 'usr_owner', '[]', 'Approved', 'Looks good', '2026-11-19T10:00:00.000Z', '2026-11-19T12:00:00.000Z'),
        ('rev_3', 'T6-ENG-002', 'usr_dev2', 'usr_dev1', '[]', 'Pending', 'Investigating', '2026-11-18T10:00:00.000Z', NULL)
    `).run();

    db.prepare(`
      INSERT INTO test_reports (
        id, task_id, repository_id, revision, unity_version, test_suite, result,
        passed_count, failed_count, skipped_count, build_result, runner_identity, source,
        verification_state, start_time, end_time, created_by, created_at
      ) VALUES
        ('rep_1', 'T6-ENG-001', 'Terminal6-Main@cindermarch', 'r1', '2022.3.10f1', 'PlayMode', 'Passed', 12, 0, 1, 'Success', 'ci', 'unity_ci', 'automated_verified', '2026-11-20T09:00:00.000Z', '2026-11-20T09:10:00.000Z', 'usr_dev1', '2026-11-20T09:10:00.000Z'),
        ('rep_2', 'T6-ENG-002', 'Terminal6-Main@cindermarch', 'r2', '2022.3.10f1', 'EditMode', 'Failed', 8, 2, 0, 'Failed', 'ci', 'unity_ci', 'automated_verified', '2026-11-19T09:00:00.000Z', '2026-11-19T09:10:00.000Z', 'usr_dev2', '2026-11-19T09:10:00.000Z'),
        ('rep_3', 'T6-ENG-003', 'Terminal6-Main@cindermarch', 'r3', '2022.3.10f1', 'PlayMode', 'Passed', 10, 0, 0, 'Success', 'ci', 'unity_ci', 'automated_verified', '2026-11-18T09:00:00.000Z', '2026-11-18T09:10:00.000Z', 'usr_dev1', '2026-11-18T09:10:00.000Z'),
        ('rep_4', 'T6-ENG-005', 'Terminal6-Main@cindermarch', 'r4', '2022.3.10f1', 'PlayMode', 'Error', 0, 1, 0, 'Failed', 'ci', 'unity_ci', 'automated_verified', '2026-11-17T09:00:00.000Z', '2026-11-17T09:10:00.000Z', 'usr_dev2', '2026-11-17T09:10:00.000Z'),
        ('rep_5', NULL, 'Terminal6-Main@cindermarch', 'r5', '2022.3.10f1', 'PlayMode', 'Not Run', 0, 0, 0, 'Not Applicable', 'manual', 'manual', 'manual_unverified', '2026-11-16T09:00:00.000Z', '2026-11-16T09:10:00.000Z', 'usr_owner', '2026-11-16T09:10:00.000Z')
    `).run();

    db.prepare(`
      INSERT INTO activity_events (id, actor_id, action, related_task_id, previous_value, new_value, source, metadata_json, created_at)
      VALUES
        ('act_1', 'usr_dev1', 'task_updated', 'T6-ENG-001', 'Backlog', 'In Progress', 'application', '{"field":"status"}', '2026-11-20T11:00:00.000Z'),
        ('act_2', 'usr_dev2', 'review_submitted', 'T6-ENG-002', NULL, 'Pending', 'review', NULL, '2026-11-19T11:00:00.000Z'),
        ('act_3', NULL, 'system_sweep', NULL, NULL, NULL, 'application', NULL, '2026-11-18T11:00:00.000Z')
    `).run();

    db.prepare(`
      INSERT INTO strikes (
        id, workspace_id, user_id, task_id, applicable_deadline, detected_at, reason, status,
        policy_snapshot_json, idempotency_key, created_at, updated_at
      ) VALUES
        ('str_1', 'ws_cindermarch', 'usr_dev2', 'T6-ENG-002', '2026-11-20T08:00:00.000Z', '2026-11-20T09:00:00.000Z', 'Overdue', 'active', '{}', 'idem_1', ?, ?),
        ('str_2', 'ws_cindermarch', 'usr_dev2', 'T6-ENG-002', '2026-11-20T08:00:00.000Z', '2026-11-20T10:00:00.000Z', 'Overdue again', 'active', '{}', 'idem_2', ?, ?),
        ('str_3', 'ws_cindermarch', 'usr_dev1', 'T6-ENG-001', '2026-11-20T08:00:00.000Z', '2026-11-20T11:00:00.000Z', 'Disputed strike', 'disputed', '{}', 'idem_3', ?, ?),
        ('str_4', 'ws_cindermarch', 'usr_dev1', 'T6-ENG-003', '2026-11-20T08:00:00.000Z', '2026-11-20T12:00:00.000Z', 'Reversed strike', 'reversed', '{}', 'idem_4', ?, ?)
    `).run(createdAt, createdAt, createdAt, createdAt, createdAt, createdAt, createdAt, createdAt);

    db.prepare(`
      INSERT INTO integration_configs (key, value_json, updated_at)
      VALUES ('unity_test_runner', '{"status":"connected","lastRun":"2026-11-20T09:10:00.000Z"}', ?)
    `).run(createdAt);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it('returns the exact deterministic overview for the fixture', async () => {
    const overview = await getDashboardOverview('ws_cindermarch', db, NOW);

    expect(overview).toEqual(EXPECTED);
  });
});
