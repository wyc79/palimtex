# Milestone 6: PalimTeX Desktop App (Mac first, Windows-ready)

**Status:** in progress, merged on `main` (started 2026-12-16; Mac preview `app-v0.2.0` pre-release published on GitHub Releases).
**Owner's brief (2026-12-16):** the VS Code extension is relatively stable; build a standalone app, Mac first, published on GitHub as a well-rounded open-source app (installers from a release workflow, CI, onboarding, update check). Windows comes later, and keeping everything compatible and reusable for it is the **first** goal.

## 1. Decisions

### 1.1 Electron

| Need | Electron | Tauri / native shell |
|---|---|---|
| Run `@palimtex/core` (31.5k lines of Node: `fs`, `child_process`, `crypto`, `zlib`) | In process: Electron includes Node | Ship Node as a separate helper (74 MB here) or rewrite core |
| Document View, PDF View, sidebar, Settings (about 18k lines of browser code) | Unchanged | Unchanged, but in two engines |
| Same engine on Mac and Windows | Chromium on both, the engine `test:webview` already tests | Safari's engine on Mac, Edge's on Windows |
| Footprint | Electron Framework measured at 250–287 MB on disk in installed apps | About 200 MB less on disk once Node is shipped; memory not measured |

Users run PalimTeX inside Electron today (VS Code is an Electron app); the app leaves out VS Code's workbench and extension marketplace machinery. If size becomes a real complaint, only the thin shell (section 2) would change.

### 1.2 Run the extension unchanged on a VS Code API layer

The extension's host code (15k lines, 16 files calling `vscode`) holds most of the product's behaviour and the fixes for every known failure. It uses about 65 members of the VS Code API (measured with grep): messages, quick picks, input boxes, commands, configuration, `Uri`, text documents and `WorkspaceEdit`, webview panels and views, two custom editor kinds, progress, an output channel, terminals, the clipboard.

So the app **implements that API subset** and loads the extension's own bundle (`packages/extension/dist/extension.cjs`), resolving `require('vscode')` to the app's implementation, as VS Code's own extension host does. No refactor of the extension is needed; its tests keep guarding its behaviour, and every future fix lands in both products at once. Anything the layer does not implement fails loudly in the app's tests rather than silently.

### 1.3 Windows-readiness rules (apply from the first commit)

1. Every OS difference lives in `packages/app/src/platform/` (one module per OS behind one interface) or in core's existing platform helpers. Shared code never calls `osascript`, `open`, `say`, `~/Library` paths, or assumes `/`.
2. CI runs `npm run check` on `macos-latest` and `windows-latest` (with TeX) from the start, before any Windows app ships.
3. One packaging config: the DMG target now; the Windows installer target is added to the same config and release workflow later.
4. Shortcuts are written once as `CmdOrCtrl`; menus are defined once.
5. No extra tools to install on Windows: TeX is found for MacTeX, TeX Live and MiKTeX alike; `pdftotext` is to be replaced by PDF.js text extraction (already loaded by PDF View).
6. The app's own data folder is `<appData>/PalimTeX/desktop`, apart from core's records in `<appData>/PalimTeX`, on every OS.

## 2. Architecture

```
Electron main process (packages/app/src/main)
  windows, native menus and dialogs, the palimtex-webview: scheme, the login-shell PATH,
  one extension host per window
      │ MessagePort                                   │ MessagePort
      ▼                                               ▼
Extension host: utilityProcess (src/host)      Workbench: renderer (src/workbench)
  vscode API layer (src/host/vscode)  ◄─RPC─►    layout, tabs, explorer, review panel,
  + extension.cjs, unchanged                     notifications, quick input, palette,
  + @palimtex/core                               output, terminal, CodeMirror source editor
                                                       │ postMessage (iframes)
                                                       ▼
                                                 Webviews: Document View, PDF View,
                                                 sidebar, Settings (unchanged bundles)
                                                 + src/webview bootstrap: acquireVsCodeApi,
                                                 theme variables, keys, right-click
```

