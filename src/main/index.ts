import { app, BrowserWindow, Menu, dialog, shell, nativeTheme, nativeImage, Notification, powerSaveBlocker } from 'electron'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync, mkdirSync } from 'node:fs'
import { readdir, rmdir } from 'node:fs/promises'
import { watch } from 'chokidar'
import { listSessions, getSessionMessages, renameSession, deleteSession } from '@anthropic-ai/claude-agent-sdk'
import { RunnerRegistry, listAllModels } from './agent'
import { codexBinary } from './codex/appServer'
import { hasAgentsMd } from './codex/account'
import { CodexPool, activeCodexAccount, addCodexAccount, codexAccountEnv, ensureCodexAccountDir, listCodexAccounts, onCodexAccountsChanged, removeCodexAccount, resolveCodexAccount, setActiveCodexAccount, updateCodexAccountInfo, DEFAULT_CODEX_ACCOUNT } from './codex/accounts'
import { localStatus } from './local/server'
import { odysseusStatus } from './odysseus/client'
import { setOdysseusDir, listOdysseusSessions, odysseusMessages, odysseusSessionMeta, odysseusRename, odysseusDelete, isOdysseusId } from './odysseus/sessions'
import { setLocalDir, listLocalSessions, localMessages, localSessionMeta, localRename, localDelete, isLocalId } from './local/sessions'
import { listCodexSessions, codexMessages, codexSessionMeta, codexRename, codexDelete, codexUnarchive, isCodexId, invalidateCodexList } from './codex/sessions'
import { handle, on } from './ipc'
import { registerSharedPrefs } from './sharedPrefs'
import { readSubagentTranscript } from './subagents'
import { readSessionMeta, sessionCwd, rewindPoint } from './sessionMeta'
import { UsageService } from './usage'
import { usageHistory } from './usageHistory'
import { noteAssistant } from './usageAccounts'
import { observe as observePace, usagePace } from './usagePace'
import { searchTranscripts, commandUsage } from './search'
import { gitChanges, createWorktree, removeWorktree, gitSetStaged, gitDiscardFile, gitDiscardHunk } from './git'
import { launchTools, openInEditor, openTerminal } from './launch'
import { RemoteManager } from './remote'
import { MobileServer } from './mobile'
import { PhoneAlerts } from './phoneAlerts'
import { PtyManager } from './pty'
import { checkUpdate, downloadUpdate, installUpdate } from './updates'
import { authStatus, refreshAccountInfo } from './auth'
import { accountConfigDir, activeAccount, addAccount, DEFAULT_ACCOUNT, ensureAccountDir, listAccounts, onAccountsChanged, removeAccount, resolveAccount, setActiveAccount } from './accounts'
import { claudeBinary } from './claudeBin'
import { CHATS_DIR } from './paths'
import { setupTray, setTrayBadge, focusWindow } from './tray'
import { listSkills } from './skills'
import { workflowList, workflowRead, workflowSave, workflowDelete, workflowAgents, workflowJournal } from './workflows'
import { resourceFile } from './resources'
import { migrateLegacyData } from './migrate'
import { loadLoginShellEnv } from './shellEnv'
import type { WorkflowSaveRequest } from '../shared/workflow'
import type { StartChatOptions, StartChatResult, PermissionResponse, PermissionMode, CodexMode, Engine, SessionMeta, UserContent, NotifyRequest, Theme, RemoteEnableInfo, PlanUsage } from '../shared/types'

// Keep the profile in <appData>/hearth (see migrate.ts for the move from agent-command-center): the packaged productName ("Hearth") must not
// move it (on Linux this is the same path as before). An explicit --user-data-dir (test copies) wins.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const { userData } = migrateLegacyData({
    appData: app.getPath('appData'),
    home: homedir(),
    claudeDir: process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
    platform: process.platform,
    log: (m) => console.log(m)
  })
  app.setPath('userData', userData)
}

// Wayland-native when available (Hyprland), X11 fallback otherwise.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto')
  app.commandLine.appendSwitch('enable-features', 'WaylandWindowDecorations')
}
app.commandLine.appendSwitch('disable-renderer-backgrounding')

let win: BrowserWindow | null = null
let tray: Electron.Tray | null = null
// Set once the app is really quitting; until then closing the window only hides it to the tray.
let quitting = false
const quitApp = (): void => {
  quitting = true
  app.quit()
}
const windowBg = (): string => (nativeTheme.shouldUseDarkColors ? '#1b1a17' : '#faf9f5')

