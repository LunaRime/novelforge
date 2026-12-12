import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isCharacterUid } from '../../src/shared/character-planning'
import type { TavernCommand, TavernContext, TavernSummary, TavernTable, TavernTurn } from '../../src/shared/tavern'

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid or stale tavern command')
}

function field(value: unknown, limit: number): string {
  check(typeof value === 'string' && value.trim() && value.length <= limit && !value.includes('\0'))
  return value.trim()
}

/** 独立账本不升级作品库。只有新库可以写入所属作品，旧库缺失身份时拒绝接管。 */
export function openTavern(path: string, projectId: string, readOnly = false) {
  const db = new DatabaseSync(path, { readOnly })
  try {
    db.exec('PRAGMA trusted_schema = OFF')
    db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE')
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if (version === 0 && !readOnly) {
      db.exec(`CREATE TABLE owner(project TEXT PRIMARY KEY) STRICT;
        CREATE TABLE tables(
          id TEXT PRIMARY KEY, characterUid TEXT NOT NULL, name TEXT NOT NULL,
          chapter INTEGER NOT NULL, place TEXT NOT NULL, author TEXT NOT NULL, goal TEXT NOT NULL,
          conversationId TEXT, budget INTEGER NOT NULL, calls INTEGER DEFAULT 0 NOT NULL,
          revision INTEGER DEFAULT 0 NOT NULL, closed INTEGER DEFAULT 0 NOT NULL, updated INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE turns(
          tableId TEXT NOT NULL REFERENCES tables(id), seq INTEGER NOT NULL, id TEXT UNIQUE NOT NULL,
          kind TEXT NOT NULL, text TEXT NOT NULL, speaker TEXT NOT NULL, status TEXT NOT NULL,
          taskId TEXT, modelId TEXT, sourceHash TEXT, reply TEXT, PRIMARY KEY(tableId, seq)
        ) STRICT;`)
      db.prepare('INSERT INTO owner VALUES (?)').run(projectId)
      db.exec('PRAGMA user_version = 1')
    } else {
      check(version === 1 && db.prepare('SELECT project FROM owner').get()?.project === projectId)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.close()
    throw error
  }

  function read(id: string): TavernTable {
    const row = db.prepare('SELECT * FROM tables WHERE id = ?').get(field(id, 36))
    check(row)
    const turns = db.prepare('SELECT * FROM turns WHERE tableId = ? ORDER BY seq').all(id)
    return { ...row, storyBranchId: 'main', closed: !!row.closed, conversationId: row.conversationId ?? undefined,
      turns: turns as unknown as TavernTurn[] } as TavernTable
  }

  function apply(cmd: TavernCommand, context?: TavernContext): string {
    const now = Date.now()
    if (cmd.type === 'create') {
      const s = cmd.setup
      check(context && isCharacterUid(s.characterUid) && Number.isSafeInteger(s.chapter) && s.chapter > 0
        && Number.isSafeInteger(s.budget) && s.budget > 0 && s.budget <= 100)
      const id = randomUUID()
      db.prepare(`INSERT INTO tables (id, characterUid, name, chapter, place, author, goal, conversationId, budget, updated)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, s.characterUid, field(context.name, 128), s.chapter, field(s.place, 160),
        field(s.author, 128), field(s.goal, 500), s.conversationId === undefined ? null : field(s.conversationId, 160), s.budget, now)
      return id
    }
    const table = read(cmd.id)
    check(!table.closed && table.revision === cmd.revision)
    const last = table.turns.at(-1)
    const pending = last?.status === 'pending' ? last : null
    const generate = cmd.type === 'retry' || (cmd.type === 'send' && cmd.modelId !== null)
    if (cmd.type === 'send') {
      check(!pending && ['speech', 'action', 'scene'].includes(cmd.kind) && table.turns.length < 1000)
      db.prepare(`INSERT INTO turns (tableId,seq,id,kind,text,speaker,status) VALUES (?,?,?,?,?,?,?)`)
        .run(cmd.id, table.turns.length + 1, randomUUID(), cmd.kind, field(cmd.text, 2000), table.name, generate ? 'pending' : 'skipped')
    } else if (cmd.type === 'answer') {
      check(pending && pending.taskId === field(cmd.taskId, 36) && context && pending.sourceHash === context.sourceHash)
      db.prepare("UPDATE turns SET status='answered', reply=? WHERE id=?").run(field(cmd.reply, 12000), pending.id)
    } else if (cmd.type === 'skip') {
      check(pending)
      db.prepare("UPDATE turns SET status='skipped' WHERE id=?").run(pending.id)
    } else if (cmd.type === 'close') {
      check(!pending)
    } else {
      check(cmd.type === 'retry' && pending)
    }

    // 重试复用原回合，换任务身份并占用一次预算。旧请求迟到时不能覆盖新回复。
    if (generate) {
      check(context && table.calls < table.budget)
      db.prepare('UPDATE turns SET taskId=?,modelId=?,sourceHash=?,speaker=? WHERE tableId=? AND seq=?')
        .run(randomUUID(), field(cmd.modelId, 200), context.sourceHash, context.name, cmd.id,
          cmd.type === 'send' ? table.turns.length + 1 : table.turns.length)
    }
    db.prepare('UPDATE tables SET revision=revision+1, calls=calls+?, closed=?, updated=?, name=? WHERE id=?')
      .run(Number(generate), Number(cmd.type === 'close'), now, context?.name ?? table.name, cmd.id)
    return cmd.id
  }

  return {
    read,
    list(): TavernSummary[] {
      return db.prepare('SELECT id, place, characterUid, name, closed FROM tables ORDER BY updated DESC, rowid DESC').all()
        .map(row => ({ ...row, closed: !!row.closed }) as unknown as TavernSummary)
    },
    commit(cmd: TavernCommand, context?: TavernContext): TavernTable {
      db.exec('BEGIN IMMEDIATE')
      try {
        const table = read(apply(cmd, context))
        db.exec('COMMIT')
        return table
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    close: () => db.close(),
  }
}
