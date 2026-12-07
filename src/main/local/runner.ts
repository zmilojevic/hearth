// Local engine (docs/local.md): a general chat served by a local OpenAI-compatible server (LM Studio) with Hearth's own
// web_search / web_fetch tools. Same surface as ChatRunner / CodexRunner; everything without an equivalent returns empty/false.
// No electron imports (bundled by scripts/local-smoke.mjs).
import { randomUUID } from 'node:crypto'
import type { AgentChoice, AttachResult, ChatContext, ContentBlock, LiveChat, McpAuthResult, McpServerInfo, ModelChoice, PermissionRequest, PermissionResponse, SlashCommandInfo, StartChatOptions, TranscriptMessage, UserContent } from '../../shared/types'
import type { Runner } from '../runnerTypes'
import { chatStream, localStatus, localUrl, type LocalModel, type StreamUsage } from './server'
import { firstUserText, readLocal, titleFrom, writeLocal, type LocalSessionFile } from './sessions'
import { webFetch, webSearchTool, type ToolText } from './web'

type Emit = (channel: string, payload: unknown) => void
type Json = Record<string, unknown>

const MAX_TOOL_ROUNDS = 8

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web (DuckDuckGo). Returns titles, URLs and snippets. Use for anything current or uncertain.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Search query' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch a web page and return its readable text.',
      parameters: { type: 'object', properties: { url: { type: 'string', description: 'http(s) URL' } }, required: ['url'] },
    },
  },
]

/** OpenAI tool name -> the Claude-style tool_use name the renderer's ToolCards know. */
const TOOL_USE_NAME: Record<string, string> = { web_search: 'WebSearch', web_fetch: 'WebFetch' }
const OPENAI_NAME: Record<string, string> = { WebSearch: 'web_search', WebFetch: 'web_fetch' }

export function systemPrompt(): string {
  const date = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  return [
    'You are a helpful AI assistant running locally on the user\'s computer, chatting in the general chat window of a desktop app.',
    'Be direct and conversational; use Markdown where it helps and keep simple answers short.',
    'Use web_search for anything current or uncertain (news, prices, versions, recent facts) and web_fetch to read a page. Cite the source URLs you relied on as Markdown links.',
    `The current date is ${date}.`,
  ].join(' ')
}

/** Transcript entries -> OpenAI chat messages (reasoning is never sent back). Exported for tests. */
export function toOpenAI(entries: TranscriptMessage[], vision: boolean): Json[] {
  const out: Json[] = []
  let cur: { content: string; tool_calls: Json[] } | null = null
  const flush = (): void => {
    if (!cur) return
    out.push({ role: 'assistant', content: cur.content, ...(cur.tool_calls.length ? { tool_calls: cur.tool_calls } : {}) })
    cur = null
  }
  for (const e of entries) {
    const content = (e.message as any)?.content
    if (e.type === 'assistant') {
      cur ??= { content: '', tool_calls: [] }
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type === 'text') cur.content += String(b.text ?? '')
        else if (b?.type === 'tool_use') cur.tool_calls.push({ id: b.id, type: 'function', function: { name: OPENAI_NAME[b.name] ?? b.name, arguments: JSON.stringify(b.input ?? {}) } })
      }
    } else if (e.type === 'user') {
      flush()
      if (typeof content === 'string') {
        out.push({ role: 'user', content })
        continue
      }
      const parts: Json[] = []
      let skippedImages = 0
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type === 'tool_result') out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '') })
        else if (b?.type === 'text') parts.push({ type: 'text', text: String(b.text ?? '') })
        else if (b?.type === 'image' && b.source?.type === 'base64') {
          if (vision) parts.push({ type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } })
          else skippedImages++
        }
      }
      if (skippedImages) parts.push({ type: 'text', text: `[${skippedImages} image(s) omitted: the current model cannot see images]` })
      if (parts.length) out.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts })
    }
  }
  flush()
  return out
}

interface Open {
  kind: 'text' | 'thinking'
  id: string
  text: string
}

export class LocalRunner implements Runner {
  readonly chatId: string
  readonly holders = new Set<string>()
  sessionId: string | undefined
  status: LiveChat['status'] = 'starting'
  lastActivity = Date.now()
  exited = false
  lastModel: string | undefined
  private closed = false
  private file: LocalSessionFile | undefined
  private queue: { content: UserContent; uuid: string }[] = []
  private pumping = false
  private abort: AbortController | undefined
  private interrupted = false
  private open: Open | undefined
  private inFlight = new Map<string, number>()
  private lastUsage: StreamUsage | undefined
  private models: LocalModel[] = []
  private ready!: Promise<void>
  private resolveDone!: () => void
  readonly done = new Promise<void>((res) => {
    this.resolveDone = res
  })

