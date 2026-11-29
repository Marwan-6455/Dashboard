import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import { app } from '../app.js';
import { runMigrations } from '../db/migrations.js';
import { setDbForTesting } from '../db/connection.js';
import { asDb } from '../db/sqliteDb.js';
import { acceptInvitationByToken, provisionInvitedUserByEmail } from '../services/invitationService.js';
import * as activityService from '../services/activityService.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

describe('First-Time Invited User Provisioning', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    enableDevAuth();
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES ('usr_owner', 'owner', 'Studio Owner', 'owner@cindermarch.studio', '', '["owner","admin"]', 'ws_cindermarch', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
      VALUES ('wm_owner', 'ws_cindermarch', 'usr_owner', 'owner', 'active', ?)
      ON CONFLICT(workspace_id, user_id) DO NOTHING
    `).run(now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setDbForTesting(null);
    db.close();
  });

  function insertInvitation(opts: {
    id: string;
    email: string;
    role?: string;
    status?: string;
    expiresOffsetMs?: number;
  }): void {
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + (opts.expiresOffsetMs ?? 7 * 24 * 60 * 60 * 1000)).toISOString();
    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
      VALUES (?, 'ws_cindermarch', ?, ?, ?, ?, 'usr_owner', ?, ?)
    `).run(
      opts.id,
      opts.email,
      `tok_${opts.id}`,
      opts.role ?? 'developer',
      opts.status ?? 'pending',
      now,
      expiresAt
    );
  }

  it('provisions an invited user on first request with the invited role and marks invitation accepted', async () => {
    insertInvitation({ id: 'inv_1', email: 'new.teammate@cindermarch.studio', role: 'team_manager' });

    const res = await request(app)
      .get('/api/auth/me')
      .set(devAuthHeaders('new.teammate@cindermarch.studio'));

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('new.teammate@cindermarch.studio');
    expect(res.body.user.roles).toEqual(['team_manager']);
    expect(res.body.activeWorkspace.role).toBe('team_manager');

    const inv = db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv_1') as { status: string };
    expect(inv.status).toBe('accepted');

    const act = db.prepare("SELECT action FROM activity_events WHERE action = 'invitation_accepted'").get() as { action: string } | undefined;
    expect(act?.action).toBe('invitation_accepted');
  });

  it('returns 403 when no invitation exists for the verified email', async () => {
    const res = await request(app)
      .get('/api/auth/me')
      .set(devAuthHeaders('uninvited@cindermarch.studio'));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Your account is not registered in this workspace.' });
  });

  it('returns 403 and does not provision for expired, revoked, or already-accepted invitations', async () => {
    insertInvitation({ id: 'inv_exp', email: 'expired@cindermarch.studio', expiresOffsetMs: -60_000 });
    insertInvitation({ id: 'inv_rev', email: 'revoked@cindermarch.studio', status: 'revoked' });
    insertInvitation({ id: 'inv_acc', email: 'accepted@cindermarch.studio', status: 'accepted' });

    for (const email of [
      'expired@cindermarch.studio',
      'revoked@cindermarch.studio',
      'accepted@cindermarch.studio'
    ]) {
      const res = await request(app).get('/api/auth/me').set(devAuthHeaders(email));
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'Your account is not registered in this workspace.' });
      const user = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(email);
      expect(user).toBeUndefined();
    }
  });

  it('matches invitation emails case-insensitively', async () => {
    insertInvitation({ id: 'inv_case', email: 'CaseUser@Cindermarch.Studio', role: 'reviewer' });

    const res = await request(app)
      .get('/api/auth/me')
      .set(devAuthHeaders('caseuser@cindermarch.studio'));

    expect(res.status).toBe(200);
    expect(res.body.user.roles).toEqual(['reviewer']);
  });

  it('does not provision on a POST without Origin header (returns 403)', async () => {
    insertInvitation({ id: 'inv_csrf', email: 'forged@cindermarch.studio', role: 'developer' });

    const res = await request(app)
      .post('/api/auth/workspace/switch')
      .set('x-dev-user-email', 'forged@cindermarch.studio')
      .set('x-cindermarch-request', '1')
      .send({ workspaceId: 'ws_cindermarch' });

    expect(res.status).toBe(403);
    const user = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get('forged@cindermarch.studio');
    expect(user).toBeUndefined();
  });

  it('handles concurrent first requests cleanly and creates only one user', async () => {
    insertInvitation({ id: 'inv_conc', email: 'concurrent@cindermarch.studio', role: 'developer' });

    const [res1, res2] = await Promise.all([
      request(app).get('/api/auth/me').set(devAuthHeaders('concurrent@cindermarch.studio')),
      request(app).get('/api/auth/me').set(devAuthHeaders('concurrent@cindermarch.studio'))
    ]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.body.user.id).toBe(res2.body.user.id);

    const countRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE LOWER(email) = 'concurrent@cindermarch.studio'")
      .get() as { cnt: number };
    expect(countRow.cnt).toBe(1);
  });

  it('treats malformed/NaN expires_at as expired and does not provision', async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
      VALUES ('inv_nan', 'ws_cindermarch', 'malformed@cindermarch.studio', 'tok_nan', 'developer', 'pending', 'usr_owner', ?, 'not-a-date')
    `).run(now);

    const res = await request(app)
      .get('/api/auth/me')
      .set(devAuthHeaders('malformed@cindermarch.studio'));

    expect(res.status).toBe(403);
    const inv = db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv_nan') as { status: string };
    expect(inv.status).toBe('expired');
  });

  it('selects an older valid invitation when a newer one is expired and marks the expired one expired', async () => {
    const olderCreated = new Date(Date.now() - 100_000).toISOString();
    const newerCreated = new Date(Date.now() - 10_000).toISOString();
    const validExp = new Date(Date.now() + 86400_000).toISOString();
    const pastExp = new Date(Date.now() - 1000).toISOString();

    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
      VALUES
        ('inv_older_valid', 'ws_cindermarch', 'multi@cindermarch.studio', 'tok_old', 'team_manager', 'pending', 'usr_owner', ?, ?),
        ('inv_newer_exp', 'ws_cindermarch', 'multi@cindermarch.studio', 'tok_new', 'developer', 'pending', 'usr_owner', ?, ?)
    `).run(olderCreated, validExp, newerCreated, pastExp);

    const res = await request(app)
      .get('/api/auth/me')
      .set(devAuthHeaders('multi@cindermarch.studio'));

    expect(res.status).toBe(200);
    expect(res.body.user.roles).toEqual(['team_manager']);

    const oldInv = db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv_older_valid') as { status: string };
    const newInv = db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv_newer_exp') as { status: string };
    expect(oldInv.status).toBe('accepted');
    expect(newInv.status).toBe('expired');
  });

  it('marks expired-only invitations as expired and returns 403', async () => {
    insertInvitation({ id: 'inv_exp_only', email: 'exponly@cindermarch.studio', expiresOffsetMs: -60_000 });

    const res = await request(app)
      .get('/api/auth/me')
      .set(devAuthHeaders('exponly@cindermarch.studio'));

    expect(res.status).toBe(403);
    const inv = db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv_exp_only') as { status: string };
    expect(inv.status).toBe('expired');
  });

  it('concurrent Promise.all provisionInvitedUserByEmail calls create exactly one user, membership, and accepted invitation', async () => {
    insertInvitation({ id: 'inv_direct_conc', email: 'directconc@cindermarch.studio', role: 'developer' });

    const [u1, u2] = await Promise.all([
      provisionInvitedUserByEmail('directconc@cindermarch.studio', db),
      provisionInvitedUserByEmail('directconc@cindermarch.studio', db)
    ]);

    expect(u1).not.toBeNull();
    expect(u2).not.toBeNull();
    expect(u1!.id).toBe(u2!.id);

    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM users WHERE LOWER(email) = 'directconc@cindermarch.studio'").get() as any).c
    ).toBe(1);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM workspace_members WHERE user_id = ?').get(u1!.id) as any).c
    ).toBe(1);
    expect(
      (db.prepare("SELECT status FROM workspace_invitations WHERE id = 'inv_direct_conc'").get() as any).status
    ).toBe('accepted');
  });

  it('returns null and creates no rows if invitation is revoked between read and batch', async () => {
    insertInvitation({ id: 'inv_rev_race', email: 'revrace@cindermarch.studio', role: 'developer' });

    const wrapped = asDb(db);
    const origBatch = wrapped.batch.bind(wrapped);
    vi.spyOn(wrapped, 'batch').mockImplementationOnce(async (stmts) => {
      db.prepare("UPDATE workspace_invitations SET status = 'revoked' WHERE id = 'inv_rev_race'").run();
      return origBatch(stmts);
    });

    const user = await provisionInvitedUserByEmail('revrace@cindermarch.studio', wrapped);
    expect(user).toBeNull();
    expect(
      db.prepare("SELECT id FROM users WHERE LOWER(email) = 'revrace@cindermarch.studio'").get()
    ).toBeUndefined();
    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM workspace_members WHERE user_id != 'usr_owner'").get() as any).c
    ).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS c FROM team_members').get() as any).c).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS c FROM activity_events').get() as any).c).toBe(0);
  });

  it('throws (not null) when a pending invitation references a nonexistent team_id and leaves no user behind', async () => {
    const now = new Date().toISOString();
    const exp = new Date(Date.now() + 86400_000).toISOString();
    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, team_id, status, invited_by, created_at, expires_at)
      VALUES ('inv_bad_team', 'ws_cindermarch', 'badteam@cindermarch.studio', 'tok_bad_team', 'developer', 'team_missing', 'pending', 'usr_owner', ?, ?)
    `).run(now, exp);

    await expect(provisionInvitedUserByEmail('badteam@cindermarch.studio', db)).rejects.toThrow(
      /FOREIGN KEY constraint failed/i
    );

    expect(
      db.prepare("SELECT id FROM users WHERE LOWER(email) = 'badteam@cindermarch.studio'").get()
    ).toBeUndefined();
    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM workspace_members WHERE user_id != 'usr_owner'").get() as any).c
    ).toBe(0);
  });

  it('rolls back user, membership, and invitation status if the last batch statement fails', async () => {
    insertInvitation({ id: 'inv_last_fail', email: 'lastfail@cindermarch.studio', role: 'developer' });

    vi.spyOn(activityService, 'buildGuardedActivityStatement').mockReturnValue({
      sql: 'INSERT INTO nonexistent_table (id) VALUES (?)',
      params: ['x']
    });

    await expect(provisionInvitedUserByEmail('lastfail@cindermarch.studio', db)).rejects.toThrow(/no such table/i);

    expect(
      db.prepare("SELECT id FROM users WHERE LOWER(email) = 'lastfail@cindermarch.studio'").get()
    ).toBeUndefined();
    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM workspace_members WHERE user_id != 'usr_owner'").get() as any).c
    ).toBe(0);
    expect(
      (db.prepare("SELECT status FROM workspace_invitations WHERE id = 'inv_last_fail'").get() as any).status
    ).toBe('pending');
  });

  it('acceptInvitationByToken succeeds on a pending token and rejects an already-accepted token', async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES ('usr_existing', 'existing', 'Existing', 'existing@cindermarch.studio', '', '["developer"]', ?, ?)
    `).run(now, now);

    insertInvitation({ id: 'inv_tok_ok', email: 'existing@cindermarch.studio', role: 'reviewer' });

    const res = await acceptInvitationByToken('tok_inv_tok_ok', 'usr_existing', db);
    expect(res).toEqual({ workspaceId: 'ws_cindermarch' });

    const mem = db.prepare('SELECT role, status FROM workspace_members WHERE user_id = ?').get('usr_existing') as any;
    expect(mem).toEqual({ role: 'reviewer', status: 'active' });

    await expect(acceptInvitationByToken('tok_inv_tok_ok', 'usr_existing', db)).rejects.toThrow(
      /Invalid or expired invitation token/i
    );
  });

  it('provisions two concurrent users with identical local parts using distinct usernames and roles', async () => {
    insertInvitation({ id: 'inv_alice_x', email: 'alice@x.test', role: 'developer' });
    insertInvitation({ id: 'inv_alice_y', email: 'alice@y.test', role: 'reviewer' });

    const [ux, uy] = await Promise.all([
      provisionInvitedUserByEmail('alice@x.test', db),
      provisionInvitedUserByEmail('alice@y.test', db)
    ]);

    expect(ux).not.toBeNull();
    expect(uy).not.toBeNull();
    expect(ux!.username).not.toBe(uy!.username);
    expect([ux!.username, uy!.username].some((u) => u === 'alice')).toBe(true);
    expect([ux!.username, uy!.username].some((u) => /^alice-[a-z0-9]{4}$/.test(u))).toBe(true);
    expect(JSON.parse(ux!.roles)).toEqual(['developer']);
    expect(JSON.parse(uy!.roles)).toEqual(['reviewer']);
  });

  it('retries batch with a fresh unique username when the first derived username collides', async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES ('usr_blocker', 'alice', 'Existing Alice', 'existing.alice@other.test', '', '["developer"]', ?, ?)
    `).run(now, now);

    insertInvitation({ id: 'inv_alice_retry', email: 'alice@retry.test', role: 'team_manager' });

    const user = await provisionInvitedUserByEmail('alice@retry.test', db, {
      deriveUsername: async () => 'alice'
    });

    expect(user).not.toBeNull();
    expect(user!.username).toMatch(/^alice-[a-z0-9]{4}$/);
    expect(JSON.parse(user!.roles)).toEqual(['team_manager']);
  });

  it('retries the batch at most once after any batch failure', async () => {
    insertInvitation({ id: 'inv_retry_once', email: 'retryonce@cindermarch.studio', role: 'developer' });

    const wrapped = asDb(db);
    const origBatch = wrapped.batch.bind(wrapped);
    let batchCalls = 0;
    vi.spyOn(wrapped, 'batch').mockImplementation(async (stmts) => {
      batchCalls += 1;
      if (batchCalls === 1) {
        throw new Error('synthetic batch failure');
      }
      return origBatch(stmts);
    });

    const user = await provisionInvitedUserByEmail('retryonce@cindermarch.studio', wrapped);

    expect(user).not.toBeNull();
    expect(JSON.parse(user!.roles)).toEqual(['developer']);
    expect(batchCalls).toBe(2);
  });

  it('rethrows the original error without retrying when the invitation is no longer pending', async () => {
    insertInvitation({ id: 'inv_no_retry', email: 'noretry@cindermarch.studio', role: 'developer' });

    const wrapped = asDb(db);
    let batchCalls = 0;
    vi.spyOn(wrapped, 'batch').mockImplementation(async () => {
      batchCalls += 1;
      db.prepare("UPDATE workspace_invitations SET status = 'revoked' WHERE id = 'inv_no_retry'").run();
      throw new Error('original batch failure');
    });

    await expect(provisionInvitedUserByEmail('noretry@cindermarch.studio', wrapped)).rejects.toThrow(
      'original batch failure'
    );

    expect(batchCalls).toBe(1);
  });

  it('picks the invitation with the greatest id when created_at ties (independent of insertion order)', async () => {
    const tiedAt = '2026-01-01T00:00:00.000Z';
    const exp = new Date(Date.now() + 86400_000).toISOString();

    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
      VALUES ('inv_b', 'ws_cindermarch', 'tie@cindermarch.studio', 'tok_inv_b', 'reviewer', 'pending', 'usr_owner', ?, ?)
    `).run(tiedAt, exp);
    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
      VALUES ('inv_a', 'ws_cindermarch', 'tie@cindermarch.studio', 'tok_inv_a', 'developer', 'pending', 'usr_owner', ?, ?)
    `).run(tiedAt, exp);

    const user = await provisionInvitedUserByEmail('tie@cindermarch.studio', db);
    expect(user).not.toBeNull();
    expect(JSON.parse(user!.roles)).toEqual(['reviewer']);

    const invB = db.prepare("SELECT status FROM workspace_invitations WHERE id = 'inv_b'").get() as any;
    const invA = db.prepare("SELECT status FROM workspace_invitations WHERE id = 'inv_a'").get() as any;
    expect(invB.status).toBe('accepted');
    expect(invA.status).toBe('pending');
  });
});
