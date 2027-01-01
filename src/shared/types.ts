// Types shared between the Electron main process and the renderer.

import type { WorkflowFile, WorkflowReadResult, WorkflowSaveRequest, WorkflowSaveResult, WorkflowAgent, WorkflowJournalEntry } from './workflow'

export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto'

export const PERMISSION_MODES: { value: PermissionMode; label: string; hint: string }[] = [
  { value: 'default', label: 'Ask before changes', hint: 'Prompts for edits and commands' },
  { value: 'acceptEdits', label: 'Accept edits', hint: 'File edits run without asking' },
  { value: 'plan', label: 'Plan mode', hint: 'Read-only until you approve a plan' },
  { value: 'auto', label: 'Auto', hint: 'A classifier approves routine calls' },
  { value: 'bypassPermissions', label: 'Bypass permissions', hint: 'Everything runs without asking' },
]

/** Which backend runs a chat. Codex = `codex app-server` (see docs/codex.md); local = LM Studio's OpenAI-compatible API (docs/local.md); odysseus = a self-hosted Odysseus agent server (docs/odysseus.md); absent = claude. */
export type Engine = 'claude' | 'codex' | 'local' | 'odysseus'

/** Execution policy of an Odysseus session, applied before every turn. */
export type OdysseusMode = 'ask' | 'auto' | 'yolo'

export const ODYSSEUS_MODES: { value: OdysseusMode; label: string; hint: string }[] = [
  { value: 'auto', label: 'Auto', hint: 'Works in the project on its own; its shell has no network' },
  { value: 'ask', label: 'Ask after outside content', hint: 'Edits and commands run; asks once web or other outside content is involved' },
  { value: 'yolo', label: 'YOLO', hint: 'Wider permissions, but every shell command needs approval' },
]

/** Codex permission presets: `config` = leave approval/sandbox to ~/.codex/config.toml and the project's .codex/config.toml. */
export type CodexMode = 'config' | 'read-only' | 'auto' | 'full-access'

export const CODEX_MODES: { value: CodexMode; label: string; hint: string }[] = [
  { value: 'config', label: 'Codex config', hint: 'Whatever ~/.codex/config.toml says' },
  { value: 'read-only', label: 'Read-only', hint: 'Reads files, asks before anything else' },
  { value: 'auto', label: 'Auto', hint: 'Edits the workspace, asks for the rest' },
  { value: 'full-access', label: 'Full access', hint: 'No sandbox, never asks' },
]

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const EFFORT_LEVELS: { value: EffortLevel; label: string }[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' },
]

export interface SessionSummary {
  sessionId: string
  summary: string
  lastModified: number
  fileSize?: number
  customTitle?: string
  firstPrompt?: string
  gitBranch?: string
  cwd?: string
  createdAt?: number
  /** 'codex' for Codex threads (sessionId = thread id), 'local' for local-LLM chats, 'odysseus' for Odysseus chats; absent = Claude. */
  engine?: Engine
  /** Archived Codex thread (listed only for the sidebar's "Show archived"). */
  archived?: boolean
}

/** Usage of one slash command / skill in one folder (`commands:usage`), from the transcripts. */
export interface CommandUsage {
  name: string
  cwd: string
  count: number
  /** Sum over invocations of 0.5^(ageDays/30). */
  weight: number
  lastAt: number
}

/** One full-text hit (`sessions:search`): the newest matching message of a session. */
export interface MessageHit {
  sessionId: string
  cwd: string
  title?: string
  /** ±60 chars around the first match, whitespace collapsed. */
  snippet: string
  uuid: string
  timestamp: number
  /** Matching messages in this session. */
  count: number
}

export interface SessionMeta {
  sessionId: string
  model?: string
  effort?: string
  contextTokens?: number
  /** Size of the context window, where the transcript knows it (Odysseus). */
  contextWindow?: number
  outputTokens?: number
  lastAt?: number
  cacheTtlMs?: number
  gitBranch?: string
  version?: string
  assistantTurns: number
}