let usageService: UsageService | null = null
let mobileServer: MobileServer | null = null
const emit = (channel: string, payload: unknown): void => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
  mobileServer?.broadcast(channel, payload)
}
const log = (s: string): void => {
  process.stderr.write(`[claude] ${s}${s.endsWith('\n') ? '' : '\n'}`)
}
// General chats run in this folder; it must exist before any runner starts.
mkdirSync(CHATS_DIR, { recursive: true })
setLocalDir(() => join(app.getPath('userData'), 'local-chats'))
setOdysseusDir(() => join(app.getPath('userData'), 'odysseus-chats'))
// Codex: one server per account (default = shared daemon, extras = private stdio with their own CODEX_HOME); sessions state is shared, so the default server lists/reads/renames.
const codexPool: CodexPool = new CodexPool((s) => log(s), app.getVersion(), (id, u) => noteCodexUsage(id, u))
// Live rate_limit_events of every Claude runner feed the usage cache of that runner's account.
const runnerEmit = (channel: string, payload: unknown): void => {
  emit(channel, payload)
  if (channel !== 'agent:event') return
  const p = payload as { chatId?: string; message?: { type?: string } }
  if (!p.chatId) return
  if (p.message?.type === 'assistant') {
    const r = runners.getClaude(p.chatId)
    if (r) noteAssistant(r.account, p.message)
    return
  }
  if (p.message?.type !== 'rate_limit_event') return
  const r = runners.getClaude(p.chatId)
  if (r) usageService?.noteRateLimit(r.account, p.message)
}
const runners = new RunnerRegistry(runnerEmit, log, codexPool)
const remote = new RemoteManager(runners, emit, log)
const ptys = new PtyManager(emit)
mobileServer = new MobileServer(emit, log)
new PhoneAlerts(
  () => runners.pendingAll(),
  () => mobileServer!.wantsAlerts(),
  (items) => mobileServer!.publishAlerts(items),
  log,
)
usageService = new UsageService(
  runners,
  log,
  (u) => {
    emit('usage:changed', u)
    observePace(usageService!.all())
  },
  () => {
    const all = usageService!.all()
    observePace(all)
    emit('usage:allChanged', all)
  },
)

function createWindow(): void {
  win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 820,
    minHeight: 520,
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 17 } } : { frame: false }),
    show: false,
    backgroundColor: windowBg(),
    title: process.env.CCD_WINDOW_TITLE || 'Hearth',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.mjs'),
      sandbox: false,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  })
  win.on('close', (e) => {
    if (quitting || !tray) return
    e.preventDefault()
    win?.hide()
  })
  win.on('closed', () => {
    win = null
  })
  if (process.env.CCD_WINDOW_TITLE) win.on('page-title-updated', (e) => e.preventDefault())
  win.once('ready-to-show', () => (process.env.CCD_WINDOW_TITLE ? win?.showInactive() : win?.show()))
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }
}

// ---- IPC: sessions -------------------------------------------------------

// Codex threads live in ~/.codex (listed through the app-server). A session id is routed to Codex when the caller passes
// engine 'codex', or (engine omitted) when the id is a known Codex thread id (seen in sessions:list or started here).
const isCodex = (sessionId: string, engine?: Engine): boolean => engine === 'codex' || (engine === undefined && isCodexId(sessionId))
// Local-LLM chats (docs/local.md) live in <userData>/local-chats; same routing rule (explicit engine, else a file for that id exists).
const isLocal = (sessionId: string, engine?: Engine): boolean => engine === 'local' || (engine === undefined && isLocalId(sessionId))
// Odysseus chats (docs/odysseus.md): <userData>/odysseus-chats, same rule.
const isOdysseus = (sessionId: string, engine?: Engine): boolean => engine === 'odysseus' || (engine === undefined && isOdysseusId(sessionId))

handle('sessions:list', async (_ctx) => {
  // Codex failures never break the Claude list (listCodexSessions never throws).
  const codexRows = listCodexSessions(codexPool.shared, log)
  const all = await listSessions({ limit: 2000 })
  // The SDK omits cwd when the first user line is huge (pasted image); read it from the transcript instead.
  const filled = await Promise.all(all.map(async (s) => (s.cwd ? s : { ...s, cwd: (await sessionCwd(s.sessionId)) ?? undefined })))
  return [...filled.filter((s) => s.cwd), ...(await codexRows), ...listLocalSessions(), ...listOdysseusSessions()]
})

