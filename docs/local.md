# Local engine

Hearth can run a general (no-project) chat on a local LLM served by LM Studio's OpenAI-compatible API, with Hearth's own web search
and web fetch tools. It is a third engine next to Claude and Codex (`Engine = 'claude' | 'codex' | 'local'`).

## Why a light engine

Claude Code with `ANTHROPIC_BASE_URL` pointed at a local server was tested and rejected: the model mostly runs from system RAM (16 GB GPU),
so prompt processing is ~12-17 tok/s and Claude Code's ~20k-token system prompt made the first turn take 20+ minutes. Claude Code's
WebSearch is also server-side at Anthropic and cannot work with a local model. The local engine therefore sends a system prompt of a few
hundred tokens and exactly two tools.

## Backend (LM Studio 0.4.x, default `http://localhost:1234`, override `CCD_LOCAL_URL`; optional bearer key `CCD_LOCAL_KEY`)

- `GET /api/v0/models` -> `{data:[{id, type:'llm'|'vlm'|'embeddings', state:'loaded'|'not-loaded', max_context_length, loaded_context_length|null}]}`;
  embeddings are dropped, `vlm` = vision. When it is missing, `GET /v1/models` (`{data:[{id}]}`) is used, which also makes the engine work with
  Ollama / llama.cpp / Strata (every model then counts as loaded, no vision, context from `context_length` when given).
- `POST /v1/chat/completions` with `stream:true, stream_options:{include_usage:true}, tools:[…]`: SSE `data: {…}` lines ending in `data: [DONE]`.
  Deltas: `reasoning_content` (Qwen thinking), `content`, `tool_calls[{index, id?, function:{name?, arguments(partial)}}]`; `finish_reason`
  `tool_calls` | `stop`; the last chunk has `choices:[]` and `usage {prompt_tokens, completion_tokens, completion_tokens_details.reasoning_tokens}`.
  Models load just-in-time on the first request, so there is no request timeout; the fetch is aborted on interrupt/close. Thinking inside
  `content` as `<think>…</think>` is routed to the thinking block (`ThinkSplitter`, tolerates tags split across chunks). Old reasoning is never sent back.

## Code: `src/main/local/` (no electron imports; bundled as is by `scripts/local-smoke.mjs`)

- `server.ts`: `localUrl()`, `localStatus(force?)` -> `{available, url, models:[{id, loaded, vision, contextLength?, loadedContextLength?}]}`
  (2 s timeout, never throws, successes cached 30 s; IPC `local:status`, phone-allowed, forces a refresh), `chatStream(body, signal, handlers)`
  = request + SSE parser resolving with `{text, reasoning, toolCalls, finishReason, usage}`.
- `web.ts`: `webSearch(query, max=8)` (POST `https://html.duckduckgo.com/html/`, form `q`, Firefox User-Agent; parses `result__a` / `result__snippet`,
  decodes `uddg=` redirects, skips ads `duckduckgo.com/y.js` / `result--ad`, 15 s) and `webFetch(url, signal?)` (http/https, 20 s, 5 MB cap, redirects
  followed; HTML -> readable text: script/style/noscript/svg/head/nav/footer dropped, block tags -> newlines, entities decoded, first 30k chars, header
  `URL:` + `Title:`; other text types pass through, binary -> short error). Neither throws; the runner uses `webSearchTool` / `webFetch`, which return
  `{text, isError}`.
- `sessions.ts`: persistence `<userData>/local-chats/<sessionId>.json` = `{id, cwd, model, title?, customTitle?, createdAt, updatedAt, messages}`; `messages` are
  SDK-shaped `TranscriptMessage`s (the same shape as Claude/Codex `sessions:messages`), so `applyTranscript` works unchanged. Atomic writes (tmp + rename)
  after the user message is accepted, after each tool round and at the end of every turn (also on error/interrupt), then `sessions:changed`.
  `listLocalSessions()` -> `SessionSummary` with `engine:'local'` (summary = customTitle ?? title ?? first user text, <= 80 chars; the title is simply the
  first user message, no LLM call), cached per file by mtime/size. Rename/delete/meta (model from the file, no cache TTL).
- `runner.ts` `LocalRunner implements Runner` (registry: `StartChatOptions.engine === 'local'`). Session id = `opts.sessionId ?? chatId` (known up front, like
  Claude); `resume` loads the file, `fork` copies it under the new id (**`resumeAt` is ignored**, a fork copies the whole chat). Start emits
  `system/init {session_id, model, cwd, tools:['WebSearch','WebFetch']}` and goes idle. Model = `opts.model` when the server lists it, else the first loaded
  llm/vlm, else the first one; `setModel` applies from the next request; `setEffort` / `setPermissionMode` and everything Claude-specific (MCP, tasks, cache
  warming, commands, agents, file suggestions) are no-ops.

## Turn loop

