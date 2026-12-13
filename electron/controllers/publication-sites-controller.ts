import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SiteCommand, SiteResult, SiteScope } from '../../src/shared/publication-sites'
import { capturePilotProject, pilotProjectIdentity } from '../agent-context/pilot-project'
import { PublicationRepository } from '../repositories/publication-repository'
import { guardedHandle } from '../security/ipc-guard'
import { assertProjectWriteHasNoLinks } from '../security/project-write-path'
import { captureProjectWriteScope } from '../services/project-write-scope'
import { digest, interval, openSites, type SiteState } from '../services/publication-ledger'
import { readSite, SiteFailure } from '../services/publication-network'
import { getProjectDataDir } from '../utils/config-utils'

type Ledger = ReturnType<typeof openSites>
type Preview = NonNullable<Awaited<ReturnType<typeof readSite>>>
const refreshing = new Set<string>()
const previews = new Map<string, { token: string; expires: number; data: Preview }>()

export function currentSiteProject(scope: SiteScope) {
  const { projectPath, token } = captureProjectWriteScope()
  if (scope?.projectPath !== projectPath || scope.writeToken !== token) throw new Error('stale-site-project')
  return projectPath
}

/** 无订阅时后台轮询不创建目录或身份。网络等待期间不持有 SQLite 连接。 */
export function accessSites<T>(scope: SiteScope, create: boolean, run: (db: Ledger, owner: string) => T) {
  const root = currentSiteProject(scope)
  return accessSitesAt(root, () => pilotProjectIdentity(capturePilotProject(), create ? root : undefined), create, run)
}

export function accessSitesAt<T>(root: string, identity: () => string | null | undefined, create: boolean,
  run: (db: Ledger, owner: string) => T) {
  const dir = join(getProjectDataDir(root), 'publication')
  const file = join(dir, 'sites.db')
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const path = file + suffix
    assertProjectWriteHasNoLinks(path, root)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat && !suffix && !create) return
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('invalid-site-file')
  }
  const owner = identity()
  if (!owner) throw new Error('missing-site-owner')
  if (create) mkdirSync(dir, { recursive: true })
  const db = openSites(file, owner)
  try { return run(db, owner) } finally { db.close() }
}

/** 自动请求授权留在本机，项目拷贝不能自行指定轮询地址。只保存作品、路径和地址的联合散列。 */
export function siteGrant(scope: SiteScope, owner: string, address: string, action: 'allow' | 'check' | 'forget') {
  const db = new DatabaseSync(join(app.getPath('userData'), 'site-permissions.db'))
  try {
    db.exec('CREATE TABLE IF NOT EXISTS permissions(hash TEXT PRIMARY KEY) STRICT')
    const hash = digest(JSON.stringify([scope.projectPath, owner, address]))
    if (action === 'allow') db.prepare('INSERT OR IGNORE INTO permissions VALUES (?)').run(hash)
    if (action === 'forget') db.prepare('DELETE FROM permissions WHERE hash=?').run(hash)
    return !!db.prepare('SELECT 1 FROM permissions WHERE hash=?').get(hash)
  } finally { db.close() }
}

async function refresh(scope: SiteScope, row: SiteState, owner: string): Promise<string[]> {
  const now = Date.now()
  if (row.paused || (row.issue === 'limited' && row.next > now)) return []
  let result
  try {
    if (!siteGrant(scope, owner, row.address, 'check')) throw new SiteFailure('permission')
    result = await readSite(row.address, row)
    if (result && (result.snapshot.work !== row.work || result.snapshot.kind !== row.kind)) throw new SiteFailure('identity')
  } catch (error) {
    const failure = error instanceof SiteFailure ? error : new SiteFailure('network')
    const failures = Math.min(8, row.failures + 1)
    const next = Math.max(failure.until, Date.now() + Math.min(interval, 30_000 * 2 ** failures))
    accessSites(scope, false, db => db.update(row, { issue: failure.issue, failures, next,
      paused: failure.issue === 'permission' || failure.issue === 'identity' }))
    return []
  }
  const last = Date.now()
  return accessSites(scope, false, db => {
    if (result) return db.record(result.snapshot, last, result.validators, row)
    db.update(row, { last, next: last + interval, issue: undefined, failures: 0, changed: [] })
    return []
  }) ?? []
}

export async function siteCommand(scope: SiteScope, cmd: SiteCommand): Promise<SiteResult> {
  currentSiteProject(scope)
  if (cmd.type === 'preview') {
    try {
      const data = await readSite(cmd.address)
      currentSiteProject(scope)
      if (!data) return { issue: 'invalid' }
      const id = randomUUID()
      for (const [key, value] of previews) if (value.token === scope.writeToken || value.expires <= Date.now()) previews.delete(key)
      previews.set(id, { token: scope.writeToken, expires: Date.now() + 300000, data })
      return { preview: { id, snapshot: data.snapshot } }
    } catch (error) { return { issue: error instanceof SiteFailure ? error.issue : 'network' } }
  }
  const notices: string[] = []
  if (cmd.type === 'poll' || cmd.type === 'refresh') {
    const work = accessSites(scope, false, (db, owner) => ({ owner, rows: db.list() }))
    if (work) {
      const due = work.rows.filter(row => !row.paused && (cmd.type === 'refresh' ? row.id === cmd.id : row.next <= Date.now()))
      for (const row of due) {
        currentSiteProject(scope)
        // 前一站等待期间作者可能已暂停或解绑后一站。
        if (!accessSites(scope, false, db => db.list().some(item => item.id === row.id && item.revision === row.revision))) continue
        // 自动和手动检查可能同时到达。后发请求不能用限频回执覆盖先发请求的有效结果。
        const key = scope.writeToken + '/' + row.id
        if (refreshing.has(key)) continue
        refreshing.add(key)
        try {
          const changes = await refresh(scope, row, work.owner)
          if (changes.length) notices.push(row.title)
        } finally { refreshing.delete(key) }
      }
    }
    if (cmd.type === 'poll') return { notices }
  }
  return accessSites(scope, cmd.type === 'open' || cmd.type === 'subscribe', (db, owner) => {
    if (cmd.type === 'subscribe') {
      const preview = previews.get(cmd.id)
      if (!preview || preview.token !== scope.writeToken || preview.expires <= Date.now()) return { issue: 'invalid' as const }
      const { snapshot, validators } = preview.data
      if (db.list().some(row => row.address === snapshot.address)) return { issue: 'identity' as const }
      db.record(snapshot, Date.now(), validators)
      siteGrant(scope, owner, snapshot.address, 'allow')
      previews.delete(cmd.id)
    } else if (cmd.type === 'remove' || cmd.type === 'pause' || cmd.type === 'resume') {
      const row = db.list().find(item => item.id === cmd.id)
      if (!row) throw new Error('unknown-site')
      if (cmd.type === 'remove') {
        siteGrant(scope, owner, row.address, 'forget')
        db.update(row, null)
      } else {
        const paused = cmd.type === 'pause'
        if (cmd.type === 'resume' && cmd.address !== row.address) throw new Error('stale-site')
        if (!paused) siteGrant(scope, owner, row.address, 'allow')
        db.update(row, { paused, next: row.issue === 'limited' ? row.next : Date.now() })
      }
    }
    const manual = cmd.type === 'open' ? db.manual(PublicationRepository.getAll()) : undefined
    return { sites: db.list(), manual, notices }
  }) ?? {}
}

export function registerSiteController() {
  guardedHandle('sites:monitor', (_event, scope: SiteScope, cmd: SiteCommand) => siteCommand(scope, cmd))
}
