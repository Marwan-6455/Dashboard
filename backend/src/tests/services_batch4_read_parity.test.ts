import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';

import { setDbForTesting } from '../db/connection.js';
import type { Db } from '../db/db.js';
import { asDb } from '../db/sqliteDb.js';
import {
  generateTaskId,
  getTaskById,
  getTaskRow,
  getTasks,
} from '../services/taskService.js';
import { buildBatch4ParityFixture, FIXED_NOW } from './helpers/parity.js';

async function runBatch4ReadScenarios(dbArg?: Db | DatabaseSync) {
  const allTasks =
    dbArg === undefined
      ? await getTasks({ workspaceId: 'ws_cindermarch' })
      : await getTasks({ workspaceId: 'ws_cindermarch' }, dbArg);

  const deadlineAsc =
    dbArg === undefined
      ? await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'deadline', sortOrder: 'ASC' })
      : await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'deadline', sortOrder: 'ASC' }, dbArg);

  const deadlineDesc =
    dbArg === undefined
      ? await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'deadline', sortOrder: 'DESC' })
      : await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'deadline', sortOrder: 'DESC' }, dbArg);

  const overview =
    dbArg === undefined
      ? await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'priority', sortOrder: 'ASC', overdueOnly: true })
      : await getTasks({ workspaceId: 'ws_cindermarch', sortBy: 'priority', sortOrder: 'ASC', overdueOnly: true }, dbArg);

  const fullTask =
    dbArg === undefined ? await getTaskById('T6-PASS') : await getTaskById('T6-PASS', dbArg);

  const missingTask =
    dbArg === undefined
      ? await getTaskById('T6-DOES-NOT-EXIST')
      : await getTaskById('T6-DOES-NOT-EXIST', dbArg);

  const row =
    dbArg === undefined
      ? await getTaskRow('T6-B4-BACKLOG')
      : await getTaskRow('T6-B4-BACKLOG', dbArg);

  const missingRow =
    dbArg === undefined
      ? await getTaskRow('T6-DOES-NOT-EXIST')
      : await getTaskRow('T6-DOES-NOT-EXIST', dbArg);

  const nextTerminalId =
    dbArg === undefined
      ? await generateTaskId('terminal-6')
      : await generateTaskId('terminal-6', dbArg);

  const nextEclipsedId =
    dbArg === undefined
      ? await generateTaskId('eclipsed')
      : await generateTaskId('eclipsed', dbArg);

  const nextDefaultId =
    dbArg === undefined ? await generateTaskId() : await generateTaskId(dbArg);

  return {
    allTasks,
    deadlineAsc,
    deadlineDesc,
    overview,
    fullTask,
    missingTask,
    row,
    missingRow,
    nextTerminalId,
    nextEclipsedId,
    nextDefaultId,
  };
}

describe('Batch 4 task reads parity (DatabaseSync vs SqliteDb vs default getDb)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    setDbForTesting(null);
    vi.useRealTimers();
  });

  it('produces identical results for raw DatabaseSync, asDb(raw), and the default connection', async () => {
    const raw1 = buildBatch4ParityFixture();
    const raw2 = buildBatch4ParityFixture();
    const raw3 = buildBatch4ParityFixture();

    try {
      const outRaw = await runBatch4ReadScenarios(raw1);
      const outWrapped = await runBatch4ReadScenarios(asDb(raw2));

      setDbForTesting(raw3);
      const outDefault = await runBatch4ReadScenarios(undefined);
      setDbForTesting(null);

      expect(outWrapped).toEqual(outRaw);
      expect(outDefault).toEqual(outRaw);
    } finally {
      setDbForTesting(null);
      raw1.close();
      raw2.close();
      raw3.close();
    }
  });
});
