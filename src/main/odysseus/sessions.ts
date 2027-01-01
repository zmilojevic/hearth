// Persistence of Odysseus chats (docs/odysseus.md): `<userData>/odysseus-chats/<sessionId>.json`, the same shape as local
// chats plus the id of the session on the server and the last request's context usage.
// No electron imports; index.ts supplies the directory.
import { createChatStore, type ChatFile } from '../chatStore'
import type { SessionMeta, TranscriptMessage } from '../../shared/types'
import { odysseusDeleteRemote, odysseusRenameRemote } from './client'

export interface OdysseusSessionFile extends ChatFile {
  /** Session on the Odysseus server; absent until the first message. */
  remoteId?: string
  /** Model the remote session is set to. */
  remoteModel?: string
  lastUsage?: { input: number; output: number; contextLength?: number }
}

const store = createChatStore<OdysseusSessionFile>('odysseus', 'Odysseus chat')

export const setOdysseusDir = store.setDir
export const isOdysseusId = store.has
export const readOdysseus = store.read
export const writeOdysseus = store.write
export const listOdysseusSessions = store.list

export const odysseusMessages = (id: string): TranscriptMessage[] => readOdysseus(id)?.messages ?? []

export function odysseusSessionMeta(id: string): SessionMeta | null {
  const f = readOdysseus(id)
  if (!f) return null
  return {
    sessionId: id,
    model: f.model,
    contextTokens: f.lastUsage?.input,
    contextWindow: f.lastUsage?.contextLength,
    outputTokens: f.lastUsage?.output,
    lastAt: f.updatedAt,
    assistantTurns: f.messages.filter((m) => m.type === 'assistant').length,
  }
}

/** Renames the chat and, best effort, its server session. */
export async function odysseusRename(id: string, title: string): Promise<void> {
  store.rename(id, title)
  const remote = readOdysseus(id)?.remoteId
  if (remote && title.trim()) await odysseusRenameRemote(remote, title.trim())
}

/** Deletes the chat and, best effort, its server session. */
export async function odysseusDelete(id: string): Promise<void> {
  const remote = readOdysseus(id)?.remoteId
  store.remove(id)
  if (remote) await odysseusDeleteRemote(remote)
}
