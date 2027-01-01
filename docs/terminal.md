# Integrated terminal and right dock

- `src/main/pty.ts` – `PtyManager` (integrated terminal): one `node-pty` shell per id (`$SHELL` or bash, interactive, cwd or home, env = process.env
  minus `ELECTRON_*`/`CCD_*`, `TERM=xterm-256color`, `COLORTERM=truecolor`). IPC `pty:create|write|resize|kill|list|replay` (`write`/`resize` are
  `ipcRenderer.send`), events `pty:data {id,data,end}` (batched ~10 ms; `end` = cumulative char count) and `pty:exit {id,code}`. A 200 KB ring
  buffer per terminal backs `pty:replay`, so after a renderer reload the xterm is re-filled (chunks with `end <=` the replay's `end` are dropped; live chunks arriving meanwhile are queued until the replay is parsed, and xterm's answers to queries inside the replayed output - CPR, DECRQM, DA - are muted via `Entry.muted` until the `term.write` callback so they never reach the shell as input).
  An exited shell stays listed until `pty:kill`. All killed on `before-quit` / `will-quit`; shells survive window hide and reloads.
- Right column: `RightDock` (App.tsx) holds `ChangesPanel` and `TerminalPanel`; it owns the draggable left edge (`changesWidth` pref, min 300 px, no max: the chat column keeps 300 px beside the 44 px tool strip,
  double-click = 520). Both open = stacked in `.dock-pane` wrappers split by a horizontal `.dock-split` handle (6-7 px hit area over the hairline, row-resize, accent-muted line on hover; drag sets pref `dockSplit` = top fraction, default 0.5, each pane keeps >= 120 px, double-click = 0.5); the width handle works with either panel alone. Terminals refit on every dock resize (ResizeObserver, per animation frame). Neither shows for general chats. `ToolStrip` = IntelliJ-style 44 px icon column at the far right of `.main-row` (project chats only) with Changes and Terminal toggles; the `+A −D` totals sit in the TopBar left of the branch (click = toggle the changes panel); styles in `styles/toolstrip.css`. Terminal side:
  `terminals.ts` keeps one xterm `Terminal` per pty id in a module registry (never React state; `mountTerminal` moves `term.element` into the
  panel, FitAddon on a 50 ms debounced ResizeObserver, theme resolved from CSS vars and re-applied on `data-theme` changes, web links open via
  `window.open` → `shell.openExternal`); store `terminals[cwd] = {tabs:{id,shell,n}[], active, counter}` (not persisted), pref `terminalOpen`,
  `toggleTerminal/newTerminal/killTerminal/restoreTerminals`. `TerminalPanel` = header (title, tabs "zsh 1", "+", close) + xterm; opening for a
  folder without shells creates one; killing the last shell of the visible folder closes the panel. After a shell exits the view shows
  "[process exited with code N]" and the next keypress removes the tab. Styles: `styles/terminal.css`.
- Terminal (project chats only; tool strip terminal icon "Terminal (Ctrl+T)" toggles it, Ctrl+T is an alias of Ctrl+` that opens/focuses/closes it, also when focus is inside the terminal (the shell never sees Ctrl+T), the sidebar project menu keeps "Open in terminal" = external app):
  Ctrl+` closed → open + focus; open but focus elsewhere → focus it; open and focused → close and focus the composer. Esc at an idle shell prompt does the same (terminals.ts holds the Esc and all typed input until `pty:idle` answers, then writes `\x1b`+buffer or closes; App registers `setTerminalEscapeHandler`); with a foreground program Esc passes through (`pty:idle` = `/proc/<pid>/stat` tpgid == shell pid on Linux, `proc.process` == shell on mac, always false on Windows). While focus is inside
  `.term-panel` every App-level hotkey is skipped (App `onKey` returns early; sidebar arrows, `/`, PlanCard Ctrl+Enter already skip textareas, which
  xterm's helper is; the middle-click mouseup guard skips `.term-panel` so primary-selection paste works) EXCEPT Ctrl+` / Ctrl+T, Ctrl+Shift+G and
  Ctrl+Tab / Ctrl+Shift+Tab (sidebar capture listener; plain Tab/Shift+Tab is never taken in the terminal); xterm's `attachCustomKeyEventHandler` returns false for those so the shell never sees
  them. Ctrl+Shift+C copies the selection, Ctrl+Shift+V pastes (`navigator.clipboard`, native paste prevented).
- Run in terminal: shell-language code blocks (sh/bash/zsh/shell/console/fish/powershell) and finished Bash tool cards in project chats
  (desktop only) have a `SquareTerminal` button: store `runInTerminal(cwd, text, run)` opens the panel, reuses the folder's active shell (new
  one if none/exited, waits for its first output ≤ 2 s), `pasteToTerminal` (xterm `paste`, bracketed when the shell enabled it) + Enter,
  then focuses it. Shift+click pastes without running. `shellCommandText` (util.ts) strips `$ ` prompts (mixed blocks keep only `$ ` lines).