export interface ChatContext {
  chatId: string
  model: string
  totalTokens: number
  maxTokens: number
  percentage: number
  autoCompactThreshold?: number
  /** Breakdown by category (system prompt, tools, messages, free space, …). */
  categories?: ContextCategory[]
}

export interface ContextCategory {
  id?: string
  name: string
  tokens: number
  kind: 'used' | 'free' | 'buffer' | 'deferred'
}

/** A user message content block (Messages API shape) the renderer can send. */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }

export type UserContent = string | ContentBlock[]

export interface AgentChoice {
  name: string
  description: string
  model?: string
}

export interface SlashCommandInfo {
  name: string
  description: string
  argumentHint: string
  aliases?: string[]
}

export interface NotifyRequest {
  chatId: string
  title: string
  body: string
  /** Skip it when the window has focus (the chat is the active one). */
  onlyIfUnfocused?: boolean
}

export interface TranscriptMessage {
  type: 'user' | 'assistant' | 'system'
  uuid: string
  session_id: string
  message: unknown
  parent_tool_use_id: string | null
  parent_agent_id: string | null
}

export interface SubagentTranscript {
  found: boolean
  /** Same mtime as the caller's `sinceMtime`: nothing to re-read. */
  unchanged?: boolean
  mtimeMs?: number
  messages?: TranscriptMessage[]
  agentType?: string
  description?: string
  model?: string
}

export interface StartChatOptions {
  chatId: string
  cwd: string
  model?: string
  effort?: EffortLevel
  permissionMode: PermissionMode
  resume?: string
  fork?: boolean
  /** With resume + fork: keep the history only up to and including this transcript entry uuid (rewind). */
  resumeAt?: string
  /** Session id for a new chat (or a fork); defaults to chatId (Claude only: a Codex thread id is assigned by Codex). */
  sessionId?: string
  /** Backend; defaults to claude. */
  engine?: Engine
  /** Codex chats only (`permissionMode` is ignored for them). */
  codexMode?: CodexMode
  /** Odysseus chats only (`permissionMode` is ignored for them). */
  odysseusMode?: OdysseusMode
  /** Title for a new Claude session (ignored on resume). */
  title?: string
  /** Claude project chats only: appended to the claude_code system prompt (the project note). */
  appendSystemPrompt?: string
  /** Claude account id (see accounts.ts), or Codex account id for Codex chats (codex/accounts.ts); defaults to the active account of that engine. Running chats keep the one they started with. */
  account?: string
}

/** Result of `chat:rewindFiles` (dry run or real). */
export interface RewindFilesResult {
  canRewind: boolean
  error?: string
  filesChanged?: string[]
  insertions?: number
  deletions?: number
}

/** What `chat:start` resolves with. */
export interface StartChatResult {
  gen: number
  /** The account the runner uses (a Claude account id, or a Codex account id for Codex chats; absent for local chats). */
  account?: string
}

export interface AccountInfo {
  /** `default` or `acc-<8 hex>`. */
  id: string
  label?: string
  email?: string
  org?: string
  plan?: string
}

export interface AccountsState {
  active: string
  accounts: AccountInfo[]
}

export interface PermissionRequest {
  chatId: string
  requestId: string
  toolName: string
  input: Record<string, unknown>
  toolUseID: string
  suggestions: unknown[]
  canRemember: boolean
  decisionReason?: string
  blockedPath?: string
}

export type PermissionResponse =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown>; remember?: boolean; mode?: PermissionMode }
  | { behavior: 'deny'; message: string; interrupt?: boolean }

export interface ModelChoice {
  value: string
  displayName: string
  description?: string
  supportsEffort?: boolean
  efforts?: string[]
}

