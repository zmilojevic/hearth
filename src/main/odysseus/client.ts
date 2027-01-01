// HTTP client of the Odysseus server (docs/odysseus.md): login cookie (memory only), status and session calls.
// No electron imports (bundled by scripts/odysseus-smoke.mjs). Never log or return credentials or the cookie.
import { readFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import type { OdysseusStatus } from '../../shared/types'

export const odysseusUrl = (): string => (process.env.CCD_ODYSSEUS_URL || 'http://127.0.0.1:7011').replace(/\/+$/, '')

const LOGIN_RETRY_MS = 60_000
const CACHE_MS = 15_000

export class OdysseusError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

let cookie: { url: string; value: string } | undefined
let loggingIn: Promise<string> | undefined
let rejected: { url: string; at: number; message: string } | undefined

function password(): string {
  if (process.env.CCD_ODYSSEUS_PASSWORD) return process.env.CCD_ODYSSEUS_PASSWORD
  try {
    return readFileSync(join(homedir(), '.config', 'odysseus', 'admin-password'), 'utf8').trim()
  } catch {
    return ''
  }
}

async function login(url: string): Promise<string> {
  if (rejected && rejected.url === url && Date.now() - rejected.at < LOGIN_RETRY_MS) throw new OdysseusError(rejected.message, 401)
  const pw = password()
  if (!pw) throw new OdysseusError('Odysseus login: no password (set CCD_ODYSSEUS_PASSWORD or ~/.config/odysseus/admin-password).', 401)
  const res = await fetch(`${url}/api/auth/login`, {
    method: 'POST',
    headers: { origin: url, 'content-type': 'application/json' },
    body: JSON.stringify({ username: process.env.CCD_ODYSSEUS_USER || userInfo().username, password: pw }),
    signal: AbortSignal.timeout(8000),
  })
  const value = res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('odysseus_session='))
  if (!res.ok || !value) {
    const message = `Odysseus rejected the login (HTTP ${res.status}). Check CCD_ODYSSEUS_USER and the password.`
    if (res.status === 401 || res.status === 403 || res.ok) rejected = { url, at: Date.now(), message }
    throw new OdysseusError(message, res.status)
  }
  rejected = undefined
  cookie = { url, value }
  return value
}

/** Shared: concurrent callers wait for one login. */
function session(url: string): Promise<string> {
  if (cookie?.url === url) return Promise.resolve(cookie.value)
  loggingIn ??= login(url).finally(() => {
    loggingIn = undefined
  })
  return loggingIn
}

/** Authenticated request; logs in again and retries once on 401. Returns the raw response. */
export async function odysseusFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = odysseusUrl()
  for (let attempt = 0; ; attempt++) {
    const value = await session(url)
    const res = await fetch(`${url}${path}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), origin: url, cookie: value } })
    if (res.status !== 401 || attempt > 0) return res
    if (cookie?.value === value) cookie = undefined
  }
}

/** Readable text of a non-200 answer (`{detail}` is a string, or {error, message}). */
export async function errorOf(res: Response): Promise<OdysseusError> {
  const body = await res.text().catch(() => '')
  let msg = body.slice(0, 300)
  try {
    const j = JSON.parse(body)
    const d = j?.detail ?? j?.error ?? j
    msg = typeof d === 'string' ? d : String(d?.message ?? d?.error ?? JSON.stringify(d).slice(0, 300))
  } catch {
    /* plain text */
  }
  return new OdysseusError(`Odysseus answered HTTP ${res.status}${msg ? `: ${msg}` : ''}`, res.status)
}

export async function odysseusJson<T = any>(path: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const res = await odysseusFetch(path, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout })
  if (!res.ok) throw await errorOf(res)
  return (await res.json()) as T
}

const isLoopback = (base: string): boolean => {
  try {
    return ['127.0.0.1', 'localhost', '[::1]', '0.0.0.0'].includes(new URL(base).hostname)
  } catch {
    return false
  }
}

/** Endpoint id -> base url of the last status (needed to switch a session's model). */
const bases = new Map<string, string>()
export const endpointBase = (id: string): string => bases.get(id) ?? ''

/** `<endpointId>/<model>`, split on the first slash. */
export function splitModel(id: string): { endpointId: string; model: string } {
  const i = id.indexOf('/')
  return i < 0 ? { endpointId: '', model: id } : { endpointId: id.slice(0, i), model: id.slice(i + 1) }
}

let cache: { at: number; url: string; status: OdysseusStatus } | undefined

/** Reachability and usable chat models. Never throws; successes are cached for 15 s. */
export async function odysseusStatus(force = false): Promise<OdysseusStatus> {
  const url = odysseusUrl()
  if (!force && cache && cache.url === url && Date.now() - cache.at < CACHE_MS) return cache.status
  try {
    const list = await odysseusJson('/api/model-endpoints', {}, 4000)
    const eps: any[] = (Array.isArray(list) ? list : (list?.endpoints ?? [])).filter(
      (e: any) => e && e.is_enabled !== false && (!e.model_type || e.model_type === 'llm') && Array.isArray(e.models) && e.models.length,
    )
    // The server's `online` flag is stale, so loopback endpoints are probed: any HTTP answer counts.
    const alive = await Promise.all(
      eps.map(async (e) => {
        const base = String(e.base_url ?? '').replace(/\/+$/, '')
        bases.set(String(e.id), base)
        if (!isLoopback(base)) return true
        try {
          await fetch(`${base}/models`, { signal: AbortSignal.timeout(1500) })
          return true
        } catch {
          return false
        }
      }),
    )
    const models = eps.flatMap((e, i) => (alive[i] ? (e.models as string[]).map((m) => ({ id: `${e.id}/${m}`, label: m, endpoint: String(e.name ?? e.id) })) : []))
    let defaultModel: string | undefined
    try {
      const d = await odysseusJson('/api/default-chat', {}, 4000)
      const id = `${d?.endpoint_id}/${d?.model}`
      if (models.some((m) => m.id === id)) defaultModel = id
    } catch {
      /* the default is a nicety */
    }
    const status: OdysseusStatus = { available: true, url, models, ...(defaultModel ? { defaultModel } : {}) }
    cache = { at: Date.now(), url, status }
    return status
  } catch (e) {
    const error = e instanceof OdysseusError && (e.status === 401 || e.status === 403) ? e.message : e instanceof OdysseusError ? `Odysseus at ${url}: ${e.message}` : `Odysseus isn't reachable at ${url}. Start it and try again.`
    return { available: false, url, error, models: [] }
  }
}

const enc = encodeURIComponent

export async function odysseusRenameRemote(id: string, name: string): Promise<void> {
  await odysseusJson(`/api/session/${enc(id)}`, { method: 'PATCH', body: new URLSearchParams({ name }) }, 5000).catch(() => {})
}

export async function odysseusDeleteRemote(id: string): Promise<void> {
  await odysseusJson(`/api/session/${enc(id)}`, { method: 'DELETE' }, 5000).catch(() => {})
}
