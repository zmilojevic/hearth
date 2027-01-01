import { create } from 'zustand'
import { immer } from 'zustand/middleware/immer'
import type { RemoteStateEvent, SessionSummary, LiveChat, PermissionRequest, PermissionMode, ModelChoice, EffortLevel, Engine, CodexMode, CodexStatus, LocalStatus, OdysseusMode, OdysseusStatus, PlanUsage, StartChatOptions, SessionMeta, ChatContext, SlashCommandInfo, AgentChoice, ContentBlock, UserContent, Theme, GitChanges, UpdateInfo, UpdateProgress, AccountsState, AuthStatus, TrayBadge } from '@shared/types'
import { applySdkMessage, applyTranscript, emptyModel, restoreLive, restoreBackgroundAgents, restoreFinishedAgents, findTool, type ChatModel, type Block } from './reduce'
import type { WfGraph, WorkflowFile, WorkflowReadResult, WorkflowScope } from '../../shared/workflow'
import type { ImageAttachment } from './images'
import { basename, projectRoot, isPhone, chatStillWorking, isClaude, agentName } from './util'
import { RATE_LIMIT, accountLabel, pickAutoSwitchAccount } from './accounts'
import { playChime } from './sound'
import { handoffText } from './handoff'
import { SHARED_PREFS } from '../../shared/channels'
import { clip120, permissionText } from '../../shared/permissionText'
import { ensureTerminal, disposeTerminal, terminalExited, whenTerminalReady, pasteToTerminal, focusTerminal } from './terminals'

/** Working copy of a workflow in the designer (`file` null = not saved yet); `savedKey` is the snapshot the dirty marker compares against. */
export interface WorkflowDraft {
  file: WorkflowFile | null
  scope: WorkflowScope
  graph: WfGraph | null
  read?: WorkflowReadResult
  savedKey: string
  selected: string | null
}

export interface QueuedMessage {
  id: string
  text: string
  images: ImageAttachment[]
  /** Scheduled send: due at this time (ms) ... */
  sendAt?: number
  /** ... or once the chat account's exhausted limit window has reset. Scheduled items are skipped by the post-result queue flush. */
  afterReset?: boolean
}

/** Persisted scheduled message (pref `scheduled`, keyed by session id; text only). */
export interface ScheduledItem {
  id: string
  text: string
  sendAt?: number
  afterReset?: boolean
  cwd: string
  title: string
}

/** One chat in the "While you were away" card. */
export interface AwayItem {
  chatId: string
  title: string
  cwd: string
  status: 'finished' | 'error' | 'ask'
  error?: string
  durationMs: number
  outputTokens: number
  files: number
}

/** A note anchored to a diff line in the changes panel, sent to Claude in one batch. */
export interface ReviewComment {
  id: string
  path: string
  line: number
  side: 'old' | 'new'
  lineText: string
  text: string
}

/** Keep-warm gives up after this long without a real turn. */
export const KEEP_WARM_MAX_IDLE_MS = 12 * 3_600_000

export interface TermTab {
  id: string
  shell: string
  /** Stable number within the folder, shown in the tab label ("zsh 2"). */
  n: number
}

export type ChangesEntry = GitChanges & { loading?: boolean; fetchedAt?: number }

export interface Chat extends ChatModel {
  chatId: string
  title: string
  cwd: string
  pending: PermissionRequest[]
  models: ModelChoice[]
  requestedModel?: string
  /** 'default' = the model's own default effort. */
  requestedEffort?: string
  requestedMode: PermissionMode
  transcriptLoaded: boolean
  context?: ChatContext
  closed?: boolean
  /** When this chat's current session started; used for the sidebar placeholder row before the transcript exists. */
  createdAt?: number
  draft: string
  unread: boolean
  /** From supportedCommands(); empty until the CLI answers. */
  commands: SlashCommandInfo[]
  /** From supportedAgents(); empty until the CLI answers. */
  agents: AgentChoice[]
  /** Images attached to the draft. */
  attachments: ImageAttachment[]
  /** Messages typed while the chat was busy, sent one per finished turn. */
  queue: QueuedMessage[]
  /** Review comments on the diff, not yet sent; not persisted. */
  comments: ReviewComment[]
  /** Generation of the current CLI runner; events from older runners are ignored. */
  gen?: number
  /** Backend of this chat (docs/codex.md); a new Codex chat has no sessionId until the runner's init message reports the thread id. */
  engine: Engine
  /** Codex chats only: permission preset (the Claude `requestedMode` is unused for them). */
  codexMode?: CodexMode
  /** Odysseus chats only: execution policy (the Claude `requestedMode` is unused for them). */
  odysseusMode?: OdysseusMode
  /** Account the chat's runner was started with (Claude account, or Codex account for Codex chats; see accounts.ts); unknown until the runner answered. */
  account?: string
}

function chatExtras(engine: Engine = 'claude', codexMode?: CodexMode, odysseusMode?: OdysseusMode): Pick<Chat, 'commands' | 'agents' | 'attachments' | 'queue' | 'comments' | 'engine' | 'codexMode' | 'odysseusMode'> {
  return {
    commands: [],
    agents: [],
    attachments: [],
    queue: [],
    comments: [],
    engine,
    ...(engine === 'codex' ? { codexMode: codexMode ?? 'full-access' } : {}),
    ...(engine === 'odysseus' ? { odysseusMode: odysseusMode ?? useStore.getState().lastOdysseusMode } : {}),
  }
}

/** The engine-specific part of StartChatOptions. `sessionId`: the id to start under, for engines that take one. */
function engineOptions(c: { engine: Engine; codexMode?: CodexMode; odysseusMode?: OdysseusMode }, sessionId?: string): Partial<StartChatOptions> {
  const id = sessionId ? { sessionId } : {}
  switch (c.engine) {
    case 'codex':
      return { engine: 'codex', codexMode: c.codexMode }
    case 'local':
      return { engine: 'local', ...id }
    case 'odysseus':
      return { engine: 'odysseus', odysseusMode: c.odysseusMode, ...id }
    default:
      return id
  }
}

interface State {
  sessions: SessionSummary[]
  sessionsLoaded: boolean
  /** Live runners in the main process by session id (also those this client has not opened). */
  live: Record<string, LiveChat>
  setLive(list: LiveChat[]): void
  meta: Record<string, SessionMeta>
  modelMax: Record<string, number>
  chats: Record<string, Chat>
  /** Open chats in opening order (persisted for restore; there is no tab strip). */
  tabs: string[]
  /** Open chats, most recently activated first. */
  recent: string[]
  activeChatId: string | null
  /** Project root whose workflow designer replaces the chat pane (not persisted). */
  workflowsRoot: string | null
  /** Read-only view of a subagent's transcript replacing the chat pane of `chatId` (not persisted). */
  agentView: { chatId: string; toolUseId: string } | null
  /** Unsaved workflow designer drafts per project root (not persisted). */
  workflowDrafts: Record<string, WorkflowDraft>
  showNewDialog: boolean
  newDialogCwd: string | null
  /** Folder of the general (non-project) chats; '' until the main process has told us. */
  generalDir: string
  pinnedProjects: string[]
  projectOrder: string[]
  /** Custom display names (cwd -> name); the folder on disk is never renamed. */
  projectNames: Record<string, string>
  /** Free text per project root, appended to the system prompt of its Claude chats (shared pref). */
  projectNotes: Record<string, string>
  /** Session ids replaced by a /clear: transcript kept on disk, never listed in the sidebar. */
  hiddenSessions: string[]
  /** Session ids flagged in the sidebar: always listed, ignoring the time window. */
  flaggedSessions: string[]
  /** Sidebar lists archived chats too (cleared with /clear, archived in Codex). Per device. */
  showArchived: boolean
  /** Project roots whose chats with a recurring schedule are listed (per device). */
  shownSchedules: string[]
  /** Sidebar sort-time override for a session that replaced a cleared one (keeps the row's slot). */
  sessionSortTime: Record<string, number>
  /** Session ids whose prompt cache is kept warm while idle. */
  keepWarm: string[]
  /** Session ids with Remote Control switched on (restored when the chat's runner starts). */
  remoteSessions: string[]
  /** Live Remote Control state per chat (not persisted). */
  remote: Record<string, RemoteStateEvent>
  /** Per session: when the last keep-alive request started (cache refreshed). */
  warmedAt: Record<string, number>
  /** Keep-alive requests in flight (not persisted). */
  warming: Record<string, true>
  /** Do not retry a failed keep-alive before this time (not persisted). */
  warmRetryAt: Record<string, number>
  search: string
  recentHours: number
  lastModel: string
  lastEffort: string
  /** Codex has its own last-used model / effort / mode (never mixed with the Claude ones). */
  lastCodexModel: string
  lastCodexEffort: string
  lastCodexMode: CodexMode
  /** `codex:status` (checked at startup and when a Codex chat starts); null until the first answer. Every Codex option is hidden unless installed. */
  codexStatus: CodexStatus | null
  codexModels: ModelChoice[]
  codexUsage: PlanUsage | null
  /** `local:status` (LM Studio reachable + its chat models); null until the first answer. Local options are hidden unless available with a model. */
  localStatus: LocalStatus | null
  lastLocalModel: string
  checkLocal(): Promise<void>
  /** `odysseus:status` (server reachable + its models); null until the first answer. Odysseus options are hidden unless available with a model. */
  odysseusStatus: OdysseusStatus | null
  lastOdysseusModel: string
  lastOdysseusMode: OdysseusMode
  checkOdysseus(): Promise<void>
  /** Checks a Codex account's login (default: the active one; `codexStatus`/`codexUsage` follow the active account only). */
  checkCodex(account?: string): Promise<CodexStatus | null>
  loadCodexModels(): Promise<void>
  /** Per project root: default model/effort for new, resumed and worktree chats ('default' = CLI default, absent = follow last used). */
  projectDefaults: Record<string, ProjectDefaults>
  lastMode: PermissionMode
  lastCwd: string
  notifications: boolean
  notifySound: boolean
  /** Percent of a plan limit at which a chat offers another Claude account (0 = off). */
  accountSwitchAt: number
  setAccountSwitchAt(v: number): void
  resumeOnSwitch: boolean
  setResumeOnSwitch(v: boolean): void
  /** Switch a chat to another logged-in account on its own when a rate limit ends its turn (desktop). */
  autoSwitchAccount: boolean
  setAutoSwitchAccount(v: boolean): void
  /** Cached plan usage per account id, kept current via usage:allChanged. */
  accountUsage: Record<string, PlanUsage | null>
  /** /compact the chat, wait for it to finish, then restart it on `account` (no resume). */
  compactThenSwitch(chatId: string, account: string): Promise<void>
  /** Active account's plan usage (desktop), kept current via usage:changed. */
  claudeUsage: PlanUsage | null
  /** In-memory: `${account}:${window}` -> percent when the user dismissed the switch offer. */
  limitDismissed: Record<string, number>
  dismissLimitPrompt(key: string, percent: number): void
  skillsCorner: SkillsCornerMode
  /** Desktop only: look for a newer Hearth release (never installs). */
  updateCheck: boolean
  dismissedUpdate: string
  update: UpdateInfo | null
  updateProgress: UpdateProgress | null
  /** Claude Code login state from `claude auth status`; 'unknown' never blocks anything. */
  auth: 'unknown' | 'in' | 'out'
  loginOpen: boolean
  loginProvider: 'claude' | 'codex'
  /** Account (of `loginProvider`) the login dialog logs in (undefined = the active one). */
  loginAccount?: string
  /** A just-added account whose login has not succeeded yet; removed again when the dialog closes without it. */
  loginPending: { provider: 'claude' | 'codex'; id: string } | null
  /** Claude accounts (accounts.ts); `active` is global, running chats keep the account they started with. */
  accounts: AccountsState
  setActiveAccount(id: string): Promise<void>
  addAccount(): Promise<void>
  removeAccount(id: string): Promise<void>
  /** Rate-limit offer: make `account` the active one and restart this chat's runner on the same session with it. */
  continueWithAccount(chatId: string, account: string, opts?: { resume?: boolean }): Promise<void>
  /** Codex accounts (codex/accounts.ts); `active` is global, running Codex chats keep the account they started with. */
  codexAccounts: AccountsState
  /** Cached Codex usage per account id, kept current via codex:usageAllChanged. */
  codexAccountUsage: Record<string, PlanUsage | null>
  setActiveCodexAccount(id: string): Promise<void>
  addCodexAccount(): Promise<void>
  removeCodexAccount(id: string): Promise<void>
  usageHistoryOpen: boolean
  theme: Theme
  diffTint: DiffTint
  /** Preferred editor / terminal ids ('' = first detected; editor 'system' = OS handler). */
  editor: string
  terminal: string
  setEditor(id: string): void
  setTerminal(id: string): void
  findOpen: boolean
  /** Git working-tree changes keyed by cwd. */
  changes: Record<string, ChangesEntry>
  changesOpen: boolean
  /** Changes dock covers the window below the title row (not persisted). */
  changesMax: boolean
  changesWidth: number
  diffLayout: 'unified' | 'split'
  /** Fraction of the right dock's height given to the top panel (Changes) when Changes and Terminal are both open. */
  dockSplit: number
  /** Integrated terminals per folder (not persisted; the shells live in the main process). */
  terminals: Record<string, { tabs: TermTab[]; active: string | null; counter: number }>
  terminalOpen: boolean
  terminalsLoaded: boolean
  sidebarWidth: number