  constructor(
    private opts: StartChatOptions,
    private emit: Emit,
    private log: (s: string) => void,
    readonly gen: number,
    private onChange: () => void = () => {},
  ) {
    this.chatId = opts.chatId
    this.lastModel = opts.model && opts.model !== 'default' ? opts.model : undefined
    this.sessionId = opts.resume && !opts.fork ? opts.resume : (opts.sessionId ?? opts.chatId)
  }

  private setStatus(status: LiveChat['status']): void {
    if (this.status === status) return
    this.status = status
    this.onChange()
  }

  summary(): LiveChat {
    return {
      chatId: this.chatId,
      gen: this.gen,
      sessionId: this.sessionId,
      cwd: this.opts.cwd,
      status: this.status,
      pendingCount: 0,
      model: this.lastModel,
      permissionMode: 'default',
      holders: this.holders.size,
      engine: 'local',
    }
  }

  attachInfo(): AttachResult {
    return { ...this.summary(), pending: [], replay: [], inFlight: [...this.inFlight].map(([id, at]) => ({ id, at })) }
  }

  pendingRequests(): PermissionRequest[] {
    return []
  }

  private get sid(): string {
    return this.sessionId ?? this.chatId
  }

  private forward(m: Json): void {
    this.lastActivity = Date.now()
    if (this.closed) return
    this.emit('agent:event', { chatId: this.chatId, gen: this.gen, message: m })
  }

  start(): void {
    this.ready = this.init()
    this.ready.catch(() => {
      /* reported through chat:exit in init */
    })
  }

  private async init(): Promise<void> {
    try {
      const st = await localStatus()
      this.models = st.models
      this.lastModel = this.pickModel(this.lastModel)
      const o = this.opts
      if (o.resume) {
        const src = readLocal(o.resume)
        if (!src) throw new Error('This local chat was not found on disk.')
        if (o.fork) {
          // `resumeAt` is ignored: a fork always copies the whole chat.
          this.file = { ...src, id: this.sid, createdAt: Date.now(), updatedAt: Date.now(), messages: src.messages.map((m) => ({ ...m, session_id: this.sid })) }
          writeLocal(this.file)
        } else this.file = src
        this.lastModel = this.pickModel(this.lastModel ?? src.model)
      }
      if (this.closed) return
      this.forward({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: this.sid, model: this.lastModel ?? 'local', cwd: o.cwd, tools: ['WebSearch', 'WebFetch'], slash_commands: [] })
      this.setStatus('idle')
      void this.emitContext()
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      this.exited = true
      this.onChange()
      if (!this.closed) this.emit('chat:exit', { chatId: this.chatId, gen: this.gen, error })
      this.resolveDone()
      throw e
    }
  }

  /** `want` if the server has it, else the first loaded model, else the first one; `want` itself when the list is empty (server down). */
  private pickModel(want?: string): string | undefined {
    if (want && this.models.some((m) => m.id === want)) return want
    if (!this.models.length) return want
    return (this.models.find((m) => m.loaded) ?? this.models[0]).id
  }

  private get modelInfo(): LocalModel | undefined {
    return this.models.find((m) => m.id === this.lastModel)
  }

  respond(_requestId: string, _response: PermissionResponse): void {}

  // ---- sending ------------------------------------------------------------

