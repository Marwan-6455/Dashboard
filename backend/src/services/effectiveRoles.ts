import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';

/**
 * A management tier never comes from users.roles. It comes from the member's
 * active workspace_members row (or from being the workspace's primary owner),
 * and inherits the lower management capabilities.
 */
const MANAGEMENT_INHERITANCE: Record<string, readonly string[]> = {
  owner: ['super_admin', 'admin', 'team_manager'],
  super_admin: ['admin', 'team_manager'],
  admin: ['team_manager'],
  team_manager: []
};

/**
 * Roles a user may hold from their profile. Anything above team_manager is
 * deliberately excluded so a stale users.roles value cannot grant access.
 */
const PROFILE_NON_MANAGEMENT_ROLES = new Set([
  'developer',
  'reviewer',
  'designer',
  'qa',
  'team_member'
]);

function parseProfileRoles(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((role): role is string => typeof role === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Resolve the roles a user actually holds in a workspace.
 *
 * An active, unsuspended membership row is required; without one the result is
 * empty. The management tier is read only from the membership role, with the
 * workspace's primary owner treated as `owner`. users.roles contributes only
 * non-management roles (`developer`, `reviewer`, `designer`, `qa`,
 * `team_member`) and can never add `owner`, `super_admin`, `admin` or
 * `team_manager`.
 */
export async function getEffectiveRoles(
  userId: string,
  workspaceId: string,
  dbInput?: Db | DatabaseSync
): Promise<Set<string>> {
  const db = asDb(dbInput ?? getDb());

  const member = await db.get<{ role: string; status: string; is_suspended: number | null }>(
    `SELECT role, status, is_suspended
     FROM workspace_members
     WHERE workspace_id = ? AND user_id = ?`,
    [workspaceId, userId]
  );

  if (!member || member.status !== 'active' || Number(member.is_suspended) === 1) {
    return new Set<string>();
  }

  const workspace = await db.get<{ owner_id: string | null; primary_owner_id: string | null }>(
    'SELECT owner_id, primary_owner_id FROM workspaces WHERE id = ?',
    [workspaceId]
  );
  const isPrimaryOwner =
    workspace?.primary_owner_id === userId || workspace?.owner_id === userId;

  const profile = await db.get<{ roles: string | null }>(
    'SELECT roles FROM users WHERE id = ?',
    [userId]
  );

  const membershipTier = isPrimaryOwner ? 'owner' : member.role;
  const effective = new Set<string>();
  effective.add(membershipTier);
  for (const inherited of MANAGEMENT_INHERITANCE[membershipTier] ?? []) {
    effective.add(inherited);
  }

  for (const role of parseProfileRoles(profile?.roles)) {
    if (PROFILE_NON_MANAGEMENT_ROLES.has(role)) {
      effective.add(role);
    }
  }

  return effective;
}
