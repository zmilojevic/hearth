// Smoke test of the local engine (src/main/local): bundles the real runner with vite (no electron needed; the session
// directory is a temp dir), then (a) runs a DuckDuckGo search, (b) fetches kernel.org, (c) runs one LocalRunner turn on
// LM Studio that has to use web search. The model loads just-in-time (can take minutes). Afterwards unload it:
//   ~/.lmstudio/bin/lms unload --all
//   node scripts/local-smoke.mjs [model]        (default model qwen3.6-35b-a3b; CCD_LOCAL_URL overrides the server)
import { build } from 'vite'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const out = mkdtempSync(join(tmpdir(), 'local-smoke-bundle-'))
const data = mkdtempSync(join(tmpdir(), 'local-smoke-data-'))
const model = process.argv[2] || 'qwen3.6-35b-a3b'

try {
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    ssr: { noExternal: true },
    build: { ssr: join(root, 'src/main/local/smokeEntry.ts'), outDir: out, emptyOutDir: true, minify: false, target: 'node22' },
  })
  const { LocalRunner, localStatus, webSearch, webFetch, setLocalDir, localMessages } = await import(pathToFileURL(join(out, 'smokeEntry.js')).href)
  setLocalDir(() => data)
  const log = (s) => process.stderr.write(`[log] ${s}\n`)

  const hits = await webSearch('latest linux kernel version')
  console.log(`webSearch: ${hits.length} results`)
  for (const h of hits.slice(0, 3)) console.log(`  - ${h.title}\n    ${h.url}\n    ${h.snippet.slice(0, 120)}`)
  if (!hits.length) throw new Error('web search returned nothing')

  const page = await webFetch('https://www.kernel.org/')
  console.log(`\nwebFetch isError=${page.isError}:\n${page.text.slice(0, 300)}\n`)
  if (page.isError) throw new Error('web fetch failed')

  const st = await localStatus(true)
  console.log(`local status: available=${st.available} url=${st.url} models=${st.models.map((m) => `${m.id}${m.loaded ? '*' : ''}${m.vision ? '(v)' : ''}`).join(', ')}`)
  if (!st.available) throw new Error('LM Studio is not reachable')

  const events = []
  let finish
  const done = new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('turn timed out after 10 min')), 600_000)
    finish = (r) => (clearTimeout(t), res(r))
  })
  const emit = (channel, payload) => {
    const m = payload?.message
    if (channel === 'agent:event') {
      const label = `${m.type}${m.subtype ? '/' + m.subtype : ''}${m.event ? '/' + m.event.type : ''}`
      events.push(label)
      if (m.type === 'result') finish(m)
    } else if (channel === 'chat:exit') finish({ exit: payload.error })
    else if (channel !== 'sessions:changed') console.log(`emit ${channel} ${JSON.stringify(payload).slice(0, 200)}`)
  }
  const runner = new LocalRunner({ chatId: 'smoke', cwd: tmpdir(), permissionMode: 'default', engine: 'local', model }, emit, log, 1)
  runner.start()
  await new Promise((res, rej) => {
    const iv = setInterval(() => {
      if (runner.status === 'idle') (clearInterval(iv), res())
      if (runner.exited) (clearInterval(iv), rej(new Error('runner exited during start')))
    }, 50)
  })
  console.log(`session ${runner.sessionId} ready, model ${runner.lastModel}`)
  const t0 = Date.now()
  runner.send('Use web search: what is the latest stable Linux kernel version? One line.', 'smoke-uuid-1')
  const result = await done
  if (result.exit) throw new Error(`chat:exit ${result.exit}`)
  console.log(`turn took ${Math.round((Date.now() - t0) / 1000)} s`)

  const collapsed = []
  for (const e of events) {
    if (e.startsWith('stream_event/content_block_delta')) {
      if (collapsed.at(-1)?.[0] === e) collapsed.at(-1)[1]++
      else collapsed.push([e, 1])
    } else collapsed.push([e, 1])
  }
  console.log(`\nevents: ${collapsed.map(([e, n]) => (n > 1 ? `${e} x${n}` : e)).join(' > ')}`)
  const saved = localMessages(runner.sessionId)
  console.log(`saved transcript: ${saved.length} lines (${saved.map((l) => l.type).join(',')})`)
  for (const l of saved) for (const b of l.message?.content ?? []) {
    if (b.type === 'tool_use') console.log(`tool_use ${b.name} ${JSON.stringify(b.input)}`)
    if (b.type === 'tool_result') console.log(`tool_result is_error=${b.is_error} ${String(b.content).slice(0, 160).replace(/\n/g, ' ')}`)
  }
  console.log(`\nresult: subtype=${result.subtype} is_error=${result.is_error} usage=${JSON.stringify(result.usage)}`)
  console.log(`result text: ${JSON.stringify(result.result ?? result.errors)}`)
  if (result.is_error) throw new Error('turn failed')
  if (!saved.some((l) => l.message?.content?.some?.((b) => b.type === 'tool_use'))) console.log('NOTE: the model answered without calling a tool')
  await runner.close()
  console.log(`files in data dir: ${readdirSync(data).join(', ')}`)
  console.log('SMOKE OK')
} catch (e) {
  console.error('SMOKE FAILED:', e)
  process.exitCode = 1
} finally {
  rmSync(out, { recursive: true, force: true })
  rmSync(data, { recursive: true, force: true })
  setTimeout(() => process.exit(process.exitCode ?? 0), 200)
}
