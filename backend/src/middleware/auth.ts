import { Request, Response, NextFunction } from 'express';
import { getDb } from '../db/connection.js';
import { User, UserRole } from '../types/index.js';
import {
  getAuthMode,
  getDevUserEmail,
  verifyAccessJwt
} from '../auth/accessJwt.js';
import { provisionInvitedUserByEmail } from '../services/invitationService.js';
import { getEffectiveRoles } from '../services/effectiveRoles.js';

export interface AuthenticatedRequest extends Request {
  user?: User;
}

/**
 * Custom header the frontend always sends. Cloudflare Access authenticates the
 * user, and this header plus the Origin check protects state-changing requests
 * from cross-site form/fetch submissions.
 */
export const MUTATION_REQUEST_HEADER = 'x-cindermarch-request';
export const MUTATION_REQUEST_HEADER_VALUE = '1';

function normalizeOrigin(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function getClientOrigin(): string {
  return normalizeOrigin(process.env.CLIENT_ORIGIN || 'http://localhost:5173');
}

function mutationRequestIsTrusted(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    return true;
  }

  const origin = req.headers.origin;
  if (typeof origin !== 'string' || normalizeOrigin(origin) !== getClientOrigin()) {
    return false;
  }

  const requestHeader = req.headers[MUTATION_REQUEST_HEADER];
  return typeof requestHeader === 'string' && requestHeader === MUTATION_REQUEST_HEADER_VALUE;
}

const STRIKE_DISPUTE_ROUTE_RE = /^\/api\/strikes\/[^/]+\/dispute$/;

export function isSuspensionExemptRoute(req: Request): boolean {
  const url = ((req.baseUrl || '') + (req.path || '')).replace(/\/+$/, '');
  const method = req.method.toUpperCase();

  if (method === 'GET' && url === '/api/auth/me') {
    return true;
  }

  if (method === 'POST' && STRIKE_DISPUTE_ROUTE_RE.test(url)) {
    return true;
  }

  return (
    url.startsWith('/api/strikes/my-status') ||
    url.startsWith('/api/strikes/workspace-entry') ||
    url === '/health' ||
    url.startsWith('/health/')
  );
}

