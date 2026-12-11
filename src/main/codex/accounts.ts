import { app } from 'electron'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { AccountInfo, AccountsState, PlanUsage } from '../../shared/types'
import { link, writeAtomic } from '../accounts'
import { CodexServer } from './appServer'
import { CodexAccountService } from './account'

/**
 * Multiple Codex logins (docs/codex.md "Multiple accounts"). Codex keeps its login in `$CODEX_HOME/auth.json`, so an extra account is a
 * CODEX_HOME of its own (`<userData>/codex-homes/<id>`) holding only its login; config, sessions, locks etc. are symlinks to the base
 * dir and the sqlite state is shared through CODEX_SQLITE_HOME. The `default` account is today's behaviour: shared daemon, no env override.
 */

export const DEFAULT_CODEX_ACCOUNT = 'default'

/** Entries of the base CODEX_HOME shared with every extra account. Never auth.json or caches. */
const SHARED_ENTRIES = [
  'config.toml',
  'AGENTS.md',
  'sessions',
  'archived_sessions',
  'thread-writer-locks',
  'session_index.jsonl',
  'history.jsonl',
  'skills',
  'plugins',
  'prompts',
  'rules',
  'memories',
  'shell_snapshots',
]

export const codexBaseDir = (): string => process.env.CODEX_HOME || join(homedir(), '.codex')
const homesRoot = (): string => join(app.getPath('userData'), 'codex-homes')
const storeFile = (): string => join(app.getPath('userData'), 'codex-accounts.json')

let state: AccountsState | null = null
const listeners = new Set<() => void>()

function pickInfo(a: Partial<AccountInfo>): Omit<AccountInfo, 'id'> {
  const o: Omit<AccountInfo, 'id'> = {}
  for (const k of ['label', 'email', 'plan'] as const) if (typeof a[k] === 'string' && a[k]) o[k] = a[k]
  return o
}

function load(): AccountsState {
  if (state) return state
  let raw: Partial<AccountsState> = {}
  try {
    raw = JSON.parse(readFileSync(storeFile(), 'utf8'))
  } catch {
    /* first run or unreadable: only the default account */
  }
  const accounts: AccountInfo[] = [{ id: DEFAULT_CODEX_ACCOUNT }]
  for (const a of Array.isArray(raw.accounts) ? raw.accounts : []) {
    if (!a || typeof a.id !== 'string') continue
    if (a.id === DEFAULT_CODEX_ACCOUNT) Object.assign(accounts[0], pickInfo(a))
    else if (/^cx-[0-9a-f]{8}$/.test(a.id)) accounts.push({ id: a.id, ...pickInfo(a) })
  }
  const active = typeof raw.active === 'string' && accounts.some((a) => a.id === raw.active) ? raw.active : DEFAULT_CODEX_ACCOUNT
  state = { active, accounts }
  return state
}

function save(): void {
  try {
    writeAtomic(storeFile(), JSON.stringify(load(), null, 2))
  } catch {
    /* never throws */
  }
  for (const l of listeners) l()
}

/** Called after every change of the account list / active account / account info. */
export function onCodexAccountsChanged(cb: () => void): void {
  listeners.add(cb)
}

export function listCodexAccounts(): AccountsState {
  const s = load()
  return { active: s.active, accounts: s.accounts.map((a) => ({ ...a })) }
}

export function activeCodexAccount(): string {
  return load().active
}

/** The id when it names a known account, else the active one. */
export function resolveCodexAccount(id?: string): string {
  const s = load()
  return id && s.accounts.some((a) => a.id === id) ? id : s.active
}

export function codexHomeDir(id: string): string {
  return id === DEFAULT_CODEX_ACCOUNT ? codexBaseDir() : join(homesRoot(), id)
}

/** Creates the account's CODEX_HOME and the links into the base dir that are still missing; never throws. */
export function ensureCodexAccountDir(id: string): void {
  if (id === DEFAULT_CODEX_ACCOUNT) return
  try {
    const dir = codexHomeDir(id)
    const base = codexBaseDir()
    mkdirSync(dir, { recursive: true })
    for (const d of ['sessions', 'thread-writer-locks']) {
      try {
        mkdirSync(join(base, d), { recursive: true })
      } catch {
        /* base not writable */
      }
    }
    for (const name of SHARED_ENTRIES) if (existsSync(join(base, name))) link(join(base, name), join(dir, name))
  } catch {
    /* never throws */
  }
}

