export function enableDevAuth(clientOrigin = 'http://localhost:5173'): void {
  process.env.NODE_ENV = 'development';
  process.env.AUTH_MODE = 'dev';
  process.env.ALLOW_DEV_AUTH = '1';
  process.env.CLIENT_ORIGIN = clientOrigin;
}

export function devAuthHeaders(email: string): Record<string, string> {
  return {
    'x-dev-user-email': email,
    Origin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
    'x-cindermarch-request': '1'
  };
}
