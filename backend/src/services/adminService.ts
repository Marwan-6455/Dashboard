import { v4 as uuidv4 } from 'uuid';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db, DbBatchStatement } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import { INVITABLE_ROLES, isInvitableRole } from './invitationService.js';
import { UserRole, AdminAuditEntry } from '../types/index.js';

export interface AdminOverview {
  primaryOwner: {
    id: string;
    username: string;
    displayName: string;
    email: string;
    avatarUrl?: string | null;
  };
  superAdmins: Array<{
    id: string;
    username: string;
    displayName: string;
    email: string;
    avatarUrl?: string | null;
    appointedAt: string;
  }>;
  superAdminSlots: {
    max: number;
    maxSlots: number;
    used: number;
    usedSlots: number;
    available: number;
    availableSlots: number;
  };
  counts: {
    totalMembers: number;
    activeMembers: number;
    suspendedMembers: number;
    pendingApprovals: number;
    teamManagers: number;
    teams: number;
    projects: number;
    invitations: number;
  };
  canManageSuperAdmins: boolean; // Only true for Primary Owner
}

export class AdminService {
  static buildAuditStatement(params: {
    workspaceId: string;
    actorId: string;
    actorName: string;
    action: string;
    targetType: string;
    targetId?: string | null;
    targetName?: string | null;
    details?: any;
    reason?: string | null;
    ipAddress?: string | null;
  }): DbBatchStatement {
    const id = `audit_${Date.now()}_${uuidv4().slice(0, 8)}`;
    const now = new Date().toISOString();

    return {
      sql: `
      INSERT INTO admin_audit_log (
        id, workspace_id, actor_id, actor_name, action, target_type, target_id, target_name, details_json, reason, ip_address, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      params: [
        id,
        params.workspaceId,
        params.actorId,
        params.actorName,
        params.action,
        params.targetType,
        params.targetId || null,
        params.targetName || null,
        params.details ? JSON.stringify(params.details) : null,
        params.reason || null,
        params.ipAddress || null,
        now
      ]
    };
  }

  static buildGuardedAuditStatement(
    params: Parameters<typeof AdminService.buildAuditStatement>[0],
    existsClause: string,
    existsParams: unknown[] = []
  ): DbBatchStatement {
    const built = this.buildAuditStatement(params);
    const placeholders = (built.params ?? []).map(() => '?').join(', ');
    return {
      sql: built.sql.replace(
        /VALUES\s*\([^)]+\)/i,
        `SELECT ${placeholders}\n      WHERE ${existsClause}`
      ),
      params: [...(built.params ?? []), ...existsParams]
    };
  }

  /**
   * Log an administrative audit record (immutable)
   */
  static async logAudit(params: {
    workspaceId: string;
    actorId: string;
    actorName: string;
    action: string;
    targetType: string;
    targetId?: string | null;
    targetName?: string | null;
    details?: any;
    reason?: string | null;
    ipAddress?: string | null;
    db?: Db | DatabaseSync;
  }): Promise<void> {
    const db = asDb(params.db ?? getDb());
    const built = this.buildAuditStatement(params);
    await db.run(built.sql, built.params ?? []);
  }

  /**
   * Get workspace Primary Owner and Super Admin status
   */
  static async getAdminOverview(
    workspaceId: string,
    callerUserId: string,
    dbOrRaw: Db | DatabaseSync = getDb()
  ): Promise<AdminOverview> {
    const db = asDb(dbOrRaw);

    // 1. Fetch workspace record
    const ws = await db.get<any>(
      `
      SELECT id, name, owner_id, primary_owner_id, super_admin_limit
      FROM workspaces
      WHERE id = ?
    `,
      [workspaceId]
    );

    if (!ws) {
      throw new Error(`Workspace '${workspaceId}' not found.`);
    }

    const primaryOwnerId = ws.primary_owner_id || ws.owner_id;

    // 2. Fetch Primary Owner user record
    const ownerUser = await db.get<any>(
      `
      SELECT id, username, display_name, email, avatar_url
      FROM users
      WHERE id = ?
    `,
      [primaryOwnerId]
    );

    const primaryOwner = {
      id: ownerUser?.id || primaryOwnerId,
      username: ownerUser?.username || 'KNG_MG',
      displayName: ownerUser?.display_name || 'KNG_MG',
      email: ownerUser?.email || 'marwanhossam20062007@gmail.com',
      avatarUrl: ownerUser?.avatar_url || null
    };

    // 3. Fetch appointed Super Admins (holding super_admin, excluding Primary Owner)
    const superAdminRows = await db.all<any>(
      `
      SELECT u.id, u.username, u.display_name, u.email, u.avatar_url, wm.joined_at as appointed_at
      FROM workspace_members wm
      JOIN users u ON wm.user_id = u.id
      WHERE wm.workspace_id = ? 
        AND wm.role = 'super_admin'
        AND wm.user_id != ?
      ORDER BY wm.joined_at ASC
    `,
      [workspaceId, primaryOwnerId]
    );

    const superAdmins = superAdminRows.map((row) => ({
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      email: row.email,
      avatarUrl: row.avatar_url || null,
      appointedAt: row.appointed_at
    }));

    const maxSlots = 2; // Strict limit: exactly 2 Super Admins alongside the Primary Owner
    const usedSlots = superAdmins.length;
    const availableSlots = Math.max(0, maxSlots - usedSlots);

    // 4. Counts
    const memberCounts = await db.get<any>(
      `
      SELECT
        COUNT(*) as total,
        COUNT(CASE WHEN is_suspended = 0 AND (status = 'active' OR status IS NULL) THEN 1 END) as active,
        COUNT(CASE WHEN is_suspended = 1 OR status = 'suspended' THEN 1 END) as suspended,
        COUNT(CASE WHEN status = 'pending_approval' THEN 1 END) as pending_approvals,
        COUNT(CASE WHEN role = 'team_manager' THEN 1 END) as managers
      FROM workspace_members
      WHERE workspace_id = ?
    `,
      [workspaceId]
    );

    const teamCount = (await db.get<{ c: number }>('SELECT COUNT(*) as c FROM teams WHERE workspace_id = ?', [workspaceId]))?.c || 0;
    const projectCount =
      (await db.get<{ c: number }>('SELECT COUNT(*) as c FROM projects WHERE (workspace_id = ? OR workspace_id IS NULL)', [workspaceId]))?.c || 0;
    const invCount =
      (await db.get<{ c: number }>("SELECT COUNT(*) as c FROM workspace_invitations WHERE workspace_id = ? AND status = 'pending'", [workspaceId]))?.c || 0;

    return {
      primaryOwner,
      superAdmins,
      superAdminSlots: {
        max: maxSlots,
        maxSlots,
        used: usedSlots,
        usedSlots,
        available: availableSlots,
        availableSlots
      },
      counts: {
        totalMembers: memberCounts?.total || 0,
        activeMembers: memberCounts?.active || 0,
        suspendedMembers: memberCounts?.suspended || 0,
        pendingApprovals: memberCounts?.pending_approvals || 0,
        teamManagers: memberCounts?.managers || 0,
        teams: teamCount,
        projects: projectCount,
        invitations: invCount
      },
      canManageSuperAdmins: callerUserId === primaryOwnerId
    };
  }

  /**
   * Appoint an account to Super Admin (Primary Owner only, strictly capped at 2)
   */
  static async appointSuperAdmin(params: {
    workspaceId: string;
    actorId: string;
    targetUserId: string;
    reason?: string;
    db?: Db | DatabaseSync;
  }): Promise<{ success: boolean; superAdmin: any }> {
    const db = asDb(params.db ?? getDb());
    const ws = await db.get<any>('SELECT owner_id, primary_owner_id FROM workspaces WHERE id = ?', [params.workspaceId]);
    const primaryOwnerId = ws?.primary_owner_id || ws?.owner_id;

    // 1. Verify Caller is Primary Owner
    if (params.actorId !== primaryOwnerId) {
      throw new Error('Access denied: Only the Primary Owner has authority to appoint Super Admin accounts.');
    }

    // 2. Load the Primary Owner's display name for the audit trail
    const actorUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.actorId]);
    if (!actorUser) {
      throw new Error('Primary Owner account not found.');
    }

    // 3. Verify Target User
    if (params.targetUserId === primaryOwnerId) {
      throw new Error('The Primary Owner already holds top-level authority and cannot be appointed as a Super Admin.');
    }

    const targetUser = await db.get<any>('SELECT id, username, display_name, email, roles FROM users WHERE id = ?', [params.targetUserId]);
    if (!targetUser) {
      throw new Error(`Target user '${params.targetUserId}' not found.`);
    }

    const member = await db.get<any>(
      'SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
      [params.workspaceId, params.targetUserId]
    );
    if (!member) {
      throw new Error('Target user is not a member of this workspace.');
    }

    if (member.role === 'super_admin') {
      return {
        success: true,
        superAdmin: {
          id: targetUser.id,
          username: targetUser.username,
          displayName: targetUser.display_name,
          email: targetUser.email,
          appointedAt: member.joined_at || new Date().toISOString()
        }
      };
    }

    const currentSuperAdminsCount =
      (
        await db.get<{ count: number }>(
          `SELECT COUNT(*) as count FROM workspace_members WHERE workspace_id = ? AND role = 'super_admin' AND user_id != ?`,
          [params.workspaceId, primaryOwnerId]
        )
      )?.count || 0;

    if (currentSuperAdminsCount >= 2) {
      throw new Error('Super Admin limit reached: Exactly two Super Admin accounts can be appointed alongside the Primary Owner (3 total). Revoke an existing Super Admin before appointing a new one.');
    }

    const now = new Date().toISOString();

    let roles: string[] = [];
    try {
      roles = JSON.parse(targetUser.roles || '[]');
    } catch {}
    if (!roles.includes('super_admin')) roles.unshift('super_admin');
    if (!roles.includes('admin')) roles.push('admin');

    const auditStmt = this.buildAuditStatement({
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      actorName: actorUser.display_name,
      action: 'super_admin_appointed',
      targetType: 'user',
      targetId: params.targetUserId,
      targetName: targetUser.display_name,
      details: { appointedSlot: currentSuperAdminsCount + 1, totalSuperAdmins: currentSuperAdminsCount + 1 },
      reason: params.reason || 'Appointed to designated Super Admin role by Primary Owner.'
    });

    const results = await db.batch([
      {
        sql: `
          UPDATE workspace_members
          SET role = 'super_admin', status = 'active', is_suspended = 0
          WHERE workspace_id = ? AND user_id = ? AND role != 'super_admin'
            AND (SELECT COUNT(*) FROM workspace_members WHERE workspace_id = ? AND role = 'super_admin' AND user_id != ?) < 2
        `,
        params: [params.workspaceId, params.targetUserId, params.workspaceId, primaryOwnerId]
      },
      {
        sql: `
          UPDATE users SET roles = ?, updated_at = ?
          WHERE id = ?
            AND EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND role = 'super_admin')
        `,
        params: [JSON.stringify(roles), now, params.targetUserId, params.workspaceId, params.targetUserId]
      }
    ]);

    if (results[0].changes !== 1) {
      const latest = await db.get<{ role: string; joined_at: string | null }>(
        'SELECT role, joined_at FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
        [params.workspaceId, params.targetUserId]
      );
      if (latest?.role === 'super_admin') {
        return {
          success: true,
          superAdmin: {
            id: targetUser.id,
            username: targetUser.username,
            displayName: targetUser.display_name,
            email: targetUser.email,
            appointedAt: latest.joined_at || now
          }
        };
      }
      throw new Error('Super Admin limit reached: Exactly two Super Admin accounts can be appointed alongside the Primary Owner (3 total). Revoke an existing Super Admin before appointing a new one.');
    }

    await db.run(auditStmt.sql, auditStmt.params);

    return {
      success: true,
      superAdmin: {
        id: targetUser.id,
        username: targetUser.username,
        displayName: targetUser.display_name,
        email: targetUser.email,
        appointedAt: now
      }
    };
  }

  /**
   * Revoke Super Admin access (Primary Owner only)
   */
  static async revokeSuperAdmin(params: {
    workspaceId: string;
    actorId: string;
    targetUserId: string;
    reason?: string;
    db?: Db | DatabaseSync;
  }): Promise<{ success: boolean }> {
    const db = asDb(params.db ?? getDb());
    const ws = await db.get<any>('SELECT owner_id, primary_owner_id FROM workspaces WHERE id = ?', [params.workspaceId]);
    const primaryOwnerId = ws?.primary_owner_id || ws?.owner_id;

    // 1. Verify Caller is Primary Owner
    if (params.actorId !== primaryOwnerId) {
      throw new Error('Access denied: Only the Primary Owner has authority to revoke Super Admin accounts.');
    }

    // 2. Load the Primary Owner's display name for the audit trail
    const actorUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.actorId]);
    if (!actorUser) {
      throw new Error('Primary Owner account not found.');
    }

    // 3. Prevent revoking Primary Owner
    if (params.targetUserId === primaryOwnerId) {
      throw new Error('The Primary Owner account cannot be revoked or demoted.');
    }

    const targetUser = await db.get<any>('SELECT id, display_name, roles FROM users WHERE id = ?', [params.targetUserId]);
    if (!targetUser) {
      throw new Error('Target user not found.');
    }

    const now = new Date().toISOString();

    let roles: string[] = [];
    try {
      roles = JSON.parse(targetUser.roles || '[]');
    } catch {}
    roles = roles.filter((r) => r !== 'super_admin' && r !== 'admin' && r !== 'owner');
    if (!roles.includes('developer')) roles.push('developer');

    const preRevokeGuard =
      "EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND role = 'super_admin')";

    const results = await db.batch([
      this.buildGuardedAuditStatement(
        {
          workspaceId: params.workspaceId,
          actorId: params.actorId,
          actorName: actorUser.display_name,
          action: 'super_admin_revoked',
          targetType: 'user',
          targetId: params.targetUserId,
          targetName: targetUser.display_name,
          reason: params.reason || 'Super Admin privileges revoked by Primary Owner.'
        },
        preRevokeGuard,
        [params.workspaceId, params.targetUserId]
      ),
      {
        sql: `
          UPDATE users SET roles = ?, updated_at = ?
          WHERE id = ?
            AND ${preRevokeGuard}
        `,
        params: [JSON.stringify(roles), now, params.targetUserId, params.workspaceId, params.targetUserId]
      },
      {
        sql: `
          UPDATE workspace_members
          SET role = 'team_member'
          WHERE workspace_id = ? AND user_id = ? AND role = 'super_admin'
        `,
        params: [params.workspaceId, params.targetUserId]
      }
    ]);

    if (results[2].changes !== 1) {
      const latest = await db.get<{ role: string }>(
        'SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
        [params.workspaceId, params.targetUserId]
      );
      if (!latest || latest.role !== 'super_admin') {
        throw new Error('Target user is not a Super Admin.');
      }
      throw new Error('Unexpected state while revoking Super Admin privileges.');
    }

    return { success: true };
  }

  /**
   * Suspend a member's access (Primary Owner or Super Admin)
   * Primary Owner CANNOT be suspended.
   */
  static async suspendMember(params: {
    workspaceId: string;
    actorId: string;
    targetUserId: string;
    reason: string;
    db?: Db | DatabaseSync;
  }): Promise<{ success: boolean }> {
    if (!params.reason || !params.reason.trim()) {
      throw new Error('A documented reason is required to suspend a member.');
    }

    const db = asDb(params.db ?? getDb());
    const ws = await db.get<any>('SELECT owner_id, primary_owner_id FROM workspaces WHERE id = ?', [params.workspaceId]);
    const primaryOwnerId = ws?.primary_owner_id || ws?.owner_id;

    if (params.targetUserId === primaryOwnerId) {
      throw new Error('The Primary Owner account cannot be suspended.');
    }

    const actorMember = await db.get<any>('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [params.workspaceId, params.actorId]);
    const actorUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.actorId]);
    const targetUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.targetUserId]);

    const isAuthorized = params.actorId === primaryOwnerId || actorMember?.role === 'super_admin' || actorMember?.role === 'owner';
    if (!isAuthorized) {
      throw new Error('Access denied: Only the Primary Owner or Super Admins can suspend members.');
    }

    const now = new Date().toISOString();

    await db.run(
      `
      UPDATE workspace_members
      SET is_suspended = 1, status = 'suspended', suspended_at = ?, suspension_reason = ?
      WHERE workspace_id = ? AND user_id = ?
    `,
      [now, params.reason.trim(), params.workspaceId, params.targetUserId]
    );

    // Access is enforced on every request by the workspace membership checks in
    // authMiddleware, so suspension takes effect immediately without sessions.

    await this.logAudit({
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      actorName: actorUser?.display_name || 'Admin',
      action: 'member_suspended',
      targetType: 'user',
      targetId: params.targetUserId,
      targetName: targetUser?.display_name || params.targetUserId,
      reason: params.reason.trim(),
      db
    });

    return { success: true };
  }

  /**
   * Reinstate a suspended member (Primary Owner or Super Admin)
   */
  static async reinstateMember(params: {
    workspaceId: string;
    actorId: string;
    targetUserId: string;
    reason: string;
    db?: Db | DatabaseSync;
  }): Promise<{ success: boolean }> {
    if (!params.reason || !params.reason.trim()) {
      throw new Error('A documented reason is required to reinstate a suspended member.');
    }

    const db = asDb(params.db ?? getDb());
    const ws = await db.get<any>('SELECT owner_id, primary_owner_id FROM workspaces WHERE id = ?', [params.workspaceId]);
    const primaryOwnerId = ws?.primary_owner_id || ws?.owner_id;

    const actorMember = await db.get<any>('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [params.workspaceId, params.actorId]);
    const actorUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.actorId]);
    const targetUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.targetUserId]);

    const isAuthorized = params.actorId === primaryOwnerId || actorMember?.role === 'super_admin' || actorMember?.role === 'owner';
    if (!isAuthorized) {
      throw new Error('Access denied: Only the Primary Owner or Super Admins can reinstate members.');
    }

    const now = new Date().toISOString();

    await db.run(
      `
      UPDATE workspace_members
      SET is_suspended = 0, status = 'active', reinstated_at = ?, reinstated_by = ?, reinstatement_reason = ?
      WHERE workspace_id = ? AND user_id = ?
    `,
      [now, params.actorId, params.reason.trim(), params.workspaceId, params.targetUserId]
    );

    await this.logAudit({
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      actorName: actorUser?.display_name || 'Admin',
      action: 'member_reinstated',
      targetType: 'user',
      targetId: params.targetUserId,
      targetName: targetUser?.display_name || params.targetUserId,
      reason: params.reason.trim(),
      db
    });

    return { success: true };
  }

  /**
   * Reassign a member's incomplete tasks to a new owner
   */
  static async reassignTasks(params: {
    workspaceId: string;
    actorId: string;
    fromUserId: string;
    toUserId: string;
    reason?: string;
    db?: Db | DatabaseSync;
  }): Promise<{ success: boolean; reassignedCount: number }> {
    const db = asDb(params.db ?? getDb());
    const actorUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.actorId]);
    const fromUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.fromUserId]);
    const toUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.toUserId]);

    if (!toUser) {
      throw new Error('Target new owner not found.');
    }

    const now = new Date().toISOString();
    const info = await db.run(
      `
      UPDATE tasks
      SET owner_id = ?, updated_at = ?
      WHERE owner_id = ? 
        AND (workspace_id = ? OR workspace_id IS NULL)
        AND status != 'Verified Complete'
    `,
      [params.toUserId, now, params.fromUserId, params.workspaceId]
    );

    const count = Number(info.changes);

    await this.logAudit({
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      actorName: actorUser?.display_name || 'Admin',
      action: 'tasks_reassigned',
      targetType: 'tasks',
      targetId: params.fromUserId,
      targetName: `From ${fromUser?.display_name || params.fromUserId} to ${toUser.display_name}`,
      details: { taskCount: count, fromUserId: params.fromUserId, toUserId: params.toUserId },
      reason: params.reason || `Workload reassignment of ${count} task(s).`,
      db
    });

    return { success: true, reassignedCount: count };
  }

  /**
   * Create workspace invitation
   */
  static async createInvitation(params: {
    workspaceId: string;
    email: string;
    role?: string;
    teamId?: string | null;
    actorId?: string;
    actorName?: string;
    db?: Db | DatabaseSync;
  }): Promise<{
    id: string;
    workspaceId: string;
    email: string;
    role: string;
    teamId: string | null;
    invitationToken: string;
    expiresAt: string;
    inviteUrl: string;
  }> {
    const db = asDb(params.db ?? getDb());
    const role = params.role || 'developer';
    if (!isInvitableRole(role)) {
      throw new Error(`Role '${role}' cannot be granted via invitation. Allowed roles: ${INVITABLE_ROLES.join(', ')}.`);
    }
    const email = params.email.trim().toLowerCase();
    const actorId = params.actorId || 'usr_system';
    const actorName = params.actorName || 'Administrator';

    const invitationToken = `inv_${Date.now()}_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
    const id = `inv_${uuidv4().slice(0, 8)}`;
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();

    await db.run(
      `
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, team_id, status, invited_by, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `,
      [id, params.workspaceId, email, invitationToken, role, params.teamId || null, actorId, now, expiresAt]
    );

    await this.logAudit({
      workspaceId: params.workspaceId,
      actorId,
      actorName,
      action: 'invitation_created',
      targetType: 'invitation',
      targetId: id,
      targetName: email,
      details: { email, role, teamId: params.teamId },
      db
    });

    return {
      id,
      workspaceId: params.workspaceId,
      email,
      role,
      teamId: params.teamId || null,
      invitationToken,
      expiresAt,
      inviteUrl: `/?invite=${invitationToken}`
    };
  }


