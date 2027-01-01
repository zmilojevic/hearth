// Odysseus engine (docs/odysseus.md): a project chat whose agent loop runs on the Odysseus server; Hearth is the UI.
// Same surface as ChatRunner / CodexRunner / LocalRunner; everything without an equivalent returns empty/false.
// No electron imports (bundled by scripts/odysseus-smoke.mjs).
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { AgentChoice, AttachResult, ChatContext, ContentBlock, LiveChat, McpAuthResult, McpServerInfo, ModelChoice, OdysseusMode, PermissionRequest, PermissionResponse, SlashCommandInfo, StartChatOptions, TranscriptMessage, UserContent } from '../../shared/types'
import type { Runner } from '../runnerTypes'
import { firstUserText, titleFrom } from '../chatStore'
import { endpointBase, errorOf, OdysseusError, odysseusFetch, odysseusJson, odysseusStatus, odysseusUrl, splitModel } from './client'
import { readOdysseus, writeOdysseus, type OdysseusSessionFile } from './sessions'
import { readStream } from './stream'
import { finalRest } from './final'
import { DISABLED_TOOLS, mapTool, parseArgs, readableOutput } from './tools'

type Emit = (channel: string, payload: unknown) => void
type Json = Record<string, unknown>

const CLOSE_TIMEOUT_MS = 2000
const GONE = 'This chat no longer exists in Odysseus (it was deleted there). Start a new chat.'
const DEFAULT_DENIALS = new Set(['The user declined this action.', 'Denied by the user.', ''])

interface Card {
  id: string
  tool: string
  name: string
  input: Json
}

interface Approval {
  approvalId: string
  description?: string
  canRemember: boolean
  card: Card
}

type Answer = { decision: 'approve' | 'approve_task' | 'deny'; message?: string } | 'cancel'

interface Turn {
  ac: AbortController
  /** Resolves with the run id once the stream's headers arrived ('' when there are none). */
  runId?: Promise<string>
  open: Card[]
  /** Card of an approved call: its replayed tool_start must not create a second card. */
  resumed?: Card
  /** Text streamed since the last tool call. */
  segment: string
  final?: string
  error?: string
  answer: string
  outputTokens: number
}

const textOf = (blocks: ContentBlock[]): string => blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
const quoted = (s: string): string => `> **Odysseus check:** ${s}`.split('\n').join('\n> ')

