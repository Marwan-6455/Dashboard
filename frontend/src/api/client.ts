import { getDevUserEmailOverride } from './devUser.js';

export async function apiRequest<T = any>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});

  // Require custom header on mutating methods for CSRF protection
  const method = (options.method || 'GET').toUpperCase();
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers.set('x-cindermarch-request', '1');
  }

  // Dev-only identity override; Vite strips this branch from production builds
  // so the backend's DEV_USER_EMAIL default applies there.
  if (import.meta.env.DEV) {
    const devUserEmail = getDevUserEmailOverride();
    if (devUserEmail) {
      headers.set('x-dev-user-email', devUserEmail);
    }
  }

  // Set json content type if body is object and not FormData
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(endpoint, {
    ...options,
    headers,
    credentials: 'include' // include session cookies
  });

  if (!response.ok) {
    let errorMsg = `Request failed: ${response.statusText}`;
    let gateStatus = null;
    try {
      const data = await response.json();
      errorMsg = data.error || errorMsg;
      gateStatus = data.gateStatus || null;
    } catch {
      // ignore
    }
    const err: any = new Error(errorMsg);
    err.status = response.status;
    err.gateStatus = gateStatus;
    throw err;
  }

  return response.json();
}
