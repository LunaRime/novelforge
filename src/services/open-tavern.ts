import { t } from '../shared/locale'
import { useEditorStore, type EditorTab } from '../stores/editor-store'

/** 旧试演分别开标签，避免把甲会话的来源留给乙会话。 */
export function openTavernTab(entry: EditorTab['tavern'] = {}) {
  const { activeTabId, tabs, openFile } = useEditorStore.getState()
  const active = tabs.find(tab => tab.id === activeTabId)
  const id = entry.conversationId ? 'tavern:chat:' + entry.conversationId : entry.uid ? 'tavern:seat:' + entry.uid : 'tavern'
  const chapterNumber = active?.chapterNumber ?? [...tabs].reverse().find(tab => tab.type === 'chapter')?.chapterNumber
  openFile({ id, name: t('tavern.title'), type: 'tavern', chapterNumber,
    tavern: { ...entry, returnTabId: active?.id } })
}