export class OdysseusRunner implements Runner {
  readonly chatId: string
  readonly holders = new Set<string>()
  sessionId: string | undefined
  status: LiveChat['status'] = 'starting'
  lastActivity = Date.now()
  exited = false
  lastModel: string | undefined
  odysseusMode: OdysseusMode
  private closed = false
  /** Set once close() gave up waiting: nothing may be written any more (the chat may be deleted next). */
  private frozen = false
  private file: OdysseusSessionFile | undefined
  private queue: { content: UserContent; uuid: string; echo?: string }[] = []
  private pumping: Promise<void> | undefined
  private turn: Turn | undefined
  /** A stop request that has not been answered yet. */
  private stopping: Promise<void> | undefined
  private pending: { payload: PermissionRequest; resolve: (a: Answer) => void } | undefined
  private block: { kind: 'text' | 'thinking'; id: string; text: string } | undefined
  private inFlight = new Map<string, number>()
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
    private chatsDir = '',
  ) {
    this.chatId = opts.chatId
    this.lastModel = opts.model && opts.model !== 'default' ? opts.model : undefined
    this.odysseusMode = opts.odysseusMode ?? 'auto'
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
      pendingCount: this.pending ? 1 : 0,
      model: this.lastModel,
      permissionMode: 'default',
      holders: this.holders.size,
      engine: 'odysseus',
      odysseusMode: this.odysseusMode,
    }
  }

  attachInfo(): AttachResult {
    return { ...this.summary(), pending: this.pendingRequests(), replay: [], inFlight: [...this.inFlight].map(([id, at]) => ({ id, at })) }
  }

  pendingRequests(): PermissionRequest[] {
    return this.pending ? [this.pending.payload] : []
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
      const o = this.opts
      if (this.chatsDir && resolve(o.cwd) === resolve(this.chatsDir)) throw new Error('Odysseus chats need a project folder.')
      const st = await odysseusStatus()
      if (o.resume) {
        const src = readOdysseus(o.resume)
        if (!src) throw new Error('This Odysseus chat was not found on disk.')
        // `resumeAt` is ignored: a fork always copies the whole chat.
        if (o.fork) this.file = await this.fork(src)
        else this.file = src
        this.lastModel ??= src.model
      }
      // An unreachable server keeps the wanted model; the first send reports the problem.
      if (st.models.length && !st.models.some((m) => m.id === this.lastModel)) this.lastModel = st.defaultModel ?? st.models[0].id
      if (this.closed) return
      this.forward({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: this.sid, model: this.lastModel ?? 'odysseus', cwd: o.cwd, tools: ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch'], slash_commands: [] })
      this.setStatus('idle')
      void this.emitContext()
    } catch (e) {
      const error = this.explain(e)
      this.exited = true
      this.onChange()
      if (!this.closed) this.emit('chat:exit', { chatId: this.chatId, gen: this.gen, error })
      this.resolveDone()
      throw e
    }
  }

  private async fork(src: OdysseusSessionFile): Promise<OdysseusSessionFile> {
    let remoteId: string | undefined
    if (src.remoteId) {
      try {
        const res = await odysseusJson<{ id: string }>(`/api/session/${encodeURIComponent(src.remoteId)}/fork`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keep_count: 1_000_000 }),
        })
        remoteId = res.id
      } catch (e) {
        throw e instanceof OdysseusError && e.status === 404 ? new Error(GONE) : e
      }
      // A fork does not inherit the folder.
      await odysseusJson(`/api/session/${encodeURIComponent(remoteId)}`, { method: 'PATCH', body: new URLSearchParams({ cwd: this.opts.cwd }) }).catch(() => {})
    }
    const f: OdysseusSessionFile = { ...src, id: this.sid, remoteId, createdAt: Date.now(), updatedAt: Date.now(), messages: src.messages.map((m) => ({ ...m, session_id: this.sid })) }
    writeOdysseus(f)
    return f
  }

  // ---- approvals ----------------------------------------------------------

  respond(requestId: string, response: PermissionResponse): void {
    const p = this.pending
    if (!p || p.payload.requestId !== requestId) return
    if (response.behavior === 'allow') this.settle({ decision: response.remember && p.payload.canRemember ? 'approve' : 'approve_task' })
    else this.settle({ decision: 'deny', message: DEFAULT_DENIALS.has(response.message.trim()) ? undefined : response.message.trim() })
  }

  /** Removes the card everywhere and wakes the turn waiting for it. */
  private settle(answer: Answer): void {
    const p = this.pending
    if (!p) return
    this.pending = undefined
    this.lastActivity = Date.now()
    this.emit('permission:cancel', { chatId: this.chatId, requestId: p.payload.requestId })
    this.onChange()
    p.resolve(answer)
  }

  /** Nothing is ever approved without the user's answer, in any mode. */
  private ask(a: Approval): Promise<Answer> {
    const payload: PermissionRequest = { chatId: this.chatId, requestId: `ody-${randomUUID()}`, toolName: a.card.name, input: a.card.input, toolUseID: a.card.id, suggestions: [], canRemember: a.canRemember, decisionReason: a.description }
    return new Promise<Answer>((res) => {
      this.pending = { payload, resolve: res }
      this.emit('permission:request', payload)
      this.onChange()
    })
  }

  // ---- sending ------------------------------------------------------------

  send(content: UserContent, uuid: string): void {
    this.lastActivity = Date.now()
    this.queue.push({ content, uuid })
    this.setStatus('running')
    this.pump()
  }

  private pump(): void {
    if (this.pumping) return
    this.pumping = (async () => {
      try {
        await this.ready
        while (!this.closed && this.queue.length) {
          const next = this.queue.shift()!
          await this.runTurn(next.content, next.uuid, next.echo)
        }
      } catch (e) {
        this.log(`odysseus: ${e instanceof Error ? e.message : String(e)}`)
      } finally {
        this.pumping = undefined
        if (!this.closed && !this.exited) this.setStatus('idle')
      }
    })()
  }

  private ensureFile(): OdysseusSessionFile {
    this.file ??= { id: this.sid, cwd: this.opts.cwd, model: this.lastModel, createdAt: Date.now(), updatedAt: Date.now(), messages: [] }
    return this.file
  }

  private save(): void {
    if (this.frozen) return
    const f = this.ensureFile()
    f.model = this.lastModel
    f.updatedAt = Date.now()
    // A rename from the sidebar writes the file while this runner holds its own copy.
    f.customTitle = readOdysseus(f.id)?.customTitle ?? f.customTitle
    try {
      writeOdysseus(f)
      this.emit('sessions:changed', null)
    } catch (e) {
      this.log(`odysseus: saving chat failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  private line(type: 'user' | 'assistant', message: unknown, uuid: string = randomUUID()): Json {
    const t: TranscriptMessage = { type, uuid, session_id: this.sid, message, parent_tool_use_id: null, parent_agent_id: null }
    this.ensureFile().messages.push(t)
    return { type, uuid, session_id: this.sid, parent_tool_use_id: null, message }
  }

  private streamEvent(msgId: string, event: Json): void {
    this.forward({ type: 'stream_event', uuid: randomUUID(), session_id: this.sid, parent_tool_use_id: null, api_message_id: msgId, event })
  }

  private delta(kind: 'text' | 'thinking', text: string): void {
    if (this.block && this.block.kind !== kind) this.closeBlock()
    if (!this.block) {
      const id = `${kind === 'text' ? 'txt' : 'th'}-${randomUUID()}`
      this.block = { kind, id, text: '' }
      this.streamEvent(id, { type: 'message_start', message: { id, role: 'assistant' } })
      this.streamEvent(id, { type: 'content_block_start', index: 0, content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' } })
    }
    this.block.text += text
    this.streamEvent(this.block.id, { type: 'content_block_delta', index: 0, delta: kind === 'text' ? { type: 'text_delta', text } : { type: 'thinking_delta', thinking: text } })
  }

  /** Closes the streamed message: the final assistant frame goes to the renderer and the transcript. */
  private closeBlock(): void {
    const o = this.block
    if (!o) return
    this.block = undefined
    this.streamEvent(o.id, { type: 'content_block_stop', index: 0 })
    if (o.text.trim()) {
      const content = [o.kind === 'text' ? { type: 'text', text: o.text } : { type: 'thinking', thinking: o.text }]
      this.forward(this.line('assistant', { id: o.id, role: 'assistant', model: this.lastModel ?? 'odysseus', content }))
    }
    this.streamEvent(o.id, { type: 'message_stop' })
  }

  private openCard(t: Turn, tool: string, args: Json): Card {
    this.closeBlock()
    t.segment = ''
    const card: Card = { id: `ody_${randomUUID().slice(0, 12)}`, tool, ...mapTool(tool, args, this.opts.cwd) }
    this.forward(this.line('assistant', { id: card.id, role: 'assistant', model: this.lastModel ?? 'odysseus', content: [{ type: 'tool_use', id: card.id, name: card.name, input: card.input }] }))
    this.inFlight.set(card.id, Date.now())
    t.open.push(card)
    return card
  }

  private closeCard(card: Card, text: string, isError: boolean): void {
    this.inFlight.delete(card.id)
    this.forward(this.line('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: card.id, content: text, is_error: isError }] }))
    this.save()
  }

  /** Takes the oldest open card of that tool (there are no tool ids). */
  private takeCard(t: Turn, tool: string): Card | undefined {
    const i = t.open.findIndex((c) => c.tool === tool)
    return i < 0 ? undefined : t.open.splice(i, 1)[0]
  }

  private async runTurn(content: UserContent, uuid: string, echo?: string): Promise<void> {
    const started = Date.now()
    const blocks: ContentBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    // A prompt this runner made itself (denial feedback) still needs its bubble.
    if (echo !== undefined && !this.closed) this.emit('chat:remoteMessage', { chatId: this.chatId, uuid, text: echo, origin: 'odysseus' })
    const f = this.ensureFile()
    this.line('user', { role: 'user', content: blocks }, uuid)
    if (!f.title) f.title = titleFrom(firstUserText(f.messages))
    this.save()

    const t: Turn = (this.turn = { ac: new AbortController(), open: [], segment: '', answer: '', outputTokens: 0 })
    let interrupted = false
    try {
      const remoteId = await this.ensureRemote(t)
      await this.setPolicy(remoteId, t)
      const attachments = await this.upload(blocks, t)
      const fields: Record<string, string> = {
        message: textOf(blocks),
        session: remoteId,
        mode: 'agent',
        workspace: this.opts.cwd,
        allow_bash: 'true',
        allow_web_search: 'true',
        disabled_tools: JSON.stringify(DISABLED_TOOLS),
        ...(attachments.length ? { attachments: JSON.stringify(attachments) } : {}),
      }
      let extra: Record<string, string> = {}
      for (;;) {
        const approval = await this.stream(t, { ...fields, ...extra })
        if (!approval) break
        this.save()
        // Interrupted right as the request arrived: never show the card.
        const answer = t.ac.signal.aborted ? 'cancel' : await this.ask(approval)
        if (answer === 'cancel') {
          await this.deny(fields, approval.approvalId)
          this.closeCard(approval.card, 'Interrupted.', true)
          break
        }
        if (answer.decision === 'deny') {
          await this.deny(fields, approval.approvalId)
          this.closeCard(approval.card, 'Denied by the user.', true)
          if (answer.message) this.queue.unshift({ content: answer.message, uuid: randomUUID(), echo: answer.message })
          break
        }
        t.resumed = approval.card
        t.open.push(approval.card)
        extra = { message: '', tool_approval_id: approval.approvalId, tool_approval_decision: answer.decision }
      }
    } catch (e) {
      if (!t.ac.signal.aborted) t.error = this.explain(e)
    } finally {
      interrupted = t.ac.signal.aborted
      this.closeBlock()
      for (const c of t.open.splice(0)) this.closeCard(c, interrupted ? 'Interrupted.' : 'No result (the turn ended).', true)
      this.turn = undefined
      this.inFlight.clear()
    }
    if (!interrupted) this.finalText(t)
    if (f.lastUsage) f.lastUsage.output = t.outputTokens
    this.save()
    const failed = !!t.error || interrupted
    this.forward({
      type: 'result',
      subtype: failed ? 'error_during_execution' : 'success',
      is_error: failed,
      ...(t.error ? { errors: [t.error] } : { result: t.answer }),
      uuid: randomUUID(),
      session_id: this.sid,
      duration_ms: Date.now() - started,
      duration_api_ms: Date.now() - started,
      num_turns: 1,
      total_cost_usd: 0,
      usage: { input_tokens: f.lastUsage?.input ?? 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: t.outputTokens },
    })
    void this.emitContext()
  }

  /** The server's `final_response` replaces the streamed answer and often only appends a checker sentence to it. */
  private finalText(t: Turn): void {
    const streamed = t.segment.trim()
    const final = t.final?.trim()
    t.answer = streamed
    if (!final || final === streamed) return
    const say = (text: string): void => {
      const id = `txt-${randomUUID()}`
      this.forward(this.line('assistant', { id, role: 'assistant', model: this.lastModel ?? 'odysseus', content: [{ type: 'text', text }] }))
    }
    if (!streamed) {
      say(final)
      t.answer = final
      return
    }
    const rest = finalRest(final, streamed)
    if (rest) say(quoted(rest))
  }

  private async ensureRemote(t: Turn): Promise<string> {
    const f = this.ensureFile()
    const st = await odysseusStatus()
    if (!st.available) throw new OdysseusError(st.error ?? `Odysseus isn't reachable at ${st.url}.`)
    if (!this.lastModel || (st.models.length && !st.models.some((m) => m.id === this.lastModel))) this.lastModel = st.defaultModel ?? st.models[0]?.id
    if (!this.lastModel) throw new OdysseusError('No Odysseus model is online. Start one and try again.')
    const { endpointId, model } = splitModel(this.lastModel)
    if (!f.remoteId) {
      const res = await odysseusJson<{ id: string }>('/api/session', {
        method: 'POST',
        body: new URLSearchParams({ name: f.customTitle ?? f.title ?? 'Hearth chat', endpoint_id: endpointId, model, cwd: this.opts.cwd }),
        signal: t.ac.signal,
      })
      f.remoteId = res.id
      f.remoteModel = this.lastModel
      this.save()
    } else if (f.remoteModel !== this.lastModel) {
      await this.gone(() =>
        odysseusJson(`/api/session/${encodeURIComponent(f.remoteId!)}`, {
          method: 'PATCH',
          body: new URLSearchParams({ model, endpoint_id: endpointId, endpoint_url: endpointBase(endpointId) }),
          signal: t.ac.signal,
        }),
      )
      f.remoteModel = this.lastModel
    }
    return f.remoteId
  }

  private async gone<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (e) {
      if (e instanceof OdysseusError && e.status === 404) throw new OdysseusError(GONE, 404)
      throw e
    }
  }

  /** Grants expire, so the mode is applied before every user turn. */
  private async setPolicy(remoteId: string, t: Turn): Promise<void> {
    const mode = this.odysseusMode
    const body =
      mode === 'yolo'
        ? { mode, workspace: this.opts.cwd, permissions: ['workspace', 'network', 'personal'], lifetime_minutes: 240 }
        : mode === 'auto'
          ? { mode, workspace: this.opts.cwd, lifetime_minutes: 720 }
          : { mode }
    await this.gone(() =>
      odysseusJson(`/api/sessions/${encodeURIComponent(remoteId)}/execution-policy`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: t.ac.signal }),
    )
  }

  private async upload(blocks: ContentBlock[], t: Turn): Promise<string[]> {
    const images = blocks.flatMap((b) => (b.type === 'image' ? [b.source] : []))
    if (!images.length) return []
    const form = new FormData()
    images.forEach((s, i) => form.append('files', new Blob([Buffer.from(s.data, 'base64')], { type: s.media_type }), `image-${i + 1}.${s.media_type.split('/')[1] ?? 'png'}`))
    const res = await odysseusJson<{ files?: { id: string }[] }>('/api/upload', { method: 'POST', body: form, signal: t.ac.signal }, 60_000)
    const ids = (res.files ?? []).map((x) => x.id)
    if (ids.length !== images.length) throw new OdysseusError('Odysseus did not accept the attached image.')
    return ids
  }

  /** Runs one response stream; resolves with the approval it stopped at, if any. */
  private async stream(t: Turn, fields: Record<string, string>): Promise<Approval | undefined> {
    let gotId!: (id: string) => void
    t.runId = new Promise<string>((res) => (gotId = res))
    let approval: Approval | undefined
    try {
      const res = await odysseusFetch('/api/chat_stream', { method: 'POST', body: new URLSearchParams(fields), signal: t.ac.signal })
      gotId(res.headers.get('x-odysseus-run-id') ?? '')
      if (!res.ok || !res.body) {
        if (res.status === 404) throw new OdysseusError(GONE, 404)
        if (res.status === 409 && fields.tool_approval_id) {
          throw new OdysseusError(`That approval is no longer valid (expired or already used); nothing ran. Send a message to try again. ${(await errorOf(res)).message}`, 409)
        }
        throw await errorOf(res)
      }
      await readStream(res.body, (e) => {
        approval = this.onEvent(t, e, approval)
      })
    } finally {
      gotId('')
      this.closeBlock()
    }
    return approval
  }

  private approvalOf(t: Turn, ask: any, tool?: string): Approval | undefined {
    if (ask?.kind !== 'tool_approval' || !ask.approval_id) return undefined
    const name = String(tool ?? ask.action?.tool ?? '')
    const card = this.takeCard(t, name) ?? this.openCard(t, name, parseArgs(ask.action?.content))
    // The card waits outside `open` until the user answers.
    const i = t.open.indexOf(card)
    if (i >= 0) t.open.splice(i, 1)
    const options: any[] = Array.isArray(ask.options) ? ask.options : []
    return { approvalId: String(ask.approval_id), description: ask.description, canRemember: options.some((o) => o?.value === 'approve'), card }
  }

  private onEvent(t: Turn, e: any, approval: Approval | undefined): Approval | undefined {
    this.lastActivity = Date.now()
    if (!e.type) {
      // After an approval request the server only streams the question itself as junk text.
      if (approval || typeof e.delta !== 'string' || !e.delta) return approval
      if (e.thinking) this.delta('thinking', e.delta)
      else {
        this.delta('text', e.delta)
        t.segment += e.delta
      }
      return approval
    }
    switch (e.type) {
      case 'tool_start': {
        const resumed = e.approved && t.resumed?.tool === e.tool ? t.resumed : undefined
        if (resumed) {
          t.resumed = undefined
          this.inFlight.set(resumed.id, Date.now())
        } else this.openCard(t, String(e.tool), parseArgs(e.command))
        break
      }
      case 'tool_output': {
        if (e.blocked && e.ask_user?.kind === 'tool_approval') return approval ?? this.approvalOf(t, e.ask_user, String(e.tool))
        let card = this.takeCard(t, String(e.tool))
        if (!card) {
          // Calls deferred behind an approval never started.
          if (e.deferred) break
          this.openCard(t, String(e.tool), parseArgs(e.command))
          card = this.takeCard(t, String(e.tool))!
        }
        const isError = !!e.error || !!e.blocked || (typeof e.exit_code === 'number' && e.exit_code !== 0)
        this.closeCard(card, readableOutput(e.output ?? e.error), isError)
        break
      }
      case 'ask_user':
        return approval ?? this.approvalOf(t, e.data)
      case 'final_response':
        if (!approval && typeof e.content === 'string') t.final = e.content
        break
      case 'metrics': {
        const d = e.data ?? {}
        t.outputTokens += Number(d.output_tokens) || 0
        const input = Number(d.last_request_tokens ?? d.input_tokens) || 0
        const f = this.ensureFile()
        if (input) f.lastUsage = { input, output: t.outputTokens, contextLength: Number(d.context_length) || f.lastUsage?.contextLength }
        break
      }
      case 'error':
        t.error = String(e.error)
        break
    }
    return approval
  }

  /** Best effort: the server only resolves the approval, no model turn follows. */
  private async deny(fields: Record<string, string>, approvalId: string): Promise<void> {
    try {
      const res = await odysseusFetch('/api/chat_stream', {
        method: 'POST',
        body: new URLSearchParams({ ...fields, message: '', tool_approval_id: approvalId, tool_approval_decision: 'deny' }),
        signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS),
      })
      await res.text()
    } catch (e) {
      this.log(`odysseus: deny failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  private explain(e: unknown): string {
    const msg = e instanceof Error ? e.message : String(e)
    const cause = (e as { cause?: { code?: string } } | undefined)?.cause?.code
    if (e instanceof TypeError && (/fetch failed|terminated|network/i.test(msg) || cause === 'ECONNREFUSED')) {
      return `Odysseus isn't reachable at ${odysseusUrl()}. Start it and try again.`
    }
    this.log(`odysseus: ${msg}`)
    return msg
  }

  /** Aborting the request alone leaves the run going on the server, so stop it there too. */
  private async stopRun(t: Turn): Promise<void> {
    const remoteId = this.file?.remoteId
    const pendingId = t.runId
    // The run id is in the response headers; give a just-sent request a moment to deliver them.
    const runId = pendingId ? await Promise.race([pendingId, new Promise<string>((r) => setTimeout(r, 1000, ''))]) : ''
    t.ac.abort()
    if (!remoteId || !pendingId) return
    try {
      await odysseusJson(`/api/chat/stop/${encodeURIComponent(remoteId)}`, { method: 'POST', headers: runId ? { 'X-Odysseus-Run-Id': runId } : {} }, CLOSE_TIMEOUT_MS)
    } catch (e) {
      this.log(`odysseus: stop failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  async interrupt(): Promise<void> {
    this.queue.length = 0
    const t = this.turn
    if (!t) return
    if (this.pending) {
      // Mark the turn aborted first, so the waiting loop ends as interrupted.
      t.ac.abort()
      this.settle('cancel')
    } else {
      const stop = (this.stopping = this.stopRun(t).finally(() => {
        if (this.stopping === stop) this.stopping = undefined
      }))
      await stop
    }
  }

  async setModel(model?: string): Promise<void> {
    if (model && model !== 'default') this.lastModel = model
    else this.lastModel = (await odysseusStatus()).defaultModel ?? this.lastModel
    this.onChange()
  }

  async setEffort(_effort?: string): Promise<void> {}

  /** Applies from the next turn; a pending approval still needs the user's answer. */
  async setPermissionMode(mode: string): Promise<void> {
    if (mode !== 'ask' && mode !== 'auto' && mode !== 'yolo') return
    this.odysseusMode = mode
    this.onChange()
  }

  async emitContext(): Promise<void> {
    const u = this.file?.lastUsage
    if (!u?.contextLength || this.closed) return
    const c: ChatContext = { chatId: this.chatId, model: this.lastModel ?? 'odysseus', totalTokens: u.input, maxTokens: u.contextLength, percentage: Math.min(100, (u.input / u.contextLength) * 100), categories: [{ name: 'Messages', tokens: u.input, kind: 'used' }] }
    this.emit('chat:context', c)
  }

  async listModels(): Promise<ModelChoice[]> {
    const st = await odysseusStatus()
    return st.models.map((m) => ({ value: m.id, displayName: m.label, description: m.endpoint }))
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
    return { callbackExpected: false, error: 'Not supported for Odysseus chats' }
  }
  async mcpAuthCallback(_name: string, _callbackUrl: string): Promise<string | null> {
    return 'Not supported for Odysseus chats'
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

  /** A turn is running or waiting for an approval, or a stop is still on its way to the server. */
  get busy(): boolean {
    return !!this.pumping || !!this.stopping
  }

  /** Stops a running turn and waits briefly for it to save, so a delete that follows is not undone by a late write. */
  close(): Promise<void> {
    if (this.closed) return this.done
    const running = this.pumping
    const stopped = Promise.all([this.stopping, this.interrupt()])
    this.closed = true
    this.exited = true
    this.onChange()
    const finished = Promise.all([stopped, running]).then(() => undefined)
    void Promise.race([finished, new Promise<void>((r) => setTimeout(r, CLOSE_TIMEOUT_MS).unref?.())])
      .catch(() => {})
      .then(() => {
        this.frozen = true
        this.resolveDone()
      })
    return this.done
  }
}