- **Extension host in its own process** (as in VS Code): core runs synchronous builds and reads (KF D8 shows what a blocked host does); the window stays responsive whatever the host does.
- **Webviews are iframes** on their own origin `palimtex-webview://<id>/`, served by the main process: HTML set by the extension, plus resources under that webview's `localResourceRoots` only. The bootstrap script defines `acquireVsCodeApi`, sets the 43 `--vscode-*` colour variables the webviews use, and forwards key presses and right-clicks so menus and shortcuts work inside them.
- **Text documents** live in the host (it has the file system). The source editor in the workbench is a CodeMirror 6 client of the host's copy through `@codemirror/collab`, so typing and the extension's `WorkspaceEdit`s never overwrite each other. Unsaved, saved and changed-on-disk states follow VS Code: a file changed on disk reloads when it has no unsaved changes.
- **Menus, shortcuts, palette** come from the extension's `package.json` `contributes` (commands, menus with `when` clauses, keybindings, configuration defaults), read at run time, plus the app's own items.
- **Settings:** defaults from `contributes.configuration`, overridden by app defaults (`palimtex.agentLaunch` is `app`, the Agent tab; `terminal` is selectable), then user settings (`<appData>/PalimTeX/desktop/settings.json`), then the project's `.vscode/settings.json` (so a project shared with VS Code behaves the same).
- **GUI PATH:** apps opened from Finder do not get the shell's PATH; the main process reads it from the login shell once at start (Mac and Linux), so `latexmk`, `git` and the agent command are found as in a terminal.

## 3. Phases

Each phase ends with `npm run check` green and its own tests.

| Phase | Scope | Tests |
|---|---|---|
| **A1 Shell** | `packages/app` package, esbuild build, Electron main, window, workbench layout (explorer, editor groups with tabs, review panel, bottom panel, status bar), extension host process, RPC, open folder, recent projects, the PATH fix | RPC and platform units |
| **A2 API layer** | `Uri`, ranges, events, commands, configuration, workspace folders, messages, webview panels and views, custom editors, `palimtex-webview:` scheme, `ExtensionContext` with `workspaceState`, built-in commands the extension runs (`vscode.openWith`, `revealFileInOS`, `setContext`, `workbench.view.extension.palimtex`, …) | Units per area; the real extension activated on the layer with a fake workbench: Document View, PDF View and the sidebar open on a fixture copy |
| **A3 Documents** | Text documents, `WorkspaceEdit`, save, changed-on-disk reload, `activeTextEditor`, `tabGroups`, CodeMirror source editor with LaTeX highlighting, find | Concurrent typing and edits converge; dirty, save and reload states |
| **A4 Input and menus** | Quick pick (`createQuickPick` with buttons), input box, progress with Cancel, output channel, notifications, command palette, native menus, right-click menus in webviews, keybindings, `when` clauses | Units for `when`, keybinding resolution, quick input |
| **A5 Terminal and agent** | Integrated terminal (`node-pty` + xterm.js), `createTerminal`/`sendText`, Send to Agent running `claude` (or `palimtex.agentCommand`) in the project folder | Terminal lifecycle against a stand-in command |
| **A6 Look and first run** | Light and dark themes following the system, the welcome page (open a project, recent projects, TeX and agent checks with what to install), About, update check against GitHub Releases (can be turned off) | Theme variables cover every `--vscode-*` the webviews use |
| **A7 Release** | electron-builder: DMG and zip, app icon, ad-hoc signed until an Apple Developer ID exists (then signed and notarized by the same workflow); `.github/workflows/ci.yml` (macOS and Windows) and `release.yml` (draft release, `SHA256SUMS`) | DMG built and launched locally; workflows not run until the repo is pushed |
| **A8 Real app scenarios** | `npm run build && npm run test:app`: the built app on temporary fixture copies, driven over the DevTools protocol (reusing `scripts/vscode-scenarios/devtools.mjs`), real latexmk | Open project, Document View, render, sidebar, source edit and save, palette |
| **B Agents and chat** | See section 3.1 | Agent tool calls produce `Revision`s through core, never file writes; a second round continues the first round's session unless set otherwise |
| **C Windows** | Windows platform module, NSIS installer in the same config, Windows CI already green, then a Windows release | CI on `windows-latest` |

### 3.1 Phase B: agents and chat (owner's brief, 2026-12-16)

In VS Code, Send to Agent can only put the prompt in Claude Code's chat box (its extension leaves sending to the person) or type it into a terminal. In the app PalimTeX starts and talks to the agent itself, so every round is delivered and sent automatically.

