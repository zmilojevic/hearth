import {
  query,
  createSdkMcpServer,
  tool,
  renameSession,
  type Query,
  type SDKUserMessage,
  type SDKMessage,
  type CanUseTool,
  type StopHookInput,
  type Options,
  type PermissionResult,
  type PermissionUpdate,
} from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { CHATS_DIR } from './paths'
import { claudeExecutable } from './claudeBin'
import { accountEnv, activeAccount, ensureAccountDir, resolveAccount } from './accounts'
import type { Runner } from './runnerTypes'
import { transcriptSchedules } from './sessionMeta'
import type { CodexPool } from './codex/accounts'
import { CodexRunner } from './codex/runner'
import { LocalRunner } from './local/runner'
import { OdysseusRunner } from './odysseus/runner'
import type { StartChatOptions, LiveChat, AttachResult, PermissionRequest, PermissionResponse, PermissionMode, ModelChoice, EffortLevel, SlashCommandInfo, AgentChoice, UserContent, McpServerInfo, McpAuthResult, RewindFilesResult, ChatSchedule } from '../shared/types'

/** Minimal push-based async iterable used as the streaming prompt. */
class PushQueue<T> implements AsyncIterable<T> {
  private items: T[] = []
  private waiters: ((r: IteratorResult<T>) => void)[] = []
  private closed = false

  push(item: T): void {
    if (this.closed) return
    const w = this.waiters.shift()
    if (w) w({ value: item, done: false })
    else this.items.push(item)
  }

  close(): void {
    this.closed = true
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolve) => this.waiters.push(resolve))
      },
    }
  }
}

interface PendingPermission {
  resolve: (r: PermissionResult) => void
  input: Record<string, unknown>
  suggestions: PermissionUpdate[]
  /** The payload emitted as `permission:request`, kept for late-attaching clients. */
  payload: PermissionRequest
}

/** Remote-control tap (see remote.ts): lets a RemoteBridge mirror this runner to claude.ai. All optional-call, never throws into the runner. */
export interface RemoteHooks {
  /** Every SDKMessage the runner forwards to the renderer. */
  message(m: SDKMessage): void
  /** A message was queued for the CLI from the local UI (not from claude.ai). */
  userSent(content: UserContent, uuid: string): void
  permissionRequest(req: { requestId: string; toolName: string; input: Record<string, unknown>; toolUseID: string; suggestions: PermissionUpdate[]; decisionReason?: string; blockedPath?: string }): void
  /** A pending permission was answered locally or cancelled. */
  permissionDone(requestId: string): void
  /** The runner is closing / its CLI loop ended. */
  closed(): void
}

export type Emit = (channel: string, payload: unknown) => void

/** System prompt of the general chats: a claude.ai-style assistant with web access, no coding-agent framing. */
function chatSystemPrompt(): string {
  const date = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  return [
    'You are Claude, an AI assistant made by Anthropic, chatting with the user in the general chat window of their desktop app (like claude.ai).',
    'This is not a coding session and there is no project folder.',
    'Be helpful, direct and conversational; use Markdown (lists, tables, code blocks) where it helps and keep simple answers short.',
    'You can search the web with WebSearch and read pages with WebFetch: use them when a question needs current or specific facts you are unsure of (news, prices, versions, documentation, anything after your training data), not for things you already know well, and cite the sources you relied on as Markdown links.',
    `The current date is ${date}.`,
  ].join(' ')
}

export class ChatRunner implements Runner {
  readonly chatId: string
  /** Claude account this runner (and its CLI process) belongs to; fixed at creation. */
  readonly account: string
  private queue = new PushQueue<SDKUserMessage>()
  private q: Query | null = null
  private abort = new AbortController()
  private pending = new Map<string, PendingPermission>()
  private closed = false
  private sentInitContext = false
  /** Client ids ('desktop', 'phone:<id>') that use this runner; it closes when the last one releases it. */
  readonly holders = new Set<string>()
  sessionId: string | undefined
  status: LiveChat['status'] = 'starting'
  lastModel: string | undefined
  lastMode: PermissionMode
  lastActivity = Date.now()
  /** The CLI loop has ended (crash or deliberate close); the runner is dead but may still be in the registry. */
  exited = false
  private taskLog = new Map<string, any[]>()
  private lastBgTasks: any = null
  private inFlight = new Map<string, number>()
  /** Recurring cron jobs living in the CLI process. */
  private schedules: ChatSchedule[] = []
  /** A Stop hook has reported the live job list (it wins over the transcript seed). */
  private schedulesReported = false
  private startTimer: ReturnType<typeof setTimeout> | undefined
  /** Remote-control tap; set by RemoteBridge.enable. */
  remote: RemoteHooks | null = null
  private resolveDone!: () => void
  /** Resolves once the CLI process loop has ended (or at once if it never started). */
  readonly done = new Promise<void>((res) => {
    this.resolveDone = res
  })

