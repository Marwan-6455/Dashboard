/**
 * Dev auth is active only when NODE_ENV is 'development', AUTH_MODE is 'dev',
 * and ALLOW_DEV_AUTH is explicitly set to '1'.
 */
export function isDevAuthEnabled(): boolean {
  const nodeEnv = (process.env.NODE_ENV || '').trim();
  const authMode = (process.env.AUTH_MODE || 'access').trim().toLowerCase();
  const allowDevAuth = (process.env.ALLOW_DEV_AUTH || '').trim();
  return nodeEnv === 'development' && authMode === 'dev' && allowDevAuth === '1';
}
