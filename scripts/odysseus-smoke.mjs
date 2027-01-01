// Smoke test of the Odysseus engine (src/main/odysseus): bundles the real runner with vite (no electron needed) and runs
// it against the live server with a temp project folder and a temp data dir. Needs Odysseus at CCD_ODYSSEUS_URL
// (default http://127.0.0.1:7011) with a model online. Deletes the server sessions it created.
//   node scripts/odysseus-smoke.mjs [model label]      (default Ajax)
import { build } from 'vite'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'

const root = resolve(import.meta.dirname, '..')
const out = mkdtempSync(join(tmpdir(), 'ody-smoke-bundle-'))
const data = mkdtempSync(join(tmpdir(), 'ody-smoke-data-'))
const project = mkdtempSync(join(tmpdir(), 'ody-smoke-project-'))
const wanted = process.argv[2] || 'Ajax'
const remoteIds = new Set()
const runners = []
const failures = []
let lib

const assert = (cond, what) => {
  if (!cond) throw new Error(what)
  console.log(`  ok: ${what}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const procs = () => {
  try {
    return execFileSync('pgrep', ['-fx', 'sleep 47'], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

/** Starts a runner and waits until it is idle. */
async function open(opts) {
  const chat = { events: [], sent: [], requests: [], onRequest: () => ({ behavior: 'allow' }), waiters: [] }
  const emit = (channel, payload) => {
    chat.sent.push({ channel, payload })
    if (channel === 'agent:event') {
      chat.events.push(payload.message)
      if (payload.message.type === 'result') chat.waiters.shift()?.(payload.message)
    } else if (channel === 'chat:exit') chat.waiters.shift()?.({ type: 'exit', errors: [payload.error] })
    else if (channel === 'permission:request') {
      chat.requests.push(payload)
      setTimeout(() => {
        const answer = chat.onRequest(payload)
        if (answer) chat.runner.respond(payload.requestId, answer)
      }, 50)
    }
  }
  chat.runner = new lib.OdysseusRunner({ cwd: project, permissionMode: 'default', engine: 'odysseus', odysseusMode: 'auto', ...opts }, emit, (s) => process.stderr.write(`  [log] ${s}\n`), 1)
  runners.push(chat.runner)
  chat.runner.start()
  for (let i = 0; chat.runner.status !== 'idle'; i++) {
    if (chat.runner.exited) throw new Error(`runner exited: ${chat.sent.at(-1)?.payload?.error}`)
    if (i > 400) throw new Error('runner did not start')
    await sleep(25)
  }
  return chat
}

function turn(chat, content, timeoutMs = 120_000) {
  chat.events.length = 0
  chat.requests.length = 0
  const done = new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('turn timed out')), timeoutMs)
    chat.waiters.push((r) => (clearTimeout(t), res(r)))
  })
  chat.runner.send(content, crypto.randomUUID())
  return done
}

const blocks = (chat, type) => chat.events.filter((m) => m.type === 'assistant' || m.type === 'user').flatMap((m) => (Array.isArray(m.message.content) ? m.message.content : [])).filter((b) => b.type === type)
const answerText = (chat) => blocks(chat, 'text').map((b) => b.text).join('\n')
const remember = (chat) => {
  const id = lib.readOdysseus(chat.runner.sessionId)?.remoteId
  if (id) remoteIds.add(id)
  return id
}
const show = (chat, result) => {
  for (const b of blocks(chat, 'tool_use')) {
    const r = blocks(chat, 'tool_result').find((x) => x.tool_use_id === b.id)
    console.log(`  ${b.name} ${JSON.stringify(b.input).slice(0, 110)} -> ${r ? `${r.is_error ? 'ERROR ' : ''}${JSON.stringify(r.content).slice(0, 90)}` : '(no result)'}`)
  }
  console.log(`  text: ${JSON.stringify(answerText(chat)).slice(0, 400)}`)
  console.log(`  result: ${result.subtype} ${result.errors ? JSON.stringify(result.errors) : ''}`)
}

async function scenario(name, run, retry = false) {
  console.log(`\n== ${name}`)
  const t0 = Date.now()
  for (let attempt = 1; ; attempt++) {
    try {
      await run()
      break
    } catch (e) {
      if (retry && attempt === 1) {
        console.log(`  RETRY (model-dependent): ${e.message}`)
        continue
      }
      console.log(`  FAILED: ${e.message}`)
      failures.push(`${name}: ${e.message}`)
      break
    }
  }
  console.log(`  (${((Date.now() - t0) / 1000).toFixed(1)} s)`)
}

function redPng() {
  const chunk = (type, body) => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(body.length)
    const tail = Buffer.alloc(4)
    const td = Buffer.concat([Buffer.from(type), body])
    tail.writeUInt32BE(crc32(td))
    return Buffer.concat([head, td, tail])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(64, 0)
  ihdr.writeUInt32BE(64, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: 64 }, () => [255, 0, 0]).flat())])
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(Array(64).fill(row)))), chunk('IEND', Buffer.alloc(0))])
}

try {
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    ssr: { noExternal: true },
    build: { ssr: join(root, 'src/main/odysseus/smokeEntry.ts'), outDir: out, emptyOutDir: true, minify: false, target: 'node22' },
  })
  lib = await import(pathToFileURL(join(out, 'smokeEntry.js')).href)
  lib.setOdysseusDir(() => data)
  const t0 = Date.now()
  let model
  let main

  await scenario('1. status', async () => {
    const st = await lib.odysseusStatus(true)
    console.log(`  ${st.url} available=${st.available} default=${st.defaultModel} models=${st.models.map((m) => `${m.label}@${m.endpoint}`).join(', ')} ${st.error ?? ''}`)
    model = st.models.find((m) => m.label === wanted)?.id
    assert(st.available && model, `${wanted} is listed`)
  })
  if (!model) throw new Error('no model: nothing else can run')

  writeFileSync(join(project, 'calc.py'), 'def add(a, b):\n    return a - b\n')
  writeFileSync(join(project, 'test_calc.py'), 'from calc import add\nassert add(2, 3) == 5\nprint("ok")\n')

  await scenario('2. fix a failing test (auto)', async () => {
    writeFileSync(join(project, 'calc.py'), 'def add(a, b):\n    return a - b\n')
    main = await open({ chatId: crypto.randomUUID(), model })
    const result = await turn(main, 'Run test_calc.py, fix calc.py so it passes, then run it again.')
    remember(main)
    show(main, result)
    execFileSync('python3', ['test_calc.py'], { cwd: project, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })
    assert(true, 'test_calc.py passes now')
    const uses = blocks(main, 'tool_use')
    assert(uses.some((b) => b.name === 'Bash') && uses.some((b) => b.name === 'Edit' || b.name === 'Write' || b.name === 'apply_patch'), 'Bash and Edit-type cards')
    assert(uses.every((b) => blocks(main, 'tool_result').filter((r) => r.tool_use_id === b.id).length === 1), 'every card has exactly one result')
    assert(uses.every((b) => !String(b.input.file_path ?? '').startsWith('/workspace')), 'file paths point into the project folder')
    assert(!result.is_error, 'turn succeeded')
    const meta = lib.odysseusSessionMeta(main.runner.sessionId)
    assert(meta.contextTokens > 0 && meta.contextWindow > 0, `context usage saved (${meta.contextTokens}/${meta.contextWindow})`)
  }, true)

  await scenario('3. follow-up in a new runner with resume, and fork', async () => {
    await main.runner.close()
    const next = await open({ chatId: crypto.randomUUID(), resume: main.runner.sessionId, model })
    const result = await turn(next, 'Without using any tool: which file did you change in your previous turn? Answer with the file name.')
    remember(next)
    show(next, result)
    assert(!result.is_error && /calc\.py/.test(answerText(next)), 'remembers calc.py')
    assert(next.runner.sessionId === main.runner.sessionId, 'same session id')
    const fork = await open({ chatId: crypto.randomUUID(), sessionId: crypto.randomUUID(), resume: main.runner.sessionId, fork: true, model })
    const a = remember(next)
    const b = remember(fork)
    assert(a && b && a !== b, 'fork has its own server session')
    assert(lib.odysseusMessages(fork.runner.sessionId).length === lib.odysseusMessages(main.runner.sessionId).length, 'fork copied the transcript')
    await next.runner.close()
    await fork.runner.close()
  }, true)

  await scenario('4a. approval: allow (yolo)', async () => {
    const chat = await open({ chatId: crypto.randomUUID(), model, odysseusMode: 'yolo' })
    const result = await turn(chat, 'First fetch https://example.com with web_fetch. Then run exactly this bash command: echo approved-marker')
    remember(chat)
    show(chat, result)
    assert(chat.requests.length >= 1, `permission card shown (${chat.requests.map((r) => r.toolName).join(',')})`)
    const req = chat.requests.find((r) => r.toolName === 'Bash' && String(r.input.command).includes('approved-marker'))
    assert(req, 'card for the shell command')
    const uses = blocks(chat, 'tool_use').filter((b) => b.id === req.toolUseID)
    const res = blocks(chat, 'tool_result').filter((r) => r.tool_use_id === req.toolUseID)
    assert(uses.length === 1 && res.length === 1 && !res[0].is_error && res[0].content.includes('approved-marker'), 'the same card completed with the output')
    assert(!answerText(chat).includes('Allow this exact operation?'), 'no junk question text')
    assert(chat.runner.pendingRequests().length === 0 && chat.sent.some((s) => s.channel === 'permission:cancel'), 'card removed')
    assert(!result.is_error, 'turn succeeded')
    await chat.runner.close()
  }, true)

  await scenario('4b. approval: deny (yolo)', async () => {
    const chat = await open({ chatId: crypto.randomUUID(), model, odysseusMode: 'yolo' })
    chat.onRequest = () => ({ behavior: 'deny', message: 'The user declined this action.' })
    const result = await turn(chat, 'Run exactly this bash command: touch denied.txt')
    remember(chat)
    show(chat, result)
    assert(chat.requests.length === 1, 'permission card shown once')
    const res = blocks(chat, 'tool_result').find((r) => r.tool_use_id === chat.requests[0].toolUseID)
    assert(res?.is_error && res.content === 'Denied by the user.', 'card closed as denied')
    assert(!existsSync(join(project, 'denied.txt')), 'command did not run')
    assert(!result.is_error && result.subtype === 'success', 'turn ended normally')
    await chat.runner.close()
  }, true)

  await scenario('5. interrupt a running command', async () => {
    assert(!procs(), 'no `sleep 47` before the test')
    const chat = await open({ chatId: crypto.randomUUID(), model })
    const pending = turn(chat, 'Run exactly this bash command and wait for it: sleep 47')
    for (let i = 0; !procs(); i++) {
      if (i > 600) throw new Error('the command never started')
      await sleep(100)
    }
    await sleep(500)
    const at = Date.now()
    await chat.runner.interrupt()
    const result = await pending
    const ms = Date.now() - at
    remember(chat)
    show(chat, result)
    assert(ms < 3000, `ended ${ms} ms after interrupt`)
    assert(result.is_error && result.subtype === 'error_during_execution' && !result.errors, 'interrupted result')
    for (let i = 0; procs() && i < 30; i++) await sleep(100)
    assert(!procs(), 'no `sleep 47` process left')
    await chat.runner.close()
  }, true)

  await scenario('6. image attachment', async () => {
    const chat = await open({ chatId: crypto.randomUUID(), model })
    const result = await turn(chat, [
      { type: 'text', text: 'Without using tools: what single colour fills the attached image? Answer in one word.' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: redPng().toString('base64') } },
    ])
    remember(chat)
    show(chat, result)
    assert(!result.is_error, 'upload accepted and turn succeeded')
    assert(/\bred\b/i.test(answerText(chat)), 'the model saw a red image')
    await chat.runner.close()
  }, true)

  await scenario('7. rename, delete, and a session deleted on the server', async () => {
    const id = main.runner.sessionId
    const remote = lib.readOdysseus(id).remoteId
    await lib.odysseusRename(id, 'hearth smoke renamed')
    assert(lib.listOdysseusSessions().find((s) => s.sessionId === id)?.summary === 'hearth smoke renamed', 'renamed')
    assert((await lib.odysseusFetch(`/api/history/${remote}`)).status === 200, 'server session exists')
    await lib.odysseusDelete(id)
    assert(!lib.readOdysseus(id), 'local file gone')
    assert((await lib.odysseusFetch(`/api/history/${remote}`)).status === 404, 'server session gone')

    const chat = await open({ chatId: crypto.randomUUID(), model })
    await turn(chat, 'Reply with the single word: hi')
    const other = remember(chat)
    await lib.odysseusFetch(`/api/session/${other}`, { method: 'DELETE' })
    const result = await turn(chat, 'Reply with the single word: again')
    assert(result.is_error && /no longer exists/.test(result.errors?.[0] ?? ''), `clear error: ${result.errors?.[0]}`)
    assert(lib.readOdysseus(chat.runner.sessionId).remoteId === other, 'no silent new server session')
    await chat.runner.close()
  })

  console.log(`\ntotal ${((Date.now() - t0) / 1000).toFixed(1)} s`)
  if (failures.length) throw new Error(`\n  ${failures.join('\n  ')}`)
  console.log('SMOKE OK')
} catch (e) {
  console.error('SMOKE FAILED:', e.message)
  process.exitCode = 1
} finally {
  await Promise.all(runners.map((r) => r.close())).catch(() => {})
  for (const s of lib?.listOdysseusSessions() ?? []) await lib.odysseusDelete(s.sessionId)
  for (const id of remoteIds) await lib.odysseusFetch(`/api/session/${id}`, { method: 'DELETE' }).catch(() => {})
  for (const d of [out, data, project]) rmSync(d, { recursive: true, force: true })
  setTimeout(() => process.exit(process.exitCode ?? 0), 200)
}
