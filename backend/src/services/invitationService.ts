import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import { User, UserRole } from '../types/index.js';
import { recordActivity } from './activityService.js';

export const INVITABLE_ROLES = [
  'team_member',
  'developer',
  'reviewer',
  'designer',
  'qa',
  'team_manager',
  'admin'
] as const;

export type InvitableRole = (typeof INVITABLE_ROLES)[number];

export const NON_MANAGEMENT_INVITABLE_ROLES: readonly InvitableRole[] = [
  'team_member',
  'developer',
  'reviewer',
  'designer',
  'qa'
];

export function isInvitableRole(role: string): role is InvitableRole {
  return (INVITABLE_ROLES as readonly string[]).includes(role);
}

export function validateInvitationGrant(opts: {
  requestedRole: string;
  actorId: string;
  workspaceId: string;
  teamId?: string | null;
  db?: DatabaseSync;
}): { allowed: true; role: InvitableRole } | { allowed: false; statusCode: number; error: string } {
  const { requestedRole, actorId, workspaceId, teamId } = opts;
  const db = opts.db || getDb();

  if (!isInvitableRole(requestedRole)) {
    return {
      allowed: false,
      statusCode: 400,
      error: `Role '${requestedRole}' cannot be granted via invitation. Allowed roles: ${INVITABLE_ROLES.join(', ')}.`
    };
  }

  const ws = db.prepare('SELECT owner_id, primary_owner_id FROM workspaces WHERE id = ?').get(workspaceId) as
    | { owner_id: string; primary_owner_id: string | null }
    | undefined;
  const primaryOwnerId = ws?.primary_owner_id || ws?.owner_id;

  const memberRow = db
    .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .get(workspaceId, actorId) as { role: UserRole } | undefined;
  const userRow = db.prepare('SELECT roles FROM users WHERE id = ?').get(actorId) as { roles: string } | undefined;

  let userRoles: string[] = [];
  if (userRow?.roles) {
    try {
      userRoles = JSON.parse(userRow.roles);
    } catch {
      userRoles = [];
    }
  }

  const isOwnerOrSuperAdmin =
    actorId === primaryOwnerId ||
    memberRow?.role === 'owner' ||
    memberRow?.role === 'super_admin' ||
    userRoles.includes('owner') ||
    userRoles.includes('super_admin');

  if (isOwnerOrSuperAdmin) {
    return { allowed: true, role: requestedRole };
  }

  const isAdmin = memberRow?.role === 'admin' || userRoles.includes('admin');
  if (isAdmin) {
    if (requestedRole === 'admin') {
      return {
        allowed: false,
        statusCode: 403,
        error: 'Only workspace owners or super admins can invite admin accounts.'
      };
    }
    return { allowed: true, role: requestedRole };
  }

  const isTeamManager = memberRow?.role === 'team_manager' || userRoles.includes('team_manager');
  if (isTeamManager) {
    if (!(NON_MANAGEMENT_INVITABLE_ROLES as readonly string[]).includes(requestedRole)) {
      return {
        allowed: false,
        statusCode: 403,
        error: 'Team managers can only invite non-management roles.'
      };
    }

    if (!teamId) {
      return {
        allowed: false,
        statusCode: 403,
        error: 'Team managers can only invite members into their own team.'
      };
    }

    const managesTeam = db
      .prepare(`
        SELECT t.id FROM teams t
        WHERE t.id = ? AND t.workspace_id = ?
          AND (
            t.manager_id = ?
            OR EXISTS (
              SELECT 1 FROM team_members tm
              WHERE tm.team_id = t.id AND tm.user_id = ? AND tm.role = 'manager'
            )
          )
      `)
      .get(teamId, workspaceId, actorId, actorId);

    if (!managesTeam) {
      return {
        allowed: false,
        statusCode: 403,
        error: 'Team managers can only invite members into a team they manage.'
      };
    }

    return { allowed: true, role: requestedRole };
  }

  return {
    allowed: false,
    statusCode: 403,
    error: 'Only workspace owners, super admins, admins, or team managers can invite new members.'
  };
}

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
    db.prepare(`
      INSERT OR IGNORE INTO team_members (id, team_id, user_id, role, joined_at)
      VALUES (?, ?, ?, 'member', ?)
    `).run(`tm_${uuidv4().slice(0, 8)}`, inv.team_id, userId, now);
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

    const candidates = db
      .prepare(`
        SELECT * FROM workspace_invitations
        WHERE LOWER(email) = ? AND status = 'pending'
        ORDER BY created_at DESC, rowid DESC
      `)
      .all(email) as unknown as InvitationRow[];

    const nowMs = Date.now();
    let validInv: InvitationRow | null = null;
    for (const cand of candidates) {
      const expiresMs = Date.parse(cand.expires_at);
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
        db.prepare("UPDATE workspace_invitations SET status = 'expired' WHERE id = ?").run(cand.id);
      } else if (!validInv) {
        validInv = cand;
      }
    }

    if (!validInv || !isInvitableRole(validInv.role)) {
      db.exec('COMMIT;');
      return null;
    }

    const inv = validInv;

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
