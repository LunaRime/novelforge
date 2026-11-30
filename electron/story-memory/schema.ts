import type { DatabaseSync } from 'node:sqlite'
import { WORKSET_SCHEMA_V1 } from './worksets'
import { HIERARCHY_SCHEMA_V1 } from './hierarchy'
import { EXPERIENCE_SCHEMA } from './experience-store'

const APPLICATION_ID = 0x4e464d45
export const STORY_MEMORY_SCHEMA_VERSION = 4

export function storyMemoryTransaction<T>(db: DatabaseSync, apply: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = apply()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* SQLite 可能已自行回滚，保留原错误。 */ }
    throw error
  }
}

/** 使用独立哨兵与版本号，验证库身份后再执行迁移。 */
export function migrateStoryMemory(db: DatabaseSync, projectId: string): void {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 150')
  storyMemoryTransaction(db, () => {
    const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
    const { application_id: applicationId } = db.prepare('PRAGMA application_id').get() as { application_id: number }
    const empty = !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()
    if ((!empty || applicationId || version) && applicationId !== APPLICATION_ID) throw new Error('Invalid story memory database')
    if (version < 0 || version > STORY_MEMORY_SCHEMA_VERSION) throw new Error('Unsupported story memory schema')
    if (version === 0) {
      db.exec(SCHEMA_V1)
      db.prepare('INSERT INTO memory_meta(project_id) VALUES (?)').run(projectId)
      db.exec('PRAGMA application_id = 1313230149; PRAGMA user_version = 1')
    }
    const meta = db.prepare('SELECT project_id FROM memory_meta').get()
    if (meta?.project_id !== projectId) throw new Error('Wrong story memory project')
    if (version < 2) {
      db.exec(`ALTER TABLE memory_meta ADD COLUMN enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1));
        ALTER TABLE memory_meta ADD COLUMN scan_cursor INTEGER;
        CREATE INDEX memory_jobs_running ON memory_jobs(lease_until_ms) WHERE status='running';`)
      db.exec(WORKSET_SCHEMA_V1)
      db.exec('PRAGMA user_version = 2')
    }
    if (version < 3) {
      db.exec(HIERARCHY_SCHEMA_V1)
      db.exec('PRAGMA user_version = 3')
    }
    if (version < 4) {
      db.exec(EXPERIENCE_SCHEMA)
      db.exec('PRAGMA user_version = 4')
    }
  })
}

