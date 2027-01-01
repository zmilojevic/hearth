// Requests that nobody answered for a while, for the Android app (GET /alerts in mobile.ts). Polled, so every way a
// request can go away (answered anywhere, interrupt, closed or crashed chat) is covered without event bookkeeping.
import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import { basename } from 'node:path'
import type { LiveChat, PermissionRequest, PhoneAlert } from '../shared/types'
import { clip120, permissionText } from '../shared/permissionText'

const DELAY_MS = Number(process.env.CCD_PHONE_ALERT_DELAY_MS) || 120_000
const TICK_MS = Math.min(5000, DELAY_MS)

type Pending = { summary: LiveChat; pending: PermissionRequest[] }

export class PhoneAlerts {
  private firstSeen = new Map<string, number>()
  private titles = new Map<string, string>()
  private sent = ''
  private busy = false

  constructor(
    private source: () => Pending[],
    /** False while nobody could receive alerts (server off, no paired device). */
    private wanted: () => boolean,
    private listener: (items: PhoneAlert[]) => void,
    private log: (s: string) => void,
  ) {
    setInterval(() => void this.tick(), TICK_MS).unref?.()
  }

  private async tick(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      const now = Date.now()
      const live = new Set<string>()
      const items: PhoneAlert[] = []
      for (const { summary, pending } of this.wanted() ? this.source() : []) {
        for (const req of pending) {
          const id = `${summary.chatId}:${req.requestId}`
          live.add(id)
          const at = this.firstSeen.get(id) ?? now
          this.firstSeen.set(id, at)
          if (now - at < DELAY_MS) continue
          let title = this.titles.get(id)
          if (title === undefined) this.titles.set(id, (title = await chatTitle(summary)))
          items.push({ id, chatId: summary.chatId, title, body: alertBody(req, summary), at })
        }
      }
      for (const id of this.firstSeen.keys()) {
        if (live.has(id)) continue
        this.firstSeen.delete(id)
        this.titles.delete(id)
      }
      const key = JSON.stringify(items.map((i) => i.id))
      if (key === (this.sent || '[]')) return
      this.sent = key
      this.listener(items)
    } catch (e) {
      this.log(`mobile: alerts failed: ${String(e)}`)
    } finally {
      this.busy = false
    }
  }
}

async function chatTitle(s: LiveChat): Promise<string> {
  const folder = basename(s.cwd) || 'Hearth'
  if ((s.engine && s.engine !== 'claude') || !s.sessionId) return folder
  try {
    const info = await getSessionInfo(s.sessionId, { dir: s.cwd })
    return info?.customTitle || info?.summary || folder
  } catch {
    return folder
  }
}

function alertBody(req: PermissionRequest, s: LiveChat): string {
  const who = s.engine === 'codex' ? 'Codex' : s.engine === 'odysseus' ? 'Odysseus' : 'Claude'
  if (req.toolName === 'ExitPlanMode') return `${who} has a plan for you to review`
  if (req.toolName === 'AskUserQuestion') {
    const q = (req.input as { questions?: { question?: unknown }[] }).questions?.[0]?.question
    if (typeof q === 'string' && q.trim()) return clip120(q)
  }
  return permissionText(req, who)
}
