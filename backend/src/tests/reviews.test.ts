import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.js';
import { createReviewRequest, submitReviewDecision } from '../services/reviewService.js';

describe('Peer Review Workflow & Self-Approval Prevention', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);

    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES 
        ('usr_lead', 'lead', 'Engine Lead', 'lead@cindermarch.internal', 'hash', '["admin","developer","reviewer"]', ?, ?),
        ('usr_yehia', 'yehia', 'Yehia', 'yehia@cindermarch.internal', 'hash', '["developer","reviewer"]', ?, ?),
        ('usr_joe', 'joe', 'Joe', 'joe@cindermarch.internal', 'hash', '["developer"]', ?, ?)
    `).run(now, now, now, now, now, now);

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, roles, created_at, updated_at)
      VALUES
        ('usr_susp', 'susp', 'Suspended Reviewer', 'susp@cindermarch.internal', 'hash', '["reviewer"]', ?, ?),
        ('usr_outsider', 'outsider', 'Outside Reviewer', 'outsider@cindermarch.internal', 'hash', '["reviewer"]', ?, ?),
        ('usr_unrelated', 'unrelated', 'Unrelated Developer', 'unrelated@cindermarch.internal', 'hash', '["developer"]', ?, ?),
        ('usr_admin', 'admin', 'Active Admin', 'admin@cindermarch.internal', 'hash', '["admin"]', ?, ?)
    `).run(now, now, now, now, now, now, now, now);

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, owner_id, primary_owner_id, created_at, updated_at)
      VALUES ('ws_cindermarch', 'Cindermarch', 'cindermarch', 'usr_lead', 'usr_lead', ?, ?)
    `).run(now, now);

    db.prepare(`
      INSERT INTO workspace_members (id, workspace_id, user_id, role, status, is_suspended, joined_at)
      VALUES
        ('wm_lead', 'ws_cindermarch', 'usr_lead', 'admin', 'active', 0, ?),
        ('wm_yehia', 'ws_cindermarch', 'usr_yehia', 'developer', 'active', 0, ?),
        ('wm_joe', 'ws_cindermarch', 'usr_joe', 'developer', 'active', 0, ?),
        ('wm_susp', 'ws_cindermarch', 'usr_susp', 'reviewer', 'suspended', 1, ?),
        ('wm_unrelated', 'ws_cindermarch', 'usr_unrelated', 'developer', 'active', 0, ?),
        ('wm_admin', 'ws_cindermarch', 'usr_admin', 'admin', 'active', 0, ?)
    `).run(now, now, now, now, now, now);

    db.prepare(`
      INSERT INTO projects (id, name, description, repository_id, created_at)
      VALUES ('terminal-6', 'Terminal 6', 'Horror Game', 'Terminal6-Main@cindermarch', ?)
    `).run(now);

    db.prepare(`
      INSERT INTO tasks (id, title, description, project_id, owner_id, reviewer_id, priority, status, creator_id, created_at, updated_at)
      VALUES ('T6-ENG-201', 'Review Target Task', 'Desc', 'terminal-6', 'usr_yehia', 'usr_lead', 'P0', 'In Progress', 'usr_lead', ?, ?)
    `).run(now, now);
  });

  it('rejects assigning developer to review their own work on request creation', async () => {
    await expect(
      createReviewRequest(
        {
          taskId: 'T6-ENG-201',
          developerId: 'usr_yehia',
          reviewerId: 'usr_yehia' // Self-review attempt!
        },
        'usr_yehia',
        db
      )
    ).rejects.toThrow(/Self-review violation/);
  });

  it('rejects developer submitting an approval decision on their own work', async () => {
    // Legitimate review created with Engine Lead as reviewer
    const review = await createReviewRequest(
      {
        taskId: 'T6-ENG-201',
        developerId: 'usr_yehia',
        reviewerId: 'usr_lead'
      },
      'usr_yehia',
      db
    );

    // Now Yehia tries to approve their own work
    await expect(
      submitReviewDecision(
        review.id,
        {
          decision: 'Approved',
          findings: 'I reviewed my own code and it looks great'
        },
        'usr_yehia', // Self-approval!
        db
      )
    ).rejects.toThrow(/Self-approval rejected/);
  });

  it('allows authorized non-owner reviewer to approve review and updates task status', async () => {
    const review = await createReviewRequest(
      {
        taskId: 'T6-ENG-201',
        developerId: 'usr_yehia',
        reviewerId: 'usr_lead'
      },
      'usr_yehia',
      db
    );

    const approved = await submitReviewDecision(
      review.id,
      {
        decision: 'Approved',
        findings: 'Clean code architecture and verified in editor.'
      },
      'usr_lead', // Engine Lead (independent reviewer)
      db
    );

    expect(approved.decision).toBe('Approved');
    expect(approved.reviewer_id).toBe('usr_lead');

    // Check task status moved to Ready to Integrate
    const task = db.prepare('SELECT status FROM tasks WHERE id = ?').get('T6-ENG-201') as { status: string };
    expect(task.status).toBe('Ready to Integrate');
  });

  it('requires findings or required fixes when Changes Requested', async () => {
    const review = await createReviewRequest(
      {
        taskId: 'T6-ENG-201',
        developerId: 'usr_yehia',
        reviewerId: 'usr_lead'
      },
      'usr_yehia',
      db
    );

    await expect(
      submitReviewDecision(
        review.id,
        {
          decision: 'Changes Requested',
          findings: '' // Empty findings!
        },
        'usr_lead',
        db
      )
    ).rejects.toThrow(/mandatory when requesting changes/);
  });

  it('rejects a suspended reviewer even when assigned', async () => {
    const review = await createReviewRequest(
      { taskId: 'T6-ENG-201', developerId: 'usr_yehia', reviewerId: 'usr_susp' },
      'usr_yehia',
      db
    );

    await expect(
      submitReviewDecision(review.id, { decision: 'Approved' }, 'usr_susp', db)
    ).rejects.toMatchObject({
      statusCode: 403,
      message: 'Unauthorized: You are not the assigned reviewer or an authorized reviewer.'
    });
  });

  it('rejects a non-member reviewer even when assigned', async () => {
    const review = await createReviewRequest(
      { taskId: 'T6-ENG-201', developerId: 'usr_yehia', reviewerId: 'usr_outsider' },
      'usr_yehia',
      db
    );

    await expect(
      submitReviewDecision(review.id, { decision: 'Approved' }, 'usr_outsider', db)
    ).rejects.toMatchObject({
      statusCode: 403,
      message: 'Unauthorized: You are not the assigned reviewer or an authorized reviewer.'
    });
  });

  it('rejects an unrelated active developer who is not the assigned reviewer', async () => {
    const review = await createReviewRequest(
      { taskId: 'T6-ENG-201', developerId: 'usr_yehia', reviewerId: 'usr_lead' },
      'usr_yehia',
      db
    );

    await expect(
      submitReviewDecision(review.id, { decision: 'Approved' }, 'usr_unrelated', db)
    ).rejects.toMatchObject({
      statusCode: 403,
      message: 'Unauthorized: You are not the assigned reviewer or an authorized reviewer.'
    });
  });

  it('accepts the assigned active reviewer', async () => {
    const review = await createReviewRequest(
      { taskId: 'T6-ENG-201', developerId: 'usr_yehia', reviewerId: 'usr_lead' },
      'usr_yehia',
      db
    );

    const approved = await submitReviewDecision(
      review.id,
      { decision: 'Approved', findings: 'Verified.' },
      'usr_lead',
      db
    );

    expect(approved.decision).toBe('Approved');
    const task = db.prepare('SELECT status FROM tasks WHERE id = ?').get('T6-ENG-201') as any;
    expect(task.status).toBe('Ready to Integrate');
  });

  it('accepts an active admin who is not the assigned reviewer', async () => {
    const review = await createReviewRequest(
      { taskId: 'T6-ENG-201', developerId: 'usr_yehia', reviewerId: 'usr_lead' },
      'usr_yehia',
      db
    );

    const approved = await submitReviewDecision(
      review.id,
      { decision: 'Approved', findings: 'Admin review.' },
      'usr_admin',
      db
    );

    expect(approved.decision).toBe('Approved');
    expect(approved.reviewer_id).toBe('usr_admin');
    const task = db.prepare('SELECT status FROM tasks WHERE id = ?').get('T6-ENG-201') as any;
    expect(task.status).toBe('Ready to Integrate');
  });

  it('records Rejected without changing a task that is Verified Complete', async () => {
    const review = await createReviewRequest(
      { taskId: 'T6-ENG-201', developerId: 'usr_yehia', reviewerId: 'usr_lead' },
      'usr_yehia',
      db
    );
    db.prepare("UPDATE tasks SET status = 'Verified Complete' WHERE id = ?").run('T6-ENG-201');

    const rejected = await submitReviewDecision(
      review.id,
      { decision: 'Rejected', findings: 'Stale decision.' },
      'usr_lead',
      db
    );

    expect(rejected.decision).toBe('Rejected');
    const task = db.prepare('SELECT status FROM tasks WHERE id = ?').get('T6-ENG-201') as any;
    expect(task.status).toBe('Verified Complete');
  });

  it('records Changes Requested without changing a task that is Verified Complete', async () => {
    const review = await createReviewRequest(
      { taskId: 'T6-ENG-201', developerId: 'usr_yehia', reviewerId: 'usr_lead' },
      'usr_yehia',
      db
    );
    db.prepare("UPDATE tasks SET status = 'Verified Complete' WHERE id = ?").run('T6-ENG-201');

    const changes = await submitReviewDecision(
      review.id,
      { decision: 'Changes Requested', findings: 'Stale decision.' },
      'usr_lead',
      db
    );

    expect(changes.decision).toBe('Changes Requested');
    const task = db.prepare('SELECT status FROM tasks WHERE id = ?').get('T6-ENG-201') as any;
    expect(task.status).toBe('Verified Complete');
  });
});
