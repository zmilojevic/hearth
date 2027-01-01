# Phone companion (design)

An Android client for the desktop app. The user reaches the PC over Tailscale. Tailscale runs on another device on the
home network and routes to the PC's LAN address (192.168.1.7), so the server listens on the LAN with token auth.
Remote Control (claude.ai) is not involved.

## Shape

- The desktop main process runs a `MobileServer` (`src/main/mobile.ts`). It is an HTTP server for the phone UI
  (`out/renderer/mobile.html` + shared chunks) plus a WebSocket at `/ws`. The socket carries the same calls and events
  as Electron IPC: the phone is just another client of the main process.
- The phone UI is the same React renderer built from a second entry (`src/renderer/mobile.html`). It installs a
  WebSocket-backed `window.desktop` (`src/renderer/src/mobile/shim.ts`) before the app module loads.
- The APK (`android/`) is a plain Java WebView shell (no Capacitor, no AndroidX). It loads the UI from the desktop's
  URL (default `http://192.168.1.7:47615/`, editable on a load error or via the "Server address" launcher shortcut) and
  pairs once like the browser does (the token lives in the WebView's localStorage). Build: `scripts/build-apk.sh` →
  `~/Downloads/hearth.apk` (debug-signed with `~/.android/debug.keystore`; updates must use the same key).
  It also notifies about chats that wait for an answer (see Alerts).

## Channels

`src/shared/channels.ts` is the single table of `DesktopApi` methods. Each entry is `{ channel, kind: 'invoke' | 'send' }`;
each event entry is `{ channel }`. The preload and the phone shim are both generated from it. In main, `src/main/ipc.ts`
registers each handler once through `handle(channel, (ctx, ...args) => …)` / `on(channel, (ctx, ...args) => …)`.
`ctx = { client }`, where `client` is `'desktop'` for Electron IPC and `'phone:<deviceId>'` for the socket. The
WebSocket dispatches into the same map. Phone calls are limited to an allowlist (`PHONE_CHANNELS`). They cannot use
window actions, the folder picker, the theme, open-in-editor/terminal/openPath, the PTY channels or `app:notify`.

`emit(channel, payload)` goes to the window and to every authenticated socket. The exception is `pty:data` /
`pty:exit`, which stay on the desktop.

## Shared runners (both clients on one chat)

Chat ids are still minted by the client that starts a chat. The main process keeps track of who uses each runner:

- `RunnerRegistry` records, per runner: `holders: Set<client>`, `sessionId` (from `opts.sessionId ?? opts.resume ?? chatId`,
  then updated from the `session_id` of SDK messages, which covers forks), `cwd`, `status`
  (`starting|idle|running|compacting`, from the SDK `system/status` messages, user sends and `result`), the permission
  requests still pending (full `PermissionRequest` payloads), and the last model / permission mode set.
- `chat:start` (ctx) adds the caller as a holder. `chat:attach(chatId)` adds the caller and returns
  `{ chatId, gen, sessionId, cwd, status, pending, model?, permissionMode? }`, or `null` if no runner exists.
  `chat:live()` lists the same summary for every runner, without `pending` and with `pendingCount`.
  `chat:close(chatId)` (ctx) removes the caller. The runner is closed only when no holder is left.
- `chat:send` from any client emits `chat:remoteMessage { chatId, uuid, text, images?, origin }`. Every client appends
  the message unless one with that uuid already exists. `chat:respond` emits `permission:cancel` for that request to
  everyone. `chat:setModel` / `chat:setPermissionMode` emit `remote:setting`.
- Reaper: a runner whose only holders are phones is closed after 30 min idle (status idle, nothing pending).
- `chat:liveChanged` is emitted (debounced 300 ms) whenever the live list changes, so the phone sidebar can show busy
  and ask dots for chats it has not attached.

Renderer:

- `openSession` first calls `chat:live`. If a runner exists for that session id, the client attaches to it: it creates
  the chat under the runner's `chatId`, loads the transcript, sets `gen`, `status`, `pending`, model and mode, and does
  not start a runner. This also fixes desktop reloads, which used to start a second CLI process for every restored tab.
- Desktop only: an `agent:event` or `chat:remoteMessage` for an unknown chatId whose runner is live makes the desktop
  attach in the background, once per chatId. The desktop sidebar, notifications and lifetime therefore cover chats
  started from the phone.
- Phone: when the socket reconnects, every open chat is attached again and its transcript reloaded. Chats whose runner
  is gone are marked closed; sending to them resumes the session, as today.
- Phone does not run keep-warm, Remote Control toggles, terminals, the changes panel or desktop notifications.

## Security

- Off by default. "Phone access" lives in the gear menu. The setting is in `<userData>/mobile.json`:
  `{ enabled, port (default 47615), devices: [{ id, name, tokenHash (sha256), createdAt, lastSeen }] }`.
- It binds `0.0.0.0` but refuses any peer that is not loopback, RFC 1918 or 100.64/10.
- Pairing: "Pair phone" creates a one-time code (5 minutes). It is shown as a QR code for
  `http://<lan-ip>:<port>/#pair=<code>`, with the URL and code also as text. The phone sends `{ type: 'pair', code, name }`
  and gets `{ deviceId, token }` (32 random bytes, base64url), which it keeps in localStorage. Each later connection
  starts with `{ type: 'auth', token }`, and nothing else is handled before it succeeds. Devices can be revoked, which
  closes their sockets.
- Static files are served without auth: they are the open-source UI and hold no data.

## Alerts

A pending permission request, question or plan approval that nobody has answered for 2 minutes becomes an Android
notification, also when the app is closed. No Firebase: the APK holds its own connection to the desktop.

Desktop: `PhoneAlerts` (`src/main/phoneAlerts.ts`) polls the live runners' pending requests every 5 s (so answering on
any client, interrupts and closed or crashed chats are all covered) and keeps the ones older than 2 minutes
(`CCD_PHONE_ALERT_DELAY_MS` overrides it for tests). `MobileServer` serves them at `GET /alerts`
(`Authorization: Bearer <device token>`, same peer filter) as `application/x-ndjson`: `{"type":"alerts","items":[{id,
chatId,title,body,at}]}` on connect and on every change (always the full list: an item that is gone means "remove the
notification"), and `{"type":"ping"}` every 4 minutes. Revoking the device or turning Phone access off ends the stream.

Phone: the web UI hands the token to the shell through `window.HearthAndroid` (`setToken`, `clearToken`,
`alertsEnabled`, `setAlertsEnabled`, `takePendingChat`; absent in browsers and older APKs). The shell stores it with the
server address it belongs to (changing the address drops it; app backup is off). `AlertService` is a foreground service
(type `specialUse`) with a quiet "Hearth alerts on" notification; it reconnects with backoff (5 s to 5 min), on a
network change, and from a 15 min watchdog alarm when no line arrived for 9 minutes. It stops on 401. `BootReceiver`
restarts it after a reboot or app update. Each alert notifies once (also across reconnects); nothing is posted while the
app is in front, and what is still pending is posted when it leaves. Tapping opens that chat if it is still live.
The app asks once for the notification permission and then for the battery-optimisation exemption (Doze would cut the
connection). The switch "Alert me when a chat waits for me" in the phone's gear menu is on by default.

## Wire format

Client → server: `{ id, type: 'invoke', channel, args }`, `{ type: 'send', channel, args }`.
Server → client: `{ id, type: 'result', ok, value | error }`, `{ type: 'event', channel, payload }`.

## Code map

- Phone companion (design: `docs/mobile.md`): the phone is another client of the main process over a WebSocket.
  `src/shared/channels.ts` = single table of every `DesktopApi` method (`INVOKES`/`SENDS`/`EVENTS`) + `PHONE_BLOCKED` (window, theme, folder picker, openPath/editor/terminal, notify, all `pty:*`) and `DESKTOP_ONLY_EVENTS`; the preload and the phone shim are both generated from it, so a new IPC method is added there first. `src/main/ipc.ts`: `handle`/`on` register once (Electron IPC + a map), `dispatch(channel, ctx, args)`, `CallCtx.client` = `'desktop'` | `'phone:<deviceId>'`.
  `RunnerRegistry` keeps `holders` per runner (`start`/`attach` add, `release` removes, closes at none), `list()`/`chat:live` + debounced `chat:liveChanged`, exited runners are skipped, reaper closes phone-only idle runners after 30 min. `chat:send` echoes `chat:remoteMessage {origin,images}` to everyone (clients dedupe by uuid), `respond` emits `permission:cancel`. Renderer: `openSession` attaches (`attachLive`) when `liveChats()` has the session; desktop auto-attaches in the background to events of unknown chats (`closedHere` stops re-attach after a local close); phone re-attaches all chats on `onReconnected`. Task state is not in the transcript, so `ChatRunner` keeps a replay log (task_* events of live tasks, latest `background_tasks_changed`, in-flight main-thread tool_use ids; stamped `_ccdAt`) returned by `attachInfo()` as `replay`/`inFlight`; `restoreLive` (reduce.ts) re-runs it after the transcript in `attachLive`/`reattachAll`, so subagents, task pills and running tool cards survive a reload. Before it, `restoreBackgroundAgents` (reduce.ts, renderer-only fallback for a missing/old-main replay) rebuilds still-running background subagents from the parent transcript: an `Async agent launched … agentId: X` tool_result (or a later `SendMessage` to X) with no following `<task-notification>` naming that task-id/tool-use-id = running; only called for live runners.
  Alerts (docs/mobile.md "Alerts"): requests unanswered for 2 min (`phoneAlerts.ts`, polled) are streamed at `GET /alerts` (Bearer device token, NDJSON full snapshots) to the APK's foreground `AlertService`, which the web UI feeds its token through the optional `window.HearthAndroid`.
  `src/main/mobile.ts` `MobileServer`: settings `<userData>/mobile.json` (`enabled`, port 47615, devices with sha256 token hashes), http + `ws` on `/ws`, peers limited to loopback/RFC1918/100.64/10, serves the built `out/renderer` (`/` = `mobile.html`), pairing code (8 chars, 5 min, 5 tries) -> `{pair}` -> `{paired, token}`, then `{auth, token}`; after auth `invoke`/`send` frames go through `dispatch` (blocked: `PHONE_BLOCKED`, `mobile:*`), `emit` also `broadcast`s events (skips `DESKTOP_ONLY_EVENTS`, stalled sockets). Gear menu "Phone access" + `PairDialog` (QR via `uqr`).
  Shared prefs: sidebar-shaping prefs (`SHARED_PREFS` in `channels.ts`: hiddenSessions, flaggedSessions, sessionSortTime, pinnedProjects, projectOrder, projectNames,
  projectDefaults, recentHours) live in main (`src/main/sharedPrefs.ts`, `<userData>/shared-prefs.json`, `prefs:get|set`, event `prefs:changed`) so the
  phone lists the same chats; `prefs.set` mirrors them there, `syncSharedPrefs()` runs before `loadSessions` (desktop seeds missing keys, the phone never
  does) and on phone reconnect; only the desktop prunes hiddenSessions/sessionSortTime. collapsedProjects stays per device.
  Android APK: `android/` (Java WebView shell, AGP 9.4.1 / Gradle 9.8.2 wrapper, minSdk 30, target 36), built by `scripts/build-apk.sh`
  (`JAVA_HOME=~/.local/share/jdk-21`, `ANDROID_HOME=~/Android/Sdk`; system JDK 27 is too new for Gradle) → `~/Downloads/hearth.apk`. CI: `android` job in build.yml, artifact `hearth-android`, release-signed when secrets `ANDROID_KEYSTORE_BASE64`/`ANDROID_KEYSTORE_PASSWORD`/`ANDROID_KEY_ALIAS`/`ANDROID_KEY_PASSWORD` exist (build.gradle reads `ANDROID_KEYSTORE_FILE` etc.), else debug-signed with a per-run key.
  Phone UI = second renderer entry `mobile.html` -> `src/renderer/src/mobile/entry.ts` (pairing screen, token in localStorage `ccd.mobile.token`) installs `window.desktop` from `shim.ts` and only then `import('../main')`. App code must never import `mobile/shim` (it would split the shim into a chunk that pulls in the main chunk and runs it before `window.desktop` exists; use `window.desktop.connectionState`/`onConnectionState`). The page is served over plain http, an insecure context: `crypto.randomUUID` is polyfilled in `entry.ts`, use `copyText` (util.ts) instead of `navigator.clipboard`. `isPhone` (util.ts) switches off keep-warm, Remote Control, terminals, changes panel, notifications, folder/editor actions, composer autofocus; layout in `styles/phone.css` under `[data-client="mobile"]`. The phone composer has no model/effort/permission Dropdowns, short placeholders and a 160 px autosize cap. Composer action buttons sit in `.composer-actions` (`margin-left:auto`), so when the bar wraps on the phone they stay right-aligned. Camera button (phone only, `Camera` icon "Take a photo") clicks a hidden `<input type=file accept=image/* capture=environment>`; the Android shell handles `params.isCaptureEnabled()` in `onShowFileChooser` by launching `ACTION_IMAGE_CAPTURE` into `cacheDir/camera/photo-<ms>.jpg` through its own `CameraFileProvider` (authority `com.zmilojevic.hearth.camera`, no androidx, no CAMERA permission; older photos are deleted on each capture, falls back to the normal chooser without a camera app). Pull-to-refresh on the list screen (`mobile/pullToRefresh.ts` `usePullToRefresh`, used by Sidebar when `isPhone`; pull >= 70 px after 0.5 resistance at scrollTop 0 shows a spinner and calls `window.location.reload()`; styles in phone.css). `scripts/mobile-smoke.mjs <url> <code>` checks pairing, auth, allowlist and that the mobile entry does not import the desktop chunk.
