import { canonicalDocumentLocator, isDatabaseLocator } from '../shared/document-locator'
/** 数据库文档定位符。过桥版本继续识别已有会话和工具回执中的协议。 */
import { ipc } from './ipc-client'

// ===== doc:// URI 协议常量 =====

/** 数据库文档前缀与文件项目的 doc://chapter/ 定位符分开处理。 */
export const DOCUMENT_URI = {
  DRAFT: 'doc://draft/',
  MANUSCRIPT: 'doc://manuscript/',
  CORE: 'doc://core/',
  REVISION: 'doc://revision/',
  REVIEW: 'doc://review/',
  MEMORY: 'doc://memory/',
} as const

/** URI is a projection of database draft identity, never stored draft metadata. */
export function draftUri(id: number): string {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid draft identity')
    return `${DOCUMENT_URI.DRAFT}${id}`
}

// ===== doc://core/ 架构字段映射 =====

/** 路径 key → ProjectCoreData 中的驼峰字段名 */
export const CORE_FIELD_MAP: Record<string, string> = {
    premise: 'premise',
    worldbuilding: 'worldbuilding',
    characters: 'charactersArch',
    synopsis: 'synopsis',
}

/** 从 doc://core/ 路径中解析出 DB 字段名 */
export function parseCoreField(documentPath: string): string | null {
    documentPath = canonicalDocumentLocator(documentPath)
    if (!documentPath.startsWith(DOCUMENT_URI.CORE)) return null
    const key = documentPath.replace(DOCUMENT_URI.CORE, '')
    return CORE_FIELD_MAP[key] ?? null
}

/** 从 DB 读取 doc://core/ 路径对应的内容 */
export async function readCoreContent(documentPath: string): Promise<string> {
    documentPath = canonicalDocumentLocator(documentPath)
    const key = documentPath.replace(DOCUMENT_URI.CORE, '')
    const dbField = CORE_FIELD_MAP[key]
    if (!dbField) return ''
    const core = await ipc.invoke('db:project-core-get')
    if (!core) return ''
    return ((core as unknown as Record<string, unknown>)[dbField] as string) || ''
}

/** 将内容写入 doc://core/ 对应的 DB 字段 */
export async function writeCoreContent(documentPath: string, content: string): Promise<boolean> {
    const dbField = parseCoreField(documentPath)
    if (!dbField) return false
    const res = await ipc.invoke('db:project-core-update', { [dbField]: content })
    return res.success !== false
}

// ===== doc://memory/ 记忆文件读取 =====

/**
 * 从 doc://memory/ 路径读取记忆文件内容（.novelforge/memory/*.md）。
 * 文件名 = 前缀之后的部分，原样传给主进程（**不取 basename、不做编码改写**）——
 * 路径安全由主进程 safeFile（assertSafeMemoryFileName 白名单校验）兜底，
 * 渲染进程改写文件名只会读到/写到另一个文件。
 */
export async function readMemoryContent(documentPath: string): Promise<string> {
    documentPath = canonicalDocumentLocator(documentPath)
    const file = documentPath.slice(DOCUMENT_URI.MEMORY.length)
    const raw = await ipc.invoke('memory:read', file)
    return raw ?? ''
}

// ===== doc://draft/ | doc://revision/ | doc://review/ 内容读取 =====

/**
 * 从 doc:// 路径解析纯数字 id，非法（含旧 ch{n} 格式 / 空 / 非数字）返回 null
 * 防止 NaN 传入 IPC → better-sqlite3 查询异常
 */
function parseDocumentId(documentPath: string, prefix: string): number | null {
    const raw = documentPath.replace(prefix, '')
    if (!/^\d+$/.test(raw)) return null
    const id = Number(raw)
    return Number.isSafeInteger(id) && id > 0 ? id : null
}

/** 读取 doc:// 伪协议路径的内容（统一入口） */
export async function readDocumentContent(filePath: string): Promise<string> {
    filePath = canonicalDocumentLocator(filePath)
    if (filePath.startsWith(DOCUMENT_URI.DRAFT) || filePath.startsWith(DOCUMENT_URI.MANUSCRIPT)) {
        const prefix = filePath.startsWith(DOCUMENT_URI.DRAFT) ? DOCUMENT_URI.DRAFT : DOCUMENT_URI.MANUSCRIPT
        const draftId = parseDocumentId(filePath, prefix)
        if (draftId === null) {
            console.warn('[readDocumentContent] 草稿路径 id 非法:', filePath)
            return ''
        }
        const full = await ipc.invoke('db:draft-get-full', draftId)
        return full?.content ?? ''
    }

    if (filePath.startsWith(DOCUMENT_URI.REVISION)) {
        const revId = parseDocumentId(filePath, DOCUMENT_URI.REVISION)
        if (revId === null) {
            console.warn('[readDocumentContent] 修稿路径 id 非法:', filePath)
            return ''
        }
        const full = await ipc.invoke('db:revision-get-full', revId)
        return full?.content ?? ''
    }

    if (filePath.startsWith(DOCUMENT_URI.REVIEW)) {
        const reviewId = parseDocumentId(filePath, DOCUMENT_URI.REVIEW)
        if (reviewId === null) {
            console.warn('[readDocumentContent] 审稿路径 id 非法:', filePath)
            return ''
        }
        const full = await ipc.invoke('db:review-get-full', reviewId)
        return full?.content ?? ''
    }

    if (filePath.startsWith(DOCUMENT_URI.CORE)) {
        return readCoreContent(filePath)
    }

    if (filePath.startsWith(DOCUMENT_URI.MEMORY)) {
        return readMemoryContent(filePath)
    }

    console.warn('[readDocumentContent] 不支持的路径协议:', filePath)
    return ''
}

export function isDocumentUri(path: string): boolean {
    return isDatabaseLocator(path) || path.startsWith('vela://')
}
