import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { closeDb } from '../../db/connection.js';

let tempDir: string | null = null;

if (process.env.DATABASE_PATH !== ':memory:') {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-test-'));
  process.env.DATABASE_PATH = path.join(tempDir, 'test.db');
}

const resolvedDbPath =
  process.env.DATABASE_PATH === ':memory:'
    ? ':memory:'
    : path.resolve(process.env.DATABASE_PATH || path.join(process.cwd(), 'data', 'cindermarch.db'));

if (resolvedDbPath !== ':memory:' && resolvedDbPath.endsWith(path.join('data', 'cindermarch.db'))) {
  throw new Error(`Unsafe test DATABASE_PATH: tests must not open ${resolvedDbPath}`);
}

afterAll(() => {
  closeDb();
  if (tempDir) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});
