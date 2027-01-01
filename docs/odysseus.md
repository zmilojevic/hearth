# Odysseus engine

Hearth can run a project chat on [Odysseus](https://github.com/pewdiepie-archdaemon/odysseus), a self-hosted agent server. Odysseus runs the
agent loop and the tools in the project folder; Hearth is the UI. It is a fourth engine
(`Engine = 'claude' | 'codex' | 'local' | 'odysseus'`). Odysseus is AGPL: Hearth only talks HTTP to it and contains none of its code.

## Server API (default `http://127.0.0.1:7011`, override `CCD_ODYSSEUS_URL`)

- Every request sends `origin: <base url>` and the cookie `odysseus_session` from `POST /api/auth/login` (JSON `{username,password}`; 401 on a
  bad login or without a cookie; the cookie lasts 7 days). User = `CCD_ODYSSEUS_USER`, else the OS user name; password =
  `CCD_ODYSSEUS_PASSWORD`, else `~/.config/odysseus/admin-password`. Other bodies are form-encoded unless noted.
- `GET /api/model-endpoints` -> `[{id,name,base_url,is_enabled,models[],model_type}]` (its `online` flag is stale), `GET /api/default-chat` ->
  `{endpoint_id,endpoint_url,model}`.
- `POST /api/session {name,endpoint_id,model,cwd}` -> `{id}`; `PATCH /api/session/{id}` `{name}` or `{model,endpoint_id,endpoint_url}` or
  `{cwd}`; `DELETE /api/session/{id}`; `POST /api/session/{id}/fork` JSON `{keep_count}` -> `{id}` (the fork has no folder).
- `PUT /api/sessions/{id}/execution-policy` JSON `{mode, workspace, permissions?, lifetime_minutes?}`. Grants expire (yolo at most 240 min,
  auto 720), so it is sent before every user turn.
- `POST /api/upload` (multipart `files`) -> `{files:[{id}]}`.
- `POST /api/chat_stream` `{message, session, mode:'agent', workspace, allow_bash, allow_web_search, disabled_tools, attachments?}` -> SSE
  `data: {…}` lines ending in `data: [DONE]`, header `X-Odysseus-Run-Id`. Messages over 50000 characters are rejected (400). Errors are
  `{detail}` (non-200) or an `event: error` frame with `{error|text, status}`.
- Events used: untyped `{delta, thinking?}`, `tool_start {tool, command (JSON string of the arguments), approved?}`,
  `tool_output {tool, output, exit_code, error, blocked, ask_user?, deferred?}`, `final_response {content}`, `metrics {data:{output_tokens,
  last_request_tokens, context_length}}`, `ask_user {data}`. Everything else is ignored.
- `POST /api/chat/stop/{session}` with `X-Odysseus-Run-Id`. Runs are detached: closing the HTTP stream alone does not stop them.

## Code: `src/main/odysseus/` (no electron imports; bundled by `scripts/odysseus-smoke.mjs`)

- `client.ts`: cookie in memory only, one shared login, one re-login and retry on 401, no new attempt for 60 s after a rejected login.
  `odysseusStatus(force?)` -> `{available, url, error?, models:[{id,label,endpoint}], defaultModel?}` (never throws, 15 s cache; IPC
  `odysseus:status`, phone-allowed). Model id = `<endpointId>/<model>`. Loopback endpoints are probed at `<base_url>/models` (1.5 s, any HTTP
  answer counts) and dead ones left out.
- `sessions.ts`: `<userData>/odysseus-chats/<id>.json`, the shape of local chats (shared factory `src/main/chatStore.ts`) plus `remoteId`,
  `remoteModel`, `lastUsage` (context % of closed chats). Rename and delete also rename / delete the server session, best effort.
- `final.ts`: the checker quote. `tools.ts`: `DISABLED_TOOLS`, tool name/argument mapping, failed-command output. `stream.ts`: SSE parser. `runner.ts`: `OdysseusRunner`.

## Turns

The server session is created at the first message, so empty chats leave nothing there. Per user turn: create/PATCH the session, PUT the
policy, upload images, then one or more `chat_stream` requests. Cards: `bash`->`Bash`, `read_file`->`Read`, `write_file`->`Write`,
`edit_file`->`Edit` (`path` -> `file_path`), `glob`, `grep`, `web_search`->`WebSearch`, `web_fetch`->`WebFetch`, `todowrite`->`TodoWrite`;
others keep their name. There are usually no tool ids, so each output pairs with the oldest open call of the same tool. The shell sandbox
mounts the project at `/workspace`; path arguments of file tools are rewritten to the real folder (commands and text are left alone). The
transcript is saved after each tool result and at the end of the turn.

The server appends "checker" sentences to answers, often wrong. The streamed answer is never repeated (`final.ts` `finalRest`): where
`final_response` contains it as whole paragraphs, or (answers of 40 characters or more) starts or ends with it, only the rest is shown, as a
`> **Odysseus check:** …` quote; when nothing was streamed since the last tool the `final_response` is the answer; otherwise the streamed text
stays and the whole `final_response` is quoted.

## Approvals

A blocked `tool_output` with `ask_user.kind = 'tool_approval'` ends the HTTP stream. The tool card stays open, Hearth shows a permission card
("Allow for session" only when the server offers `approve`), and the answer is sent as a new `chat_stream` with `message: ''`,
`tool_approval_id`, `tool_approval_decision` (`approve_task` | `approve` | `deny`). Nothing is ever approved without the user, in any mode.
Deny closes the card as "Denied by the user." and ends the turn; a typed reason is sent as the next message. Interrupt or close while a card
is open denies it. A 409 means the approval expired.

## Modes

| mode | label | behaviour observed with Ajax |
| --- | --- | --- |
| `auto` (default) | Auto | edits and shell commands in the project run without asking, also after a web fetch; the shell has no network |
| `ask` | Ask after outside content | edits and shell commands run; asks once web or other outside content is involved |
| `yolo` | YOLO | **every shell command asks** ("Allow once" only), because the server classes code execution as sensitive under YOLO; file edits and web run |

## Disabled tools

The server keeps only the first 64 names of `disabled_tools`, so `DISABLED_TOOLS` is ordered by consequence: host shell and private browser,
email writes, calendar/contact/note/document writes, settings/tokens/webhooks/MCP/tasks/session/skill/memory management, model
download/serve/stop, other agents and UI tools (incl. `ask_user`), image and editor tools, then reads of personal data. Enabled on purpose:
`apply_patch bash edit_file get_workspace glob grep ls manage_bg_jobs python read_file todowrite web_fetch web_search write_file`.
Harmless leftovers that do not fit and stay enabled: `extract_text get_weather inspect_media list_cached_models list_cookbook_servers
list_downloads list_models list_serve_presets list_served_models list_sessions pdf_extract search_hf_models tail_serve_output
transcribe_media youtube_tool`. MCP tools configured in Odysseus are not covered by this list.

## Renderer

`Chat.engine === 'odysseus'`, `Chat.odysseusMode`, prefs `lastOdysseusModel` / `lastOdysseusMode`; `isClaude(engine)` keeps every Claude-only
feature off. Project chats only: an "Odysseus" section in a fresh chat's Model dropdown (values `o:<id>`; a fresh Odysseus chat offers Claude
back) and the project menu's "New Odysseus chat", both only while the server is reachable with a model. Not offered in the new-chat dialog or
project defaults. Status is checked at startup, when a project chat opens and on window focus (at most every 30 s); `OdysseusDownCard` says
why it is unavailable.

