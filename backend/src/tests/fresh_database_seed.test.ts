import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';
import { seedDatabase } from '../db/seed.js';
import { enableDevAuth } from './helpers/devAuth.js';

describe('Fresh database bootstrap', () => {
  it('seeds an empty database without foreign key failures', () => {
    enableDevAuth();
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');

    expect(() => {
      runMigrations(db);
      seedDatabase(db);
    }).not.toThrow();

    const accounts = db
      .prepare("SELECT username FROM users WHERE username IN ('lead', 'yehia', 'joe') ORDER BY username")
      .all() as { username: string }[];
    expect(accounts.map((a) => a.username)).toEqual(['joe', 'lead', 'yehia']);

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
});
