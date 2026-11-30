import crypto from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db, DbBatchStatement } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { User, UserRole } from '../types/index.js';
import { buildGuardedActivityStatement } from './activityService.js';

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

/**
 * A malformed or unparseable expires_at counts as expired so callers can never
 * treat a broken timestamp as a valid invitation.
 */
export function isInvitationExpired(expiresAt: string, nowMs: number): boolean {
  const expiresMs = Date.parse(expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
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

function randomAlnum4(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(4);
  let out = '';
  for (let i = 0; i < 4; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

async function deriveUniqueUsername(email: string, db: Db): Promise<string> {
  const localPart = email.split('@')[0] || 'member';
  const base =
    localPart
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .replace(/^_+|_+$/g, '') || 'member';

  let candidate = base;
  while (await db.get('SELECT id FROM users WHERE username = ?', [candidate])) {
    candidate = `${base}-${randomAlnum4()}`;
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
  inv: InvitationRow,
  userId: string,
  now: string
): DbBatchStatement[] {
  const membershipId = `wm_${Date.now()}_${uuidv4().slice(0, 8)}`;
  const pendingGuard = "EXISTS (SELECT 1 FROM workspace_invitations WHERE id = ? AND status = 'pending')";
  const createdMembershipGuard = 'EXISTS (SELECT 1 FROM workspace_members WHERE id = ?)';
  const bothGuards = `${pendingGuard} AND ${createdMembershipGuard}`;

  const statements: DbBatchStatement[] = [
    {
      sql: `
        INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
        SELECT ?, ?, ?, ?, 'active', ?
        WHERE ${pendingGuard}
        ON CONFLICT(workspace_id, user_id) DO NOTHING
      `,
      params: [membershipId, inv.workspace_id, userId, inv.role, now, inv.id]
    }
  ];

  if (inv.team_id) {
    statements.push({
      sql: `
        INSERT OR IGNORE INTO team_members (id, team_id, user_id, role, joined_at)
        SELECT ?, ?, ?, 'member', ?
        WHERE ${bothGuards}
      `,
      params: [`tm_${uuidv4().slice(0, 8)}`, inv.team_id, userId, now, inv.id, membershipId]
    });
  }

  statements.push(
    {
      sql: `UPDATE users SET workspace_id = ?, updated_at = ? WHERE id = ? AND ${bothGuards}`,
      params: [inv.workspace_id, now, userId, inv.id, membershipId]
    },
    buildGuardedActivityStatement(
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
      bothGuards,
      [inv.id, membershipId]
    ),
    {
      sql: `UPDATE workspace_invitations SET status = 'accepted' WHERE id = ? AND status = 'pending' AND ${createdMembershipGuard}`,
      params: [inv.id, membershipId]
    }
  );

  return statements;
}

/**
 * Provision a user and workspace membership on first authenticated request when
 * a pending, non-expired invitation exists for the verified email.
 * Uses a single atomic Db.batch where every write is guarded on the invitation
 * still being pending, and decides success from the final UPDATE's changes.
 */
export async function provisionInvitedUserByEmail(
  normalizedEmail: string,
  dbOrRaw: Db | DatabaseSync = getDb(),
  options?: { deriveUsername?: (email: string, db: Db) => Promise<string> }
): Promise<User | null> {
  const email = normalizedEmail.trim().toLowerCase();
  if (!email) return null;

  const db = asDb(dbOrRaw);

  const existing = await db.get<User>('SELECT * FROM users WHERE LOWER(email) = ?', [email]);
  if (existing) {
    return existing;
  }

  const candidates = await db.all<InvitationRow>(
    `
      SELECT * FROM workspace_invitations
      WHERE LOWER(email) = ? AND status = 'pending'
      ORDER BY created_at DESC, id DESC
    `,
    [email]
  );

  const nowMs = Date.now();
  let validInv: InvitationRow | null = null;
  for (const cand of candidates) {
    if (isInvitationExpired(cand.expires_at, nowMs)) {
      await db.run("UPDATE workspace_invitations SET status = 'expired' WHERE id = ?", [cand.id]);
    } else if (!validInv) {
      validInv = cand;
    }
  }

  if (!validInv || !isInvitableRole(validInv.role)) {
    return null;
  }

  const inv = validInv;
  const now = new Date().toISOString();
  const userId = `usr_${uuidv4().slice(0, 12)}`;
  const displayName = deriveDisplayName(email);
  const roles = JSON.stringify([inv.role]);
  const deriveFn = options?.deriveUsername ?? deriveUniqueUsername;

  const buildBatch = (uname: string): DbBatchStatement[] => [
    {
      sql: `
        INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
        SELECT ?, ?, ?, ?, '', ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM workspace_invitations WHERE id = ? AND status = 'pending')
      `,
      params: [userId, uname, displayName, email, roles, inv.workspace_id, now, now, inv.id]
    },
    ...acceptInvitationForUser(inv, userId, now)
  ];

  const username = await deriveFn(email, db);
  let results;
  try {
    results = await db.batch(buildBatch(username));
  } catch (err) {
    // A user with this email already exists when another request won the race.
    const winner = await db.get<User>('SELECT * FROM users WHERE LOWER(email) = ?', [email]);
    if (winner) {
      return winner;
    }

    // Retry once with a freshly derived username, but only while the invitation
    // is still pending. The retry's error is the one surfaced to the caller.
    const stillPending = await db.get<{ id: string }>(
      "SELECT id FROM workspace_invitations WHERE id = ? AND status = 'pending'",
      [inv.id]
    );
    if (!stillPending) {
      throw err;
    }
    const retryUsername = await deriveUniqueUsername(email, db);
    results = await db.batch(buildBatch(retryUsername));
  }

  if (results[results.length - 1]?.changes !== 1) {
    return (await db.get<User>('SELECT * FROM users WHERE LOWER(email) = ?', [email])) ?? null;
  }

  return (await db.get<User>('SELECT * FROM users WHERE id = ?', [userId])) ?? null;
}

export async function acceptInvitationByToken(
  invitationToken: string,
  userId: string,
  dbOrRaw: Db | DatabaseSync = getDb(),
  options?: { beforeBatch?: (db: Db) => Promise<void> | void }
): Promise<{ workspaceId: string }> {
  const db = asDb(dbOrRaw);
  const inv = await db.get<InvitationRow>(
    `
      SELECT * FROM workspace_invitations
      WHERE invitation_token = ? AND status = 'pending'
    `,
    [invitationToken.trim()]
  );

  if (!inv) {
    const err: any = new Error('Invalid or expired invitation token.');
    err.statusCode = 400;
    throw err;
  }

  // Owner and super_admin rows can never be accepted through a token, even if
  // one was inserted outside the invitation grant flow.
  if (!isInvitableRole(inv.role)) {
    const err: any = new Error('Invalid or expired invitation token.');
    err.statusCode = 400;
    throw err;
  }

  if (isInvitationExpired(inv.expires_at, Date.now())) {
    await db.run("UPDATE workspace_invitations SET status = 'expired' WHERE id = ?", [inv.id]);
    const err: any = new Error('This invitation token has expired.');
    err.statusCode = 400;
    throw err;
  }

  // The token is only valid for the account it was issued to. Read the caller's
  // email before any write so a mismatch leaves the invitation untouched.
  const caller = await db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [userId]);
  const callerEmail = (caller?.email || '').trim().toLowerCase();
  if (!callerEmail || callerEmail !== inv.email.trim().toLowerCase()) {
    const err: any = new Error('Invalid or expired invitation token.');
    err.statusCode = 400;
    throw err;
  }

  // Accepting a token must never modify an existing membership (any status),
  // so refuse before the batch instead of silently leaving it untouched.
  const existingMembership = await db.get<{ id: string }>(
    'SELECT id FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
    [inv.workspace_id, userId]
  );
  if (existingMembership) {
    const err: any = new Error('You are already a member of this workspace.');
    err.statusCode = 409;
    throw err;
  }

  if (options?.beforeBatch) {
    await options.beforeBatch(db);
  }

  const now = new Date().toISOString();
  const results = await db.batch(acceptInvitationForUser(inv, userId, now));
  if (results[results.length - 1]?.changes !== 1) {
    const racedMembership = await db.get<{ id: string }>(
      'SELECT id FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
      [inv.workspace_id, userId]
    );
    if (racedMembership) {
      const err: any = new Error('You are already a member of this workspace.');
      err.statusCode = 409;
      throw err;
    }
    const err: any = new Error('Invalid or expired invitation token.');
    err.statusCode = 400;
    throw err;
  }

  return { workspaceId: inv.workspace_id };
}
