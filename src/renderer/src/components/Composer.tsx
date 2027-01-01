import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, Square, Eraser, X, Clock, ImagePlus, CornerDownLeft, Flame, Snowflake, File, Folder, Smartphone, Repeat, Camera } from 'lucide-react'
import Dropdown from './Dropdown'
import ImageThumb from './ImageThumb'
import ScheduleButton, { scheduleLabel } from './ScheduleButton'
import TasksStrip from './TasksStrip'
import { AgentsMdCard } from './CodexCards'
import { useStore, isGeneral, codexInstalled, claudeAvailable } from '../store'
import { EFFORT_LEVELS, PERMISSION_MODES, CODEX_MODES, ODYSSEUS_MODES, type CodexMode, type OdysseusMode, type PermissionMode, type SlashCommandInfo, type AgentChoice, type ModelChoice, type CommandUsage } from '@shared/types'
import { latestModels, modelLabel, fmtTokens, modLabel, isPhone, defaultContextWindow, isClaude, agentName, projectRoot } from '../util'
import { dataUrl, readImages, type ImageAttachment } from '../images'

const FALLBACK_MODELS: { value: string; displayName: string; description?: string }[] = [
  { value: 'default', displayName: 'Default' },
  { value: 'fable', displayName: 'Fable' },
  { value: 'opus', displayName: 'Opus' },
  { value: 'sonnet', displayName: 'Sonnet' },
  { value: 'haiku', displayName: 'Haiku' },
]

/** Commands the picker always offers, whatever the CLI reports. */
const BUILTIN_COMMANDS: SlashCommandInfo[] = [
  { name: 'compact', description: 'Summarise the conversation to free up context', argumentHint: '[instructions]' },
  { name: 'clear', description: 'Start a fresh session in this folder', argumentHint: '' },
]

function ColdCacheConfirm({
  coldFor,
  tokens,
  onCancel,
  onConfirm,
  onClearSend,
}: {
  coldFor: number
  tokens?: number
  onCancel: () => void
  onConfirm: () => void
  onClearSend: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onCancel()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onCancel])
  const mins = Math.max(1, Math.round(coldFor / 60000))
  const ago = mins < 60 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal rename-modal cold-modal">
        <div className="modal-head">
          <h3>Prompt cache is cold</h3>
        </div>
        <p className="modal-text">
          The cache expired {ago} {'\u2014'} this message re-sends the whole conversation{tokens ? ` (~${fmtTokens(tokens)} tokens)` : ''} without
          cache, which costs more and uses more of your plan limits. Clearing the context starts a fresh session instead.
        </p>
        <div className="modal-actions">
          <button className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn" title="Start a fresh session in this folder (/clear) and send this message there" onClick={onClearSend}>
            Clear context &amp; send
          </button>
          <button className="btn primary" autoFocus onClick={onConfirm}>
            Send anyway
          </button>
        </div>
      </div>
    </div>
  )
}

// Slash-command usage (from the transcripts), shared by all composers; refetched at most every 30 s.
let usageRows: CommandUsage[] = []
let usageAt = 0
let usageLoading: Promise<void> | null = null
const usageBumps = new Map<string, number>()

function loadUsage(): Promise<void> {
  if (Date.now() - usageAt < 30_000) return Promise.resolve()
  if (!usageLoading) {
    usageLoading = window.desktop
      .commandUsage()
      .then((rows) => {
        usageRows = rows
        usageAt = Date.now()
        usageBumps.clear()
      })
      .catch(() => {})
      .finally(() => {
        usageLoading = null
      })
  }
  return usageLoading
}

/** Name -> score: recency-weighted uses everywhere, plus double for this project, plus optimistic bumps. */
function usageScores(cwd: string): Map<string, number> {
  const root = projectRoot(cwd)
  const m = new Map<string, number>()
  for (const r of usageRows) m.set(r.name, (m.get(r.name) ?? 0) + r.weight * (projectRoot(r.cwd) === root ? 3 : 1))
  for (const [n, v] of usageBumps) m.set(n, (m.get(n) ?? 0) + v)
  return m
}

