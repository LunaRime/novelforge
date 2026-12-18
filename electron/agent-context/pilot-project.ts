import { PROJECT_DATABASE_FILE } from '../../src/shared/project-paths'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getCurrentProjectPath, getProjectDb } from '../database'
import { assertProjectWriteHasNoLinks } from '../security/project-write-path'
import { getProjectDataDir } from '../utils/config-utils'

export const PILOT_PROJECT_ID_FILE = 'agent-ledger-project-id'
const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function capturePilotProject() {
  return { root: getCurrentProjectPath(), db: getProjectDb() }
}

export function isCurrentPilotProject(project: ReturnType<typeof capturePilotProject>): boolean {
  // 同目录重开也会更换数据库对象，排队期间的旧请求须重新读取账本。
  return project.root === getCurrentProjectPath() && project.db === getProjectDb()
}

function realpath(file: string): string | null {
  try { return fs.realpathSync.native(file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function readIdentity(file: string): string | null {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size !== 36) throw new Error('无效的会话账本作品身份文件')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const value = fs.readFileSync(file, 'utf8')
  if (!PROJECT_ID.test(value)) throw new Error('无效的会话账本作品身份')
  return value
}

/** 旧路径与当前打开的 SQLite 作品一致时，按调用者意图读取或签发持久身份。 */
export function pilotProjectIdentity(
  project: ReturnType<typeof capturePilotProject>, archivedRoot?: string, create = archivedRoot !== undefined,
): string | null {
  if (!project.root || !project.db?.open || project.db.memory || !isCurrentPilotProject(project)) return null
  const root = realpath(project.root)
  if (root === null) return null
  if (archivedRoot !== undefined) {
    const archived = path.isAbsolute(archivedRoot) ? realpath(archivedRoot) : null
    if (archived === null || path.relative(root, archived) !== '') return null
  }
  const directory = getProjectDataDir(root)
  const database = path.join(directory, PROJECT_DATABASE_FILE)
  const openedDatabase = realpath(project.db.name)
  const expectedDatabase = realpath(database)
  if (openedDatabase === null || expectedDatabase === null || path.relative(openedDatabase, expectedDatabase) !== '') return null
  const file = path.join(directory, PILOT_PROJECT_ID_FILE)
  assertProjectWriteHasNoLinks(database, root)
  assertProjectWriteHasNoLinks(file, root)
  const saved = readIdentity(file)
  if (saved !== null || archivedRoot === undefined || !create) return saved

  // 先写完整临时文件，再以排他硬链接发布；失败或竞争不会留下半个 UUID。
  const value = randomUUID()
  const temp = `${file}.${value}.tmp`
  try {
    fs.writeFileSync(temp, value, { flag: 'wx', flush: true })
    try { fs.linkSync(temp, file) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    return readIdentity(file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}
