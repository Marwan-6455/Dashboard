import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import { User } from '../types/index.js';
import { recordActivity } from './activityService.js';

interface InvitationRow {
  id: string;
  workspace_id: string;
  email: string;
  invitation_token: string;
  role: string;
  team_id: string | null;
  status: string;
  invited_by: string;
  created_at: string;
  expires_at: string;
}

function deriveUniqueUsername(email: string, db: DatabaseSync): string {
  const localPart = email.split('@')[0] || 'member';
  const base =
    localPart
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .replace(/^_+|_+$/g, '') || 'member';

  let candidate = base;
  while (db.prepare('SELECT id FROM users WHERE username = ?').get(candidate)) {
    candidate = `${base}_${uuidv4().slice(0, 6)}`;
  }
  return candidate;
}

function deriveDisplayName(email: string): string {
  const localPart = (email.split('@')[0] || 'member').trim();
  const cleaned = localPart
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Workspace Member';
  return cleaned
    .split(' ')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function acceptInvitationForUser(
  db: DatabaseSync,
  inv: InvitationRow,
  userId: string,
  now: string
): void {
  db.prepare(`
    INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
    VALUES (?, ?, ?, ?, 'active', ?)
    ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = excluded.role, status = 'active'
  `).run(`wm_${Date.now()}_${uuidv4().slice(0, 8)}`, inv.workspace_id, userId, inv.role, now);

  if (inv.team_id) {
    const teamRole = inv.role === 'team_manager' ? 'manager' : 'member';
    db.prepare(`
      INSERT OR IGNORE INTO team_members (id, team_id, user_id, role, joined_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(`tm_${uuidv4().slice(0, 8)}`, inv.team_id, userId, teamRole, now);
  }

  db.prepare("UPDATE workspace_invitations SET status = 'accepted' WHERE id = ?").run(inv.id);
  db.prepare('UPDATE users SET workspace_id = ?, updated_at = ? WHERE id = ?').run(inv.workspace_id, now, userId);

  recordActivity(
    {
      actorId: userId,
      action: 'invitation_accepted',
      newValue: inv.role,
      source: 'application',
      metadata: {
        invitationId: inv.id,
        workspaceId: inv.workspace_id,
        role: inv.role
      }
    },
    db
  );
}

/**
 * Provision a user and workspace membership on first authenticated request when
 * a pending, non-expired invitation exists for the verified email.
 * Runs inside BEGIN IMMEDIATE so concurrent first requests create only one user.
 */
export function provisionInvitedUserByEmail(
  normalizedEmail: string,
  db: DatabaseSync = getDb()
): User | null {
  const email = normalizedEmail.trim().toLowerCase();
  if (!email) return null;

  db.exec('BEGIN IMMEDIATE;');
  try {
    const existing = db
      .prepare('SELECT * FROM users WHERE LOWER(email) = ?')
      .get(email) as User | undefined;
    if (existing) {
      db.exec('COMMIT;');
      return existing;
    }

    const inv = db
      .prepare(`
        SELECT * FROM workspace_invitations
        WHERE LOWER(email) = ? AND status = 'pending'
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `)
      .get(email) as InvitationRow | undefined;

    if (!inv) {
      db.exec('ROLLBACK;');
      return null;
    }

    if (new Date(inv.expires_at).getTime() < Date.now()) {
      db.exec('ROLLBACK;');
      return null;
    }

    const now = new Date().toISOString();
    const userId = `usr_${uuidv4().slice(0, 12)}`;
    const username = deriveUniqueUsername(email, db);
    const displayName = deriveDisplayName(email);
    const roles = JSON.stringify([inv.role]);

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)
    `).run(userId, username, displayName, email, roles, inv.workspace_id, now, now);

    acceptInvitationForUser(db, inv, userId, now);

    const createdUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as unknown as User;
    db.exec('COMMIT;');
    return createdUser;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}

export function acceptInvitationByToken(
  invitationToken: string,
  userId: string,
  db: DatabaseSync = getDb()
): { workspaceId: string } {
  const inv = db
    .prepare(`
      SELECT * FROM workspace_invitations
      WHERE invitation_token = ? AND status = 'pending'
    `)
    .get(invitationToken.trim()) as InvitationRow | undefined;

  if (!inv) {
    const err: any = new Error('Invalid or expired invitation token.');
    err.statusCode = 400;
    throw err;
  }

  if (new Date(inv.expires_at).getTime() < Date.now()) {
    db.prepare("UPDATE workspace_invitations SET status = 'expired' WHERE id = ?").run(inv.id);
    const err: any = new Error('This invitation token has expired.');
    err.statusCode = 400;
    throw err;
  }

  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE;');
  try {
    acceptInvitationForUser(db, inv, userId, now);
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback failure
    }
    throw err;
  }

  return { workspaceId: inv.workspace_id };
}
