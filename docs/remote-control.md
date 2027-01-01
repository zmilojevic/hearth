# Remote Control

SDK-side facts are in `sdk-facts.md`.

- `src/main/remote.ts` – Remote Control (continue a project chat from claude.ai/code or the Claude mobile app). `RemoteManager`
  (`remote:enable(chatId, {sessionId,title,cwd,model,branch})` / `remote:disable`, event `remote:state {chatId,state:'off'|'connecting'|'on'|'error',error?,url?}`)
  keeps one `RemoteBridge` per chat. It uses the SDK's alpha `@anthropic-ai/claude-agent-sdk/bridge`: `createCodeSession` (title, cwd, model; no git
  context) -> `fetchRemoteCredentials` -> `attachBridgeSession`. The `cse_*` id per session id is persisted in `<userData>/remote-sessions.json`, so
  re-enabling / restarting re-attaches the same claude.ai session (URL `https://claude.ai/code/session_<id>`, same id with `cse_` -> `session_`). The
  bridge hangs off the runner through the small `RemoteHooks` tap in `agent.ts` (`runner.remote`: every forwarded SDKMessage, local sends,
  permission request/done, close). Outbound: assistant/user/system init+compact_boundary messages are `write()`n (no `stream_event` partials), `result`
  -> `sendResult()` + `reportState('idle')`, a turn start -> `running`, a pending permission -> `sendControlRequest(can_use_tool)` + `requires_action`
  (cancel via `sendControlCancelRequest` when answered/cancelled locally). Inbound: user message -> `runner.send` + `chat:remoteMessage` (renderer shows the
  bubble via the shared `appendUserMessage`), `control_response` -> `runner.respond` + `permission:cancel`, interrupt, set model / permission mode
  (`remote:setting` event updates the Dropdowns), rename -> `renameSession` + `sessions:changed`. JWT is refreshed proactively (3 h at most; each
  fetch bumps the epoch) and on close codes 401 / 4090 / 4094 via `reconnectTransport`; other close codes -> error state. Renderer: pref `remoteSessions`
  (session ids, like `keepWarm`), `remote` state per chat, restored in `startRunner`; Smartphone button in the composer toolbar (project chats only),
  row context menu "Remote control", Smartphone badge in the row's chip line. Not carried over by `/clear` (new session id). The runner closing closes the bridge.
  Token handling: the OAuth access token is read fresh from `~/.claude/.credentials.json` (`claudeAiOauth.accessToken`, checked against `expiresAt`) for
  each bridge HTTP call only; it is never logged, written or sent to the renderer. Expired -> error "Claude login token expired – send a message in any
  chat to refresh it" (the CLI refreshes it on its next API call). Base URL is hardcoded `https://api.anthropic.com` (the CLI's default).
