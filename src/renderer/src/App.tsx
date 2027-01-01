import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { useStore, wireEvents, isGeneral, syncSharedPrefs, openPendingChat } from './store'
import Sidebar from './components/Sidebar'
import TopBar from './components/TopBar'
import ChatView from './components/ChatView'
import SkillsCorner from './components/SkillsCorner'
import Composer from './components/Composer'
import AgentView, { ReadOnlyComposer } from './components/AgentView'
import NewSessionDialog from './components/NewSessionDialog'
import ErrorBoundary from './components/ErrorBoundary'
import FindBar from './components/FindBar'
import ChangesPanel from './components/ChangesPanel'
import TerminalPanel from './components/TerminalPanel'
import RightDock from './components/RightDock'
import ToolStrip from './components/ToolStrip'
import EmptyPane from './components/EmptyPane'
import LoginDialog from './components/LoginDialog'
import UsageHistoryDialog from './components/UsageHistoryDialog'
import AwayCard from './components/AwayCard'
import WorkflowsView from './components/workflows/WorkflowsView'
import { initTerminals, focusTerminal, terminalHasFocus, setTerminalEscapeHandler } from './terminals'
import { isPhone, projectRoot } from './util'

/** Phone: set once sessions are loaded, before that a tapped notification stays pending in the Android app. */
let started = false

/** Fixed pill while the phone's socket to the desktop is down. */
function ReconnectPill() {
  const [state, setState] = useState<string>(() => window.desktop.connectionState?.() ?? 'open')
  useEffect(() => {
    setState(window.desktop.connectionState?.() ?? 'open')
    return window.desktop.onConnectionState?.(setState)
  }, [])
  return state === 'open' ? null : <div className="reconnect-pill">Reconnecting…</div>
}

/** Focus the composer textarea once it is mounted (retries a few frames after a chat opens). */
function focusComposer(tries = 40): void {
  const ta = document.querySelector<HTMLTextAreaElement>('.composer textarea')
  if (ta) ta.focus()
  else if (tries > 0) setTimeout(() => focusComposer(tries - 1), 16)
}

/** Focus the active terminal of the active chat's folder once it is mounted (it may still be starting). */
function focusTerminalSoon(tries = 40): void {
  const st = useStore.getState()
  const cwd = st.activeChatId ? st.chats[st.activeChatId]?.cwd : undefined
  const id = cwd ? st.terminals[cwd]?.active : null
  if (id && focusTerminal(id)) return
  if (tries > 0) setTimeout(() => focusTerminalSoon(tries - 1), 16)
}

