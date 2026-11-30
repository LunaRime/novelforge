import type { DatabaseSync } from 'node:sqlite'

// 独立会话库使用自己的 application_id 和版本，不占用作品库的 user_version。
const APPLICATION_ID = 0x4e464147
export const CONVERSATION_SCHEMA_VERSION = 5

export function withConversationTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = work()
    db.exec('COMMIT')
    return value
  } catch (error) {
    // SQLite 的部分错误会自行回滚，保留触发失败的原始错误。
    try { db.exec('ROLLBACK') } catch { /* 事务可能已经结束。 */ }
    throw error
  }
}

export function migrateConversationSchema(db: DatabaseSync): void {
  // DatabaseSync 占用主进程线程，锁争用只短暂等待，后续由同一操作号重试。
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 150')
  withConversationTransaction(db, () => {
    const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
    const { application_id: applicationId } = db.prepare('PRAGMA application_id').get() as { application_id: number }
    const empty = !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()

    // 只初始化空库或本模块已标记的库，保留其他 SQLite 文件和未来版本。
    if (applicationId !== APPLICATION_ID && !(applicationId === 0 && version === 0 && empty)) {
      throw new Error('Not a NovelForge conversation database')
    }
    if (version < 0 || version > CONVERSATION_SCHEMA_VERSION) throw new Error('Unsupported conversation schema version')
    // 首建和升级走同一路径。版本声明与所有变更一起提交，失败后保持原版本。
    if (version === 0) db.exec(CONVERSATION_SCHEMA_V1)
    if (version < 2) db.exec(CONVERSATION_SCHEMA_V2)
    if (version < 3) db.exec(CONVERSATION_SCHEMA_V3)
    if (version < 4) db.exec(CONVERSATION_SCHEMA_V4)
    if (version < 5) db.exec(CONVERSATION_SCHEMA_V5)
  })
}

export const CONVERSATION_SCHEMA_V1 = `
  CREATE TABLE conversations (
    conversation_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT,
    revision INTEGER NOT NULL CHECK (revision >= 0)
  ) STRICT;
  CREATE TABLE conversation_branches (
    conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
    branch_id TEXT NOT NULL,
    event_watermark INTEGER NOT NULL CHECK (event_watermark >= 0),
    PRIMARY KEY (conversation_id, branch_id)
  ) STRICT;
  CREATE TABLE conversation_events (
    conversation_id TEXT NOT NULL,
    branch_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq > 0),
    event_id TEXT NOT NULL,
    event_json TEXT NOT NULL,
    event_hash TEXT NOT NULL,
    PRIMARY KEY (conversation_id, branch_id, seq),
    UNIQUE (conversation_id, branch_id, event_id),
    FOREIGN KEY (conversation_id, branch_id) REFERENCES conversation_branches ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE conversation_append_operations (
    conversation_id TEXT NOT NULL,
    branch_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    result_revision INTEGER NOT NULL,
    result_watermark INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, branch_id, operation_id),
    FOREIGN KEY (conversation_id, branch_id) REFERENCES conversation_branches ON DELETE CASCADE
  ) STRICT;
  PRAGMA application_id = ${APPLICATION_ID};
  PRAGMA user_version = 1;
`

export const CONVERSATION_SCHEMA_V2 = `
  CREATE TABLE conversation_checkpoints (
    conversation_id TEXT NOT NULL,
    branch_id TEXT NOT NULL,
    checkpoint_id TEXT NOT NULL,
    intent_json TEXT NOT NULL,
    intent_hash TEXT NOT NULL,
    committed_revision INTEGER CHECK (committed_revision > 0),
    PRIMARY KEY (conversation_id, branch_id, checkpoint_id),
    FOREIGN KEY (conversation_id, branch_id) REFERENCES conversation_branches ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE conversation_active_checkpoints (
    conversation_id TEXT NOT NULL,
    branch_id TEXT NOT NULL,
    checkpoint_id TEXT NOT NULL,
    PRIMARY KEY (conversation_id, branch_id),
    FOREIGN KEY (conversation_id, branch_id, checkpoint_id) REFERENCES conversation_checkpoints ON DELETE CASCADE
  ) STRICT;
  PRAGMA user_version = 2;
`

