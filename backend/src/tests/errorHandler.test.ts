import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { errorHandler } from '../middleware/errorHandler.js';
import { asyncHandler } from '../utils/asyncHandler.js';

function buildApp() {
  const app = express();
  app.use(express.json());

  app.get('/sync', () => {
    throw new Error('sync failure detail');
  });

  app.get(
    '/async',
    asyncHandler(async () => {
      throw new Error('async failure detail');
    })
  );

  app.get('/forbidden', () => {
    const err: any = new Error('Forbidden by policy');
    err.statusCode = 403;
    throw err;
  });

  app.post('/json', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(errorHandler);
  return app;
}

describe('JSON error handler', () => {
  const app = buildApp();

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns a JSON 500 for a route that throws synchronously without leaking the internal message', async () => {
    const res = await request(app).get('/sync');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal server error.' });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('sync failure detail');
    expect(body).not.toContain('stack');
    expect(body).not.toContain('at ');
  });

  it('returns a JSON 500 for a route that rejects through asyncHandler without leaking the internal message', async () => {
    const res = await request(app).get('/async');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal server error.' });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('async failure detail');
    expect(body).not.toContain('stack');
    expect(body).not.toContain('at ');
  });

  it('uses an explicit statusCode in the 400-599 range and exposes its message', async () => {
    const res = await request(app).get('/forbidden');

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Forbidden by policy' });
  });

  it('maps malformed JSON bodies to a 400 Invalid JSON body. response', async () => {
    const res = await request(app)
      .post('/json')
      .set('Content-Type', 'application/json')
      .send('{"broken":');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid JSON body.' });
  });
});
