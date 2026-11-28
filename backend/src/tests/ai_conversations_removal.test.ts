import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/migrations.js';

describe('AI conversations removal migration', () => {
  it('drops the legacy ai_conversations table from an existing database', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');

    runMigrations(db);

    // Simulate a database created before migration 014, where migration 007
    // still created the retired AI conversation table.
    db.exec(`
      CREATE TABLE ai_conversations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL,
        project_id TEXT,
        prompt TEXT NOT NULL,
        response TEXT NOT NULL,
        citations_json TEXT,
        drafted_actions_json TEXT,
        model_used TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_ai_user ON ai_conversations(user_id);
    `);
    db.prepare('DELETE FROM _migrations WHERE name = ?').run('014_drop_ai_conversations');

    runMigrations(db);

    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_conversations'")
      .get() as { name: string } | undefined;
    expect(table).toBeUndefined();

    const index = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_ai_user'")
      .get() as { name: string } | undefined;
    expect(index).toBeUndefined();

    const applied = db
      .prepare('SELECT name FROM _migrations WHERE name = ?')
      .get('014_drop_ai_conversations') as { name: string } | undefined;
    expect(applied?.name).toBe('014_drop_ai_conversations');

    db.close();
  });
});
