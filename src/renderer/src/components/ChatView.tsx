import { useEffect, useRef } from 'react'
import { useStore, isGeneral } from '../store'
import MessageItem from './MessageItem'
import PermissionCard from './PermissionCard'
import { fmtCost, fmtDuration, fmtTokens, isPhone, isClaude } from '../util'
import { AlertTriangle, Bot, Info } from 'lucide-react'
import { subagentLine } from './ToolCard'
import { useNow } from '../hooks'
import { CodexLoginCard } from './CodexCards'
import { LocalDownCard, OdysseusDownCard } from './LocalCards'
import { RATE_LIMIT, accountLabel, limitPressure, loggedInAccounts, tokensText } from '../accounts'

/** "1h 20m" until a future timestamp. */
function untilText(ts: number): string {
  const m = Math.max(1, Math.round((ts - Date.now()) / 60000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
  return `${Math.round(h / 24)}d`
}

function focusComposerSoon(tries = 40): void {
  const ta = document.querySelector<HTMLTextAreaElement>('.composer textarea')
  if (ta) ta.focus()
  else if (tries > 0) setTimeout(() => focusComposerSoon(tries - 1), 16)
}

function SubagentsLive({ chatId, busy }: { chatId: string; busy: boolean }) {
  const all = useStore((s) => s.chats[chatId]?.subagents)
  const running = (all ?? []).filter((a) => a.status === 'running')
  const now = useNow(running.length > 0)
  if (running.length === 0) return null
  return (
    <div className="subagents-live">
      {!busy && (
        <div className="working">
          <span className="spinner" />
          {`Waiting for ${running.length} ${running.length === 1 ? 'subagent' : 'subagents'}…`}
        </div>
      )}
      {running.map((a) => (
        <div
          key={a.toolUseId}
          role="button"
          tabIndex={0}
          className="subagent-live-row"
          title={`${a.type ? a.type + ' · ' : ''}${subagentLine(a, now)}`}
          onClick={() => useStore.getState().openAgentView(chatId, a.toolUseId)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              useStore.getState().openAgentView(chatId, a.toolUseId)
            }
          }}
        >
          <Bot size={13} />
          <span className="subagent-live-desc">{a.description || a.type || 'Subagent'}</span>
          <span className="subagent-live-line">{subagentLine(a, now)}</span>
        </div>
      ))}
    </div>
  )
}

