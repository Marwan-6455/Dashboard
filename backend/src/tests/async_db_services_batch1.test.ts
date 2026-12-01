import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';
import { SqliteDb } from '../db/sqliteDb.js';
import { AdminService } from '../services/adminService.js';
import { getDashboardOverview } from '../services/statsService.js';
import { runStrikeTick } from '../services/strikeWorker.js';

describe('Async Db conversion: adminService, statsService, strikeWorker', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);

    const now = '2026-11-28T10:00:00.000Z';
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES
        ('usr_owner', 'owner', 'Owner', 'owner@example.test', '', '["owner"]', 'ws_cindermarch', ?, ?),
        ('usr_dev', 'dev', 'Developer', 'dev@example.test', '', '["developer"]', 'ws_cindermarch', ?, ?)
    `).run(now, now, now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch Studio', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
      VALUES
        ('wm_owner', 'ws_cindermarch', 'usr_owner', 'owner', 'active', ?),
        ('wm_dev', 'ws_cindermarch', 'usr_dev', 'developer', 'active', ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'ws_cindermarch', 'Terminal 6', 'Game', 'Terminal6-Main@cindermarch', ?)
    `).run(now);

    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, workspace_id, owner_id, priority, status, deadline, creator_id, created_at, updated_at)
      VALUES ('T6-1', 'Test Task', 'Desc', 'terminal-6', 'ws_cindermarch', 'usr_dev', 'P1', 'In Progress', '2026-11-29T10:00:00.000Z', 'usr_owner', ?, ?)
    `).run(now, now);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    db.close();
  });

  it('AdminService and getDashboardOverview give the same results for SqliteDb and raw DatabaseSync', async () => {
    const wrapped = new SqliteDb(db);
    const fixedNow = new Date('2026-11-28T12:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    const rawAdmin = await AdminService.getAdminOverview('ws_cindermarch', 'usr_owner', db);
    const wrappedAdmin = await AdminService.getAdminOverview('ws_cindermarch', 'usr_owner', wrapped);
    expect(wrappedAdmin).toEqual(rawAdmin);

    const rawAudit = await AdminService.getAuditLog({ workspaceId: 'ws_cindermarch', db });
    const wrappedAudit = await AdminService.getAuditLog({ workspaceId: 'ws_cindermarch', db: wrapped });
    expect(wrappedAudit).toEqual(rawAudit);

    const rawStats = await getDashboardOverview('ws_cindermarch', db, fixedNow);
    const wrappedStats = await getDashboardOverview('ws_cindermarch', wrapped, fixedNow);
    expect(wrappedStats).toEqual(rawStats);
  });

  it('runStrikeTick logs errors and resolves, allowing a following tick to run', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const evaluate = vi
      .fn()
      .mockRejectedValueOnce(new Error('synthetic failure'))
      .mockResolvedValueOnce([]);

    await expect(runStrikeTick({ workspaceId: 'ws_cindermarch', db, evaluate })).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('synthetic failure'));

    await expect(runStrikeTick({ workspaceId: 'ws_cindermarch', db, evaluate })).resolves.toBeUndefined();
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it('runStrikeTick skips overlapping ticks while a previous tick is still running', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const evaluate = vi.fn().mockImplementation(async () => {
      await firstGate;
      return [];
    });

    const tick1 = runStrikeTick({ workspaceId: 'ws_cindermarch', db, evaluate });
    const tick2 = runStrikeTick({ workspaceId: 'ws_cindermarch', db, evaluate });

    await tick2;
    expect(evaluate).toHaveBeenCalledTimes(1);

    releaseFirst();
    await tick1;
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it('supersedes a stale tick after staleAfterMs and does not let the old tick clear the new tick record', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T12:00:00.000Z'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const gate1 = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const gate2 = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const evaluate = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gate1;
        return [];
      })
      .mockImplementationOnce(async () => {
        await gate2;
        return [];
      });

    const tick1 = runStrikeTick({ workspaceId: 'ws_cindermarch', db, evaluate, staleAfterMs: 1000 });
    await runStrikeTick({ workspaceId: 'ws_cindermarch', db, evaluate, staleAfterMs: 1000 });
    expect(evaluate).toHaveBeenCalledTimes(1);

    // Advance past staleAfterMs -> tick 2 supersedes tick 1
    vi.advanceTimersByTime(1001);
    const tick2 = runStrikeTick({ workspaceId: 'ws_cindermarch', db, evaluate, staleAfterMs: 1000 });
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Superseding stale tick'));

    // Old tick 1 finishes while tick 2 is still running -> must NOT clear tick 2's record
    releaseFirst();
    await tick1;

    await runStrikeTick({ workspaceId: 'ws_cindermarch', db, evaluate, staleAfterMs: 1000 });
    expect(evaluate).toHaveBeenCalledTimes(2);

    releaseSecond();
    await tick2;
  });

  it('runStrikeTick wraps a raw DatabaseSync as a Db and passes an injected Db instance unchanged', async () => {
    const rawEvaluate = vi.fn().mockResolvedValue([]);
    await runStrikeTick({ workspaceId: 'ws_cindermarch', db, evaluate: rawEvaluate });

    expect(rawEvaluate).toHaveBeenCalledTimes(1);
    const passedFromRaw = rawEvaluate.mock.calls[0][1];
    expect(typeof passedFromRaw.get).toBe('function');
    expect(typeof passedFromRaw.all).toBe('function');
    expect(typeof passedFromRaw.run).toBe('function');
    expect(typeof passedFromRaw.exec).toBe('function');
    expect(typeof passedFromRaw.batch).toBe('function');

    const wrapped = new SqliteDb(db);
    const dbEvaluate = vi.fn().mockResolvedValue([]);
    await runStrikeTick({ workspaceId: 'ws_cindermarch', db: wrapped, evaluate: dbEvaluate });

    expect(dbEvaluate).toHaveBeenCalledTimes(1);
    expect(dbEvaluate.mock.calls[0][1]).toBe(wrapped);
  });
});
