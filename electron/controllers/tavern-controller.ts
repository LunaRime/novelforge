import { createHash } from 'node:crypto'
import { nextSeat, presentSeats } from '../../src/shared/tavern'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { isCharacterUid, projectChapterCharacterRules } from '../../src/shared/character-planning'
import { extractVoiceProfileFromNotes } from '../../src/shared/character-voice'
import type { TavernCommand, TavernContext, TavernResult, TavernScope, TavernTransfer } from '../../src/shared/tavern'
import { capturePilotProject, pilotProjectIdentity } from '../agent-context/pilot-project'
import { CharacterRepository } from '../repositories/character-repository'
import { ProjectCoreRepository } from '../repositories/project-core-repository'
import { guardedHandle } from '../security/ipc-guard'
import { assertProjectWriteHasNoLinks } from '../security/project-write-path'
import { captureSqliteMemorySource } from '../services/memory-source-sqlite'
import { captureProjectWriteScope } from '../services/project-write-scope'
import { tavernHistory, transferTavern } from '../services/tavern-transfer'
import { openTavern } from '../services/tavern-ledger'
import { readStoryMemoryContext } from '../story-memory/context'
import { openProjectStoryMemory } from '../story-memory/project'
import { getProjectDataDir } from '../utils/config-utils'

function current(scope: TavernScope) {
  const { projectPath, token } = captureProjectWriteScope()
  if (scope?.projectPath !== projectPath || scope.writeToken !== token) throw new Error('Stale tavern project')
  return projectPath
}

/** 目录和文件名均由主进程决定。未开桌时只列出角色，不预建空库或作品身份。 */
function withLedger<T>(scope: TavernScope, mode: 'read' | 'write' | 'create', run: (ledger: ReturnType<typeof openTavern>) => T): T | null {
  const root = current(scope)
  const file = join(getProjectDataDir(root), 'tavern.db')
  for (const suffix of ['', '-wal', '-shm', '-journal']) assertProjectWriteHasNoLinks(file + suffix, root)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat && mode !== 'create') return null
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid tavern file')
  const projectId = pilotProjectIdentity(capturePilotProject(), stat ? undefined : root)
  if (!projectId) throw new Error('Missing tavern project identity')
  const ledger = openTavern(file, projectId, mode === 'read')
  try { return run(ledger) }
  finally { ledger.close() }
}

const tones = new Set(['冷酷', '温柔', '热血', '冷静', '傲娇', '幽默', '严肃', '悲伤', '中性'])

async function seatContext(scope: TavernScope, uid: string, chapter: number, seats?: string[]): Promise<TavernContext> {
  const root = current(scope)
  if (!isCharacterUid(uid) || !Number.isSafeInteger(chapter) || chapter < 1) throw new Error('Invalid tavern seat')
  const card = CharacterRepository.getByUid(uid)
  if (!card) throw new Error('Missing tavern character')
  const { name } = card
  // 声音档案可能包含未来章节的原句和人名，只取分析器的固定语气标签。
  const voice = extractVoiceProfileFromNotes(card.notes ?? '', name)
  const tone = Array.isArray(voice?.tone) ? voice.tone.filter(label => tones.has(label)).slice(0, 5) : []
  const plan = ProjectCoreRepository.getCharacterPlanning()
  const rules = plan && projectChapterCharacterRules(plan, [name], [card])
  const source = captureSqliteMemorySource()
  const identity = source?.scope()
  let evidence = ''
  if (source && identity) {
    const repo = openProjectStoryMemory(root, identity.projectId)
    try {
      if (repo?.isEnabled() && repo.resolveCharacter(identity.storyBranchId, name) === uid) {
        evidence = await readStoryMemoryContext(repo, source, chapter - 1, { ...scope, characterName: name, povEntityId: uid })
      }
    } finally { repo?.close() }
  }
  current(scope)
  const cast = seats?.flatMap(id => {
    const member = CharacterRepository.getByUid(id)
    return member ? [{ uid: id, name: member.name }] : []
  })
  const input = { name, tone, rules, evidence, cast }
  const sourceHash = createHash('sha256').update(JSON.stringify([uid, chapter, identity, input])).digest('hex')
  return { ...input, uid, sourceHash }
}

export async function commitTavern(scope: TavernScope, cmd: TavernCommand): Promise<TavernResult> {
  const generate = cmd.type === 'retry' || (cmd.type === 'send' && cmd.modelId !== null)
  let context: TavernContext | undefined
  if (cmd.type === 'create') {
    const guests = cmd.setup.guests ?? []
    current(scope)
    if (!Array.isArray(guests) || guests.length > 2 || !guests.every(uid => isCharacterUid(uid) && CharacterRepository.getByUid(uid))) {
      throw new Error('Unknown tavern guest')
    }
    context = await seatContext(scope, cmd.setup.characterUid, cmd.setup.chapter)
  } else if (generate || cmd.type === 'answer') {
    const table = withLedger(scope, 'read', ledger => ledger.read(cmd.id))
    if (!table || table.revision !== cmd.revision) throw new Error('Unknown tavern revision')
    // 回执和重试只能使用已经落盘的席位，不能由渲染端改派收件人。
    const uid = cmd.type === 'send' ? nextSeat(table, cmd) : table.turns.at(-1)?.responder
    if (!uid) throw new Error('Missing tavern responder')
    context = await seatContext(scope, uid, table.chapter, presentSeats(table))
  }
  // 不跨 await 持有写事务。重取连接令牌并在事务里校验回合版本、任务和证据散列。
  const table = withLedger(scope, cmd.type === 'create' ? 'create' : 'write', ledger => ledger.commit(cmd, context))
  if (!table) throw new Error('Missing tavern ledger')
  return generate ? { table, context } : { table }
}

export function registerTavernController() {
  guardedHandle('tavern:list', (_event, scope: TavernScope) => {
    const tables = withLedger(scope, 'read', ledger => ledger.list()) ?? []
    const characters = CharacterRepository.getAll().flatMap(({ uid, name }) => isCharacterUid(uid) ? [{ uid, name }] : [])
    return { characters, tables }
  })
  guardedHandle('tavern:read', (_event, scope: TavernScope, id: string) => {
    const table = withLedger(scope, 'read', ledger => ledger.read(id))
    if (!table) throw new Error('Missing tavern ledger')
    return table
  })
  guardedHandle('tavern:history', (_event, scope: TavernScope, id: string) =>
    withLedger(scope, 'read', ledger => tavernHistory(ledger.read(id).id)) ?? [])
  guardedHandle('tavern:transfer', (_event, scope: TavernScope, input: TavernTransfer) =>
    withLedger(scope, 'read', ledger => transferTavern(ledger.read(input.tableId), input)))
  guardedHandle('tavern:commit', (_event, scope: TavernScope, cmd: TavernCommand) => commitTavern(scope, cmd))
}