export async function authMiddleware(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const mode = getAuthMode();
    let email: string;

    if (mode === 'dev') {
      email = getDevUserEmail(req.headers['x-dev-user-email']);
      if (!email) {
        res.status(401).json({
          error: 'Authentication required. Set x-dev-user-email or DEV_USER_EMAIL in dev mode.'
        });
        return;
      }
    } else {
      const tokenHeader = req.headers['cf-access-jwt-assertion'];
      const token = typeof tokenHeader === 'string' ? tokenHeader.trim() : '';

      if (!token) {
        res.status(401).json({
          error: 'Authentication required. Sign in through Cloudflare Access.'
        });
        return;
      }

      try {
        const payload = await verifyAccessJwt(token);
        email = String(payload.email).trim().toLowerCase();
      } catch (err: any) {
        const errName = err?.name || 'Error';
        const errCode = err?.code || 'UNKNOWN';
        const reqPath = (req.baseUrl || '') + (req.path || '');
        console.warn(`[Auth] JWT verification failed (${errName} / ${errCode}) on ${reqPath}`);
        res.status(401).json({ error: 'Invalid or expired Cloudflare Access token.' });
        return;
      }
    }

    if (!mutationRequestIsTrusted(req)) {
      res.status(403).json({
        error: 'Request rejected: missing or invalid Origin or request header.'
      });
      return;
    }

    const db = getDb();
    let user = db
      .prepare('SELECT * FROM users WHERE LOWER(email) = ?')
      .get(email) as User | undefined;

    if (!user) {
      try {
        user = (await provisionInvitedUserByEmail(email, db)) ?? undefined;
      } catch (provisionErr: any) {
        console.error(
          '[Auth] Invitation provisioning failed:',
          provisionErr?.name || 'Error',
          provisionErr?.message || String(provisionErr)
        );
        res.status(403).json({
          error: 'Your account could not be provisioned. Contact an administrator.'
        });
        return;
      }
    }

    if (!user) {
      res.status(403).json({
        error: 'Your account is not registered in this workspace.'
      });
      return;
    }

    req.user = user;

    // Workspace suspension check for protected workspace resources
    if (!isSuspensionExemptRoute(req)) {
      const workspaceId = user.workspace_id || 'ws_cindermarch';
      try {
        const member = db.prepare(`
          SELECT role, is_suspended, suspension_reason, suspended_at, status
          FROM workspace_members
          WHERE workspace_id = ? AND user_id = ?
        `).get(workspaceId, user.id) as any;

        if (!member) {
          res.status(403).json({
            error: 'Access denied: You are not an authorized member of this workspace.',
            noMembership: true
          });
          return;
        }

        if (member.is_suspended === 1 || member.status === 'suspended') {
          res.status(403).json({
            error: `Workspace membership suspended: ${member.suspension_reason || 'Account suspended by Studio Administration.'}`,
            isSuspended: true,
            suspensionReason: member.suspension_reason || 'Account suspended by Studio Administration.',
            suspendedAt: member.suspended_at
          });
          return;
        }

        if (member.status === 'pending_approval') {
          res.status(403).json({
            error: 'Workspace membership pending administrator approval. Please wait for the Primary Owner or a Super Admin to approve your account.',
            isPendingApproval: true
          });
          return;
        }

        if (member.status === 'rejected') {
          res.status(403).json({
            error: 'Workspace membership request was rejected by Studio Administration.',
            isRejected: true
          });
          return;
        }
      } catch {
        // Graceful fallback if table/column in migration is pending
      }
    }

    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(allowedRoles: UserRole[]) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    try {
      const workspaceId = req.user.workspace_id || 'ws_cindermarch';
      const effectiveRoles = await getEffectiveRoles(req.user.id, workspaceId);

      const hasRole = allowedRoles.some((r) => effectiveRoles.has(r));
      if (!hasRole) {
        res.status(403).json({
          error: `Access denied. Requires one of the following roles: ${allowedRoles.join(', ')}`
        });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requirePrimaryOwner(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const workspaceId = req.user.workspace_id || 'ws_cindermarch';
  const db = getDb();
  const ws = db.prepare('SELECT owner_id, primary_owner_id FROM workspaces WHERE id = ?').get(workspaceId) as any;
  const primaryOwnerId = ws?.primary_owner_id || ws?.owner_id;

  if (req.user.id !== primaryOwnerId) {
    res.status(403).json({ error: 'Access denied: Only the Primary Owner can perform this administrative action.' });
    return;
  }

  next();
}

export async function requireSuperAdminOrOwner(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const workspaceId = req.user.workspace_id || 'ws_cindermarch';

  try {
    const db = getDb();
    const member = db.prepare(
      'SELECT role, is_suspended, status FROM workspace_members WHERE workspace_id = ? AND user_id = ?'
    ).get(workspaceId, req.user.id) as any;

    if (member?.is_suspended === 1 || member?.status === 'suspended') {
      res.status(403).json({ error: 'Account suspended.' });
      return;
    }

    const effectiveRoles = await getEffectiveRoles(req.user.id, workspaceId, db);
    const isSuperAdminOrOwner =
      effectiveRoles.has('owner') ||
      effectiveRoles.has('super_admin') ||
      effectiveRoles.has('admin');

    if (!isSuperAdminOrOwner) {
      res.status(403).json({ error: 'Access denied: Requires Super Admin or Primary Owner access.' });
      return;
    }

    next();
  } catch (err) {
    next(err);
  }
}

export function checkWorkspaceSuspension(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    return next();
  }

  if (isSuspensionExemptRoute(req)) {
    return next();
  }

  const workspaceId = req.user.workspace_id || 'ws_cindermarch';
  const db = getDb();
  const member = db.prepare(`
    SELECT is_suspended, suspension_reason, suspended_at, status
    FROM workspace_members
    WHERE workspace_id = ? AND user_id = ?
  `).get(workspaceId, req.user.id) as any;

  if (member && (member.is_suspended === 1 || member.status === 'suspended')) {
    res.status(403).json({
      error: `Workspace access suspended: ${member.suspension_reason || 'Account suspended by Studio Administration.'}`,
      isSuspended: true,
      suspensionReason: member.suspension_reason || 'Account suspended by Studio Administration.',
      suspendedAt: member.suspended_at
    });
    return;
  }

  next();
}