  loadSessions(): Promise<void>
  restoreTabs(): Promise<void>
  loadMeta(items: { sessionId: string; cwd: string; engine?: Engine }[]): Promise<void>
  /** Open a session in a tab; `background` leaves the active chat alone (startup restore). */
  openSession(s: SessionSummary, fork?: boolean, background?: boolean): Promise<void>
  /** `engine` defaults to the project's default engine; Codex chats take `codexMode` (default: last used). */
  newChat(opts: { cwd: string; model?: string; permissionMode: PermissionMode; engine?: Engine; codexMode?: CodexMode; chatId?: string; title?: string; background?: boolean }): Promise<string>
  /** A general chat (no project folder) with the last-used model, effort and mode. */
  newGeneralChat(opts?: { engine?: 'local'; model?: string }): Promise<void>
  activate(chatId: string | null): void
  openAgentView(chatId: string, toolUseId: string): void
  closeAgentView(): void
  openWorkflows(root: string): void
  closeWorkflows(): void
  setWorkflowDraft(root: string, draft: WorkflowDraft | null): void
  closeTab(chatId: string): void
  toggleTerminal(): void
  restoreTerminals(): Promise<void>
  setUpdateCheck(v: boolean): void
  dismissUpdate(): void
  checkUpdate(): Promise<void>
  downloadUpdate(): Promise<void>
  installUpdate(): Promise<void>
  /** Checks the login of an account (default: the active one); resolves with its state. */
  checkAuth(account?: string): Promise<AuthStatus['state'] | null>
  openLogin(provider?: 'claude' | 'codex', account?: string): void
  /** `ok` = the login succeeded (a pending new account is kept, else it is removed). */
  closeLogin(ok?: boolean): void
  openUsageHistory(): void
  closeUsageHistory(): void
  newTerminal(cwd: string): Promise<void>
  runInTerminal(cwd: string, text: string, run: boolean): Promise<void>
  killTerminal(id: string): void
  setActiveTerminal(cwd: string, id: string): void
  clearChat(chatId: string): Promise<void>
  /** "Edit from here": drop a user message and everything after it (Claude chats; forks the session before it) and put its text back in the composer. */
  rewindChat(chatId: string, userMsgId: string, opts: { restoreFiles: boolean }): Promise<void>
  setKeepWarm(sessionId: string, on: boolean): void
  setFlagged(sessionId: string, on: boolean): void
  /** Remote Control (claude.ai/code, mobile app) for a session; project chats only. */
  setRemote(sessionId: string, on: boolean): void
  tickKeepWarm(): Promise<void>
  /** Queue the draft-less message for later (time or limit reset); the composer is cleared by the caller. */
  schedule(chatId: string, text: string, when: { sendAt?: number; afterReset?: boolean }): void
  /** Send due scheduled messages of idle chats. */
  tickScheduled(): void
  /** Summary card shown when returning after a long absence. */
  awaySummary: boolean
  setAwaySummary(v: boolean): void
  awayCard: AwayItem[] | null
  dismissAway(): void
  sendMessage(chatId: string, text: string, images?: ImageAttachment[], fromDraft?: boolean): Promise<void>
  /** Queue a message; fromDraft (default) also clears the composer. */
  enqueue(chatId: string, text: string, images: ImageAttachment[], fromDraft?: boolean): void
  removeQueued(chatId: string, id: string): void
  sendQueuedNow(chatId: string, id: string): Promise<void>
  addAttachments(chatId: string, images: ImageAttachment[]): void
  removeAttachment(chatId: string, id: string): void
  setNotifications(v: boolean): void
  setNotifySound(v: boolean): void
  setSkillsCorner(v: SkillsCornerMode): void
  setTheme(theme: Theme): void
  setDiffTint(v: DiffTint): void
  setFindOpen(v: boolean): void
  respond(chatId: string, requestId: string, response: Parameters<Window['desktop']['respond']>[2]): Promise<void>
  interrupt(chatId: string): Promise<void>
  setModel(chatId: string, model: string): Promise<void>
  setEffort(chatId: string, effort: string): Promise<void>
  /** Codex chats take a CodexMode. */
  setMode(chatId: string, mode: PermissionMode | CodexMode | OdysseusMode): Promise<void>
  setDraft(chatId: string, text: string): void
  setSearch(q: string): void
  setRecentHours(h: number): void
  setShowArchived(v: boolean): void
  toggleShownSchedules(root: string): void
  /** Bring an archived chat back (Claude: drop it from hiddenSessions; Codex: thread/unarchive). */
  unarchiveSession(sessionId: string): Promise<void>
  toggleChanges(): void
  toggleChangesMax(): void
  setChangesMax(v: boolean): void
  setChangesWidth(px: number): void
  setDiffLayout(l: 'unified' | 'split'): void
  setDockSplit(f: number): void
  setSidebarWidth(px: number): void
  refreshChanges(cwd: string): Promise<void>
  addComment(chatId: string, c: Omit<ReviewComment, 'id'>): void
  updateComment(chatId: string, id: string, text: string): void
  removeComment(chatId: string, id: string): void
  /** Send all review comments as one message (queued while busy) and clear them. */
  sendComments(chatId: string): void
  setShowNewDialog(v: boolean, cwd?: string): void
  pinProject(dir: string): void
  unpinProject(dir: string): void
  setProjectOrder(order: string[]): void
  renameSession(s: SessionSummary, title: string): Promise<void>
  deleteSession(s: SessionSummary): Promise<void>
  /** Close its chats, delete all its transcripts, forget pin and order. */
  removeProject(cwd: string): Promise<void>
  setSessionSortTime(sessionId: string, t: number): void
  setProjectDefaults(root: string, d: ProjectDefaults | null): void
  /** Display name only; empty or the folder name resets it. */
  renameProject(cwd: string, name: string): void
  /** Empty text removes the note. */
  setProjectNote(root: string, text: string): void
  /** Prefill for the next FindBar mount, and a counter that remounts it. */
  findQuery: string
  findSeq: number
  /** Opens the in-chat find bar with a query (used by the sidebar's message search). */
  openFind(query: string): void
  /** Continue a chat in the other engine: sends a condensed transcript as the first message of a new chat in the same folder. */
  handoffChat(chatId: string, engine: Engine): Promise<void>
}

const prefs = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem(k)
      return v == null ? d : (JSON.parse(v) as T)
    } catch {
      return d
    }
  },
  set(k: string, v: unknown): void {
    try {
      localStorage.setItem(k, JSON.stringify(v))
    } catch {
      /* ignore */
    }
    if (SHARED_PREFS.includes(k)) void Promise.resolve(window.desktop.setSharedPref(k, JSON.stringify(v))).catch(() => {})
  },
}

function applyShared(key: string, value: unknown): void {
  const cur = (useStore.getState() as unknown as Record<string, unknown>)[key]
  if (JSON.stringify(value) === JSON.stringify(cur)) return
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* ignore */
  }
  useStore.setState({ [key]: value } as never)
}

/** Pull the shared prefs from main; the desktop seeds main with its own values for keys main lacks. */
export async function syncSharedPrefs(): Promise<void> {
  let remote: Record<string, unknown>
  try {
    remote = await window.desktop.getSharedPrefs()
  } catch {
    return
  }
  for (const key of SHARED_PREFS) {
    if (key in remote) applyShared(key, remote[key])
    else if (!isPhone) {
      const v = (useStore.getState() as unknown as Record<string, unknown>)[key]
      void Promise.resolve(window.desktop.setSharedPref(key, JSON.stringify(v))).catch(() => {})
    }
  }
}

// Stale pref: the sidebar can no longer be hidden.
try {
  localStorage.removeItem('sidebarOpen')
} catch {
  /* ignore */
}

// Move `d` in projectOrder to just after the last pinned project (front if none), persisting it.
function placeAfterPinned(s: { pinnedProjects: string[]; projectOrder: string[] }, d: string): void {
  const order = s.projectOrder.filter((c) => c !== d)
  let at = 0
  order.forEach((c, i) => {
    if (s.pinnedProjects.includes(c)) at = i + 1
  })
  order.splice(at, 0, d)
  s.projectOrder = order
  prefs.set('projectOrder', order)
}

let lastKeepAwake: boolean | undefined
let lastTrayBadge: TrayBadge | undefined
/** Keeps the PC awake while a chat's cache is being kept warm (an idle/sleeping PC would let the cache expire). */
function syncKeepAwake(): void {
  if (isPhone) return
  const st = useStore.getState()
  const now = Date.now()
  const wanted = Object.values(st.chats).some((chat) => {
    const sid = chat.sessionId
    if (chat.closed || !sid || !isClaude(chat.engine) || !st.keepWarm.includes(sid)) return false
    const lastReal = chat.lastResponseAt || st.meta[sid]?.lastAt
    if (!lastReal || now - lastReal > KEEP_WARM_MAX_IDLE_MS) return false
    if (chat.status === 'running' || chat.status === 'compacting' || st.warming[sid]) return true
    const ttl = st.meta[sid]?.cacheTtlMs ?? 300_000
    return Math.max(lastReal, st.warmedAt[sid] ?? 0) + ttl > now
  })
  if (wanted === lastKeepAwake) return
  lastKeepAwake = wanted
  window.desktop.setKeepAwake(wanted)
}

function titleFor(s: SessionSummary): string {
  return s.customTitle || s.summary || s.firstPrompt || 'Untitled session'
}

export type SkillsCornerMode = 'shown' | 'hidden'

/** True for the folder of the general chats (identity of a general chat is purely its cwd). */
export function isGeneral(cwd?: string): boolean {
  const dir = useStore.getState().generalDir
  return !!cwd && !!dir && cwd === dir
}

export interface ProjectDefaults {
  model?: string
  effort?: string
  /** Absent = claude. model/effort belong to this engine. */
  engine?: Engine
}

/** Engine of a session row / live chat (absent or unknown = claude). */
function engineOf(e?: string): Engine {
  return e === 'codex' || e === 'local' || e === 'odysseus' ? e : 'claude'
}

/** Whether the Codex engine can be offered at all (`codex:status` says installed). */
export function codexInstalled(): boolean {
  return !!useStore.getState().codexStatus?.installed
}

/** Claude can be offered: not known to be logged out ('unknown', e.g. on the phone, counts as available). Usable as a selector. */
export function claudeAvailable(s: { auth: 'unknown' | 'in' | 'out' } = useStore.getState()): boolean {
  return s.auth !== 'out'
}

/** Codex can be offered: installed and not known to be logged out. Usable as a selector. */
export function codexAvailable(s: { codexStatus?: { installed?: boolean; loggedIn?: boolean } | null } = useStore.getState()): boolean {
  return !!s.codexStatus?.installed && s.codexStatus.loggedIn !== false
}

/** Engine a new chat in this folder starts with: the project's default (claude unless Codex is available and chosen, or Claude isn't). */
export function engineFor(cwd: string): Engine {
  const st = useStore.getState()
  if (!codexAvailable(st)) return 'claude'
  return st.projectDefaults[projectRoot(cwd)]?.engine === 'codex' || !claudeAvailable(st) ? 'codex' : 'claude'
}

/** Model a new/resumed chat in this folder starts with: the project's default (when it is for this engine), else the last used. */
export function modelFor(cwd: string, engine: Engine = 'claude'): string {
  const st = useStore.getState()
  const d = st.projectDefaults[projectRoot(cwd)]
  const mine = d && (d.engine ?? 'claude') === engine ? d.model : undefined
  if (engine === 'odysseus') return st.lastOdysseusModel || 'default'
  return mine ?? (engine === 'codex' ? st.lastCodexModel : engine === 'local' ? st.lastLocalModel || 'default' : st.lastModel)
}

export function effortFor(cwd: string, engine: Engine = 'claude'): string {
  const st = useStore.getState()
  const d = st.projectDefaults[projectRoot(cwd)]
  const mine = d && (d.engine ?? 'claude') === engine ? d.effort : undefined
  return engine === 'local' || engine === 'odysseus' ? 'default' : (mine ?? (engine === 'codex' ? st.lastCodexEffort : st.lastEffort))
}

/** A Codex turn failed because the login is missing or expired. */
const CODEX_AUTH_ERROR = /unauthori[sz]ed|\b401\b|not logged in|log ?in|sign ?in|authenticat|refresh token|token (is )?(expired|invalid)/i

/** Diff add/remove coloring: whole row or only the line-number gutter. */
export type DiffTint = 'row' | 'gutter'

