import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { unwrapRaw } from '../db/sqliteDb.js';
import { evaluateOverdueDeadlines } from './strikeService.js';

export const DEFAULT_STALE_TICK_MS = 5 * 60 * 1000;

export interface StrikeTickDeps {
  workspaceId?: string;
  db?: Db | DatabaseSync;
  evaluate?: (workspaceId: string, db: DatabaseSync) => Promise<unknown[]>;
  staleAfterMs?: number;
}

let workerInterval: NodeJS.Timeout | null = null;
let activeTick: { id: number; startedAt: number } | null = null;
let nextTickId = 1;

/**
 * Run a single deadline strike evaluation tick.
 * Skips if a non-stale tick is still in flight, supersedes a stale tick with a
 * warning, and logs errors without throwing.
 */
export async function runStrikeTick(deps: StrikeTickDeps = {}): Promise<void> {
  const now = Date.now();
  const staleAfterMs = deps.staleAfterMs ?? DEFAULT_STALE_TICK_MS;

  if (activeTick) {
    const ageMs = now - activeTick.startedAt;
    if (ageMs <= staleAfterMs) {
      return;
    }
    console.warn(`[StrikeWorker] Superseding stale tick #${activeTick.id} (age: ${ageMs}ms).`);
  }

  const tickId = nextTickId++;
  activeTick = { id: tickId, startedAt: now };

  try {
    const workspaceId = deps.workspaceId ?? 'ws_cindermarch';
    const db = unwrapRaw(deps.db ?? getDb());
    const evaluate = deps.evaluate ?? evaluateOverdueDeadlines;
    const issued = await evaluate(workspaceId, db);
    if (issued.length > 0) {
      console.log(`[StrikeWorker] Issued ${issued.length} strike(s).`);
    }
  } catch (err: any) {
    const name = err?.name || 'Error';
    const message = err?.message || 'Unknown error';
    console.error(`[StrikeWorker] Tick error (${name}): ${message}`);
  } finally {
    if (activeTick?.id === tickId) {
      activeTick = null;
    }
  }
}

/**
 * Start durable background worker to evaluate task deadlines and issue qualifying strikes
 */
export function startDeadlineStrikeWorker(intervalMs = 60000, workspaceId = 'ws_cindermarch'): void {
  if (workerInterval) {
    clearInterval(workerInterval);
  }

  console.log(`[StrikeWorker] Starting deadline strike evaluator (interval: ${intervalMs / 1000}s, workspace: ${workspaceId})...`);

  // Run initial check immediately
  void runStrikeTick({ workspaceId });

  workerInterval = setInterval(() => {
    void runStrikeTick({ workspaceId });
  }, intervalMs);

  // Unref so worker doesn't prevent graceful exit if needed
  workerInterval.unref?.();
}

/**
 * Stop background worker cleanly
 */
export function stopDeadlineStrikeWorker(): void {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
    console.log('[StrikeWorker] Background evaluator stopped.');
  }
}