const SCHEMA_V1 = `
  CREATE TABLE memory_meta(project_id TEXT PRIMARY KEY NOT NULL) STRICT;
  CREATE TABLE source_revisions (
    branch_id TEXT NOT NULL, source_id TEXT NOT NULL, revision_id TEXT NOT NULL, source_seq INTEGER NOT NULL,
    story_seq INTEGER NOT NULL, content_hash TEXT NOT NULL, committed_at_ms INTEGER NOT NULL, volume_id TEXT,
    PRIMARY KEY(branch_id, source_id, revision_id), UNIQUE(branch_id, source_seq)
  ) STRICT;
  CREATE TABLE source_heads (
    branch_id TEXT NOT NULL, source_id TEXT NOT NULL, revision_id TEXT, source_seq INTEGER NOT NULL,
    PRIMARY KEY(branch_id, source_id),
    FOREIGN KEY(branch_id, source_id, revision_id) REFERENCES source_revisions(branch_id, source_id, revision_id)
  ) STRICT;
  CREATE TABLE source_commit_receipts (
    branch_id TEXT NOT NULL, event_id TEXT NOT NULL, source_seq INTEGER NOT NULL, payload TEXT NOT NULL, job_id TEXT,
    PRIMARY KEY(branch_id, event_id), UNIQUE(branch_id, source_seq)
  ) STRICT;
  CREATE INDEX source_commit_job ON source_commit_receipts(job_id) WHERE job_id IS NOT NULL;
  CREATE TABLE entities (
    branch_id TEXT NOT NULL, entity_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
    PRIMARY KEY(branch_id, entity_id)
  ) STRICT;
  CREATE TABLE entity_aliases (
    branch_id TEXT NOT NULL, entity_id TEXT NOT NULL, alias TEXT NOT NULL,
    PRIMARY KEY(branch_id, entity_id, alias),
    FOREIGN KEY(branch_id, entity_id) REFERENCES entities(branch_id, entity_id)
  ) STRICT;
  CREATE INDEX entity_alias_name ON entity_aliases(branch_id, alias);
  CREATE TABLE memory_items (
    memory_id TEXT PRIMARY KEY NOT NULL, branch_id TEXT NOT NULL, fact_key TEXT NOT NULL, kind TEXT NOT NULL,
    entity_id TEXT, pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)), created_at_ms INTEGER NOT NULL,
    FOREIGN KEY(branch_id, entity_id) REFERENCES entities(branch_id, entity_id)
  ) STRICT;
  CREATE INDEX memory_items_fact ON memory_items(branch_id, fact_key);
  CREATE TABLE memory_versions (
    version_id TEXT PRIMARY KEY NOT NULL, memory_id TEXT NOT NULL REFERENCES memory_items(memory_id),
    predecessor_id TEXT REFERENCES memory_versions(version_id), branch_id TEXT NOT NULL, source_id TEXT, revision_id TEXT,
    value_text TEXT NOT NULL, authority TEXT NOT NULL CHECK(authority IN ('machine','confirmed','manual')),
    status TEXT NOT NULL CHECK(status IN ('candidate','active','stale','disputed','superseded','rejected')),
    extractor_version TEXT, created_at_ms INTEGER NOT NULL,
    FOREIGN KEY(branch_id, source_id, revision_id) REFERENCES source_revisions(branch_id, source_id, revision_id)
  ) STRICT;
  CREATE INDEX memory_versions_source ON memory_versions(branch_id, source_id, revision_id);
  CREATE INDEX memory_versions_status ON memory_versions(branch_id, status, version_id);
  CREATE TABLE memory_evidence (
    version_id TEXT PRIMARY KEY NOT NULL REFERENCES memory_versions(version_id), quote TEXT NOT NULL,
    quote_hash TEXT NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE memory_validity (
    version_id TEXT PRIMARY KEY NOT NULL REFERENCES memory_versions(version_id), story_from_seq INTEGER NOT NULL,
    story_to_seq INTEGER, revealed_at_seq INTEGER, pov_entity_id TEXT
  ) STRICT;
  CREATE TABLE memory_dependencies (
    child_version_id TEXT NOT NULL REFERENCES memory_versions(version_id), parent_version_id TEXT NOT NULL REFERENCES memory_versions(version_id),
    PRIMARY KEY(child_version_id, parent_version_id)
  ) STRICT;
  CREATE INDEX memory_dependencies_parent ON memory_dependencies(parent_version_id, child_version_id);
  CREATE TABLE memory_conflicts (
    candidate_id TEXT NOT NULL REFERENCES memory_versions(version_id), current_id TEXT NOT NULL REFERENCES memory_versions(version_id),
    resolution TEXT, resolved_at_ms INTEGER, PRIMARY KEY(candidate_id, current_id)
  ) STRICT;
  CREATE TABLE memory_jobs (
    job_id TEXT PRIMARY KEY NOT NULL, branch_id TEXT NOT NULL, source_id TEXT NOT NULL, revision_id TEXT NOT NULL,
    extractor_version TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','running','committed','failed','obsolete')),
    attempts INTEGER NOT NULL DEFAULT 0, next_run_at_ms INTEGER NOT NULL, lease_until_ms INTEGER, lease_token TEXT, error_code TEXT,
    UNIQUE(branch_id, source_id, revision_id, extractor_version),
    FOREIGN KEY(branch_id, source_id, revision_id) REFERENCES source_revisions(branch_id, source_id, revision_id)
  ) STRICT;
  CREATE INDEX memory_jobs_due ON memory_jobs(branch_id, status, next_run_at_ms, job_id);
  CREATE TABLE memory_legacy_candidates (
    candidate_id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, content_hash TEXT NOT NULL,
    content TEXT NOT NULL, imported_at_ms INTEGER NOT NULL, UNIQUE(name, content_hash)
  ) STRICT;
`