  send(content: UserContent, uuid: string): void {
    this.lastActivity = Date.now()
    this.queue.push({ content, uuid })
    this.setStatus('running')
    void this.pump()
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      await this.ready
      while (!this.closed && this.queue.length) {
        const next = this.queue.shift()!
        await this.runTurn(next.content, next.uuid)
      }
    } catch {
      /* init failed: chat:exit already sent */
    } finally {
      this.pumping = false
      if (!this.closed && !this.exited) this.setStatus('idle')
    }
  }

  private ensureFile(): LocalSessionFile {
    this.file ??= { id: this.sid, cwd: this.opts.cwd, model: this.lastModel, createdAt: Date.now(), updatedAt: Date.now(), messages: [] }
    return this.file
  }

  private save(): void {
    const f = this.ensureFile()
    f.model = this.lastModel
    f.updatedAt = Date.now()
    try {
      writeLocal(f)
      this.emit('sessions:changed', null)
    } catch (e) {
      this.log(`local: saving chat failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  private line(type: 'user' | 'assistant', uuid: string, message: unknown): TranscriptMessage {
    const t: TranscriptMessage = { type, uuid, session_id: this.sid, message, parent_tool_use_id: null, parent_agent_id: null }
    this.ensureFile().messages.push(t)
    return t
  }

  private sdk(type: 'user' | 'assistant', uuid: string, message: unknown): Json {
    return { type, uuid, session_id: this.sid, parent_tool_use_id: null, message }
  }

  private streamEvent(msgId: string, event: Json): void {
    this.forward({ type: 'stream_event', uuid: randomUUID(), session_id: this.sid, parent_tool_use_id: null, api_message_id: msgId, event })
  }

  private delta(kind: 'text' | 'thinking', text: string): void {
    if (this.open && this.open.kind !== kind) this.closeOpen()
    if (!this.open) {
      const id = `${kind === 'text' ? 'txt' : 'th'}-${randomUUID()}`
      this.open = { kind, id, text: '' }
      this.streamEvent(id, { type: 'message_start', message: { id, role: 'assistant' } })
      this.streamEvent(id, { type: 'content_block_start', index: 0, content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' } })
    }
    this.open.text += text
    this.streamEvent(this.open.id, { type: 'content_block_delta', index: 0, delta: kind === 'text' ? { type: 'text_delta', text } : { type: 'thinking_delta', thinking: text } })
  }

  /** Closes the streamed message: the final assistant frame goes to the renderer and the transcript. */
  private closeOpen(): void {
    const o = this.open
    if (!o) return
    this.open = undefined
    this.streamEvent(o.id, { type: 'content_block_stop', index: 0 })
    if (o.text) {
      const message = { id: o.id, role: 'assistant', model: this.lastModel ?? 'local', content: [o.kind === 'text' ? { type: 'text', text: o.text } : { type: 'thinking', thinking: o.text }] }
      const uuid = randomUUID()
      this.line('assistant', uuid, message)
      this.forward(this.sdk('assistant', uuid, message))
    }
    this.streamEvent(o.id, { type: 'message_stop' })
  }

  private async runTool(name: string, args: Json | null, signal: AbortSignal): Promise<ToolText> {
    if (!args) return { text: 'The tool arguments were not valid JSON. Call the tool again with a valid JSON object.', isError: true }
    if (name === 'web_search') return webSearchTool(String(args.query ?? ''), 8, signal)
    if (name === 'web_fetch') return webFetch(String(args.url ?? ''), signal)
    return { text: `Unknown tool "${name}". Available tools: web_search, web_fetch.`, isError: true }
  }

  private async runTurn(content: UserContent, uuid: string): Promise<void> {
    const started = Date.now()
    this.interrupted = false
    const f = this.ensureFile()
    const blocks: ContentBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    this.line('user', uuid, { role: 'user', content: blocks })
    if (!f.title) f.title = titleFrom(firstUserText(f.messages))
    this.save()

    const ac = (this.abort = new AbortController())
    let finalText = ''
    let numTurns = 0
    let error: string | undefined
    try {
      for (let round = 0; ; round++) {
        const withTools = round < MAX_TOOL_ROUNDS
        const messages = [{ role: 'system', content: systemPrompt() }, ...toOpenAI(f.messages, !!this.modelInfo?.vision)]
        numTurns++
        const res = await chatStream({ model: this.lastModel ?? '', messages, ...(withTools ? { tools: TOOLS } : {}) }, ac.signal, {
          onText: (s) => this.delta('text', s),
          onReasoning: (s) => this.delta('thinking', s),
        })
        if (res.usage) this.lastUsage = res.usage
        if (res.text) finalText = res.text
        this.closeOpen()
        if (!withTools || res.finishReason !== 'tool_calls' || !res.toolCalls.length) break
        // Tool calls: one tool_use message each, each followed by its tool_result.
        for (const call of res.toolCalls) {
          const id = call.id || `call_${randomUUID().slice(0, 12)}`
          let args: Json | null = null
          try {
            const parsed = JSON.parse(call.arguments || '{}')
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Json
          } catch {
            /* malformed: reported to the model */
          }
          const msg = { id, role: 'assistant', model: this.lastModel ?? 'local', content: [{ type: 'tool_use', id, name: TOOL_USE_NAME[call.name] ?? call.name, input: args ?? {} }] }
          const au = randomUUID()
          this.line('assistant', au, msg)
          this.inFlight.set(id, Date.now())
          this.forward(this.sdk('assistant', au, msg))
          const r = await this.runTool(call.name, args, ac.signal)
          this.inFlight.delete(id)
          const ru = { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: r.text, is_error: r.isError }] }
          const uu = randomUUID()
          this.line('user', uu, ru)
          this.forward(this.sdk('user', uu, ru))
          if (ac.signal.aborted) throw new DOMException('aborted', 'AbortError')
        }
        this.save()
      }
    } catch (e) {
      this.closeOpen()
      if (ac.signal.aborted || (e instanceof Error && e.name === 'AbortError')) this.interrupted = true
      else error = this.explain(e)
    } finally {
      this.abort = undefined
      this.inFlight.clear()
    }
    this.save()
    const u = this.lastUsage
    this.forward({
      type: 'result',
      subtype: error || this.interrupted ? 'error_during_execution' : 'success',
      is_error: !!error || this.interrupted,
      ...(error ? { errors: [error] } : { result: finalText }),
      uuid: randomUUID(),
      session_id: this.sid,
      duration_ms: Date.now() - started,
      duration_api_ms: Date.now() - started,
      num_turns: numTurns,
      total_cost_usd: 0,
      usage: { input_tokens: u?.promptTokens ?? 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: u?.completionTokens ?? 0 },
    })
    void this.emitContext()
  }

  private explain(e: unknown): string {
    const msg = e instanceof Error ? e.message : String(e)
    const cause = (e as { cause?: { code?: string } } | undefined)?.cause?.code
    if (e instanceof TypeError && (/fetch failed|network/i.test(msg) || cause === 'ECONNREFUSED' || cause === 'ENOTFOUND')) {
      return `LM Studio isn't running at ${localUrl()}. Start its server (\`lms server start\`) and try again.`
    }
    this.log(`local turn failed: ${msg}`)
    return msg
  }

  async interrupt(): Promise<void> {
    this.queue.length = 0
    this.abort?.abort()
  }

  async setModel(model?: string): Promise<void> {
    this.lastModel = model && model !== 'default' ? model : this.pickModel(undefined)
    this.onChange()
  }

  async setEffort(_effort?: string): Promise<void> {}
  async setPermissionMode(_mode: string): Promise<void> {}

  async emitContext(): Promise<void> {
    const info = this.modelInfo
    const max = info?.loadedContextLength ?? info?.contextLength
    const u = this.lastUsage
    if (!u || !max) return
    const used = u.promptTokens + u.completionTokens
    const c: ChatContext = { chatId: this.chatId, model: this.lastModel ?? 'local', totalTokens: used, maxTokens: max, percentage: Math.min(100, (used / max) * 100), categories: [{ name: 'Messages', tokens: used, kind: 'used' }] }
    this.emit('chat:context', c)
  }

  async listModels(): Promise<ModelChoice[]> {
    const st = await localStatus()
    return st.models.map((m) => ({ value: m.id, displayName: m.id, description: [m.vision ? 'Vision' : '', m.loaded ? 'loaded' : '', m.loadedContextLength ?? m.contextLength ? `${Math.round((m.loadedContextLength ?? m.contextLength!) / 1000)}k context` : ''].filter(Boolean).join(' · ') || undefined }))
  }

  async listCommands(): Promise<SlashCommandInfo[]> {
    return []
  }
  async listAgents(): Promise<AgentChoice[]> {
    return []
  }
  async fileSuggestions(_query: string): Promise<string[]> {
    return []
  }
  async mcpStatus(): Promise<McpServerInfo[]> {
    return []
  }
  async toggleMcp(_name: string, _enabled: boolean): Promise<void> {}
  async reconnectMcp(_name: string): Promise<void> {}
  async mcpAuthenticate(_name: string): Promise<McpAuthResult> {
    return { callbackExpected: false, error: 'Not supported for local chats' }
  }
  async mcpAuthCallback(_name: string, _callbackUrl: string): Promise<string | null> {
    return 'Not supported for local chats'
  }
  async warmCache(): Promise<boolean> {
    return false
  }
  async taskOutput(_taskId: string): Promise<{ output: string; total_bytes: number; truncated: boolean } | null> {
    return null
  }
  async stopTask(_taskId: string): Promise<void> {}
  async backgroundTasks(_toolUseId?: string): Promise<boolean> {
    return false
  }

  close(): Promise<void> {
    if (this.closed) return this.done
    this.closed = true
    this.queue.length = 0
    this.abort?.abort()
    this.exited = true
    this.onChange()
    this.resolveDone()
    return this.done
  }
}
