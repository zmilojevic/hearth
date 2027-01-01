# Hearth

Desktop GUI for Claude Code sessions (product name Hearth, package/window class `hearth`), modelled on the Claude Code tab of Anthropic's Claude desktop app.
Electron 45 + electron-vite + React 19 + TypeScript (ESM throughout), pnpm. Backend is the Claude Agent SDK
(`@anthropic-ai/claude-agent-sdk`, native linux-x64 binary), so it uses the user's existing Claude Code
subscription login and settings; there is no API key anywhere.

History: started 2026-10-24 as `~/src/claude-code-desktop`, renamed and moved to `~/dev/agent-command-center`
the same day. Renamed to Hearth on 2026-10-26 (repo folder stays `~/dev/agent-command-center`; GitHub repo `zmilojevic/hearth`). It replaced the idea of tweaking the GTK `claude-session-manager` (upstream clone still at
`~/src/claude-session-manager`, unused).

## Models for work on this project

- All thinking (investigation, design, planning, review, verifying results) is done by the main session on
  Opus 5.5 at high effort; `.claude/settings.json` pins `model: claude-opus-5-5`, `effortLevel: high`.
- All implementation (code edits) is delegated to the `implementer` subagent (`.claude/agents/implementer.md`:
  Sonnet, medium effort) with a concrete brief: files, intended change, acceptance checks. The main session
  then reviews the diff and runs any UI checks itself.

## Run, build, install

- `pnpm dev` – electron-vite dev server with HMR.
- `pnpm typecheck && pnpm build` – must be clean before handing anything back; `out/` is what the launcher runs,
  so rebuild after every change. A running instance keeps the old renderer until restarted; a Ctrl+R reload
  only swaps the renderer, not the main process.
- Launcher: `~/.local/bin/hearth` (execs `node_modules/.bin/electron <repo>`); menu entry
  `~/.local/share/applications/hearth.desktop` (StartupWMClass `hearth`, icon
  `resources/icon.svg`). Window class and `package.json` name are `hearth`.
- pnpm 12 blocks build scripts by default and ignores `package.json` `pnpm.onlyBuiltDependencies`; the allowlist is `allowBuilds` in
  `pnpm-workspace.yaml` (electron, esbuild, node-pty allowed; electron-winstaller explicitly `false`). `node-pty` is native and must match
  Electron's ABI: `postinstall` / `pnpm rebuild:native` run `electron-rebuild -f -w node-pty` (needs a C++ toolchain); electron-vite keeps it
  external (`externalizeDepsPlugin`). Smoke test: `ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron -e "const p=require('node-pty');
  const t=p.spawn('/bin/sh',['-c','echo pty-ok'],{});t.onData(d=>process.stdout.write(d));t.onExit(()=>process.exit(0))"`.
- Packaging, CI and icons: `docs/packaging.md`.
- Never `git commit` or push unless the user asks. Remote `origin` = `git@github.com:zmilojevic/hearth.git`
  (public), branch `main`.

## Where the details are

The code map and feature behaviour live in `docs/`. **Before changing or explaining a feature, read its doc; after
changing behaviour, update that doc, not this file.** Keep this file short: only rules that matter for every task.

| Doc | Read it for |
|---|---|
| `docs/architecture.md` | `src/main` core (index, agent/`ChatRunner`, sessionMeta, tray, search, skills, launch), general chats, worktrees, rewind, handoff, project notes, subagent view, preload, reducer, store, components, theme |
| `docs/ui.md` | sidebar, composer, keyboard shortcuts, notifications, scheduled chats and sends, keep-warm, away card, model pickers, colors, motion |
| `docs/sdk-facts.md` | verified Agent SDK / CLI behaviour, undocumented calls, event shapes |
| `docs/terminal.md` | pty, terminal panel and its keys, right dock, tool strip, run in terminal |
| `docs/changes-panel.md` | git changes, diffs, highlighting, stage/discard/commit |
| `docs/accounts-usage.md` | login, multiple Claude accounts, switching at limits, plan usage, history, daily pace |
| `docs/remote-control.md` | continuing chats from claude.ai or the Claude app |
| `docs/packaging.md` | electron-builder, CI, icons, macOS/Windows specifics, rename migration, in-app updates |
| `docs/codex.md`, `docs/local.md`, `docs/odysseus.md` | the other engines |
| `docs/workflows.md` | workflow designer and live runs |
| `docs/mobile.md` | phone companion, IPC channel table, shared prefs, Android APK |

