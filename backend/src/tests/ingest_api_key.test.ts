import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.js';
import { runMigrations } from '../db/migrations.js';
import { setDbForTesting } from '../db/connection.js';
import { integrationRouter } from '../routes/integrationRoutes.js';

describe('Unity test report ingestion API key', () => {
  let db: DatabaseSync;
  let app: express.Express;
  const originalKey = process.env.TEST_INGEST_API_KEY;

  const validBody = {
    revision: 'rev-001',
    unityVersion: '6000.0.25f1',
    testSuite: 'EditMode',
    result: 'Passed'
  };

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);
    runMigrations(db);
    setDbForTesting(db);

    app = express();
    app.use(express.json());
    app.use('/api/integrations', integrationRouter);

    delete process.env.TEST_INGEST_API_KEY;
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
    if (originalKey === undefined) {
      delete process.env.TEST_INGEST_API_KEY;
    } else {
      process.env.TEST_INGEST_API_KEY = originalKey;
    }
  });

  it('returns 503 when no key is configured', async () => {
    const res = await request(app).post('/api/integrations/unity-test-report').send(validBody);

    expect(res.status).toBe(503);
    expect(res.body.error).toBe('Test ingestion is not configured.');
  });

  it('returns 401 for a wrong key', async () => {
    process.env.TEST_INGEST_API_KEY = 'correct-key-value';

    const res = await request(app)
      .post('/api/integrations/unity-test-report')
      .set('x-api-key', 'wrong-key-value!!')
      .send(validBody);

    expect(res.status).toBe(401);
  });

  it('returns 401 when the header is missing', async () => {
    process.env.TEST_INGEST_API_KEY = 'correct-key-value';

    const res = await request(app).post('/api/integrations/unity-test-report').send(validBody);

    expect(res.status).toBe(401);
  });

  it('accepts the configured environment key', async () => {
    process.env.TEST_INGEST_API_KEY = 'correct-key-value';

    const res = await request(app)
      .post('/api/integrations/unity-test-report')
      .set('x-api-key', 'correct-key-value')
      .send(validBody);

    expect(res.status).toBe(201);
    expect(res.body.report.revision).toBe('rev-001');
  });
});
