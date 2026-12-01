import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { getUVCSProvider } from './uvcsService.js';
import { getDeadlineWindows } from '../utils/deadlineWindows.js';

export async function getDashboardOverview(
  workspaceId: string = 'ws_cindermarch',
  dbOrRaw: Db | DatabaseSync = getDb(),
  now: Date = new Date()
): Promise<any> {
  const db = asDb(dbOrRaw);
  const { nowIso, startOfTomorrowIso, endOfWeekIso } = getDeadlineWindows(now);

  // All of these reads are independent, so run them concurrently.
  const [
    statusRows,
    totalTasksRow,
    dueTodayRow,
    overdueRow,
    dueThisWeekRow,
    testRows,
    teamWorkloads,
    workload,
    upcomingDeadlines,
    activeStrikesRow,
    suspendedRow,
    disputedRow,
    recentReviews,
    recentReports,
    recentActivity
  ] = await Promise.all([
    // 1. Task counts by status
    db.all<{ status: string; count: number }>(
      `
      SELECT status, COUNT(*) as count 
      FROM tasks 
      WHERE workspace_id = ? OR workspace_id IS NULL
      GROUP BY status
    `,
      [workspaceId]
    ),
    db.get<{ count: number }>('SELECT COUNT(*) as count FROM tasks WHERE workspace_id = ? OR workspace_id IS NULL', [
      workspaceId
    ]),
    db.get<{ count: number }>(
      `
      SELECT COUNT(*) as count FROM tasks 
      WHERE (workspace_id = ? OR workspace_id IS NULL)
        AND COALESCE(extended_deadline, deadline) IS NOT NULL 
        AND COALESCE(extended_deadline, deadline) >= ? AND COALESCE(extended_deadline, deadline) < ?
        AND status != 'Verified Complete'
    `,
      [workspaceId, nowIso, startOfTomorrowIso]
    ),
    db.get<{ count: number }>(
      `
      SELECT COUNT(*) as count FROM tasks 
      WHERE (workspace_id = ? OR workspace_id IS NULL)
        AND COALESCE(extended_deadline, deadline) IS NOT NULL 
        AND COALESCE(extended_deadline, deadline) < ?
        AND status != 'Verified Complete'
    `,
      [workspaceId, nowIso]
    ),
    // The studio week runs Saturday 00:00 to the following Saturday 00:00 in the
    // studio time zone, so Friday 23:59:59 is the last included moment. Already
    // overdue tasks are excluded here so they are not double counted.
    db.get<{ count: number }>(
      `
      SELECT COUNT(*) as count FROM tasks 
      WHERE (workspace_id = ? OR workspace_id IS NULL)
        AND COALESCE(extended_deadline, deadline) IS NOT NULL 
        AND COALESCE(extended_deadline, deadline) >= ? AND COALESCE(extended_deadline, deadline) < ?
        AND status != 'Verified Complete'
    `,
      [workspaceId, nowIso, endOfWeekIso]
    ),
    // 2. Test Reports summary
    db.all<{ result: string; count: number }>(
      `
      SELECT result, COUNT(*) as count 
      FROM test_reports 
      GROUP BY result
    `
    ),
    // 3. Team Workloads summary across the 6 teams
    db.all(
      `
      SELECT 
        tm.id,
        tm.name,
        tm.slug,
        tm.description,
        COUNT(DISTINCT mem.user_id) as member_count,
        COUNT(DISTINCT t.id) as total_tasks,
        COUNT(DISTINCT CASE WHEN t.status = 'Verified Complete' THEN t.id END) as complete,
        COUNT(DISTINCT CASE WHEN t.status = 'In Progress' THEN t.id END) as in_progress,
        COUNT(DISTINCT CASE WHEN t.status = 'Ready for Review' THEN t.id END) as review,
        COUNT(DISTINCT CASE WHEN t.status != 'Verified Complete' THEN t.id END) as active_tasks_count,
        COUNT(DISTINCT CASE WHEN COALESCE(t.extended_deadline, t.deadline) IS NOT NULL AND COALESCE(t.extended_deadline, t.deadline) < ? AND t.status != 'Verified Complete' THEN t.id END) as overdue_count
      FROM teams tm
      LEFT JOIN team_members mem ON mem.team_id = tm.id
      LEFT JOIN tasks t ON t.team_id = tm.id AND (t.workspace_id = ? OR t.workspace_id IS NULL)
      WHERE tm.workspace_id = ?
      GROUP BY tm.id
      ORDER BY tm.name ASC
    `,
      [nowIso, workspaceId, workspaceId]
    ),
    // 4. Developer Workload
    db.all(
      `
      SELECT 
        u.id, 
        u.display_name, 
        u.username,
        u.roles,
        u.avatar_url,
        COUNT(t.id) as assigned_tasks,
        SUM(CASE WHEN t.status = 'In Progress' THEN 1 ELSE 0 END) as in_progress_tasks,
        SUM(CASE WHEN t.status = 'Ready for Review' THEN 1 ELSE 0 END) as review_tasks,
        SUM(CASE WHEN t.status = 'Blocked' THEN 1 ELSE 0 END) as blocked_tasks,
        SUM(CASE WHEN t.status = 'Verified Complete' THEN 1 ELSE 0 END) as completed_tasks,
        (SELECT COUNT(*) FROM reviews r WHERE r.reviewer_id = u.id AND r.decision = 'Pending') as pending_reviews_as_reviewer
      FROM users u
      JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = ?
      LEFT JOIN tasks t ON t.owner_id = u.id AND (t.workspace_id = ? OR t.workspace_id IS NULL)
      WHERE u.id != 'usr_cindermarch_assistant'
      GROUP BY u.id
      ORDER BY assigned_tasks DESC
    `,
      [workspaceId, workspaceId]
    ),
    // 4. Upcoming Deadlines with Strike Policy metadata
    db.all(
      `
      SELECT 
        t.id, t.title, t.priority, t.status, t.deadline,
        t.extended_deadline, t.is_deadline_exempt, t.deadline_exemption_reason,
        t.reassignment_required, t.reassignment_reason,
        u.display_name as owner_name
      FROM tasks t
      LEFT JOIN users u ON t.owner_id = u.id
      WHERE (t.deadline IS NOT NULL OR t.extended_deadline IS NOT NULL) 
        AND t.status != 'Verified Complete'
        AND (t.workspace_id = ? OR t.workspace_id IS NULL)
      ORDER BY COALESCE(t.extended_deadline, t.deadline) ASC
      LIMIT 6
    `,
      [workspaceId]
    ),
    // Disciplinary & Strike Accountability Metrics
    db.get<{ count: number }>(
      `SELECT COUNT(*) as count FROM strikes WHERE (workspace_id = ? OR workspace_id IS NULL) AND status = 'active'`,
      [workspaceId]
    ),
    db.get<{ count: number }>(
      `SELECT COUNT(*) as count FROM workspace_members WHERE workspace_id = ? AND is_suspended = 1`,
      [workspaceId]
    ),
    db.get<{ count: number }>(
      `SELECT COUNT(*) as count FROM strikes WHERE (workspace_id = ? OR workspace_id IS NULL) AND status = 'disputed'`,
      [workspaceId]
    ),
    // 5. Recent Review Decisions
    db.all(
      `
      SELECT 
        r.id, r.task_id, r.decision, r.findings, r.created_at, r.decision_at,
        t.title as task_title,
        u_dev.display_name as developer_name,
        u_rev.display_name as reviewer_name
      FROM reviews r
      JOIN tasks t ON r.task_id = t.id
      JOIN users u_dev ON r.developer_id = u_dev.id
      JOIN users u_rev ON r.reviewer_id = u_rev.id
      ORDER BY r.created_at DESC
      LIMIT 6
    `
    ),
    // 6. Recent Test/Build Reports
    db.all(
      `
      SELECT 
        r.id, r.task_id, r.revision, r.unity_version, r.test_suite, r.result,
        r.passed_count, r.failed_count, r.build_result, r.source, r.verification_state,
        r.created_at,
        t.title as task_title
      FROM test_reports r
      LEFT JOIN tasks t ON r.task_id = t.id
      ORDER BY r.created_at DESC
      LIMIT 6
    `
    ),
    // 7. Recent Activity Events
    db.all(
      `
      SELECT 
        a.*,
        u.display_name as actor_name,
        t.title as task_title
      FROM activity_events a
      LEFT JOIN users u ON a.actor_id = u.id
      LEFT JOIN tasks t ON a.related_task_id = t.id
      ORDER BY a.created_at DESC
      LIMIT 10
    `
    )
  ]);

  const statusMap: Record<string, number> = {};
  statusRows.forEach((r) => {
    statusMap[r.status] = r.count;
  });

  const totalTasks = totalTasksRow?.count || 0;

  const openTasks =
    (statusMap['Backlog'] || 0) +
    (statusMap['In Progress'] || 0) +
    (statusMap['Ready for Review'] || 0) +
    (statusMap['Changes Requested'] || 0) +
    (statusMap['Ready to Integrate'] || 0) +
    (statusMap['Blocked'] || 0);

  const dueToday = dueTodayRow?.count || 0;
  const overdueCount = overdueRow?.count || 0;
  const dueThisWeek = dueThisWeekRow?.count || 0;

  const testMap: Record<string, number> = {};
  testRows.forEach((r) => {
    testMap[r.result] = r.count;
  });

  const activeStrikesCount = activeStrikesRow?.count || 0;
  const suspendedMembersCount = suspendedRow?.count || 0;
  const disputedStrikesCount = disputedRow?.count || 0;

  // 8. Integrations real status
  const uvcsStatus = await getUVCSProvider().getStatus();

  const configs = await db.all<{ key: string; value_json: string }>(
    'SELECT key, value_json FROM integration_configs'
  );
  const configMap: Record<string, any> = {};
  configs.forEach((c) => {
    try {
      configMap[c.key] = JSON.parse(c.value_json);
    } catch {
      configMap[c.key] = {};
    }
  });

  return {
    metrics: {
      totalTasks,
      openTasks,
      inProgress: statusMap['In Progress'] || 0,
      awaitingReview: statusMap['Ready for Review'] || 0,
      changesRequested: statusMap['Changes Requested'] || 0,
      readyToIntegrate: statusMap['Ready to Integrate'] || 0,
      blocked: statusMap['Blocked'] || 0,
      verifiedComplete: statusMap['Verified Complete'] || 0,
      dueToday,
      dueThisWeek,
      overdue: overdueCount,
      failedTests: (testMap['Failed'] || 0) + (testMap['Error'] || 0),
      passedTests: testMap['Passed'] || 0
    },
    teamWorkloads,
    workload,
    upcomingDeadlines,
    recentReviews,
    recentReports,
    recentActivity,
    disciplinary: {
      activeStrikesCount,
      suspendedMembersCount,
      disputedStrikesCount,
      maxStrikes: 5
    },
    integrations: {
      uvcs: uvcsStatus,
      unityTestRunner: configMap['unity_test_runner'] || { status: 'ready_for_ingestion' }
    }
  };
}
