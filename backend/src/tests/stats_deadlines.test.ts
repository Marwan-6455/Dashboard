import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.js';
import { getDashboardOverview } from '../services/statsService.js';
import { getTasks } from '../services/taskService.js';

// Saturday 12:00 in Africa/Cairo (UTC+2).
const NOW = new Date('2026-11-21T10:00:00Z');

describe('Dashboard deadline windows', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);

    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES ('usr_lead', 'lead', 'Engine Lead', 'lead@cindermarch.internal', 'hash', '["admin"]', ?, ?)
    `).run(createdAt, createdAt);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_lead', 'usr_lead', ?, ?)
    `).run(createdAt, createdAt);

    db.prepare(`
      INSERT INTO projects (id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'Terminal 6', 'Horror Game', 'Terminal6-Main@cindermarch', ?)
    `).run(createdAt);
  });

  function addTask(
    id: string,
    status: string,
    deadline: string | null,
    extendedDeadline: string | null = null,
    teamId: string | null = null
  ) {
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (
        id, title, description, project_id, workspace_id, team_id, priority, status, deadline, extended_deadline,
        creator_id, created_at, updated_at
      ) VALUES (?, ?, 'Deadline window test task', 'terminal-6', 'ws_cindermarch', ?, 'P1', ?, ?, ?, 'usr_lead', ?, ?)
    `).run(id, `Task ${id}`, teamId, status, deadline, extendedDeadline, createdAt, createdAt);
  }

  it('classifies past, today and later-this-week deadlines without double counting', async () => {
    addTask('T6-ENG-001', 'In Progress', '2026-11-21T08:00:00.000Z'); // 2 hours ago
    addTask('T6-ENG-002', 'In Progress', '2026-11-21T13:00:00.000Z'); // in 3 hours
    addTask('T6-ENG-003', 'In Progress', '2026-11-26T10:00:00.000Z'); // in 5 days
    addTask('T6-ENG-004', 'Verified Complete', '2026-11-21T08:00:00.000Z');

    const overview = await getDashboardOverview('ws_cindermarch', db, NOW);

    expect(overview.metrics.overdue).toBe(1);
    expect(overview.metrics.dueToday).toBe(1);
    expect(overview.metrics.dueThisWeek).toBe(2);
  });

  it('counts a task due Friday 22:00 in this week', async () => {
    addTask('T6-ENG-005', 'In Progress', '2026-11-27T20:00:00.000Z'); // Friday 22:00 Cairo

    const overview = await getDashboardOverview('ws_cindermarch', db, NOW);

    expect(overview.metrics.overdue).toBe(0);
    expect(overview.metrics.dueToday).toBe(0);
    expect(overview.metrics.dueThisWeek).toBe(1);
  });

  it('does not count a task due Saturday 01:00 in this week', async () => {
    addTask('T6-ENG-006', 'In Progress', '2026-11-27T23:00:00.000Z'); // Saturday 01:00 Cairo

    const overview = await getDashboardOverview('ws_cindermarch', db, NOW);

    expect(overview.metrics.overdue).toBe(0);
    expect(overview.metrics.dueToday).toBe(0);
    expect(overview.metrics.dueThisWeek).toBe(0);
  });

  it('honors extended_deadline over deadline for overdue, dueToday, dueThisWeek, and overdueOnly', async () => {
    // Past deadline, future extended_deadline -> neither overdue nor in overdueOnly
    addTask('T6-ENG-007', 'In Progress', '2020-01-01T10:00:00.000Z', '2099-01-01T10:00:00.000Z');
    // Future deadline, past extended_deadline -> overdue in both overview and overdueOnly
    addTask('T6-ENG-008', 'In Progress', '2099-01-01T10:00:00.000Z', '2020-01-01T10:00:00.000Z');
    // Past deadline, extended_deadline today (NOW + 3h) -> dueToday (and dueThisWeek), not overdue
    addTask('T6-ENG-009', 'In Progress', '2020-01-01T10:00:00.000Z', '2026-11-21T13:00:00.000Z');

    const overview = await getDashboardOverview('ws_cindermarch', db, NOW);
    expect(overview.metrics.overdue).toBe(1);
    expect(overview.metrics.dueToday).toBe(1);
    expect(overview.metrics.dueThisWeek).toBe(1);

    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const overdueTasks = await getTasks({ workspaceId: 'ws_cindermarch', overdueOnly: true }, db as any);
      expect(overdueTasks.map((t) => t.id)).toEqual(['T6-ENG-008']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns total_tasks, complete, in_progress, review, and description in teamWorkloads', async () => {
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES ('team_core', 'ws_cindermarch', 'Core Team', 'core', 'Core systems', 'usr_lead', 'terminal-6', ?, ?)
    `).run(createdAt, createdAt);

    addTask('T6-ENG-010', 'Verified Complete', null, null, 'team_core');
    addTask('T6-ENG-011', 'In Progress', null, null, 'team_core');
    addTask('T6-ENG-012', 'Ready for Review', null, null, 'team_core');
    addTask('T6-ENG-013', 'Backlog', null, null, 'team_core');

    const overview = await getDashboardOverview('ws_cindermarch', db, NOW);
    expect(overview.teamWorkloads).toEqual([
      {
        id: 'team_core',
        name: 'Core Team',
        slug: 'core',
        description: 'Core systems',
        member_count: 0,
        total_tasks: 4,
        complete: 1,
        in_progress: 1,
        review: 1,
        active_tasks_count: 3,
        overdue_count: 0
      }
    ]);
  });
});
