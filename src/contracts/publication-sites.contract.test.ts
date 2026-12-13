import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, expect, it } from 'vitest'
import { digest, interval, openSites } from '../../electron/services/publication-ledger'
import { parseSite, resolveSite } from '../../electron/services/publication-feed'

const root = mkdtempSync(join(tmpdir(), 'nf-sites-'))
const file = join(root, 'sites.db')
afterEach(() => rmSync(file, { force: true }))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const site = resolveSite('https://example.org/feed')
const atom = (...titles: string[]) => parseSite(`<feed xmlns="http://www.w3.org/2005/Atom"><id>book</id><title>书</title>
  ${titles.map((title, i) => `<entry><id>${i}</id><title>${title}</title><updated>2026-01-01T00:00:00Z</updated>
    <summary>仅摘要</summary><content>正文</content><link href="/chapter"/></entry>`).join('')}</feed>`, site)

it('手动章号不连续也能逐行核对，重复迁移不改变内容，错项目拒绝打开', () => {
  const entries = [3, 99].map(chapterNumber => ({ chapterNumber, externalContent: '原文 ' + chapterNumber,
    externalTitle: '', importedAt: 1, similarity: 1, auditIssues: 0 }))
  const ledger = openSites(file, 'book')
  expect(ledger.manual(entries)).toBe(2)
  expect(ledger.manual(entries)).toBe(2)
  ledger.close()
  const db = new DatabaseSync(file, { readOnly: true })
  expect(db.prepare('SELECT * FROM manual ORDER BY chapter').all()).toEqual(entries.map(e => ({ chapter: e.chapterNumber, hash: digest(e.externalContent) })))
  db.close()
  expect(() => openSites(file, 'wrong')).toThrow('identity')
})

it('首轮静默、相同时间戳、改名、缺项恢复及重启去重，暂停后丢弃迟到响应', () => {
  let ledger = openSites(file, 'book')
  expect(ledger.record(atom('甲', '乙'), 1, {})).toEqual([])
  expect(ledger.list()[0].items[0]).toMatchObject({ summary: '仅摘要', link: 'https://example.org/chapter' })
  expect(JSON.stringify(ledger.list())).not.toContain('正文')
  ledger.close()
  ledger = openSites(file, 'book')
  expect(ledger.list()[0].next).toBe(1 + interval)
  expect(ledger.record(atom('改名'), 2 + interval, {}, ledger.list()[0])).toEqual(['0'])
  expect(ledger.list()[0].items[1].missing).toBe(true)
  expect(ledger.record(atom('改名', '乙', '丙'), 3 + interval, {}, ledger.list()[0])).toEqual(['2'])
  expect(ledger.record(atom('甲', '乙', '丙'), 4 + interval, {}, ledger.list()[0])).toEqual([])
  const before = ledger.list()[0]
  ledger.update(before, { paused: true })
  expect(ledger.record(atom('迟到'), 5 + interval, {}, before)).toEqual([])
  expect(ledger.list()[0].paused).toBe(true)
  ledger.close()
})

it('N 码只记录作品级变化，拒绝其他作品和外部实体', () => {
  const source = resolveSite('N0001A')
  const raw = JSON.stringify([{ allcount: 1 }, { title: '书', writer: '作者', ncode: 'N0001A', general_lastup: '2026-01-01', novelupdated_at: '2026-01-02', general_all_no: 42 }])
  const snapshot = parseSite(raw, source)
  expect(snapshot.items).toHaveLength(1)
  expect(snapshot.episodes).toBe(42)
  expect(snapshot.items[0].updated).toBe('2026-01-02')
  expect(() => parseSite(raw, resolveSite('N0002A'))).toThrow()
  expect(() => parseSite('<!DOCTYPE feed><feed/>', site)).toThrow()
})