handle('sessions:messages', async (_ctx, sessionId: string, cwd?: string, engine?: Engine) => {
  if (isLocal(sessionId, engine)) return localMessages(sessionId)
  if (isOdysseus(sessionId, engine)) return odysseusMessages(sessionId)
  if (isCodex(sessionId, engine)) return codexMessages(codexPool.shared, sessionId)
  return getSessionMessages(sessionId, { dir: cwd })
})

handle('subagent:transcript', async (_ctx, cwd: string, sessionId: string, toolUseId: string, sinceMtime?: number) => {
  return readSubagentTranscript(cwd, sessionId, toolUseId, sinceMtime)
})

handle('commands:usage', () => commandUsage())
handle('sessions:search', (_ctx, query: string, limit?: number) => searchTranscripts(String(query ?? ''), limit))

handle('sessions:meta', async (_ctx, items: { sessionId: string; cwd: string; engine?: Engine }[]) => {
  const out = await Promise.all(
    items.map((i): Promise<SessionMeta | null> => (isLocal(i.sessionId, i.engine) ? Promise.resolve(localSessionMeta(i.sessionId)) : isOdysseus(i.sessionId, i.engine) ? Promise.resolve(odysseusSessionMeta(i.sessionId)) : isCodex(i.sessionId, i.engine) ? codexSessionMeta(codexPool.shared, i.sessionId) : readSessionMeta(i.sessionId, i.cwd).catch(() => null))),
  )
  return out.filter(Boolean)
})

handle('sessions:rename', async (_ctx, sessionId: string, title: string, cwd?: string, engine?: Engine) => {
  if (isLocal(sessionId, engine)) {
    localRename(sessionId, title)
    return
  }
  if (isOdysseus(sessionId, engine)) return odysseusRename(sessionId, title)
  if (isCodex(sessionId, engine)) return codexRename(codexPool.shared, sessionId, title)
  await renameSession(sessionId, title, { dir: cwd })
})

handle('sessions:unarchive', async (_ctx, sessionId: string) => {
  await codexUnarchive(codexPool.shared, sessionId)
  emit('sessions:changed', null)
})

// An extra account's private server keeps a thread's writer lock after unsubscribe, so the shared daemon
// refuses to delete it ("active writer"); fall back to the other running servers.
async function deleteCodexThread(id: string): Promise<void> {
  try {
    await codexDelete(codexPool.shared, id)
  } catch (err) {
    for (const s of codexPool.started()) {
      if (s === codexPool.shared) continue
      try {
        await codexDelete(s, id)
        return
      } catch {
        /* try the next server */
      }
    }
    throw err
  }
}

handle('sessions:delete', async (_ctx, sessionId: string, cwd?: string, engine?: Engine) => {
  if (isLocal(sessionId, engine)) return localDelete(sessionId)
  if (isOdysseus(sessionId, engine)) return odysseusDelete(sessionId)
  if (isCodex(sessionId, engine)) return deleteCodexThread(sessionId)
  await deleteSession(sessionId, { dir: cwd })
})

// Removes a project's transcripts. Claude's own per-project data (e.g. `memory/`) is left
// alone, so the folder is only removed when nothing else is in it.
handle('sessions:deleteProject', async (_ctx, cwd: string, sessionIds: string[]) => {
  for (const id of sessionIds) {
    try {
      if (isLocalId(id)) localDelete(id)
      else if (isOdysseusId(id)) await odysseusDelete(id)
      else if (isCodexId(id)) await deleteCodexThread(id)
      else await deleteSession(id, { dir: cwd })
    } catch (err) {
      log(`deleteProject: ${id}: ${String(err)}`)
    }
  }
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-')
  if (!slug) return
  const dir = join(homedir(), '.claude', 'projects', slug)
  try {
    if ((await readdir(dir)).length === 0) await rmdir(dir)
  } catch {
    /* already gone */
  }
})

// ---- IPC: chat -----------------------------------------------------------

