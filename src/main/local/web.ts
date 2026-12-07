// Web tools for local chats (docs/local.md): DuckDuckGo HTML search (no key) and a readable-text page fetch.
// Hand-written parsing, no dependencies, no electron imports. Neither function throws.

const UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0'

export interface SearchHit {
  title: string
  url: string
  snippet: string
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', middot: '·', bull: '•', laquo: '«', raquo: '»', euro: '€', times: '×' }

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      try {
        return Number.isFinite(n) ? String.fromCodePoint(n) : m
      } catch {
        return m
      }
    }
    return NAMED[e.toLowerCase()] ?? m
  })
}

const stripTags = (s: string): string => decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()

function resolveHref(href: string): string {
  let h = decodeEntities(href)
  if (h.startsWith('//')) h = `https:${h}`
  try {
    const u = new URL(h)
    if (/(^|\.)duckduckgo\.com$/.test(u.hostname) && u.pathname.startsWith('/l/')) {
      const t = u.searchParams.get('uddg')
      if (t) return t
    }
  } catch {
    /* keep as is */
  }
  return h
}

/** Parses the result page of html.duckduckgo.com/html. Exported for tests. */
export function parseDuckDuckGo(html: string, max: number): SearchHit[] {
  const out: SearchHit[] = []
  // Each result is a block starting at its title anchor; the snippet anchor follows it.
  const re = /<a\s+[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*>/gi
  const starts: { index: number; tag: string }[] = []
  for (let m: RegExpExecArray | null; (m = re.exec(html)); ) starts.push({ index: m.index, tag: m[0] })
  for (let i = 0; i < starts.length && out.length < max; i++) {
    const block = html.slice(starts[i].index, i + 1 < starts.length ? starts[i + 1].index : html.length)
    const href = /href="([^"]*)"/i.exec(starts[i].tag)?.[1]
    if (!href) continue
    if (href.includes('duckduckgo.com/y.js') || /result--ad/.test(html.slice(Math.max(0, starts[i].index - 400), starts[i].index))) continue
    const title = stripTags(/<a[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1] ?? '')
    const snip = /<a\s+[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1] ?? ''
    const url = resolveHref(href)
    if (!title || !/^https?:\/\//i.test(url)) continue
    out.push({ title, url, snippet: stripTags(snip) })
  }
  return out
}

async function searchRaw(query: string, max: number): Promise<SearchHit[]> {
  const res = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', 'accept-language': 'en-US,en;q=0.8' },
    body: new URLSearchParams({ q: query }).toString(),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`DuckDuckGo answered HTTP ${res.status}`)
  return parseDuckDuckGo(await res.text(), max)
}

/** DuckDuckGo HTML search; never throws (any failure = no results; the tool wrapper below reports the reason). */
export async function webSearch(query: string, max = 8): Promise<SearchHit[]> {
  return searchRaw(query, max).catch(() => [])
}

export interface ToolText {
  text: string
  isError: boolean
}

/** The text of a WebSearch tool_result in the format Claude Code uses (the renderer parses its `Links:` array). */
export async function webSearchTool(query: string, max = 8, signal?: AbortSignal): Promise<ToolText> {
  const q = query.trim()
  if (!q) return { text: 'web_search needs a non-empty "query".', isError: true }
  try {
    const hits = await Promise.race([
      searchRaw(q, max),
      new Promise<never>((_, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true })),
    ])
    if (!hits.length) return { text: `No web results found for "${q}". Try different keywords.`, isError: false }
    const links = JSON.stringify(hits.map((h) => ({ title: h.title, url: h.url })))
    const snippets = hits.map((h, i) => `${i + 1}. ${h.title}\n${h.url}\n${h.snippet}`).join('\n\n')
    return { text: `Web search results for query: "${q}"\n\nLinks: ${links}\n\n${snippets}`, isError: false }
  } catch (e) {
    return { text: `Web search failed: ${e instanceof Error ? e.message : String(e)}`, isError: true }
  }
}

const DROP_BLOCKS = ['script', 'style', 'noscript', 'svg', 'head', 'nav', 'footer', 'template', 'iframe']
const BLOCK_TAGS = 'address|article|aside|blockquote|br|dd|details|div|dl|dt|fieldset|figcaption|figure|form|h[1-6]|header|hr|li|main|ol|p|pre|section|summary|table|tr|ul|td|th'

/** Readable text of an HTML page (exported for tests). */
export function htmlToText(html: string): { title: string; text: string } {
  const title = stripTags(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
  let s = html.replace(/<!--[\s\S]*?-->/g, '')
  for (const t of DROP_BLOCKS) s = s.replace(new RegExp(`<${t}\\b[^>]*>[\\s\\S]*?<\\/${t}\\s*>`, 'gi'), ' ')
  s = s.replace(new RegExp(`<\\/?(?:${BLOCK_TAGS})\\b[^>]*>`, 'gi'), '\n').replace(/<[^>]*>/g, '')
  s = decodeEntities(s)
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, text: s }
}

const MAX_BYTES = 5 * 1024 * 1024
const MAX_CHARS = 30_000

/** Fetches a page and returns it as readable text with a header line (final URL, title). Never throws. */
export async function webFetch(url: string, signal?: AbortSignal): Promise<ToolText> {
  let u: URL
  try {
    u = new URL(url.trim())
  } catch {
    return { text: `Not a valid URL: ${url}`, isError: true }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { text: 'Only http and https URLs can be fetched.', isError: true }
  try {
    const timeout = AbortSignal.timeout(20_000)
    const res = await fetch(u, { redirect: 'follow', headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5', 'accept-language': 'en-US,en;q=0.8' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    if (!res.ok) return { text: `Fetching ${res.url || u.href} failed: HTTP ${res.status}`, isError: true }
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    const isHtml = type === 'text/html' || type === 'application/xhtml+xml' || type === ''
    const isText = isHtml || type.startsWith('text/') || /json|xml|javascript|yaml|csv/.test(type)
    if (!isText) {
      void res.body?.cancel().catch(() => undefined)
      return { text: `${res.url || u.href} is ${type || 'binary'} content, which cannot be shown as text.`, isError: true }
    }
    // Read up to the byte cap.
    const reader = res.body?.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    let capped = false
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.length
        chunks.push(value)
        if (total > MAX_BYTES) {
          capped = true
          void reader.cancel().catch(() => undefined)
          break
        }
      }
    }
    const raw = new TextDecoder().decode(Buffer.concat(chunks))
    let head = `URL: ${res.url || u.href}`
    let body: string
    if (isHtml || /^\s*<(!doctype|html)/i.test(raw)) {
      const t = htmlToText(raw)
      if (t.title) head += `\nTitle: ${t.title}`
      body = t.text
    } else body = raw.trim()
    if (body.length > MAX_CHARS) body = `${body.slice(0, MAX_CHARS)}\n\n[truncated: page continues]`
    else if (capped) body += '\n\n[truncated: page larger than 5 MB]'
    return { text: `${head}\n\n${body || '(no readable text)'}`, isError: false }
  } catch (e) {
    const msg = e instanceof Error ? (e.name === 'TimeoutError' ? 'timed out after 20 s' : e.message) : String(e)
    return { text: `Fetching ${u.href} failed: ${msg}`, isError: true }
  }
}
