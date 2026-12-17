---
name: app/src/workbench
description: The desktop app window's page (no framework): layout, tabs and groups, Files, the Review sidebar, source editor, webview frames, quick input, notifications, Output and Terminal, shortcuts; look here for anything drawn in the app's window outside a webview.
depends: CodeMirror 6 (state, view, collab, commands, search, language, legacy-modes stex, @lezer/highlight), xterm.js
---

## Owns / does not own

Owns the page at palimtex-app://workbench/. The extension's webviews draw Document View, PDF View and the Review sidebar themselves; this page places their frames. Documents, settings and commands of the extension live in the host (../host/vscode).

## What is where

- `main.ts`: entry: connects to the host, builds every part, handles each `WorkbenchMethods` request and notification, focus context keys, the window title and edited dot, status bar, menus' commands, the command palette (recent first) and Go to File, webview right-click menus, open editors kept per folder, the test hook `window.__palimtexWorkbench`
- `bridge.ts`: `native` (the preload's `window.palimtex`) and `connectHost` (the host's port as an RPC endpoint)
- `dom.ts`: `h` (element builder), `glyph` (inline icons)
- `commands.ts`: `ContextKeys` (values for `when`), `CommandService` (local commands first, else the host; `runHost`), `KeybindingService` (the app's bindings from ../shared/keybindings.ts and the extension's, `dispatch`)
- `layout.ts`: `Layout`: title bar with Files, Terminal and Review buttons, Files sidebar, editor area, Output and Terminal panel, Review sidebar, status bar; sashes; sizes and the panel kept in localStorage, Files and Review shown at every start (`startState`, KF D54)
- `editors.ts`: `EditorArea` with up to four `EditorGroup`s: tabs for webview panels and source text, dirty marks, asking before closing unsaved files, tab menus, split, cycling, the active editor's context keys (`tabContext`)
- `webviews.ts`: `WebviewFrames`: one sandboxed iframe per webview, kept in a layer over its placeholder and never moved (moving reloads it); messages queued until loaded; find in a frame
- `text-editor.ts`: `TextEditorView`: CodeMirror source editor as a collab client of the host's document, LaTeX and BibTeX highlighting following the system theme, selections and reveal; `uriKey`
- `explorer.ts`: `Explorer`: the folder tree (lazy, keyboard, context menu with the extension's explorer/context items); `fileUri`
- `review-view.ts`: `ReviewView`: the Review & History webview view and its title actions
- `quick-input.ts`: `QuickInputWidget` for the host's quick picks and input boxes and the page's own; `filterItems`, `matchScore`, `stripIcons`
- `notifications.ts`: `Notifications`: toasts with buttons, progress with cancel, status bar progress
- `panel.ts`: `Panel`: output channels and xterm terminals (opened lazily, fitted to the panel)
- `find.ts`: `FindBar` for webviews (CodeMirror has its own search panel)
- `welcome.ts`: `welcomePage` (open a folder, recent folders), `projectStart` (an empty editor area: the folder's documents, main first, one click each; Go to File, Open Another Folder)
- `index.html`: the page and its CSP (scripts from itself, frames only from `palimtex-webview:`)
- `workbench.css`: all styles, light and dark through CSS variables

## Depends on / used by

Imports ../shared only (no Node). Bundled to dist/workbench/workbench.js by ../../scripts/build.mjs; nothing imports it.

## Build and test

Pure helpers (`filterItems`, keybindings via ../shared) are tested in ../../test/shared.test.ts; the page itself only by starting the app (see ../../AGENTS.md).

## Rules when changing here

- Never move a webview's iframe in the DOM; change its position with `WebviewFrames.place`.
- New shortcuts go in ../shared/keybindings.ts's `APP_KEYBINDINGS`, never on a key the extension uses (⌘B is Document View's bold), with a `when` clause where a view owns the key.
- Every part a person can hide has a button in sight to bring it back (KF D54).
- Use `h` and CSS variables; no UI framework.