  /**
   * Change member permitted role (Team Manager / Developer / Team Member / Reviewer)
   */
  static async changeMemberRole(params: {
    workspaceId: string;
    actorId: string;
    targetUserId: string;
    newRole: UserRole;
    db?: Db | DatabaseSync;
  }): Promise<{ success: boolean; previousRole: string; newRole: string }> {
    const db = asDb(params.db ?? getDb());
    const ws = await db.get<any>('SELECT owner_id, primary_owner_id FROM workspaces WHERE id = ?', [params.workspaceId]);
    const primaryOwnerId = ws?.primary_owner_id || ws?.owner_id;

    // 1. Verify caller authorization
    const actorMember = await db.get<any>('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [params.workspaceId, params.actorId]);
    const isAuthorized = params.actorId === primaryOwnerId || actorMember?.role === 'owner' || actorMember?.role === 'super_admin' || actorMember?.role === 'admin';
    if (!isAuthorized) {
      throw new Error('Access denied: You do not have authority to change member roles.');
    }

    // 2. Irrevocable Apex Authority protection
    if (params.targetUserId === primaryOwnerId) {
      throw new Error('The Irrevocable Apex Authority account cannot be demoted, suspended, or modified.');
    }

    // 3. Super Admin & Owner elevations must use dedicated governance workflow
    if (params.newRole === 'super_admin' || params.newRole === 'owner') {
      throw new Error("Super Admin or Primary Owner promotions must be executed through the dedicated 'Appoint Super Admin' governance procedure.");
    }

    // 4. Fetch target member and protect Super Admins from routine role changes
    const currentMember = await db.get<any>('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [params.workspaceId, params.targetUserId]);
    if (!currentMember) {
      throw new Error(`Member '${params.targetUserId}' not found in workspace.`);
    }

    const previousRole = currentMember.role;
    if (previousRole === 'super_admin') {
      throw new Error("Super Admin accounts can only be revoked by the Primary Owner through the dedicated Super Admin Governance portal.");
    }

    const actorUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.actorId]);
    const targetUser = await db.get<any>('SELECT display_name, roles FROM users WHERE id = ?', [params.targetUserId]);

    // 5. Update workspace_members
    await db.run(
      `
      UPDATE workspace_members
      SET role = ?
      WHERE workspace_id = ? AND user_id = ?
    `,
      [params.newRole, params.workspaceId, params.targetUserId]
    );

    // 6. Update users.roles JSON array
    let roles: string[] = [];
    try {
      roles = JSON.parse(targetUser.roles || '[]');
    } catch {}
    roles = roles.filter((r) => r !== 'super_admin' && r !== 'owner' && r !== 'admin' && r !== 'team_manager' && r !== 'team_member' && r !== 'developer' && r !== 'reviewer');
    roles.unshift(params.newRole);

    await db.run('UPDATE users SET roles = ?, updated_at = ? WHERE id = ?', [
      JSON.stringify(roles),
      new Date().toISOString(),
      params.targetUserId
    ]);

    // 7. Audit log with previous and new role values
    await this.logAudit({
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      actorName: actorUser?.display_name || 'Admin',
      action: 'role_changed',
      targetType: 'user',
      targetId: params.targetUserId,
      targetName: targetUser?.display_name || params.targetUserId,
      details: { previousRole, newRole: params.newRole },
      reason: `Workspace role changed from ${previousRole} to ${params.newRole}.`,
      db
    });

    return { success: true, previousRole, newRole: params.newRole };
  }

