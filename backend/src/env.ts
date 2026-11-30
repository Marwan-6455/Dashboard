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
  } catch {
    // Ignore malformed/unreadable local .env; platform env vars still apply.
  }
}