function rankCommands(all: SlashCommandInfo[], q: string, usage: Map<string, number>): SlashCommandInfo[] {
  const query = q.toLowerCase()
  const used = (c: SlashCommandInfo): number => usage.get(c.name) ?? 0
  if (!query) return [...all].sort((a, b) => used(b) - used(a) || a.name.localeCompare(b.name))
  const score = (c: SlashCommandInfo): number => {
    const n = c.name.toLowerCase()
    if (n === query) return 0
    if (n.startsWith(query)) return 1
    if (c.aliases?.some((a) => a.toLowerCase().startsWith(query))) return 2
    if (n.includes(query)) return 3
    if (c.description.toLowerCase().includes(query)) return 4
    return -1
  }
  return all
    .map((c) => ({ c, s: score(c) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => a.s - b.s || used(b.c) - used(a.c) || a.c.name.localeCompare(b.c.name))
    .map((x) => x.c)
}

function rankAgents(all: AgentChoice[], q: string): AgentChoice[] {
  const query = q.toLowerCase().replace(/^agent-/, '')
  if (!query) return [...all].sort((a, b) => a.name.localeCompare(b.name))
  const score = (a: AgentChoice): number => {
    const n = a.name.toLowerCase()
    if (n === query) return 0
    if (n.startsWith(query)) return 1
    if (n.includes(query)) return 2
    return -1
  }
  return all
    .map((a) => ({ a, s: score(a) }))
    .filter((x) => x.s >= 0)
    .sort((x, y) => x.s - y.s || x.a.name.localeCompare(y.a.name))
    .map((x) => x.a)
}

type MentionItem = { kind: 'agent'; a: AgentChoice } | { kind: 'file'; path: string }

/** A file path as shown in the picker, the basename emphasised. */
function FilePath({ path }: { path: string }) {
  const trimmed = path.replace(/[\\/]$/, '')
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1
  return (
    <span className="file-path" title={path}>
      {trimmed.slice(0, cut)}
      <span className="file-base">{trimmed.slice(cut)}</span>
      {/[\\/]$/.test(path) ? path.slice(-1) : ''}
    </span>
  )
}

export default function Composer({ chatId }: { chatId: string }) {
  const chat = useStore((s) => s.chats[chatId])
  const metaEffort = useStore((s) => (chat?.sessionId ? s.meta[chat.sessionId]?.effort : undefined))
  const sendMessage = useStore((s) => s.sendMessage)
  const enqueue = useStore((s) => s.enqueue)
  const schedule = useStore((s) => s.schedule)
  const removeQueued = useStore((s) => s.removeQueued)
  const sendQueuedNow = useStore((s) => s.sendQueuedNow)
  const addAttachments = useStore((s) => s.addAttachments)
  const removeAttachment = useStore((s) => s.removeAttachment)
  const interrupt = useStore((s) => s.interrupt)
  const setModel = useStore((s) => s.setModel)
  const setEffort = useStore((s) => s.setEffort)
  const setMode = useStore((s) => s.setMode)
  const setDraft = useStore((s) => s.setDraft)
  const clearChat = useStore((s) => s.clearChat)
  const setKeepWarm = useStore((s) => s.setKeepWarm)
  const keepWarm = useStore((s) => (chat?.sessionId ? s.keepWarm.includes(chat.sessionId) : false))
  const setRemote = useStore((s) => s.setRemote)
  const remoteWanted = useStore((s) => (chat?.sessionId ? s.remoteSessions.includes(chat.sessionId) : false))
  const remote = useStore((s) => s.remote[chatId])
  const sid = chat?.sessionId
  const codex = chat?.engine === 'codex'
  const local = chat?.engine === 'local'
  const ody = chat?.engine === 'odysseus'
  const odyStatus = useStore((s) => s.odysseusStatus)
  const odyModels: ModelChoice[] = (odyStatus?.available ? odyStatus.models : []).map((m) => ({ value: m.id, displayName: m.label, description: m.endpoint }))
  /** Codex, local and Odysseus chats lack every Claude-only feature (cache, pickers, plan mode, tasks, Remote Control). */
  const nonClaude = !!chat && !isClaude(chat.engine)
  const localStatus = useStore((s) => s.localStatus)
  const localOn = !!localStatus?.available && localStatus.models.length > 0
  const codexModels = useStore((s) => s.codexModels)
  const codexLoggedIn = useStore((s) => !!s.codexStatus?.loggedIn)
  const codexReady = useStore((s) => !!s.codexStatus?.installed)
  const claudeOk = useStore(claudeAvailable)
  const newChat = useStore((s) => s.newChat)
  const lastAt = useStore((s) => (sid ? s.chats[chatId]?.lastResponseAt || s.meta[sid]?.lastAt || 0 : 0))
  const warmedAt = useStore((s) => (sid ? s.warmedAt[sid] ?? 0 : 0))
  const cacheTtl = useStore((s) => (sid ? s.meta[sid]?.cacheTtlMs : undefined) ?? 300_000)
  const cacheBusy = chat?.status === 'running' || chat?.status === 'compacting'
  const coldAt = !nonClaude && lastAt && chat.messages.length > 0 ? Math.max(lastAt, warmedAt) + cacheTtl : 0
  const [, setColdTick] = useState(0)
  useEffect(() => {
    if (!coldAt || cacheBusy) return
    const wait = coldAt - Date.now()
    if (wait <= 0) return
    const t = setTimeout(() => setColdTick((n) => n + 1), wait + 50)
    return () => clearTimeout(t)
  }, [coldAt, cacheBusy])
  const cold = !!coldAt && !cacheBusy && Date.now() >= coldAt
  const metaTokens = useStore((s) => (sid ? s.meta[sid]?.contextTokens : undefined))
  const ctxTokens = chat.context?.totalTokens ?? metaTokens
  const ctxMax = Math.max(chat.context?.maxTokens || defaultContextWindow(chat.model), ctxTokens ?? 0)
  const smallContext = ctxTokens != null && ctxTokens < ctxMax * 0.05
  const [coldConfirm, setColdConfirm] = useState(false)
  // Payload of a pending "resend" while the cold-cache confirm is open (null = send the draft).
  const [resendPayload, setResendPayload] = useState<{ text: string; images: ImageAttachment[] } | null>(null)
  useEffect(() => {
    setColdConfirm(false)
    setResendPayload(null)
  }, [chatId])
  const general = useStore((s) => isGeneral(s.chats[chatId]?.cwd))
  const ta = useRef<HTMLTextAreaElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const cameraInput = useRef<HTMLInputElement>(null)
  const [hi, setHi] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [dropping, setDropping] = useState(false)
  const [caret, setCaret] = useState(0)
  const [mentionDismissed, setMentionDismissed] = useState(false)
  const [fileMatches, setFileMatches] = useState<string[]>([])
  const fileSeq = useRef(0)
  const prevMode = useRef<PermissionMode | null>(null)
  const runnerGen = chat?.gen

  useEffect(() => {
    // Don't steal focus from the sidebar (e.g. Delete closed the active chat and focus moved
    // to the next row); opening a chat from the sidebar focuses the composer explicitly.
    if (document.activeElement?.closest('.sidebar')) return
    if (isPhone) return // the keyboard only opens when the user taps the composer
    ta.current?.focus()
  }, [chatId])

  useEffect(() => {
    const el = ta.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, isPhone ? 160 : 260) + 'px'
  }, [chat?.draft])

  const draft = chat?.draft ?? ''
  const slashQuery = !nonClaude && /^\/\S*$/.test(draft) ? draft.slice(1) : null

  const allCommands = useMemo<SlashCommandInfo[]>(() => {
    if (!chat) return []
    const list: SlashCommandInfo[] = chat.commands.length
      ? [...chat.commands]
      : (chat.slashCommands ?? []).map((name) => ({ name, description: '', argumentHint: '' }))
    for (const b of BUILTIN_COMMANDS) if (!list.some((c) => c.name === b.name)) list.push(b)
    // The CLI can list a name twice (built-in and user-defined); keep the first.
    const seen = new Set<string>()
    return list.filter((c) => (seen.has(c.name) ? false : (seen.add(c.name), true)))
  }, [chat?.commands, chat?.slashCommands])

  const [usageVer, setUsageVer] = useState(0)
  const slashActive = slashQuery != null
  useEffect(() => {
    if (!slashActive) return
    let live = true
    void loadUsage().then(() => live && setUsageVer((v) => v + 1))
    return () => {
      live = false
    }
  }, [slashActive])
  const chatCwd = chat?.cwd ?? ''
  const matches = useMemo(
    () => (slashQuery == null ? [] : rankCommands(allCommands, slashQuery, usageScores(chatCwd))),
    [allCommands, slashQuery, chatCwd, usageVer]
  )
  const slashOpen = slashQuery != null && !dismissed && matches.length > 0

  // @ mentions (agents and files): the token ending at the caret, e.g. "fix this @exp" or `@"my dir/`.
  const mentionMatch = slashQuery == null && !general && !nonClaude ? /(^|\s)@("[^"\n]*|[^\s@"]*)$/.exec(draft.slice(0, caret)) : null
  const mentionQuery = mentionMatch ? mentionMatch[2].replace(/^"/, '') : null
  const agentMatches = useMemo(
    () => (mentionQuery == null || /[/~]/.test(mentionQuery) ? [] : rankAgents(chat?.agents ?? [], mentionQuery)),
    [chat?.agents, mentionQuery],
  )
  const mentionItems = useMemo<MentionItem[]>(
    () => {
      const q = (mentionQuery ?? '').toLowerCase().replace(/^agent-/, '')
      const agent = (a: AgentChoice): MentionItem => ({ kind: 'agent', a })
      const files = fileMatches.slice(0, 12).map((path): MentionItem => ({ kind: 'file', path }))
      if (!q) return [...agentMatches.map(agent), ...files]
      const first = agentMatches.filter((a) => a.name.toLowerCase().startsWith(q))
      const rest = agentMatches.filter((a) => !a.name.toLowerCase().startsWith(q))
      return [...first.map(agent), ...files, ...rest.map(agent)]
    },
    [agentMatches, fileMatches, mentionQuery],
  )
  const mentionOpen = mentionQuery != null && !mentionDismissed && mentionItems.length > 0
  const pickerOpen = slashOpen || mentionOpen
  const listLen = slashOpen ? matches.length : mentionItems.length

  // Files for the token: debounced, stale answers dropped; an empty answer to a non-empty
  // query is retried once (the CLI's index is still building right after startup).
  useEffect(() => {
    if (mentionQuery == null) {
      fileSeq.current++
      setFileMatches([])
      return
    }
    const seq = ++fileSeq.current
    let retry: ReturnType<typeof setTimeout> | undefined
    const ask = (again: boolean): void => {
      void window.desktop.fileSuggestions(chatId, mentionQuery).then((r) => {
        if (seq !== fileSeq.current) return
        setFileMatches(r)
        if (!r.length && mentionQuery && again) retry = setTimeout(() => ask(false), 600)
      })
    }
    const t = setTimeout(() => ask(true), 80)
    return () => {
      clearTimeout(t)
      clearTimeout(retry)
    }
  }, [chatId, mentionQuery])

  // Warm the CLI's file index once per runner generation.
  useEffect(() => {
    if (general || nonClaude || runnerGen == null) return
    void window.desktop.fileSuggestions(chatId, '')
  }, [chatId, runnerGen, general, nonClaude])

  // Prompt history (Up/Down like a terminal): sent prompts of this chat, newest last.
  const history = useMemo<string[]>(() => {
    const out: string[] = []
    for (const m of chat?.messages ?? []) {
      if (m.role !== 'user') continue
      const text = m.blocks
        .filter((b) => b.kind === 'text' && b.text !== '*[image attached]*')
        .map((b) => (b as { text: string }).text)
        .join('\n')
      if (text.trim() && out[out.length - 1] !== text) out.push(text)
    }
    return out
  }, [chat?.messages])
  // Last user message (text + images) for the "Resend last message" button.
  const lastUser = useMemo<{ text: string; images: ImageAttachment[] } | null>(() => {
    const msgs = chat?.messages ?? []
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]
      if (m.role !== 'user') continue
      const text = m.blocks
        .filter((b) => b.kind === 'text' && b.text !== '*[image attached]*')
        .map((b) => (b as { text: string }).text)
        .join('\n')
        .trim()
      const images = m.blocks.flatMap((b) =>
        b.kind === 'image' ? [{ id: crypto.randomUUID(), mediaType: b.mediaType, data: b.data } as ImageAttachment] : []
      )
      if (text || images.length) return { text, images }
    }
    return null
  }, [chat?.messages])
  // Index into `history` while recalling, -1 when not navigating.
  const histIdx = useRef(-1)
  useEffect(() => {
    histIdx.current = -1
  }, [chatId])

  const recall = (idx: number): void => {
    histIdx.current = idx
    setDraft(chatId, idx < 0 ? '' : history[idx])
    requestAnimationFrame(() => {
      const el = ta.current
      if (el) el.setSelectionRange(el.value.length, el.value.length)
    })
  }

  useEffect(() => {
    setHi(0)
    if (slashQuery == null) setDismissed(false)
  }, [slashQuery])

  useEffect(() => {
    setHi(0)
    if (mentionQuery == null) setMentionDismissed(false)
  }, [mentionQuery])

  useEffect(() => {
    menuRef.current?.querySelector('.dd-item.hi')?.scrollIntoView({ block: 'nearest' })
  }, [hi, pickerOpen])

  // A general chat refreshes the LM Studio status when it opens, so the "Local" models are current.
  useEffect(() => {
    if (general) void useStore.getState().checkLocal()
  }, [chatId, general])

  // Fresh chats can switch engine from the model picker: load the GPT list once that's possible.
  const canLoadCodex = !general && !!chat && chat.messages.length === 0 && codexReady && codexLoggedIn
  useEffect(() => {
    if (canLoadCodex) void useStore.getState().loadCodexModels()
  }, [canLoadCodex])

  if (!chat) return null
  const busy = chat.status === 'running' || chat.status === 'compacting'
  const hasContent = draft.trim().length > 0 || chat.attachments.length > 0
  const canSend = hasContent

  const submit = (now = false): void => {
    const text = draft.trim()
    const images = chat.attachments
    if (!text && !images.length) {
      // Ctrl+Enter in an empty composer = "Send now" on the oldest queued message.
      if (now && chat.queue.length > 0) void sendQueuedNow(chatId, chat.queue[0].id)
      return
    }
    histIdx.current = -1
    setResendPayload(null)
    const cmd = /^\/([^\s/]+)/.exec(text)
    if (cmd) usageBumps.set(cmd[1], (usageBumps.get(cmd[1]) ?? 0) + 1)
    if (text === '/clear') {
      setDraft(chatId, '')
      void clearChat(chatId)
      return
    }
    // Sending on a cold cache re-sends the whole conversation uncached: confirm first (slash commands and context < 5% exempt).
    if (!busy && !text.startsWith('/') && !!coldAt && Date.now() >= coldAt && !smallContext) {
      setColdConfirm(true)
      return
    }
    doSend(now)
  }

  const resend = (): void => {
    if (!lastUser) return
    histIdx.current = -1
    if (!!coldAt && Date.now() >= coldAt && !smallContext) {
      setResendPayload(lastUser)
      setColdConfirm(true)
      return
    }
    void sendMessage(chatId, lastUser.text, lastUser.images)
  }

  const doSend = (now = false): void => {
    if (resendPayload) {
      void sendMessage(chatId, resendPayload.text, resendPayload.images)
      return
    }
    const text = draft.trim()
    const images = chat.attachments
    if (!text && !images.length) return
    // While Claude works, messages wait in the queue and go out one per finished turn; Ctrl+Enter sends at once (the CLI folds it into the running turn).
    if (busy && now) void sendMessage(chatId, text, images, true)
    else if (busy) enqueue(chatId, text, images)
    else void sendMessage(chatId, text, images, true)
  }

  const clearAndSend = async (): Promise<void> => {
    if (resendPayload) {
      await clearChat(chatId)
      void sendMessage(chatId, resendPayload.text, resendPayload.images)
      return
    }
    const text = draft.trim()
    const images = chat.attachments
    if (!text && !images.length) return
    await clearChat(chatId)
    void sendMessage(chatId, text, images, true)
  }

  const pick = (c: SlashCommandInfo): void => {
    setDraft(chatId, `/${c.name} `)
    setDismissed(true)
    ta.current?.focus()
  }

  const pickAgent = (a: AgentChoice): void => {
    if (!mentionMatch) return
    const start = caret - mentionMatch[2].length - 1
    const insert = `@agent-${a.name} `
    setDraft(chatId, draft.slice(0, start) + insert + draft.slice(caret))
    const pos = start + insert.length
    setCaret(pos)
    setMentionDismissed(true)
    ta.current?.focus()
    requestAnimationFrame(() => ta.current?.setSelectionRange(pos, pos))
  }

  const pickFile = (path: string): void => {
    if (!mentionMatch) return
    const start = caret - mentionMatch[2].length - 1
    const dir = /[\\/]$/.test(path)
    const spaced = /\s/.test(path)
    const insert = dir ? (spaced ? `@"${path}` : `@${path}`) : spaced ? `@"${path}" ` : `@${path} `
    setDraft(chatId, draft.slice(0, start) + insert + draft.slice(caret))
    const pos = start + insert.length
    setCaret(pos)
    // A folder keeps the picker open so the user can drill in.
    if (!dir) setMentionDismissed(true)
    ta.current?.focus()
    requestAnimationFrame(() => ta.current?.setSelectionRange(pos, pos))
  }

  const pickMention = (it: MentionItem): void => (it.kind === 'agent' ? pickAgent(it.a) : pickFile(it.path))

  const togglePlan = (): void => {
    if (currentMode === 'plan') void setMode(chatId, prevMode.current && prevMode.current !== 'plan' ? prevMode.current : 'bypassPermissions')
    else {
      prevMode.current = currentMode
      void setMode(chatId, 'plan')
    }
  }

  const addFiles = async (files: File[]): Promise<void> => {
    const imgs = await readImages(files.filter((f) => f.type.startsWith('image/')))
    if (imgs.length) addAttachments(chatId, imgs)
  }

  const localModels: ModelChoice[] = (localStatus?.models ?? []).map((m) => ({
    value: m.id,
    displayName: m.id,
    description: [m.vision ? 'Vision' : '', m.loaded ? 'loaded' : 'loads on first use', m.contextLength ? `${Math.round(m.contextLength / 1000)}k max context` : ''].filter(Boolean).join(' · '),
  }))
  const models = local ? localModels : ody ? (odyModels.length ? odyModels : chat.models) : chat.models.length ? chat.models : codex && codexModels.length ? codexModels : FALLBACK_MODELS
  const currentModel = chat.requestedModel ?? 'default'
  // Codex: "default" means the user's configured model, which the init message names.
  const infoKey = codex && currentModel === 'default' ? (chat.model ?? currentModel) : currentModel
  const modelInfo = (chat.models.length ? chat.models : codex ? codexModels : []).find((m) => m.value.toLowerCase() === infoKey.toLowerCase())
  const codexEffortLabel = (v: string): string => EFFORT_LEVELS.find((e) => e.value === v)?.label ?? v.charAt(0).toUpperCase() + v.slice(1)
  const effortLevels: { value: string; label: string }[] = codex
    ? (modelInfo?.efforts ?? []).map((v) => ({ value: v, label: codexEffortLabel(v) }))
    : modelInfo?.efforts?.length
      ? EFFORT_LEVELS.filter((e) => modelInfo.efforts!.includes(e.value))
      : EFFORT_LEVELS
  // Until the CLI reports its models, assume effort is supported.
  const showEffort = !local && !ody && (!modelInfo || modelInfo.supportsEffort === true)
  const currentEffort = chat.requestedEffort ?? 'default'
  const effortName = (v?: string): string | undefined => (codex && v ? codexEffortLabel(v) : EFFORT_LEVELS.find((e) => e.value === v)?.label ?? v)
  // Fresh chat: offer the other engine's models too; picking one swaps this chat for a new one of that engine.
  const fresh = chat.messages.length === 0 && chat.attachments.length === 0
  // A fresh general chat can start on a local model (and a fresh local chat can go back to Claude).
  const crossLocal = general && fresh && (local || localOn)
  const crossEngine = !general && !ody && fresh && codexReady && codexInstalled() && codexLoggedIn && (!codex || claudeOk)
  // A fresh project chat can also start on Odysseus (and a fresh Odysseus chat can go back to Claude).
  const crossOdy = !general && fresh && (ody ? claudeOk : odyModels.length > 0)
  // Claude is logged out: a fresh Claude chat drops its own Claude options when GPT / local models are offered instead.
  const hideOwnClaude = !claudeOk && !codex && !local && !ody && (crossEngine || crossOdy || (crossLocal && !local))
  const otherModels = codex
    ? (() => {
        const known = Object.values(useStore.getState().chats).find((c) => isClaude(c.engine) && c.models.length)?.models
        return known ?? FALLBACK_MODELS
      })()
    : codexModels
  const pickModel = async (v: string): Promise<void> => {
    if (!v.startsWith('x:') && !v.startsWith('l:') && !v.startsWith('o:')) return void setModel(chatId, v)
    const st = useStore.getState()
    const draft = st.chats[chatId]?.draft ?? ''
    if (v.startsWith('l:') || (local && v.startsWith('x:'))) {
      // Claude <-> local: both are general chats; the empty chat is replaced by a new one on the other engine.
      setDraft(chatId, '')
      if (v.startsWith('l:')) await st.newGeneralChat({ engine: 'local', model: v.slice(2) })
      else {
        await st.newGeneralChat()
        const nid = useStore.getState().activeChatId
        if (nid && v.slice(2) !== 'default') void useStore.getState().setModel(nid, v.slice(2))
      }
      const id = useStore.getState().activeChatId
      if (id && draft) setDraft(id, draft)
      return
    }
    const other = v.startsWith('o:') ? 'odysseus' : codex || ody ? 'claude' : 'codex'
    setDraft(chatId, '')
    await newChat({
      cwd: chat.cwd,
      model: v.slice(2),
      permissionMode: other === 'claude' ? st.lastMode : ((chat.requestedMode as PermissionMode) ?? st.lastMode),
      engine: other,
      ...(other === 'codex' ? { codexMode: st.lastCodexMode } : {}),
    })
    const id = useStore.getState().activeChatId
    if (id && draft) setDraft(id, draft)
  }
  const currentMode = (chat.permissionMode as PermissionMode) ?? chat.requestedMode
  const workingName = local ? 'The model' : agentName(chat.engine)

  return (
    <div
      className="composer-wrap"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!dropping) setDropping(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return
        e.preventDefault()
        setDropping(false)
        void addFiles([...e.dataTransfer.files])
      }}
    >
      {codex && <AgentsMdCard chatId={chatId} />}
      {!general && !nonClaude && <TasksStrip chatId={chatId} />}
      {chat.queue.length > 0 && (
        <div className="queue">
          {chat.queue.map((q) => (
            <div className="queued" key={q.id}>
              <Clock size={13} className="queued-icon" />
              <span className="queued-text" title={q.text}>
                {q.text || 'Image'}
              </span>
              {(q.sendAt !== undefined || q.afterReset) && <span className="queued-meta">{q.afterReset ? 'after limit reset' : `\u23F1 ${scheduleLabel(q.sendAt!)}`}</span>}
              {q.images.length > 0 && <span className="queued-meta">{q.images.length === 1 ? '1 image' : `${q.images.length} images`}</span>}
              <button className="queued-btn" title={q.sendAt !== undefined || q.afterReset ? 'Send now' : `Send now: Claude folds it into the running turn (${modLabel('Ctrl+Enter')} in an empty composer)`} onClick={() => void sendQueuedNow(chatId, q.id)}>
                <CornerDownLeft size={12} /> Send now
              </button>
              <button className="queued-x" title="Remove from queue" onClick={() => removeQueued(chatId, q.id)}>
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className={`composer ${dropping ? 'dropping' : ''}`}>
        {mentionOpen && (
          <div className="dd-menu dd-up slash-menu" role="listbox" ref={menuRef}>
            {mentionItems.map((it, i) => (
              <button
                type="button"
                key={it.kind === 'agent' ? `a:${it.a.name}` : `f:${it.path}`}
                role="option"
                aria-selected={i === hi}
                className={`dd-item ${i === hi ? 'hi' : ''}`}
                onMouseEnter={() => setHi(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pickMention(it)}
              >
                {it.kind === 'agent' ? (
                  <span className="dd-item-text">
                    <span className="dd-item-label">
                      <span className="slash-name">@agent-{it.a.name}</span>
                      {it.a.model && it.a.model !== 'inherit' && <span className="slash-hint">{it.a.model}</span>}
                    </span>
                    {it.a.description && <span className="dd-item-desc">{it.a.description}</span>}
                  </span>
                ) : (
                  <span className="file-row">
                    {/[\\/]$/.test(it.path) ? <Folder size={14} /> : <File size={14} />}
                    <FilePath path={it.path} />
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {slashOpen && (
          <div className="dd-menu dd-up slash-menu" role="listbox" ref={menuRef}>
            {matches.map((c, i) => (
              <button
                type="button"
                key={c.name}
                role="option"
                aria-selected={i === hi}
                className={`dd-item ${i === hi ? 'hi' : ''}`}
                onMouseEnter={() => setHi(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(c)}
              >
                <span className="dd-item-text">
                  <span className="dd-item-label">
                    <span className="slash-name">/{c.name}</span>
                    {c.argumentHint && <span className="slash-hint">{c.argumentHint}</span>}
                  </span>
                  {c.description && <span className="dd-item-desc">{c.description}</span>}
                </span>
              </button>
            ))}
          </div>
        )}
        {chat.attachments.length > 0 && (
          <div className="attachments">
            {chat.attachments.map((a) => (
              <div className="attachment" key={a.id}>
                <ImageThumb src={dataUrl(a.mediaType, a.data)} alt={a.name} />
                <button className="attachment-x" title="Remove image" onClick={() => removeAttachment(chatId, a.id)}>
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={ta}
          value={draft}
          placeholder={busy ? (isPhone ? `${workingName} is working…` : `${workingName} is working — Enter queues, ${modLabel('Ctrl+Enter')} sends now, Esc stops`) : codex ? (isPhone ? 'Message Codex…' : 'Message Codex… (Enter to send, paste or drop images)') : ody ? (isPhone ? 'Message Odysseus…' : 'Message Odysseus… (Enter to send, paste or drop images)') : local ? (isPhone ? 'Message the local model…' : 'Message the local model… (Enter to send, paste or drop images)') : general ? 'Message Claude…' : isPhone ? 'Message Claude…' : 'Message Claude… (Enter to send, / for commands, @ for files and agents, paste or drop images)'}
          onChange={(e) => {
            setDraft(chatId, e.target.value)
            setCaret(e.target.selectionStart)
          }}
          onKeyUp={(e) => setCaret(e.currentTarget.selectionStart)}
          onClick={(e) => setCaret(e.currentTarget.selectionStart)}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'))
            if (!files.length) return
            e.preventDefault()
            void addFiles(files)
          }}
          onKeyDown={(e) => {
            if (e.key === 'b' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && busy && !nonClaude) {
              e.preventDefault()
              void window.desktop.backgroundTasks(chatId)
              return
            }
            if (!pickerOpen && e.key === 'Escape' && busy) {
              e.preventDefault()
              void interrupt(chatId)
              return
            }
            if (pickerOpen) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const dir = e.key === 'ArrowDown' ? 1 : -1
                setHi((h) => (h + dir + listLen) % listLen)
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                if (slashOpen) setDismissed(true)
                else setMentionDismissed(true)
                return
              }
              if (mentionOpen && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
                const it = mentionItems[hi]
                if (it) {
                  e.preventDefault()
                  pickMention(it)
                  return
                }
              }
              if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                const c = matches[hi]
                // Enter on a fully typed command sends it; otherwise complete the name.
                if (e.key === 'Enter' && c && (slashQuery === c.name || (slashQuery != null && c.aliases?.includes(slashQuery)))) {
                  e.preventDefault()
                  submit()
                  return
                }
                if (c) {
                  e.preventDefault()
                  pick(c)
                  return
                }
              }
            }
            if (e.code === 'KeyM' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !pickerOpen && !general && !nonClaude) {
              e.preventDefault()
              togglePlan()
              return
            }
            if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
              const cur = histIdx.current
              const navigating = cur >= 0 && cur < history.length && draft === history[cur]
              if (!navigating) histIdx.current = -1
              if (e.key === 'ArrowUp' && history.length && (navigating || draft === '')) {
                e.preventDefault()
                recall(navigating ? Math.max(cur - 1, 0) : history.length - 1)
                return
              }
              if (e.key === 'ArrowDown' && navigating) {
                e.preventDefault()
                recall(cur + 1 < history.length ? cur + 1 : -1)
                return
              }
            }
            // On the phone Enter is a newline (no Shift on the on-screen keyboard); the send button sends.
            if (e.key === 'Enter' && !e.shiftKey && !isPhone) {
              e.preventDefault()
              submit(e.ctrlKey || e.metaKey)
            }
          }}
          rows={1}
        />
        <div className="composer-bar">
          {!isPhone && (
          <Dropdown
            placement="up"
            title="Model"
            value={currentModel}
            labelOverride={
              ody
                ? models.some((m) => m.value === currentModel)
                  ? undefined
                  : currentModel !== 'default'
                    ? modelLabel(currentModel)
                    : chat.model && chat.model !== 'odysseus'
                      ? modelLabel(chat.model)
                      : 'Odysseus model'
                : local
                ? currentModel !== 'default'
                  ? currentModel
                  : (chat.model ?? 'Local model')
                : currentModel === 'default' && chat.model
                ? (codex ? models.find((m) => m.value === chat.model)?.displayName : undefined) ?? modelLabel(chat.model)
                : currentModel !== 'default' && !models.some((m) => m.value === currentModel)
                  ? modelLabel(currentModel) // raw id (e.g. an attached chat's model) with no matching option
                  : undefined
            }
            options={(() => {
              const own = local ? 'Local' : codex ? 'GPT · Codex' : ody ? 'Odysseus' : 'Claude'
              const sec = (name: string): { section?: string } => (crossEngine || crossLocal || crossOdy ? { section: name } : {})
              const claudeModels = Object.values(useStore.getState().chats).find((c) => isClaude(c.engine) && c.models.length)?.models ?? FALLBACK_MODELS
              return [
                ...(local || ody || hideOwnClaude ? [] : models.some((m) => m.value === 'default') ? [] : [{ value: 'default', label: 'Default', ...sec(own) }]),
                ...(hideOwnClaude ? [] : local || ody ? models : latestModels(models)).map((m) => ({ value: m.value, label: m.displayName, description: m.description, ...sec(own) })),
                ...(crossLocal && local && claudeOk
                  ? latestModels(claudeModels)
                      .filter((m) => m.value !== 'default')
                      .map((m) => ({ value: `x:${m.value}`, label: m.displayName, description: m.description, section: 'Claude' }))
                  : []),
                ...(crossLocal && !local ? localModels.map((m) => ({ value: `l:${m.value}`, label: m.displayName, description: m.description, section: 'Local' })) : []),
                ...(crossEngine
                  ? latestModels(otherModels)
                      .filter((m) => m.value !== 'default')
                      .map((m) => ({ value: `x:${m.value}`, label: m.displayName, description: m.description, section: codex ? 'Claude' : 'GPT · Codex' }))
                  : []),
                ...(crossOdy && ody
                  ? latestModels(claudeModels)
                      .filter((m) => m.value !== 'default')
                      .map((m) => ({ value: `x:${m.value}`, label: m.displayName, description: m.description, section: 'Claude' }))
                  : []),
                ...(crossOdy && !ody ? odyModels.map((m) => ({ value: `o:${m.value}`, label: m.displayName, description: m.description, section: 'Odysseus' })) : []),
              ]
            })()}
            onChange={(v) => void pickModel(v)}
          />
          )}
          {!isPhone && showEffort && (
            <Dropdown
              placement="up"
              title="Effort"
              value={currentEffort}
              labelOverride={
                currentEffort === 'default'
                  ? (chat.effort ?? metaEffort)
                    ? `${effortName(chat.effort ?? metaEffort)} effort`
                    : 'Default effort'
                  : `${effortName(currentEffort)} effort`
              }
              options={[
                { value: 'default', label: 'Default', description: "The model's default effort" },
                ...effortLevels.map((e) => ({ value: e.value, label: e.label })),
              ]}
              onChange={(v) => void setEffort(chatId, v)}
            />
          )}
          {!isPhone && !general && codex && (
            <Dropdown
              placement="up"
              title="Permission mode"
              value={chat.codexMode ?? 'full-access'}
              options={CODEX_MODES.map((m) => ({ value: m.value, label: m.label, description: m.hint }))}
              onChange={(v) => void setMode(chatId, v as CodexMode)}
            />
          )}
          {!isPhone && !general && ody && (
            <Dropdown
              placement="up"
              title="Permission mode"
              value={chat.odysseusMode ?? 'auto'}
              options={ODYSSEUS_MODES.map((m) => ({ value: m.value, label: m.label, description: m.hint }))}
              onChange={(v) => void setMode(chatId, v as OdysseusMode)}
            />
          )}
          {!isPhone && !general && !codex && !ody && (
            <Dropdown
              placement="up"
              title="Permission mode"
              value={currentMode}
              options={PERMISSION_MODES.map((m) => ({ value: m.value, label: m.label, description: m.hint }))}
              onChange={(v) => void setMode(chatId, v as PermissionMode)}
            />
          )}
          <div className="grow" />
          <div className="composer-actions">
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              void addFiles([...(e.target.files ?? [])])
              e.target.value = ''
            }}
          />
          <input
            ref={cameraInput}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            onChange={(e) => {
              void addFiles([...(e.target.files ?? [])])
              e.target.value = ''
            }}
          />
          {!isPhone && !nonClaude && (
          <button
            className={`icon-btn${keepWarm ? ' on warm' : ''}${cold ? ' cold' : ''}`}
            disabled={!chat?.sessionId}
            title={
              cold
                ? 'Prompt cache is cold' + (keepWarm ? ' (keep warm is on; click to stop)' : '')
                : keepWarm
                  ? 'Keeping the prompt cache warm (click to stop)'
                  : 'Keep the prompt cache warm while idle'
            }
            onClick={() => chat?.sessionId && setKeepWarm(chat.sessionId, !keepWarm)}
          >
            {cold ? <Snowflake size={16} /> : <Flame size={16} />}
          </button>
          )}
          {!general && !isPhone && !nonClaude && (
            <button
              className={`icon-btn remote-btn${remoteWanted ? ' on' : ''}${remote?.state === 'on' ? ' connected' : ''}${remote?.state === 'error' ? ' error' : ''}${remote?.state === 'connecting' ? ' connecting' : ''}`}
              disabled={!chat?.sessionId}
              title={
                remote?.state === 'error'
                  ? `Remote Control error: ${remote.error ?? 'unknown'} (click to switch off)`
                  : remote?.state === 'connecting'
                    ? 'Remote Control: connecting…'
                    : remote?.state === 'on'
                      ? `Remote Control on – open claude.ai/code or the Claude app${remote.url ? `\n${remote.url}` : ''}\n(click to switch off)`
                      : remoteWanted
                        ? 'Remote Control is on; it connects when the chat is running (click to switch off)'
                        : 'Remote Control: continue this chat from claude.ai/code or the Claude mobile app'
              }
              onClick={() => chat?.sessionId && setRemote(chat.sessionId, !remoteWanted)}
            >
              <Smartphone size={16} />
            </button>
          )}
          {isPhone && (
            <button className="icon-btn" title="Take a photo" onClick={() => cameraInput.current?.click()}>
              <Camera size={16} />
            </button>
          )}
          <button className="icon-btn" title="Attach images (or paste / drop them)" onClick={() => fileInput.current?.click()}>
            <ImagePlus size={16} />
          </button>
          {!general && (
            <button className="icon-btn" title={`Clear the conversation (/clear, ${modLabel('Ctrl+L')} / ${modLabel('Alt+Delete')})`} onClick={() => void clearChat(chatId)}>
              <Eraser size={16} />
            </button>
          )}
          {!isPhone && !nonClaude && !!chat.sessionId && draft.trim().length > 0 && chat.attachments.length === 0 && !draft.trim().startsWith('/') && (
            <ScheduleButton onPick={(when) => schedule(chatId, draft.trim(), when)} />
          )}
          {busy && hasContent && (
            <button className="send queue-btn" title={`Queue message (Enter; ${modLabel('Ctrl+Enter')} sends now)`} onClick={() => submit()}>
              <Clock size={15} />
            </button>
          )}
          {busy ? (
            <button className="send stop" title="Stop" onClick={() => void interrupt(chatId)}>
              <Square size={14} />
            </button>
          ) : (
            <>
              {lastUser && !lastUser.text.startsWith('/') && (
                <button className="send resend-btn" title="Resend last message" onClick={resend}>
                  <Repeat size={15} />
                </button>
              )}
              <button className="send" title="Send" disabled={!canSend} onClick={() => submit()}>
                <ArrowUp size={16} />
              </button>
            </>
          )}
          </div>
        </div>
      </div>
      {coldConfirm && (
        <ColdCacheConfirm
          coldFor={Date.now() - coldAt}
          tokens={ctxTokens}
          onCancel={() => {
            setColdConfirm(false)
            setResendPayload(null)
            ta.current?.focus()
          }}
          onConfirm={() => {
            setColdConfirm(false)
            doSend()
            setResendPayload(null)
            ta.current?.focus()
          }}
          onClearSend={() => {
            setColdConfirm(false)
            void clearAndSend()
            setResendPayload(null)
            ta.current?.focus()
          }}
        />
      )}
    </div>
  )
}
