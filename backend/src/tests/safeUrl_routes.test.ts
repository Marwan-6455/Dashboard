import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { app } from '../app.js';
import { setDbForTesting } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import { devAuthHeaders, enableDevAuth } from './helpers/devAuth.js';

const SAFE_URL_ERROR = { error: 'Only http and https links are allowed.' };

describe('URL validation on asset, marketing and changeset routes', () => {
  let db: DatabaseSync;
  const savedEnv = { ...process.env };

  const auth = () => devAuthHeaders('dev@example.test');

  const createAsset = (overrides: Record<string, unknown> = {}) =>
    request(app)
      .post('/api/assets')
      .set(auth())
      .send({
        project_id: 'prj_test',
        name: 'Test asset',
        category: '3d_model',
        ...overrides
      });

  const createMarketingItem = (overrides: Record<string, unknown> = {}) =>
    request(app)
      .post('/api/marketing')
      .set(auth())
      .send({
        project_id: 'prj_test',
        campaign: 'Launch',
        channel: 'Twitter/X',
        title: 'Test post',
        copy: 'Body copy',
        ...overrides
      });

  const createChangeset = (overrides: Record<string, unknown> = {}) =>
    request(app)
      .post('/api/integrations/uvcs/changesets')
      .set(auth())
      .send({
        changesetId: 'cs-1',
        comment: 'Test changeset',
        author: 'dev',
        ...overrides
      });

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db);
    setDbForTesting(db);
    enableDevAuth();

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, workspace_id, created_at, updated_at)
      VALUES ('usr_dev', 'dev', 'Developer', 'dev@example.test', '', '["developer"]', 'ws_cindermarch', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_dev', 'usr_dev', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES ('wm_dev', 'ws_cindermarch', 'usr_dev', 'developer', 'active', 0, ?)
    `).run(now);

    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, repository_id, created_at)
      VALUES ('prj_test', 'ws_cindermarch', 'Test Project', 'Test project', 'Terminal6-Main@cindermarch', ?)
    `).run(now);
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
    process.env = { ...savedEnv };
  });

  describe('assets', () => {
    it('rejects javascript: preview_url on POST with 400 and creates no asset', async () => {
      const res = await createAsset({ preview_url: 'javascript:alert(1)' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(SAFE_URL_ERROR);

      const countRow = db.prepare('SELECT COUNT(*) AS count FROM assets').get() as { count: number };
      expect(countRow.count).toBe(0);
    });

    it('rejects javascript: preview_url on PATCH with 400 and leaves the stored URL unchanged', async () => {
      const created = await createAsset({ preview_url: 'https://keep.test/original' });
      expect(created.status).toBe(201);
      const id = created.body.asset.id as string;

      const res = await request(app)
        .patch(`/api/assets/${id}`)
        .set(auth())
        .send({ preview_url: 'javascript:alert(1)' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(SAFE_URL_ERROR);

      const row = db.prepare('SELECT preview_url FROM assets WHERE id = ?').get(id) as { preview_url: string };
      expect(row.preview_url).toBe('https://keep.test/original');
    });

    it('stores a normalized https URL when creating an asset', async () => {
      const res = await createAsset({ preview_url: 'https://Example.test/a' });

      expect(res.status).toBe(201);
      expect(res.body.asset.preview_url).toBe('https://example.test/a');
    });

    it('clears the stored preview_url when PATCH sends an empty string', async () => {
      const created = await createAsset({ preview_url: 'https://keep.test/original' });
      const id = created.body.asset.id as string;

      const res = await request(app)
        .patch(`/api/assets/${id}`)
        .set(auth())
        .send({ preview_url: '' });

      expect(res.status).toBe(200);
      expect(res.body.asset.preview_url).toBeNull();

      const row = db.prepare('SELECT preview_url FROM assets WHERE id = ?').get(id) as { preview_url: string | null };
      expect(row.preview_url).toBeNull();
    });

    it('clears the stored preview_url when PATCH sends null', async () => {
      const created = await createAsset({ preview_url: 'https://keep.test/original' });
      const id = created.body.asset.id as string;

      const res = await request(app)
        .patch(`/api/assets/${id}`)
        .set(auth())
        .send({ preview_url: null });

      expect(res.status).toBe(200);
      expect(res.body.asset.preview_url).toBeNull();

      const row = db.prepare('SELECT preview_url FROM assets WHERE id = ?').get(id) as { preview_url: string | null };
      expect(row.preview_url).toBeNull();
    });

    it('leaves preview_url unchanged when PATCH omits the key', async () => {
      const created = await createAsset({ preview_url: 'https://keep.test/original' });
      const id = created.body.asset.id as string;

      const res = await request(app)
        .patch(`/api/assets/${id}`)
        .set(auth())
        .send({ name: 'Renamed asset' });

      expect(res.status).toBe(200);
      expect(res.body.asset.name).toBe('Renamed asset');
      expect(res.body.asset.preview_url).toBe('https://keep.test/original');
    });

    it('sets a normalized preview_url when PATCH sends a valid URL', async () => {
      const created = await createAsset({ preview_url: 'https://keep.test/original' });
      const id = created.body.asset.id as string;

      const res = await request(app)
        .patch(`/api/assets/${id}`)
        .set(auth())
        .send({ preview_url: 'https://Example.test/b' });

      expect(res.status).toBe(200);
      expect(res.body.asset.preview_url).toBe('https://example.test/b');
    });

    it('stores an empty preview_url as null when creating an asset', async () => {
      const res = await createAsset({ preview_url: '' });

      expect(res.status).toBe(201);
      expect(res.body.asset.preview_url).toBeNull();

      const row = db.prepare('SELECT preview_url FROM assets WHERE id = ?').get(res.body.asset.id) as { preview_url: string | null };
      expect(row.preview_url).toBeNull();
    });
  });

  describe('marketing items', () => {
    it('rejects javascript: external_url on POST with 400 and creates no item', async () => {
      const res = await createMarketingItem({ external_url: 'javascript:alert(1)' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(SAFE_URL_ERROR);

      const countRow = db.prepare('SELECT COUNT(*) AS count FROM marketing_items').get() as { count: number };
      expect(countRow.count).toBe(0);
    });

    it('rejects javascript: external_url on PATCH with 400 and leaves the stored URL unchanged', async () => {
      const created = await createMarketingItem({ external_url: 'https://keep.test/original' });
      expect(created.status).toBe(201);
      const id = created.body.item.id as string;

      const res = await request(app)
        .patch(`/api/marketing/${id}`)
        .set(auth())
        .send({ external_url: 'javascript:alert(1)' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(SAFE_URL_ERROR);

      const row = db.prepare('SELECT external_url FROM marketing_items WHERE id = ?').get(id) as { external_url: string };
      expect(row.external_url).toBe('https://keep.test/original');
    });

    it('stores a normalized https URL when creating a marketing item', async () => {
      const res = await createMarketingItem({ external_url: 'https://Example.test/a' });

      expect(res.status).toBe(201);
      expect(res.body.item.external_url).toBe('https://example.test/a');
    });

    it('clears the stored external_url when PATCH sends an empty string', async () => {
      const created = await createMarketingItem({ external_url: 'https://keep.test/original' });
      const id = created.body.item.id as string;

      const res = await request(app)
        .patch(`/api/marketing/${id}`)
        .set(auth())
        .send({ external_url: '' });

      expect(res.status).toBe(200);
      expect(res.body.item.external_url).toBeNull();

      const row = db.prepare('SELECT external_url FROM marketing_items WHERE id = ?').get(id) as { external_url: string | null };
      expect(row.external_url).toBeNull();
    });

    it('clears the stored external_url when PATCH sends null', async () => {
      const created = await createMarketingItem({ external_url: 'https://keep.test/original' });
      const id = created.body.item.id as string;

      const res = await request(app)
        .patch(`/api/marketing/${id}`)
        .set(auth())
        .send({ external_url: null });

      expect(res.status).toBe(200);
      expect(res.body.item.external_url).toBeNull();

      const row = db.prepare('SELECT external_url FROM marketing_items WHERE id = ?').get(id) as { external_url: string | null };
      expect(row.external_url).toBeNull();
    });

    it('leaves external_url unchanged when PATCH omits the key', async () => {
      const created = await createMarketingItem({ external_url: 'https://keep.test/original' });
      const id = created.body.item.id as string;

      const res = await request(app)
        .patch(`/api/marketing/${id}`)
        .set(auth())
        .send({ title: 'Renamed post' });

      expect(res.status).toBe(200);
      expect(res.body.item.title).toBe('Renamed post');
      expect(res.body.item.external_url).toBe('https://keep.test/original');
    });

    it('sets a normalized external_url when PATCH sends a valid URL', async () => {
      const created = await createMarketingItem({ external_url: 'https://keep.test/original' });
      const id = created.body.item.id as string;

      const res = await request(app)
        .patch(`/api/marketing/${id}`)
        .set(auth())
        .send({ external_url: 'https://Example.test/b' });

      expect(res.status).toBe(200);
      expect(res.body.item.external_url).toBe('https://example.test/b');
    });

    it('stores an empty external_url as null when creating a marketing item', async () => {
      const res = await createMarketingItem({ external_url: '' });

      expect(res.status).toBe(201);
      expect(res.body.item.external_url).toBeNull();

      const row = db.prepare('SELECT external_url FROM marketing_items WHERE id = ?').get(res.body.item.id) as { external_url: string | null };
      expect(row.external_url).toBeNull();
    });
  });

  describe('uvcs changesets', () => {
    it('rejects javascript: externalLink on POST with 400 and creates no changeset', async () => {
      const res = await createChangeset({ externalLink: 'javascript:alert(1)' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(SAFE_URL_ERROR);

      const countRow = db.prepare('SELECT COUNT(*) AS count FROM uvcs_changesets').get() as { count: number };
      expect(countRow.count).toBe(0);
    });

    it('stores a normalized https URL when recording a changeset', async () => {
      const res = await createChangeset({ externalLink: 'https://Example.test/a' });

      expect(res.status).toBe(201);
      expect(res.body.changeset.external_link).toBe('https://example.test/a');
    });

    it('stores an empty externalLink as null when recording a changeset', async () => {
      const res = await createChangeset({ externalLink: '' });

      expect(res.status).toBe(201);
      expect(res.body.changeset.external_link).toBeNull();

      const row = db.prepare('SELECT external_link FROM uvcs_changesets WHERE id = ?').get(res.body.changeset.id) as { external_link: string | null };
      expect(row.external_link).toBeNull();
    });
  });
});