## Code basics

- `src/main` (Electron main, all IPC), `src/preload` (`window.desktop`), `src/shared` (`types.ts` `DesktopApi`, `channels.ts`),
  `src/renderer/src` (React; `store.ts` zustand + immer, `reduce.ts` pure event reducer, `components/`, `styles/`).
- A new IPC method is added to `src/shared/channels.ts` first (preload and phone shim are generated from it); decide whether it
  belongs in `PHONE_BLOCKED` / `DESKTOP_ONLY_EVENTS`.
- The same renderer runs on the phone (`isPhone`): app code must never import `mobile/shim`, and must use `copyText`, not
  `navigator.clipboard` (insecure context).
- Engines: `claude | codex | local | odysseus`; gate Claude-only features with `isClaude(engine)`. Never read `~/.claude` for a Codex chat.
- Linux is primary and its behaviour must not change for macOS/Windows support. Paths may contain `\` and drive letters.
- Never run git or other tools through a shell; use arg arrays. Never log, store or send OAuth tokens to the renderer.
- Internal names keep the old initials on purpose: `CCD_*` env vars, `window.__ccd`, `ccd.*` localStorage keys, `ccd-workflow-graph`.
- Debugging: `CCD_LOG_EVENTS=1` logs raw SDK messages to stderr; `window.__ccd.getState()` is the store.

## UI rules

- Muted everything: no bright colors, soft borders, rounded pills; `--accent` only for the busy dot, send button and small marks.
  Use the palette CSS vars so light and dark both work (`<html data-theme>`, no `prefers-color-scheme` in `styles.css`).
- **Never use native `<select>`**; use `Dropdown`.
- Motion is 180 ms `ease`, off under `prefers-reduced-motion`.
- No tab strip, no welcome screen, no logo; the sidebar is always shown. Sessions start with permissions bypassed.
- Dialogs: Enter confirms, Esc cancels. New shortcuts must not clash with those in `docs/ui.md` and `docs/terminal.md`.

## Testing without disturbing the user (Hyprland)

- The user usually has the app running (and sometimes a fullscreen game on the focused monitor). **Never
  `pkill -x electron` or run `scripts/dev-launch.sh` while their instance is up** (both kill every electron).
  Check first: `hyprctl clients -j | jq '.[] | select(.class=="hearth")'`.
- Start an isolated copy with `scripts/test-launch.sh [port] [profile-dir]` (defaults 9334, `/tmp/ccd-test/profile`;
  own localStorage). It registers a Hyprland window rule so the test window opens silently on the main window's
  workspace with no initial focus (the user's explicit wish), launches electron with `CCD_WINDOW_TITLE=CCD-TEST`
  (main uses it as the window title, ignores `<title>` changes, `showInactive()`), and prints the electron pid, the
  workspaces and the focused window. Never move or focus windows; no need to set `document.title`. Connect with
  puppeteer-core (`protocolTimeout: 180000`); `page.click()` can hang on such a hidden window, so click via
  `page.evaluate(() => el.click())`. Kill only the printed pid afterwards. Screenshots via `page.screenshot()`
  (slow when the window is hidden, but works); never `grim` the screen.
- To inspect the user's live instance without restarting it: `kill -USR1 <main pid>` opens the Node inspector
  on 127.0.0.1:9229; evaluate with `process.getBuiltinModule('node:module').createRequire(<repo>/package.json)`
  → `require('electron').BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(...)` (dynamic
  `import()` is not available there). `webContents.insertCSS` can hot-patch styles.
- Keep test prompts tiny (real tokens); use a scratch folder for anything that edits files; `haiku` is fine.
- `pkill -f` with a pattern that also appears in the running shell command kills the shell itself.

## Known gaps

- macOS/Windows builds were never run by the author (only built in CI); in-app update on Windows/AppImage only (untested end to end); unsigned by default; mac arm64 only.
- Rewind / "Edit from here" was built but only verified through standalone SDK scripts and typecheck/build, not clicked through in the UI.
- Notification click → focus+activate chat is wired but was never exercised by a script.
- "Always allow" and "Delete transcript" paths were never run end to end in tests (destructive).