  constructor(
    private opts: StartChatOptions,
    private emit: Emit,
    private log: (s: string) => void,
    /** Distinguishes this runner from earlier ones for the same chat. */
    readonly gen: number,
    /** Tells the registry that something shown in `summary()` changed. */
    private onChange: () => void = () => {},
  ) {
    this.chatId = opts.chatId
    this.account = resolveAccount(opts.account)
    this.sessionId = opts.resume && !opts.fork ? opts.resume : opts.resume ? opts.sessionId : (opts.sessionId ?? opts.chatId)
    this.lastModel = opts.model && opts.model !== 'default' ? opts.model : undefined
    this.lastMode = opts.permissionMode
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
      pendingCount: this.pending.size,
      model: this.lastModel,
      permissionMode: this.lastMode,
      holders: this.holders.size,
      account: this.account,
      ...(this.schedules.length ? { schedules: this.schedules } : {}),
    }
  }

  private setSchedules(list: ChatSchedule[]): void {
    if (JSON.stringify(list) === JSON.stringify(this.schedules)) return
    this.schedules = list
    this.onChange()
  }

  attachInfo(): AttachResult {
    const replay: unknown[] = []
    for (const l of this.taskLog.values()) replay.push(...l)
    if (this.lastBgTasks) replay.push(this.lastBgTasks)
    const inFlight = [...this.inFlight].map(([id, at]) => ({ id, at }))
    return { ...this.summary(), pending: this.pendingRequests(), replay, inFlight }
  }

  /** Keeps what a re-attaching renderer cannot read from the transcript: task events and running tools. */
  private trackReplay(m: any): void {
    if (m.type === 'system') {
      if (m.subtype === 'background_tasks_changed') {
        this.lastBgTasks = { ...m, _ccdAt: Date.now() }
        return
      }
      if (!['task_started', 'task_updated', 'task_progress', 'task_notification'].includes(m.subtype)) return
      const id = m.task_id
      if (typeof id !== 'string') return
      if (m.subtype === 'task_notification') {
        this.taskLog.delete(id)
        return
      }
      let l = this.taskLog.get(id)
      if (!l) {
        l = []
        this.taskLog.set(id, l)
        if (this.taskLog.size > 100) this.taskLog.delete(this.taskLog.keys().next().value as string)
      }
      const stamped = { ...m, _ccdAt: Date.now() }
      if (m.subtype === 'task_progress') {
        const i = l.findIndex((x) => x.subtype === 'task_progress')
        if (i >= 0) l.splice(i, 1)
      }
      l.push(stamped)
      if (l.length > 50) l.shift()
    } else if (m.type === 'assistant' && !m.parent_tool_use_id) {
      for (const b of m.message?.content ?? []) if (b?.type === 'tool_use' && typeof b.id === 'string' && !this.inFlight.has(b.id)) this.inFlight.set(b.id, Date.now())
    } else if (m.type === 'user' && !m.parent_tool_use_id) {
      if (Array.isArray(m.message?.content)) for (const b of m.message.content) if (b?.type === 'tool_result') this.inFlight.delete(b.tool_use_id)
    } else if (m.type === 'result') {
      this.inFlight.clear()
    }
  }

  pendingRequests(): PermissionRequest[] {
    return [...this.pending.values()].map((p) => p.payload)
  }

  start(): void {
    const canUseTool: CanUseTool = (toolName, input, o) =>
      new Promise<PermissionResult>((resolve) => {
        const suggestions = (o.suggestions ?? []) as PermissionUpdate[]
        const payload: PermissionRequest = {
          chatId: this.chatId,
          requestId: o.requestId,
          toolName,
          input,
          toolUseID: o.toolUseID,
          suggestions,
          canRemember: !o.suppressAlwaysAllowRule && suggestions.some((s) => (s as any).destination === 'localSettings'),
          decisionReason: o.decisionReason,
          blockedPath: o.blockedPath,
        }
        this.pending.set(o.requestId, { resolve, input, suggestions, payload })
        this.lastActivity = Date.now()
        this.emit('permission:request', payload)
        this.onChange()
        this.remote?.permissionRequest({ requestId: o.requestId, toolName, input, toolUseID: o.toolUseID, suggestions, decisionReason: o.decisionReason, blockedPath: o.blockedPath })
        o.signal.addEventListener('abort', () => {
          if (!this.pending.has(o.requestId)) return
          this.pending.delete(o.requestId)
          this.emit('permission:cancel', { chatId: this.chatId, requestId: o.requestId })
          this.onChange()
          this.remote?.permissionDone(o.requestId)
          resolve({ behavior: 'deny', message: 'Request cancelled' })
        })
      })

    // In-process MCP server: lets the agent rename its own chat and open new ones.
    const hearth = createSdkMcpServer({
      name: 'hearth',
      version: '1',
      tools: [
        tool(
          'rename_chat',
          'Rename this chat (the title shown in the Hearth sidebar and top bar). Use when the user asks you to rename or retitle the chat. Keep titles short (2-8 words), no quotes or trailing punctuation.',
          { title: z.string().min(1).max(120).describe('New chat title, short (a few words)') },
          async (args) => {
            try {
              const title = String(args.title ?? '').replace(/\s+/g, ' ').trim()
              if (!title) return { content: [{ type: 'text' as const, text: 'Title is empty' }], isError: true }
              if (!this.sessionId) return { content: [{ type: 'text' as const, text: 'No session yet' }], isError: true }
              await renameSession(this.sessionId, title, { dir: this.opts.cwd })
              this.emit('sessions:changed', null)
              return { content: [{ type: 'text' as const, text: `Chat renamed to "${title}"` }] }
            } catch (e) {
              return { content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }], isError: true }
            }
          },
        ),
        tool(
          'new_chat',
          'Open a new Hearth chat (Claude) in a folder and send it a first message, so a separate session starts working on it in the background. The user stays in the current chat; the new one appears in the Hearth sidebar.',
          {
            cwd: z.string().min(1).describe('Absolute path of an existing directory the new chat runs in'),
            prompt: z.string().min(1).describe("The new chat's first user message"),
            title: z.string().min(1).max(120).optional().describe('Chat title, short (a few words)'),
          },
          async (args) => {
            const cwd = String(args.cwd ?? '').trim()
            const prompt = String(args.prompt ?? '')
            const title = args.title?.replace(/\s+/g, ' ').trim() || undefined
            const isDir = isAbsolute(cwd) && existsSync(cwd) && statSync(cwd).isDirectory()
            if (!isDir) return { content: [{ type: 'text' as const, text: `Not an existing directory (absolute path required): ${cwd}` }], isError: true }
            if (!prompt.trim()) return { content: [{ type: 'text' as const, text: 'Prompt is empty' }], isError: true }
            const chatId = randomUUID()
            this.emit('hearth:newChat', { chatId, cwd, prompt, title })
            return { content: [{ type: 'text' as const, text: `New chat ${chatId}${title ? ` "${title}"` : ''} started in ${cwd}` }] }
          },
        ),
      ],
    })

    const options: Options = {
      mcpServers: { hearth },
      allowedTools: ['mcp__hearth__rename_chat', 'mcp__hearth__new_chat'],
      ...(this.opts.title && !this.opts.resume ? { title: this.opts.title } : {}),
      cwd: this.opts.cwd,
      permissionMode: this.opts.permissionMode,
      allowDangerouslySkipPermissions: this.opts.permissionMode === 'bypassPermissions',
      includePartialMessages: true,
      // Lets "Edit from here" restore the files Claude changed (Edit/Write tools; not Bash side effects).
      enableFileCheckpointing: true,
      canUseTool,
      // The Stop hook carries the exact list of cron jobs alive after each turn.
      hooks: {
        Stop: [
          {
            hooks: [
              async (input) => {
                try {
                  const crons = (input as StopHookInput).session_crons as (NonNullable<StopHookInput['session_crons']>[number] & { next_fire_at?: number })[] | undefined
                  if (crons) {
                    this.schedulesReported = true
                    this.setSchedules(
                      crons
                        .filter((c) => c.recurring)
                        .map((c) => ({ id: c.id, schedule: c.schedule, prompt: c.prompt, ...(c.next_fire_at ? { nextAt: c.next_fire_at } : {}) })),
                    )
                  }
                } catch (e) {
                  this.log(`schedules: ${e instanceof Error ? e.message : String(e)}`)
                }
                return {}
              },
            ],
          },
        ],
      },
      abortController: this.abort,
      systemPrompt: this.opts.appendSystemPrompt?.trim()
        ? { type: 'preset', preset: 'claude_code', append: this.opts.appendSystemPrompt.trim() }
        : { type: 'preset', preset: 'claude_code' },
      stderr: (d) => this.log(d),
      // Thinking text is omitted by default; ask for summaries so the UI can show them.
      // Passed as a raw CLI flag so the user's own thinking settings stay in effect.
      extraArgs: { 'thinking-display': 'summarized' },
    }
    if (this.opts.cwd === CHATS_DIR) {
      // General chat: web tools only, no MCP servers, no project settings, no coding-agent prompt.
      options.tools = ['WebSearch', 'WebFetch']
      options.strictMcpConfig = true
      options.settingSources = ['user']
      options.systemPrompt = { type: 'custom', prompt: chatSystemPrompt(), snapshot: true }
    }
    if (this.opts.model && this.opts.model !== 'default') options.model = this.opts.model
    if (this.opts.effort) options.effort = this.opts.effort
    if (this.opts.resume) {
      options.resume = this.opts.resume
      if (this.opts.fork) {
        options.forkSession = true
        // A fork may pick its own id (rewind keeps the sidebar row, so the renderer needs it up front).
        if (this.opts.sessionId) options.sessionId = this.opts.sessionId
        if (this.opts.resumeAt) options.resumeSessionAt = this.opts.resumeAt
      }
    } else {
      options.sessionId = this.opts.sessionId ?? this.chatId
    }

    const exe = claudeExecutable()
    if (exe) options.pathToClaudeCodeExecutable = exe
    // The default account runs with the plain process env; extra accounts point the CLI at their own config dir.
    const env = accountEnv(this.account)
    if (env) {
      ensureAccountDir(this.account)
      options.env = env
    }
    this.q = query({ prompt: this.queue, options })
    // A resumed chat gets no init message until its first turn.
    this.startTimer = setTimeout(() => {
      if (!this.closed && this.status === 'starting') this.setStatus('idle')
    }, 1500)
    this.startTimer.unref?.()
    // Resuming restores the session's cron jobs, but no hook fires until the next turn: seed from the transcript.
    if (this.opts.resume && !this.opts.fork && this.opts.cwd !== CHATS_DIR) {
      void transcriptSchedules(this.opts.resume, this.opts.cwd).then((list) => {
        if (!this.schedulesReported && !this.exited && !this.closed) this.setSchedules(list)
      })
    }
    void this.loop()
  }

  private async loop(): Promise<void> {
    let error: string | undefined
    try {
      for await (const m of this.q!) {
        if (process.env.CCD_LOG_EVENTS) this.log(`event ${JSON.stringify(m).slice(0, m.type === 'result' ? 4000 : 600)}`)
        this.lastActivity = Date.now()
        const sid = (m as { session_id?: unknown }).session_id
        if (typeof sid === 'string') this.sessionId = sid
        if (this.status === 'starting') this.setStatus('idle')
        if (m.type === 'result') this.setStatus('idle')
        else if (m.type === 'system' && m.subtype === 'status') {
          if (m.status === 'compacting') this.setStatus('compacting')
          else if (m.status === 'requesting') this.setStatus('running')
          else if (this.status === 'compacting') this.setStatus('running')
        } else if (m.type === 'system' && m.subtype === 'init' && typeof m.model === 'string' && m.model !== this.lastModel) {
          this.lastModel = m.model
          this.onChange()
        }
        this.trackReplay(m)
        this.emit('agent:event', { chatId: this.chatId, gen: this.gen, message: m })
        this.remote?.message(m)
        if (m.type === 'result') void this.emitContext()
        // Fill the context meter before the first turn, too.
        else if (m.type === 'system' && m.subtype === 'init' && !this.sentInitContext) {
          this.sentInitContext = true
          void this.emitContext()
        }
      }
    } catch (e) {
      if (!this.closed) error = e instanceof Error ? e.message : String(e)
    } finally {
      for (const [, p] of this.pending) p.resolve({ behavior: 'deny', message: 'Session ended' })
      this.pending.clear()
      clearTimeout(this.startTimer)
      this.exited = true
      this.onChange()
      this.remote?.closed()
      // A deliberate close (tab closed, /clear, replaced by a new runner) is not an exit
      // the renderer should hear about: it would mark the replacement chat as ended.
      if (!this.closed) this.emit('chat:exit', { chatId: this.chatId, gen: this.gen, error })
      this.resolveDone()
    }
  }

  send(content: UserContent, uuid: string): void {
    this.lastActivity = Date.now()
    this.setStatus('running')
    this.remote?.userSent(content, uuid)
    this.queue.push({
      type: 'user',
      // ContentBlock is a subset of the Messages API content block params.
      message: { role: 'user', content: content as SDKUserMessage['message']['content'] },
      parent_tool_use_id: null,
      uuid: uuid as never,
    })
  }

  /** Restores files to their state at a user message (needs `enableFileCheckpointing`); never throws. */
  async rewindFiles(userUuid: string, dryRun: boolean): Promise<RewindFilesResult> {
    if (!this.q || this.exited) return { canRewind: false, error: 'Chat is not running' }
    try {
      const r = await this.q.rewindFiles(userUuid, { dryRun })
      return { canRewind: !!r.canRewind, error: r.error, filesChanged: r.filesChanged, insertions: r.insertions, deletions: r.deletions }
    } catch (e) {
      return { canRewind: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  respond(requestId: string, response: PermissionResponse): void {
    const p = this.pending.get(requestId)
    if (!p) return
    this.pending.delete(requestId)
    this.lastActivity = Date.now()
    this.remote?.permissionDone(requestId)
    this.emit('permission:cancel', { chatId: this.chatId, requestId })
    this.onChange()
    if (response.behavior === 'allow') {
      const updatedPermissions = response.remember
        ? p.suggestions.filter((s) => (s as any).destination === 'localSettings')
        : undefined
      const perms: PermissionUpdate[] = [...(updatedPermissions ?? [])]
      if (response.mode) perms.push({ type: 'setMode', mode: response.mode, destination: 'session' } as PermissionUpdate)
      p.resolve({
        behavior: 'allow',
        updatedInput: response.updatedInput ?? p.input,
        ...(perms.length ? { updatedPermissions: perms } : {}),
      })
    } else {
      p.resolve({ behavior: 'deny', message: response.message, interrupt: response.interrupt })
    }
  }

  async emitContext(): Promise<void> {
    if (!this.q) return
    try {
      const u = await this.q.getContextUsage({ detail: 'summary' })
      this.emit('chat:context', {
        chatId: this.chatId,
        model: u.model,
        totalTokens: u.totalTokens,
        maxTokens: u.maxTokens,
        percentage: u.percentage,
        autoCompactThreshold: u.autoCompactThreshold,
        categories: (u.categories ?? []).map((c) => ({ id: c.id, name: c.name, tokens: c.tokens, kind: c.kind })),
      })
    } catch {
      /* CLI too old or session gone */
    }
  }

  usage(): Promise<unknown> | undefined {
    return this.q?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
  }

  async interrupt(): Promise<void> {
    await this.q?.interrupt()
  }

  async setModel(model?: string): Promise<void> {
    await this.q?.setModel(model && model !== 'default' ? model : undefined)
    this.lastModel = model && model !== 'default' ? model : undefined
    this.onChange()
  }

  /** Session-scoped (flag layer): never written to the user's settings files. */
  async setEffort(effort?: string): Promise<void> {
    await this.q?.applyFlagSettings({ effortLevel: effort && effort !== 'default' ? (effort as EffortLevel) : null })
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.q?.setPermissionMode(mode)
    this.lastMode = mode
    this.onChange()
  }

  async listModels(): Promise<ModelChoice[]> {
    return mapModels((await this.q?.supportedModels()) ?? [])
  }

  async listCommands(): Promise<SlashCommandInfo[]> {
    const cmds = (await this.q?.supportedCommands()) ?? []
    return cmds.map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint, aliases: c.aliases }))
  }

  async listAgents(): Promise<AgentChoice[]> {
    const agents = (await this.q?.supportedAgents()) ?? []
    return agents.map((a) => ({ name: a.name, description: a.description, model: a.model }))
  }

  /** File/folder suggestions for `@` mentions from the CLI's own file index (undocumented control request). */
  async fileSuggestions(query: string): Promise<string[]> {
    const q = this.q as any
    if (!q || typeof q.request !== 'function') return []
    try {
      const r = await q.request({ subtype: 'file_suggestions', query })
      const list: { path?: unknown }[] = r?.response?.suggestions ?? []
      const absOk = isAbsolute(query) || query.startsWith('~')
      return list
        .map((s) => (typeof s.path === 'string' ? s.path : ''))
        .filter((p) => p && (absOk || !isAbsolute(p)))
    } catch {
      return []
    }
  }

  async mcpStatus(): Promise<McpServerInfo[]> {
    const list = (await this.q?.mcpServerStatus()) ?? []
    return list.filter((s) => s.name !== 'hearth').map((s) => ({
      name: s.name,
      status: s.status,
      error: s.error,
      scope: s.scope,
      source: s.source,
      version: s.serverInfo?.version,
      tools: (s.tools ?? []).map((t) => ({ name: t.name, description: t.description })),
    }))
  }

  async toggleMcp(name: string, enabled: boolean): Promise<void> {
    await this.q?.toggleMcpServer(name, enabled)
  }

  async reconnectMcp(name: string): Promise<void> {
    await this.q?.reconnectMcpServer(name)
  }

  /** Undocumented SDK call: the CLI opens its own localhost callback and reconnects the server after approval. */
  async mcpAuthenticate(name: string): Promise<McpAuthResult> {
    const q = this.q as any
    if (!q) return { callbackExpected: false, error: 'Chat is not running' }
    if (typeof q.mcpAuthenticate !== 'function') return { callbackExpected: false, error: 'Not supported by this Claude Code version' }
    try {
      const r = await q.mcpAuthenticate(name)
      return { authUrl: r?.authUrl || undefined, callbackExpected: !!r?.callbackExpected }
    } catch (err) {
      return { callbackExpected: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async mcpAuthCallback(name: string, callbackUrl: string): Promise<string | null> {
    const q = this.q as any
    if (!q) return 'Chat is not running'
    if (typeof q.mcpSubmitOAuthCallbackUrl !== 'function') return 'Not supported by this Claude Code version'
    try {
      await q.mcpSubmitOAuthCallbackUrl(name, callbackUrl)
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }

  /** Keep-alive: an (undocumented) /btw side question reuses the cache prefix and leaves no transcript entry. */
  async warmCache(): Promise<boolean> {
    const q = this.q as any
    if (!q || typeof q.askSideQuestion !== 'function') return false
    try {
      await q.askSideQuestion('Cache keep-alive ping from the desktop app; no action needed. Reply with only: ok', {
        signal: AbortSignal.timeout(90_000),
      })
      return true
    } catch (e) {
      this.log(`warmCache failed: ${e instanceof Error ? e.message : String(e)}`)
      return false
    }
  }

  /** Tail (<= 8 KiB, may hold ANSI escapes) of a background task's output; null when unavailable. */
  async taskOutput(taskId: string): Promise<{ output: string; total_bytes: number; truncated: boolean } | null> {
    const q = this.q as any
    if (!q || typeof q.getTaskOutput !== 'function') return null
    try {
      return (await q.getTaskOutput(taskId)) ?? null
    } catch (e) {
      this.log(`taskOutput failed: ${e instanceof Error ? e.message : String(e)}`)
      return null
    }
  }

  async stopTask(taskId: string): Promise<void> {
    try {
      await this.q?.stopTask(taskId)
    } catch (e) {
      this.log(`stopTask failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** Moves the foreground task started by toolUseId (or every foreground task) to the background. */
  async backgroundTasks(toolUseId?: string): Promise<boolean> {
    try {
      return (await (this.q as any)?.backgroundTasks(toolUseId)) ?? false
    } catch (e) {
      this.log(`backgroundTasks failed: ${e instanceof Error ? e.message : String(e)}`)
      return false
    }
  }

  /** Resolves when the CLI has exited, or after 5 s so a hung process never blocks the caller. */
  close(): Promise<void> {
    this.closed = true
    clearTimeout(this.startTimer)
    this.remote?.closed()
    this.queue.close()
    try {
      this.q?.close()
    } catch {
      /* already closed */
    }
    this.abort.abort()
    if (!this.q) this.resolveDone()
    return Promise.race([this.done, new Promise<void>((res) => setTimeout(res, 5000).unref?.())])
  }
}

function mapModels(models: Awaited<ReturnType<Query['supportedModels']>>): ModelChoice[] {
  return models.map((m) => ({
    value: m.value,
    displayName: m.displayName,
    description: m.description,
    supportsEffort: m.supportsEffort,
    efforts: m.supportedEffortLevels,
  }))
}

/** Runs fn on a temporary idle query (no turn, nothing persisted) and always closes it; uses the active account unless one is given. */
export async function withIdleQuery<T>(cwd: string, log: (s: string) => void, fn: (q: Query) => Promise<T>, accountId?: string): Promise<T> {
  let release!: () => void
  const gate = new Promise<void>((res) => (release = res))
  async function* idle(): AsyncGenerator<never> {
    await gate
  }
  const exe = claudeExecutable()
  const account = resolveAccount(accountId)
  const env = accountEnv(account)
  if (env) ensureAccountDir(account)
  const q = query({ prompt: idle(), options: { cwd, persistSession: false, stderr: (d) => log(d), ...(exe ? { pathToClaudeCodeExecutable: exe } : {}), ...(env ? { env } : {}) } })
  try {
    return await fn(q)
  } finally {
    release()
    try {
      q.close()
    } catch {
      /* already closed */
    }
  }
}

const modelsCache = new Map<string, { at: number; models: ModelChoice[] }>()

/** All models of the account: any live runner, else a temporary idle query. Non-empty results are cached for 10 minutes. */
export async function listAllModels(runners: RunnerRegistry, log: (s: string) => void): Promise<ModelChoice[]> {
  const account = activeAccount()
  const cached = modelsCache.get(account)
  if (cached && Date.now() - cached.at < 600_000) return cached.models
  const viaTemporaryQuery = (): Promise<ModelChoice[]> => withIdleQuery(homedir(), log, async (q) => mapModels(await q.supportedModels()), account)
  const work = (async () => {
    try {
      const m = await runners.any(account)?.listModels()
      if (m?.length) return m
    } catch {
      /* fall back to a temporary query */
    }
    return viaTemporaryQuery()
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error('Timed out listing models')), 20_000)
  })
  try {
    const models = await Promise.race([work, timeout])
    if (models.length) modelsCache.set(account, { at: Date.now(), models })
    return models
  } catch (e) {
    log(`app:models failed: ${e instanceof Error ? e.message : String(e)}`)
    return []
  } finally {
    clearTimeout(timer)
  }
}

export class RunnerRegistry {
  private runners = new Map<string, Runner>()
  private closing = new Map<string, Promise<void>>()
  /** Closes that still have an Odysseus run to stop on the server (quit waits for them). */
  private odysseusStops = new Set<Promise<void>>()
  private nextGen = 1

  private liveTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private emit: Emit, private log: (s: string) => void, private codex: CodexPool) {
    // Runners kept alive only by phones are reaped once idle for 30 minutes.
    setInterval(() => this.reap(), 60_000).unref?.()
  }

  private changed = (): void => {
    if (this.liveTimer) return
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined
      this.emit('chat:liveChanged', this.list())
    }, 300)
  }

  private reap(): void {
    const now = Date.now()
    for (const r of [...this.runners.values()]) {
      if (r.exited) {
        this.runners.delete(r.chatId)
        this.changed()
        continue
      }
      if (r.holders.size === 0 || ![...r.holders].every((h) => h.startsWith('phone:'))) continue
      if (r.status === 'idle' && r.pendingRequests().length === 0 && now - r.lastActivity > 30 * 60_000) void this.close(r.chatId)
    }
  }

  list(): LiveChat[] {
    return [...this.runners.values()].filter((r) => !r.exited).map((r) => r.summary())
  }

  /** Pending permission requests of every live chat that has any (phone alerts). */
  pendingAll(): { summary: LiveChat; pending: PermissionRequest[] }[] {
    return [...this.runners.values()]
      .filter((r) => !r.exited && r.pendingRequests().length > 0)
      .map((r) => ({ summary: r.summary(), pending: r.pendingRequests() }))
  }

  attach(chatId: string, client: string): AttachResult | null {
    const r = this.runners.get(chatId)
    if (!r || r.exited) return null
    if (!r.holders.has(client)) {
      r.holders.add(client)
      this.changed()
    }
    return r.attachInfo()
  }

  /** Drops the client's hold; the runner closes once nobody holds it. */
  release(chatId: string, client: string): Promise<void> {
    const r = this.runners.get(chatId)
    if (!r) return this.closing.get(chatId) ?? Promise.resolve()
    r.holders.delete(client)
    if (r.holders.size > 0) {
      this.changed()
      return Promise.resolve()
    }
    return this.close(chatId)
  }

  /** A Codex chat runs on the server of its account (unknown / missing = the active Codex account). */
  private startCodex(opts: StartChatOptions, gen: number): CodexRunner {
    const account = this.codex.resolve(opts.account)
    return new CodexRunner({ ...opts, account }, this.codex.server(account), this.emit, this.log, gen, this.changed, account)
  }

  /** Starts (or restarts) the chat's CLI process and returns the runner's generation. */
  start(opts: StartChatOptions, client: string): number {
    const gen = this.nextGen++
    const inherited = this.runners.get(opts.chatId)?.holders
    void this.close(opts.chatId)
    // Spawning the CLI in a missing directory fails with a misleading
    // "native binary failed to launch" error, so report it plainly.
    if (!existsSync(opts.cwd)) {
      this.runners.delete(opts.chatId)
      this.emit('chat:exit', { chatId: opts.chatId, gen, error: `Project folder ${opts.cwd} does not exist.` })
      this.changed()
      return gen
    }
    const r: Runner =
      opts.engine === 'codex'
        ? this.startCodex(opts, gen)
        : opts.engine === 'local'
          ? new LocalRunner(opts, this.emit, this.log, gen, this.changed)
          : opts.engine === 'odysseus'
            ? new OdysseusRunner(opts, this.emit, this.log, gen, this.changed, CHATS_DIR)
          : new ChatRunner(opts, this.emit, this.log, gen, this.changed)
    for (const h of inherited ?? []) r.holders.add(h)
    r.holders.add(client)
    this.runners.set(opts.chatId, r)
    r.start()
    this.changed()
    return gen
  }

  get(chatId: string): Runner | undefined {
    return this.runners.get(chatId)
  }

  /** The account (Claude or Codex) the chat's runner uses; undefined for local and Odysseus chats. */
  accountOf(chatId: string): string | undefined {
    const r = this.runners.get(chatId)
    return r instanceof ChatRunner || r instanceof CodexRunner ? r.account : undefined
  }

  /** The chat's runner when it is a Claude one (Remote Control and anything else Claude-only). */
  getClaude(chatId: string): ChatRunner | undefined {
    const r = this.runners.get(chatId)
    return r instanceof ChatRunner ? r : undefined
  }

  /** Resolves when the chat's CLI process has exited; a repeated close awaits the same exit. */
  close(chatId: string): Promise<void> {
    const r = this.runners.get(chatId)
    if (!r) return this.closing.get(chatId) ?? Promise.resolve()
    this.runners.delete(chatId)
    this.changed()
    const stops = r instanceof OdysseusRunner && r.busy
    const p: Promise<void> = r.close().finally(() => {
      if (this.closing.get(chatId) === p) this.closing.delete(chatId)
      this.odysseusStops.delete(p)
    })
    this.closing.set(chatId, p)
    if (stops) this.odysseusStops.add(p)
    return p
  }

  /** Any live Claude runner of the account (first started); Codex runners cannot answer Claude-account questions (models, plan usage). */
  any(account: string): ChatRunner | undefined {
    for (const r of this.runners.values()) if (r instanceof ChatRunner && !r.exited && r.account === account) return r
    return undefined
  }

  /**
   * Odysseus runs go on server-side when the app dies: closes the busy runners and returns a promise for every such close
   * still under way, or null when there is nothing to wait for.
   */
  stopOdysseus(): Promise<unknown> | null {
    for (const [id, r] of this.runners) if (r instanceof OdysseusRunner && r.busy) void this.close(id)
    return this.odysseusStops.size ? Promise.all(this.odysseusStops) : null
  }

  closeAll(): void {
    for (const id of [...this.runners.keys()]) void this.close(id)
  }
}