- **Agent panel with a chat** beside the review sidebar, one conversation per project, for each kind of agent:
  - **Built-in: Pi** ([earendil-works/pi](https://github.com/earendil-works/pi), `@earendil-works/pi-coding-agent`, MIT, Node ≥22.19, runs on Electron's Node), so people without another agent can review directly with their own subscription or key. Embedded through its SDK with **PalimTeX's own tools** (read project files, list and answer comments, propose suggestions through core) instead of its default `bash`/`write`/`edit`: it cannot change a `.tex` file outside a person's acceptance by construction (Pi has no permission prompts of its own). Its prompt is the skill's workflow adapted to those tools. Started offline (`PI_OFFLINE=1`: no update ping or install telemetry). Keys kept with Electron `safeStorage` (Keychain on Mac, DPAPI on Windows).
  - **Claude Code and Codex** through their headless modes (structured output streamed into the same chat, sessions resumed by id), when installed and signed in.
  - **Terminal**, as today: any command-line agent (Claude Code, Codex, Gemini CLI, …) in the integrated terminal, the prompt typed in and sent; its session is the running process.
- **Sessions persist across rounds by default.** A setting chooses between continuing the project's session (default) and a new session every round; a New Session button starts one by hand. Session ids are kept per project and agent.
- **Approvals:** an agent's own permission questions show in the chat; PalimTeX's own commands can be allowed up front.
- **Extension change (small):** a launch mode that hands the recorded request to the host application's agent panel (a command the app provides), tested in the extension's suite like the other modes; VS Code keeps its current modes.

## 4. Dependencies added (all MIT)

`electron`, `electron-builder` (dev); `vscode-uri` (VS Code's own `Uri`, so URIs compare and print exactly as in VS Code); `jsonc-parser` (settings files with comments); `@codemirror/{state,view,commands,language,legacy-modes,search,collab}` and `@lezer/highlight` (source editor); `node-pty`, `@xterm/xterm`, `@xterm/addon-fit` (terminal); `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` (the built-in agent, bundled).

## 5. Needs from the owner (not blocking A1–A6)

- An Apple Developer ID ($99/yr) for signed, notarized downloads; until then the DMG is ad-hoc signed and macOS asks once on first open.
- The license the public repo and app ship under (`LICENSE` exists; `package.json` names none).
- Repo pushed and Mac preview pre-releases `app-v0.1.0`, `app-v0.1.1`, `app-v0.1.2` and `app-v0.2.0` (`PalimTeX-0.2.0-mac-arm64.zip`) published on GitHub Releases; CI and automated release workflows are still pending.

## 6. Progress

**A1–A4 done (2026-12-16),** catalogued in [packages/app](../../packages/app/AGENTS.md). Start it with `npm run start:app -- <folder>`.

Verified by hand in the app on a copy of `basic-paper`: activation, the Review & History sidebar, Document View, Render PDF and PDF View, the raw source beside Document View with edits flowing both ways, saving, a Suggesting edit recorded without touching the file, the terminal, editors restored after a restart. Unit tests: 31 in `packages/app/test`, including the extension's own source activated on the layer with a fake workbench.

Found on the way:

- The preload is sandboxed, so it cannot `require('node:url')`; the build gives it no banner.
- esbuild picked jsonc-parser's UMD build, which `require`s files esbuild does not bundle; the build prefers ESM `module` fields.
- A fresh project asks "Initialize this project?" in a native dialog, which DevTools cannot click: scenarios initialize their fixture copy with the CLI first (`palimtex init --root main.tex`).
- `PALIMTEX_APP_DATA_DIR` moves the app's data folder for test runs (with `PALIMTEX_MACHINE_DIR` for core's records); the page has `window.__palimtexWorkbench.run(command)` for scenarios.

Known gaps: the folder watcher has no disposer yet. Closed since: ⌘F looks through every panel and counts the matches, and the app has an icon.

**A5 done (2026-12-16):** Send to Agent uses the app's default `palimtex.agentLaunch: terminal`: the extension's own launch code runs `palimtex.agentCommand` in a "PalimTeX agent" terminal in the project folder and types later requests into it while it is open. Tested on the layer with a stand-in command in a real pty, and in the app: the sidebar's Send 1 on an invented comment recorded SEND-001, opened the terminal in the panel, ran the command with the request's prompt and showed the extension's notice. node-pty 1.1.0 ships its macOS `spawn-helper` without the execute bit; `postinstall` now fixes it (before, only the app build did, so a fresh install's terminals failed).

**A7 started (2026-12-16): PalimTeX.app.** `npm run package:app` builds `packages/app/release/mac-arm64/PalimTeX.app` (280 MB, signed ad hoc) in about 7 s with the Electron the repo installed: the extension staged from its bundle manifest, node-pty outside the asar, the app icon (A6) from `resources/icon.svg`, and the palimtex CLI with a shim whose folder the app puts first on its terminals' PATH (a login shell's profile may still put the person's own palimtex first, as in VS Code's terminals). Checked by launching it through `open` (launchd's environment, as from Finder) on a fixture copy: the bundled extension activated, Document View opened, Render PDF found TeX through the login shell and built in 2361 ms, and the app's `palimtex` ran from its terminal. Mac preview pre-releases `app-v0.1.0`, `app-v0.1.1` and `app-v0.1.2` (`PalimTeX-0.1.2-mac-arm64.zip`, `122.70 MiB`, Apple silicon, ad hoc signed) are published on GitHub Releases. Not yet: the DMG (`--dmg`; electron-builder downloads its pinned dmgbuild tool once), CI and automated release workflows.

### 6.1 Owner's feedback on the first build (2026-12-16)

"Could it be more like a standalone app instead of an npm app?" (now PalimTeX.app); "there's no way to navigate other than ⌘P and the drop-down" (the saved window state had Files, Review and the panel all hidden, with no visible control to bring them back; ⌘B is both bold in Document View and Show or Hide Files); "this is very VS Code-ish … I'm more looking towards a standalone separate app instead of a VS Code skin."

Direction proposed in reply: keep the engine (core, the extension on the API layer, its views) and replace the VS Code-like window (`src/workbench`) with one designed around a paper: a Papers home; a left side listing the paper's documents and sections, figures, references and versions (raw files under "All files"); Document View and the PDF in the middle; Review and the agent chat as tabs on the right; no tabs bar, status bar, bottom panel or panes a shortcut hides; the views restyled through the app's theme. Waiting on the owner: Document View and PDF side by side or one at a time; keep or drop "All files"; one window per paper or one window that switches.

**Fixed first (KF D54, 2026-12-16):** the owner opened the app again and saw the same empty window. The redesign waits on answers, but a window must never open without a way to find a file, so: Files and Review shown at every start, Files, Terminal and Review buttons in the title bar, Files on ⇧⌘E (⌘B is only bold), and an empty window listing the folder's documents (core's `scanRootCandidates`) to open with one click.