export const useStore = create<State>()(
  immer((set, get) => ({
    sessions: [],
    sessionsLoaded: false,
    live: {},
    setLive(list) {
      set((s) => {
        const next: Record<string, LiveChat> = {}
        for (const l of list) if (l.sessionId) next[l.sessionId] = l
        s.live = next
      })
    },
    meta: {},
    modelMax: {},
    chats: {},
    tabs: [],
    recent: [],
    activeChatId: null,
    workflowsRoot: null,
    agentView: null,
    workflowDrafts: {},
    showNewDialog: false,
    newDialogCwd: null,
    generalDir: '',
    pinnedProjects: prefs.get<string[]>('pinnedProjects', []),
    projectOrder: prefs.get<string[]>('projectOrder', []),
    projectNames: prefs.get<Record<string, string>>('projectNames', {}),
    projectNotes: prefs.get<Record<string, string>>('projectNotes', {}),
    findQuery: '',
    findSeq: 0,
    hiddenSessions: prefs.get<string[]>('hiddenSessions', []),
    flaggedSessions: prefs.get<string[]>('flaggedSessions', []),
    showArchived: prefs.get<boolean>('showArchived', false),
    shownSchedules: prefs.get<string[]>('shownSchedules', []),
    sessionSortTime: prefs.get<Record<string, number>>('sessionSortTime', {}),
    keepWarm: prefs.get<string[]>('keepWarm', []),
    remoteSessions: prefs.get<string[]>('remoteSessions', []),
    remote: {},
    warmedAt: prefs.get<Record<string, number>>('warmedAt', {}),
    warming: {},
    warmRetryAt: {},
    changes: {},
    changesOpen: prefs.get('changesOpen', false),
    changesMax: false,
    changesWidth: prefs.get('changesWidth', 520),
    diffLayout: prefs.get<'unified' | 'split'>('diffLayout', 'unified'),
    dockSplit: prefs.get('dockSplit', 0.5),
    terminals: {},
    terminalOpen: prefs.get('terminalOpen', false),
    terminalsLoaded: false,
    sidebarWidth: prefs.get('sidebarWidth', 390),
    search: '',
    recentHours: prefs.get('recentHours', 14),
    lastModel: prefs.get('lastModel', 'default'),
    lastEffort: prefs.get('lastEffort', 'default'),
    lastCodexModel: prefs.get('lastCodexModel', 'default'),
    lastCodexEffort: prefs.get('lastCodexEffort', 'default'),
    // Always start Codex sessions in full-access (like Claude's bypassPermissions); the picker can still change one session.
    lastCodexMode: 'full-access' as CodexMode,
    codexStatus: null,
    codexModels: [],
    codexUsage: null,
    localStatus: null,
    lastLocalModel: prefs.get('lastLocalModel', ''),
    async checkLocal() {
      const st = await window.desktop.localStatus().catch(() => null)
      if (st) set((s) => void (s.localStatus = st))
    },
    odysseusStatus: null,
    lastOdysseusModel: prefs.get('lastOdysseusModel', ''),
    lastOdysseusMode: prefs.get<OdysseusMode>('lastOdysseusMode', 'auto'),
    async checkOdysseus() {
      lastOdysseusCheck = Date.now()
      const st = await window.desktop.odysseusStatus().catch(() => null)
      if (st) set((s) => void (s.odysseusStatus = st))
    },
    async checkCodex(account) {
      const st = await window.desktop.codexStatus(account).catch(() => null)
      if (!st) return null
      // `codexStatus` / `codexUsage` describe the active Codex account only.
      if (account && account !== get().codexAccounts.active) return st
      set((s) => void (s.codexStatus = st))
      if (st.installed && st.loggedIn) {
        const u = await window.desktop.codexUsage(account).catch(() => null)
        if (u) set((s) => void (s.codexUsage = u))
      }
      return st
    },
    async loadCodexModels() {
      if (get().codexModels.length) return
      const m = await window.desktop.codexModels().catch(() => [] as ModelChoice[])
      if (m.length) set((s) => void (s.codexModels = m))
    },
    projectDefaults: prefs.get<Record<string, ProjectDefaults>>('projectDefaults', {}),
    // Always start sessions with permissions bypassed (--dangerously-skip-permissions).
    lastMode: 'bypassPermissions' as PermissionMode,
    lastCwd: prefs.get('lastCwd', ''),
    notifications: prefs.get('notifications', true),
    notifySound: prefs.get('notifySound', true),
    awaySummary: prefs.get('awaySummary', true),
    awayCard: null,
    accountSwitchAt: prefs.get('accountSwitchAt', 90),
    setAccountSwitchAt(v) {
      prefs.set('accountSwitchAt', v)
      set((s) => {
        s.accountSwitchAt = v
      })
    },
    autoSwitchAccount: prefs.get('autoSwitchAccount', false),
    setAutoSwitchAccount(v) {
      prefs.set('autoSwitchAccount', v)
      set((s) => {
        s.autoSwitchAccount = v
      })
    },
    accountUsage: {},
    async compactThenSwitch(chatId, account) {
      const c0 = get().chats[chatId]
      if (isPhone || !c0 || !isClaude(c0.engine) || c0.status === 'running' || c0.status === 'compacting') return
      await get().sendMessage(chatId, '/compact')
      // Wait for the compaction turn to end (status back to idle), at most 5 minutes.
      const t0 = Date.now()
      let started = false
      while (Date.now() - t0 < 5 * 60_000) {
        await new Promise((r) => setTimeout(r, 400))
        const c = get().chats[chatId]
        if (!c || c.closed) return
        if (c.status === 'running' || c.status === 'compacting') started = true
        else if (c.status === 'idle' && (started || Date.now() - t0 > 20_000)) break
      }
      const c = get().chats[chatId]
      if (!c || c.closed || c.status !== 'idle' || c.error) return
      await get().continueWithAccount(chatId, account)
    },
    resumeOnSwitch: prefs.get('resumeOnSwitch', true),
    setResumeOnSwitch(v) {
      prefs.set('resumeOnSwitch', v)
      set((s) => {
        s.resumeOnSwitch = v
      })
    },
    claudeUsage: null,
    limitDismissed: {},
    dismissLimitPrompt(key, percent) {
      set((s) => {
        s.limitDismissed[key] = percent
      })
    },
    skillsCorner: (prefs.get<string>('skillsCorner', 'shown') === 'hidden' ? 'hidden' : 'shown') as SkillsCornerMode,
    updateCheck: prefs.get('updateCheck', true),
    dismissedUpdate: prefs.get('dismissedUpdate', ''),
    update: null,
    updateProgress: null,
    auth: 'unknown',
    loginOpen: false,
    loginProvider: 'claude' as const,
    loginAccount: undefined,
    loginPending: null,
    accounts: { active: 'default', accounts: [{ id: 'default' }] },
    codexAccounts: { active: 'default', accounts: [{ id: 'default' }] },
    codexAccountUsage: {},
    usageHistoryOpen: false,
    theme: prefs.get<Theme>('theme', 'system'),
    diffTint: prefs.get<DiffTint>('diffTint', 'row'),
    editor: prefs.get('editor', ''),
    terminal: prefs.get('terminal', ''),
    setEditor(id) {
      prefs.set('editor', id)
      set((s) => {
        s.editor = id
      })
    },
    setTerminal(id) {
      prefs.set('terminal', id)
      set((s) => {
        s.terminal = id
      })
    },
    findOpen: false,

    async loadSessions() {
      const sessions = await window.desktop.listSessions()
      set((s) => {
        s.sessions = sessions
        s.sessionsLoaded = true
        // Prune /clear bookkeeping against what is on disk (and open chats, whose new
        // session has no transcript yet); this runs only after a successful load.
        const disk = new Set(sessions.map((x) => x.sessionId))
        const open = new Set(Object.values(s.chats).filter((c) => !c.closed && c.sessionId).map((c) => c.sessionId as string))
        const hidden = isPhone ? s.hiddenSessions : s.hiddenSessions.filter((id) => disk.has(id))
        if (hidden.length !== s.hiddenSessions.length) {
          s.hiddenSessions = hidden
          prefs.set('hiddenSessions', hidden)
        }
        const keys = Object.keys(s.sessionSortTime)
        const live = isPhone ? keys : keys.filter((id) => disk.has(id) || open.has(id))
        if (live.length !== keys.length) {
          for (const id of keys) if (!live.includes(id)) delete s.sessionSortTime[id]
          prefs.set('sessionSortTime', s.sessionSortTime)
        }
        const fl = isPhone ? s.flaggedSessions : s.flaggedSessions.filter((id) => disk.has(id) || open.has(id))
        if (fl.length !== s.flaggedSessions.length) {
          s.flaggedSessions = fl
          prefs.set('flaggedSessions', fl)
        }
        const kw = s.keepWarm.filter((id) => disk.has(id) || open.has(id))
        if (kw.length !== s.keepWarm.length) {
          s.keepWarm = kw
          prefs.set('keepWarm', kw)
        }
        const wk = Object.keys(s.warmedAt)
        if (wk.some((id) => !disk.has(id) && !open.has(id))) {
          for (const id of wk) if (!disk.has(id) && !open.has(id)) delete s.warmedAt[id]
          prefs.set('warmedAt', s.warmedAt)
        }
        for (const c of Object.values(s.chats)) {
          const match = sessions.find((x) => x.sessionId === c.sessionId)
          if (match && !c.title.trim()) c.title = titleFor(match)
          if (match && match.customTitle) c.title = match.customTitle
        }
      })
    },

    async restoreTabs() {
      // A phone must not start runners on the PC for tabs it had open earlier.
      if (isPhone) return
      const saved = prefs.get<{ sessions: string[]; active: string | null }>('openTabs', { sessions: [], active: null })
      const list = get().sessions
      // Open in the background so a chat the user clicks meanwhile keeps the focus;
      // only the chat that was active before the restart gets activated, and only if
      // the user has not picked another one by then.
      for (const id of new Set(saved.sessions)) {
        const sess = list.find((x) => x.sessionId === id)
        if (!sess) continue
        if (Object.values(get().chats).some((c) => c.sessionId === id)) continue
        await get().openSession(sess, false, true)
        if (id === saved.active && !get().activeChatId) {
          const chat = Object.values(get().chats).find((c) => c.sessionId === id)
          if (chat) get().activate(chat.chatId)
        }
      }
      tabsRestored = true
      await restoreScheduled()
    },

    async loadMeta(items) {
      if (!items.length) return
      const metas = await window.desktop.getSessionMeta(items)
      set((s) => {
        for (const m of metas) s.meta[m.sessionId] = m
      })
    },

    async openSession(sess, fork = false, background = false) {
      const existing = Object.values(get().chats).find((c) => c.sessionId === sess.sessionId && !c.closed)
      if (existing && !fork) {
        if (!background) get().activate(existing.chatId)
        return
      }
      // A chat of this session that failed or ended stays listed as closed: reuse it (it restarts on the next send)
      // instead of piling up another chat per click.
      if (!fork) {
        const closed = Object.values(get().chats).find((c) => c.sessionId === sess.sessionId && c.closed)
        if (closed) {
          if (!background) get().activate(closed.chatId)
          return
        }
      }
      if (!fork) {
        // A runner for this session already lives in the main process (started here before a reload, or by another client).
        const liveChat = (await window.desktop.liveChats().catch(() => [] as LiveChat[])).find((l) => l.sessionId === sess.sessionId)
        if (liveChat && (await attachLive(liveChat.chatId, { background, title: titleFor(sess) }))) return
      }
      const chatId = crypto.randomUUID()
      const cwd = sess.cwd || (await window.desktop.homeDir())
      const engine = engineOf(sess.engine)
      // A forked local or Odysseus chat picks its new session id here (Claude-style); Codex threads get theirs from the runner.
      const forkId = fork && (engine === 'local' || engine === 'odysseus') ? crypto.randomUUID() : undefined
      const codexMode = engine === 'codex' ? get().lastCodexMode : undefined
      const mode = get().lastMode
      const model = modelFor(cwd, engine)
      const effort = effortFor(cwd, engine)
      if (engine === 'codex') {
        void get().checkCodex()
        void get().loadCodexModels()
      }
      if (engine === 'local') void get().checkLocal()
      if (!isGeneral(cwd)) void get().checkOdysseus()
      set((s) => {
        s.chats[chatId] = {
          ...emptyModel(),
          chatId,
          createdAt: Date.now(),
          title: fork ? `Fork of ${titleFor(sess)}` : titleFor(sess),
          cwd,
          sessionId: fork ? forkId : sess.sessionId,
          pending: [],
          models: [],
          requestedModel: model,
          requestedEffort: effort,
          requestedMode: mode,
          transcriptLoaded: false,
          draft: '',
          unread: false,
          ...chatExtras(engine, codexMode),
        }
        s.tabs.push(chatId)
        if (background) {
          s.recent = [...s.recent.filter((x) => x !== chatId), chatId]
        } else {
          s.activeChatId = chatId
          s.workflowsRoot = null
          s.recent = [chatId, ...s.recent.filter((x) => x !== chatId)]
        }
      })
      const entries = await window.desktop.getMessages(sess.sessionId, sess.cwd, engine)
      set((s) => {
        const c = s.chats[chatId]
        if (!c) return
        applyTranscript(c, entries)
        restoreFinishedAgents(c, entries)
        c.transcriptLoaded = true
      })
      const opts: StartChatOptions = { chatId, cwd, permissionMode: mode, resume: sess.sessionId, fork, ...engineOptions({ engine, codexMode, odysseusMode: get().chats[chatId]?.odysseusMode }, forkId) }
      if (model !== 'default') opts.model = model
      if (effort !== 'default') opts.effort = effort as EffortLevel
      await startRunner(chatId, opts)
      refreshAfterStart(chatId)
    },

    async newChat({ cwd, model: picked, permissionMode, engine: wanted, codexMode: pickedMode, chatId = crypto.randomUUID(), title, background }) {
      const asked = wanted ?? engineFor(cwd)
      // An explicit Odysseus request never falls back to Claude; an unreachable server reports itself in the chat.
      const engine: Engine = asked === 'odysseus' ? 'odysseus' : asked === 'codex' && codexAvailable() ? 'codex' : !claudeAvailable() && codexAvailable() ? 'codex' : 'claude'
      const codex = engine === 'codex'
      const ody = engine === 'odysseus'
      const codexMode: CodexMode = pickedMode ?? get().lastCodexMode
      const model = picked ?? modelFor(cwd, engine)
      const effort = effortFor(cwd, engine)
      if (picked !== undefined) prefs.set(codex ? 'lastCodexModel' : ody ? 'lastOdysseusModel' : 'lastModel', model)
      if (codex) prefs.set('lastCodexMode', codexMode)
      else if (!ody) prefs.set('lastMode', permissionMode)
      const rootCwd = background ? get().lastCwd : projectRoot(cwd)
      prefs.set('lastCwd', rootCwd)
      if (codex) {
        void get().checkCodex()
        void get().loadCodexModels()
      }
      if (!isGeneral(cwd)) void get().checkOdysseus()
      set((s) => {
        if (picked !== undefined) {
          if (codex) s.lastCodexModel = model
          else if (ody) s.lastOdysseusModel = model
          else s.lastModel = model
        }
        if (codex) s.lastCodexMode = codexMode
        else if (!ody) s.lastMode = permissionMode
        s.lastCwd = rootCwd
        s.chats[chatId] = {
          ...emptyModel(),
          chatId,
          createdAt: Date.now(),
          title: title ?? 'New chat',
          cwd,
          // A Codex thread id only exists once thread/start answered (system init sets it).
          sessionId: codex ? undefined : chatId,
          pending: [],
          models: [],
          requestedModel: model,
          requestedEffort: effort,
          requestedMode: permissionMode,
          transcriptLoaded: true,
          draft: '',
          unread: false,
          ...chatExtras(engine, codexMode),
        }
        s.tabs.push(chatId)
        if (background) s.recent = [...s.recent.filter((x) => x !== chatId), chatId]
        else {
          s.activeChatId = chatId
          s.workflowsRoot = null
          s.recent = [chatId, ...s.recent.filter((x) => x !== chatId)]
          s.showNewDialog = false
        }
      })
      const opts: StartChatOptions = { chatId, cwd, permissionMode, ...engineOptions({ engine, codexMode, odysseusMode: get().chats[chatId]?.odysseusMode }), ...(title ? { title } : {}) }
      if (model !== 'default') opts.model = model
      if (effort !== 'default') opts.effort = effort as EffortLevel
      await startRunner(chatId, opts)
      refreshAfterStart(chatId)
      return chatId
    },

    async newGeneralChat(o) {
      const chatId = crypto.randomUUID()
      const { generalDir: cwd, lastMode: permissionMode } = get()
      if (!cwd) return
      const st0 = get()
      const autoLocal = !o?.engine && !claudeAvailable(st0) && !!st0.localStatus?.available && st0.localStatus.models.length > 0
      const local = o?.engine === 'local' || autoLocal
      const model = local ? (o?.model ?? get().lastLocalModel) || 'default' : get().lastModel
      if (local) {
        void get().checkLocal()
        if (o?.model) {
          prefs.set('lastLocalModel', o.model)
          set((s) => void (s.lastLocalModel = o.model!))
        }
      }
      set((s) => {
        s.chats[chatId] = {
          ...emptyModel(),
          chatId,
          createdAt: Date.now(),
          title: 'New chat',
          cwd,
          sessionId: chatId,
          pending: [],
          models: [],
          requestedModel: model,
          requestedEffort: local ? 'default' : get().lastEffort,
          requestedMode: permissionMode,
          transcriptLoaded: true,
          draft: '',
          unread: false,
          ...chatExtras(local ? 'local' : 'claude'),
        }
        s.tabs.push(chatId)
        s.activeChatId = chatId
        s.workflowsRoot = null
        s.recent = [chatId, ...s.recent.filter((x) => x !== chatId)]
      })
      const opts: StartChatOptions = { chatId, cwd, permissionMode, ...(local ? { engine: 'local' as const } : {}) }
      if (model !== 'default') opts.model = model
      if (!local && get().lastEffort !== 'default') opts.effort = get().lastEffort as EffortLevel
      await startRunner(chatId, opts)
      refreshAfterStart(chatId)
    },

    activate(chatId) {
      set((s) => {
        s.activeChatId = chatId
        s.agentView = null
        if (chatId) s.workflowsRoot = null
        if (chatId && s.chats[chatId]) {
          s.chats[chatId].unread = false
          s.recent = [chatId, ...s.recent.filter((x) => x !== chatId)]
        }
      })
    },

    openAgentView(chatId, toolUseId) {
      if (!get().chats[chatId]) return
      get().activate(chatId)
      set((s) => {
        s.agentView = { chatId, toolUseId }
      })
    },

    closeAgentView() {
      set((s) => {
        s.agentView = null
      })
    },

    openWorkflows(root) {
      set((s) => {
        s.workflowsRoot = root
        s.agentView = null
      })
    },

    setWorkflowDraft(root, draft) {
      set((s) => {
        if (draft) s.workflowDrafts[root] = draft
        else delete s.workflowDrafts[root]
      })
    },

    closeWorkflows() {
      set((s) => {
        s.workflowsRoot = null
      })
    },

    closeTab(chatId) {
      closedHere.add(chatId)
      void window.desktop.closeChat(chatId)
      set((s) => {
        delete s.chats[chatId]
        if (s.agentView?.chatId === chatId) s.agentView = null
        s.tabs = s.tabs.filter((t) => t !== chatId)
        s.recent = s.recent.filter((t) => t !== chatId && s.tabs.includes(t))
        // Fall back to the chat used most recently before this one, else an empty pane.
        // The phone falls back to the list.
        if (s.activeChatId === chatId) s.activeChatId = isPhone ? null : (s.recent[0] ?? null)
        if (s.activeChatId && s.chats[s.activeChatId]) s.chats[s.activeChatId].unread = false
      })
    },

    async clearChat(chatId) {
      const c = get().chats[chatId]
      if (!c) return
      await window.desktop.closeChat(chatId)
      const codex = c.engine === 'codex'
      // A Codex thread gets its id from the runner (system init); Claude and local sessions get theirs here.
      const sessionId = codex ? undefined : crypto.randomUUID()
      // The cleared chat keeps its sidebar slot: the old session is hidden and the new
      // one inherits its sort time (chains A -> B -> C keep A's slot).
      const oldId = c.sessionId
      const keep =
        (oldId ? get().sessionSortTime[oldId] : undefined) ??
        get().sessions.find((x) => x.sessionId === oldId)?.createdAt ??
        c.createdAt ??
        Date.now()
      set((s) => {
        const x = s.chats[chatId]
        if (!x) return
        if (oldId) {
          if (!s.hiddenSessions.includes(oldId)) s.hiddenSessions.push(oldId)
          delete s.sessionSortTime[oldId]
        }
        if (sessionId) s.sessionSortTime[sessionId] = keep
        else codexSortSlot.set(chatId, keep)
        if (oldId) {
          const i = s.keepWarm.indexOf(oldId)
          if (i >= 0 && sessionId) {
            s.keepWarm[i] = sessionId
            prefs.set('keepWarm', s.keepWarm)
          }
          const fi = s.flaggedSessions.indexOf(oldId)
          if (fi >= 0 && sessionId) {
            s.flaggedSessions[fi] = sessionId
            prefs.set('flaggedSessions', s.flaggedSessions)
          }
          // Remote Control does not carry over to the new session id.
          if (s.remoteSessions.includes(oldId)) {
            s.remoteSessions = s.remoteSessions.filter((id) => id !== oldId)
            prefs.set('remoteSessions', s.remoteSessions)
          }
          if (oldId in s.warmedAt) {
            delete s.warmedAt[oldId]
            prefs.set('warmedAt', s.warmedAt)
          }
        }
        prefs.set('hiddenSessions', s.hiddenSessions)
        prefs.set('sessionSortTime', s.sessionSortTime)
        Object.assign(x, emptyModel(), {
          sessionId,
          createdAt: keep,
          title: 'New chat',
          pending: [],
          context: undefined,
          closed: false,
          transcriptLoaded: true,
          unread: false,
          queue: [],
          commands: x.commands,
        })
      })
      const opts: StartChatOptions = { chatId, cwd: c.cwd, permissionMode: c.requestedMode, ...engineOptions(c, sessionId) }
      if (c.requestedModel && c.requestedModel !== 'default') opts.model = c.requestedModel
      if (c.requestedEffort && c.requestedEffort !== 'default') opts.effort = c.requestedEffort as EffortLevel
      await startRunner(chatId, opts)
      refreshAfterStart(chatId)
    },

    async rewindChat(chatId, userMsgId, { restoreFiles }) {
      const c = get().chats[chatId]
      if (!c || !isClaude(c.engine) || !c.sessionId || c.status === 'running' || c.status === 'compacting') return
      const idx = c.messages.findIndex((m) => m.id === userMsgId && m.role === 'user')
      if (idx < 0) return
      const oldId = c.sessionId
      const msg = c.messages[idx]
      const text = msg.blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('\n\n')
      const images: ImageAttachment[] = msg.blocks.flatMap((b) => (b.kind === 'image' ? [{ id: crypto.randomUUID(), mediaType: b.mediaType, data: b.data } as ImageAttachment] : []))
      // Files first, while the runner (which holds the checkpoints) is still alive. A closed chat has no runner, so it is simply not offered.
      if (restoreFiles && !c.closed) {
        const r = await window.desktop.rewindFiles(chatId, userMsgId, false)
        if (!r.canRewind) {
          set((s) => {
            if (s.chats[chatId]) s.chats[chatId].error = `Could not restore files: ${r.error ?? 'unknown error'}`
          })
          return
        }
      }
      await window.desktop.closeChat(chatId)
      const parent = await window.desktop.rewindPoint(c.cwd, oldId, userMsgId)
      const restoreDraft = (): void => {
        set((s) => {
          const x = s.chats[chatId]
          if (!x) return
          x.draft = text
          x.attachments = images
        })
        requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus())
      }
      if (!parent) {
        // First message: nothing to keep, same as /clear.
        await get().clearChat(chatId)
        restoreDraft()
        return
      }
      const sessionId = crypto.randomUUID()
      const keep = get().sessionSortTime[oldId] ?? get().sessions.find((x) => x.sessionId === oldId)?.createdAt ?? c.createdAt ?? Date.now()
      set((s) => {
        const x = s.chats[chatId]
        if (!x) return
        if (!s.hiddenSessions.includes(oldId)) s.hiddenSessions.push(oldId)
        delete s.sessionSortTime[oldId]
        s.sessionSortTime[sessionId] = keep
        const i = s.keepWarm.indexOf(oldId)
        if (i >= 0) {
          s.keepWarm[i] = sessionId
          prefs.set('keepWarm', s.keepWarm)
        }
        const fi = s.flaggedSessions.indexOf(oldId)
        if (fi >= 0) {
          s.flaggedSessions[fi] = sessionId
          prefs.set('flaggedSessions', s.flaggedSessions)
        }
        if (s.remoteSessions.includes(oldId)) {
          s.remoteSessions = s.remoteSessions.filter((id) => id !== oldId)
          prefs.set('remoteSessions', s.remoteSessions)
        }
        if (oldId in s.warmedAt) {
          delete s.warmedAt[oldId]
          prefs.set('warmedAt', s.warmedAt)
        }
        prefs.set('hiddenSessions', s.hiddenSessions)
        prefs.set('sessionSortTime', s.sessionSortTime)
        // Keep the messages before the chosen one; everything else restarts with the new runner.
        const kept = x.messages.slice(0, idx)
        Object.assign(x, emptyModel(), {
          messages: kept,
          sessionId,
          createdAt: keep,
          pending: [],
          context: undefined,
          closed: false,
          transcriptLoaded: true,
          unread: false,
          queue: [],
          comments: [],
          commands: x.commands,
        })
      })
      const opts: StartChatOptions = { chatId, cwd: c.cwd, permissionMode: c.requestedMode, resume: oldId, fork: true, resumeAt: parent, sessionId }
      if (c.requestedModel && c.requestedModel !== 'default') opts.model = c.requestedModel
      if (c.requestedEffort && c.requestedEffort !== 'default') opts.effort = c.requestedEffort as EffortLevel
      if (c.account) opts.account = c.account
      await startRunner(chatId, opts)
      refreshAfterStart(chatId)
      restoreDraft()
    },

    async sendMessage(chatId, text, images = [], fromDraft = false) {
      const uuid = crypto.randomUUID()
      const before = get().chats[chatId]
      if (!before) return
      if (text !== RESUME_PROMPT) autoSwitched.delete(chatId)
      // Writing to an archived chat brings it back.
      if (before.sessionId && isArchivedId(get(), before.sessionId)) await get().unarchiveSession(before.sessionId)
      // The CLI process ended (crash, error, or it was closed): start it again
      // on the same session before queueing the message.
      if (before.closed) {
        set((s) => {
          const c = s.chats[chatId]
          c.closed = false
          c.status = 'starting'
          c.totalCost = 0 // cost counter restarts with the new CLI process
          c.error = undefined
        })
        // Claude reopens by `resume` alone.
        const opts: StartChatOptions = { chatId, cwd: before.cwd, permissionMode: before.requestedMode, ...engineOptions(before, isClaude(before.engine) ? undefined : before.sessionId) }
        // A chat that never got a turn has no transcript to resume yet.
        if (before.sessionId && before.messages.length) opts.resume = before.sessionId
        if (before.requestedModel && before.requestedModel !== 'default') opts.model = before.requestedModel
        if (before.requestedEffort && before.requestedEffort !== 'default') opts.effort = before.requestedEffort as EffortLevel
        await startRunner(chatId, opts)
        // Start failed (chat:exit already arrived with the reason): keep the draft.
        if (get().chats[chatId]?.closed) return
        refreshAfterStart(chatId)
      }
      const blocks: Block[] = images.map((im) => ({ kind: 'image', mediaType: im.mediaType, data: im.data }))
      let content: UserContent = text
      if (images.length) {
        const parts: ContentBlock[] = images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } }))
        if (text) parts.push({ type: 'text', text })
        content = parts
      }
      set((s) => {
        const c = s.chats[chatId]
        if (!c) return
        appendUserMessage(c, uuid, text, blocks)
        if (fromDraft) {
          c.draft = ''
          c.attachments = []
        }
      })
      await window.desktop.send(chatId, content, uuid)
    },

    schedule(chatId, text, when) {
      set((s) => {
        const c = s.chats[chatId]
        if (!c) return
        c.queue.push({ id: crypto.randomUUID(), text, images: [], ...when })
        c.draft = ''
        c.attachments = []
      })
    },

    tickScheduled() {
      const st = get()
      const now = Date.now()
      for (const c of Object.values(st.chats)) {
        const due = c.queue.find((q) => scheduledDue(q, c, st, now))
        if (!due) continue
        if (!(c.closed || c.status === 'idle') || c.pending.length) continue
        get().removeQueued(c.chatId, due.id)
        void get().sendMessage(c.chatId, due.text, [])
      }
    },

    setAwaySummary(v) {
      prefs.set('awaySummary', v)
      set((s) => {
        s.awaySummary = v
      })
    },

    dismissAway() {
      set((s) => {
        s.awayCard = null
      })
    },

    enqueue(chatId, text, images, fromDraft = true) {
      set((s) => {
        const c = s.chats[chatId]
        if (!c) return
        c.queue.push({ id: crypto.randomUUID(), text, images })
        if (fromDraft) {
          c.draft = ''
          c.attachments = []
        }
      })
    },

    removeQueued(chatId, id) {
      set((s) => {
        const c = s.chats[chatId]
        if (c) c.queue = c.queue.filter((q) => q.id !== id)
      })
    },

    async sendQueuedNow(chatId, id) {
      const q = get().chats[chatId]?.queue.find((x) => x.id === id)
      if (!q) return
      get().removeQueued(chatId, id)
      // The CLI folds a message sent mid-turn into the running turn.
      await get().sendMessage(chatId, q.text, q.images)
    },

    addAttachments(chatId, images) {
      set((s) => {
        const c = s.chats[chatId]
        if (c) c.attachments.push(...images)
      })
    },

    removeAttachment(chatId, id) {
      set((s) => {
        const c = s.chats[chatId]
        if (c) c.attachments = c.attachments.filter((a) => a.id !== id)
      })
    },

    setKeepWarm(sessionId, on) {
      set((s) => {
        const has = s.keepWarm.includes(sessionId)
        if (on && !has) s.keepWarm.push(sessionId)
        else if (!on && has) s.keepWarm = s.keepWarm.filter((id) => id !== sessionId)
        prefs.set('keepWarm', s.keepWarm)
      })
      syncKeepAwake()
    },

    setFlagged(sessionId, on) {
      set((s) => {
        const has = s.flaggedSessions.includes(sessionId)
        if (on && !has) s.flaggedSessions.push(sessionId)
        else if (!on && has) s.flaggedSessions = s.flaggedSessions.filter((id) => id !== sessionId)
        prefs.set('flaggedSessions', s.flaggedSessions)
      })
    },

    setRemote(sessionId, on) {
      set((s) => {
        const has = s.remoteSessions.includes(sessionId)
        if (on && !has) s.remoteSessions.push(sessionId)
        else if (!on && has) s.remoteSessions = s.remoteSessions.filter((id) => id !== sessionId)
        prefs.set('remoteSessions', s.remoteSessions)
      })
      const chat = Object.values(get().chats).find((c) => c.sessionId === sessionId && !c.closed)
      if (!chat) return // enabled when the chat's runner starts
      if (on) void enableRemote(chat.chatId)
      else void window.desktop.remoteDisable(chat.chatId)
    },

    async tickKeepWarm() {
      syncKeepAwake()
      const st = get()
      for (const chat of Object.values(st.chats)) {
        const sid = chat.sessionId
        if (chat.closed || !sid || !isClaude(chat.engine) || !st.keepWarm.includes(sid)) continue
        if (chat.status !== 'idle' || chat.pending.length) continue
        const now = Date.now()
        if (get().warming[sid] || now < (get().warmRetryAt[sid] ?? 0)) continue
        const lastReal = chat.lastResponseAt || get().meta[sid]?.lastAt
        if (!lastReal || now - lastReal > KEEP_WARM_MAX_IDLE_MS) continue
        const last = Math.max(lastReal, get().warmedAt[sid] ?? 0)
        const ttl = get().meta[sid]?.cacheTtlMs ?? 300_000
        const left = last + ttl - now
        if (left <= 0 || left > Math.min(300_000, ttl * 0.2)) continue
        set((s) => {
          s.warming[sid] = true
        })
        const start = Date.now()
        let ok = false
        try {
          ok = await window.desktop.warmCache(chat.chatId)
        } catch {
          ok = false
        }
        set((s) => {
          delete s.warming[sid]
          if (ok) {
            s.warmedAt[sid] = start
            prefs.set('warmedAt', s.warmedAt)
          } else s.warmRetryAt[sid] = Date.now() + 120_000
        })
      }
    },

    setNotifications(v) {
      prefs.set('notifications', v)
      set((s) => {
        s.notifications = v
      })
    },

    setSkillsCorner(v) {
      prefs.set('skillsCorner', v)
      set((s) => {
        s.skillsCorner = v
      })
    },

    setNotifySound(v) {
      prefs.set('notifySound', v)
      set((s) => {
        s.notifySound = v
      })
    },

    setUpdateCheck(v) {
      prefs.set('updateCheck', v)
      set((s) => {
        s.updateCheck = v
      })
      if (v) void get().checkUpdate()
    },

    dismissUpdate() {
      const latest = get().update?.latest
      if (!latest) return
      prefs.set('dismissedUpdate', latest)
      set((s) => {
        s.dismissedUpdate = latest
      })
    },

    async checkUpdate() {
      if (isPhone) return
      const info = await window.desktop.checkUpdate().catch(() => null)
      if (info) set((s) => void (s.update = info))
    },

    async downloadUpdate() {
      if (isPhone) return
      set((s) => void (s.updateProgress = { state: 'downloading', percent: 0 }))
      await window.desktop.downloadUpdate().catch((e) => {
        set((s) => void (s.updateProgress = { state: 'error', error: e instanceof Error ? e.message : String(e) }))
      })
    },

    async installUpdate() {
      if (isPhone) return
      await window.desktop.installUpdate().catch(() => {})
    },

    async checkAuth(account) {
      if (isPhone) return null
      const st = await window.desktop.authStatus(account).catch(() => null)
      // `auth` describes the active account only.
      if (st && (!account || account === get().accounts.active)) set((s) => void (s.auth = st.state))
      return st?.state ?? null
    },

    openLogin(provider = 'claude', account) {
      if (isPhone) return
      set((s) => {
        s.loginProvider = provider
        s.loginAccount = account
        s.loginOpen = true
      })
    },

    closeLogin(ok = false) {
      const pending = get().loginPending
      set((s) => {
        s.loginOpen = false
        s.loginPending = null
      })
      if (pending && !ok) void (pending.provider === 'codex' ? window.desktop.codexAccountsRemove(pending.id) : window.desktop.accountsRemove(pending.id))
    },

    async setActiveAccount(id) {
      if (isPhone || id === get().accounts.active) return
      await window.desktop.accountsSetActive(id)
      // Open chats that have not had a turn yet hold a runner on the old account: restart them on the new one.
      const st = get()
      for (const [chatId, c] of Object.entries(st.chats)) {
        if (
          isClaude(c.engine) &&
          !c.closed &&
          c.messages.length === 0 &&
          c.pending.length === 0 &&
          c.queue.length === 0 &&
          c.status !== 'running' &&
          c.status !== 'compacting' &&
          c.status !== 'starting' &&
          c.account &&
          c.account !== id &&
          (!c.sessionId || !st.sessions.some((x) => x.sessionId === c.sessionId))
        )
          void get().continueWithAccount(chatId, id)
      }
    },

    async addAccount() {
      if (isPhone) return
      const { id } = await window.desktop.accountsAdd()
      set((s) => {
        s.loginPending = { provider: 'claude', id }
      })
      get().openLogin('claude', id)
    },

    async setActiveCodexAccount(id) {
      if (isPhone || id === get().codexAccounts.active) return
      await window.desktop.codexAccountsSetActive(id)
      // Open Codex chats that have not had a turn yet hold a runner on the old account: restart them on the new one.
      const st = get()
      for (const [chatId, c] of Object.entries(st.chats)) {
        if (
          c.engine === 'codex' &&
          !c.closed &&
          c.messages.length === 0 &&
          c.pending.length === 0 &&
          c.queue.length === 0 &&
          c.status !== 'running' &&
          c.status !== 'compacting' &&
          c.status !== 'starting' &&
          c.account &&
          c.account !== id &&
          (!c.sessionId || !st.sessions.some((x) => x.sessionId === c.sessionId))
        )
          void get().continueWithAccount(chatId, id)
      }
    },

    async addCodexAccount() {
      if (isPhone) return
      const { id } = await window.desktop.codexAccountsAdd()
      set((s) => {
        s.loginPending = { provider: 'codex', id }
      })
      get().openLogin('codex', id)
    },

    async removeCodexAccount(id) {
      if (isPhone || id === 'default') return
      await window.desktop.codexAccountsRemove(id)
    },

    async removeAccount(id) {
      if (isPhone || id === 'default') return
      await window.desktop.accountsRemove(id)
    },

    async continueWithAccount(chatId, account, switchOpts) {
      const before = get().chats[chatId]
      // Only Claude and Codex have accounts.
      if (isPhone || !before || before.engine === 'local' || before.engine === 'odysseus') return
      const codex = before.engine === 'codex'
      await (codex ? window.desktop.codexAccountsSetActive(account) : window.desktop.accountsSetActive(account))
      set((s) => {
        const c = s.chats[chatId]
        if (!c) return
        c.closed = false
        c.status = 'starting'
        c.totalCost = 0 // cost counter restarts with the new CLI process
        c.error = undefined
        c.rateLimit = undefined // belongs to the old account's runner
        c.pending = []
      })
      const opts: StartChatOptions = { chatId, cwd: before.cwd, permissionMode: before.requestedMode, account, ...engineOptions(before) }
      // The restarted runner resumes the same session (a chat that never got a turn has no transcript to resume).
      if (before.sessionId && before.messages.length) opts.resume = before.sessionId
      if (before.requestedModel && before.requestedModel !== 'default') opts.model = before.requestedModel
      if (before.requestedEffort && before.requestedEffort !== 'default') opts.effort = before.requestedEffort as EffortLevel
      await startRunner(chatId, opts)
      if (get().chats[chatId]?.closed) return
      refreshAfterStart(chatId)
      if (switchOpts?.resume && get().chats[chatId]?.messages.length) await get().sendMessage(chatId, RESUME_PROMPT)
    },

    openUsageHistory() {
      set((s) => void (s.usageHistoryOpen = true))
    },

    closeUsageHistory() {
      set((s) => void (s.usageHistoryOpen = false))
    },

    setTheme(theme) {
      prefs.set('theme', theme)
      set((s) => {
        s.theme = theme
      })
    },

    setDiffTint(v) {
      prefs.set('diffTint', v)
      set((s) => {
        s.diffTint = v
      })
    },

    openFind(query) {
      set((s) => {
        s.findQuery = query
        s.findSeq++
        s.findOpen = true
      })
    },

    setFindOpen(v) {
      set((s) => {
        s.findOpen = v
        if (!v) s.findQuery = ''
      })
    },

    async respond(chatId, requestId, response) {
      set((s) => {
        const c = s.chats[chatId]
        if (!c) return
        const req = c.pending.find((p) => p.requestId === requestId)
        c.pending = c.pending.filter((p) => p.requestId !== requestId)
        if (req && response.behavior === 'deny') {
          const tool = findTool(c, req.toolUseID)
          if (tool) tool.status = 'denied'
        }
        // Plan approval switches the session mode (the runner sends a setMode update with the allow).
        if (response.behavior === 'allow' && response.mode) {
          c.requestedMode = response.mode
          c.permissionMode = response.mode
        }
      })
      await window.desktop.respond(chatId, requestId, response)
    },

    async interrupt(chatId) {
      set((s) => {
        const c = s.chats[chatId]
        if (c) c.interrupted = true
      })
      await window.desktop.interrupt(chatId)
    },

    async setModel(chatId, model) {
      const eng = get().chats[chatId]?.engine
      const codex = eng === 'codex'
      const local = eng === 'local'
      const ody = eng === 'odysseus'
      prefs.set(codex ? 'lastCodexModel' : local ? 'lastLocalModel' : ody ? 'lastOdysseusModel' : 'lastModel', model)
      set((s) => {
        if (codex) s.lastCodexModel = model
        else if (local) s.lastLocalModel = model
        else if (ody) s.lastOdysseusModel = model
        else s.lastModel = model
        const c = s.chats[chatId]
        if (c) c.requestedModel = model
      })
      await window.desktop.setModel(chatId, model)
    },

    async setEffort(chatId, effort) {
      const eng = get().chats[chatId]?.engine
      if (eng === 'local' || eng === 'odysseus') return
      const codex = eng === 'codex'
      prefs.set(codex ? 'lastCodexEffort' : 'lastEffort', effort)
      set((s) => {
        if (codex) s.lastCodexEffort = effort
        else s.lastEffort = effort
        const c = s.chats[chatId]
        if (!c) return
        c.requestedEffort = effort
        // No new init message arrives mid-session, so show the pick right away.
        c.effort = effort !== 'default' ? effort : undefined
      })
      await window.desktop.setEffort(chatId, effort)
    },

    async setMode(chatId, mode) {
      if (get().chats[chatId]?.engine === 'local') return
      if (get().chats[chatId]?.engine === 'odysseus') {
        prefs.set('lastOdysseusMode', mode)
        set((s) => {
          s.lastOdysseusMode = mode as OdysseusMode
          const c = s.chats[chatId]
          if (c) c.odysseusMode = mode as OdysseusMode
        })
        await window.desktop.setPermissionMode(chatId, mode)
        return
      }
      if (get().chats[chatId]?.engine === 'codex') {
        prefs.set('lastCodexMode', mode)
        set((s) => {
          s.lastCodexMode = mode as CodexMode
          const c = s.chats[chatId]
          if (c) c.codexMode = mode as CodexMode
        })
        await window.desktop.setPermissionMode(chatId, mode)
        return
      }
      prefs.set('lastMode', mode)
      set((s) => {
        s.lastMode = mode as PermissionMode
        const c = s.chats[chatId]
        if (c) {
          c.requestedMode = mode as PermissionMode
          c.permissionMode = mode
        }
      })
      await window.desktop.setPermissionMode(chatId, mode)
    },

    setDraft(chatId, text) {
      set((s) => {
        const c = s.chats[chatId]
        if (c) c.draft = text
      })
    },

    setSearch(q) {
      set((s) => {
        s.search = q
      })
    },

    setRecentHours(h) {
      prefs.set('recentHours', h)
      set((s) => {
        s.recentHours = h
      })
    },

    setShowArchived(v) {
      prefs.set('showArchived', v)
      set((s) => {
        s.showArchived = v
      })
    },

    toggleShownSchedules(root) {
      set((s) => {
        s.shownSchedules = s.shownSchedules.includes(root) ? s.shownSchedules.filter((d) => d !== root) : [...s.shownSchedules, root]
        prefs.set('shownSchedules', s.shownSchedules)
      })
    },

    async unarchiveSession(sessionId) {
      const st = get()
      const row = st.sessions.find((x) => x.sessionId === sessionId)
      if (st.hiddenSessions.includes(sessionId)) {
        const hidden = st.hiddenSessions.filter((id) => id !== sessionId)
        prefs.set('hiddenSessions', hidden)
        set((s) => {
          s.hiddenSessions = hidden
        })
      }
      if (row?.archived) {
        try {
          await window.desktop.unarchiveSession(sessionId)
        } catch {
          return
        }
        await get().loadSessions()
      }
    },

    setChangesWidth(px) {
      const w = Math.round(Math.max(300, px))
      set((s) => {
        s.changesWidth = w
      })
      prefs.set('changesWidth', w)
    },

    setDiffLayout(l) {
      prefs.set('diffLayout', l)
      set((s) => {
        s.diffLayout = l
      })
      if (l === 'split' && get().changesWidth < 760) get().setChangesWidth(760)
    },

    setDockSplit(f) {
      const v = Math.round(Math.min(0.9, Math.max(0.1, f)) * 1000) / 1000
      set((s) => {
        s.dockSplit = v
      })
      prefs.set('dockSplit', v)
    },

    setSidebarWidth(px) {
      const w = Math.round(Math.min(640, Math.max(320, px)))
      set((s) => {
        s.sidebarWidth = w
      })
      prefs.set('sidebarWidth', w)
    },

    toggleChanges() {
      const active = get().activeChatId ? get().chats[get().activeChatId!] : undefined
      if (active && isGeneral(active.cwd)) return
      set((s) => {
        s.changesOpen = !s.changesOpen
        if (!s.changesOpen) s.changesMax = false
        prefs.set('changesOpen', s.changesOpen)
      })
      const c = get().activeChatId ? get().chats[get().activeChatId!] : undefined
      if (get().changesOpen && c) void get().refreshChanges(c.cwd)
    },

    toggleChangesMax() {
      set((s) => {
        s.changesMax = !s.changesMax
      })
    },

    setChangesMax(v) {
      set((s) => {
        s.changesMax = v
      })
    },

    toggleTerminal() {
      const active = get().activeChatId ? get().chats[get().activeChatId!] : undefined
      if (active && isGeneral(active.cwd)) return
      set((s) => {
        s.terminalOpen = !s.terminalOpen
        prefs.set('terminalOpen', s.terminalOpen)
      })
    },

    async restoreTerminals() {
      const list = await window.desktop.ptyList().catch(() => [])
      for (const info of list) ensureTerminal(info.id, info.exited ? (info.code ?? 0) : undefined)
      set((s) => {
        for (const info of list) {
          const f = (s.terminals[info.cwd] ??= { tabs: [], active: null, counter: 0 })
          f.tabs.push({ id: info.id, shell: info.shell, n: ++f.counter })
          f.active ??= info.id
        }
        s.terminalsLoaded = true
      })
    },

    async newTerminal(cwd) {
      if (isGeneral(cwd) || terminalCreating.has(cwd)) return
      terminalCreating.add(cwd)
      try {
        const id = await window.desktop.ptyCreate(cwd, 80, 24)
        ensureTerminal(id)
        const shell = (await window.desktop.ptyList().catch(() => [])).find((i) => i.id === id)?.shell ?? 'shell'
        set((s) => {
          const f = (s.terminals[cwd] ??= { tabs: [], active: null, counter: 0 })
          f.tabs.push({ id, shell, n: ++f.counter })
          f.active = id
        })
      } finally {
        terminalCreating.delete(cwd)
      }
    },

    async runInTerminal(cwd, text, run) {
      if (isPhone || isGeneral(cwd) || !text.trim()) return
      set((s) => {
        s.terminalOpen = true
        prefs.set('terminalOpen', true)
      })
      const current = (): string | null => get().terminals[cwd]?.active ?? null
      let id = current()
      if (!id || terminalExited(id)) {
        await get().newTerminal(cwd)
        id = current()
        if (!id) return
        await whenTerminalReady(id)
      }
      if (!pasteToTerminal(id, text, run)) return
      const target = id
      for (let n = 0; n < 60; n++) {
        await new Promise((r) => requestAnimationFrame(r))
        if (focusTerminal(target)) break
      }
    },

    killTerminal(id) {
      const cwd = Object.keys(get().terminals).find((k) => get().terminals[k].tabs.some((t) => t.id === id))
      if (!cwd) return
      void window.desktop.ptyKill(id)
      disposeTerminal(id)
      set((s) => {
        const f = s.terminals[cwd]
        const i = f.tabs.findIndex((t) => t.id === id)
        f.tabs.splice(i, 1)
        if (f.active === id) f.active = f.tabs[Math.min(i, f.tabs.length - 1)]?.id ?? null
        const activeCwd = s.activeChatId ? s.chats[s.activeChatId]?.cwd : undefined
        // Closing the last shell of the visible folder closes the panel (no respawn).
        if (!f.tabs.length && cwd === activeCwd && s.terminalOpen) {
          s.terminalOpen = false
          prefs.set('terminalOpen', false)
          setTimeout(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus(), 0)
        }
      })
    },

    setActiveTerminal(cwd, id) {
      set((s) => {
        if (s.terminals[cwd]) s.terminals[cwd].active = id
      })
    },

    async refreshChanges(cwd) {
      if (isPhone || isGeneral(cwd) || changesInFlight.has(cwd)) return
      changesInFlight.add(cwd)
      set((s) => {
        s.changes[cwd] = { ...(s.changes[cwd] ?? { isRepo: true, files: [] }), loading: true }
      })
      let res: GitChanges
      try {
        res = await window.desktop.gitChanges(cwd)
      } catch (e) {
        res = { isRepo: true, files: [], error: e instanceof Error ? e.message : String(e) }
      }
      changesInFlight.delete(cwd)
      set((s) => {
        s.changes[cwd] = { ...res, fetchedAt: Date.now() }
      })
    },

    addComment(chatId, c) {
      set((s) => {
        s.chats[chatId]?.comments.push({ ...c, id: crypto.randomUUID() })
      })
    },

    updateComment(chatId, id, text) {
      set((s) => {
        const c = s.chats[chatId]?.comments.find((x) => x.id === id)
        if (c) c.text = text
      })
    },

    removeComment(chatId, id) {
      set((s) => {
        const c = s.chats[chatId]
        if (c) c.comments = c.comments.filter((x) => x.id !== id)
      })
    },

    sendComments(chatId) {
      const c = get().chats[chatId]
      if (!c || !c.comments.length) return
      const text = formatComments(c.comments)
      set((s) => {
        const x = s.chats[chatId]
        if (x) x.comments = []
      })
      if (c.status === 'running' || c.status === 'compacting') get().enqueue(chatId, text, [], false)
      else void get().sendMessage(chatId, text)
    },

    pinProject(dir) {
      set((s) => {
        const d = dir.replace(/[\\/]+$/, '')
        if (!s.pinnedProjects.includes(d)) s.pinnedProjects.push(d)
        prefs.set('pinnedProjects', s.pinnedProjects)
        placeAfterPinned(s, d)
      })
    },

    unpinProject(dir) {
      set((s) => {
        s.pinnedProjects = s.pinnedProjects.filter((d) => d !== dir)
        prefs.set('pinnedProjects', s.pinnedProjects)
        placeAfterPinned(s, dir)
      })
    },

    setProjectOrder(order) {
      prefs.set('projectOrder', order)
      set((s) => {
        s.projectOrder = order
      })
    },

    setShowNewDialog(v, cwd) {
      set((s) => {
        s.showNewDialog = v
        s.newDialogCwd = v ? (cwd ?? null) : null
      })
    },

    async renameSession(sess, title) {
      await window.desktop.renameSession(sess.sessionId, title, sess.cwd, sess.engine ?? 'claude')
      set((s) => {
        const x = s.sessions.find((y) => y.sessionId === sess.sessionId)
        if (x) x.customTitle = title
        for (const c of Object.values(s.chats)) if (c.sessionId === sess.sessionId) c.title = title
      })
    },

    async deleteSession(sess) {
      // An open chat would otherwise reappear as a placeholder row once its transcript is gone.
      // Wait for the CLI to exit first: it writes to the transcript as it shuts down.
      const exits: Promise<void>[] = []
      for (const c of Object.values(get().chats)) {
        if (c.sessionId !== sess.sessionId) continue
        exits.push(window.desktop.closeChat(c.chatId))
        get().closeTab(c.chatId)
      }
      await Promise.all(exits)
      await window.desktop.deleteSession(sess.sessionId, sess.cwd, sess.engine ?? 'claude')
      set((s) => {
        s.sessions = s.sessions.filter((y) => y.sessionId !== sess.sessionId)
      })
    },

    setSessionSortTime(sessionId, t) {
      set((s) => {
        s.sessionSortTime[sessionId] = t
        prefs.set('sessionSortTime', s.sessionSortTime)
      })
    },
    async removeProject(cwd) {
      const st = get()
      const exits: Promise<void>[] = []
      for (const c of Object.values(st.chats)) {
        if (projectRoot(c.cwd) !== cwd) continue
        exits.push(window.desktop.closeChat(c.chatId))
        st.closeTab(c.chatId)
      }
      await Promise.all(exits)
      // Worktree chats of the project live under their own cwd (and ~/.claude/projects slug).
      const mine = st.sessions.filter((x) => x.cwd && projectRoot(x.cwd) === cwd)
      const dirs = [...new Set([cwd, ...mine.map((x) => x.cwd!)])]
      for (const dir of dirs) {
        await window.desktop.deleteProject(dir, mine.filter((x) => x.cwd === dir).map((x) => x.sessionId))
      }
      set((s) => {
        s.sessions = s.sessions.filter((x) => !x.cwd || projectRoot(x.cwd) !== cwd)
        s.pinnedProjects = s.pinnedProjects.filter((d) => d !== cwd)
        s.projectOrder = s.projectOrder.filter((d) => d !== cwd)
        prefs.set('pinnedProjects', s.pinnedProjects)
        prefs.set('projectOrder', s.projectOrder)
        delete s.projectNames[cwd]
        prefs.set('projectNames', s.projectNames)
        delete s.projectDefaults[cwd]
        prefs.set('projectDefaults', s.projectDefaults)
        delete s.projectNotes[cwd]
        prefs.set('projectNotes', s.projectNotes)
        s.shownSchedules = s.shownSchedules.filter((d) => d !== cwd)
        prefs.set('shownSchedules', s.shownSchedules)
      })
    },

    setProjectDefaults(root, d) {
      set((s) => {
        if (d && (d.model || d.effort || d.engine === 'codex')) s.projectDefaults[root] = { ...(d.model ? { model: d.model } : {}), ...(d.effort ? { effort: d.effort } : {}), ...(d.engine === 'codex' ? { engine: 'codex' as const } : {}) }
        else delete s.projectDefaults[root]
        prefs.set('projectDefaults', s.projectDefaults)
      })
    },

    renameProject(cwd, name) {
      const n = name.trim()
      set((s) => {
        if (!n || n === basename(cwd)) delete s.projectNames[cwd]
        else s.projectNames[cwd] = n
        prefs.set('projectNames', s.projectNames)
      })
    },

    setProjectNote(root, text) {
      const t = text.trim()
      set((s) => {
        if (t) s.projectNotes[root] = t
        else delete s.projectNotes[root]
        prefs.set('projectNotes', s.projectNotes)
      })
    },

    async handoffChat(chatId, engine) {
      const st = get()
      const c = st.chats[chatId]
      if (!c || c.engine === 'odysseus' || isGeneral(c.cwd) || st.codexStatus?.loggedIn === false || !st.codexStatus?.installed) return
      const text = handoffText(c)
      const cwd = c.cwd
      const id = await get().newChat({ cwd, permissionMode: st.lastMode, engine })
      await get().sendMessage(id, text)
    },
  })),
)