export default function ChatView({ chatId }: { chatId: string }) {
  const chat = useStore((s) => s.chats[chatId])
  const general = useStore((s) => isGeneral(s.chats[chatId]?.cwd))
  const codexLoggedOut = useStore((s) => s.codexStatus?.loggedIn === false)
  const writerBusy = useStore((s) => {
    const c = s.chats[chatId]
    return c?.engine === 'codex' && !!c.error && /already has an active writer/i.test(c.error)
  })
  const accounts = useStore((s) => s.accounts)
  const codexAccounts = useStore((s) => s.codexAccounts)
  const codexReady = useStore((s) => !!s.codexStatus?.installed && s.codexStatus.loggedIn)
  const claudeUsage = useStore((s) => s.claudeUsage)
  const switchAt = useStore((s) => s.accountSwitchAt)
  const resumeOnSwitch = useStore((s) => s.resumeOnSwitch)
  const limitDismissed = useStore((s) => s.limitDismissed)
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const onScroll = (): void => {
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    }
    el.addEventListener('scroll', onScroll)
    return () => el.removeEventListener('scroll', onScroll)
  }, [chatId])

  useEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  })

  useEffect(() => {
    stick.current = true
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [chatId])

  if (!chat) return null
  const pendingByTool = new Map(chat.pending.map((p) => [p.toolUseID, p]))
  const orphanPending = chat.pending.filter((p) => !chat.messages.some((m) => m.blocks.some((b) => b.kind === 'tool_use' && b.id === p.toolUseID)))
  const busy = chat.status === 'running' || chat.status === 'compacting'
  const others = loggedInAccounts(accounts).filter((a) => a.id !== (chat.account ?? accounts.active))
  const handoffTo = codexReady && chat.engine !== 'local' && chat.engine !== 'odysseus' ? (chat.engine === 'codex' ? 'claude' : 'codex') : null
  const errorOffersSwitch = !!chat.error && !writerBusy && RATE_LIMIT.test(chat.error)
  const pressure =
    isClaude(chat.engine) && !isPhone && switchAt > 0 && others.length > 0 && chat.status === 'idle' && !errorOffersSwitch
      ? limitPressure(chat, claudeUsage, accounts, switchAt)
      : null
  const chatAccount = chat.account ?? accounts.active
  const limitKey = pressure ? `${chatAccount}:${pressure.window}` : ''
  const dismissedAt = limitKey ? limitDismissed[limitKey] : undefined
  const showSwitchNote = !!pressure && !(dismissedAt !== undefined && (pressure.percent < 100 || dismissedAt >= 100))
  const ctxTokens = chat.context?.totalTokens ?? 0
  const costHint = ctxTokens > 0 ? `~${tokensText(ctxTokens)} tokens will be re-read on the new account (its cache starts empty)` : ''
  const chatAccountLabel = accountLabel(accounts.accounts.find((a) => a.id === chatAccount) ?? { id: chatAccount })

  return (
    <div className="chat-scroll" ref={scroller}>
      <div className="chat-col">
        {!chat.transcriptLoaded && <div className="muted center">Loading transcript…</div>}
        {chat.transcriptLoaded && chat.messages.length === 0 && (
          <div className="empty-chat">
            <div className="empty-mark">✦</div>
            <h2>{general ? 'How can I help you today?' : 'What are we working on?'}</h2>
            <p className="muted">{general ? 'Web search is on' : `${chat.engine === 'codex' ? 'Codex' : chat.engine === 'odysseus' ? 'Odysseus' : 'Claude Code'} is ready in ${chat.cwd}`}</p>
          </div>
        )}
        {chat.messages.map((m, idx) => (
          <MessageItem
            key={m.id}
            chatId={chatId}
            message={m}
            pendingByTool={pendingByTool}
            continuation={m.role === 'assistant' && !m.local && chat.messages[idx - 1]?.role === 'assistant' && !chat.messages[idx - 1]?.local}
          />
        ))}
        {orphanPending.map((p) => (
          <PermissionCard key={p.requestId} request={p} />
        ))}
        {busy && (
          <div className="working">
            <span className="spinner" />
            {chat.status === 'compacting' ? 'Compacting context…' : 'Working…'}
          </div>
        )}
        <SubagentsLive chatId={chatId} busy={busy} />
        {chat.engine === 'codex' && <CodexLoginCard account={chat.account} />}
        {chat.engine === 'local' && <LocalDownCard />}
        {chat.engine === 'odysseus' && <OdysseusDownCard />}
        {writerBusy && (
          <div className="info-note">
            <Info size={14} />
            <span>This thread is open in another Codex session, probably your terminal. Quit it there, then send a message to continue here.</span>
          </div>
        )}
        {chat.error && !writerBusy && !(chat.engine === 'codex' && codexLoggedOut) && (
          <div className="error-box">
            <AlertTriangle size={14} />{' '}
            {chat.error === 'authentication_failed' && !isPhone ? (
              <>
                <span>Claude Code isn't logged in, or the login expired.</span>
                <button className="btn" onClick={() => useStore.getState().openLogin('claude', chat.account)}>
                  Log in
                </button>
              </>
            ) : (
              <span>{chat.error}</span>
            )}
            {isClaude(chat.engine) && !isPhone && RATE_LIMIT.test(chat.error) &&
              loggedInAccounts(accounts)
                .filter((a) => a.id !== (chat.account ?? accounts.active))
                .map((a) => (
                  <button
                    key={a.id}
                    className="btn"
                    title={
                      resumeOnSwitch
                        ? `Switch this chat to ${accountLabel(a)} and resume the interrupted work`
                        : `Switch this chat to ${accountLabel(a)}`
                    }
                    onClick={() => {
                      void useStore.getState().continueWithAccount(chatId, a.id, { resume: useStore.getState().resumeOnSwitch })
                      focusComposerSoon()
                    }}
                  >
                    Continue with {accountLabel(a)}
                  </button>
                ))}
            {chat.engine === 'codex' && !isPhone && RATE_LIMIT.test(chat.error) &&
              loggedInAccounts(codexAccounts)
                .filter((a) => a.id !== (chat.account ?? codexAccounts.active))
                .map((a) => (
                  <button
                    key={a.id}
                    className="btn"
                    title={
                      resumeOnSwitch
                        ? `Switch this chat to ${accountLabel(a)} and resume the interrupted work`
                        : `Switch this chat to ${accountLabel(a)}`
                    }
                    onClick={() => {
                      void useStore.getState().continueWithAccount(chatId, a.id, { resume: useStore.getState().resumeOnSwitch })
                      focusComposerSoon()
                    }}
                  >
                    Continue with {accountLabel(a)}
                  </button>
                ))}
            {!general && RATE_LIMIT.test(chat.error) && handoffTo && (
              <button
                className="btn"
                title={`Start a new ${handoffTo === 'codex' ? 'Codex' : 'Claude'} chat in this folder with a condensed copy of this conversation`}
                onClick={() => {
                  void useStore.getState().handoffChat(chatId, handoffTo)
                  focusComposerSoon()
                }}
              >
                Continue in {handoffTo === 'codex' ? 'Codex' : 'Claude'}
              </button>
            )}
            {costHint && isClaude(chat.engine) && !isPhone && RATE_LIMIT.test(chat.error) && <span className="muted small switch-cost">{costHint}</span>}
          </div>
        )}
        {showSwitchNote && pressure && (
          <div className="account-switch-note">
            <span>
              {chatAccountLabel} has used {Math.min(100, Math.floor(pressure.percent))}% of its {pressure.label} limit
              {pressure.resetsAt ? ` (resets in ${untilText(pressure.resetsAt)})` : ''}. Continue with:
            </span>
            {others.map((a) => (
              <button
                key={a.id}
                className="btn"
                title={
                  resumeOnSwitch
                    ? `Switch this chat to ${accountLabel(a)} and resume the interrupted work`
                    : `Switch this chat to ${accountLabel(a)}`
                }
                onClick={() => {
                  void useStore.getState().continueWithAccount(chatId, a.id, { resume: useStore.getState().resumeOnSwitch })
                  focusComposerSoon()
                }}
              >
                Continue with {accountLabel(a)}
              </button>
            ))}
            {ctxTokens >= 50_000 &&
              others.map((a) => (
                <button
                  key={`c-${a.id}`}
                  className="btn"
                  title={`Run /compact first so less context has to be re-read, then switch this chat to ${accountLabel(a)}`}
                  onClick={() => {
                    void useStore.getState().compactThenSwitch(chatId, a.id)
                    focusComposerSoon()
                  }}
                >
                  Compact, then switch{others.length > 1 ? ` to ${accountLabel(a)}` : ''}
                </button>
              ))}
            {costHint && <span className="muted small switch-cost">{costHint}</span>}
            <button className="btn" onClick={() => useStore.getState().dismissLimitPrompt(limitKey, pressure.percent)}>
              Not now
            </button>
          </div>
        )}
        {chat.closed && !writerBusy && (
          <div className="muted center small">Session process ended. Send a message to start it again.</div>
        )}
        {!busy && !general && chat.lastTurn && (
          <div className="turn-stats muted small">
            {fmtDuration(chat.lastTurn.durationMs)} · {fmtTokens(chat.lastTurn.inputTokens)} in / {fmtTokens(chat.lastTurn.outputTokens)} out{!isClaude(chat.engine) ? '' : ` · ${fmtCost(chat.lastTurn.cost)} this turn`}
          </div>
        )}
        <div className="chat-tail" />
      </div>
    </div>
  )
}
