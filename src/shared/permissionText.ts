// Wording of "a chat needs you" notifications (desktop notifications and phone alerts).
import type { PermissionRequest } from './types'

export function clip120(s: string): string {
  const t = s.replace(/[#*_`>]+/g, '').replace(/\s+/g, ' ').trim()
  return t.length > 120 ? t.slice(0, 117) + '…' : t
}

export function permissionText(req: PermissionRequest, who = 'Claude'): string {
  if (req.toolName === 'AskUserQuestion') return `${who} has a question`
  const i = req.input as Record<string, unknown>
  if (req.toolName === 'Bash' && typeof i.command === 'string') return clip120(`${who} wants to run ${i.command.split('\n')[0]}`)
  const target = i.file_path ?? i.url ?? i.pattern
  return clip120(`${who} wants to use ${req.toolName}${typeof target === 'string' ? ` on ${target}` : ''}`)
}
