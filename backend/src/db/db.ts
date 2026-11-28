export interface DbRunResult {
  changes: number;
}

export interface DbBatchStatement {
  sql: string;
  params?: unknown[];
}

export interface Db {
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<DbRunResult>;
  exec(sql: string): Promise<void>;
  batch(statements: DbBatchStatement[]): Promise<DbRunResult[]>;
}
