// Local LLM backend (docs/local.md): LM Studio's OpenAI-compatible API (also works with Ollama / llama.cpp through /v1/models).
// No electron imports: this file is bundled by scripts/local-smoke.mjs.

export interface LocalModel {
  id: string
  loaded: boolean
  vision: boolean
  contextLength?: number
  /** Context the model was loaded with (what the server really uses); contextLength is the model's maximum. */
  loadedContextLength?: number
}

export interface LocalStatus {
  available: boolean
  url: string
  models: LocalModel[]
}

export const localUrl = (): string => (process.env.CCD_LOCAL_URL || 'http://localhost:1234').replace(/\/+$/, '')

/** Optional bearer key (`CCD_LOCAL_KEY`) for servers that require one, e.g. Strata. */
const authHeaders = (): Record<string, string> => {
  const key = process.env.CCD_LOCAL_KEY?.trim()
  return key ? { authorization: `Bearer ${key}` } : {}
}

let cache: { at: number; url: string; status: LocalStatus } | undefined
const CACHE_MS = 30_000

async function getJson(url: string, timeoutMs: number): Promise<any> {
  const res = await fetch(url, { headers: authHeaders(), signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/** Models the server offers (embeddings excluded). Never throws; only successes are cached (30 s). */
export async function localStatus(force = false): Promise<LocalStatus> {
  const url = localUrl()
  if (!force && cache && cache.url === url && Date.now() - cache.at < CACHE_MS) return cache.status
  let models: LocalModel[] | undefined
  try {
    const j = await getJson(`${url}/api/v0/models`, 2000)
    models = (Array.isArray(j?.data) ? j.data : [])
      .filter((m: any) => m && typeof m.id === 'string' && (m.type === 'llm' || m.type === 'vlm'))
      .map((m: any): LocalModel => ({
        id: m.id,
        loaded: m.state === 'loaded',
        vision: m.type === 'vlm',
        contextLength: typeof m.max_context_length === 'number' ? m.max_context_length : undefined,
        loadedContextLength: typeof m.loaded_context_length === 'number' ? m.loaded_context_length : undefined,
      }))
  } catch {
    try {
      const j = await getJson(`${url}/v1/models`, 2000)
      models = (Array.isArray(j?.data) ? j.data : [])
        .filter((m: any) => m && typeof m.id === 'string' && !/embed/i.test(m.id))
        .map((m: any): LocalModel => ({
          id: m.id,
          loaded: true,
          vision: false,
          contextLength: typeof m.context_length === 'number' ? m.context_length : undefined,
        }))
    } catch {
      return { available: false, url, models: [] }
    }
  }
  const status: LocalStatus = { available: true, url, models: models ?? [] }
  cache = { at: Date.now(), url, status }
  return status
}

export interface StreamToolCall {
  id: string
  name: string
  /** Raw argument JSON as streamed. */
  arguments: string
}

export interface StreamUsage {
  promptTokens: number
  completionTokens: number
  reasoningTokens: number
}

export interface StreamResult {
  text: string
  reasoning: string
  toolCalls: StreamToolCall[]
  finishReason: string | null
  usage?: StreamUsage
}

export interface StreamHandlers {
  onText?: (delta: string) => void
  onReasoning?: (delta: string) => void
}

const OPEN = '<think>'
const CLOSE = '</think>'

/** Splits streamed `content` into text and `<think>…</think>` thinking, tolerating tags cut across chunks. */
class ThinkSplitter {
  private inThink = false
  private buf = ''
  constructor(private text: (s: string) => void, private think: (s: string) => void) {}

  push(chunk: string): void {
    this.buf += chunk
    for (;;) {
      const tag = this.inThink ? CLOSE : OPEN
      const i = this.buf.indexOf(tag)
      if (i >= 0) {
        this.emit(this.buf.slice(0, i))
        this.buf = this.buf.slice(i + tag.length)
        this.inThink = !this.inThink
        continue
      }
      // Hold back a possible partial tag at the end.
      let keep = 0
      for (let k = Math.min(tag.length - 1, this.buf.length); k > 0; k--) {
        if (tag.startsWith(this.buf.slice(this.buf.length - k))) {
          keep = k
          break
        }
      }
      this.emit(this.buf.slice(0, this.buf.length - keep))
      this.buf = this.buf.slice(this.buf.length - keep)
      return
    }
  }

  flush(): void {
    this.emit(this.buf)
    this.buf = ''
  }

  private emit(s: string): void {
    if (!s) return
    if (this.inThink) this.think(s)
    else this.text(s)
  }
}

/**
 * One streamed `POST /v1/chat/completions`. Resolves with the whole turn; `signal` aborts the request (rejects with an AbortError).
 * No timeout on purpose: the model loads just-in-time on the first request.
 */
export async function chatStream(
  body: { model: string; messages: unknown[]; tools?: unknown[] },
  signal: AbortSignal,
  h: StreamHandlers = {},
): Promise<StreamResult> {
  const res = await fetch(`${localUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...authHeaders() },
    body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true }, ...(body.tools?.length ? {} : { tools: undefined }) }),
    signal,
  })
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => '')
    let msg = detail.slice(0, 300)
    try {
      const j = JSON.parse(detail)
      msg = j?.error?.message ?? j?.error ?? msg
    } catch {
      /* plain text */
    }
    throw new Error(`Local server answered HTTP ${res.status}${msg ? `: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}` : ''}`)
  }

  const out: StreamResult = { text: '', reasoning: '', toolCalls: [], finishReason: null }
  const onText = (s: string): void => {
    out.text += s
    h.onText?.(s)
  }
  const onThink = (s: string): void => {
    out.reasoning += s
    h.onReasoning?.(s)
  }
  const splitter = new ThinkSplitter(onText, onThink)
  const calls: StreamToolCall[] = []

  const handle = (data: string): void => {
    let j: any
    try {
      j = JSON.parse(data)
    } catch {
      return
    }
    if (j?.error) throw new Error(typeof j.error === 'string' ? j.error : (j.error.message ?? JSON.stringify(j.error)))
    if (j?.usage) {
      out.usage = {
        promptTokens: Number(j.usage.prompt_tokens) || 0,
        completionTokens: Number(j.usage.completion_tokens) || 0,
        reasoningTokens: Number(j.usage.completion_tokens_details?.reasoning_tokens) || 0,
      }
    }
    const c = j?.choices?.[0]
    if (!c) return
    const d = c.delta ?? {}
    const reasoning = d.reasoning_content ?? d.reasoning
    if (typeof reasoning === 'string' && reasoning) onThink(reasoning)
    if (typeof d.content === 'string' && d.content) splitter.push(d.content)
    if (Array.isArray(d.tool_calls)) {
      for (const t of d.tool_calls) {
        const idx = typeof t.index === 'number' ? t.index : 0
        const cur = (calls[idx] ??= { id: '', name: '', arguments: '' })
        if (t.id) cur.id = t.id
        if (t.function?.name) cur.name += t.function.name
        if (typeof t.function?.arguments === 'string') cur.arguments += t.function.arguments
      }
    }
    if (c.finish_reason) out.finishReason = c.finish_reason
  }

  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '')
      buf = buf.slice(nl + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data && data !== '[DONE]') handle(data)
    }
  }
  const rest = buf.trim()
  if (rest.startsWith('data:') && rest.slice(5).trim() !== '[DONE]') handle(rest.slice(5).trim())
  splitter.flush()
  out.toolCalls = calls.filter(Boolean)
  return out
}