## Limits

Project chats only (the general chats folder is refused); `resumeAt` is ignored (a fork copies the whole chat, no rewind); no effort,
compaction, handoff, plan mode, `@`/`/` pickers, MCP or Remote Control. Runs are detached on the server, so quitting Hearth mid-turn waits
(once, at most 2.5 s; `RunnerRegistry.stopOdysseus` in `before-quit`) for the stop or denial; a killed or crashed Hearth leaves the run going.
Smoke test: `node scripts/odysseus-smoke.mjs` (needs a running server with the model `Ajax`, or pass another label; deletes its sessions).

Observed with Ajax 9B: prompt wording matters. "Run test_calc.py, fix calc.py so it passes, then run it again." fixed the file in 6 of 6 direct API runs; a
step-by-step prompt naming the tools ("Read calc.py, fix it with edit_file, then run … with bash") did in 2 of 6, the other turns ended after the first `ls` with
its output as the answer. That happens without Hearth too, so the smoke test uses the first wording.

## Code map

- `src/main/odysseus/` – Odysseus engine (design and notes: `docs/odysseus.md`): project chats run on a self-hosted Odysseus server (`CCD_ODYSSEUS_URL`, default `http://127.0.0.1:7011`; AGPL: HTTP only, copy no code); `client.ts` (cookie login, `odysseus:status`, phone-allowed), `sessions.ts` (`<userData>/odysseus-chats/`, factory `src/main/chatStore.ts` shared with local), `runner.ts` `OdysseusRunner` (approvals via permission:request, never auto-approved), `tools.ts` (first-64 `disabled_tools` list). Modes `auto|ask|yolo` (default auto; yolo asks for every shell command). `before-quit` waits up to 2.5 s to stop running turns. Smoke test: `node scripts/odysseus-smoke.mjs`.