/** `odysseus:status`: the Odysseus server and the models it can serve. Model ids are `<endpointId>/<model>`. */
export interface OdysseusStatus {
  available: boolean
  url: string
  /** Why it is unavailable: unreachable, or login rejected / no password. */
  error?: string
  models: { id: string; label: string; endpoint: string }[]
  defaultModel?: string
}

/** `local:status`: the local OpenAI-compatible server (LM Studio) and the chat models it offers. */
export interface LocalStatus {
  available: boolean
  url: string
  models: { id: string; loaded: boolean; vision: boolean; contextLength?: number }[]
}

export interface CodexStatus {
  installed: boolean
  version?: string
  loggedIn: boolean
  account?: { type: string; email?: string; plan?: string }
  error?: string
}

export interface AgentEvent {
  chatId: string
  /** Generation of the runner that produced it (see startChat). */
  gen?: number
  message: any
}

export interface ChatExit {
  chatId: string
  gen?: number
  error?: string
}

/** App colour theme preference; 'system' follows the OS. */
export type Theme = 'system' | 'light' | 'dark'

export interface UsageRow {
  kind: string
  group: string
  label: string
  percent: number
  resetsAt: string | null
  severity: string
  active: boolean
}
export interface UsageDayRow {
  /** Local date YYYY-MM-DD. */
  day: string
  cwd: string
  model: string
  /** Account id that ran the turn; '' = unknown (no attribution). */
  account: string
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
  messages: number
}
/** Today's use of one account's weekly limit (see usagePace.ts). */
export interface UsagePace {
  account: string
  /** Local date YYYY-MM-DD. */
  day: string
  /** ms of the first observation today. */
  since: number
  startPercent: number
  lastPercent: number
  usedToday: number
  resetsAt: string | null
}
export interface UsageHistory {
  rows: UsageDayRow[]
  scannedAt: number
  files: number
}
export interface PlanUsage {
  available: boolean
  subscription: string | null
  rows: UsageRow[]
  extra?: { enabled: boolean; usedCredits: number | null; monthlyLimit: number | null; currency: string | null }
  fetchedAt: number
  error?: string
}

export interface ChangedFile {
  path: string
  oldPath?: string
  status: 'M' | 'A' | 'D' | 'R' | '?'
  additions: number
  deletions: number
  binary?: boolean
  diff?: string
  /** Whether the file's changes are in the index: fully, partly or not at all (untracked = none). */
  staged?: 'all' | 'partial' | 'none'
}
export interface GitChanges {
  isRepo: boolean
  root?: string
  files: ChangedFile[]
  truncated?: boolean
  error?: string
}

export interface McpAuthResult {
  authUrl?: string
  callbackExpected: boolean
  error?: string
}

export interface McpServerInfo {
  name: string
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
  error?: string
  scope?: string
  source?: string
  version?: string
  tools: { name: string; description?: string }[]
}

export interface LaunchTool {
  id: string
  label: string
}
export interface LaunchTools {
  editors: LaunchTool[]
  terminals: LaunchTool[]
}

export type RemoteStateName = 'off' | 'connecting' | 'on' | 'error'

export interface RemoteStateEvent {
  chatId: string
  state: RemoteStateName
  error?: string
  /** The chat's claude.ai/code address while connected. */
  url?: string
}

export interface RemoteEnableInfo {
  sessionId: string
  title: string
  cwd: string
  model?: string
  branch?: string
}

/** A recurring cron job (CronCreate) living in a chat's CLI process. */
export interface ChatSchedule {
  id: string
  schedule: string
  prompt: string
  nextAt?: number
}

/** Summary of a live runner in the main process (shared between the desktop window and phone clients). */
export interface LiveChat {
  chatId: string
  gen: number
  sessionId?: string
  cwd: string
  status: 'starting' | 'idle' | 'running' | 'compacting'
  pendingCount: number
  model?: string
  permissionMode: PermissionMode
  holders: number
  engine?: Engine
  codexMode?: CodexMode
  odysseusMode?: OdysseusMode
  /** Claude (or Codex, for Codex chats) account the runner was started with. */
  account?: string
  /** Active recurring jobs only; Claude only. */
  schedules?: ChatSchedule[]
}

