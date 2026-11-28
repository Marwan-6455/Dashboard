import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { asDb, SqliteDb } from '../db/sqliteDb.js';
import { getAsyncDb, setDbForTesting } from '../db/connection.js';

describe('Async Db Wrapper (SqliteDb & asDb)', () => {
  let raw: DatabaseSync;

  beforeEach(async () => {
    raw = new DatabaseSync(':memory:');
    const db = asDb(raw);
    await db.exec(`
      CREATE TABLE items (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        qty INTEGER NOT NULL
      );
      CREATE TRIGGER trg_no_negative_qty
      BEFORE INSERT ON items
      FOR EACH ROW
      WHEN NEW.qty < 0
      BEGIN
        SELECT RAISE(ABORT, 'Quantity cannot be negative');
      END;
    `);
  });

  afterEach(() => {
    setDbForTesting(null);
    raw.close();
  });

  it('supports get, all, run with positional parameters and normalizes missing rows to undefined', async () => {
    const db = asDb(raw);

    const missing = await db.get('SELECT * FROM items WHERE id = ?', ['nope']);
    expect(missing).toBeUndefined();

    const ins = await db.run('INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', ['i1', 'Widget', 5]);
    expect(ins).toEqual({ changes: 1 });

    const found = await db.get<{ id: string; name: string; qty: number }>(
      'SELECT id, name, qty FROM items WHERE id = ?',
      ['i1']
    );
    expect(found).toEqual({ id: 'i1', name: 'Widget', qty: 5 });
    expect(Object.getPrototypeOf(found)).toBe(Object.prototype);

    const upd = await db.run('UPDATE items SET qty = ? WHERE id = ?', [10, 'i1']);
    expect(upd).toEqual({ changes: 1 });

    const noop = await db.run('UPDATE items SET qty = ? WHERE id = ?', [99, 'missing']);
    expect(noop).toEqual({ changes: 0 });

    await db.run('INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', ['i2', 'Gadget', 2]);
    const rows = await db.all<{ id: string }>('SELECT id FROM items ORDER BY id ASC');
    expect(rows).toEqual([{ id: 'i1' }, { id: 'i2' }]);
    expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
  });

  it('empty batch returns []', async () => {
    const db = asDb(raw);
    await expect(db.batch([])).resolves.toEqual([]);
  });

  it('batch commits all statements on success', async () => {
    const db = asDb(raw);

    const results = await db.batch([
      { sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['b1', 'One', 1] },
      { sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['b2', 'Two', 2] },
      { sql: 'UPDATE items SET qty = qty + ? WHERE id = ?', params: [3, 'b1'] }
    ]);

    expect(results).toEqual([{ changes: 1 }, { changes: 1 }, { changes: 1 }]);
    const rows = await db.all<{ id: string; qty: number }>('SELECT id, qty FROM items ORDER BY id');
    expect(rows).toEqual([
      { id: 'b1', qty: 4 },
      { id: 'b2', qty: 2 }
    ]);
  });

  it('batch rolls back all statements on UNIQUE constraint violation and leaves connection usable', async () => {
    const db = asDb(raw);
    await db.run('INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', ['existing', 'Existing', 1]);

    await expect(
      db.batch([
        { sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['new1', 'New 1', 10] },
        { sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['existing', 'Dup', 20] }
      ])
    ).rejects.toThrow(/UNIQUE constraint failed/i);

    const row = await db.get('SELECT * FROM items WHERE id = ?', ['new1']);
    expect(row).toBeUndefined();

    // Connection is still usable and has no open transaction
    await expect(
      db.batch([{ sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['after_fail', 'Ok', 3] }])
    ).resolves.toEqual([{ changes: 1 }]);
  });

  it('batch rolls back all statements on trigger RAISE(ABORT) and leaves connection usable', async () => {
    const db = asDb(raw);

    await expect(
      db.batch([
        { sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['t1', 'Valid', 5] },
        { sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['t2', 'Invalid', -1] }
      ])
    ).rejects.toThrow(/Quantity cannot be negative/i);

    const rows = await db.all('SELECT * FROM items');
    expect(rows).toEqual([]);

    const ok = await db.run('INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', ['t3', 'After', 7]);
    expect(ok).toEqual({ changes: 1 });
  });

  it('handles concurrent Promise.all batch calls without nested-transaction errors', async () => {
    const db = asDb(raw);

    const [r1, r2] = await Promise.all([
      db.batch([
        { sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['c1', 'C1', 1] },
        { sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['c2', 'C2', 2] }
      ]),
      db.batch([
        { sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['c3', 'C3', 3] },
        { sql: 'INSERT INTO items (id, name, qty) VALUES (?, ?, ?)', params: ['c4', 'C4', 4] }
      ])
    ]);

    expect(r1).toEqual([{ changes: 1 }, { changes: 1 }]);
    expect(r2).toEqual([{ changes: 1 }, { changes: 1 }]);

    const rows = await db.all<{ id: string }>('SELECT id FROM items ORDER BY id');
    expect(rows.map((r) => r.id)).toEqual(['c1', 'c2', 'c3', 'c4']);
  });

  it('asDb caches wrappers per raw connection and passes an existing Db through unchanged', () => {
    const w1 = asDb(raw);
    const w2 = asDb(raw);
    expect(w1).toBeInstanceOf(SqliteDb);
    expect(w1).toBe(w2);
    expect(asDb(w1)).toBe(w1);

    setDbForTesting(raw);
    expect(getAsyncDb()).toBe(w1);
  });
});
