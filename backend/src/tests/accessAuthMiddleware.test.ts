import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import {
  generateKeyPair,
  exportJWK,
  createLocalJWKSet,
  SignJWT,
  type CryptoKey
} from 'jose';
import { app } from '../app.js';
import { runMigrations } from '../db/migrations.js';
import { setDbForTesting } from '../db/connection.js';
import { setJwksForTesting } from '../auth/accessJwt.js';

describe('Cloudflare Access Auth Middleware', () => {
  const TEAM_DOMAIN = 'cindermarch-mw-test.cloudflareaccess.com';
  const ISSUER = `https://${TEAM_DOMAIN}`;
  const AUDIENCE = 'mw-test-aud-98765';
  const CLIENT_ORIGIN = 'http://localhost:5173';

  let db: DatabaseSync;
  let publicKey: CryptoKey;
  let privateKey: CryptoKey;
  let savedEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    publicKey = pair.publicKey;
    privateKey = pair.privateKey;
  });

  beforeEach(async () => {
    savedEnv = { ...process.env };
    process.env.AUTH_MODE = 'access';
    process.env.CF_ACCESS_TEAM_DOMAIN = TEAM_DOMAIN;
    process.env.CF_ACCESS_AUD = AUDIENCE;
    process.env.CLIENT_ORIGIN = CLIENT_ORIGIN;

    const jwk = await exportJWK(publicKey);
    setJwksForTesting(
      createLocalJWKSet({
        keys: [{ ...jwk, kid: 'mw-kid-1', alg: 'RS256', use: 'sig' }]
      })
    );

    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES
        ('usr_active', 'active_lead', 'Active Lead', 'active@cindermarch.studio', '', '["admin"]', 'ws_cindermarch', ?, ?),
        ('usr_susp', 'susp_dev', 'Suspended Dev', 'suspended@cindermarch.studio', '', '["developer"]', 'ws_cindermarch', ?, ?)
    `).run(now, now, now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_active', 'usr_active', ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at, is_suspended, suspension_reason)
      VALUES
        ('wm_active', 'ws_cindermarch', 'usr_active', 'admin', 'active', ?, 0, NULL),
        ('wm_susp', 'ws_cindermarch', 'usr_susp', 'developer', 'suspended', ?, 1, 'Suspended in test')
    `).run(now, now);

    db.prepare(`
      INSERT OR IGNORE INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'ws_cindermarch', 'Terminal 6', 'Test project', 'repo_t6', ?)
    `).run(now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = savedEnv;
    setJwksForTesting(null);
    setDbForTesting(null);
    db.close();
  });

  async function signTokenFor(email: string): Promise<string> {
    return new SignJWT({ email })
      .setProtectedHeader({ alg: 'RS256', kid: 'mw-kid-1' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  it('returns 401 when no JWT header is provided', async () => {
    const res = await request(app).get('/api/tasks');
    expect(res.status).toBe(401);
  });

  it('returns 403 with exact message for a valid token with an unregistered email', async () => {
    const token = await signTokenFor('stranger@cindermarch.studio');
    const res = await request(app)
      .get('/api/tasks')
      .set('Cf-Access-Jwt-Assertion', token);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: 'Your account is not registered in this workspace.'
    });
  });

  it('returns 403 for a valid token belonging to a suspended member', async () => {
    const token = await signTokenFor('suspended@cindermarch.studio');
    const res = await request(app)
      .get('/api/tasks')
      .set('Cf-Access-Jwt-Assertion', token);

    expect(res.status).toBe(403);
    expect(res.body.isSuspended).toBe(true);
  });

  it('rejects x-dev-user-email alone when AUTH_MODE=access', async () => {
    const res = await request(app)
      .get('/api/tasks')
      .set('x-dev-user-email', 'active@cindermarch.studio');

    expect(res.status).toBe(401);
  });

  it('rejects a POST without an Origin header with 403', async () => {
    const token = await signTokenFor('active@cindermarch.studio');
    const res = await request(app)
      .post('/api/tasks')
      .set('Cf-Access-Jwt-Assertion', token)
      .set('x-cindermarch-request', '1')
      .send({ title: 'No Origin', description: 'Should fail' });

    expect(res.status).toBe(403);
  });

  it('rejects a POST without x-cindermarch-request header with 403', async () => {
    const token = await signTokenFor('active@cindermarch.studio');
    const res = await request(app)
      .post('/api/tasks')
      .set('Cf-Access-Jwt-Assertion', token)
      .set('Origin', CLIENT_ORIGIN)
      .send({ title: 'No Header', description: 'Should fail' });

    expect(res.status).toBe(403);
  });

  it('accepts a POST with both Origin and x-cindermarch-request headers', async () => {
    const token = await signTokenFor('active@cindermarch.studio');
    const res = await request(app)
      .post('/api/tasks')
      .set('Cf-Access-Jwt-Assertion', token)
      .set('Origin', CLIENT_ORIGIN)
      .set('x-cindermarch-request', '1')
      .send({ title: 'Valid Access Post', description: 'Should succeed' });

    expect(res.status).toBe(201);
    expect(res.body.task).toBeTruthy();
  });

  it('allows suspended users on GET /api/auth/me but blocks write routes under /api/auth with 403', async () => {
    const suspToken = await signTokenFor('suspended@cindermarch.studio');

    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Cf-Access-Jwt-Assertion', suspToken);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.email).toBe('suspended@cindermarch.studio');

    const patchRes = await request(app)
      .patch('/api/auth/profile')
      .set('Cf-Access-Jwt-Assertion', suspToken)
      .set('Origin', CLIENT_ORIGIN)
      .set('x-cindermarch-request', '1')
      .send({ displayName: 'Blocked Update' });
    expect(patchRes.status).toBe(403);
    expect(patchRes.body.isSuspended).toBe(true);

    const activeToken = await signTokenFor('active@cindermarch.studio');
    const activePatchRes = await request(app)
      .patch('/api/auth/profile')
      .set('Cf-Access-Jwt-Assertion', activeToken)
      .set('Origin', CLIENT_ORIGIN)
      .set('x-cindermarch-request', '1')
      .send({ displayName: 'Active Lead Updated' });
    expect(activePatchRes.status).toBe(200);
  });

  it('logs JWT verification failure class and path at warn level without leaking token data', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const badToken = 'bad.secret.jwt-token-value-12345';

    const res = await request(app)
      .get('/api/tasks')
      .set('Cf-Access-Jwt-Assertion', badToken);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Invalid or expired Cloudflare Access token.' });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls[0].join(' ');
    expect(logged).toContain('/api/tasks');
    expect(logged).not.toContain(badToken);
  });

  it('matches the strike dispute suspension exemption strictly by method and exact path', async () => {
    const suspToken = await signTokenFor('suspended@cindermarch.studio');

    // Allowed through suspension check: POST /api/strikes/:id/dispute
    // (returns 400 validation error because body is empty, NOT 403 suspended)
    const allowedRes = await request(app)
      .post('/api/strikes/strk_123/dispute')
      .set('Cf-Access-Jwt-Assertion', suspToken)
      .set('Origin', CLIENT_ORIGIN)
      .set('x-cindermarch-request', '1')
      .send({});
    expect(allowedRes.status).not.toBe(403);

    // Rejected by suspension check (403): wrong resource, extra segment, wrong method, suffix trick
    for (const reqPromise of [
      request(app)
        .post('/api/tasks/x/dispute')
        .set('Cf-Access-Jwt-Assertion', suspToken)
        .set('Origin', CLIENT_ORIGIN)
        .set('x-cindermarch-request', '1')
        .send({}),
      request(app)
        .post('/api/strikes/a/b/dispute')
        .set('Cf-Access-Jwt-Assertion', suspToken)
        .set('Origin', CLIENT_ORIGIN)
        .set('x-cindermarch-request', '1')
        .send({}),
      request(app)
        .post('/api/strikes/a/dispute-all')
        .set('Cf-Access-Jwt-Assertion', suspToken)
        .set('Origin', CLIENT_ORIGIN)
        .set('x-cindermarch-request', '1')
        .send({}),
      request(app)
        .get('/api/strikes/a/dispute')
        .set('Cf-Access-Jwt-Assertion', suspToken)
    ]) {
      const res = await reqPromise;
      expect(res.status).toBe(403);
      expect(res.body.isSuspended).toBe(true);
    }
  });
});
