import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isCharacterUid } from '../../src/shared/character-planning'
import { nextSeat, presentSeats } from '../../src/shared/tavern'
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
      check((version === 1 || version === 2) && db.prepare('SELECT project FROM owner').get()?.project === projectId)
    }
    // G1 只读打开不触发写入。首次写入将原桌设为根分支，旧对白均为公开。
    if (!readOnly && version !== 2) {
      db.exec(`ALTER TABLE tables ADD COLUMN guests TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE tables ADD COLUMN rootId TEXT;
        ALTER TABLE tables ADD COLUMN parentBranchId TEXT;
        ALTER TABLE tables ADD COLUMN forkEventId TEXT;
        UPDATE tables SET rootId=id;
        CREATE INDEX tavern_root ON tables(rootId);
        ALTER TABLE turns ADD COLUMN responder TEXT;
        ALTER TABLE turns ADD COLUMN privateTo TEXT;
        ALTER TABLE turns ADD COLUMN departing TEXT;
        ALTER TABLE turns ADD COLUMN remaining TEXT NOT NULL DEFAULT '[]';
        UPDATE turns SET responder=(SELECT characterUid FROM tables WHERE tables.id=turns.tableId);
        PRAGMA user_version = 2`)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.close()
    throw error
  }

  function read(id: string): TavernTable {
    const row = db.prepare('SELECT * FROM tables WHERE id = ?').get(field(id, 36))
    check(row)
    const turns = db.prepare('SELECT * FROM turns WHERE tableId = ? ORDER BY seq').all(id).map(turn =>
      ({ ...turn, responder: turn.responder ?? row.characterUid, remaining: JSON.parse(String(turn.remaining ?? '[]')) }) as unknown as TavernTurn)
    const calls = row.rootId ? db.prepare('SELECT sum(calls) AS used FROM tables WHERE rootId=?').get(row.rootId)?.used : row.calls
    return { ...row, calls, guests: JSON.parse(String(row.guests ?? '[]')), storyBranchId: 'main', closed: !!row.closed,
      conversationId: row.conversationId ?? undefined, turns } as unknown as TavernTable
  }

  function apply(cmd: TavernCommand, context?: TavernContext): string {
    const now = Date.now()
    if (cmd.type === 'create') {
      const s = cmd.setup
      const guests = s.guests ?? []
      check(Array.isArray(guests) && guests.length <= 2 && guests.every(isCharacterUid)
        && new Set([s.characterUid, ...guests]).size === guests.length + 1)
      check(context && isCharacterUid(s.characterUid) && Number.isSafeInteger(s.chapter) && s.chapter > 0
        && Number.isSafeInteger(s.budget) && s.budget > 0 && s.budget <= 100)
      const id = randomUUID()
      db.prepare(`INSERT INTO tables (id, characterUid, name, chapter, place, author, goal, conversationId, budget, updated)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, s.characterUid, field(context.name, 128), s.chapter, field(s.place, 160),
        field(s.author, 128), field(s.goal, 500), s.conversationId === undefined ? null : field(s.conversationId, 160), s.budget, now)
      db.prepare('UPDATE tables SET rootId=?, guests=? WHERE id=?').run(id, JSON.stringify(guests), id)
      return id
    }
    const table = read(cmd.id)
    check(table.revision === cmd.revision)
    if (cmd.type === 'fork') {
      const point = table.turns.find(turn => turn.id === cmd.eventId)
      check(point && point.status !== 'pending' && (!cmd.regenerate || point.status === 'answered'))
      const id = randomUUID()
      // 分支复制截止点的完整受众记录，使用新的回合 ID，不能沿用原任务回执。
      db.prepare(`INSERT INTO tables (id,characterUid,name,chapter,place,author,goal,conversationId,budget,updated,guests,rootId,parentBranchId,forkEventId)
        SELECT ?,characterUid,name,chapter,place,author,goal,conversationId,budget,?,guests,rootId,id,? FROM tables WHERE id=?`)
        .run(id, now, point.id, table.id)
      db.prepare(`INSERT INTO turns (tableId,seq,id,kind,text,speaker,status,modelId,sourceHash,reply,responder,privateTo,departing)
        SELECT ?,seq,lower(hex(randomblob(16))),kind,text,speaker,status,modelId,sourceHash,reply,responder,privateTo,departing
        FROM turns WHERE tableId=? AND seq<=?`).run(id, table.id, point.seq)
      if (cmd.regenerate) db.prepare(`UPDATE turns SET status='pending',reply=NULL,sourceHash=NULL,modelId=NULL
        WHERE tableId=? AND seq=?`).run(id, point.seq)
      return id
    }
    check(!table.closed)
    const last = table.turns.at(-1)
    const pending = last?.status === 'pending' ? last : null
    const generate = cmd.type === 'retry' || (cmd.type === 'send' && cmd.modelId !== null)
    let responder = pending?.responder
    if (cmd.type === 'send') {
      responder = nextSeat(table, cmd)
      const remaining = cmd.everyone ? presentSeats(table).slice(1) : []
      check(!pending && ['speech', 'action', 'scene'].includes(cmd.kind) && table.turns.length + remaining.length < 1000)
      check(!generate || table.calls + remaining.length < table.budget)
      db.prepare(`INSERT INTO turns (tableId,seq,id,kind,text,speaker,status,responder,privateTo,remaining) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(cmd.id, table.turns.length + 1, randomUUID(), cmd.kind, field(cmd.text, 2000), table.name, generate ? 'pending' : 'skipped',
          responder, cmd.whisper ? responder : null, JSON.stringify(remaining))
    } else if (cmd.type === 'leave') {
      const seats = presentSeats(table)
      check(!pending && seats.includes(cmd.uid) && seats.length > 1 && table.turns.length < 1000)
      db.prepare(`INSERT INTO turns(tableId,seq,id,kind,text,speaker,status,departing) VALUES (?,?,?,'scene','','','skipped',?)`)
        .run(table.id, table.turns.length + 1, randomUUID(), cmd.uid)
    } else if (cmd.type === 'answer') {
      check(pending && pending.taskId === field(cmd.taskId, 36) && context && pending.sourceHash === context.sourceHash)
      db.prepare("UPDATE turns SET status='answered', reply=? WHERE id=?").run(field(cmd.reply, 12000), pending.id)
      // 回执与下一席占位同事务。重开只重试未完成的席位，不重放作者动作。
      const [next, ...rest] = pending.remaining ?? []
      if (next) {
        check(!pending.privateTo && presentSeats(table).includes(next))
        db.prepare(`INSERT INTO turns(tableId,seq,id,kind,text,speaker,status,responder,remaining)
          VALUES (?,?,?,'speech','','','pending',?,?)`).run(table.id, pending.seq + 1, randomUUID(), next, JSON.stringify(rest))
      }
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
      check(context && (context.uid ?? table.characterUid) === responder && table.calls < table.budget)
      db.prepare('UPDATE turns SET taskId=?,modelId=?,sourceHash=?,speaker=? WHERE tableId=? AND seq=?')
        .run(randomUUID(), field(cmd.modelId, 200), context.sourceHash, context.name, cmd.id,
          cmd.type === 'send' ? table.turns.length + 1 : table.turns.length)
    }
    db.prepare('UPDATE tables SET revision=revision+1, calls=calls+?, closed=?, updated=?, name=? WHERE id=?')
      .run(Number(generate), Number(cmd.type === 'close'), now,
        context && responder === table.characterUid ? context.name : table.name, cmd.id)
    return cmd.id
  }

  return {
    read,
    list(): TavernSummary[] {
      const rows = db.prepare('PRAGMA user_version').get()?.user_version === 1
        ? db.prepare('SELECT id, place, characterUid, name, closed FROM tables ORDER BY updated DESC, rowid DESC')
        : db.prepare('SELECT id, place, characterUid, name, closed, parentBranchId, forkEventId FROM tables ORDER BY updated DESC, rowid DESC')
      return rows.all()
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
