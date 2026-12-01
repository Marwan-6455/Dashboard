import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolves to backend/.env from both backend/src/env.ts and backend/dist/env.js,
// regardless of process.cwd(). Never loads .env.example.
const envPath = path.resolve(__dirname, '..', '.env');

if (fs.existsSync(envPath)) {
  try {
    (process as { loadEnvFile?: (path?: string) => void }).loadEnvFile?.(envPath);
    console.log(`[Env] Loaded local environment from ${envPath}`);
  } catch {
    // Ignore malformed/unreadable local .env; platform env vars still apply.
    console.warn(`[Env] Could not read ${envPath}; falling back to platform environment variables.`);
  }
} else {
  console.log('[Env] no .env file found');
}

export { isDevAuthEnabled } from './config/devAuth.js';
