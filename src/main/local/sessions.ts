// Persistence of local chats (docs/local.md): one JSON file per session in `<userData>/local-chats/<sessionId>.json`.
// No electron imports; index.ts supplies the directory.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionMeta, SessionSummary, TranscriptMessage } from '../../shared/types'

export interface LocalSessionFile {
  id: string
  cwd: string
  model?: string
  title?: string
  customTitle?: string
  createdAt: number
  updatedAt: number
  messages: TranscriptMessage[]
}

let dirProvider: () => string = () => {
  throw new Error('local chats directory not configured')
}
export function setLocalDir(provider: () => string): void {
  dirProvider = provider
}
const dir = (): string => dirProvider()

const SAFE = /^[A-Za-z0-9_-]+$/
const fileOf = (id: string): string => join(dir(), `${id}.json`)

/** True when a local session file exists for this id (routing of session ids when the caller passes no engine). */
export function isLocalId(id: string): boolean {
  return SAFE.test(id) && existsSync(fileOf(id))
}

export function readLocal(id: string): LocalSessionFile | null {
  if (!SAFE.test(id)) return null
  try {
    const j = JSON.parse(readFileSync(fileOf(id), 'utf8')) as LocalSessionFile
    return j && typeof j.id === 'string' && Array.isArray(j.messages) ? j : null
  } catch {
    return null
  }
}

/** Atomic write (tmp + rename). */
export function writeLocal(f: LocalSessionFile): void {
  if (!SAFE.test(f.id)) throw new Error(`bad session id ${f.id}`)
  mkdirSync(dir(), { recursive: true })
  const tmp = `${fileOf(f.id)}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(f))
  renameSync(tmp, fileOf(f.id))
}

export const localMessages = (id: string): TranscriptMessage[] => readLocal(id)?.messages ?? []

/** Plain text of a user transcript line (text blocks only). */
export function userText(m: TranscriptMessage): string {
  const c = (m.message as any)?.content
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.filter((b: any) => b?.type === 'text').map((b: any) => String(b.text ?? '')).join('\n')
}

const oneLine = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** First real user message (tool results are user lines too, but carry no text block). */
export function firstUserText(messages: TranscriptMessage[]): string {
  for (const m of messages) if (m.type === 'user') {
    const t = userText(m)
    if (t.trim()) return t
  }
  return ''
}

const rowCache = new Map<string, { sig: string; row: SessionSummary | null }>()

/** All local chats as sidebar rows. Never throws. */
export function listLocalSessions(): SessionSummary[] {
  try {
    const d = dir()
    if (!existsSync(d)) return []
    const rows: SessionSummary[] = []
    const seen = new Set<string>()
    for (const name of readdirSync(d)) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -5)
      if (!SAFE.test(id)) continue
      seen.add(id)
      try {
        const st = statSync(join(d, name))
        const sig = `${st.mtimeMs}:${st.size}`
        let hit = rowCache.get(id)
        if (!hit || hit.sig !== sig) {
          const f = readLocal(id)
          hit = { sig, row: f ? summaryOf(f) : null }
          rowCache.set(id, hit)
        }
        if (hit.row) rows.push(hit.row)
      } catch {
        /* unreadable file: skipped */
      }
    }
    for (const id of rowCache.keys()) if (!seen.has(id)) rowCache.delete(id)
    return rows
  } catch {
    return []
  }
}

function summaryOf(f: LocalSessionFile): SessionSummary {
  const first = oneLine(firstUserText(f.messages), 200)
  return {
    sessionId: f.id,
    summary: oneLine(f.customTitle ?? f.title ?? first, 80) || 'Local chat',
    customTitle: f.customTitle || undefined,
    firstPrompt: first || undefined,
    lastModified: f.updatedAt,
    createdAt: f.createdAt,
    cwd: f.cwd,
    engine: 'local',
  }
}

export function localSessionMeta(id: string): SessionMeta | null {
  const f = readLocal(id)
  if (!f) return null
  return { sessionId: id, model: f.model, lastAt: f.updatedAt, assistantTurns: f.messages.filter((m) => m.type === 'assistant').length }
}

export function localRename(id: string, title: string): void {
  const f = readLocal(id)
  if (!f) return
  f.customTitle = title.trim() || undefined
  writeLocal(f)
}

export function localDelete(id: string): void {
  if (!SAFE.test(id)) return
  try {
    unlinkSync(fileOf(id))
  } catch {
    /* already gone */
  }
  rowCache.delete(id)
}

/** Title of a new chat = its first user message (no LLM call: the GPU is slow). */
export const titleFrom = (text: string): string => oneLine(text, 80)
