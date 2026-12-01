import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { app } from '../app.js';
import { setDbForTesting } from '../db/connection.js';
import { setJwksForTesting } from '../auth/accessJwt.js';
import { runMigrations } from '../db/migrations.js';
import { seedDatabase } from '../db/seed.js';
import { enableDevAuth } from './helpers/devAuth.js';

describe('Fresh database bootstrap', () => {
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
  });

  afterEach(() => {
    process.env = savedEnv;
    setJwksForTesting(null);
    setDbForTesting(null);
  });

  it('seeds an empty database without foreign key failures in dev mode', async () => {
    enableDevAuth();
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');

    runMigrations(db);
    await seedDatabase(db);

    const accounts = db
      .prepare("SELECT username, email FROM users WHERE username IN ('lead', 'yehia', 'joe') ORDER BY username")
      .all() as { username: string; email: string }[];
    expect(accounts.map((a) => a.username)).toEqual(['joe', 'lead', 'yehia']);
    expect(accounts.every((a) => a.email.endsWith('@example.test'))).toBe(true);

    const workspace = db
      .prepare("SELECT id, owner_id FROM workspaces WHERE id = 'ws_cindermarch'")
      .get() as { id: string; owner_id: string } | undefined;
    expect(workspace).toBeDefined();
    expect(workspace!.id).toBe('ws_cindermarch');
    expect(workspace!.owner_id).toBeTruthy();

    const owner = db
      .prepare('SELECT id FROM users WHERE id = ?')
      .get(workspace!.owner_id) as { id: string } | undefined;
    expect(owner?.id).toBe(workspace!.owner_id);

    const aiTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_conversations'")
      .get() as { name: string } | undefined;
    expect(aiTable).toBeUndefined();

    db.close();
  });

  it('seeds ONLY the INITIAL_OWNER_EMAIL owner in production/access mode with no demo data', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_MODE = 'access';
    process.env.INITIAL_OWNER_EMAIL = '  Founder@Example.TEST  ';

    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    const projectsBefore = (db.prepare('SELECT COUNT(*) AS c FROM projects').get() as any).c;
    await seedDatabase(db);

    const users = db.prepare('SELECT id, email, roles, workspace_id FROM users').all() as any[];
    expect(users).toHaveLength(1);
    expect(users[0].email).toBe('founder@example.test');
    expect(JSON.parse(users[0].roles)).toEqual(['owner']);
    expect(users[0].workspace_id).toBe('ws_cindermarch');

    const members = db.prepare('SELECT user_id, role, status FROM workspace_members').all() as any[];
    expect(members).toHaveLength(1);
    expect(members[0].user_id).toBe(users[0].id);
    expect(members[0].role).toBe('owner');
    expect(members[0].status).toBe('active');

    const ws = db.prepare("SELECT owner_id, primary_owner_id FROM workspaces WHERE id = 'ws_cindermarch'").get() as any;
    expect(ws.owner_id).toBe(users[0].id);
    expect(ws.primary_owner_id).toBe(users[0].id);

    expect((db.prepare('SELECT COUNT(*) AS c FROM projects').get() as any).c).toBe(projectsBefore);
    expect((db.prepare('SELECT COUNT(*) AS c FROM teams').get() as any).c).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS c FROM tasks').get() as any).c).toBe(0);

    db.close();
  });

  it('throws on missing or malformed INITIAL_OWNER_EMAIL in production/access mode without leaving a half-seeded DB', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_MODE = 'access';

    for (const badEmail of [undefined, '', '   ', 'not-an-email', 'missing@domain']) {
      if (badEmail === undefined) {
        delete process.env.INITIAL_OWNER_EMAIL;
      } else {
        process.env.INITIAL_OWNER_EMAIL = badEmail;
      }

      const db = new DatabaseSync(':memory:');
      db.exec('PRAGMA foreign_keys = ON;');
      runMigrations(db);

      await expect((async () => { await seedDatabase(db); })()).rejects.toThrow(/INITIAL_OWNER_EMAIL/i);
      expect((db.prepare('SELECT COUNT(*) AS c FROM users').get() as any).c).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM workspaces').get() as any).c).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM workspace_members').get() as any).c).toBe(0);

      db.close();
    }
  });

  it('does nothing on a second boot even if INITIAL_OWNER_EMAIL changes or is unset', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_MODE = 'access';
    process.env.INITIAL_OWNER_EMAIL = 'first.owner@example.test';

    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    await seedDatabase(db);

    process.env.INITIAL_OWNER_EMAIL = 'second.owner@example.test';
    await expect((async () => { await seedDatabase(db); })()).resolves.not.toThrow();

    delete process.env.INITIAL_OWNER_EMAIL;
    await expect((async () => { await seedDatabase(db); })()).resolves.not.toThrow();

    const users = db.prepare('SELECT email FROM users').all() as any[];
    expect(users).toHaveLength(1);
    expect(users[0].email).toBe('first.owner@example.test');

    db.close();
  });

  it('allows the seeded owner to pass authMiddleware with a signed Access JWT', async () => {
    const teamDomain = 'seed-test.cloudflareaccess.com';
    const audience = 'seed-test-aud';
    process.env.NODE_ENV = 'production';
    process.env.AUTH_MODE = 'access';
    process.env.CF_ACCESS_TEAM_DOMAIN = teamDomain;
    process.env.CF_ACCESS_AUD = audience;
    process.env.CLIENT_ORIGIN = 'http://localhost:5173';
    process.env.INITIAL_OWNER_EMAIL = 'owner@example.test';

    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = await exportJWK(publicKey);
    setJwksForTesting(createLocalJWKSet({ keys: [{ ...jwk, kid: 'seed-k1', alg: 'RS256', use: 'sig' }] }));

    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    await seedDatabase(db);
    setDbForTesting(db);

    const token = await new SignJWT({ email: 'owner@example.test' })
      .setProtectedHeader({ alg: 'RS256', kid: 'seed-k1' })
      .setIssuer(`https://${teamDomain}`)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);

    const res = await request(app)
      .get('/api/auth/me')
      .set('Cf-Access-Jwt-Assertion', token);

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('owner@example.test');
    expect(res.body.user.roles).toEqual(['admin', 'owner', 'super_admin', 'team_manager']);

    db.close();
  });
});