/** Chats this client closed itself; a runner kept alive by another client must not pull them back in. */
const RESUME_PROMPT = 'Continue where you left off.'
/** Chats already switched automatically since the user's last message (loop guard). */
const autoSwitched = new Set<string>()

/** A rate-limit error ended the turn: move the chat to the other account with the most headroom, if the user opted in. */
function maybeAutoSwitch(chatId: string): boolean {
  const s = useStore.getState()
  const c = s.chats[chatId]
  if (isPhone || !s.autoSwitchAccount || !c || !isClaude(c.engine) || c.closed || !c.error || !RATE_LIMIT.test(c.error) || autoSwitched.has(chatId)) return false
  const target = pickAutoSwitchAccount(s.accounts, c.account ?? s.accounts.active, s.accountUsage)
  if (!target) return false
  autoSwitched.add(chatId)
  const label = accountLabel(target)
  void s.continueWithAccount(chatId, target.id, { resume: true }).then(() => {
    const t = useStore.getState()
    if (!t.chats[chatId] || !t.notifications) return
    void window.desktop.notify?.({ chatId, title: t.chats[chatId].title || 'Claude Code', body: `Switched ${t.chats[chatId].title || 'chat'} to ${label}`, onlyIfUnfocused: t.activeChatId === chatId })
  })
  return true
}
const closedHere = new Set<string>()
/** Window focus re-checks Odysseus at most every 30 s. */
let lastOdysseusCheck = 0
/** Codex /clear: the sort slot of the cleared row, applied once the new thread's id arrives (system init). */
const codexSortSlot = new Map<string, number>()
const autoAttached = new Set<string>()