**Fixed next (KF D55, 2026-12-17):** using the app on a paper, the owner found Send to Agent in two places, an unnamed Split button that did nothing, and the agent's terminal opening below the document with no clear way to close it, and asked for the right side in tabs. This lands a piece of the redesign now: the right panel holds Review, Threads (Review Threads, movable to the center and back), Terminal and Output as tabs, with a × and the title bar's Terminal and Review buttons; the panel below the editors is gone; Send to Agent and Settings show only above the document; the Split button is gone. The Review page's own Send to Agent… and Threads buttons are hidden by the app's webview stylesheet, so VS Code is unchanged. The app's pages are now served with `no-cache`: a reload after a rebuild had kept the old stylesheet.

**The redesign (KF D56, 2026-12-19).** The owner's answers: "1. one at a time; 2. don't see all files; 3. one window per paper, each paper by default is a workspace like a code base", and to use the unslop skill for the look ([heydamir/unslop](https://github.com/heydamir/unslop) by Damir Sokolovsky, CC BY 4.0; followed, not copied into the repo).

- **Decided:** one view of the paper at a time (Document, PDF, Source; ⌘1, ⌘2, ⌘3), never side by side; no tree of files, Go to file (⌘P) for the rest; one window per paper, the paper being its project folder; a Papers window for the ones opened before.
- **Direction:** what it is: a place to review and edit a LaTeX paper with tracked changes, comments and an agent. Character: exact, bookish, unhurried. The typeset page is the one bright sheet and the paper's own figures the only pictures; everything else is graphite, with one accent for links and focus and one primary button (Send to Agent). The one signature is the proof's change bar beside each section where a suggestion waits. Titles and the document's text in the system's serif; spacing in steps of 4 px; radii 6, 8 and 12; line icons drawn in the app, no icon package.
- **Where it is:** the rules of the one place in `src/workbench/views.ts`, the left side in `paper-panel.ts` on `host/paper.ts`, the contents and title in core's `latex/outline.ts` (moved there from the extension), the look of the extension's pages in `src/webview/theme.css` by the `data-action` names the pages now give their controls. VS Code's window and look do not change.
- **Left out for now:** the left side marks the place last gone to, not where the person has scrolled.

