import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';
import { setDbForTesting } from '../db/connection.js';
import { provisionInvitedUserByEmail } from '../services/invitationService.js';
import { TaskAuthService } from '../services/taskAuthService.js';

describe('Provisioned User Role Alignment with TaskAuthService.getPermissions', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES ('usr_owner', 'owner', 'Studio Owner', 'owner@cindermarch.studio', '', '["owner"]', 'ws_cindermarch', ?, ?)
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

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, created_at, updated_at)
      VALUES ('team_prov', 'ws_cindermarch', 'Provisioned Team', 'provisioned-team', 'Team for provisioned manager', ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(now, now);
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
  });

  const expectedByRole: Array<{
    role: string;
    isApexOwner: boolean;
    isSuperAdmin: boolean;
    isTeamManager: boolean;
    isDeveloper: boolean;
    canManageAll: boolean;
  }> = [
    { role: 'team_member', isApexOwner: false, isSuperAdmin: false, isTeamManager: false, isDeveloper: true, canManageAll: false },
    { role: 'developer', isApexOwner: false, isSuperAdmin: false, isTeamManager: false, isDeveloper: true, canManageAll: false },
    { role: 'reviewer', isApexOwner: false, isSuperAdmin: false, isTeamManager: false, isDeveloper: true, canManageAll: false },
    { role: 'designer', isApexOwner: false, isSuperAdmin: false, isTeamManager: false, isDeveloper: true, canManageAll: false },
    { role: 'qa', isApexOwner: false, isSuperAdmin: false, isTeamManager: false, isDeveloper: true, canManageAll: false },
    { role: 'team_manager', isApexOwner: false, isSuperAdmin: false, isTeamManager: true, isDeveloper: false, canManageAll: false },
    { role: 'admin', isApexOwner: false, isSuperAdmin: true, isTeamManager: false, isDeveloper: false, canManageAll: true }
  ];

  it.each(expectedByRole)(
    'provisions role $role with matching TaskAuthService.getPermissions flags',
    async ({ role, isApexOwner, isSuperAdmin, isTeamManager, isDeveloper, canManageAll }) => {
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const email = `user.${role}@cindermarch.studio`;

      const teamId = role === 'team_manager' ? 'team_prov' : null;
      db.prepare(`
        INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, team_id, status, invited_by, created_at, expires_at)
        VALUES (?, 'ws_cindermarch', ?, ?, ?, ?, 'pending', 'usr_owner', ?, ?)
      `).run(`inv_${role}`, email, `tok_${role}`, role, teamId, now, expiresAt);

      const user = await provisionInvitedUserByEmail(email, db);
      expect(user).not.toBeNull();

      const perms = await TaskAuthService.getPermissions(user!.id, 'ws_cindermarch', db);
      expect(perms.isApexOwner).toBe(isApexOwner);
      expect(perms.isSuperAdmin).toBe(isSuperAdmin);
      expect(perms.isTeamManager).toBe(isTeamManager);
      expect(perms.isDeveloper).toBe(isDeveloper);
      expect(perms.canManageAll).toBe(canManageAll);
    }
  );
});