/** Applies a transcript to the chat, keeping messages that arrived live and are not in it. */
function mergeTranscript(c: Chat, entries: Parameters<typeof applyTranscript>[1]): void {
  const meanwhile = c.messages
  c.messages = []
  applyTranscript(c, entries)
  for (const m of meanwhile) {
    const dup = c.messages.findIndex((x) => x.id === m.id || (!!m.apiId && x.apiId === m.apiId))
    if (dup < 0) c.messages.push(m)
    else if (m.streaming) c.messages[dup] = m
  }
}

/** Joins the runner that already lives in the main process under chatId, without starting one. */
async function attachLive(chatId: string, o: { background: boolean; title?: string }): Promise<boolean> {
  if (useStore.getState().chats[chatId]) return true
  const res = await window.desktop.attachChat(chatId)
  if (!res) return false
  // Another path (event-driven attach vs. openSession) may have created it meanwhile.
  if (useStore.getState().chats[chatId]) return true
  closedHere.delete(chatId)
  const st = useStore.getState()
  const sess = res.sessionId ? st.sessions.find((x) => x.sessionId === res.sessionId) : undefined
  const title = o.title ?? (sess ? titleFor(sess) : 'New chat')
  const engine = engineOf(res.engine)
  const model = res.model ?? modelFor(res.cwd, engine)
  const effort = effortFor(res.cwd, engine)
  useStore.setState((s) => {
    s.chats[chatId] = {
      ...emptyModel(),
      chatId,
      createdAt: Date.now(),
      title,
      cwd: res.cwd,
      sessionId: res.sessionId,
      status: res.status,
      gen: res.gen,
      pending: res.pending,
      models: [],
      requestedModel: model,
      requestedEffort: effort,
      requestedMode: res.permissionMode,
      permissionMode: res.permissionMode,
      transcriptLoaded: false,
      draft: '',
      unread: false,
      ...chatExtras(engine, res.codexMode, res.odysseusMode),
      ...(res.account ? { account: res.account } : {}),
    }
    s.tabs.push(chatId)
    if (o.background) s.recent = [...s.recent.filter((x) => x !== chatId), chatId]
    else {
      s.activeChatId = chatId
      s.workflowsRoot = null
      s.recent = [chatId, ...s.recent.filter((x) => x !== chatId)]
    }
  })
  let entries: Awaited<ReturnType<Window['desktop']['getMessages']>> = []
  if (res.sessionId) {
    try {
      entries = await window.desktop.getMessages(res.sessionId, res.cwd, engine)
    } catch {
      /* a brand-new session has no transcript yet */
    }
  }
  useStore.setState((s) => {
    const c = s.chats[chatId]
    if (!c) return
    mergeTranscript(c, entries)
    restoreFinishedAgents(c, entries)
    restoreBackgroundAgents(c, entries)
    restoreLive(c, res)
    c.transcriptLoaded = true
    if (c.title === 'New chat' && c.sessionId) {
      const x = s.sessions.find((y) => y.sessionId === c.sessionId)
      if (x) c.title = titleFor(x)
    }
  })
  refreshAfterStart(chatId)
  return true
}