const CONVERSATION_SCHEMA_V3 = `
  CREATE TABLE legacy_conversation_imports (
    conversation_id TEXT NOT NULL PRIMARY KEY,
    branch_id TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    FOREIGN KEY (conversation_id, branch_id) REFERENCES conversation_branches ON DELETE CASCADE
  ) STRICT;
  PRAGMA user_version = 3;
`

const CONVERSATION_SCHEMA_V4 = `
  CREATE TABLE conversation_pilots (
    conversation_id TEXT PRIMARY KEY NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
    branch_id TEXT NOT NULL,
    archive_ref TEXT NOT NULL,
    originals_ref TEXT,
    title TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
    FOREIGN KEY (conversation_id, branch_id) REFERENCES conversation_branches ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE conversation_pilot_operations (
    conversation_id TEXT NOT NULL REFERENCES conversation_pilots(conversation_id) ON DELETE CASCADE,
    operation_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    result_revision INTEGER NOT NULL,
    result_watermark INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, operation_id)
  ) STRICT;
  CREATE TABLE conversation_experience_outbox (
    conversation_id TEXT NOT NULL REFERENCES conversation_pilots(conversation_id) ON DELETE CASCADE,
    checkpoint_id TEXT NOT NULL,
    project_id TEXT,
    source_revision INTEGER NOT NULL,
    facts_json TEXT NOT NULL,
    PRIMARY KEY (conversation_id, checkpoint_id)
  ) STRICT;
  CREATE TABLE conversation_pilot_tool_refs (
    conversation_id TEXT NOT NULL REFERENCES conversation_pilots(conversation_id) ON DELETE CASCADE,
    source_hash TEXT NOT NULL,
    blob_ref TEXT,
    PRIMARY KEY (conversation_id, source_hash)
  ) STRICT;
  CREATE TABLE conversation_pilot_forks (
    conversation_id TEXT PRIMARY KEY NOT NULL REFERENCES conversation_pilots(conversation_id) ON DELETE CASCADE,
    parent_id TEXT NOT NULL REFERENCES conversation_pilots(conversation_id),
    request_hash TEXT NOT NULL,
    archive_ref TEXT NOT NULL,
    originals_ref TEXT,
    result_revision INTEGER NOT NULL,
    result_watermark INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE conversation_pilot_checkpoints (
    conversation_id TEXT NOT NULL,
    branch_id TEXT NOT NULL,
    checkpoint_id TEXT NOT NULL,
    batch INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, branch_id, checkpoint_id),
    FOREIGN KEY (conversation_id, branch_id, checkpoint_id) REFERENCES conversation_checkpoints ON DELETE CASCADE
  ) STRICT;
  PRAGMA user_version = 4;
`

const CONVERSATION_SCHEMA_V5 = `
  CREATE TABLE IF NOT EXISTS conversation_experience_scans (
    conversation_id TEXT NOT NULL PRIMARY KEY REFERENCES conversation_pilots(conversation_id) ON DELETE CASCADE,
    project_id TEXT,
    source_revision INTEGER NOT NULL CHECK (source_revision >= 0),
    project_pending INTEGER NOT NULL CHECK (project_pending IN (0,1)),
    profile_pending INTEGER NOT NULL CHECK (profile_pending IN (0,1))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS conversation_experience_project
    ON conversation_experience_scans(project_id,conversation_id) WHERE project_pending=1;
  CREATE INDEX IF NOT EXISTS conversation_experience_profile
    ON conversation_experience_scans(conversation_id) WHERE profile_pending=1;
  PRAGMA user_version = 5;
`
