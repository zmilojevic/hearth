// Tool-related mapping between Odysseus and Hearth's ToolCards (docs/odysseus.md).
import { join } from 'node:path'

type Json = Record<string, unknown>

/**
 * Tools withheld from every turn. The server keeps only the FIRST 64 names of `disabled_tools`, so the order matters:
 * anything that sends, changes or runs outside the project comes first. Left enabled on purpose: apply_patch, bash,
 * edit_file, get_workspace, glob, grep, ls, manage_bg_jobs, python, read_file, todowrite, web_fetch, web_search,
 * write_file. Read-only leftovers that don't fit are listed in docs/odysseus.md.
 */
export const DISABLED_TOOLS: readonly string[] = [
  // Runs on the host, or drives a browser.
  'host_shell', 'private_browser',
  // Email that sends, deletes, marks or stores.
  'send_email', 'reply_to_email', 'bulk_email', 'delete_email', 'archive_email', 'mark_email_read', 'manage_email_state',
  'unsubscribe_email', 'block_sender', 'draft_email', 'draft_email_reply', 'ai_draft_email_reply', 'download_attachment',
  // Calendar, contacts, notes, documents.
  'manage_calendar', 'manage_contact', 'manage_notes', 'manage_documents', 'create_document', 'edit_document',
  'update_document', 'suggest_document',
  // Settings, credentials, automation, sessions, memory.
  'app_api', 'api_call', 'manage_settings', 'manage_endpoints', 'manage_tokens', 'manage_webhooks', 'manage_mcp',
  'manage_tasks', 'manage_session', 'create_session', 'manage_skills', 'manage_memory',
  // Models.
  'download_model', 'serve_model', 'serve_preset', 'stop_served_model', 'cancel_download',
  // Other agents and UI.
  'send_to_session', 'chat_with_model', 'pipeline', 'ask_teacher', 'trigger_research', 'manage_research', 'ui_control',
  'ask_user', 'update_plan',
  // Images and the editor.
  'generate_image', 'edit_image', 'ai_edit_image', 'generate_video', 'plan_edit', 'run_editor_command',
  'get_editor_screenshot',
  // Reads of personal data.
  'read_email', 'list_emails', 'search_emails', 'list_email_accounts', 'scan_email_unsubscribes', 'scan_spam',
  'search_chats', 'resolve_contact',
]

/** The shell sandbox mounts the project at /workspace; file tools' path arguments are rewritten to the real folder. */
function realPath(p: unknown, cwd: string): unknown {
  if (typeof p !== 'string') return p
  if (p === '/workspace') return cwd
  return p.startsWith('/workspace/') ? join(cwd, p.slice('/workspace/'.length)) : p
}

/** The `command` field of a tool event: a JSON string of the arguments. */
export function parseArgs(command: unknown): Json {
  if (typeof command !== 'string') return command && typeof command === 'object' ? (command as Json) : {}
  try {
    const j = JSON.parse(command)
    if (j && typeof j === 'object' && !Array.isArray(j)) return j as Json
  } catch {
    /* not JSON */
  }
  return { command }
}

const NAMES: Record<string, string> = {
  bash: 'Bash', read_file: 'Read', write_file: 'Write', edit_file: 'Edit', glob: 'Glob', grep: 'Grep', web_search: 'WebSearch', web_fetch: 'WebFetch',
}
const FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'glob', 'grep', 'ls'])

/** Odysseus tool + arguments -> the tool_use name and input the ToolCards know. */
export function mapTool(tool: string, args: Json, cwd: string): { name: string; input: Json } {
  const a: Json = { ...args }
  if (FILE_TOOLS.has(tool) && a.path !== undefined) a.path = realPath(a.path, cwd)
  if (tool === 'read_file' || tool === 'write_file' || tool === 'edit_file') {
    const { path, ...rest } = a
    return { name: NAMES[tool], input: path === undefined ? rest : { file_path: path, ...rest } }
  }
  if (tool === 'web_search') return { name: 'WebSearch', input: { ...a, query: a.query ?? a.command } }
  if (tool === 'todowrite' && Array.isArray(a.todos)) return { name: 'TodoWrite', input: a }
  return { name: NAMES[tool] ?? tool, input: a }
}

/** Failed commands report a JSON blob; keep stdout/stderr/error and drop the containment description. */
export function readableOutput(output: unknown): string {
  let o: any = output
  if (typeof o === 'string') {
    if (!o.startsWith('{')) return o
    try {
      o = JSON.parse(o)
    } catch {
      return String(output)
    }
    if (!o || typeof o !== 'object' || !('exit_code' in o || 'containment' in o)) return String(output)
  }
  if (o === null || o === undefined) return ''
  if (typeof o !== 'object') return String(o)
  const parts = [o.stdout, o.stderr, o.output, o.error].filter((p) => typeof p === 'string' && p.trim())
  if (parts.length) return parts.join('\n')
  const { containment: _containment, ...rest } = o
  return JSON.stringify(rest)
}