handle('chat:start', (ctx, opts: StartChatOptions): StartChatResult => {
  const gen = runners.start(opts, ctx.client)
  return { gen, account: runners.accountOf(opts.chatId) }
})
handle('chat:attach', (ctx, chatId: string) => runners.attach(chatId, ctx.client))
handle('chat:live', () => runners.list())
handle('chat:send', (ctx, chatId: string, content: UserContent, uuid: string) => {
  const runner = runners.get(chatId)
  if (!runner) return
  runner.send(content, uuid)
  const blocks = typeof content === 'string' ? [] : content
  const text = typeof content === 'string' ? content : blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
  const images = blocks.flatMap((b) => (b.type === 'image' ? [{ mediaType: b.source.media_type, data: b.source.data }] : []))
  emit('chat:remoteMessage', { chatId, uuid, text, ...(images.length ? { images } : {}), origin: ctx.client })
})
handle('chat:respond', (_ctx, chatId: string, requestId: string, response: PermissionResponse) => {
  runners.get(chatId)?.respond(requestId, response)
})
handle('chat:interrupt', (_ctx, chatId: string) => runners.get(chatId)?.interrupt())
handle('chat:setModel', (_ctx, chatId: string, model?: string) => {
  emit('remote:setting', { chatId, model: model ?? 'default' })
  return runners.get(chatId)?.setModel(model)
})
handle('chat:setEffort', (_ctx, chatId: string, effort?: string) => runners.get(chatId)?.setEffort(effort))
handle('chat:setPermissionMode', (_ctx, chatId: string, mode: PermissionMode | CodexMode) => {
  emit('remote:setting', { chatId, permissionMode: mode })
  return runners.get(chatId)?.setPermissionMode(mode)
})
handle('chat:close', (ctx, chatId: string) => runners.release(chatId, ctx.client))
handle('chat:models', (_ctx, chatId: string) => runners.get(chatId)?.listModels() ?? [])
handle('app:models', () => listAllModels(runners, log))
handle('skills:list', (_ctx, cwd: string) => listSkills(cwd))
handle('workflow:list', (_ctx, root: string) => workflowList(root))
handle('workflow:read', (_ctx, path: string) => workflowRead(path))
handle('workflow:save', (_ctx, req: WorkflowSaveRequest) => workflowSave(req))
handle('workflow:delete', (_ctx, path: string) => workflowDelete(path))
handle('workflow:journal', (_ctx, dir: string) => workflowJournal(dir))
handle('workflow:agents', (_ctx, root: string) => workflowAgents(root, log))
handle('chat:commands', (_ctx, chatId: string) => runners.get(chatId)?.listCommands() ?? [])
handle('chat:agents', (_ctx, chatId: string) => runners.get(chatId)?.listAgents() ?? [])
handle('chat:files', (_ctx, chatId: string, query: string) => runners.get(chatId)?.fileSuggestions(query) ?? [])
handle('chat:rewindFiles', async (_ctx, chatId: string, userUuid: string, dryRun: boolean) => {
  const r = runners.getClaude(chatId)
  return r ? r.rewindFiles(userUuid, dryRun) : { canRewind: false, error: 'Chat is not running' }
})
handle('chat:rewindPoint', (_ctx, cwd: string, sessionId: string, userUuid: string) => rewindPoint(sessionId, cwd, userUuid))
handle('chat:warm', (_ctx, chatId: string) => runners.get(chatId)?.warmCache() ?? false)
handle('chat:taskOutput', (_ctx, chatId: string, taskId: string) => runners.get(chatId)?.taskOutput(taskId) ?? null)
handle('chat:stopTask', (_ctx, chatId: string, taskId: string) => runners.get(chatId)?.stopTask(taskId))
handle('chat:backgroundTasks', (_ctx, chatId: string, toolUseId?: string) => runners.get(chatId)?.backgroundTasks(toolUseId) ?? false)
handle('chat:context', (_ctx, chatId: string) => runners.get(chatId)?.emitContext())

// ---- IPC: mcp / worktrees
handle('chat:mcpStatus', async (_ctx, chatId: string) => {
  try {
    return (await runners.get(chatId)?.mcpStatus()) ?? []
  } catch (err) {
    log(`mcpStatus: ${String(err)}`)
    return []
  }
})
handle('chat:mcpToggle', (_ctx, chatId: string, name: string, enabled: boolean) =>
  runners.get(chatId)?.toggleMcp(name, enabled).catch((err) => log(`mcpToggle: ${String(err)}`)),
)
handle('chat:mcpAuth', async (_ctx, chatId: string, name: string) => {
  const r = runners.get(chatId)
  if (!r) return { callbackExpected: false, error: 'Chat is not running' }
  try {
    const res = await r.mcpAuthenticate(name)
    if (res.error) log(`mcpAuth: ${res.error}`)
    return res
  } catch (err) {
    log(`mcpAuth: ${String(err)}`)
    return { callbackExpected: false, error: String(err) }
  }
})
handle('chat:mcpAuthCallback', async (_ctx, chatId: string, name: string, callbackUrl: string) => {
  const r = runners.get(chatId)
  if (!r) return 'Chat is not running'
  try {
    const err = await r.mcpAuthCallback(name, callbackUrl)
    if (err) log(`mcpAuthCallback: ${err}`)
    return err
  } catch (err) {
    log(`mcpAuthCallback: ${String(err)}`)
    return String(err)
  }
})
handle('chat:mcpReconnect', (_ctx, chatId: string, name: string) =>
  runners.get(chatId)?.reconnectMcp(name).catch((err) => log(`mcpReconnect: ${String(err)}`)),
)
handle('git:worktreeAdd', (_ctx, cwd: string, name: string) => createWorktree(cwd, name))
handle('git:worktreeRemove', (_ctx, path: string, force: boolean) => removeWorktree(path, force))
// ---- IPC: remote control