export interface AttachResult extends LiveChat {
  pending: PermissionRequest[]
  /** Task events of live background tasks/subagents, to rebuild them after a reload. */
  replay?: unknown[]
  /** Main-thread tool calls that have not returned yet. */
  inFlight?: { id: string; at: number }[]
}

/** A permission request / question / plan that has waited too long, as sent to the Android app (`GET /alerts`). */
export interface PhoneAlert {
  /** `<chatId>:<requestId>` */
  id: string
  chatId: string
  title: string
  body: string
  /** First seen pending (ms). */
  at: number
}

export interface MobileStatus {
  enabled: boolean
  port: number
  running: boolean
  error?: string
  addresses: string[]
  devices: { id: string; name: string; createdAt: number; lastSeen: number }[]
}

export interface PairInfo {
  code: string
  url: string
  expiresAt: number
}

export interface DesktopApi {
  /** `process.platform` of the host (linux, darwin, win32). */
  platform: string
  /** Which client this API instance belongs to: the Electron window or the phone web UI. */
  client: 'desktop' | 'mobile'
  listSessions(): Promise<SessionSummary[]>
  getMessages(sessionId: string, cwd?: string, engine?: Engine): Promise<TranscriptMessage[]>
  subagentTranscript(cwd: string, sessionId: string, toolUseId: string, sinceMtime?: number): Promise<SubagentTranscript>
  getSessionMeta(items: { sessionId: string; cwd: string; engine?: Engine }[]): Promise<SessionMeta[]>
  renameSession(sessionId: string, title: string, cwd?: string, engine?: Engine): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  deleteSession(sessionId: string, cwd?: string, engine?: Engine): Promise<void>
  /** Delete every listed transcript of a project; its folder under ~/.claude/projects goes too once empty. */
  deleteProject(cwd: string, sessionIds: string[]): Promise<void>
  /** Resolves with the new runner's generation; events of older runners carry smaller ones. */
  /** Case-insensitive full-text search over user/assistant text of Claude transcripts (Codex threads are not searched). */
  searchSessions(query: string, limit?: number): Promise<MessageHit[]>
  /** How often each slash command / skill was invoked per folder (recency weighted). */
  commandUsage(): Promise<CommandUsage[]>
  startChat(opts: StartChatOptions): Promise<StartChatResult>
  send(chatId: string, content: UserContent, uuid: string): Promise<void>
  respond(chatId: string, requestId: string, response: PermissionResponse): Promise<void>
  interrupt(chatId: string): Promise<void>
  setModel(chatId: string, model?: string): Promise<void>
  /** 'default' (or undefined) falls back to the model's default effort. */
  setEffort(chatId: string, effort?: string): Promise<void>
  /** Codex chats take a CodexMode here, Odysseus chats an OdysseusMode (applies from the next turn). */
  setPermissionMode(chatId: string, mode: PermissionMode | CodexMode | OdysseusMode): Promise<void>
  /** Releases this client's hold on the chat; the runner closes when no client holds it any more. */
  closeChat(chatId: string): Promise<void>
  /** Joins an already running chat; null when no runner exists. */
  attachChat(chatId: string): Promise<AttachResult | null>
  liveChats(): Promise<LiveChat[]>
  listModels(chatId: string): Promise<ModelChoice[]>
  /** Models available to the account, from a live runner or a temporary idle query (cached 10 min). */
  listAllModels(): Promise<ModelChoice[]>
  listCommands(chatId: string): Promise<SlashCommandInfo[]>
  /** Saved workflows of a project root (`<root>/.claude/workflows`) and the user dir. */
  workflowList(root: string): Promise<WorkflowFile[]>
  listSkills(cwd: string): Promise<SkillInfo[]>
  workflowRead(path: string): Promise<WorkflowReadResult>
  workflowSave(req: WorkflowSaveRequest): Promise<WorkflowSaveResult>
  /** Error string or null. */
  workflowDelete(path: string): Promise<string | null>
  workflowAgents(root: string): Promise<WorkflowAgent[]>
  /** Per-agent progress of a workflow run dir (`…/subagents/workflows/wf_*`); [] when unreadable or outside the projects dirs. */
  workflowJournal(dir: string): Promise<WorkflowJournalEntry[]>
  listAgents(chatId: string): Promise<AgentChoice[]>
  warmCache(chatId: string): Promise<boolean>
  /** Claude only. Restores files to their state at a user message (dryRun = just report what would change). */
  rewindFiles(chatId: string, userUuid: string, dryRun: boolean): Promise<RewindFilesResult>
  /** The `parentUuid` of a user line in the transcript (the entry to fork at); null for the first message / not found. */
  rewindPoint(cwd: string, sessionId: string, userUuid: string): Promise<string | null>
  requestContext(chatId: string): Promise<void>
  getUsage(force?: boolean): Promise<PlanUsage | null>
  /** Cached plan usage per Claude account id (null = nothing cached yet). */
  usageAll(): Promise<Record<string, PlanUsage | null>>
  usageHistory(): Promise<UsageHistory>
  usagePace(): Promise<Record<string, UsagePace>>
  checkUpdate(): Promise<UpdateInfo>
  /** Download the update found by checkUpdate (only when `canInstall`); progress arrives via onUpdateProgress. */
  downloadUpdate(): Promise<void>
  /** Quit and install the downloaded update, then relaunch. */
  installUpdate(): Promise<void>
  /** Login state of a Claude account (default: the active one). */
  authStatus(account?: string): Promise<AuthStatus>
  /** Starts `claude auth login` for an account (default: the active one) in a pty (data/exit via the pty events); resolves with its pty id. */
  authLogin(account?: string): Promise<{ id?: string; error?: string }>
  accountsList(): Promise<AccountsState>
  accountsSetActive(id: string): Promise<void>
  accountsAdd(): Promise<{ id: string }>
  accountsRemove(id: string): Promise<void>
  onAccountsChanged(cb: (s: AccountsState) => void): () => void
  // ---- Codex engine (docs/codex.md)
  codexAccountsList(): Promise<AccountsState>
  codexAccountsSetActive(id: string): Promise<void>
  codexAccountsAdd(): Promise<{ id: string }>
  codexAccountsRemove(id: string): Promise<void>
  onCodexAccountsChanged(cb: (s: AccountsState) => void): () => void
  /** Codex login state of an account (default: the active Codex account). */
  codexStatus(account?: string): Promise<CodexStatus>
  /** Starts `codex login` for an account (default: the active one) in a hidden pty (same mechanism as authLogin); resolves with its pty id. */
  codexLogin(account?: string): Promise<{ id?: string; error?: string }>
  /** Codex rate limits (5 h / weekly windows) in the PlanUsage shape of an account (default: the active one); null when unavailable. */
  codexUsage(account?: string): Promise<PlanUsage | null>
  /** Cached Codex usage per account id (null = nothing cached yet). */
  codexUsageAll(): Promise<Record<string, PlanUsage | null>>
  onCodexUsageAll(cb: (u: Record<string, PlanUsage | null>) => void): () => void
  codexModels(account?: string): Promise<ModelChoice[]>
  /** Whether AGENTS.md exists in cwd or in the git root containing it. */
  codexHasAgentsMd(cwd: string): Promise<boolean>
  /** The active Codex account's usage; `null` = no cached usage yet (e.g. just switched). */
  onCodexUsage(cb: (u: PlanUsage | null) => void): () => void
  // ---- Local engine (docs/local.md)
  localStatus(): Promise<LocalStatus>
  // ---- Odysseus engine (docs/odysseus.md)
  odysseusStatus(): Promise<OdysseusStatus>
  /** Uncommitted changes (diff against HEAD plus untracked files) of the repo containing cwd. */
  gitChanges(cwd: string): Promise<GitChanges>
  notify(n: NotifyRequest): Promise<boolean>
  pickFolder(defaultPath?: string): Promise<string | null>
  openPath(path: string): Promise<void>
  homeDir(): Promise<string>
  chatsDir(): Promise<string>
  window(action: 'minimize' | 'maximize' | 'close' | 'reload' | 'devtools' | 'quit'): void
  /** Mirrors the renderer's theme into Electron's nativeTheme (window background, native widgets). */
  setTheme(theme: Theme): void
  /** Holds (true) or releases (false) a display-sleep blocker while a chat's cache is being kept warm. */
  setKeepAwake(on: boolean): void
  /** Tray icon dot: blue = a chat needs input, green = a chat finished unseen, null = plain icon. */
  setTrayBadge(state: TrayBadge): void
  onAgentEvent(cb: (e: AgentEvent) => void): () => void
  onPermissionRequest(cb: (r: PermissionRequest) => void): () => void
  onPermissionCancel(cb: (r: { chatId: string; requestId: string }) => void): () => void
  onChatExit(cb: (e: ChatExit) => void): () => void
  onChatContext(cb: (c: ChatContext) => void): () => void
  /** `null` = the active account has no cached usage yet (e.g. just switched). */
  onUsage(cb: (u: PlanUsage | null) => void): () => void
  onUsageAll(cb: (u: Record<string, PlanUsage | null>) => void): () => void
  onSessionsChanged(cb: () => void): () => void
  onNotificationClick(cb: (e: { chatId: string }) => void): () => void
  /** Tray menu "New chat". */
  onTrayNewChat(cb: () => void): () => void
  /** The `new_chat` tool of the hearth MCP server: open a Claude chat in the background and send `prompt`. */
  onHearthNewChat(cb: (r: { chatId: string; cwd: string; prompt: string; title?: string }) => void): () => void
  onUpdateProgress(cb: (p: UpdateProgress) => void): () => void
  // ---- @file mentions / plan mode
  /** File/folder suggestions for an `@` mention from the CLI's file index (relative paths, folders end with '/'). */
  fileSuggestions(chatId: string, query: string): Promise<string[]>
  // ---- background tasks
  /** Tail (<= 8 KiB, may contain ANSI escapes) of a background task's output; null when unavailable. */
  taskOutput(chatId: string, taskId: string): Promise<{ output: string; total_bytes: number; truncated: boolean } | null>
  stopTask(chatId: string, taskId: string): Promise<void>
  /** Backgrounds the foreground task of that tool call, or all foreground tasks when omitted. */
  backgroundTasks(chatId: string, toolUseId?: string): Promise<boolean>
  // ---- mcp / worktrees
  mcpStatus(chatId: string): Promise<McpServerInfo[]>
  mcpToggle(chatId: string, name: string, enabled: boolean): Promise<void>
  mcpReconnect(chatId: string, name: string): Promise<void>
  /** Starts OAuth for a `needs-auth` server (undocumented SDK call); the CLI listens on its own localhost callback. */
  mcpAuthenticate(chatId: string, name: string): Promise<McpAuthResult>
  /** Hands the CLI the URL the browser ended on (browser on another device); error text or null. */
  mcpAuthCallback(chatId: string, name: string, callbackUrl: string): Promise<string | null>
  /** Creates `<repo root>/.claude/worktrees/<name>` on branch `worktree-<name>` from HEAD. */
  worktreeAdd(cwd: string, name: string): Promise<{ path: string } | { error: string }>
  /** Removes the worktree folder; the branch is kept. */
  worktreeRemove(path: string, force: boolean): Promise<{ error?: string }>
  // ---- changes actions / open in editor (each resolves with an error message or null)
  gitSetStaged(cwd: string, file: Pick<ChangedFile, 'path' | 'oldPath' | 'status'>, staged: boolean): Promise<string | null>
  gitDiscardFile(cwd: string, file: Pick<ChangedFile, 'path' | 'oldPath' | 'status'>): Promise<string | null>
  /** `patch` = one file's diff header plus a single hunk; reverse-applied to the working tree. */
  gitDiscardHunk(cwd: string, patch: string): Promise<string | null>
  appTools(): Promise<LaunchTools>
  openInEditor(path: string, line?: number, editorId?: string): Promise<string | null>
  openTerminal(dir: string, terminalId?: string): Promise<string | null>
  // ---- integrated terminal
  ptyCreate(cwd: string, cols: number, rows: number): Promise<string>
  /** Fire-and-forget (typing latency). */
  ptyWrite(id: string, data: string): void
  ptyResize(id: string, cols: number, rows: number): void
  ptyKill(id: string): Promise<void>
  ptyList(): Promise<PtyInfo[]>
  /** Buffered output (capped) plus the total char count it covers; chunks with `end <= end` are already in it. */
  /** True when the shell itself is the foreground process (idle prompt). */
  ptyIdle(id: string): Promise<boolean>
  ptyReplay(id: string): Promise<{ data: string; end: number }>
  onPtyData(cb: (e: { id: string; data: string; end: number }) => void): () => void
  onPtyExit(cb: (e: { id: string; code: number }) => void): () => void