/** Phone: opens the chat of a tapped alert notification (APK only); does nothing when it is no longer live. */
export async function openPendingChat(): Promise<void> {
  const chatId = window.HearthAndroid?.takePendingChat()
  if (!chatId) return
  if (useStore.getState().chats[chatId]) return useStore.getState().activate(chatId)
  const live = await window.desktop.liveChats().catch(() => [] as LiveChat[])
  if (live.some((l) => l.chatId === chatId)) await attachLive(chatId, { background: false })
}

/** Desktop: a chat started elsewhere (the phone) shows up in the background, once per chatId. */
function autoAttach(chatId: string): void {
  if (isPhone || autoAttached.has(chatId) || closedHere.has(chatId)) return
  autoAttached.add(chatId)
  void attachLive(chatId, { background: true })
    .then((ok) => {
      if (!ok) autoAttached.delete(chatId)
    })
    .catch(() => autoAttached.delete(chatId))
}

/** Phone: after the socket came back, rejoin every open chat and reload its transcript. */
async function reattachAll(): Promise<void> {
  for (const chatId of Object.keys(useStore.getState().chats)) {
    let res: Awaited<ReturnType<Window['desktop']['attachChat']>> = null
    try {
      res = await window.desktop.attachChat(chatId)
    } catch {
      continue
    }
    if (!res) {
      useStore.setState((s) => {
        const c = s.chats[chatId]
        if (!c) return
        c.closed = true
        c.status = 'idle'
        c.pending = []
      })
      continue
    }
    const sessionId = res.sessionId
    let entries: Awaited<ReturnType<Window['desktop']['getMessages']>> | null = null
    if (sessionId) {
      try {
        entries = await window.desktop.getMessages(sessionId, res.cwd, useStore.getState().chats[chatId]?.engine)
      } catch {
        entries = null
      }
    }
    useStore.setState((s) => {
      const c = s.chats[chatId]
      if (!c) return
      c.closed = false
      c.gen = res!.gen
      c.status = res!.status
      c.pending = res!.pending
      if (res!.model) c.requestedModel = res!.model
      c.requestedMode = res!.permissionMode
      if (res!.account) c.account = res!.account
      c.permissionMode = res!.permissionMode
      if (sessionId) c.sessionId = sessionId
      if (entries) {
        c.subagents = []
        c.tasks = []
        c.messages = []
        applyTranscript(c, entries)
        restoreFinishedAgents(c, entries)
        restoreBackgroundAgents(c, entries)
        restoreLive(c, res!)
        c.transcriptLoaded = true
      }
    })
  }
  void useStore.getState().loadSessions()
  void window.desktop.liveChats().then((l) => useStore.getState().setLive(l))
}