  /**
   * Approve a pending workspace registration
   */
  static async approveMembership(params: {
    workspaceId: string;
    actorId: string;
    userId: string;
    role?: UserRole;
    teamId?: string;
    db?: Db | DatabaseSync;
  }): Promise<{ success: boolean }> {
    const db = asDb(params.db ?? getDb());
    const actorUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.actorId]);
    const targetUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.userId]);
    const assignedRole = params.role || 'team_member';
    if (assignedRole === 'owner' || assignedRole === 'super_admin') {
      throw new Error("Super Admin or Owner roles cannot be granted via membership approval.");
    }
    const now = new Date().toISOString();

    await db.run(
      `
      UPDATE workspace_members
      SET status = 'active', role = ?
      WHERE workspace_id = ? AND user_id = ?
    `,
      [assignedRole, params.workspaceId, params.userId]
    );

    if (params.teamId) {
      await db.run(
        `
        INSERT INTO team_members (id, team_id, user_id, role, joined_at)
        VALUES (?, ?, ?, 'member', ?)
        ON CONFLICT(team_id, user_id) DO NOTHING
      `,
        [`tm_${uuidv4().slice(0, 8)}`, params.teamId, params.userId, now]
      );
    }

    await this.logAudit({
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      actorName: actorUser?.display_name || 'Admin',
      action: 'membership_approved',
      targetType: 'user',
      targetId: params.userId,
      targetName: targetUser?.display_name || params.userId,
      details: { assignedRole, teamId: params.teamId },
      db
    });

    return { success: true };
  }

  /**
   * Reject a pending workspace registration
   */
  static async rejectMembership(params: {
    workspaceId: string;
    actorId: string;
    userId: string;
    reason?: string;
    db?: Db | DatabaseSync;
  }): Promise<{ success: boolean }> {
    const db = asDb(params.db ?? getDb());
    const actorUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.actorId]);
    const targetUser = await db.get<any>('SELECT display_name FROM users WHERE id = ?', [params.userId]);

    await db.run(
      `
      UPDATE workspace_members
      SET status = 'rejected'
      WHERE workspace_id = ? AND user_id = ?
    `,
      [params.workspaceId, params.userId]
    );

    await this.logAudit({
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      actorName: actorUser?.display_name || 'Admin',
      action: 'membership_rejected',
      targetType: 'user',
      targetId: params.userId,
      targetName: targetUser?.display_name || params.userId,
      reason: params.reason || 'Membership request rejected.',
      db
    });

    return { success: true };
  }

  /**
   * Fetch immutable Admin Audit Log records
   */
  static async getAuditLog(params: {
    workspaceId: string;
    limit?: number;
    offset?: number;
    action?: string;
    search?: string;
    db?: Db | DatabaseSync;
  }): Promise<{ auditEvents: AdminAuditEntry[]; events: AdminAuditEntry[]; total: number }> {
    const db = asDb(params.db ?? getDb());
    const limit = Math.min(params.limit || 50, 100);
    const offset = params.offset || 0;

    let whereClause = 'WHERE workspace_id = ?';
    const queryParams: any[] = [params.workspaceId];

    if (params.action && params.action.trim()) {
      whereClause += ' AND action = ?';
      queryParams.push(params.action.trim());
    }

    if (params.search && params.search.trim()) {
      whereClause += ' AND (actor_name LIKE ? OR target_name LIKE ? OR reason LIKE ? OR action LIKE ?)';
      const s = `%${params.search.trim()}%`;
      queryParams.push(s, s, s, s);
    }

    const total = (await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM admin_audit_log ${whereClause}`, queryParams))?.c || 0;

    const auditEvents = await db.all<AdminAuditEntry>(
      `
      SELECT * FROM admin_audit_log
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `,
      [...queryParams, limit, offset]
    );

    return { auditEvents, events: auditEvents, total };
  }
}
