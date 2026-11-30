import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';
import { acceptInvitationByToken } from '../services/invitationService.js';

const NOW = '2026-01-01T00:00:00.000Z';

describe('Invitation token acceptance', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES
        ('usr_owner', 'owner', 'Studio Owner', 'owner@cindermarch.studio', '', '["owner","admin"]', ?, ?),
        ('usr_alice', 'alice', 'Alice', 'alice@cindermarch.studio', '', '["developer"]', ?, ?),
        ('usr_bob', 'bob', 'Bob', 'bob@cindermarch.studio', '', '["developer"]', ?, ?)
    `).run(NOW, NOW, NOW, NOW, NOW, NOW);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_main', 'Main Studio', 'main', 'usr_owner', 'usr_owner', ?, ?)
    `).run(NOW, NOW);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
      VALUES ('wm_owner', 'ws_main', 'usr_owner', 'owner', 'active', ?)
    `).run(NOW);
  });

  afterEach(() => {
    db.close();
  });

  function insertInvitation(opts: {
    id: string;
    email: string;
    role?: string;
    status?: string;
    expiresAt?: string;
  }): string {
    const token = `tok_${opts.id}`;
    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
      VALUES (?, 'ws_main', ?, ?, ?, ?, 'usr_owner', ?, ?)
    `).run(
      opts.id,
      opts.email,
      token,
      opts.role ?? 'reviewer',
      opts.status ?? 'pending',
      NOW,
      opts.expiresAt ?? '2099-02-01T00:00:00.000Z'
    );
    return token;
  }

  function insertMembership(userId: string, role: string, status = 'active', isSuspended = 0): void {
    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES (?, 'ws_main', ?, ?, ?, ?, ?)
    `).run(`wm_${userId}`, userId, role, status, isSuspended, NOW);
  }

  it('rejects a different registered user holding a valid token, leaving the invitation pending with no membership', async () => {
    const token = insertInvitation({ id: 'inv_alice', email: 'alice@cindermarch.studio' });

    await expect(acceptInvitationByToken(token, 'usr_bob', db)).rejects.toThrow(
      'Invalid or expired invitation token.'
    );

    const inv = db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv_alice') as {
      status: string;
    };
    expect(inv.status).toBe('pending');

    const membership = db
      .prepare('SELECT id FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get('ws_main', 'usr_bob');
    expect(membership).toBeUndefined();
  });

  it('accepts the invitation for the matching registered user', async () => {
    const token = insertInvitation({ id: 'inv_alice_ok', email: 'alice@cindermarch.studio' });

    const result = await acceptInvitationByToken(token, 'usr_alice', db);

    expect(result).toEqual({ workspaceId: 'ws_main' });
    const membership = db
      .prepare('SELECT role, status FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get('ws_main', 'usr_alice');
    expect(membership).toEqual({ role: 'reviewer', status: 'active' });
  });

  it('matches the invitation email case-insensitively', async () => {
    const token = insertInvitation({ id: 'inv_case', email: 'Alice@Cindermarch.Studio' });

    const result = await acceptInvitationByToken(token, 'usr_alice', db);

    expect(result).toEqual({ workspaceId: 'ws_main' });
  });

  it('rejects a pending owner invitation without creating a membership', async () => {
    const token = insertInvitation({ id: 'inv_owner', email: 'alice@cindermarch.studio', role: 'owner' });

    await expect(acceptInvitationByToken(token, 'usr_alice', db)).rejects.toThrow(
      'Invalid or expired invitation token.'
    );

    const membership = db
      .prepare('SELECT id FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get('ws_main', 'usr_alice');
    expect(membership).toBeUndefined();
  });

  it('rejects a pending super_admin invitation without creating a membership', async () => {
    const token = insertInvitation({
      id: 'inv_super',
      email: 'alice@cindermarch.studio',
      role: 'super_admin'
    });

    await expect(acceptInvitationByToken(token, 'usr_alice', db)).rejects.toThrow(
      'Invalid or expired invitation token.'
    );

    const membership = db
      .prepare('SELECT id FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get('ws_main', 'usr_alice');
    expect(membership).toBeUndefined();
  });

  it('rejects a malformed expires_at and marks the invitation expired', async () => {
    const token = insertInvitation({
      id: 'inv_malformed',
      email: 'alice@cindermarch.studio',
      expiresAt: 'not-a-date'
    });

    await expect(acceptInvitationByToken(token, 'usr_alice', db)).rejects.toThrow(
      'This invitation token has expired.'
    );

    const inv = db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv_malformed') as {
      status: string;
    };
    expect(inv.status).toBe('expired');
  });

  it('rejects an expired token and marks the invitation expired', async () => {
    const token = insertInvitation({
      id: 'inv_expired',
      email: 'alice@cindermarch.studio',
      expiresAt: '2020-01-01T00:00:00.000Z'
    });

    await expect(acceptInvitationByToken(token, 'usr_alice', db)).rejects.toThrow(
      'This invitation token has expired.'
    );

    const inv = db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv_expired') as {
      status: string;
    };
    expect(inv.status).toBe('expired');
  });

  it('rejects an existing admin accepting a token for their own workspace and keeps the role and invitation', async () => {
    insertMembership('usr_alice', 'admin');
    const token = insertInvitation({ id: 'inv_admin_member', email: 'alice@cindermarch.studio' });

    await expect(acceptInvitationByToken(token, 'usr_alice', db)).rejects.toThrow(
      'You are already a member of this workspace.'
    );

    const membership = db
      .prepare('SELECT role, status FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get('ws_main', 'usr_alice');
    expect(membership).toEqual({ role: 'admin', status: 'active' });

    const inv = db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv_admin_member') as {
      status: string;
    };
    expect(inv.status).toBe('pending');
  });

  it('rejects an existing owner accepting a token for their own workspace and keeps the role and invitation', async () => {
    insertMembership('usr_alice', 'owner');
    const token = insertInvitation({ id: 'inv_owner_member', email: 'alice@cindermarch.studio' });

    await expect(acceptInvitationByToken(token, 'usr_alice', db)).rejects.toThrow(
      'You are already a member of this workspace.'
    );

    const membership = db
      .prepare('SELECT role, status FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get('ws_main', 'usr_alice');
    expect(membership).toEqual({ role: 'owner', status: 'active' });

    const inv = db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv_owner_member') as {
      status: string;
    };
    expect(inv.status).toBe('pending');
  });

  it('does not re-activate an existing suspended member with a token', async () => {
    insertMembership('usr_alice', 'developer', 'suspended', 1);
    const token = insertInvitation({ id: 'inv_suspended_member', email: 'alice@cindermarch.studio' });

    await expect(acceptInvitationByToken(token, 'usr_alice', db)).rejects.toThrow(
      'You are already a member of this workspace.'
    );

    const membership = db
      .prepare('SELECT role, status, is_suspended FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get('ws_main', 'usr_alice');
    expect(membership).toEqual({ role: 'developer', status: 'suspended', is_suspended: 1 });
  });

  it('does not re-activate an existing rejected member with a token', async () => {
    insertMembership('usr_alice', 'developer', 'rejected');
    const token = insertInvitation({ id: 'inv_rejected_member', email: 'alice@cindermarch.studio' });

    await expect(acceptInvitationByToken(token, 'usr_alice', db)).rejects.toThrow(
      'You are already a member of this workspace.'
    );

    const membership = db
      .prepare('SELECT role, status FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get('ws_main', 'usr_alice');
    expect(membership).toEqual({ role: 'developer', status: 'rejected' });
  });

  it('gives a new member the invited role', async () => {
    const token = insertInvitation({
      id: 'inv_new_member',
      email: 'alice@cindermarch.studio',
      role: 'designer'
    });

    await acceptInvitationByToken(token, 'usr_alice', db);

    const membership = db
      .prepare('SELECT role, status FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get('ws_main', 'usr_alice');
    expect(membership).toEqual({ role: 'designer', status: 'active' });
  });

  it('rejects with 409 and writes nothing when a membership is inserted between pre-check and batch', async () => {
    const token = insertInvitation({
      id: 'inv_race_mem',
      email: 'alice@cindermarch.studio',
      role: 'reviewer'
    });

    await expect(
      acceptInvitationByToken(token, 'usr_alice', db, {
        beforeBatch: () => {
          insertMembership('usr_alice', 'developer', 'active');
        }
      })
    ).rejects.toMatchObject({
      message: 'You are already a member of this workspace.',
      statusCode: 409
    });

    const inv = db.prepare("SELECT status FROM workspace_invitations WHERE id = 'inv_race_mem'").get() as any;
    expect(inv.status).toBe('pending');

    const user = db.prepare("SELECT workspace_id FROM users WHERE id = 'usr_alice'").get() as any;
    expect(user.workspace_id).toBeNull();

    const activities = db
      .prepare("SELECT COUNT(*) as c FROM activity_events WHERE actor_id = 'usr_alice' AND action = 'invitation_accepted'")
      .get() as any;
    expect(activities.c).toBe(0);

    const membership = db
      .prepare("SELECT role, status FROM workspace_members WHERE workspace_id = 'ws_main' AND user_id = 'usr_alice'")
      .get();
    expect(membership).toEqual({ role: 'developer', status: 'active' });
  });
});
