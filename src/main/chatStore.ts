// One JSON file per chat in a directory: the persistence shared by the in-process engines (local/sessions.ts,
// odysseus/sessions.ts). No electron imports; index.ts supplies the directory.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Engine, SessionSummary, TranscriptMessage } from '../shared/types'

export interface ChatFile {
  id: string
  cwd: string
  model?: string
  title?: string
  customTitle?: string
  createdAt: number
  updatedAt: number
  messages: TranscriptMessage[]
}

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

/** Title of a new chat = its first user message (no LLM call: the GPU is slow). */
export const titleFrom = (text: string): string => oneLine(text, 80)

const SAFE = /^[A-Za-z0-9_-]+$/

export function createChatStore<F extends ChatFile>(engine: Engine, fallbackTitle: string) {
  let dirProvider: () => string = () => {
    throw new Error(`${engine} chats directory not configured`)
  }
  const dir = (): string => dirProvider()
  const fileOf = (id: string): string => join(dir(), `${id}.json`)
  const rowCache = new Map<string, { sig: string; row: SessionSummary | null }>()

  const read = (id: string): F | null => {
    if (!SAFE.test(id)) return null
    try {
      const j = JSON.parse(readFileSync(fileOf(id), 'utf8')) as F
      return j && typeof j.id === 'string' && Array.isArray(j.messages) ? j : null
    } catch {
      return null
    }
  }

  /** Atomic write (tmp + rename). */
  const write = (f: F): void => {
    if (!SAFE.test(f.id)) throw new Error(`bad session id ${f.id}`)
    mkdirSync(dir(), { recursive: true })
    const tmp = `${fileOf(f.id)}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(f))
    renameSync(tmp, fileOf(f.id))
  }

  const summaryOf = (f: F): SessionSummary => {
    const first = oneLine(firstUserText(f.messages), 200)
    return {
      sessionId: f.id,
      summary: oneLine(f.customTitle ?? f.title ?? first, 80) || fallbackTitle,
      customTitle: f.customTitle || undefined,
      firstPrompt: first || undefined,
      lastModified: f.updatedAt,
      createdAt: f.createdAt,
      cwd: f.cwd,
      engine,
    }
  }

  return {
    setDir(provider: () => string): void {
      dirProvider = provider
    },
    /** True when a session file exists for this id (routing of session ids when the caller passes no engine). */
    has: (id: string): boolean => SAFE.test(id) && existsSync(fileOf(id)),
    read,
    write,
    /** All chats as sidebar rows. Never throws. */
    list(): SessionSummary[] {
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
              const f = read(id)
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
    },
    rename(id: string, title: string): void {
      const f = read(id)
      if (!f) return
      f.customTitle = title.trim() || undefined
      write(f)
    },
    remove(id: string): void {
      if (!SAFE.test(id)) return
      try {
        unlinkSync(fileOf(id))
      } catch {
        /* already gone */
      }
      rowCache.delete(id)
    },
  }
}