  // ---- remote control
  remoteEnable(chatId: string, info: RemoteEnableInfo): Promise<void>
  remoteDisable(chatId: string): Promise<void>
  onRemoteState(cb: (e: RemoteStateEvent) => void): () => void
  /** A user message typed on claude.ai/the phone (already queued for the CLI). */
  onRemoteMessage(cb: (e: { chatId: string; text: string; uuid: string; images?: { mediaType: string; data: string }[]; origin?: string }) => void): () => void
  /** The set of live runners changed (debounced). */
  onLiveChanged(cb: (l: LiveChat[]) => void): () => void
  // ---- phone access (desktop window only)
  mobileStatus(): Promise<MobileStatus>
  mobileSetEnabled(on: boolean): Promise<MobileStatus>
  mobilePairStart(): Promise<PairInfo>
  mobileRevoke(id: string): Promise<MobileStatus>
  onMobileChanged(cb: (s: MobileStatus) => void): () => void
  getSharedPrefs(): Promise<Record<string, unknown>>
  setSharedPref(key: string, json: string): Promise<void>
  onSharedPrefChanged(cb: (e: { key: string; value: unknown }) => void): () => void
  /** Phone shim only: fires after the socket reconnected and re-authenticated. */
  onReconnected?(cb: () => void): () => void
  /** Phone shim only: state of the socket to the desktop. */
  connectionState?(): 'connecting' | 'open' | 'closed'
  onConnectionState?(cb: (s: 'connecting' | 'open' | 'closed') => void): () => void
  /** Model / permission mode changed from claude.ai. */
  onRemoteSetting(cb: (e: { chatId: string; model?: string; permissionMode?: PermissionMode }) => void): () => void
}

export interface UpdateInfo {
  current: string
  latest?: string
  url?: string
  newer: boolean
  /** The app can download and install the update itself (packaged Windows NSIS / Linux AppImage). */
  canInstall: boolean
  error?: string
}

export interface UpdateProgress {
  state: 'downloading' | 'ready' | 'error'
  percent?: number
  error?: string
}

export interface AuthStatus {
  state: 'in' | 'out' | 'unknown'
  method?: string
  provider?: string
  email?: string
  orgName?: string
  subscriptionType?: string
}

export interface PtyInfo {
  id: string
  cwd: string
  pid: number
  /** Shell binary name, e.g. "zsh". */
  shell: string
  exited: boolean
  code?: number
}

export interface SkillInfo {
  name: string
  description: string
  scope: 'project' | 'user'
  path: string
}

export type TrayBadge = 'ask' | 'done' | null
