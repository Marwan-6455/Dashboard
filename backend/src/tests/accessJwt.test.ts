import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import {
  generateKeyPair,
  exportJWK,
  createLocalJWKSet,
  SignJWT,
  type CryptoKey
} from 'jose';
import {
  verifyAccessJwt,
  assertAuthEnvironment,
  setJwksForTesting
} from '../auth/accessJwt.js';
import { isDevAuthEnabled } from '../config/devAuth.js';

describe('Cloudflare Access JWT Verification (accessJwt)', () => {
  const TEAM_DOMAIN = 'cindermarch-test.cloudflareaccess.com';
  const ISSUER = `https://${TEAM_DOMAIN}`;
  const AUDIENCE = 'test-access-aud-tag-12345';

  let publicKey: CryptoKey;
  let privateKey: CryptoKey;
  let otherPrivateKey: CryptoKey;
  let savedEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    const primary = await generateKeyPair('RS256');
    publicKey = primary.publicKey;
    privateKey = primary.privateKey;

    const secondary = await generateKeyPair('RS256');
    otherPrivateKey = secondary.privateKey;
  });

  beforeEach(async () => {
    savedEnv = { ...process.env };
    process.env.AUTH_MODE = 'access';
    process.env.CF_ACCESS_TEAM_DOMAIN = TEAM_DOMAIN;
    process.env.CF_ACCESS_AUD = AUDIENCE;

    const jwk = await exportJWK(publicKey);
    const keySet = createLocalJWKSet({
      keys: [{ ...jwk, kid: 'test-kid-1', alg: 'RS256', use: 'sig' }]
    });
    setJwksForTesting(keySet);
  });

  afterEach(() => {
    process.env = savedEnv;
    setJwksForTesting(null);
  });

  async function signTestToken(opts: {
    iss?: string;
    aud?: string;
    exp?: string | number;
    email?: string | null;
    key?: CryptoKey;
  } = {}): Promise<string> {
    const payload: Record<string, unknown> = {};
    if (opts.email !== null) {
      payload.email = opts.email ?? 'lead@cindermarch.studio';
    }

    const jwt = new SignJWT(payload)
      .setProtectedHeader({ alg: 'RS256', kid: 'test-kid-1' })
      .setIssuer(opts.iss ?? ISSUER)
      .setAudience(opts.aud ?? AUDIENCE)
      .setIssuedAt();

    if (opts.exp !== undefined) {
      jwt.setExpirationTime(opts.exp);
    } else {
      jwt.setExpirationTime('10m');
    }

    return jwt.sign(opts.key ?? privateKey);
  }

  it('verifies a valid token and returns the email claim', async () => {
    const token = await signTestToken({ email: 'dev@cindermarch.studio' });
    const payload = await verifyAccessJwt(token);
    expect(payload.email).toBe('dev@cindermarch.studio');
  });

  it('rejects an expired token', async () => {
    const pastEpoch = Math.floor(Date.now() / 1000) - 3600;
    const token = await signTestToken({ exp: pastEpoch });
    await expect(verifyAccessJwt(token)).rejects.toThrow();
  });

  it('rejects a token with a wrong audience', async () => {
    const token = await signTestToken({ aud: 'wrong-aud-tag' });
    await expect(verifyAccessJwt(token)).rejects.toThrow();
  });

  it('rejects a token with a wrong issuer', async () => {
    const token = await signTestToken({ iss: 'https://evil-team.cloudflareaccess.com' });
    await expect(verifyAccessJwt(token)).rejects.toThrow();
  });

  it('rejects a token signed by a different key', async () => {
    const token = await signTestToken({ key: otherPrivateKey });
    await expect(verifyAccessJwt(token)).rejects.toThrow();
  });

  it('rejects a token without an email claim', async () => {
    const token = await signTestToken({ email: null });
    await expect(verifyAccessJwt(token)).rejects.toThrow(/missing an email claim/i);
  });

  it('assertAuthEnvironment() throws when AUTH_MODE=dev and NODE_ENV is unset', () => {
    process.env.AUTH_MODE = 'dev';
    delete process.env.NODE_ENV;
    expect(() => assertAuthEnvironment()).toThrow(/AUTH_MODE=dev is only allowed/i);
  });

  it('assertAuthEnvironment() throws when AUTH_MODE=dev and NODE_ENV=staging', () => {
    process.env.AUTH_MODE = 'dev';
    process.env.NODE_ENV = 'staging';
    expect(() => assertAuthEnvironment()).toThrow(/AUTH_MODE=dev is only allowed/i);
  });

  it('assertAuthEnvironment() throws when AUTH_MODE=dev and NODE_ENV=production even with ALLOW_DEV_AUTH=1', () => {
    process.env.AUTH_MODE = 'dev';
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_DEV_AUTH = '1';
    expect(() => assertAuthEnvironment()).toThrow(/AUTH_MODE=dev is only allowed/i);
  });

  it('assertAuthEnvironment() throws when AUTH_MODE=dev without ALLOW_DEV_AUTH=1', () => {
    process.env.AUTH_MODE = 'dev';
    process.env.NODE_ENV = 'development';
    delete process.env.ALLOW_DEV_AUTH;
    expect(() => assertAuthEnvironment()).toThrow(/ALLOW_DEV_AUTH=1 is required/i);
  });

  it('assertAuthEnvironment() throws when AUTH_MODE=dev and NODE_ENV=test', () => {
    process.env.AUTH_MODE = 'dev';
    process.env.NODE_ENV = 'test';
    process.env.ALLOW_DEV_AUTH = '1';
    expect(() => assertAuthEnvironment()).toThrow(/AUTH_MODE=dev is only allowed/i);
  });

  it('assertAuthEnvironment() allows AUTH_MODE=dev only when NODE_ENV=development and ALLOW_DEV_AUTH=1', () => {
    process.env.AUTH_MODE = 'dev';
    process.env.NODE_ENV = 'development';
    process.env.ALLOW_DEV_AUTH = '1';
    expect(() => assertAuthEnvironment()).not.toThrow();
  });

  it('isDevAuthEnabled() returns true only when NODE_ENV=development, AUTH_MODE=dev, and ALLOW_DEV_AUTH=1', () => {
    process.env.NODE_ENV = 'development';
    process.env.AUTH_MODE = 'dev';
    process.env.ALLOW_DEV_AUTH = '1';
    expect(isDevAuthEnabled()).toBe(true);

    process.env.ALLOW_DEV_AUTH = '0';
    expect(isDevAuthEnabled()).toBe(false);
    delete process.env.ALLOW_DEV_AUTH;
    expect(isDevAuthEnabled()).toBe(false);

    process.env.ALLOW_DEV_AUTH = '1';
    process.env.NODE_ENV = 'test';
    expect(isDevAuthEnabled()).toBe(false);
    process.env.NODE_ENV = 'production';
    expect(isDevAuthEnabled()).toBe(false);

    process.env.NODE_ENV = 'development';
    process.env.AUTH_MODE = 'access';
    expect(isDevAuthEnabled()).toBe(false);
  });

  it('assertAuthEnvironment() throws when NODE_ENV=production and CLIENT_ORIGIN is unset', () => {
    process.env.AUTH_MODE = 'access';
    process.env.NODE_ENV = 'production';
    delete process.env.CLIENT_ORIGIN;
    expect(() => assertAuthEnvironment()).toThrow(/CLIENT_ORIGIN is required/i);
  });

  it('assertAuthEnvironment() throws when AUTH_MODE=access and CF_ACCESS_AUD is missing', () => {
    process.env.AUTH_MODE = 'access';
    delete process.env.CF_ACCESS_AUD;
    expect(() => assertAuthEnvironment()).toThrow(/CF_ACCESS_AUD is required/i);
  });
});