handle('remote:enable', (_ctx, chatId: string, info: RemoteEnableInfo) => remote.enable(chatId, info))
handle('remote:disable', (_ctx, chatId: string) => remote.disable(chatId))

// ---- IPC: phone access (desktop only; the socket refuses the mobile: prefix)
registerSharedPrefs(emit)
handle('mobile:status', () => mobileServer!.status())
handle('mobile:setEnabled', (_ctx, on: boolean) => mobileServer!.setEnabled(!!on))
handle('mobile:pairStart', () => mobileServer!.pairStart())
handle('mobile:revoke', (_ctx, id: string) => mobileServer!.revoke(id))

handle('usage:get', (_ctx, force?: boolean) => usageService!.get(!!force))
handle('usage:all', () => usageService!.all())
handle('usage:history', () => usageHistory())
handle('usage:pace', () => usagePace())

// ---- IPC: desktop notifications -------------------------------------------

// Notifications are kept referenced until dismissed; a collected one loses its click handler.
const liveNotifications = new Set<Notification>()
// Claude's logo from the system icon theme (claude-desktop package) if installed, else our own icon.
const NOTIFY_ICON_CANDIDATES = [
  ...(process.platform === 'linux' ? ['/usr/share/icons/hicolor/256x256/apps/claude-desktop.png'] : []),
  resourceFile('icon.png')
]
let notifyIcon: Electron.NativeImage | undefined | null = null
function notificationIcon(): Electron.NativeImage | undefined {
  if (notifyIcon !== null) return notifyIcon
  notifyIcon = undefined
  for (const path of NOTIFY_ICON_CANDIDATES) {
    if (!existsSync(path)) continue
    const img = nativeImage.createFromPath(path)
    if (!img.isEmpty()) {
      notifyIcon = img
      break
    }
  }
  return notifyIcon
}
handle('app:notify', (_ctx, n: NotifyRequest) => {
  if (!Notification.isSupported()) return false
  // The renderer's document.hasFocus() stays true on Wayland when the window is on
  // another workspace, so the window manager's view decides.
  if (n.onlyIfUnfocused && win && !win.isDestroyed() && win.isFocused()) return false
  const notif = new Notification({ title: n.title, body: n.body, silent: true, icon: notificationIcon() })
  const drop = (): void => {
    liveNotifications.delete(notif)
  }
  notif.on('click', () => {
    drop()
    if (win && !win.isDestroyed()) void focusWindow(win)
    emit('notification:click', { chatId: n.chatId })
  })
  notif.on('close', drop)
  liveNotifications.add(notif)
  notif.show()
  return true
})

// ---- IPC: misc -----------------------------------------------------------

