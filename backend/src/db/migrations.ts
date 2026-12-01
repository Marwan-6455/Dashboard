import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_SQL } from './schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function runMigrations(db: DatabaseSync, targetVersion?: number): void {
  // 1. Ensure migrations tracking table exists
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const stmt = db.prepare('SELECT name FROM _migrations WHERE name = ?');

  // Ensure workspace_id and avatar_url exist on users
  try {
    db.exec('ALTER TABLE users ADD COLUMN workspace_id TEXT;');
  } catch {}
  try {
    db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT;');
  } catch {}

  // Migration 001
  const m1 = stmt.get('001_initial_schema');
  if (!m1) {
    db.exec(SCHEMA_SQL);
    db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run('001_initial_schema', new Date().toISOString());
  }

  // Migration 002: Multi-user workspaces, invitations, notifications, task effort
  const m2 = stmt.get('002_multi_user_workspaces_notifications');
  if (!m2) {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS workspaces (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          slug TEXT UNIQUE NOT NULL,
          owner_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS workspace_members (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK(role IN ('owner', 'admin', 'developer', 'reviewer')),
          joined_at TEXT NOT NULL,
          UNIQUE(workspace_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS workspace_invitations (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          email TEXT NOT NULL,
          invitation_token TEXT UNIQUE NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('admin', 'developer', 'reviewer')),
          status TEXT NOT NULL CHECK(status IN ('pending', 'accepted', 'revoked', 'expired')),
          invited_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS notifications (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          title TEXT NOT NULL,
          message TEXT NOT NULL,
          related_task_id TEXT,
          is_read INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
      `);

      // Add columns if not already present
      const addColumn = (table: string, colDef: string) => {
        try {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
        } catch {
          // Column already exists
        }
      };

      addColumn('users', 'avatar_url TEXT');
      addColumn('users', 'workspace_id TEXT');
      addColumn('tasks', 'workspace_id TEXT');
      addColumn('tasks', "category TEXT DEFAULT 'Gameplay'");
      addColumn('tasks', 'estimated_effort TEXT');
      addColumn('tasks', 'actual_effort TEXT');
      addColumn('tasks', 'tags_json TEXT');
      addColumn('tasks', 'last_edited_by TEXT');
      addColumn('projects', 'workspace_id TEXT');

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '002_multi_user_workspaces_notifications',
        new Date().toISOString()
      );
    } catch (err) {
      console.error('Error applying migration 002:', err);
    }
  }

  // Migration 003: Scheduled Reminders
  const m3 = stmt.get('003_discord_bot_operations');
  if (!m3) {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_reminders (
          id TEXT PRIMARY KEY,
          workspace_id TEXT,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          reminder_type TEXT NOT NULL CHECK(reminder_type IN ('deadline_24h', 'deadline_2h', 'deadline_due', 'overdue_daily', 'task_assigned', 'review_pending', 'escalation')),
          scheduled_for TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending', 'sent', 'cancelled', 'failed')) DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL,
          sent_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_rem_due ON scheduled_reminders(status, scheduled_for);
        CREATE INDEX IF NOT EXISTS idx_rem_task ON scheduled_reminders(task_id);
      `);

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '003_discord_bot_operations',
        new Date().toISOString()
      );
    } catch (err) {
      console.error('Error applying migration 003:', err);
    }
  }

  // Migration 004: Six Teams System for Cindermarch Studio
  const m4 = stmt.get('004_six_teams_system');
  if (!m4) {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS teams (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          slug TEXT NOT NULL,
          description TEXT NOT NULL,
          manager_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
          discord_channel_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(workspace_id, slug)
        );

        CREATE TABLE IF NOT EXISTS team_members (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK(role IN ('manager', 'member')) DEFAULT 'member',
          joined_at TEXT NOT NULL,
          UNIQUE(team_id, user_id)
        );

        CREATE INDEX IF NOT EXISTS idx_tm_team ON team_members(team_id);
        CREATE INDEX IF NOT EXISTS idx_tm_user ON team_members(user_id);
      `);

      const addCol = (table: string, colDef: string) => {
        try {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
        } catch {}
      };

      addCol('tasks', 'team_id TEXT REFERENCES teams(id)');
      addCol('discord_guild_configs', 'story_channel_id TEXT');
      addCol('discord_guild_configs', 'coding_channel_id TEXT');
      addCol('discord_guild_configs', 'marketing_channel_id TEXT');
      addCol('discord_guild_configs', 'artists_channel_id TEXT');
      addCol('discord_guild_configs', 'sound_channel_id TEXT');

      const now = new Date().toISOString();
      const sixTeams = [
        {
          id: 'team_story',
          name: 'Story Team',
          slug: 'story',
          description: 'Narrative design, lore, dialogue, world-building, and script writing.'
        },
        {
          id: 'team_coding',
          name: 'Coding Team',
          slug: 'coding',
          description: 'Gameplay systems, AI logic, UI programming, and client gameplay architecture.'
        },
        {
          id: 'team_marketing',
          name: 'Marketing Team',
          slug: 'marketing',
          description: 'Community engagement, social media, trailers, press kits, and promotional campaigns.'
        },
        {
          id: 'team_engine',
          name: 'Engine Team',
          slug: 'engine',
          description: 'Core engine development, rendering pipeline, physics optimization, performance profiling, and toolchain.'
        },
        {
          id: 'team_3d_artists',
          name: '3D Artists',
          slug: '3d-artists',
          description: '3D character modeling, environment art, texturing, rigging, animation, and asset integration.'
        },
        {
          id: 'team_sound',
          name: 'Sound Team',
          slug: 'sound',
          description: 'Original score, sound effects (SFX), foley, voiceover mastering, and audio engine integration.'
        }
      ];

      const wsCheck = db.prepare("SELECT id FROM workspaces WHERE id = 'ws_cindermarch'").get();
      if (wsCheck) {
        const prjCheck = db.prepare("SELECT id FROM projects WHERE id = 'terminal-6'").get();
        const prjId = prjCheck ? 'terminal-6' : null;
        const insertTeam = db.prepare(`
          INSERT OR IGNORE INTO teams (id, workspace_id, name, slug, description, project_id, created_at, updated_at)
          VALUES (?, 'ws_cindermarch', ?, ?, ?, ?, ?, ?)
        `);

        for (const t of sixTeams) {
          insertTeam.run(t.id, t.name, t.slug, t.description, prjId, now, now);
        }
      }

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '004_six_teams_system',
        new Date().toISOString()
      );
    } catch (err) {
      console.error('Error applying migration 004:', err);
    }
  }

  // Migration 005: Persistent Sessions Table
  const m5 = stmt.get('005_persistent_sessions_and_restore');
  if (!m5) {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS user_sessions (
          token TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          csrf_token TEXT,
          created_at TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_token ON user_sessions(token);
        CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id);
      `);

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '005_persistent_sessions_and_restore',
        new Date().toISOString()
      );
    } catch (err) {
      console.error('Error applying migration 005:', err);
    }
  }

  // Migration 006: Deadline Strikes, Workspace-Entry Warnings & Automatic Suspension
  const m6 = stmt.get('006_deadline_strikes_and_suspensions');
  if (!m6) {
    try {
      const addCol = (table: string, colDef: string) => {
        try {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
        } catch {}
      };

      addCol('workspace_members', 'is_suspended INTEGER NOT NULL DEFAULT 0');
      addCol('workspace_members', 'suspended_at TEXT');
      addCol('workspace_members', 'suspension_reason TEXT');
      addCol('workspace_members', 'reinstated_at TEXT');
      addCol('workspace_members', 'reinstated_by TEXT');
      addCol('workspace_members', 'reinstatement_reason TEXT');

      addCol('tasks', 'is_deadline_exempt INTEGER NOT NULL DEFAULT 0');
      addCol('tasks', 'deadline_exemption_reason TEXT');
      addCol('tasks', 'deadline_exempt_approved_by TEXT');
      addCol('tasks', 'extended_deadline TEXT');
      addCol('tasks', 'deadline_extension_reason TEXT');
      addCol('tasks', 'deadline_extension_approved_by TEXT');
      addCol('tasks', 'reassignment_required INTEGER NOT NULL DEFAULT 0');
      addCol('tasks', 'reassignment_reason TEXT');

      db.exec(`
        CREATE TABLE IF NOT EXISTS strikes (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          applicable_deadline TEXT NOT NULL,
          detected_at TEXT NOT NULL,
          reason TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('active', 'disputed', 'reversed', 'excused')) DEFAULT 'active',
          evidence_references TEXT,
          notification_history_json TEXT,
          appeal_reason TEXT,
          appealed_at TEXT,
          appeal_outcome TEXT,
          reviewed_by TEXT REFERENCES users(id),
          reviewed_at TEXT,
          reversed_by TEXT REFERENCES users(id),
          reversed_at TEXT,
          reversal_reason TEXT,
          policy_snapshot_json TEXT NOT NULL,
          idempotency_key TEXT UNIQUE NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_strikes_ws_user ON strikes(workspace_id, user_id, status);
        CREATE INDEX IF NOT EXISTS idx_strikes_task ON strikes(task_id);
        CREATE INDEX IF NOT EXISTS idx_strikes_idempotency ON strikes(idempotency_key);

        CREATE TABLE IF NOT EXISTS workspace_entry_events (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL,
          active_strike_count INTEGER NOT NULL,
          warning_level TEXT NOT NULL,
          discord_dm_status TEXT NOT NULL CHECK(discord_dm_status IN ('delivered', 'failed', 'skipped', 'not_linked')),
          discord_error TEXT,
          discord_message_id TEXT,
          entered_at TEXT NOT NULL,
          UNIQUE(workspace_id, user_id, session_id)
        );

        CREATE INDEX IF NOT EXISTS idx_wee_ws_user ON workspace_entry_events(workspace_id, user_id);
        CREATE INDEX IF NOT EXISTS idx_wee_session ON workspace_entry_events(session_id);

        CREATE TABLE IF NOT EXISTS strike_threshold_notifications (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          threshold_level INTEGER NOT NULL,
          strike_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          status TEXT NOT NULL,
          error TEXT,
          notified_at TEXT NOT NULL,
          UNIQUE(workspace_id, user_id, threshold_level, strike_id, channel)
        );

        CREATE INDEX IF NOT EXISTS idx_stn_user ON strike_threshold_notifications(workspace_id, user_id, threshold_level);

        CREATE TABLE IF NOT EXISTS workspace_suspensions (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          strike_count_at_suspension INTEGER NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('active', 'reinstated')) DEFAULT 'active',
          reason TEXT NOT NULL,
          suspended_at TEXT NOT NULL,
          reinstated_at TEXT,
          reinstated_by TEXT REFERENCES users(id),
          reinstatement_reason TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_ws_user ON workspace_suspensions(workspace_id, user_id);
      `);

      // Seed default strike policy into settings
      const now = new Date().toISOString();
      const defaultPolicy = {
        strike_threshold: 5,
        grace_period_hours: 24,
        timezone: 'Africa/Cairo',
        manager_escalation_enabled: true,
        discord_dm_enabled: true,
        allow_member_disputes: true,
        reinstatement_requires_admin: true,
        warning_templates: {
          first_warning: 'DEADLINE WARNING — You currently have 1 of 5 strikes. A task deadline was missed. Review the task and keep future deadlines on track.',
          second_warning: 'DEADLINE WARNING — You currently have 2 of 5 strikes. Ensure outstanding deadlines are managed promptly.',
          escalation: 'DEADLINE ALERT — You currently have 3 of 5 strikes. Repeated missed deadlines may lead to workspace suspension. Please review your outstanding tasks and upcoming deadlines.',
          final_warning: 'FINAL WARNING — You currently have 4 of 5 strikes. One additional qualifying missed deadline will trigger workspace suspension under the current policy. Review your deadlines immediately.',
          suspended: 'WORKSPACE SUSPENDED — Your account has reached the five-strike threshold. Workspace access is suspended. Contact the Workspace Owner/Admin to request a review.'
        }
      };

      db.prepare(`
        INSERT OR IGNORE INTO settings (key, value_json, updated_at)
        VALUES ('strike_policy', ?, ?)
      `).run(JSON.stringify(defaultPolicy), now);

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '006_deadline_strikes_and_suspensions',
        new Date().toISOString()
      );
    } catch (err) {
      console.error('Error applying migration 006:', err);
    }
  }

  // Migration 007: Studio Operating System Expansion
  const m7 = stmt.get('007_studio_operating_system_expansion');
  if (!m7) {
    try {
      const addCol = (table: string, colDef: string) => {
        try {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
        } catch {}
      };

      addCol('projects', "status TEXT DEFAULT 'active'");
      addCol('projects', 'owner_id TEXT REFERENCES users(id)');
      addCol('projects', "unity_version TEXT DEFAULT '6000.0.25f1'");
      addCol('projects', 'target_platforms_json TEXT');
      addCol('tasks', 'sprint_id TEXT');
      addCol('tasks', 'related_bug_id TEXT');

      db.exec(`
        -- Milestones table
        CREATE TABLE IF NOT EXISTS milestones (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT,
          target_date TEXT NOT NULL,
          owner_id TEXT REFERENCES users(id),
          status TEXT NOT NULL CHECK(status IN ('Planned', 'In Progress', 'Completed', 'Delayed', 'Blocked')) DEFAULT 'Planned',
          dependencies_json TEXT,
          completion_requirements TEXT,
          completed_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_milestones_proj ON milestones(project_id);

        -- Sprints table
        CREATE TABLE IF NOT EXISTS sprints (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          team_id TEXT REFERENCES teams(id),
          name TEXT NOT NULL,
          goal TEXT NOT NULL,
          start_date TEXT NOT NULL,
          end_date TEXT NOT NULL,
          capacity_hours REAL DEFAULT 0,
          status TEXT NOT NULL CHECK(status IN ('Planned', 'Active', 'Completed', 'Closed')) DEFAULT 'Planned',
          retrospective_notes TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sprints_proj ON sprints(project_id);

        -- Bugs & QA Lab table
        CREATE TABLE IF NOT EXISTS bugs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          severity TEXT NOT NULL CHECK(severity IN ('Critical', 'Major', 'Minor', 'Trivial')) DEFAULT 'Major',
          priority TEXT NOT NULL CHECK(priority IN ('P0', 'P1', 'P2')) DEFAULT 'P1',
          reporter_id TEXT NOT NULL REFERENCES users(id),
          assigned_to TEXT REFERENCES users(id),
          assigned_team_id TEXT REFERENCES teams(id),
          affected_build TEXT,
          affected_platform TEXT DEFAULT 'PC/Steam',
          steps_to_reproduce TEXT,
          expected_behavior TEXT,
          actual_behavior TEXT,
          related_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          changeset_ref TEXT,
          status TEXT NOT NULL CHECK(status IN ('Reported', 'Confirmed', 'In Progress', 'Fixed', 'Verified', 'Rejected', 'Duplicate', 'Blocked', 'Reopened')) DEFAULT 'Reported',
          resolution TEXT,
          verified_by TEXT REFERENCES users(id),
          verified_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bugs_proj ON bugs(project_id);
        CREATE INDEX IF NOT EXISTS idx_bugs_status ON bugs(status);
        CREATE INDEX IF NOT EXISTS idx_bugs_severity ON bugs(severity);

        -- Assets Vault table
        CREATE TABLE IF NOT EXISTS assets (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          team_id TEXT REFERENCES teams(id),
          name TEXT NOT NULL,
          category TEXT NOT NULL CHECK(category IN ('3d_model', 'material', 'animation', 'concept_art', 'audio', 'music', 'sfx', 'narrative_doc', 'marketing_graphic', 'video', 'tech_doc')),
          description TEXT,
          owner_id TEXT NOT NULL REFERENCES users(id),
          version TEXT NOT NULL DEFAULT 'v1.0',
          status TEXT NOT NULL CHECK(status IN ('Proposed', 'In Progress', 'Ready for Review', 'Changes Requested', 'Approved', 'Integrated', 'Archived')) DEFAULT 'Proposed',
          pipeline_stage TEXT,
          tags_json TEXT,
          preview_url TEXT,
          file_path TEXT,
          file_size INTEGER DEFAULT 0,
          technical_meta_json TEXT,
          linked_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_assets_proj ON assets(project_id);
        CREATE INDEX IF NOT EXISTS idx_assets_team ON assets(team_id);
        CREATE INDEX IF NOT EXISTS idx_assets_cat ON assets(category);

        -- Story Bible Entries table
        CREATE TABLE IF NOT EXISTS story_bible_entries (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          category TEXT NOT NULL CHECK(category IN ('character', 'location', 'faction', 'lore', 'timeline', 'dialogue', 'quest_beat')),
          title TEXT NOT NULL,
          summary TEXT NOT NULL,
          body TEXT NOT NULL,
          tags_json TEXT,
          status TEXT NOT NULL CHECK(status IN ('Draft', 'In Review', 'Canon Approved', 'Archived')) DEFAULT 'Draft',
          author_id TEXT NOT NULL REFERENCES users(id),
          approved_by TEXT REFERENCES users(id),
          related_entries_json TEXT,
          version TEXT DEFAULT '1.0',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_story_proj ON story_bible_entries(project_id);
        CREATE INDEX IF NOT EXISTS idx_story_cat ON story_bible_entries(category);

        -- Studio Wiki & Documents table
        CREATE TABLE IF NOT EXISTS documents (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
          team_id TEXT REFERENCES teams(id),
          category TEXT NOT NULL CHECK(category IN ('tech_doc', 'architecture', 'design', 'art_guide', 'audio_guide', 'meeting_notes', 'onboarding', 'release_process', 'retrospective')),
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          author_id TEXT NOT NULL REFERENCES users(id),
          last_edited_by TEXT REFERENCES users(id),
          tags_json TEXT,
          is_pinned INTEGER NOT NULL DEFAULT 0,
          version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_docs_ws ON documents(workspace_id);
        CREATE INDEX IF NOT EXISTS idx_docs_proj ON documents(project_id);

        -- Decisions Log (Architecture Decision Records - ADR)
        CREATE TABLE IF NOT EXISTS decisions (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          scope TEXT NOT NULL,
          context TEXT NOT NULL,
          options_considered TEXT NOT NULL,
          chosen_approach TEXT NOT NULL,
          reasoning TEXT NOT NULL,
          author_id TEXT NOT NULL REFERENCES users(id),
          status TEXT NOT NULL CHECK(status IN ('Proposed', 'Accepted', 'Superseded', 'Deprecated')) DEFAULT 'Proposed',
          approver_id TEXT REFERENCES users(id),
          superseded_by_id TEXT REFERENCES decisions(id),
          related_tasks_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_decisions_proj ON decisions(project_id);

        -- Daily Standups table
        CREATE TABLE IF NOT EXISTS standups (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          completed_yesterday TEXT NOT NULL,
          planned_today TEXT NOT NULL,
          blockers TEXT,
          help_needed TEXT,
          date TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_standups_team ON standups(team_id, date);

        -- Meetings table
        CREATE TABLE IF NOT EXISTS meetings (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          project_id TEXT REFERENCES projects(id),
          team_id TEXT REFERENCES teams(id),
          title TEXT NOT NULL,
          date TEXT NOT NULL,
          participants_json TEXT NOT NULL,
          agenda TEXT NOT NULL,
          notes TEXT NOT NULL,
          action_items_json TEXT,
          decisions TEXT,
          created_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL
        );

        -- Retrospectives table
        CREATE TABLE IF NOT EXISTS retrospectives (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          project_id TEXT REFERENCES projects(id),
          team_id TEXT REFERENCES teams(id),
          title TEXT NOT NULL,
          period TEXT NOT NULL,
          what_went_well TEXT NOT NULL,
          what_caused_problems TEXT NOT NULL,
          what_should_change TEXT NOT NULL,
          action_items_json TEXT,
          facilitator_id TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL
        );

        -- Builds table
        CREATE TABLE IF NOT EXISTS builds (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          build_number TEXT NOT NULL,
          version TEXT NOT NULL,
          branch TEXT NOT NULL DEFAULT 'main',
          changeset_id TEXT REFERENCES uvcs_changesets(id),
          build_target TEXT NOT NULL CHECK(build_target IN ('Windows', 'Linux', 'macOS', 'PS5', 'Xbox', 'Switch')) DEFAULT 'Windows',
          unity_version TEXT NOT NULL DEFAULT '6000.0.25f1',
          status TEXT NOT NULL CHECK(status IN ('Queued', 'Running', 'Succeeded', 'Failed', 'Canceled')) DEFAULT 'Queued',
          test_report_id TEXT REFERENCES test_reports(id),
          artifacts_json TEXT,
          known_issues TEXT,
          release_approved INTEGER NOT NULL DEFAULT 0,
          release_approved_by TEXT REFERENCES users(id),
          changelog TEXT,
          release_owner_id TEXT REFERENCES users(id),
          created_at TEXT NOT NULL,
          completed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_builds_proj ON builds(project_id);

        -- Releases table
        CREATE TABLE IF NOT EXISTS releases (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          version TEXT NOT NULL,
          build_id TEXT REFERENCES builds(id),
          status TEXT NOT NULL CHECK(status IN ('Draft', 'Readiness Review', 'Approved', 'Released', 'Canceled')) DEFAULT 'Draft',
          checklist_json TEXT,
          target_date TEXT,
          released_at TEXT,
          notes TEXT,
          created_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL
        );

        -- Marketing Items table
        CREATE TABLE IF NOT EXISTS marketing_items (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          campaign TEXT NOT NULL,
          channel TEXT NOT NULL CHECK(channel IN ('Twitter/X', 'Discord', 'YouTube', 'Steam', 'Press', 'Reddit', 'TikTok')),
          title TEXT NOT NULL,
          copy TEXT NOT NULL,
          creative_asset_ids_json TEXT,
          scheduled_date TEXT,
          status TEXT NOT NULL CHECK(status IN ('Idea', 'Draft', 'Review', 'Approved', 'Scheduled', 'Published')) DEFAULT 'Idea',
          owner_id TEXT NOT NULL REFERENCES users(id),
          external_url TEXT,
          deliverables TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_mkt_proj ON marketing_items(project_id);

        -- AI Conversations & Auditing
        CREATE TABLE IF NOT EXISTS ai_conversations (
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
        CREATE INDEX IF NOT EXISTS idx_ai_user ON ai_conversations(user_id);
      `);

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '007_studio_operating_system_expansion',
        new Date().toISOString()
      );
    } catch (err) {
      console.error('Error applying migration 007:', err);
    }
  }

  // 008: Safe retirement of AI Assistant feature (retains historical records non-destructively)
  const migration008 = db.prepare('SELECT id FROM _migrations WHERE name = ?').get('008_retire_ai_assistant');
  if (!migration008) {
    try {
      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '008_retire_ai_assistant',
        new Date().toISOString()
      );
      console.log('Migration 008 (retire_ai_assistant) recorded successfully.');
    } catch (err) {
      console.error('Error applying migration 008:', err);
    }
  }

  // Migration 009: Safe non-destructive archive of Blue Note Lounge & Activation of Eclipsed (2D Metroidvania)
  const m9 = stmt.get('009_replace_blue_note_with_eclipsed');
  if (!m9) {
    try {
      // 1. Create project_archives table
      db.exec(`
        CREATE TABLE IF NOT EXISTS project_archives (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          project_name TEXT NOT NULL,
          archived_at TEXT NOT NULL,
          records_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_pa_project ON project_archives(project_id);
      `);

      // 2. Safe preservation: extract and archive all Blue Note Lounge historical records
      const bnlProject = db.prepare("SELECT * FROM projects WHERE id = 'blue-note-lounge'").get();
      if (bnlProject) {
        const milestones = db.prepare("SELECT * FROM milestones WHERE project_id = 'blue-note-lounge'").all();
        const sprints = db.prepare("SELECT * FROM sprints WHERE project_id = 'blue-note-lounge'").all();
        const bugs = db.prepare("SELECT * FROM bugs WHERE project_id = 'blue-note-lounge'").all();
        const documents = db.prepare("SELECT * FROM documents WHERE project_id = 'blue-note-lounge'").all();
        const decisions = db.prepare("SELECT * FROM decisions WHERE project_id = 'blue-note-lounge'").all();
        const storyEntries = db.prepare("SELECT * FROM story_bible_entries WHERE project_id = 'blue-note-lounge'").all();
        const assets = db.prepare("SELECT * FROM assets WHERE project_id = 'blue-note-lounge'").all();
        const aiConvs = db.prepare("SELECT * FROM ai_conversations WHERE project_id = 'blue-note-lounge'").all();

        const archivePayload = {
          archivedAt: new Date().toISOString(),
          project: bnlProject,
          milestones,
          sprints,
          bugs,
          documents,
          decisions,
          storyBibleEntries: storyEntries,
          assets,
          aiConversations: aiConvs
        };

        const archiveId = `arc_bnl_${Date.now()}`;
        db.prepare(`
          INSERT INTO project_archives (id, project_id, project_name, archived_at, records_json)
          VALUES (?, 'blue-note-lounge', 'Blue Note Lounge', ?, ?)
        `).run(archiveId, new Date().toISOString(), JSON.stringify(archivePayload));

        // Persist to filesystem as reliable offline JSON archive
        try {
          const archivesDir = path.resolve(__dirname, '../../data/archives');
          if (!fs.existsSync(archivesDir)) {
            fs.mkdirSync(archivesDir, { recursive: true });
          }
          fs.writeFileSync(
            path.join(archivesDir, 'blue_note_lounge_archive.json'),
            JSON.stringify(archivePayload, null, 2),
            'utf8'
          );
        } catch (fsErr) {
          console.warn('Could not write archive JSON to filesystem:', fsErr);
        }

        // 3. Mark blue-note-lounge as archived so it is safely kept for historical integrity
        // but no longer appears in active project queries or project switchers
        db.prepare("UPDATE projects SET status = 'archived' WHERE id = 'blue-note-lounge'").run();
      }

      // 4. Insert or update the real Eclipsed project record safely handling test in-memory foreign keys
      const now = new Date().toISOString();
      let wsId: string | null = null;
      let ownerId: string | null = null;
      try {
        const wsCheck = db.prepare("SELECT id FROM workspaces WHERE id = 'ws_cindermarch'").get();
        if (wsCheck) wsId = 'ws_cindermarch';
      } catch {}
      try {
        const userCheck = db.prepare("SELECT id FROM users WHERE id = 'usr_lead'").get();
        if (userCheck) ownerId = 'usr_lead';
      } catch {}

      db.prepare(`
        INSERT INTO projects (
          id, workspace_id, name, description, repository_id, status, owner_id, unity_version, target_platforms_json, created_at
        ) VALUES (
          'eclipsed',
          ?,
          'Eclipsed',
          'Atmospheric 2D metroidvania game developed by Cindermarch Studio. Fluid movement, tight combat, exploration, and upgrade progression. Engine: Unity 6000.0.25f1',
          'Eclipsed-Main@cindermarch',
          'active',
          ?,
          '6000.0.25f1',
          ?,
          ?
        )
        ON CONFLICT(id) DO UPDATE SET
          name = 'Eclipsed',
          description = 'Atmospheric 2D metroidvania game developed by Cindermarch Studio. Fluid movement, tight combat, exploration, and upgrade progression. Engine: Unity 6000.0.25f1',
          repository_id = 'Eclipsed-Main@cindermarch',
          status = 'active',
          unity_version = '6000.0.25f1',
          target_platforms_json = ?
      `).run(
        wsId,
        ownerId,
        JSON.stringify(['PC/Steam', 'Nintendo Switch']),
        now,
        JSON.stringify(['PC/Steam', 'Nintendo Switch'])
      );

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '009_replace_blue_note_with_eclipsed',
        new Date().toISOString()
      );
      console.log('Migration 009 (replace_blue_note_with_eclipsed) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 009:', err);
    }
  }

  // Migration 010: Three Super Admins & Complete Website Administration
  const m10 = stmt.get('010_three_super_admins_and_studio_administration');
  if (!m10) {
    try {
      console.log('[Migration 010] Upgrading access control: 3 Super Admins & Studio Administration...');

      // 1. Ensure columns exist on workspaces
      try {
        db.exec('ALTER TABLE workspaces ADD COLUMN primary_owner_id TEXT;');
      } catch {}
      try {
        db.exec('ALTER TABLE workspaces ADD COLUMN super_admin_limit INTEGER NOT NULL DEFAULT 2;');
      } catch {}

      // 2. Ensure status column exists on workspace_members
      try {
        db.exec("ALTER TABLE workspace_members ADD COLUMN status TEXT NOT NULL DEFAULT 'active';");
      } catch {}

      // 3. Ensure team_id column exists on workspace_invitations
      try {
        db.exec('ALTER TABLE workspace_invitations ADD COLUMN team_id TEXT;');
      } catch {}

      // 4. Create admin_audit_log table if not exists
      db.exec(`
        CREATE TABLE IF NOT EXISTS admin_audit_log (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          actor_name TEXT NOT NULL,
          action TEXT NOT NULL,
          target_type TEXT NOT NULL,
          target_id TEXT,
          target_name TEXT,
          details_json TEXT,
          reason TEXT,
          ip_address TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_audit_ws ON admin_audit_log(workspace_id);
        CREATE INDEX IF NOT EXISTS idx_audit_created ON admin_audit_log(created_at);
      `);

      // 5. Establish KNG_MG as the designated Primary Owner of Cindermarch Studio
      const primaryOwnerId = 'usr_1792096581289_bdaea15a';
      const now = new Date().toISOString();

      try {
        const ownerExists = db.prepare('SELECT id FROM users WHERE id = ?').get(primaryOwnerId);
        if (ownerExists) {
          db.prepare(`
            UPDATE workspaces
            SET owner_id = ?, primary_owner_id = ?, super_admin_limit = 2, updated_at = ?
            WHERE id = 'ws_cindermarch'
          `).run(primaryOwnerId, primaryOwnerId, now);

          // Ensure KNG_MG has role 'owner' in workspace_members
          db.prepare(`
            INSERT INTO workspace_members (id, workspace_id, user_id, role, status, joined_at)
            VALUES ('wm_kng_mg_cindermarch', 'ws_cindermarch', ?, 'owner', 'active', ?)
            ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = 'owner', status = 'active'
          `).run(primaryOwnerId, now);

          // Ensure KNG_MG roles JSON has 'owner', 'admin'
          const kngUser = db.prepare('SELECT roles FROM users WHERE id = ?').get(primaryOwnerId) as any;
          if (kngUser) {
            let currentRoles: string[] = [];
            try {
              currentRoles = JSON.parse(kngUser.roles || '[]');
            } catch {}
            if (!currentRoles.includes('owner')) currentRoles.unshift('owner');
            if (!currentRoles.includes('admin')) currentRoles.push('admin');
            db.prepare('UPDATE users SET roles = ?, updated_at = ? WHERE id = ?').run(
              JSON.stringify(currentRoles),
              now,
              primaryOwnerId
            );
          }

          // Record initial audit log entry
          db.prepare(`
            INSERT INTO admin_audit_log (id, workspace_id, actor_id, actor_name, action, target_type, target_id, target_name, details_json, reason, created_at)
            VALUES (?, 'ws_cindermarch', ?, 'KNG_MG', 'primary_owner_established', 'user', ?, 'KNG_MG', ?, 'Established designated Primary Owner and upgraded Studio Administration governance.', ?)
          `).run(
            'audit_init_owner',
            primaryOwnerId,
            primaryOwnerId,
            JSON.stringify({ account: 'KNG_MG', role: 'owner', superAdminSlots: 2 }),
            now
          );
        }
      } catch (ownerErr) {
        console.warn('Note setting primary owner during migration:', ownerErr);
      }

      // 6. Create Database Triggers enforcing that at most 3 accounts (1 Primary Owner + 2 Super Admins) can hold Super Admin/Owner access
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_enforce_super_admin_limit_insert
        BEFORE INSERT ON workspace_members
        FOR EACH ROW
        WHEN NEW.role IN ('owner', 'super_admin') AND NEW.workspace_id = 'ws_cindermarch'
        BEGIN
          SELECT CASE
            WHEN (
              SELECT COUNT(*) FROM workspace_members
              WHERE workspace_id = NEW.workspace_id
                AND role IN ('owner', 'super_admin')
                AND user_id != NEW.user_id
            ) >= 3
            THEN RAISE(ABORT, 'Access control limit reached: Exactly three accounts may hold Super Admin or Owner privileges in Cindermarch Studio.')
          END;
        END;

        CREATE TRIGGER IF NOT EXISTS trg_enforce_super_admin_limit_update
        BEFORE UPDATE OF role ON workspace_members
        FOR EACH ROW
        WHEN NEW.role IN ('owner', 'super_admin') AND NEW.workspace_id = 'ws_cindermarch'
        BEGIN
          SELECT CASE
            WHEN (
              SELECT COUNT(*) FROM workspace_members
              WHERE workspace_id = NEW.workspace_id
                AND role IN ('owner', 'super_admin')
                AND user_id != NEW.user_id
            ) >= 3
            THEN RAISE(ABORT, 'Access control limit reached: Exactly three accounts may hold Super Admin or Owner privileges in Cindermarch Studio.')
          END;
        END;
      `);

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '010_three_super_admins_and_studio_administration',
        now
      );
      console.log('Migration 010 (three_super_admins_and_studio_administration) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 010:', err);
    }
  }

  // Migration 011: Repair Role Permission Database Check Constraints and Support Canonical Roles
  const m11 = stmt.get('011_repair_role_permission_check_constraints_and_canonical_roles');
  if (!m11) {
    try {
      console.log('[Migration 011] Recreating workspace_members and workspace_invitations with canonical roles check constraint...');

      // Step 1: Temporarily disable foreign keys for table recreation
      db.exec('PRAGMA foreign_keys = OFF;');

      // Step 2: Drop existing triggers on workspace_members
      db.exec(`
        DROP TRIGGER IF EXISTS trg_enforce_super_admin_limit_insert;
        DROP TRIGGER IF EXISTS trg_enforce_super_admin_limit_update;
      `);

      // Inspect existing columns on workspace_members for dynamic copy
      const wmCols = (db.prepare('PRAGMA table_info(workspace_members)').all() as any[]).map((c) => c.name);
      const hasCol = (col: string) => wmCols.includes(col);

      const selectStatus = hasCol('status') ? 'status' : "'active' as status";
      const selectIsSuspended = hasCol('is_suspended') ? 'is_suspended' : '0 as is_suspended';
      const selectSuspendedAt = hasCol('suspended_at') ? 'suspended_at' : 'NULL as suspended_at';
      const selectSuspensionReason = hasCol('suspension_reason') ? 'suspension_reason' : 'NULL as suspension_reason';
      const selectReinstatedAt = hasCol('reinstated_at') ? 'reinstated_at' : 'NULL as reinstated_at';
      const selectReinstatedBy = hasCol('reinstated_by') ? 'reinstated_by' : 'NULL as reinstated_by';
      const selectReinstatementReason = hasCol('reinstatement_reason') ? 'reinstatement_reason' : 'NULL as reinstatement_reason';

      // Step 3: Create workspace_members_new with canonical roles check constraint
      db.exec(`
        DROP TABLE IF EXISTS workspace_members_new;
        DROP TABLE IF EXISTS workspace_invitations_new;
        CREATE TABLE workspace_members_new (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK(role IN ('owner', 'super_admin', 'admin', 'team_manager', 'team_member', 'developer', 'reviewer')),
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'pending_approval', 'suspended', 'rejected')),
          joined_at TEXT NOT NULL,
          is_suspended INTEGER NOT NULL DEFAULT 0,
          suspended_at TEXT,
          suspension_reason TEXT,
          reinstated_at TEXT,
          reinstated_by TEXT REFERENCES users(id),
          reinstatement_reason TEXT,
          UNIQUE(workspace_id, user_id)
        );

        INSERT INTO workspace_members_new (
          id, workspace_id, user_id, role, status, joined_at,
          is_suspended, suspended_at, suspension_reason, reinstated_at, reinstated_by, reinstatement_reason
        )
        SELECT
          id, workspace_id, user_id, role, ${selectStatus}, joined_at,
          ${selectIsSuspended}, ${selectSuspendedAt}, ${selectSuspensionReason}, ${selectReinstatedAt}, ${selectReinstatedBy}, ${selectReinstatementReason}
        FROM workspace_members;

        DROP TRIGGER IF EXISTS trg_restrict_developer_task_creation;
        DROP TRIGGER IF EXISTS trg_restrict_developer_task_updates;

        DROP TABLE workspace_members;
        ALTER TABLE workspace_members_new RENAME TO workspace_members;

        CREATE INDEX IF NOT EXISTS idx_wm_ws ON workspace_members(workspace_id);
        CREATE INDEX IF NOT EXISTS idx_wm_user ON workspace_members(user_id);

        CREATE TRIGGER IF NOT EXISTS trg_restrict_developer_task_creation
        BEFORE INSERT ON tasks
        FOR EACH ROW
        WHEN (
          NEW.creator_id IS NOT NULL AND
          EXISTS (
            SELECT 1 FROM workspace_members wm 
            WHERE wm.user_id = NEW.creator_id 
              AND (NEW.workspace_id IS NULL OR wm.workspace_id = NEW.workspace_id)
              AND wm.role IN ('developer', 'reviewer', 'team_member', 'designer', 'qa')
              AND NOT EXISTS (
                SELECT 1 FROM workspace_members wm2 
                WHERE wm2.user_id = NEW.creator_id 
                  AND (NEW.workspace_id IS NULL OR wm2.workspace_id = NEW.workspace_id)
                  AND wm2.role IN ('owner', 'super_admin', 'admin', 'team_manager')
              )
          )
        )
        BEGIN
          SELECT RAISE(ABORT, 'Access denied: Developers are not permitted to create tasks.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_restrict_developer_task_updates
        BEFORE UPDATE ON tasks
        FOR EACH ROW
        WHEN (
          NEW.last_edited_by IS NOT NULL AND
          (
            NEW.title != OLD.title OR 
            NEW.description != OLD.description OR 
            NEW.priority != OLD.priority OR 
            NEW.deadline IS NOT OLD.deadline OR 
            NEW.owner_id IS NOT OLD.owner_id OR 
            NEW.team_id IS NOT OLD.team_id OR 
            NEW.project_id != OLD.project_id
          ) AND
          EXISTS (
            SELECT 1 FROM workspace_members wm 
            WHERE wm.user_id = NEW.last_edited_by 
              AND (NEW.workspace_id IS NULL OR wm.workspace_id = NEW.workspace_id)
              AND wm.role IN ('developer', 'reviewer', 'team_member', 'designer', 'qa')
              AND NOT EXISTS (
                SELECT 1 FROM workspace_members wm2 
                WHERE wm2.user_id = NEW.last_edited_by 
                  AND (NEW.workspace_id IS NULL OR wm2.workspace_id = NEW.workspace_id)
                  AND wm2.role IN ('owner', 'super_admin', 'admin', 'team_manager')
              )
          )
        )
        BEGIN
          SELECT RAISE(ABORT, 'Access denied: Developers are not permitted to edit task definitions, priority, deadlines, or assignments.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_enforce_super_admin_limit_insert
        BEFORE INSERT ON workspace_members
        FOR EACH ROW
        WHEN NEW.role IN ('owner', 'super_admin') AND NEW.workspace_id = 'ws_cindermarch'
        BEGIN
          SELECT CASE
            WHEN (
              SELECT COUNT(*) FROM workspace_members
              WHERE workspace_id = NEW.workspace_id
                AND role IN ('owner', 'super_admin')
                AND user_id != NEW.user_id
            ) >= 3
            THEN RAISE(ABORT, 'Access control limit reached: Exactly three accounts may hold Super Admin or Owner privileges in Cindermarch Studio.')
          END;
        END;

        CREATE TRIGGER IF NOT EXISTS trg_enforce_super_admin_limit_update
        BEFORE UPDATE OF role ON workspace_members
        FOR EACH ROW
        WHEN NEW.role IN ('owner', 'super_admin') AND NEW.workspace_id = 'ws_cindermarch'
        BEGIN
          SELECT CASE
            WHEN (
              SELECT COUNT(*) FROM workspace_members
              WHERE workspace_id = NEW.workspace_id
                AND role IN ('owner', 'super_admin')
                AND user_id != NEW.user_id
            ) >= 3
            THEN RAISE(ABORT, 'Access control limit reached: Exactly three accounts may hold Super Admin or Owner privileges in Cindermarch Studio.')
          END;
        END;
      `);

      // Step 4: Recreate workspace_invitations with canonical roles check constraint
      const wiCols = (db.prepare('PRAGMA table_info(workspace_invitations)').all() as any[]).map((c) => c.name);
      const selectTeamId = wiCols.includes('team_id') ? 'team_id' : 'NULL as team_id';

      db.exec(`
        CREATE TABLE workspace_invitations_new (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          email TEXT NOT NULL,
          invitation_token TEXT UNIQUE NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('owner', 'super_admin', 'admin', 'team_manager', 'team_member', 'developer', 'reviewer')),
          status TEXT NOT NULL CHECK(status IN ('pending', 'accepted', 'revoked', 'expired')),
          invited_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          team_id TEXT
        );

        INSERT INTO workspace_invitations_new (
          id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at, team_id
        )
        SELECT
          id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at, ${selectTeamId}
        FROM workspace_invitations;

        DROP TABLE workspace_invitations;
        ALTER TABLE workspace_invitations_new RENAME TO workspace_invitations;

        CREATE INDEX IF NOT EXISTS idx_wi_token ON workspace_invitations(invitation_token);
      `);

      // Step 5: Restore foreign keys & verify database integrity
      db.exec('PRAGMA foreign_keys = ON;');
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations && fkViolations.length > 0) {
        console.error('Foreign key integrity violation detected after migration 011:', fkViolations);
        throw new Error('Foreign key integrity violation during migration 011');
      }

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '011_repair_role_permission_check_constraints_and_canonical_roles',
        new Date().toISOString()
      );
      console.log('Migration 011 (repair_role_permission_check_constraints_and_canonical_roles) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 011:', err);
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Migration 012: Enforce Task Creation and Task Definition Protection Triggers
  // ---------------------------------------------------------------------------
  const m12 = stmt.get('012_restrict_developer_task_management_triggers');
  if (!m12) {
    try {
      console.log('[Migration 012] Enforcing task management authorization triggers on tasks table...');

      db.exec(`
        -- Trigger 1: Restrict direct developer task creation
        CREATE TRIGGER IF NOT EXISTS trg_restrict_developer_task_creation
        BEFORE INSERT ON tasks
        FOR EACH ROW
        WHEN (
          NEW.creator_id IS NOT NULL AND
          EXISTS (
            SELECT 1 FROM workspace_members wm 
            WHERE wm.user_id = NEW.creator_id 
              AND (NEW.workspace_id IS NULL OR wm.workspace_id = NEW.workspace_id)
              AND wm.role IN ('developer', 'reviewer', 'team_member')
              AND NOT EXISTS (
                SELECT 1 FROM workspace_members wm2 
                WHERE wm2.user_id = NEW.creator_id 
                  AND (NEW.workspace_id IS NULL OR wm2.workspace_id = NEW.workspace_id)
                  AND wm2.role IN ('owner', 'super_admin', 'admin', 'team_manager')
              )
          )
        )
        BEGIN
          SELECT RAISE(ABORT, 'Access denied: Developers are not permitted to create tasks.');
        END;

        -- Trigger 2: Restrict direct developer task definition edits
        CREATE TRIGGER IF NOT EXISTS trg_restrict_developer_task_updates
        BEFORE UPDATE ON tasks
        FOR EACH ROW
        WHEN (
          NEW.last_edited_by IS NOT NULL AND
          (
            NEW.title != OLD.title OR 
            NEW.description != OLD.description OR 
            NEW.priority != OLD.priority OR 
            NEW.deadline IS NOT OLD.deadline OR 
            NEW.owner_id IS NOT OLD.owner_id OR 
            NEW.team_id IS NOT OLD.team_id OR 
            NEW.project_id != OLD.project_id
          ) AND
          EXISTS (
            SELECT 1 FROM workspace_members wm 
            WHERE wm.user_id = NEW.last_edited_by 
              AND (NEW.workspace_id IS NULL OR wm.workspace_id = NEW.workspace_id)
              AND wm.role IN ('developer', 'reviewer', 'team_member')
              AND NOT EXISTS (
                SELECT 1 FROM workspace_members wm2 
                WHERE wm2.user_id = NEW.last_edited_by 
                  AND (NEW.workspace_id IS NULL OR wm2.workspace_id = NEW.workspace_id)
                  AND wm2.role IN ('owner', 'super_admin', 'admin', 'team_manager')
              )
          )
        )
        BEGIN
          SELECT RAISE(ABORT, 'Access denied: Developers are not permitted to edit task definitions, priority, deadlines, or assignments.');
        END;
      `);

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '012_restrict_developer_task_management_triggers',
        new Date().toISOString()
      );
      console.log('Migration 012 (restrict_developer_task_management_triggers) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 012:', err);
      throw err;
    }
  }

  // Migration 013: Remove Discord Integration and Tables
  const m13 = stmt.get('013_remove_discord_remove_tables');
  if (!m13) {
    try {
      console.log('[Migration 013] Dropping Discord tables and cleaning up columns...');
      db.exec('PRAGMA foreign_keys = OFF;');

      db.exec(`
        DROP TABLE IF EXISTS discord_event_outbox;
        DROP TABLE IF EXISTS discord_link_requests;
        DROP TABLE IF EXISTS discord_account_links;
        DROP TABLE IF EXISTS discord_guild_configs;
      `);

      // Recreate scheduled_reminders without discord columns if it exists
      const srInfo = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='scheduled_reminders'").get();
      if (srInfo) {
        db.exec(`
          CREATE TABLE scheduled_reminders_clean (
            id TEXT PRIMARY KEY,
            workspace_id TEXT,
            task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            reminder_type TEXT NOT NULL CHECK(reminder_type IN ('deadline_24h', 'deadline_2h', 'deadline_due', 'overdue_daily', 'task_assigned', 'review_pending', 'escalation')),
            scheduled_for TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('pending', 'sent', 'cancelled', 'failed')) DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            created_at TEXT NOT NULL,
            sent_at TEXT
          );

          INSERT INTO scheduled_reminders_clean (id, workspace_id, task_id, reminder_type, scheduled_for, status, attempts, last_error, created_at, sent_at)
          SELECT id, workspace_id, task_id, reminder_type, scheduled_for, status, attempts, last_error, created_at, sent_at
          FROM scheduled_reminders;

          DROP TABLE scheduled_reminders;
          ALTER TABLE scheduled_reminders_clean RENAME TO scheduled_reminders;

          CREATE INDEX IF NOT EXISTS idx_rem_due ON scheduled_reminders(status, scheduled_for);
          CREATE INDEX IF NOT EXISTS idx_rem_task ON scheduled_reminders(task_id);
        `);
      }

      // Recreate workspace_entry_events with notification_status if table exists
      const weeInfo = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_entry_events'").get();
      if (weeInfo) {
        const weeCols = (db.prepare('PRAGMA table_info(workspace_entry_events)').all() as any[]).map(c => c.name);
        const hasNotifStatus = weeCols.includes('notification_status');
        const notifColExpr = hasNotifStatus ? 'notification_status' : "CASE WHEN discord_dm_status = 'delivered' THEN 'delivered' ELSE 'skipped' END AS notification_status";

        db.exec(`
          CREATE TABLE workspace_entry_events_clean (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            session_id TEXT NOT NULL,
            active_strike_count INTEGER NOT NULL,
            warning_level TEXT NOT NULL,
            notification_status TEXT NOT NULL DEFAULT 'delivered' CHECK(notification_status IN ('delivered', 'skipped')),
            entered_at TEXT NOT NULL,
            UNIQUE(workspace_id, user_id, session_id)
          );

          INSERT INTO workspace_entry_events_clean (id, workspace_id, user_id, session_id, active_strike_count, warning_level, notification_status, entered_at)
          SELECT id, workspace_id, user_id, session_id, active_strike_count, warning_level, ${notifColExpr}, entered_at
          FROM workspace_entry_events;

          DROP TABLE workspace_entry_events;
          ALTER TABLE workspace_entry_events_clean RENAME TO workspace_entry_events;

          CREATE INDEX IF NOT EXISTS idx_wee_ws_user ON workspace_entry_events(workspace_id, user_id);
          CREATE INDEX IF NOT EXISTS idx_wee_session ON workspace_entry_events(session_id);
        `);
      }

      db.exec('PRAGMA foreign_keys = ON;');

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '013_remove_discord_remove_tables',
        new Date().toISOString()
      );
      console.log('Migration 013 (remove_discord_remove_tables) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 013:', err);
      throw err;
    }
  }

  // Migration 014: Drop retired AI conversation storage
  const m14 = stmt.get('014_drop_ai_conversations');
  if (!m14) {
    try {
      console.log('[Migration 014] Dropping retired AI conversations table...');
      db.exec(`
        DROP INDEX IF EXISTS idx_ai_user;
        DROP TABLE IF EXISTS ai_conversations;
      `);

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '014_drop_ai_conversations',
        new Date().toISOString()
      );
      console.log('Migration 014 (drop_ai_conversations) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 014:', err);
      throw err;
    }
  }

  // Migration 015: Drop password-session storage (Cloudflare Access JWT auth)
  const m15 = stmt.get('015_drop_user_sessions');
  if (!m15) {
    try {
      console.log('[Migration 015] Dropping retired password session table...');
      db.exec(`
        DROP INDEX IF EXISTS idx_sessions_token;
        DROP INDEX IF EXISTS idx_sessions_user;
        DROP TABLE IF EXISTS user_sessions;
      `);

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '015_drop_user_sessions',
        new Date().toISOString()
      );
      console.log('Migration 015 (drop_user_sessions) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 015:', err);
      throw err;
    }
  }

  // Migration 016: Enforce case-insensitive unique email index on users
  const m16 = stmt.get('016_unique_lower_email');
  if (!m16) {
    try {
      console.log('[Migration 016] Enforcing case-insensitive unique email index on users...');
      const duplicates = db.prepare(`
        SELECT LOWER(email) AS normalized_email, COUNT(*) AS cnt
        FROM users
        WHERE email IS NOT NULL AND TRIM(email) != ''
        GROUP BY LOWER(email)
        HAVING cnt > 1
      `).all() as Array<{ normalized_email: string; cnt: number }>;

      if (duplicates.length > 0) {
        const list = duplicates.map((d) => `${d.normalized_email} (${d.cnt}x)`).join(', ');
        throw new Error(
          `Cannot create unique email index: duplicate case-insensitive emails found in users: ${list}`
        );
      }

      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users(LOWER(email));');

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '016_unique_lower_email',
        new Date().toISOString()
      );
      console.log('Migration 016 (unique_lower_email) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 016:', err);
      throw err;
    }
  }

  if (targetVersion !== undefined && targetVersion < 17) {
    return;
  }

  // Migration 017: Add designer and qa to workspace_members and workspace_invitations role CHECK constraints
  const m17 = stmt.get('017_add_designer_qa_roles');
  if (!m17) {
    let inTx = false;
    try {
      console.log('[Migration 017] Adding designer and qa to role CHECK constraints...');
      db.exec('PRAGMA foreign_keys = OFF;');
      db.exec('BEGIN IMMEDIATE;');
      inTx = true;

      db.exec(`
        DROP TABLE IF EXISTS workspace_members_new;
        DROP TABLE IF EXISTS workspace_invitations_new;
        CREATE TABLE workspace_members_new (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK(role IN ('owner', 'super_admin', 'admin', 'team_manager', 'team_member', 'developer', 'reviewer', 'designer', 'qa')),
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'pending_approval', 'suspended', 'rejected')),
          joined_at TEXT NOT NULL,
          is_suspended INTEGER NOT NULL DEFAULT 0,
          suspended_at TEXT,
          suspension_reason TEXT,
          reinstated_at TEXT,
          reinstated_by TEXT REFERENCES users(id),
          reinstatement_reason TEXT,
          UNIQUE(workspace_id, user_id)
        );

        INSERT INTO workspace_members_new (
          id, workspace_id, user_id, role, status, joined_at,
          is_suspended, suspended_at, suspension_reason, reinstated_at, reinstated_by, reinstatement_reason
        )
        SELECT
          id, workspace_id, user_id, role, status, joined_at,
          is_suspended, suspended_at, suspension_reason, reinstated_at, reinstated_by, reinstatement_reason
        FROM workspace_members;

        DROP TRIGGER IF EXISTS trg_restrict_developer_task_creation;
        DROP TRIGGER IF EXISTS trg_restrict_developer_task_updates;

        DROP TABLE workspace_members;
        ALTER TABLE workspace_members_new RENAME TO workspace_members;

        CREATE INDEX IF NOT EXISTS idx_wm_ws ON workspace_members(workspace_id);
        CREATE INDEX IF NOT EXISTS idx_wm_user ON workspace_members(user_id);

        CREATE TRIGGER IF NOT EXISTS trg_restrict_developer_task_creation
        BEFORE INSERT ON tasks
        FOR EACH ROW
        WHEN (
          NEW.creator_id IS NOT NULL AND
          EXISTS (
            SELECT 1 FROM workspace_members wm 
            WHERE wm.user_id = NEW.creator_id 
              AND (NEW.workspace_id IS NULL OR wm.workspace_id = NEW.workspace_id)
              AND wm.role IN ('developer', 'reviewer', 'team_member', 'designer', 'qa')
              AND NOT EXISTS (
                SELECT 1 FROM workspace_members wm2 
                WHERE wm2.user_id = NEW.creator_id 
                  AND (NEW.workspace_id IS NULL OR wm2.workspace_id = NEW.workspace_id)
                  AND wm2.role IN ('owner', 'super_admin', 'admin', 'team_manager')
              )
          )
        )
        BEGIN
          SELECT RAISE(ABORT, 'Access denied: Developers are not permitted to create tasks.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_restrict_developer_task_updates
        BEFORE UPDATE ON tasks
        FOR EACH ROW
        WHEN (
          NEW.last_edited_by IS NOT NULL AND
          (
            NEW.title != OLD.title OR 
            NEW.description != OLD.description OR 
            NEW.priority != OLD.priority OR 
            NEW.deadline IS NOT OLD.deadline OR 
            NEW.owner_id IS NOT OLD.owner_id OR 
            NEW.team_id IS NOT OLD.team_id OR 
            NEW.project_id != OLD.project_id
          ) AND
          EXISTS (
            SELECT 1 FROM workspace_members wm 
            WHERE wm.user_id = NEW.last_edited_by 
              AND (NEW.workspace_id IS NULL OR wm.workspace_id = NEW.workspace_id)
              AND wm.role IN ('developer', 'reviewer', 'team_member', 'designer', 'qa')
              AND NOT EXISTS (
                SELECT 1 FROM workspace_members wm2 
                WHERE wm2.user_id = NEW.last_edited_by 
                  AND (NEW.workspace_id IS NULL OR wm2.workspace_id = NEW.workspace_id)
                  AND wm2.role IN ('owner', 'super_admin', 'admin', 'team_manager')
              )
          )
        )
        BEGIN
          SELECT RAISE(ABORT, 'Access denied: Developers are not permitted to edit task definitions, priority, deadlines, or assignments.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_enforce_super_admin_limit_insert
        BEFORE INSERT ON workspace_members
        FOR EACH ROW
        WHEN NEW.role IN ('owner', 'super_admin') AND NEW.workspace_id = 'ws_cindermarch'
        BEGIN
          SELECT CASE
            WHEN (
              SELECT COUNT(*) FROM workspace_members
              WHERE workspace_id = NEW.workspace_id
                AND role IN ('owner', 'super_admin')
                AND user_id != NEW.user_id
            ) >= 3
            THEN RAISE(ABORT, 'Access control limit reached: Exactly three accounts may hold Super Admin or Owner privileges in Cindermarch Studio.')
          END;
        END;

        CREATE TRIGGER IF NOT EXISTS trg_enforce_super_admin_limit_update
        BEFORE UPDATE OF role ON workspace_members
        FOR EACH ROW
        WHEN NEW.role IN ('owner', 'super_admin') AND NEW.workspace_id = 'ws_cindermarch'
        BEGIN
          SELECT CASE
            WHEN (
              SELECT COUNT(*) FROM workspace_members
              WHERE workspace_id = NEW.workspace_id
                AND role IN ('owner', 'super_admin')
                AND user_id != NEW.user_id
            ) >= 3
            THEN RAISE(ABORT, 'Access control limit reached: Exactly three accounts may hold Super Admin or Owner privileges in Cindermarch Studio.')
          END;
        END;

        CREATE TABLE workspace_invitations_new (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          email TEXT NOT NULL,
          invitation_token TEXT UNIQUE NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('owner', 'super_admin', 'admin', 'team_manager', 'team_member', 'developer', 'reviewer', 'designer', 'qa')),
          status TEXT NOT NULL CHECK(status IN ('pending', 'accepted', 'revoked', 'expired')),
          invited_by TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          team_id TEXT
        );

        INSERT INTO workspace_invitations_new (
          id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at, team_id
        )
        SELECT
          id, workspace_id, email, invitation_token, role, status, invited_by, created_at, expires_at, team_id
        FROM workspace_invitations;

        DROP TABLE workspace_invitations;
        ALTER TABLE workspace_invitations_new RENAME TO workspace_invitations;

        CREATE INDEX IF NOT EXISTS idx_wi_token ON workspace_invitations(invitation_token);
      `);

      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations && fkViolations.length > 0) {
        throw new Error('Foreign key integrity violation during migration 017');
      }

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '017_add_designer_qa_roles',
        new Date().toISOString()
      );
      db.exec('COMMIT;');
      inTx = false;
      console.log('Migration 017 (add_designer_qa_roles) applied successfully.');
    } catch (err) {
      if (inTx) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // ignore if no transaction is active
        }
      }
      console.error('Error applying migration 017:', err);
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  // Migration 018: Idempotent reminder notifications
  // Ties reminder-generated notifications to their originating scheduled
  // reminder so delivery can be retried without creating duplicates. The
  // column is nullable, so existing non-reminder notifications stay valid.
  const m18 = stmt.get('018_reminder_notification_idempotency');
  if (!m18) {
    try {
      console.log('[Migration 018] Adding source_reminder_id to notifications...');

      try {
        db.exec('ALTER TABLE notifications ADD COLUMN source_reminder_id TEXT;');
      } catch {
        // Column already exists (e.g. created by the initial schema)
      }

      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_source_reminder
          ON notifications(source_reminder_id) WHERE source_reminder_id IS NOT NULL;
      `);

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '018_reminder_notification_idempotency',
        new Date().toISOString()
      );
      console.log('Migration 018 (reminder_notification_idempotency) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 018:', err);
      throw err;
    }
  }

  // Migration 019: Task assignment requests with priority
  const m19 = stmt.get('019_task_requests_priority');
  if (!m19) {
    try {
      console.log('[Migration 019] Creating task_requests with priority...');

      db.exec(`
        CREATE TABLE IF NOT EXISTS task_requests (
          id TEXT PRIMARY KEY,
          workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
          project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
          team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
          requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          reason TEXT,
          priority TEXT NOT NULL DEFAULT 'P2' CHECK(priority IN ('P0', 'P1', 'P2')),
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_task_requests_ws ON task_requests(workspace_id, status);
        CREATE INDEX IF NOT EXISTS idx_task_requests_requester ON task_requests(requester_id);
      `);

      // Add the column safely if an earlier install already has the table.
      const cols = db.prepare('PRAGMA table_info(task_requests)').all() as any[];
      if (!cols.some((c) => c.name === 'priority')) {
        db.exec("ALTER TABLE task_requests ADD COLUMN priority TEXT NOT NULL DEFAULT 'P2';");
      }

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '019_task_requests_priority',
        new Date().toISOString()
      );
      console.log('Migration 019 (task_requests_priority) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 019:', err);
      throw err;
    }
  }

  // Migration 020: Enforce the task_requests priority CHECK constraint on
  // installations whose table predates it (including the column-only add in
  // migration 019). Existing rows are preserved; invalid priority values are
  // normalized to the P2 default so the constraint can be applied safely.
  const m20 = stmt.get('020_task_requests_priority_check');
  if (!m20) {
    try {
      const table = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_requests'")
        .get() as { sql: string | null } | undefined;

      if (table) {
        const cols = db.prepare('PRAGMA table_info(task_requests)').all() as any[];
        const hasPriority = cols.some((c) => c.name === 'priority');
        const normalizedSql = (table.sql || '').replace(/\s+/g, ' ');
        const hasCheck =
          /CHECK\s*\(\s*priority\s+IN\s*\(\s*'P0'\s*,\s*'P1'\s*,\s*'P2'\s*\)\s*\)/i.test(
            normalizedSql
          );

        if (!hasPriority || !hasCheck) {
          console.log('[Migration 020] Rebuilding task_requests with priority CHECK...');
          const existingIndexes = db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_requests' AND sql IS NOT NULL")
            .all() as Array<{ sql: string }>;
          db.exec('PRAGMA foreign_keys = OFF;');
          db.exec('BEGIN IMMEDIATE;');
          try {
            db.exec('DROP TABLE IF EXISTS task_requests_new;');
            db.exec(`
              CREATE TABLE task_requests_new (
                id TEXT PRIMARY KEY,
                workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
                project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
                requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                title TEXT NOT NULL,
                description TEXT NOT NULL,
                reason TEXT,
                priority TEXT NOT NULL DEFAULT 'P2' CHECK(priority IN ('P0', 'P1', 'P2')),
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL
              );
            `);

            const prioritySelect = hasPriority
              ? "CASE WHEN priority IN ('P0', 'P1', 'P2') THEN priority ELSE 'P2' END"
              : "'P2'";

            db.exec(`
              INSERT INTO task_requests_new (
                id, workspace_id, project_id, team_id, requester_id,
                title, description, reason, priority, status, created_at
              )
              SELECT
                id, workspace_id, project_id, team_id, requester_id,
                title, description, reason, ${prioritySelect}, status, created_at
              FROM task_requests;
            `);

            db.exec('DROP TABLE task_requests;');
            db.exec('ALTER TABLE task_requests_new RENAME TO task_requests;');

            for (const index of existingIndexes) {
              db.exec(index.sql);
            }
            db.exec(`
              CREATE INDEX IF NOT EXISTS idx_task_requests_ws ON task_requests(workspace_id, status);
              CREATE INDEX IF NOT EXISTS idx_task_requests_requester ON task_requests(requester_id);
            `);

            const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
            if (fkViolations.length > 0) {
              throw new Error('Migration 020 would leave invalid foreign key references');
            }

            db.exec('COMMIT;');
          } catch (err) {
            try {
              db.exec('ROLLBACK;');
            } catch {
              // ignore if no transaction is active
            }
            throw err;
          } finally {
            db.exec('PRAGMA foreign_keys = ON;');
          }
        }
      }

      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        '020_task_requests_priority_check',
        new Date().toISOString()
      );
      console.log('Migration 020 (task_requests_priority_check) applied successfully.');
    } catch (err) {
      console.error('Error applying migration 020:', err);
      throw err;
    }
  }
}


