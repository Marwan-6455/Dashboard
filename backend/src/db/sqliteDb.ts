import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Db, DbBatchStatement, DbRunResult } from './db.js';

function toPlainObject<T>(row: Record<string, unknown>): T {
  return { ...row } as T;
}

export class SqliteDb implements Db {
  readonly raw: DatabaseSync;

  constructor(raw: DatabaseSync) {
    this.raw = raw;
  }

  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const row = this.raw.prepare(sql).get(...(params as SQLInputValue[])) as Record<string, unknown> | undefined;
    return row == null ? undefined : toPlainObject<T>(row);
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const rows = this.raw.prepare(sql).all(...(params as SQLInputValue[])) as Array<Record<string, unknown>>;
    return rows.map((row) => toPlainObject<T>(row));
  }

  async run(sql: string, params: unknown[] = []): Promise<DbRunResult> {
    const result = this.raw.prepare(sql).run(...(params as SQLInputValue[]));
    return { changes: Number(result.changes) };
  }

  async exec(sql: string): Promise<void> {
    this.raw.exec(sql);
  }

  async batch(statements: DbBatchStatement[]): Promise<DbRunResult[]> {
    if (statements.length === 0) {
      return [];
    }

    // Run BEGIN IMMEDIATE, all statements, and COMMIT/ROLLBACK synchronously
    // with no await in between so concurrent callers cannot interleave.
    const results: DbRunResult[] = [];
    this.raw.exec('BEGIN IMMEDIATE;');
    try {
      for (const stmt of statements) {
        const params = (stmt.params ?? []) as SQLInputValue[];
        const res = this.raw.prepare(stmt.sql).run(...params);
        results.push({ changes: Number(res.changes) });
      }
      this.raw.exec('COMMIT;');
      return results;
    } catch (err) {
      try {
        this.raw.exec('ROLLBACK;');
      } catch {
        // ignore if no transaction is active
      }
      throw err;
    }
  }
}

const wrapperCache = new WeakMap<DatabaseSync, SqliteDb>();

function isDb(input: Db | DatabaseSync): input is Db {
  const candidate = input as Partial<Db>;
  return (
    typeof candidate.get === 'function' &&
    typeof candidate.all === 'function' &&
    typeof candidate.run === 'function' &&
    typeof candidate.exec === 'function' &&
    typeof candidate.batch === 'function'
  );
}

export function asDb(input: Db | DatabaseSync): Db {
  if (isDb(input)) {
    return input;
  }

  const cached = wrapperCache.get(input);
  if (cached) {
    return cached;
  }

  const wrapped = new SqliteDb(input);
  wrapperCache.set(input, wrapped);
  return wrapped;
}

/**
 * TEMPORARY: remove when all services are converted (Step 3c).
 * Returns the raw node:sqlite connection for services that still use
 * .prepare(...) directly.
 */
export function unwrapRaw(input: Db | DatabaseSync): DatabaseSync {
  if (input instanceof SqliteDb) {
    return input.raw;
  }
  if (isDb(input)) {
    throw new Error('unwrapRaw requires a SqliteDb instance or a raw DatabaseSync connection.');
  }
  return input;
}