/** Env for a Codex process of this account; undefined for the default account (no override at all). */
export function codexAccountEnv(id: string): NodeJS.ProcessEnv | undefined {
  if (id === DEFAULT_CODEX_ACCOUNT) return undefined
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('ELECTRON_') || k.startsWith('CCD_')) delete env[k]
  env.CODEX_HOME = codexHomeDir(id)
  if (!env.CODEX_SQLITE_HOME) env.CODEX_SQLITE_HOME = codexBaseDir()
  return env
}

export function setActiveCodexAccount(id: string): void {
  const s = load()
  if (!s.accounts.some((a) => a.id === id)) return
  if (s.active !== id) {
    ensureCodexAccountDir(id)
    s.active = id
  }
  save()
}

/** Creates an extra account (dir and links) and returns its id. */
export function addCodexAccount(): string {
  const s = load()
  let id = ''
  do id = `cx-${randomBytes(4).toString('hex')}`
  while (s.accounts.some((a) => a.id === id))
  ensureCodexAccountDir(id)
  s.accounts.push({ id })
  save()
  return id
}

/** Removes an extra account and its dir (only a dir directly under codex-homes; links are not followed). */
export async function removeCodexAccount(id: string): Promise<void> {
  const s = load()
  if (id === DEFAULT_CODEX_ACCOUNT || !s.accounts.some((a) => a.id === id)) return
  s.accounts = s.accounts.filter((a) => a.id !== id)
  if (s.active === id) s.active = DEFAULT_CODEX_ACCOUNT
  save()
  try {
    const dir = resolve(codexHomeDir(id))
    if (dirname(dir) === resolve(homesRoot()) && lstatSync(dir).isDirectory()) await rm(dir, { recursive: true, force: true })
  } catch {
    /* already gone */
  }
}

/** Stores what `account/read` reported; only changed fields trigger a push. */
export function updateCodexAccountInfo(id: string, info: { email?: string; plan?: string }): void {
  const a = load().accounts.find((x) => x.id === id)
  if (!a) return
  let changed = false
  for (const k of ['email', 'plan'] as const) {
    const v = info[k]
    if (v && a[k] !== v) {
      a[k] = v
      changed = true
    }
  }
  if (changed) save()
}

/** One CodexServer + CodexAccountService per account, created lazily. Default = the shared daemon; extras = private stdio app-servers. */
export class CodexPool {
  private entries = new Map<string, { server: CodexServer; service: CodexAccountService }>()

  constructor(
    private log: (s: string) => void,
    private version: string,
    /** Cache update of any account's usage (live `account/rateLimits/updated` or a fetch). */
    private onUsage: (id: string, u: PlanUsage) => void,
  ) {}

  private entry(id: string): { server: CodexServer; service: CodexAccountService } {
    let e = this.entries.get(id)
    if (!e) {
      if (id !== DEFAULT_CODEX_ACCOUNT) ensureCodexAccountDir(id)
      const server =
        id === DEFAULT_CODEX_ACCOUNT
          ? new CodexServer(this.log, this.version)
          : new CodexServer(this.log, this.version, { env: codexAccountEnv(id), privateOnly: true })
      e = { server, service: new CodexAccountService(server, this.log, (u) => this.onUsage(id, u)) }
      this.entries.set(id, e)
    }
    return e
  }

  /** The id when known, else the active account. */
  resolve(id?: string): string {
    return resolveCodexAccount(id)
  }

  server(id?: string): CodexServer {
    return this.entry(resolveCodexAccount(id)).server
  }

  service(id?: string): CodexAccountService {
    return this.entry(resolveCodexAccount(id)).service
  }

  /** Servers created so far (never creates new entries). */
  started(): CodexServer[] {
    return [...this.entries.values()].map((e) => e.server)
  }

  /** The default account's server: sessions listing, messages, rename, delete and unarchive use it (state is shared). */
  get shared(): CodexServer {
    return this.entry(DEFAULT_CODEX_ACCOUNT).server
  }

  stop(id: string): void {
    const e = this.entries.get(id)
    if (!e) return
    e.server.stop()
    this.entries.delete(id)
  }

  stopAll(): void {
    for (const e of this.entries.values()) e.server.stop()
  }
}