/**
 * Start the chat's CLI process. In streaming-input mode the CLI only sends its
 * init message once the first turn starts, so the chat counts as ready as soon
 * as the process is up.
 */
async function startRunner(chatId: string, opts: StartChatOptions): Promise<void> {
  // The project note goes into the system prompt of every Claude project chat (start, resume, fork, clear, rewind, account switch).
  if (isClaude(opts.engine) && !isGeneral(opts.cwd) && opts.appendSystemPrompt === undefined) {
    const note = useStore.getState().projectNotes[projectRoot(opts.cwd)]
    if (note) opts = { ...opts, appendSystemPrompt: note }
  }
  const res = await window.desktop.startChat(opts)
  useStore.setState((s) => {
    const c = s.chats[chatId]
    if (!c) return
    if (typeof res?.gen === 'number') c.gen = Math.max(c.gen ?? 0, res.gen)
    if (res?.account) c.account = res.account
    if (!c.closed && c.status === 'starting') c.status = 'idle'
  })
  const c = useStore.getState().chats[chatId]
  if (c?.sessionId && !c.closed && useStore.getState().remoteSessions.includes(c.sessionId)) void enableRemote(chatId)
}

/** Appends a user message and marks the chat running; shared by locally typed and remote (claude.ai) messages. */
function appendUserMessage(c: Chat, uuid: string, text: string, blocks?: Block[]): void {
  c.messages.push({ id: uuid, role: 'user', blocks: blocks ?? (text ? [{ kind: 'text', text }] : []) })
  if (blocks && text) c.messages[c.messages.length - 1].blocks.push({ kind: 'text', text })
  c.status = 'running'
  c.error = undefined
  c.interrupted = false
  const t = text || 'Image'
  if (c.title === 'New chat') c.title = t.length > 60 ? t.slice(0, 57) + '…' : t
}

/** Connects the chat to claude.ai (Remote Control); project chats only. */
async function enableRemote(chatId: string): Promise<void> {
  const st = useStore.getState()
  const c = st.chats[chatId]
  if (!c || c.closed || !c.sessionId || !isClaude(c.engine) || isGeneral(c.cwd)) return
  const sid = c.sessionId
  const branch = st.meta[sid]?.gitBranch ?? st.sessions.find((x) => x.sessionId === sid)?.gitBranch
  await window.desktop.remoteEnable(chatId, {
    sessionId: sid,
    title: c.title,
    cwd: c.cwd,
    model: c.requestedModel,
    ...(branch && branch !== 'HEAD' ? { branch } : {}),
  })
}

/** True when an event comes from a runner that has since been replaced. */
function stale(c: Chat, gen: number | undefined): boolean {
  return typeof gen === 'number' && typeof c.gen === 'number' && gen < c.gen
}

/** Scheduled item that is due now (plain queue items are never "due": the result flush handles them). */
function scheduledDue(q: QueuedMessage, c: Chat, st: Pick<State, 'accounts' | 'accountUsage' | 'claudeUsage'>, now: number): boolean {
  if (q.sendAt !== undefined && !q.afterReset) return now >= q.sendAt
  if (!q.afterReset) return false
  // After a limit reset: due when no window of the chat's account is exhausted (or each exhausted one reset > 60 s ago).
  const acct = c.account ?? st.accounts.active
  const usage = st.accountUsage[acct] ?? (acct === st.accounts.active ? st.claudeUsage : null)
  const blocked = (percent: number, resetsAt: number | null): boolean => percent >= 100 && resetsAt !== null && now < resetsAt + 60_000
  if (c.rateLimit && blocked(c.rateLimit.percent, c.rateLimit.resetsAt)) return false
  for (const r of usage?.rows ?? []) {
    if (r.kind !== 'session' && r.kind !== 'weekly_all' && r.kind !== 'weekly_scoped') continue
    if (blocked(r.percent, r.resetsAt ? Date.parse(r.resetsAt) : null)) return false
  }
  return true
}

/** Reopen chats that have persisted scheduled messages (in the background) and put the items back into their queues. */
async function restoreScheduled(): Promise<void> {
  const saved = prefs.get<Record<string, ScheduledItem[]>>('scheduled', {})
  for (const [sid, items] of Object.entries(saved)) {
    const sess = useStore.getState().sessions.find((x) => x.sessionId === sid)
    if (!sess || !items.length) {
      delete saved[sid]
      prefs.set('scheduled', saved)
      continue
    }
    if (!Object.values(useStore.getState().chats).some((c) => c.sessionId === sid)) await useStore.getState().openSession(sess, false, true)
    useStore.setState((s) => {
      const c = Object.values(s.chats).find((x) => x.sessionId === sid)
      if (!c) return
      for (const it of items) if (!c.queue.some((q) => q.id === it.id)) c.queue.push({ id: it.id, text: it.text, images: [], sendAt: it.sendAt, afterReset: it.afterReset })
    })
  }
  scheduledRestored = true
  useStore.getState().tickScheduled()
}

/** A chat with nothing typed, sent or on disk (a non-empty draft keeps it so typed text is never lost). */
function isEmptyChat(c: Chat, sessions: SessionSummary[]): boolean {
  return (
    c.messages.length === 0 &&
    c.queue.length === 0 &&
    c.pending.length === 0 &&
    c.attachments.length === 0 &&
    c.comments.length === 0 &&
    !c.draft.trim() &&
    c.status !== 'running' &&
    c.status !== 'compacting' &&
    (!c.sessionId || !sessions.some((x) => x.sessionId === c.sessionId))
  )
}

function refreshAfterStart(chatId: string): void {
  // The CLI answers control requests once it is up; fill the context meter
  // before the first turn (the init message only arrives with a turn).
  void refreshModels(chatId).then(() => {
    const c = useStore.getState().chats[chatId]
    if (c && !c.closed && !c.context) void window.desktop.requestContext?.(chatId)
  })
  if (!isClaude(useStore.getState().chats[chatId]?.engine)) return
  void refreshCommands(chatId)
  void refreshAgents(chatId)
}

async function refreshCommands(chatId: string): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 900))
    const c = useStore.getState().chats[chatId]
    if (!c || c.closed) return
    try {
      const commands = (await window.desktop.listCommands?.(chatId)) ?? []
      if (commands.length) {
        useStore.setState((s) => {
          const cc = s.chats[chatId]
          if (cc) cc.commands = commands
        })
        return
      }
    } catch {
      /* not ready yet */
    }
  }
}

async function refreshAgents(chatId: string): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 900))
    const c = useStore.getState().chats[chatId]
    if (!c || c.closed) return
    try {
      const agents = (await window.desktop.listAgents?.(chatId)) ?? []
      if (agents.length) {
        useStore.setState((s) => {
          const cc = s.chats[chatId]
          if (cc) cc.agents = agents
        })
        return
      }
    } catch {
      /* not ready yet */
    }
  }
}

// ---- desktop notifications -------------------------------------------------

function lastAssistantText(c: Chat): string {
  for (let i = c.messages.length - 1; i >= 0; i--) {
    const m = c.messages[i]
    if (m.role === 'user') break
    if (m.role !== 'assistant') continue
    for (let k = m.blocks.length - 1; k >= 0; k--) {
      const b = m.blocks[k]
      if (b.kind === 'text' && b.text.trim()) return b.text
    }
  }
  return ''
}

const stillWorking = chatStillWorking

/** Notify only when the user can't see that chat right now. */
function maybeNotify(chatId: string, body: string, kind: 'done' | 'attention'): void {
  const s = useStore.getState()
  if (isPhone || !s.notifications) return
  const c = s.chats[chatId]
  if (!c) return
  // Main checks window focus; an inactive chat is out of view either way.
  void window.desktop
    .notify?.({ chatId, title: c.title || 'Claude Code', body: body || 'Claude finished', onlyIfUnfocused: s.activeChatId === chatId })
    .then((shown) => {
      if (shown && useStore.getState().notifySound) playChime(kind)
    })
}

async function refreshModels(chatId: string): Promise<void> {
  // The CLI answers supportedModels only once it has initialised; retry briefly.
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 700))
    const c = useStore.getState().chats[chatId]
    if (!c || c.closed) return
    try {
      const models = await window.desktop.listModels(chatId)
      if (models.length) {
        useStore.setState((s) => {
          const cc = s.chats[chatId]
          if (cc) cc.models = models
        })
        return
      }
    } catch {
      /* not ready yet */
    }
  }
}

const changesInFlight = new Set<string>()

function formatComments(comments: ReviewComment[]): string {
  const items = comments.map((c, i) => {
    const t = c.lineText.trim()
    const code = t.length > 120 ? t.slice(0, 119) + '…' : t
    const where = `${c.path}:${c.line}${c.side === 'old' ? ' (removed line)' : ''}`
    const body = c.text.trim().split('\n').join('\n   ')
    return `${i + 1}. ${where} — \`${code}\`\n   ${body}`
  })
  return `Review comments on the uncommitted changes. Please address each one:\n\n${items.join('\n\n')}`
}

// ---- wire IPC events into the store once ---------------------------------

let wired = false
let tabsRestored = false
let lastTabsKey = ''
const terminalCreating = new Set<string>()
let scheduledRestored = false
let lastScheduledKey = ''

/** Per-chat activity while the window was unfocused (for the "While you were away" card). */
const awayLog = new Map<string, { firstAt: number; lastAt: number; startIdx: number; status: 'finished' | 'error' | 'ask' | null; outputTokens: number }>()
let awaySince: number | null = null
const AWAY_MIN_MS = 30 * 60_000

function noteAway(chatId: string, before: Chat | undefined): void {
  if (awaySince === null) return
  const now = Date.now()
  const e = awayLog.get(chatId)
  if (e) e.lastAt = now
  else awayLog.set(chatId, { firstAt: now, lastAt: now, startIdx: before?.messages.length ?? 0, status: null, outputTokens: 0 })
}

function buildAwayCard(): AwayItem[] {
  const st = useStore.getState()
  const out: AwayItem[] = []
  for (const [chatId, e] of awayLog) {
    const c = st.chats[chatId]
    if (!c || !e.status) continue
    const status = c.pending.length ? 'ask' : e.status
    let files = 0
    for (const m of c.messages.slice(e.startIdx))
      for (const b of m.blocks) if (b.kind === 'tool_use' && (b.name === 'Edit' || b.name === 'Write' || b.name === 'NotebookEdit')) files++
    out.push({ chatId, title: c.title || 'Chat', cwd: c.cwd, status, error: status === 'error' ? c.error : undefined, durationMs: e.lastAt - e.firstAt, outputTokens: e.outputTokens, files })
  }
  return out
}

