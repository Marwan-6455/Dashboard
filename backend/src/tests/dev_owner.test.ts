import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';
import { ensureDevOwner } from '../db/seed.js';

const WS = 'ws_cindermarch';
const OWNER_EMAIL = 'owner@example.test';
const NOW = '2026-11-01T10:00:00.000Z';

describe('ensureDevOwner (local development)', () => {
  let db: DatabaseSync;
  let savedEnv: NodeJS.ProcessEnv;

  const addUser = (id: string, email: string, roles: string[]) => {
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)
    `).run(id, id, id, email, JSON.stringify(roles), WS, NOW, NOW);
  };

  const addWorkspace = (ownerId: string, primaryOwnerId: string | null) => {
    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES (?, 'Cindermarch Studio', 'cindermarch', ?, ?, ?, ?)
    `).run(WS, ownerId, primaryOwnerId, NOW, NOW);
  };

  const addMember = (id: string, userId: string, role: string) => {
    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES (?, ?, ?, ?, 'active', 0, ?)
    `).run(id, WS, userId, role, NOW);
  };

  const devOwnerUser = () =>
    db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(OWNER_EMAIL) as any;

  const devOwnerMembership = () =>
    db
      .prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get(WS, devOwnerUser()?.id) as any;

  beforeEach(() => {
    savedEnv = { ...process.env };
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);

    process.env.NODE_ENV = 'development';
    process.env.AUTH_MODE = 'dev';
    process.env.ALLOW_DEV_AUTH = '1';

    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = savedEnv;
    db.close();
  });

  it('creates an active owner account when the database has none', () => {
    addUser('usr_lead', 'lead@example.test', ['developer', 'admin']);
    addWorkspace('usr_lead', 'usr_lead');
    addMember('wm_lead', 'usr_lead', 'admin');

    ensureDevOwner(db);

    const owner = devOwnerUser();
    expect(owner).toBeTruthy();
    expect(owner.id).toBe('usr_owner');
    expect(JSON.parse(owner.roles)).toEqual(['owner']);
    expect(owner.workspace_id).toBe(WS);

    const membership = devOwnerMembership();
    expect(membership.role).toBe('owner');
    expect(membership.status).toBe('active');
    expect(membership.is_suspended).toBe(0);

    // An existing workspace owner is never replaced.
    const workspace = db
      .prepare('SELECT owner_id, primary_owner_id FROM workspaces WHERE id = ?')
      .get(WS) as any;
    expect(workspace.owner_id).toBe('usr_lead');
    expect(workspace.primary_owner_id).toBe('usr_lead');
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('is idempotent: two runs leave exactly one owner row and one membership', () => {
    addUser('usr_lead', 'lead@example.test', ['developer']);
    addWorkspace('usr_lead', 'usr_lead');
    addMember('wm_lead', 'usr_lead', 'admin');

    ensureDevOwner(db);
    const first = devOwnerUser();
    ensureDevOwner(db);

    const ownerRows = db
      .prepare('SELECT COUNT(*) as c FROM users WHERE LOWER(email) = ?')
      .get(OWNER_EMAIL) as any;
    const membershipRows = db
      .prepare('SELECT COUNT(*) as c FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get(WS, first.id) as any;

    expect(ownerRows.c).toBe(1);
    expect(membershipRows.c).toBe(1);
    expect(devOwnerUser().id).toBe(first.id);
  });

  it('re-activates a suspended owner membership', () => {
    addUser('usr_lead', 'lead@example.test', ['developer']);
    addWorkspace('usr_lead', 'usr_lead');
    addMember('wm_lead', 'usr_lead', 'admin');

    ensureDevOwner(db);

    db.prepare(`
      UPDATE workspace_members SET role = 'developer', status = 'suspended', is_suspended = 1
      WHERE workspace_id = ? AND user_id = ?
    `).run(WS, devOwnerUser().id);

    ensureDevOwner(db);

    const membership = devOwnerMembership();
    expect(membership.role).toBe('owner');
    expect(membership.status).toBe('active');
    expect(membership.is_suspended).toBe(0);
  });

  it('does nothing when NODE_ENV is test, NODE_ENV is production, AUTH_MODE is access, or ALLOW_DEV_AUTH is not 1', () => {
    const cases = [
      { nodeEnv: 'test', authMode: 'dev', allowDevAuth: '1' },
      { nodeEnv: 'production', authMode: 'dev', allowDevAuth: '1' },
      { nodeEnv: 'development', authMode: 'access', allowDevAuth: '1' },
      { nodeEnv: 'development', authMode: 'dev', allowDevAuth: undefined }
    ];

    addUser('usr_lead', 'lead@example.test', ['developer']);
    addWorkspace('usr_lead', 'usr_lead');
    addMember('wm_lead', 'usr_lead', 'admin');

    for (const c of cases) {
      process.env.NODE_ENV = c.nodeEnv;
      process.env.AUTH_MODE = c.authMode;
      if (c.allowDevAuth === undefined) {
        delete process.env.ALLOW_DEV_AUTH;
      } else {
        process.env.ALLOW_DEV_AUTH = c.allowDevAuth;
      }

      ensureDevOwner(db);

      expect(devOwnerUser()).toBeUndefined();
      const memberCount = db
        .prepare('SELECT COUNT(*) as c FROM workspace_members WHERE workspace_id = ?')
        .get(WS) as any;
      expect(memberCount.c).toBe(1);
    }
  });

  it('leaves other users and memberships unchanged', () => {
    addUser('usr_lead', 'lead@example.test', ['developer', 'admin']);
    addUser('usr_joe', 'joe@example.test', ['developer']);
    addWorkspace('usr_lead', 'usr_lead');
    addMember('wm_lead', 'usr_lead', 'admin');
    addMember('wm_joe', 'usr_joe', 'developer');

    const before = db
      .prepare("SELECT * FROM users WHERE id IN ('usr_lead', 'usr_joe') ORDER BY id")
      .all();
    const membersBefore = db
      .prepare('SELECT * FROM workspace_members ORDER BY id')
      .all();

    ensureDevOwner(db);

    const after = db
      .prepare("SELECT * FROM users WHERE id IN ('usr_lead', 'usr_joe') ORDER BY id")
      .all();
    const membersAfter = db
      .prepare("SELECT * FROM workspace_members WHERE user_id != ? ORDER BY id")
      .all(devOwnerUser().id);

    expect(after).toEqual(before);
    expect(membersAfter).toEqual(membersBefore);
  });

  it('logs the super-admin cap warning instead of throwing', () => {
    addUser('usr_a', 'a@example.test', ['developer']);
    addUser('usr_b', 'b@example.test', ['developer']);
    addUser('usr_c', 'c@example.test', ['developer']);
    addWorkspace('usr_a', 'usr_a');
    addMember('wm_a', 'usr_a', 'owner');
    addMember('wm_b', 'usr_b', 'super_admin');
    addMember('wm_c', 'usr_c', 'super_admin');

    expect(() => ensureDevOwner(db)).not.toThrow();

    expect(devOwnerUser()).toBeUndefined();
    expect(console.warn).toHaveBeenCalledTimes(1);
    const warning = String((console.warn as any).mock.calls[0][0]);
    expect(warning).toMatch(/access control limit/i);
    expect(warning).toMatch(/fresh local database/i);
    expect(warning).toMatch(/DATABASE_PATH/);
  });
});
