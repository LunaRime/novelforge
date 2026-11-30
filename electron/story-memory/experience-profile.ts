import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EXPERIENCE_SCHEMA, ExperienceStore } from './experience-store'
import { storyMemoryTransaction } from './schema'

const PROFILE_APPLICATION_ID = 0x4e465045

/** profile 经验只落独立本机库。调用方不能提供 profile 路径或跨项目标识。 */
export function openProfileExperience(home: string, create = false) {
  const directory = join(home, 'memory-profile')
  const file = join(directory, 'profile.db')
  const parent = lstatSync(directory, { throwIfNoEntry: false })
  const current = lstatSync(file, { throwIfNoEntry: false })
  if ((!create && !current) || (parent && !parent.isDirectory()) || (current && !current.isFile())) return null
  mkdirSync(directory, { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=150')
    storyMemoryTransaction(db, () => {
      const applicationId = db.prepare('PRAGMA application_id').get()?.application_id
      const version = db.prepare('PRAGMA user_version').get()?.user_version
      if (applicationId === PROFILE_APPLICATION_ID && version === 1) return
      if (applicationId !== 0 || version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()) {
        throw new Error('Invalid experience profile database')
      }
      db.exec(EXPERIENCE_SCHEMA)
      db.exec(`PRAGMA application_id=${PROFILE_APPLICATION_ID}; PRAGMA user_version=1`)
    })
    return { store: new ExperienceStore(db, 'profile'), close: () => db.close() }
  } catch (error) {
    db.close()
    throw error
  }
}