handle('dialog:pickFolder', async (_ctx, defaultPath?: string) => {
  const r = await dialog.showOpenDialog(win!, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: defaultPath && existsSync(defaultPath) ? defaultPath : homedir(),
  })
  return r.canceled ? null : r.filePaths[0]
})
handle('git:changes', (_ctx, cwd: string) => gitChanges(cwd))
// ---- IPC: git actions / open in editor
handle('git:setStaged', (_ctx, cwd: string, file: Parameters<typeof gitSetStaged>[1], staged: boolean) => gitSetStaged(cwd, file, staged))
handle('git:discardFile', (_ctx, cwd: string, file: Parameters<typeof gitDiscardFile>[1]) => gitDiscardFile(cwd, file))
handle('git:discardHunk', (_ctx, cwd: string, patch: string) => gitDiscardHunk(cwd, patch))
handle('app:tools', () => launchTools())
handle('app:openInEditor', (_ctx, path: string, line?: number, editorId?: string) => openInEditor(path, line, editorId))
handle('app:openTerminal', (_ctx, dir: string, terminalId?: string) => openTerminal(dir, terminalId))
// ---- IPC: updates and Claude login
handle('app:checkUpdate', () => checkUpdate())
handle('app:downloadUpdate', () => downloadUpdate((p) => emit('update:progress', p)))
handle('app:installUpdate', () => {
  quitting = true // otherwise the window close handler would only hide to the tray
  installUpdate()
})
handle('auth:status', (_ctx, account?: string) => authStatus(account))
// ---- IPC: Claude accounts (accounts.ts)
handle('accounts:list', () => listAccounts())
handle('accounts:setActive', (_ctx, id: string) => setActiveAccount(id))
handle('accounts:add', () => ({ id: addAccount() }))
handle('accounts:remove', (_ctx, id: string) => removeAccount(id))
onAccountsChanged(() => emit('accounts:changed', listAccounts()))
// Only a switch of the active account moves the plan-usage meter (info refreshes do not).
let lastActive = activeAccount()
onAccountsChanged(() => {
  if (activeAccount() === lastActive) return
  lastActive = activeAccount()
  usageService?.activeChanged()
})
// ---- IPC: Codex engine (docs/codex.md)
handle('codexAccounts:list', () => listCodexAccounts())
handle('codexAccounts:setActive', (_ctx, id: string) => setActiveCodexAccount(id))
handle('codexAccounts:add', () => ({ id: addCodexAccount() }))
handle('codexAccounts:remove', async (_ctx, id: string) => {
  codexPool.stop(id)
  await removeCodexAccount(id)
  scheduleCodexUsageAll()
})
onCodexAccountsChanged(() => emit('codexAccounts:changed', listCodexAccounts()))
// Switching the active Codex account moves the meter to that account's cached value (null = nothing yet) and refreshes it.
let lastCodexActive = activeCodexAccount()
onCodexAccountsChanged(() => {
  if (activeCodexAccount() === lastCodexActive) return
  lastCodexActive = activeCodexAccount()
  emit('codex:usageChanged', codexPool.service(lastCodexActive).cached())
  void refreshCodexUsageFor(lastCodexActive).catch(() => {})
})
handle('codex:status', async (_ctx, account?: string) => {
  const id = resolveCodexAccount(account)
  const st = await codexPool.service(id).status()
  if (st.account) updateCodexAccountInfo(id, { email: st.account.email, plan: st.account.plan })
  return st
})
handle('codex:login', (_ctx, account?: string) => {
  const bin = codexBinary()
  if (!bin) return { error: 'Codex CLI not found' }
  const id = resolveCodexAccount(account)
  ensureCodexAccountDir(id)
  const full = codexAccountEnv(id)
  const env = full?.CODEX_HOME ? { CODEX_HOME: full.CODEX_HOME, ...(full.CODEX_SQLITE_HOME ? { CODEX_SQLITE_HOME: full.CODEX_SQLITE_HOME } : {}) } : undefined
  return { id: ptys.create(homedir(), 80, 12, { command: bin, args: ['login'], kind: 'login', ...(env ? { env } : {}) }) }
})
handle('codex:usage', async (_ctx, account?: string) => {
  const id = resolveCodexAccount(account)
  const u = await codexPool.service(id).usage()
  if (u && !u.error) noteCodexUsage(id, u, false)
  return u
})
handle('codex:usageAll', () => codexUsageAll())
handle('codex:models', (_ctx, account?: string) => codexPool.service(account).models())
handle('local:status', () => localStatus(true))
handle('odysseus:status', () => odysseusStatus(true))
handle('codex:hasAgentsMd', (_ctx, cwd: string) => hasAgentsMd(cwd))
handle('auth:login', (_ctx, account?: string) => {
  const bin = claudeBinary()
  if (!bin) return { error: 'Claude CLI not found' }
  const id = resolveAccount(account)
  ensureAccountDir(id)
  const env = id === DEFAULT_ACCOUNT ? undefined : { CLAUDE_CONFIG_DIR: accountConfigDir(id) }
  return { id: ptys.create(homedir(), 80, 12, { command: bin, args: ['auth', 'login'], kind: 'login', ...(env ? { env } : {}) }) }
})
// ---- IPC: integrated terminal
handle('pty:create', (_ctx, cwd: string, cols: number, rows: number) => ptys.create(cwd, cols, rows))
on('pty:write', (_ctx, id: string, data: string) => ptys.write(id, data))
on('pty:resize', (_ctx, id: string, cols: number, rows: number) => ptys.resize(id, cols, rows))
handle('pty:kill', (_ctx, id: string) => ptys.kill(id))
handle('pty:list', () => ptys.list())
handle('pty:replay', (_ctx, id: string) => ptys.replay(id))
handle('pty:idle', (_ctx, id: string) => ptys.isIdle(id))
handle('shell:openPath', (_ctx, p: string) => shell.openPath(p))
handle('app:home', () => homedir())
handle('app:chatsDir', () => CHATS_DIR)
on('app:trayBadge', (_ctx, state: unknown) => {
  if (state === 'ask' || state === 'done' || state === null) setTrayBadge(state)
})
let keepAwakeId: number | null = null
on('app:keepAwake', (_ctx, on: boolean) => {
  if (on && keepAwakeId === null) {
    keepAwakeId = powerSaveBlocker.start('prevent-display-sleep')
    console.log('keep-awake: on')
  } else if (!on && keepAwakeId !== null) {
    powerSaveBlocker.stop(keepAwakeId)
    keepAwakeId = null
    console.log('keep-awake: off')
  }
})
on('app:theme', (_ctx, theme: Theme) => {
  nativeTheme.themeSource = theme
  win?.setBackgroundColor(windowBg())
})
on('window:action', (_ctx, action: 'minimize' | 'maximize' | 'close' | 'reload' | 'devtools' | 'quit') => {
  if (action === 'quit') return quitApp()
  if (!win) return
  if (action === 'reload') return win.webContents.reload()
  if (action === 'devtools') return win.webContents.toggleDevTools()
  if (action === 'minimize') win.minimize()
  else if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize()
  else win.close()
})

