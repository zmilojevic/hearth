// Persistence of local chats (docs/local.md): one JSON file per session in `<userData>/local-chats/<sessionId>.json`.
// No electron imports; index.ts supplies the directory.
import { createChatStore, type ChatFile } from '../chatStore'
import type { SessionMeta, TranscriptMessage } from '../../shared/types'

export { firstUserText, titleFrom, userText } from '../chatStore'

export type LocalSessionFile = ChatFile

const store = createChatStore<LocalSessionFile>('local', 'Local chat')

export const setLocalDir = store.setDir
/** True when a local session file exists for this id (routing of session ids when the caller passes no engine). */
export const isLocalId = store.has
export const readLocal = store.read
export const writeLocal = store.write
/** All local chats as sidebar rows. Never throws. */
export const listLocalSessions = store.list
export const localRename = store.rename
export const localDelete = store.remove

export const localMessages = (id: string): TranscriptMessage[] => readLocal(id)?.messages ?? []

export function localSessionMeta(id: string): SessionMeta | null {
  const f = readLocal(id)
  if (!f) return null
  return { sessionId: id, model: f.model, lastAt: f.updatedAt, assistantTurns: f.messages.filter((m) => m.type === 'assistant').length }
}