export function wireEvents(): void {
  if (wired) return
  wired = true
  // Remember which sessions are open so they come back after a reload or restart.
  useStore.subscribe((s) => {
    if (!tabsRestored) return
    const sessions = [...new Set(s.tabs.map((id) => s.chats[id]?.sessionId).filter((x): x is string => !!x))]
    const active = s.activeChatId ? (s.chats[s.activeChatId]?.sessionId ?? null) : null
    const key = JSON.stringify({ sessions, active })
    if (key === lastTabsKey) return
    lastTabsKey = key
    prefs.set('openTabs', { sessions, active })
  })
  // Prompt-cache keep-alive for chats that opted in.
  if (!isPhone)
    setInterval(() => {
      void useStore.getState().tickKeepWarm()
      if (scheduledRestored) useStore.getState().tickScheduled()
    }, 30_000)
  // Persist scheduled messages per session (chats that are not open keep their saved entries).
  if (!isPhone)
    useStore.subscribe((s) => {
      if (!scheduledRestored) return
      const saved = prefs.get<Record<string, ScheduledItem[]>>('scheduled', {})
      const next: Record<string, ScheduledItem[]> = {}
      for (const [sid, items] of Object.entries(saved)) if (!Object.values(s.chats).some((c) => c.sessionId === sid)) next[sid] = items
      for (const c of Object.values(s.chats)) {
        if (!c.sessionId) continue
        const items = c.queue.filter((q) => q.sendAt !== undefined || q.afterReset).map((q) => ({ id: q.id, text: q.text, sendAt: q.sendAt, afterReset: q.afterReset, cwd: c.cwd, title: c.title }))
        if (items.length) next[c.sessionId] = items
      }
      const key = JSON.stringify(next)
      if (key === lastScheduledKey) return
      lastScheduledKey = key
      prefs.set('scheduled', next)
    })
  // Live runners (also those this client has not opened) drive the sidebar dots.
  void window.desktop.liveChats().then((l) => useStore.getState().setLive(l)).catch(() => {})
  window.desktop.onLiveChanged((l) => useStore.getState().setLive(l))
  if (!isPhone) {
    const syncTrayBadge = (): void => {
      const chats = Object.values(useStore.getState().chats).filter((c) => !c.closed)
      const badge: TrayBadge = chats.some((c) => c.pending.length) ? 'ask' : chats.some((c) => c.unread) ? 'done' : null
      if (badge === lastTrayBadge) return
      lastTrayBadge = badge
      window.desktop.setTrayBadge(badge)
    }
    useStore.subscribe(syncTrayBadge)
    syncTrayBadge()
    const applyAccounts = (a: AccountsState): void => {
      const switched = a.active !== useStore.getState().accounts.active
      useStore.setState({ accounts: a })
      if (switched) void useStore.getState().checkAuth()
    }
    void window.desktop.accountsList().then((a) => useStore.setState({ accounts: a })).catch(() => {})
    window.desktop.onAccountsChanged(applyAccounts)
    void window.desktop.getUsage().then((u) => useStore.setState({ claudeUsage: u })).catch(() => {})
    window.desktop.onUsage((u) => useStore.setState({ claudeUsage: u }))
    void window.desktop.usageAll().then((u) => useStore.setState({ accountUsage: u })).catch(() => {})
    window.desktop.onUsageAll((u) => useStore.setState({ accountUsage: u }))
  }
  // Codex accounts (desktop and phone; the phone only reads them).
  const applyCodexAccounts = (a: AccountsState): void => {
    const switched = a.active !== useStore.getState().codexAccounts.active
    useStore.setState({ codexAccounts: a })
    if (switched) void useStore.getState().checkCodex()
  }
  void window.desktop.codexAccountsList().then((a) => useStore.setState({ codexAccounts: a })).catch(() => {})
  window.desktop.onCodexAccountsChanged(applyCodexAccounts)
  void window.desktop.codexUsageAll().then((u) => useStore.setState({ codexAccountUsage: u })).catch(() => {})
  window.desktop.onCodexUsageAll((u) => useStore.setState({ codexAccountUsage: u }))
  window.desktop.onSharedPrefChanged(({ key, value }) => {
    if (SHARED_PREFS.includes(key)) applyShared(key, value)
  })
  if (isPhone) {
    window.desktop.onReconnected?.(() => {
      void syncSharedPrefs()
      void reattachAll()
    })
    // Android back = leave the chat for the list. One history entry per open chat view.
    let inChatEntry = false
    let ignorePop = false
    useStore.subscribe((s) => {
      if (s.activeChatId && !inChatEntry) {
        inChatEntry = true
        history.pushState({ ccdChat: s.activeChatId }, '')
      } else if (!s.activeChatId && inChatEntry) {
        inChatEntry = false
        ignorePop = true
        history.back()
      }
    })
    window.addEventListener('popstate', () => {
      if (ignorePop) {
        ignorePop = false
        return
      }
      if (inChatEntry) {
        inChatEntry = false
        useStore.getState().activate(null)
      }
    })
  }
  // Keep the changes badge fresh: refresh the folder whenever another chat becomes active.
  let lastChangesChat: string | null = null
  useStore.subscribe((s) => {
    if (s.activeChatId === lastChangesChat) return
    lastChangesChat = s.activeChatId
    const cwd = s.activeChatId ? s.chats[s.activeChatId]?.cwd : undefined
    if (cwd) void s.refreshChanges(cwd)
  })
  // Empty chats leave when they lose the focus (like claude.ai).
  let lastActiveChat: string | null = null
  useStore.subscribe((s) => {
    if (s.activeChatId === lastActiveChat) return
    const prev = lastActiveChat
    lastActiveChat = s.activeChatId
    if (prev && s.chats[prev] && isEmptyChat(s.chats[prev], s.sessions)) useStore.getState().closeTab(prev)
  })
  window.desktop.onAgentEvent(({ chatId, gen, message }) => {
    const before = useStore.getState().chats[chatId]
    if (!before) return autoAttach(chatId)
    if (stale(before, gen)) return
    // The reducer clears this flag on the result, so read it first: a turn the user stopped needs no notification.
    const interrupted = message.type === 'result' && !!before.interrupted
    noteAway(chatId, before)
    if (message.type === 'result' && awaySince !== null && !interrupted) {
      const e = awayLog.get(chatId)
      if (e) {
        e.outputTokens += (message as { usage?: { output_tokens?: number } }).usage?.output_tokens ?? 0
        e.status = (message as { is_error?: boolean }).is_error ? 'error' : 'finished'
      }
    }
    useStore.setState((s) => {
      const c = s.chats[chatId]
      if (!c) return
      applySdkMessage(c, message)
      if (c.engine === 'codex') {
        if (message.type === 'system' && message.subtype === 'init' && codexSortSlot.has(chatId) && message.session_id) {
          s.sessionSortTime[message.session_id] = codexSortSlot.get(chatId)!
          codexSortSlot.delete(chatId)
          prefs.set('sessionSortTime', s.sessionSortTime)
        }
        const forkedFrom = message.type === 'system' && message.subtype === 'init' ? (message as { _ccdForkedFrom?: string })._ccdForkedFrom : undefined
        if (forkedFrom && message.session_id) {
          // The thread was locked elsewhere and the runner continues in a fork: like /clear, the old thread is hidden and the fork takes over its slot.
          const keep = s.sessionSortTime[forkedFrom] ?? s.sessions.find((x) => x.sessionId === forkedFrom)?.createdAt ?? c.createdAt ?? Date.now()
          if (!s.hiddenSessions.includes(forkedFrom)) s.hiddenSessions.push(forkedFrom)
          delete s.sessionSortTime[forkedFrom]
          s.sessionSortTime[message.session_id] = keep
          const fi = s.flaggedSessions.indexOf(forkedFrom)
          if (fi >= 0) s.flaggedSessions[fi] = message.session_id
          prefs.set('hiddenSessions', s.hiddenSessions)
          prefs.set('flaggedSessions', s.flaggedSessions)
          prefs.set('sessionSortTime', s.sessionSortTime)
          void Promise.resolve().then(() => useStore.getState().loadSessions())
        }
        if (message.type === 'result' && c.error && CODEX_AUTH_ERROR.test(c.error) && s.codexStatus) s.codexStatus.loggedIn = false
      } else if (isClaude(c.engine) && c.error === 'authentication_failed' && !isPhone && (!c.account || c.account === s.accounts.active)) s.auth = 'out'
      if (message.type === 'result' && !interrupted && !c.queue.some((q) => !q.sendAt && !q.afterReset) && !stillWorking(c) && (s.activeChatId !== chatId || !document.hasFocus())) c.unread = true
      if (message.type === 'system' && message.subtype === 'commands_changed' && Array.isArray(message.commands)) {
        c.commands = message.commands.map((x: SlashCommandInfo) => ({ name: x.name, description: x.description, argumentHint: x.argumentHint, aliases: x.aliases }))
      }
    })
    if (message.type !== 'result') return
    const c = useStore.getState().chats[chatId]
    if (!c) return
    void useStore.getState().refreshChanges(c.cwd)
    if (c.error && !interrupted && maybeAutoSwitch(chatId)) return
    // Send the next queued message; it starts the next turn.
    const next = c.queue.find((q) => !q.sendAt && !q.afterReset)
    if (next && !c.closed) {
      useStore.getState().removeQueued(chatId, next.id)
      void useStore.getState().sendMessage(chatId, next.text, next.images)
      return
    }
    // Only notify when the whole task is over: background shells, workflows and subagents still running
    // wake Claude up for another turn when they finish, so this result is just a pause.
    if (interrupted || stillWorking(c)) return
    maybeNotify(chatId, clip120(lastAssistantText(c)), 'done')
  })
  window.desktop.onPermissionRequest((req) => {
    if (!useStore.getState().chats[req.chatId]) return autoAttach(req.chatId)
    useStore.setState((s) => {
      const c = s.chats[req.chatId]
      if (!c) return
      c.pending.push(req)
      noteAway(req.chatId, undefined)
      const e = awayLog.get(req.chatId)
      if (e) e.status = 'ask'
      if (s.activeChatId !== req.chatId || !document.hasFocus()) c.unread = true
    })
    maybeNotify(req.chatId, permissionText(req, agentName(useStore.getState().chats[req.chatId]?.engine)), 'attention')
  })
  window.desktop.onNotificationClick?.(({ chatId }) => {
    if (useStore.getState().chats[chatId]) useStore.getState().activate(chatId)
  })
  window.desktop.onPermissionCancel(({ chatId, requestId }) => {
    useStore.setState((s) => {
      const c = s.chats[chatId]
      if (c) c.pending = c.pending.filter((p) => p.requestId !== requestId)
    })
  })
  // ---- remote control
  window.desktop.onRemoteState((e) => {
    useStore.setState((s) => {
      if (e.state === 'off') delete s.remote[e.chatId]
      else s.remote[e.chatId] = e
    })
  })
  window.desktop.onRemoteMessage(({ chatId, text, uuid, images }) => {
    if (!useStore.getState().chats[chatId]) return autoAttach(chatId)
    useStore.setState((s) => {
      const c = s.chats[chatId]
      if (!c || c.closed) return
      // The sender already shows its own message.
      if (c.messages.some((m) => m.id === uuid)) return
      const blocks: Block[] | undefined = images?.length ? images.map((im) => ({ kind: 'image', mediaType: im.mediaType, data: im.data })) : undefined
      appendUserMessage(c, uuid, text, blocks)
    })
  })
  window.desktop.onRemoteSetting(({ chatId, model, permissionMode }) => {
    useStore.setState((s) => {
      const c = s.chats[chatId]
      if (!c) return
      if (model) c.requestedModel = model
      if (permissionMode && c.engine === 'odysseus') c.odysseusMode = permissionMode as OdysseusMode
      else if (permissionMode) {
        c.requestedMode = permissionMode
        c.permissionMode = permissionMode
      }
    })
  })
  window.desktop.onCodexUsage?.((u) => {
    useStore.setState((s) => void (s.codexUsage = u))
  })
  window.desktop.onChatContext((ctx) => {
    useStore.setState((s) => {
      const c = s.chats[ctx.chatId]
      if (c) c.context = ctx
      if (ctx.model && ctx.maxTokens) s.modelMax[ctx.model] = ctx.maxTokens
    })
  })
  window.desktop.onChatExit(({ chatId, gen, error }) => {
    useStore.setState((s) => {
      const c = s.chats[chatId]
      if (!c || stale(c, gen)) return
      c.closed = true
      c.status = 'idle'
      c.pending = []
      if (error) c.error = error
      for (const a of c.subagents) {
        a.hidden = true
        if (a.status !== 'running') continue
        a.status = 'failed'
        a.endedAt = Date.now()
      }
      for (const t of c.tasks) {
        if (t.status !== 'running' && t.status !== 'pending' && t.status !== 'paused') continue
        t.status = 'killed'
        t.endedAt = Date.now()
      }
    })
  })
  // Coming back to the window counts as seeing the active chat.
  window.addEventListener('focus', () => {
    useStore.setState((s) => {
      const c = s.activeChatId ? s.chats[s.activeChatId] : undefined
      if (c) c.unread = false
    })
    if (Date.now() - lastOdysseusCheck > 30_000) void useStore.getState().checkOdysseus()
  })
  if (!isPhone) {
    // "While you were away": remember what happened while the window was unfocused for a long time.
    const leave = (): void => {
      if (awaySince === null) awaySince = Date.now()
    }
    const back = (): void => {
      if (awaySince === null || document.hidden || !document.hasFocus()) return
      const long = Date.now() - awaySince >= AWAY_MIN_MS
      awaySince = null
      const items = long && useStore.getState().awaySummary ? buildAwayCard() : []
      awayLog.clear()
      if (items.length) useStore.setState({ awayCard: items })
    }
    window.addEventListener('blur', leave)
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', () => (document.hidden ? leave() : back()))
    if (!document.hasFocus()) leave()
  }
  window.desktop.onSessionsChanged(() => {
    void useStore.getState().loadSessions()
  })
}

/** Cleared with /clear (hiddenSessions) or archived in Codex. */
function isArchivedId(st: Pick<State, 'hiddenSessions' | 'sessions'>, sessionId: string): boolean {
  return st.hiddenSessions.includes(sessionId) || !!st.sessions.find((x) => x.sessionId === sessionId)?.archived
}