// ---- Session file watcher ------------------------------------------------

function watchSessions(): void {
  const dir = join(homedir(), '.claude', 'projects')
  if (!existsSync(dir)) return
  let timer: NodeJS.Timeout | null = null
  const ping = (): void => {
    usageService?.noteActivity()
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => emit('sessions:changed', null), 800)
  }
  watch(dir, { depth: 1, ignoreInitial: true, ignored: (p) => /[\\/]subagents/.test(p) })
    .on('add', ping)
    .on('change', ping)
    .on('unlink', ping)
    .on('addDir', ping)
    .on('unlinkDir', ping)
}

/** Cached Codex usage of every account (null = nothing yet). */
function codexUsageAll(): Record<string, PlanUsage | null> {
  const out: Record<string, PlanUsage | null> = {}
  for (const a of listCodexAccounts().accounts) out[a.id] = codexPool.service(a.id).cached()
  return out
}
let codexUsageAllTimer: NodeJS.Timeout | null = null
function scheduleCodexUsageAll(): void {
  if (codexUsageAllTimer) return
  codexUsageAllTimer = setTimeout(() => {
    codexUsageAllTimer = null
    emit('codex:usageAllChanged', codexUsageAll())
  }, 1000)
}
/** A fresh usage value of an account (live update or fetch): the active account's meter and the all-accounts view follow. */
function noteCodexUsage(id: string, u: PlanUsage, push = true): void {
  if (push && id === activeCodexAccount()) emit('codex:usageChanged', u)
  scheduleCodexUsageAll()
}

/** Keep the Codex rate limits fresh: the active account on rollout activity (at most every 2 min, trailing call) and hourly, the others hourly one at a time. Errors pause an account for 10 min. */
const CODEX_USAGE_MIN_MS = 2 * 60_000
const CODEX_USAGE_ERR_BACKOFF_MS = 10 * 60_000
const CODEX_QUIET_START_MS = 30_000
const codexStartedAt = Date.now()
let codexUsageLast = 0
let codexUsageTimer: NodeJS.Timeout | null = null
const codexUsageState = new Map<string, { blockedUntil: number; ok: boolean }>()
async function refreshCodexUsageFor(id: string): Promise<void> {
  if (!codexBinary()) return
  const st0 = codexUsageState.get(id) ?? { blockedUntil: 0, ok: false }
  codexUsageState.set(id, st0)
  if (Date.now() < st0.blockedUntil) return
  const service = codexPool.service(id)
  if (!st0.ok) {
    const st = await service.status().catch(() => null)
    if (!st?.installed || !st.loggedIn) return
    if (st.account) updateCodexAccountInfo(id, { email: st.account.email, plan: st.account.plan })
  }
  const u = await service.usage(true)
  if (!u || u.error) st0.blockedUntil = Date.now() + CODEX_USAGE_ERR_BACKOFF_MS
  if (u && !u.error) st0.ok = true
  if (u && u.rows.length) noteCodexUsage(id, u)
}
async function refreshCodexUsage(): Promise<void> {
  codexUsageLast = Date.now()
  await refreshCodexUsageFor(activeCodexAccount())
}
async function refreshOtherCodexAccounts(): Promise<void> {
  if (Date.now() - codexStartedAt < CODEX_QUIET_START_MS) return
  for (const a of listCodexAccounts().accounts) {
    if (a.id === activeCodexAccount()) continue
    await refreshCodexUsageFor(a.id).catch(() => {})
  }
}
function scheduleCodexUsage(): void {
  if (codexUsageTimer) return
  const wait = Math.max(0, codexUsageLast + CODEX_USAGE_MIN_MS - Date.now())
  codexUsageTimer = setTimeout(() => {
    codexUsageTimer = null
    void refreshCodexUsage().catch(() => {})
  }, wait)
}
function startCodexUsageTimer(): void {
  setInterval(() => {
    void refreshCodexUsage().catch(() => {})
    void refreshOtherCodexAccounts()
  }, 60 * 60_000).unref()
  // Extra accounts: fill email/plan once, after the quiet start, one at a time.
  setTimeout(() => {
    void (async () => {
      for (const a of listCodexAccounts().accounts) {
        if (a.id === DEFAULT_CODEX_ACCOUNT) continue
        const st = await codexPool.service(a.id).status().catch(() => null)
        if (st?.account) updateCodexAccountInfo(a.id, { email: st.account.email, plan: st.account.plan })
      }
    })()
  }, CODEX_QUIET_START_MS).unref()
}