**The review list and the PDF's marks (KF D58, 2026-12-19).** The owner: the Review panel "still feels a lot", and how do a highlight and its comment box look. Decided by one rule: at rest show what a person reads, and the rest when they point at, open or ask. So the list is one row and the paper's sections with the words of each comment and suggestion; a card opens where it stands; a suggestion sits on the comment it answers; Verify, History, Threads and the bulk actions are in More. A mark on the PDF is a tint and a line under the words, with a note beside it when pointed at; the comment box opens beside the words, never over them. The pages draw this when the app's stylesheet sets `--ptx-look: calm` (`sidebar/calm-list.ts`, `sidebar/calm-view.ts`, webview-pdf's `bubble.ts`), with the same actions and messages as VS Code's look, which stays. The Review Threads page keeps its present look for now.

**New paper (KF D59, 2026-12-19).** Papers had only Open paper; the owner asked for a button to create one. It asks one thing, the title, and shows the folder it will make. No choice of template: a venue's template is a folder to open, and a new paper starts as a plain article that compiles.

**The built-in agent (phase B, first part; KF D60, 2026-12-19).** The owner approved Pi as the engine with everything else ours, then asked for a system prompt of their own, memory of the paper, notes from other papers, and separate models for the agent and its sub-agents.

- **Pi 1.10.0, pinned**, behind `src/agent/engine.ts`; only `pi-engine.ts` imports it, and it is loaded when the agent is first used (8.1 MB in `dist/agent`). It gets our tools and instructions and nothing it could find on the computer. Claude Code and Codex can come behind the same interface and chat.
- **Tools over the CLI**, in their own process: the same checks, anchoring and events as for every other agent, and a compile never holds up the window. The agent can suggest, reply, comment and finish a request. It cannot write, accept, reject or resolve. A suggestion it is asked to change takes the place of the old one (`revisions propose --replaces`, new, for every agent).
- **Sign-ins:** a ChatGPT plan (OpenAI lets an app register under its own name), OpenRouter, and keys for Claude, OpenAI, Gemini, DeepSeek and Mistral; own and local servers through `models.json` in the agent's data folder. Left out because their sign-in belongs to another app or their terms keep it there: a Claude plan (use Claude Code), GitHub Copilot, Google's plans. Keys are encrypted by the system (`safeStorage`); where it cannot, they last until the app quits.
- **More providers (KF D63):** OpenCode Go and Command Code (GOAT and up) as plans with a key, since both let other agents use them; eight more providers paid per use behind a button. Command Code is a provider of ours (`command-code.ts`) with the list of models it has at the time. Left out: Kimi Code's and Z.AI's coding plans, which are kept to the tools they name; their models are in OpenCode Go, Command Code and OpenRouter.
- **Only an account's own models (KF D64):** OpenAI, OpenCode Go and OpenCode Zen are asked which models the account signed in has (`account-models.ts`), and nothing else is offered. Command Code does not tell which plan a key is on, so the person chooses it with the key; which model needs which plan is a list in `command-code.ts` taken from its plan pages on 2026-12-19, to be renewed when those change. A model chosen earlier never gives way to one of another provider while its own account is signed in.
- **Sessions side by side (KF D66, D67):** every session has its own run, queue and engine session (`chat.ts`); the service holds them and which is in view. No limit on how many work at once. Suggestions are recorded one after another, so two sessions never leave two on the same words. The Sessions page replaces the menu: open, delete, and how Send to Agent uses them.
- **Memory belongs to the paper:** `palimtex/agent/` holds the instructions for this paper and the notes, shared with co-authors and read by any agent; instructions for every paper stay on the computer, and so do those for this paper alone that the person keeps to themselves (KF D68: `instructions.md` in the app's data for that folder, so a folder that is moved starts without them, as it does without its sessions). Notes are short, each shown to the person, and copied from another paper one by one.
- **To another computer (KF D68):** one JSON file (`memory-file.ts`, with a version) saved and loaded on the Memory page, rather than anything synced. New parts are ticked and replacing ones are not; the host refuses to replace what changed after the person saw it.
- **Sub-agents read only**, up to four at once, on the main model unless another is chosen.
- **Live model checks:** subsequently used with a DeepSeek API key and a ChatGPT plan (GPT-6 Luna, including a DeepSeek sub-agent; see [status.md](../status.md) KF D60, D64, D65); automated tests run against a scripted model.

**Markdown notes (KF D61, 2026-12-19).** The owner's Markdown files are commentary, not the paper: they need no comments, and everyone has a favourite app for them. The left side lists them under Notes, the latest changed first; a click edits the file here as plain text. Beside its name, a button opens it in the app used last, or the system's choice before that, and a menu offers the others and Other…. No switch that always opens them elsewhere: the button is one click and leaves the way back in sight. macOS is asked which apps open the file (through `osascript`, no native module); Windows asks the person itself. Both sit behind `platform/`.

**The owner's first real round (KF D69 to D77, 2026-12-19).** Their paper is a design document: columns, images, notes beside it. What it showed, in the order done: Document View reads such a document (D72, D73, D77, shared with VS Code) and thumbnails keep their proportions (D74); then the agent's answers (D69 to D71): nothing finished unanswered, comments on pictures placed, and an answer approved with one press; then PDFs that are not rendered twice (D78), and the notes and files on the left (D75, D76, D79).

**Notes and files in the window (KF D75, D76, D79, 2026-12-19).** The owner asked for Typora inside the middle. No app can put another's window in its own, so a note is formatted here: decorations over the file's own text in the editor we have, rather than a converter that writes Markdown back, so a note keeps every character nobody touched. The middle's "one view" and "no file list" rules stay for the paper; the folder's files are a second list on the left, beside the paper's, not a tree under everything.

**A paper inside a large repository (KF D80, 2026-12-19).** The owner's question: set PalimTeX up at the top or in the paper's folder? At the top: core finds the paper in its folder, TeX runs there, staging copies take only the documents' folders and no data is copied, while agents reach the scripts. What had to change were the lists, which a folder of data could fill. The built-in agent finds the script and suggests the change in it; running it came next (D81).

**The agent runs commands and uses skills (KF D81, D82, 2026-12-19).** The owner: yes to "some minimal capability of changing … and generating", and to skills, also installed from a link.

- **One command, one yes.** The person reads the exact command, its folder, the reason and the change to the script it needs; one press accepts that change and runs it. A command can do anything the person can, and the agent reads files other people wrote, so nothing ran without a yes at first; a yes can now be given ahead (D104).
- **Review stays the one way into the paper.** The paper's own files are copied before a run and put back after it; what changed becomes a suggestion, so a figure is judged beside the present one. Copying was chosen over running in a copy of the project: scripts read data that is large, or lies outside the paper's folder.
- **Its process group is the command's:** Stop, or the window closing, ends everything it started. The host does this as it exits, after a signal. **For Windows (phase C):** there is no such signal, so the main process must ask the host with a message and wait; `endCommand` uses `taskkill /T` there, not tried yet.
- **Skills are the agents' shared format** (`SKILL.md`), not one of ours. Other agents' folders are only read, and nothing in them is on until the person turns it on, as every skill's description goes to the model. What the person installs is on at once and lives in the app's data.

**New files (KF D83, 2026-12-19).** The owner asked for files of any kind, and for new text to be joined to the paper in the way we think best. A file is made and opened, nothing more. Joining is a suggestion like any other, from a button beside the file's name, since where a section goes is the person's to decide; the agent can do the same when asked.

**Quitting (KF D85, 2026-12-19).** Save All while the app quits now quits it.

**Rounds, not single messages (KF D86 to D99, 2026-12-19).** The owner: approving should wait for the next send, accepting should finish a comment or start the next one, and what they did last belongs on top, with a sign of who said what.

- **One way out to the agent:** Send to Agent. Approve, Instruct…, replies and new comments all collect for it, and it shows how many wait. This holds in VS Code too, as both run the same host. Send only this now stays in a card's More.
- **The list follows whose move it is**, then the paper: next to send (newest first), waiting for the person (as the paper reads), with the agent. A date order throughout was not chosen: what waits for the person is easiest to go through as the paper reads.
- **A further change is a new comment**, not a reply on the finished one: the old thread closes with what was done, the new one is on the words now in the paper, and the link between them is recorded (`follows`), so the agent knows what was asked before.
- **Make Original is left out of the app.** Accepting suggestions is what makes them the paper's; the next render of the Original then shows them.
- **Nothing unexplained on screen (D91):** no section names as headings in the list, and no request, batch or build numbers. A label stays only when it says itself what it is.
- **The passage once, then two-line messages (D92):** everything on a card is about its passage, so that is on top with the card's number; under it each message is a bold title that says who and whether it was sent, with when, and then its words.
- **Accepting everything finishes it (D93):** accept all, one set, or Accept and Send also resolve the comments answered; history keeps them. Open stay those another suggestion waits on, and those where the last words are the person's, as resolving would keep those from the agent.
- **A change says itself what it is (D94):** in a thread, its reason, its words and a green check once accepted; who and when are told when pointed at, and in full on the Review Threads page.
- **Everything that opens closes the same way (D95, D97):** one triangle on parts, cards, the summary and Resolved. A card also closes on a click beside it or on another card, never on a click on itself, which is for reading, choosing words and editing. The parts' headings stay on top of the list, so each is one click away from anywhere in it.
- **One's own words are edited where they stand (D96):** a double click on any message one wrote, sent or not. An edit changes the words and sends nothing again (D49).
- **A comment is in one place at a time (D98):** open in Review, it has no note over the paper. A note is for a mark pointed at, or for when Review is hidden, and then has the whole conversation, newest first with a triangle.

**Reaching the picture, and fewer questions (KF D100 to D105, 2026-12-20).** The owner accepted a change to a figure's script, ran it, and still saw the old picture.

- **A run is judged by what the paper shows (D103).** Many figures are made in two steps, and the agent stopped after the first. After a run it now reads which files were written and which picture of the paper is still the old one, and goes on to the step that makes it. Only the picture the paper shows is put back and suggested; a drawing in another format beside it stays as the script left it, as the next step works from it.
- **Permission ahead, in two sizes (D104):** one script with any arguments, or everything in this paper. No third size in between: lists of patterns are for people who write them. It is the person's, so it is kept on their computer and never in the paper's folder, where a co-author or a downloaded paper could set it. What it allows is always in sight above the message box. Review stays the way into the paper under either.
- **Which session a send goes to (D101)** is asked in the list itself, with what Settings say chosen; the setting stays for those who always want the same.
- **The PDF keeps the pages near the view (D100)** rather than all of them. One view each way was chosen from measured drawing times: a page drawn before takes 13 to 20 ms.
- **A place on a picture belongs to the picture (D105),** not to the line that includes it.

**A send nobody can take (KF D106, D107, 2026-12-20).** The owner sent two comments while macOS would not open the saved sign-ins; they waited without a word and stayed "With the agent".

- **Asked before anything is recorded.** Send to Agent asks the app whether its agent can take a send, and a dialog says why not, with the one button that helps. Nothing is recorded, accepted or closed, and the list stays open.
- **Saved sign-ins that do not open are not "nobody signed in":** they are named, and said to be still saved, so nobody signs in anew for nothing. Nor is another account used, and paid, in place of the one chosen.
- **What was sent can be taken back** until it is answered, in Review or in the chat: an event of its own (`agent.request_taken_back`), after which it counts as never sent. Only a person takes back. All of it at once too (D108), and an agent left with nothing to answer stops, or the next send would wait behind one that hangs.
- **The session is settled at the press of Send (D107),** not when the agent gets to it.
- **The app is not packaged over itself while it is open,** which is very likely what locked the sign-ins.

**An offer after an accepted change (KF D109, 2026-12-20).** Accepting a suggestion had ended the conversation on its card: the agent's later offer to make the picture anew had no Approve. The accepted change now settles only what was said before it. A run is asked for with the agent's command, which the person answers at once, not offered in a reply, which costs them another send.

**Reject and instruct (KF D110, 2026-12-20, asked for by the owner).** The other half of Accept and instruct. Accepting finishes a comment, so what comes next is a new one on the new text; rejecting leaves the paper and the question as they were, so the words go into the same comment, where the agent reads what was turned down and then why. It stands behind the same arrow, not as another button on the card.

**The agent's own mistakes (KF D111, D112, 2026-12-20).** What a model gets wrong and is asked to write again is not the person's to read: one quiet line, folded in with what it looked at. What it records for the person is checked where that is possible: a suggestion it names has to exist.

**Names checked against the record, not asked for in the prompt (KF D113, 2026-12-20, asked for by the owner).** A schema checks shape only, so the check is made when a tool is called, in the wrapper every tool goes through: each id and file named in what a recording tool is given has to be in the review or the project. Words taken as written (the paper's, a command) are left alone, and so are names the paper or a person wrote themselves, so a sample called C302 is not refused. The chat cannot be refused as it is written: it marks instead.

**Answers held until checked (KF D114, D115, 2026-12-20, asked for by the owner).** Marking a made-up name in the chat still showed it, so the chat no longer shows the agent's words as they come: it holds them until the answer is all there, checks the ids in it, and shows it only if they are in the review. If not, the agent is told the answer was not shown and why and writes it again once; what is still wrong then, or was held when it was stopped, is shown marked, so nothing is lost. A checked answer is typed out a word at a time within a second (at once with reduced motion), which is all that is left of seeing it written. Doing this showed that the tools took only single-history ids (`C001`), while the app makes every new paper keep its history per person (`C-ana-001`); one set of id shapes in `shared/agent.ts` now serves the tools, the check and the chat.

**The person's own changes, apart and checked (KF D116, 2026-12-20, asked for by the owner).** What the person types in Suggesting is finished words waiting for their OK, not a request, so in the app it has its own part, Your changes, with Accept all on it. Sending it to the agent means "check it": its spelling and grammar, and that it agrees with the rest of the paper. A send carries these changes beside its comments, and the number on Send to Agent counts both; the agent answers each, right as it is or its corrected wording put in the place of the person's, which it may do only while that change waits for its check. The owner chose how a correction shows: one card, still theirs to accept, marked corrected by the agent, their wording struck beside the new one. The record is the core's (`agent.check_answered`), so the CLI, the skill and the app's agent all answer the same way; VS Code's look is as it was.

**Changes first (KF D117, 2026-12-20, asked for by the owner).** Send to Agent's list and the review list both put the person's own changes before the comments; in the list each group has All and None. The owner chose that the review list match the list they send from.

**History, and putting a change back (KF D118, 2026-12-20, asked for by the owner).** ⌘Z undoes a keystroke; putting back a decision needs a list of decisions. History, a right panel tab after Threads, lists what was accepted and what was rejected, newest first under its day, with Revert or Bring back. The core does the putting back (`restoreChange`, CLI `revisions restore`), so any agent can too. When the words are as the change left them, putting it back is a change of the person's own like any they type: it waits in Your changes and, sent, is checked by the agent as a revert (`restores` says what it puts back). When the words changed since, or the change was to a picture or another file, it is the person's comment asking the agent, on where the words are now, in Next to send. The owner asked for rejected suggestions too, with Bring back. Edits typed in Editing mode are not in History, and ⌘Z is unchanged.

**The agent's correction as one change (KF D118, 2026-12-20, chosen by the owner).** A correction of the person's change used to show the person's words on a line of their own. It is now one change: the paper's words struck in red, the person's words struck in amber (theirs, still waiting), then the agent's in green, on the card and in Document View, in Redline and Suggesting. The core works out which of the person's words lie under each part of the correction (`correctedWords`); where they cannot be placed, the card says them apart as before.

**TeX missing, said at every start (KF D119, 2026-12-20, asked for by the owner).** The app does not install TeX, and Render PDF failed with the system's words when it was missing. A6's TeX check: the main process looks for `latexmk` on the PATH it reads at start (`findProgram`, `texMissing` in `platform/`); while it is missing, the first window of each start shows a warning that stays until closed, with a button to the platform's download page (MacTeX, MiKTeX, TeX Live). Closing it is only for this start: the owner wanted it shown again at every start until TeX is installed. The extension's Settings page asks the app (`palimtex.app.texMissing`) and says the same under its title; VS Code has no such command, so its page is unchanged. Installing needs a restart, since PATH is read at start, and both say so.

**Next:** A6's update check, A7's DMG, CI and automated release workflows (`app-v0.2.0` preview zip is already published manually), A8 (`test:app` scenarios), Claude Code and Codex in the same chat, and C (Windows).
