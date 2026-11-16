import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.js';
import { getDashboardOverview } from '../services/statsService.js';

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

  function addTask(id: string, status: string, deadline: string | null) {
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (
        id, title, description, project_id, workspace_id, priority, status, deadline,
        creator_id, created_at, updated_at
      ) VALUES (?, ?, 'Deadline window test task', 'terminal-6', 'ws_cindermarch', 'P1', ?, ?, 'usr_lead', ?, ?)
    `).run(id, `Task ${id}`, status, deadline, createdAt, createdAt);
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
});
