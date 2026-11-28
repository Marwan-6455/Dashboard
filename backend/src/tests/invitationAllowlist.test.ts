import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import { app } from '../app.js';
import { runMigrations } from '../db/migrations.js';
import { setDbForTesting } from '../db/connection.js';
import * as invitationService from '../services/invitationService.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

describe('Invitation Role Allow-List & Provisioning Failure Handling', () => {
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
      VALUES
        ('usr_owner', 'owner', 'Owner', 'owner@cindermarch.studio', '', '["owner"]', 'ws_cindermarch', ?, ?),
        ('usr_sa', 'superadmin', 'Super Admin', 'sa@cindermarch.studio', '', '["super_admin"]', 'ws_cindermarch', ?, ?),
        ('usr_admin', 'admin', 'Admin', 'admin@cindermarch.studio', '', '["admin"]', 'ws_cindermarch', ?, ?),
        ('usr_tm', 'tm', 'Team Manager', 'tm@cindermarch.studio', '', '["team_manager"]', 'ws_cindermarch', ?, ?),
        ('usr_dev', 'dev', 'Developer', 'dev@cindermarch.studio', '', '["developer"]', 'ws_cindermarch', ?, ?)
    `).run(now, now, now, now, now, now, now, now, now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_owner', 'usr_owner', ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
      VALUES
        ('wm_owner', 'ws_cindermarch', 'usr_owner', 'owner', 'active', ?),
        ('wm_sa', 'ws_cindermarch', 'usr_sa', 'super_admin', 'active', ?),
        ('wm_admin', 'ws_cindermarch', 'usr_admin', 'admin', 'active', ?),
        ('wm_tm', 'ws_cindermarch', 'usr_tm', 'team_manager', 'active', ?),
        ('wm_dev', 'ws_cindermarch', 'usr_dev', 'developer', 'active', ?)
    `).run(now, now, now, now, now);

    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'ws_cindermarch', 'Terminal 6', 'Test', 'repo_t6', ?)
    `).run(now);

    db.prepare(`
      INSERT INTO teams (id, workspace_id, name, slug, description, manager_id, project_id, created_at, updated_at)
      VALUES
        ('team_own', 'ws_cindermarch', 'Own Team', 'own-team', 'Owned by TM', 'usr_tm', 'terminal-6', ?, ?),
        ('team_other', 'ws_cindermarch', 'Other Team', 'other-team', 'Not owned by TM', 'usr_owner', 'terminal-6', ?, ?)
    `).run(now, now, now, now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setDbForTesting(null);
    db.close();
  });

  it('allows owner and super_admin to invite admin', async () => {
    const res1 = await request(app)
      .post('/api/auth/workspace/invite')
      .set(devAuthHeaders('owner@cindermarch.studio'))
      .send({ email: 'newadmin1@cindermarch.studio', role: 'admin' });
    expect(res1.status).toBe(201);

    const res2 = await request(app)
      .post('/api/auth/workspace/invite')
      .set(devAuthHeaders('sa@cindermarch.studio'))
      .send({ email: 'newadmin2@cindermarch.studio', role: 'admin' });
    expect(res2.status).toBe(201);
  });

  it('rejects admin inviting admin with 403, but allows team_manager and below', async () => {
    const denied = await request(app)
      .post('/api/auth/workspace/invite')
      .set(devAuthHeaders('admin@cindermarch.studio'))
      .send({ email: 'nope@cindermarch.studio', role: 'admin' });
    expect(denied.status).toBe(403);

    const ok = await request(app)
      .post('/api/auth/workspace/invite')
      .set(devAuthHeaders('admin@cindermarch.studio'))
      .send({ email: 'oktm@cindermarch.studio', role: 'team_manager' });
    expect(ok.status).toBe(201);
  });

  it('rejects anyone inviting owner or super_admin with 400', async () => {
    for (const inviter of ['owner@cindermarch.studio', 'sa@cindermarch.studio', 'admin@cindermarch.studio']) {
      for (const badRole of ['owner', 'super_admin']) {
        const res = await request(app)
          .post('/api/auth/workspace/invite')
          .set(devAuthHeaders(inviter))
          .send({ email: 'target@cindermarch.studio', role: badRole });
        expect(res.status).toBe(400);
      }
    }
  });

  it('enforces team_manager scope (own team only, non-management roles only)', async () => {
    const ok = await request(app)
      .post('/api/auth/workspace/invite')
      .set(devAuthHeaders('tm@cindermarch.studio'))
      .send({ email: 'des@cindermarch.studio', role: 'designer', teamId: 'team_own' });
    expect(ok.status).toBe(201);

    const wrongTeam = await request(app)
      .post('/api/auth/workspace/invite')
      .set(devAuthHeaders('tm@cindermarch.studio'))
      .send({ email: 'qa@cindermarch.studio', role: 'qa', teamId: 'team_other' });
    expect(wrongTeam.status).toBe(403);

    const noTeam = await request(app)
      .post('/api/auth/workspace/invite')
      .set(devAuthHeaders('tm@cindermarch.studio'))
      .send({ email: 'qa2@cindermarch.studio', role: 'qa' });
    expect(noTeam.status).toBe(403);

    const mgmtRole = await request(app)
      .post('/api/auth/workspace/invite')
      .set(devAuthHeaders('tm@cindermarch.studio'))
      .send({ email: 'tm2@cindermarch.studio', role: 'team_manager', teamId: 'team_own' });
    expect(mgmtRole.status).toBe(403);
  });

  it('rejects developer inviting anyone with 403', async () => {
    const res = await request(app)
      .post('/api/auth/workspace/invite')
      .set(devAuthHeaders('dev@cindermarch.studio'))
      .send({ email: 'x@cindermarch.studio', role: 'developer' });
    expect(res.status).toBe(403);
  });

  it('does not provision a seeded pending invitation with a disallowed role (owner/super_admin)', async () => {
    const now = new Date().toISOString();
    const exp = new Date(Date.now() + 86400_000).toISOString();
    db.prepare(`
      INSERT INTO workspace_invitations (id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at)
      VALUES ('inv_bad_sa', 'ws_cindermarch', 'sneaky@cindermarch.studio', 'tok_bad_sa', 'super_admin', 'pending', 'usr_owner', ?, ?)
    `).run(now, exp);

    const res = await request(app)
      .get('/api/auth/me')
      .set(devAuthHeaders('sneaky@cindermarch.studio'));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Your account is not registered in this workspace.' });
    const u = db.prepare("SELECT id FROM users WHERE LOWER(email) = 'sneaky@cindermarch.studio'").get();
    expect(u).toBeUndefined();
  });

  it('returns 403 without 500 if provisioning throws an unexpected error', async () => {
    vi.spyOn(invitationService, 'provisionInvitedUserByEmail').mockImplementationOnce(() => {
      throw new Error('Simulated trigger failure');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app)
      .get('/api/auth/me')
      .set(devAuthHeaders('boom@cindermarch.studio'));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: 'Your account could not be provisioned. Contact an administrator.'
    });
    expect(errorSpy).toHaveBeenCalled();
  });
});
