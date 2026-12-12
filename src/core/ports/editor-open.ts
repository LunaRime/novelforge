export interface EditorOpenScope { projectId: string | null; projectPath: string | null; session: number }
export type EditorOpenRequest =
  | { kind: 'latest-draft'; chapterNumber: number; chapterTitle?: string }
  | { kind: 'draft'; draftId: number; name: string }
  | { kind: 'path'; locator: string; name: string; documentKind: 'chapter' | 'arch-file' }
export interface OpenedEditorDocument {
  id: string
  locator: string
  name: string
  kind: 'chapter' | 'arch-file'
  content: string
  docId?: number
  chapterNumber?: number
  readOnly?: boolean
  revision?: string
}
export interface EditorOpenPort {
  scope(): EditorOpenScope
  resolve(request: EditorOpenRequest, assertCurrent: () => void): Promise<OpenedEditorDocument | null>
  publish(document: OpenedEditorDocument): void
}