export default function App() {
  const activeChatId = useStore((s) => s.activeChatId)
  const sidebarWidth = useStore((s) => s.sidebarWidth)
  const showNewDialog = useStore((s) => s.showNewDialog)
  const loadSessions = useStore((s) => s.loadSessions)
  const restoreTabs = useStore((s) => s.restoreTabs)
  const setShowNewDialog = useStore((s) => s.setShowNewDialog)
  const newGeneralChat = useStore((s) => s.newGeneralChat)
  const generalActive = useStore((s) => !!s.activeChatId && isGeneral(s.chats[s.activeChatId]?.cwd))
  const freshGeneral = useStore((s) => {
    const c = s.activeChatId ? s.chats[s.activeChatId] : undefined
    return !!c && isGeneral(c.cwd) && c.transcriptLoaded && c.messages.length === 0
  })
  const closeTab = useStore((s) => s.closeTab)
  const findOpen = useStore((s) => s.findOpen)
  const findSeq = useStore((s) => s.findSeq)
  const setFindOpen = useStore((s) => s.setFindOpen)
  const changesOpen = useStore((s) => s.changesOpen)
  const toggleChanges = useStore((s) => s.toggleChanges)
  const terminalOpen = useStore((s) => s.terminalOpen)
  const workflowsRoot = useStore((s) => s.workflowsRoot)
  const agentView = useStore((s) => s.agentView)
  const loginOpen = useStore((s) => s.loginOpen)
  const loginProvider = useStore((s) => s.loginProvider)
  const loginAccount = useStore((s) => s.loginAccount)
  const usageHistoryOpen = useStore((s) => s.usageHistoryOpen)
  const awayCard = useStore((s) => s.awayCard)
  const [agentModel, setAgentModel] = useState<string | undefined>()

  useEffect(() => {
    wireEvents()
    if (!isPhone) {
      initTerminals()
      setTerminalEscapeHandler(() => {
        const st = useStore.getState()
        if (st.terminalOpen) st.toggleTerminal()
        focusComposer()
      })
      void useStore.getState().restoreTerminals()
      void useStore.getState().checkAuth()
    }
    void useStore.getState().checkCodex()
    void useStore.getState().checkLocal()
    void useStore.getState().checkOdysseus()
    void window.desktop
      .chatsDir()
      .then((dir) => useStore.setState({ generalDir: dir }))
      .then(syncSharedPrefs)
      .then(loadSessions)
      .then(restoreTabs)
      .then(() => {
        started = true
        if (isPhone) return openPendingChat()
      })
  }, [loadSessions, restoreTabs])

  useEffect(() => {
    if (!isPhone) return
    const open = (): void => {
      if (started) void openPendingChat()
    }
    window.addEventListener('hearth:openChat', open)
    return () => window.removeEventListener('hearth:openChat', open)
  }, [])

  // Update notice: first look 15 s after startup, then every 6 h (the main process caches answers for 6 h too).
  useEffect(() => {
    if (isPhone) return
    let timer: ReturnType<typeof setInterval> | undefined
    const run = (): void => {
      if (useStore.getState().updateCheck) void useStore.getState().checkUpdate()
    }
    const first = setTimeout(() => {
      run()
      timer = setInterval(run, 6 * 60 * 60 * 1000)
    }, 15_000)
    return () => {
      clearTimeout(first)
      if (timer) clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (isPhone) return
    return window.desktop.onUpdateProgress((p) => useStore.setState({ updateProgress: p }))
  }, [])

  useEffect(
    () =>
      window.desktop.onTrayNewChat(() => {
        void newGeneralChat().then(() => requestAnimationFrame(() => focusComposer()))
      }),
    [newGeneralChat],
  )

  useEffect(
    () =>
      window.desktop.onHearthNewChat(({ chatId, cwd, prompt, title }) => {
        const st = useStore.getState()
        void st.newChat({ cwd, permissionMode: st.lastMode, engine: 'claude', chatId, title, background: true }).then((id) => st.sendMessage(id, prompt))
      }),
    [],
  )

  useEffect(() => {
    // Shared guard for chat-level global hotkeys (Ctrl/Alt+W, Alt+Delete, Ctrl+K/L): returns the active chat when the
    // key may fire (no overlay open; inside a text field only for the empty composer), else undefined.
    const chatHotkeyTarget = (e: KeyboardEvent) => {
      const st = useStore.getState()
      const chat = st.activeChatId ? st.chats[st.activeChatId] : undefined
      if (!chat || st.workflowsRoot || st.agentView) return undefined
      if (document.querySelector('.modal-backdrop, .dd-menu, .context-menu')) return undefined
      const t = e.target instanceof HTMLElement ? e.target : null
      const inText = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
      if (inText && !(t.matches('.composer textarea') && !chat.draft.trim() && chat.attachments.length === 0)) return undefined
      return chat
    }
    const onKey = (e: KeyboardEvent): void => {
      const mod = e.ctrlKey || e.metaKey
      const plainCtrl = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey
      const inTermPanel = !!(e.target as Element | null)?.closest?.('.term-panel')
      // Ctrl+T is a full alias of Ctrl+` (also inside the terminal; the shell never sees it)
      const isToggleTerm = plainCtrl && (e.code === 'Backquote' || e.code === 'KeyT')
      const isChangesKey = mod && e.shiftKey && e.key.toLowerCase() === 'g'
      // Keys typed into the terminal belong to the shell; only these app hotkeys still work there
      // (Tab / Shift+Tab and Ctrl+Tab / Ctrl+Shift+Tab are handled by the Sidebar's window listeners).
      if (!isToggleTerm && !isChangesKey && inTermPanel) return
      if (isToggleTerm) {
        e.preventDefault()
        const st = useStore.getState()
        if (st.workflowsRoot) return
        const chat = st.activeChatId ? st.chats[st.activeChatId] : undefined
        if (!chat || isGeneral(chat.cwd)) return
        if (!st.terminalOpen) {
          st.toggleTerminal()
          focusTerminalSoon()
        } else if (terminalHasFocus()) {
          st.toggleTerminal()
          focusComposer()
        } else focusTerminalSoon()
      } else if (mod && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        const st = useStore.getState()
        const chat = st.activeChatId ? st.chats[st.activeChatId] : undefined
        if (chat && !isGeneral(chat.cwd)) void st.newChat({ cwd: projectRoot(chat.cwd), permissionMode: st.lastMode })
        else void newGeneralChat()
        requestAnimationFrame(() => focusComposer())
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'q') {
        e.preventDefault()
        window.desktop.window('quit')
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'i') {
        e.preventDefault()
        window.desktop.window('devtools')
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault()
        const st = useStore.getState()
        if (st.workflowsRoot) return
        if (st.activeChatId && !isGeneral(st.chats[st.activeChatId]?.cwd)) toggleChanges()
      } else if (mod && e.key.toLowerCase() === 'r') {
        e.preventDefault()
        window.desktop.window('reload')
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        if (!useStore.getState().activeChatId || useStore.getState().workflowsRoot || useStore.getState().agentView) return
        if (useStore.getState().findOpen) window.dispatchEvent(new Event('ccd-find-focus'))
        else setFindOpen(true)
      } else if (!e.shiftKey && e.code === 'KeyW' && (mod ? !e.altKey : e.altKey) && !e.defaultPrevented) {
        e.preventDefault()
        const chat = chatHotkeyTarget(e)
        if (!chat) return
        const st = useStore.getState()
        const summary = st.sessions.find((x) => x.sessionId === chat.sessionId)
        if (summary) void st.deleteSession(summary)
        else closeTab(chat.chatId)
        requestAnimationFrame(() => {
          if (useStore.getState().activeChatId) focusComposer()
        })
      } else if (
        ((e.altKey && !mod && !e.shiftKey && e.key === 'Delete') ||
          (mod && !e.altKey && !e.shiftKey && (e.code === 'KeyK' || e.code === 'KeyL'))) &&
        !e.defaultPrevented
      ) {
        const chat = chatHotkeyTarget(e)
        if (!chat) return
        e.preventDefault()
        void useStore.getState().clearChat(chat.chatId)
        requestAnimationFrame(() => {
          if (useStore.getState().activeChatId) focusComposer()
        })
      } else if (
        e.key === 'Escape' &&
        useStore.getState().agentView &&
        !useStore.getState().showNewDialog &&
        !mod && !e.shiftKey && !e.altKey &&
        !e.defaultPrevented &&
        !document.querySelector('.modal-backdrop, .dd-menu, .context-menu')
      ) {
        useStore.getState().closeAgentView()
        focusComposer()
      } else if (e.key === 'Escape' && useStore.getState().showNewDialog) {
        setShowNewDialog(false)
      } else if (e.key === 'Escape' && useStore.getState().findOpen) {
        setFindOpen(false)
      } else if (
        e.key === 'Escape' &&
        !mod && !e.shiftKey && !e.altKey &&
        !e.defaultPrevented &&
        (e.target as Element | null)?.closest?.('section.changes')
      ) {
        const st = useStore.getState()
        if (st.changesMax) {
          st.setChangesMax(false)
          return
        }
        if (st.changesOpen) toggleChanges()
        focusComposer()
      }
    }
    // Linux/Chromium pastes the primary selection on middle-button mouseup into the focused editable
    // (e.g. the composer after middle-clicking a sidebar row). A default-prevented mouseup skips that
    // paste; auxclick still fires. Text fields themselves keep the native behaviour.
    const onMouseUp = (e: MouseEvent): void => {
      if (e.button !== 1) return
      const t = e.target as Element | null
      if (t?.closest?.('input, textarea, .term-panel, [contenteditable]:not([contenteditable="false"])')) return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mouseup', onMouseUp, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mouseup', onMouseUp, true)
    }
  }, [newGeneralChat, setShowNewDialog, closeTab, setFindOpen, toggleChanges])

  return (
    <div className={`app${activeChatId ? ' has-chat' : ''}`} style={{ '--sidebar-w': `${sidebarWidth}px` } as CSSProperties}>
      <ErrorBoundary name="Sidebar">
        <Sidebar />
      </ErrorBoundary>
      <main className="main">
        <TopBar />
        <div className="main-row">
          {workflowsRoot && (
            <ErrorBoundary name="Workflows">
              <WorkflowsView key={workflowsRoot} root={workflowsRoot} />
            </ErrorBoundary>
          )}
          {!workflowsRoot && <div className={`chat-pane ${freshGeneral ? 'fresh' : ''}`}>
            <ErrorBoundary name="Chat" key={`${activeChatId ?? 'none'}${agentView && agentView.chatId === activeChatId ? `:${agentView.toolUseId}` : ''}`}>
              {activeChatId && agentView && agentView.chatId === activeChatId && (
                <>
                  <div className="chat-area">
                    <AgentView chatId={activeChatId} toolUseId={agentView.toolUseId} onModel={setAgentModel} />
                  </div>
                  <ReadOnlyComposer model={agentModel} />
                </>
              )}
              {activeChatId && !(agentView && agentView.chatId === activeChatId) && (
                <>
                  <div className="chat-area">
                    {findOpen && <FindBar key={findSeq} chatId={activeChatId} />}
                    <ChatView chatId={activeChatId} />
                  </div>
                  <Composer chatId={activeChatId} />
                </>
              )}
              {!activeChatId && !isPhone && (
                <EmptyPane
                  onNewChat={() => {
                    void newGeneralChat().then(() => requestAnimationFrame(() => focusComposer()))
                  }}
                />
              )}
            </ErrorBoundary>
          </div>}
          {!workflowsRoot && !isPhone && activeChatId && !generalActive && (
            <RightDock
              panes={[
                ...(changesOpen
                  ? [{
                      id: 'changes' as const,
                      node: (
                        <ErrorBoundary name="Changes" key={`changes-${activeChatId}`}>
                          <ChangesPanel chatId={activeChatId} />
                        </ErrorBoundary>
                      )
                    }]
                  : []),
                ...(terminalOpen
                  ? [{
                      id: 'terminal' as const,
                      node: (
                        <ErrorBoundary name="Terminal" key={`terminal-${activeChatId}`}>
                          <TerminalPanel chatId={activeChatId} />
                        </ErrorBoundary>
                      )
                    }]
                  : [])
              ]}
            />
          )}
          {!workflowsRoot && !isPhone && activeChatId && !generalActive && !(agentView && agentView.chatId === activeChatId) && (
            <SkillsCorner chatId={activeChatId} />
          )}
          {!workflowsRoot && !isPhone && activeChatId && !generalActive && (
            <ErrorBoundary name="ToolStrip" key={`toolstrip-${activeChatId}`}>
              <ToolStrip />
            </ErrorBoundary>
          )}
        </div>
      </main>
      {showNewDialog && <NewSessionDialog />}
      {loginOpen && !isPhone && <LoginDialog provider={loginProvider} account={loginAccount} />}
      {usageHistoryOpen && <UsageHistoryDialog />}
      {awayCard && !isPhone && <AwayCard items={awayCard} />}
      {isPhone && <ReconnectPill />}
    </div>
  )
}
