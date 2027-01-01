# SDK facts learned the hard way

- MCP OAuth: the Query has undocumented `mcpAuthenticate(serverName)` → `{authUrl?, requiresUserAction, callbackExpected, redirectScheme?, state?, callbackPort?}` (not in the .d.ts, SDK 0.3.309). For ordinary OAuth servers the CLI itself listens on a localhost callback port and, once the user approves in the browser, stores the token and reconnects the server; claude.ai connectors return `callbackExpected:false` (authorize on claude.ai, then reconnect). No authUrl + `requiresUserAction:false` = already done; failures reject. `mcpSubmitOAuthCallbackUrl(serverName, callbackUrl)` takes the URL the browser ended on when it could not reach localhost (browser on another device). Tokens land in the runner's `CLAUDE_CONFIG_DIR`, so MCP logins are per Claude account.
- Remote Control: the CLI's `--remote-control` / `/remote-control` only exist in the interactive REPL (passing it via `extraArgs` in SDK mode is
  silently ignored), but hosts can do it themselves with `@anthropic-ai/claude-agent-sdk/bridge` (alpha; see its `bridge.d.ts`). Verified with a
  prototype using only the OAuth token from `~/.claude/.credentials.json` and no trusted-device token: `createCodeSession` returns a `cse_*` id,
  `fetchRemoteCredentials` returns `{worker_jwt, api_base_url: https://api.anthropic.com, expires_in: 46800 (13 h), worker_epoch: 1}`, `attachBridgeSession`
  connects (`isConnected()` turns true after the first flush), writes/`sendResult`/`reportState` succeed. A possible `untrusted_device` failure (server flag
  `sessions_elevated_auth_enforcement`) is surfaced verbatim in the UI; not worked around.
- `listSessions()` with no `dir` spans all projects (fast, ~30 ms for 450 sessions); `getSessionMessages`
  needs `dir: cwd`. Sessions without a cwd are filtered out.
- `listSessions()` omits `cwd` when the transcript's first user line is too long (pasted image); `sessions:list` fills it from the transcript via `sessionCwd` (sessionMeta.ts).
- In streaming-input mode the `system init` message only arrives at the start of the first turn, so a resumed
  chat is marked idle as soon as the runner is up; model/version fill in later.
- `permissionMode` from user settings is `bypassPermissions`; the app always passes the mode explicitly.
  With bypass, `canUseTool` is never called for tools (SDK warns), but `AskUserQuestion` still comes through.
- `AskUserQuestion` is answered via `canUseTool` → `{behavior:'allow', updatedInput:{questions, answers}}`,
  answers keyed by question text, multi-select joined with ", ".
- `total_cost_usd` on `result` is cumulative for the session; per-turn cost is the difference.
- Transcript assistant lines carry `effort`, `perTurnEffort`, `requestedModel`, `gitBranch`, `timestamp`,
  `message.usage`.
- `askSideQuestion` side questions keep the main prompt cache warm (verified: after 9 min with a 5 m TTL the warmed session read the full 21.6k prefix from cache, the control rewrote ~15k). They emit only `control_request_progress` / `rate_limit_event` stream events (ignored by the reducer) and no transcript lines.
- Workflows (verified with a designer-generated script): the `Workflow` tool runs a saved one by name (`{name, args}`) and launches it in the
  background; `agentType` resolves project agents (`.claude/agents`) and `schema` outputs come back as objects. Events: `task_started`
  (`task_type:'local_workflow'`, `workflow_name`), then `task_progress` per agent start/usage with `description: "<phase>: <label>"` and
  `last_tool_name: <label>` (cumulative usage), `task_updated` completed, `task_notification`. The tool result names the run's transcript dir
  (`~/.claude/projects/<slug>/<session>/subagents/workflows/wf_*/`) whose `journal.jsonl` has `{type:'started',agentId,label,phase}` and
  `{type:'result',agentId,result}` per agent – used for live per-node status: `workflow:journal(dir)` (`src/main/workflows.ts`, phone-allowed) parses it into `WorkflowJournalEntry {agentId,label,phase,status,result?(<=4 KB),startedAt?,endedAt?}` (dir must resolve, via realpath, to a `subagents/workflows/wf_*` dir inside a projects dir of the default or an account config; `~/` expanded; mtime-cached; never throws, [] on any problem; times = mtime of the per-agent `.meta.json`/`.jsonl`, the journal itself has none). Renderer: `BgTask.workflowName`/`runDir` (reduce.ts `linkWorkflowTask`: `workflow_name` from task_started, run dir = `…subagents/workflows/wf_*` regex over the Workflow tool_result text, linked by tool_use id from either side); `components/workflows/liveRun.ts` has `useWorkflowJournal(dir, running)` (2 s poll while running, one final load after), `useLiveRun(root, name)`, `nodeProgress` (labels the generator emits: step label, forEach `<label|stage label> <i+1>`, verify `Verify <i+1>.<v+1>` in the step's phase) and `runView`. TasksStrip popover of a workflow task lists steps by phase (pulse dot = running, check = done, pending steps greyed when the file is a designer graph, click = result); the designer header shows a "Live run" toggle when an open chat of the project has a run of that workflow, and cards/stages get status dots plus done/seen counts for forEach (only while the graph is unmodified). Styles `styles/workflow-live.css`.
- Background tasks: `system/task_started|task_updated|task_notification|background_tasks_changed` carry `task_type` (`local_bash`, `local_agent`, `local_workflow`, `monitor_mcp`, ...). Verified shapes: `task_updated.patch.status` = `killed` after `stopTask`, then `task_notification` `status:'stopped'` with `output_file`, then `background_tasks_changed` with an empty list. `q.getTaskOutput(taskId)` (undocumented, not in the types) returns `{output, total_bytes, truncated}` (last <= 8 KiB, ANSI possible); `stopTask` resolves undefined; `backgroundTasks(toolUseId?)` moves foreground tasks to the background. IPC `chat:taskOutput|stopTask|backgroundTasks`.
- Slash commands typed by the user go to the CLI unchanged as the user message; `/cost` → `/usage` alias etc.
  Their output is not stored in the transcript.
- The CLI expands `@path` file mentions (and `@"path with spaces"`) in headless user messages itself, so the composer only inserts text.
  Its file index is reachable via the undocumented control request `(query as any).request({subtype:'file_suggestions', query})` →
  `response.suggestions[{path}]` (folders end with '/', empty query = top-level entries, some hits are absolute paths; the first calls after
  startup return [] while the index builds, ~0.5 s). Wrapped as `ChatRunner.fileSuggestions` (`chat:files`).
- In plan mode `canUseTool` is called for `ExitPlanMode` (input `{plan}`); an allow result with `updatedPermissions:[{type:'setMode',mode,destination:'session'}]`
  switches the session mode (`PermissionResponse` allow `mode`).

- Cron jobs (CronCreate) live inside the CLI process. The SDK `Stop` hook input has `session_crons` (`{id, schedule, recurring, prompt, next_fire_at?}`, the last undocumented, epoch ms) = the exact live list after each turn. Resuming a session (same id) restores its unexpired jobs, but no hook fires until the next turn, so `ChatRunner` seeds from the transcript (`sessionMeta.ts` `transcriptSchedules`: CronCreate tool_use + the result line's `toolUseResult`, minus `CronDelete`).