`send(content, uuid)` queues the message (turns run one at a time), appends a `user` transcript line with that uuid, then loops: build the OpenAI messages
(`toOpenAI`: short system prompt with today's date, user text + images as `image_url` data URLs only when the model is `vlm`, assistant text + `tool_calls`,
`role:'tool'` results; thinking is dropped), stream, and emit SDK-shaped events like Codex's translate.ts does: per streamed block a `stream_event`
message_start / content_block_start / content_block_delta… / content_block_stop / message_stop and then the final `assistant` message (one message per
block: thinking, text, each tool_use). Tool calls (`web_search {query}`, `web_fetch {url}`) are shown as `WebSearch {query}` / `WebFetch {url}` tool_use blocks
so the existing ToolCards render them; results come back as `user` tool_result messages. The WebSearch text is `Web search results for query: "<q>"\n\nLinks:
[{"title","url"}, …]` + numbered snippets, the format `ToolCard`'s source list parses. At most 8 tool rounds, then one last request without tools. Unknown tool names
or malformed JSON arguments give an `is_error` tool_result the model can recover from. The turn ends with a `result` (success / `error_during_execution`,
`duration_ms`, `num_turns`, `usage` = last request's prompt/completion tokens, `total_cost_usd: 0`). Interrupt aborts the fetch, keeps the partial text and
emits the interrupted result (same shape as Codex). Server unreachable: an error result "The local model server isn't reachable at <url>. Start it
and try again." `chat:context` = last prompt + completion tokens vs `loaded_context_length ?? max_context_length`.

## Routing (index.ts)

`sessions:list` appends the local rows (failure = none); `sessions:messages|meta|rename|delete` take the optional `engine` argument (`'local'` forces it) or, when
omitted, route by "a file for this id exists" (`isLocalId`); `deleteProject` handles local ids too. Local runners are not `ChatRunner`s, so `getClaude()` / `any()`
(Remote Control, plan usage, usage attribution) never see them.

## Renderer

`Chat.engine === 'local'`; `isClaude(engine)` (util.ts) gates every Claude-only feature (keep-warm, Remote Control, cold-cache confirm, MCP, `@` and `/` pickers,
plan mode, Ctrl+B, tasks, Compact, rewind, accounts / rate-limit buttons, handoff, per-turn cost); Codex-only things (login card, AGENTS.md, codex usage, modes)
still check `=== 'codex'`. Store: `localStatus` (`checkLocal()` at startup, when a local chat starts and when a general chat opens), pref `lastLocalModel`,
`newGeneralChat({engine:'local', model})` (cwd = chatsDir, never touches `lastCwd`). Entry points, only when LM Studio is reachable and offers a model: the
Model dropdown of a fresh general chat has a "Local" section (values `l:<id>`, replaces the empty chat, carries the draft), a local chat lists the
local models plus a "Claude" section (`x:`) while fresh, and the Chats section menu has "New local chat". The effort dropdown is hidden; rows get a small
muted `local` chip; `LocalDownCard` (`components/LocalCards.tsx`) says the server is unreachable when `local:status` is unavailable.

## Limits

No file/shell tools, no project chats, no MCP; `resumeAt` is ignored; images only with vision models; no tool permission prompts (the two tools are read-only
web access). DuckDuckGo HTML scraping may break when the markup changes or rate-limit/CAPTCHA (the tool result then says so, the model sees the error).
Smoke test: `node scripts/local-smoke.mjs [model]` (needs LM Studio; afterwards `~/.lmstudio/bin/lms unload --all` frees the RAM).

## Code map

- `src/main/local/` – Local engine (design and notes: `docs/local.md`): general chats (cwd = `chatsDir`) on a local LLM through LM Studio's OpenAI-compatible API (`CCD_LOCAL_URL`, default `http://localhost:1234`; `/api/v0/models` with `/v1/models` fallback), with Hearth's own `web_search` (DuckDuckGo HTML, no key) and `web_fetch` tools shown as `WebSearch`/`WebFetch` ToolCards; deliberately light (short system prompt, two tools) because Claude Code's 20k-token prompt takes 20+ min on a RAM-bound model. `server.ts` (`localStatus` 30 s cache, SSE `chatStream`, `<think>` splitter), `web.ts`, `sessions.ts` (`<userData>/local-chats/<id>.json`, SDK-shaped transcript lines, `isLocalId` routing when `engine` is omitted), `runner.ts` `LocalRunner` (same `Runner` surface, in-process, tool loop <= 8 rounds, `resumeAt` ignored); IPC `local:status` (phone-allowed). Renderer: `Engine` is `'claude' | 'codex' | 'local' | 'odysseus'`, `isClaude(engine)` (util.ts) gates everything Claude-only (Codex-only bits keep `=== 'codex'`), store `localStatus`/`lastLocalModel`/`newGeneralChat({engine:'local',model})`, "Local · LM Studio" section in a fresh general chat's Model dropdown (`l:` values), Chats section menu "New local chat", `local` chip on rows, `LocalCards.tsx`. Smoke test: `node scripts/local-smoke.mjs` (then `~/.lmstudio/bin/lms unload --all`).
