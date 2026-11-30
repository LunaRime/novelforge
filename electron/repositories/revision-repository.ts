/**
 * RevisionRepository — 修稿 (revisions 表 + contents 联动)
 *
 * 修稿是基于某一版草稿的探索分支。
 * 状态流转：pending → merged / discarded
 */
import { getProjectDb } from '../database'
import { t } from '../../src/shared/locale'
import { ContentRepository } from './content-repository'
import { DraftRepository } from './draft-repository'

type RevisionSource = { operationId: string; expectedHash: string; expectedUpdatedAt: number }

/** 修稿元数据（不含正文） */
export interface RevisionMeta {
    id: number
    baseDraftId: number
    revisionIndex: number
    revisionType: string
    status: string
    mergedToDraftId: number | null
    userPrompt: string
    reviewSourceId: number | null
    contentId: number
    wordCount: number
    createdAt: number
    updatedAt: number
}

/** 修稿完整数据（含正文） */
export interface RevisionFull extends RevisionMeta {
    content: string
}

function rowToMeta(row: Record<string, unknown>): RevisionMeta {
    return {
        id: row.id as number,
        baseDraftId: row.base_draft_id as number,
        revisionIndex: row.revision_index as number,
        revisionType: row.revision_type as string,
        status: row.status as string,
        mergedToDraftId: (row.merged_to_draft_id as number | null) ?? null,
        userPrompt: (row.user_prompt as string) ?? '',
        reviewSourceId: (row.review_source_id as number | null) ?? null,
        contentId: row.content_id as number,
        wordCount: row.word_count as number,
        createdAt: row.created_at as number,
        updatedAt: row.updated_at as number,
    }
}

export class RevisionRepository {
    /** 自审提案和所依据版本的引用同事务持久化，重试仍返回同一个待合并项。 */
    static getCreationReceipt(operationId: string): { id: number; expectedHash: string; expectedUpdatedAt: number } | null {
        const db = getProjectDb()
        if (!db || !/^[a-f0-9]{64}$/.test(operationId)) throw new Error('revision-operation-invalid')
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='writing_revision_receipts' AND type='table'").get()) return null
        return db.prepare('SELECT revision_id AS id, original_hash AS expectedHash, original_revision AS expectedUpdatedAt FROM writing_revision_receipts WHERE operation_id=?')
            .get(operationId) as { id: number; expectedHash: string; expectedUpdatedAt: number } | undefined ?? null
    }

    static creationBase(id: number): { expectedHash: string; expectedUpdatedAt: number } | null {
        const db = getProjectDb()
        if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE name='writing_revision_receipts' AND type='table'").get()) return null
        return db.prepare('SELECT original_hash AS expectedHash, original_revision AS expectedUpdatedAt FROM writing_revision_receipts WHERE revision_id=?')
            .get(id) as { expectedHash: string; expectedUpdatedAt: number } | undefined ?? null
    }

    /** 创建修稿（事务：先入内容池再建元数据） */
    static create(params: {
        baseDraftId: number
        revisionIndex: number
        revisionType: 'refine' | 'review-fix'
        userPrompt?: string
        reviewSourceId?: number
        source?: RevisionSource
        content: string
        wordCount: number
    }): number {
        const db = getProjectDb()
        if (!db) throw new Error(t('error.repoDbNotConnected').replace('{repo}', '[RevisionRepository]'))

        const tx = db.transaction(() => {
            const source = params.source
            if (source) {
                const previous = RevisionRepository.getCreationReceipt(source.operationId)
                const base = DraftRepository.getMeta(params.baseDraftId)
                if (!base || base.status === 'finalized' || base.status === 'archived'
                    || base.contentHash !== source.expectedHash || base.updatedAt !== source.expectedUpdatedAt) {
                    throw new Error('revision-base-changed')
                }
                if (previous) {
                    if (RevisionRepository.getFull(previous.id)?.baseDraftId !== params.baseDraftId
                        || previous.expectedHash !== source.expectedHash || previous.expectedUpdatedAt !== source.expectedUpdatedAt) {
                        throw new Error('revision-base-changed')
                    }
                    return previous.id
                }
                db.exec(`CREATE TABLE IF NOT EXISTS writing_revision_receipts (
                    operation_id TEXT PRIMARY KEY, revision_id INTEGER NOT NULL UNIQUE,
                    original_hash TEXT NOT NULL, original_revision INTEGER NOT NULL
                )`)
            }
            const contentId = ContentRepository.create(params.content)
            const result = db.prepare(`
        INSERT INTO revisions (
          base_draft_id, revision_index, revision_type,
          user_prompt, review_source_id, content_id, word_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
                params.baseDraftId,
                source ? RevisionRepository.getNextIndex(params.baseDraftId) : params.revisionIndex,
                params.revisionType,
                params.userPrompt ?? '',
                params.reviewSourceId ?? null,
                contentId,
                params.wordCount,
            )
            const id = Number(result.lastInsertRowid)
            if (source) db.prepare('INSERT INTO writing_revision_receipts VALUES (?,?,?,?)')
                .run(source.operationId, id, source.expectedHash, source.expectedUpdatedAt)
            return id
        })

        return params.source ? tx.immediate() : tx()
    }

    /** 列出某草稿的所有修稿 */
    static listByDraft(baseDraftId: number): RevisionMeta[] {
        const db = getProjectDb()
        if (!db) return []

        const rows = db.prepare(`
      SELECT * FROM revisions
      WHERE base_draft_id = ?
      ORDER BY revision_index ASC
    `).all(baseDraftId) as Record<string, unknown>[]

        return rows.map(rowToMeta)
    }

    /** 获取某草稿的所有 pending 修稿 */
    static getPending(baseDraftId: number): RevisionMeta[] {
        const db = getProjectDb()
        if (!db) return []

        const rows = db.prepare(`
      SELECT * FROM revisions
      WHERE base_draft_id = ? AND status = 'pending'
      ORDER BY revision_index ASC
    `).all(baseDraftId) as Record<string, unknown>[]

        return rows.map(rowToMeta)
    }

    /** 获取修稿完整数据 — 单次 JOIN 查询替代 N+1 */
    static getFull(id: number): RevisionFull | null {
        const db = getProjectDb()
        if (!db) return null

        const row = db.prepare(`
      SELECT r.*, c.body FROM revisions r
      JOIN contents c ON r.content_id = c.id
      WHERE r.id = ?
    `).get(id) as Record<string, unknown> | undefined

        if (!row) return null
        const meta = rowToMeta(row)
        return { ...meta, content: (row.body as string) ?? '' }
    }

    /** 获取下一个修稿序号 */
    static getNextIndex(baseDraftId: number): number {
        const db = getProjectDb()
        if (!db) return 1

        const row = db.prepare(`
      SELECT MAX(revision_index) as maxIdx FROM revisions WHERE base_draft_id = ?
    `).get(baseDraftId) as { maxIdx: number | null }

        return (row.maxIdx ?? 0) + 1
    }

    /** 标记为已合并 */
    static markMerged(id: number, mergedToDraftId: number): void {
        const db = getProjectDb()
        if (!db) return

        db.prepare(`
      UPDATE revisions
      SET status = 'merged', merged_to_draft_id = ?, updated_at = unixepoch() * 1000
      WHERE id = ?
    `).run(mergedToDraftId, id)
    }

    /** 标记为已弃用 */
    static markDiscarded(id: number): void {
        const db = getProjectDb()
        if (!db) return

        db.prepare(`
      UPDATE revisions SET status = 'discarded', updated_at = unixepoch() * 1000
      WHERE id = ?
    `).run(id)
    }
}
