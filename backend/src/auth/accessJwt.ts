import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTVerifyGetKey,
  type JWTPayload
} from 'jose';

export type AuthMode = 'access' | 'dev';

export interface AccessAuthConfig {
  mode: AuthMode;
  teamDomain: string;
  audience: string;
  issuer: string;
  jwksUrl: string;
}

let jwksOverride: JWTVerifyGetKey | null = null;
let cachedRemoteJwks: { url: string; keySet: JWTVerifyGetKey } | null = null;

/**
 * Accept either a bare team host ("studio.cloudflareaccess.com") or a full URL
 * ("https://studio.cloudflareaccess.com/"). Cloudflare's issuer claim is always
 * the bare https origin.
 */
export function normalizeTeamDomain(value: string | undefined): string {
  return (value || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function getAuthMode(): AuthMode {
  const raw = (process.env.AUTH_MODE || 'access').trim().toLowerCase();
  if (raw === 'access' || raw === 'dev') {
    return raw;
  }
  throw new Error(`Invalid AUTH_MODE '${raw}'. Expected 'access' or 'dev'.`);
}

export function getAccessConfig(): AccessAuthConfig {
  const mode = getAuthMode();

  if (mode === 'dev') {
    const nodeEnv = (process.env.NODE_ENV || '').trim();
    if (nodeEnv !== 'development') {
      throw new Error(
        `AUTH_MODE=dev is only allowed when NODE_ENV is 'development' (got '${nodeEnv || 'unset'}'). Use AUTH_MODE=access.`
      );
    }
    const allowDevAuth = (process.env.ALLOW_DEV_AUTH || '').trim();
    if (allowDevAuth !== '1') {
      throw new Error(
        'ALLOW_DEV_AUTH=1 is required when AUTH_MODE=dev. Set ALLOW_DEV_AUTH=1 for local development or use AUTH_MODE=access.'
      );
    }
    return { mode, teamDomain: '', audience: '', issuer: '', jwksUrl: '' };
  }

  const teamDomain = normalizeTeamDomain(process.env.CF_ACCESS_TEAM_DOMAIN);
  const audience = (process.env.CF_ACCESS_AUD || '').trim();

  if (!teamDomain) {
    throw new Error('CF_ACCESS_TEAM_DOMAIN is required when AUTH_MODE=access.');
  }
  if (!audience) {
    throw new Error('CF_ACCESS_AUD is required when AUTH_MODE=access.');
  }

  const issuer = `https://${teamDomain}`;
  return {
    mode,
    teamDomain,
    audience,
    issuer,
    jwksUrl: `${issuer}/cdn-cgi/access/certs`
  };
}

/**
 * Called once during server startup so a missing Access configuration fails
 * closed instead of leaving the application open.
 */
export function assertAuthEnvironment(): void {
  getAccessConfig();
  if (process.env.NODE_ENV === 'production' && !(process.env.CLIENT_ORIGIN || '').trim()) {
    throw new Error('CLIENT_ORIGIN is required when NODE_ENV=production.');
  }
}

/**
 * jose's remote JWKS caches signing keys in-process and refreshes them when a
 * token references an unknown key ID, so the certs endpoint is not fetched on
 * every request.
 */
function getJwks(config: AccessAuthConfig): JWTVerifyGetKey {
  if (jwksOverride) {
    return jwksOverride;
  }

  if (!cachedRemoteJwks || cachedRemoteJwks.url !== config.jwksUrl) {
    cachedRemoteJwks = {
      url: config.jwksUrl,
      keySet: createRemoteJWKSet(new URL(config.jwksUrl))
    };
  }

  return cachedRemoteJwks.keySet;
}

/**
 * Verify a Cloudflare Access application token. jose validates the signature,
 * expiry, not-before time, issuer and audience. Cloudflare documents all four
 * checks in "Validate JWTs".
 */
export async function verifyAccessJwt(token: string): Promise<JWTPayload> {
  const config = getAccessConfig();
  if (config.mode !== 'access') {
    throw new Error('Cloudflare Access JWT verification is only available in access mode.');
  }

  const { payload } = await jwtVerify(token, getJwks(config), {
    issuer: config.issuer,
    audience: config.audience,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'iss', 'aud']
  });

  if (typeof payload.email !== 'string' || !payload.email.trim()) {
    throw new Error('Cloudflare Access token is missing an email claim.');
  }

  return payload;
}

/**
 * Test hook: replace the remote JWKS with a local key set (or restore it).
 */
export function setJwksForTesting(keySet: JWTVerifyGetKey | null): void {
  jwksOverride = keySet;
  cachedRemoteJwks = null;
}

export function getDevUserEmail(headerValue: string | string[] | undefined): string {
  const header = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return (header || process.env.DEV_USER_EMAIL || '').trim().toLowerCase();
}