/** Codex rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl. Only changes the sidebar list; never counts as Claude usage activity. */
function watchCodexSessions(): void {
  const dir = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
  if (!existsSync(dir)) return
  let timer: NodeJS.Timeout | null = null
  const ping = (): void => {
    invalidateCodexList()
    scheduleCodexUsage()
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => emit('sessions:changed', null), 800)
  }
  watch(dir, { depth: 4, ignoreInitial: true })
    .on('add', ping)
    .on('change', ping)
    .on('unlink', ping)
}

// One instance per user-data-dir (test copies use their own). Dev runs skip the lock.
if (!process.env.ELECTRON_RENDERER_URL && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) void focusWindow(win)
    else if (app.isReady()) {
      createWindow()
      if (win) void focusWindow(win)
    }
  })

  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId('com.zmilojevic.hearth')
    if (process.platform === 'darwin') {
      await loadLoginShellEnv(log)
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          {
            label: 'Hearth',
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { label: 'Quit Hearth', accelerator: 'Cmd+Q', click: quitApp },
            ],
          },
          { role: 'editMenu' },
          { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
        ]),
      )
    } else {
      // Replaces Electron's default menu, whose Ctrl+M (minimize) froze the window on Hyprland; the renderer owns
      // Ctrl+R/W/Q/Shift+I, so only the zoom and fullscreen accelerators stay. Frameless, so no menu bar shows.
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }] },
        ]),
      )
    }
    // Notification daemons look up the app icon and name through the desktop entry.
    if (process.platform === 'linux') app.setDesktopName('hearth.desktop')

    createWindow()
    tray = setupTray({
      getWindow: () => win,
      createWindow,
      quit: quitApp,
      log,
      emit,
    })
    watchSessions()
    watchCodexSessions()
    startCodexUsageTimer()
    usageService?.start()
    void refreshAccountInfo()
    void mobileServer?.start()
    app.on('activate', () => {
      if (process.platform === 'darwin' && win && !win.isDestroyed()) void focusWindow(win)
      else if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

app.on('window-all-closed', () => {
  // With a tray the app lives on; without one the old behaviour applies.
  if (tray && !quitting) return
  runners.closeAll()
  codexPool.stopAll()
  ptys.killAll()
  app.quit()
})
// Quit waits once, briefly, for running Odysseus turns to be stopped on the server.
const ODYSSEUS_QUIT_MS = 2500
let odysseusQuit: 'waiting' | 'done' | undefined
app.on('before-quit', (event) => {
  quitting = true
  const stopping = odysseusQuit === 'done' ? null : runners.stopOdysseus()
  if (stopping) {
    event.preventDefault()
    if (odysseusQuit === 'waiting') return
    odysseusQuit = 'waiting'
    void Promise.race([stopping, new Promise((r) => setTimeout(r, ODYSSEUS_QUIT_MS))]).finally(() => {
      odysseusQuit = 'done'
      app.quit()
    })
    return
  }
  mobileServer?.stop()
  runners.closeAll()
  codexPool.stopAll()
  ptys.killAll()
})
app.on('will-quit', () => ptys.killAll())
