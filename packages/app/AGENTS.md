---
name: app
description: The PalimTeX desktop app (Electron, Mac first, Windows-ready) that runs the unchanged VS Code extension on its own small VS Code API layer; look here to build, start or test the app, or to find which src catalogue owns a part of it.
depends: electron, node-pty, CodeMirror 6, xterm.js, jsonc-parser, vscode-uri; the built packages/extension
---

## Owns / does not own

Owns the desktop app: its window and menus, the workbench page (one paper per window, one view of it at a time, the right panel with Review, Agent, Threads, Terminal and Output, source editor), its built-in agent, the extension host that gives the extension a `vscode` module, its build and its packaging as PalimTeX.app.
Review logic belongs to packages/core and the review UI to packages/extension and the webview packages: the app loads the extension's own dist/extension.cjs and webview bundles unchanged. Plan and decisions: docs/plans/desktop-app-plan.md.

## What is where

- `package.json`: the app's manifest (`main` is the built `dist/main.cjs`); dependencies pinned exactly
- `scripts/build.mjs`: esbuild of the main process, preload and host (CommonJS, `electron` and `node-pty` external, ESM `module` fields first), the workbench page and the webview bootstrap into `dist/`; the palimtex CLI as one ESM file (`dist/cli/palimtex.mjs`); the built-in agent's engine in `dist/agent`; copies the page, its CSS and xterm's; runs `fixPtyHelper`; `--watch`
- `scripts/agent-bundle.mjs`: `agentBundle`: Pi and `src/agent/pi-engine.ts` as split ESM, a provider's code read only when it is used; also built by its test
- `scripts/fix-pty-helper.mjs`: `fixPtyHelper` makes node-pty's macOS `spawn-helper` executable (its 1.1.0 package ships it without the bit, so every terminal failed with `posix_spawnp failed`); run by `postinstall` and the build
- `scripts/package.mjs`: electron-builder into `release/` (git-ignored): PalimTeX.app (`--dmg`: also the DMG and zip); the Electron the repo installed (no download), the extension staged from its bundle manifest into Resources/extension, the CLI and its shim into Resources/cli and bin, node-pty outside the asar; signed ad hoc until a Developer ID exists; refuses while the app is open from there (KF D106)
- `scripts/render-icon.mjs`: `resources/icon.svg` to `resources/icon.png` with the app's own Electron (run it after changing the SVG; electron-builder makes the .icns and .ico)
- `resources/bin/palimtex`, `resources/bin/palimtex.cmd`: the CLI shims shipped in the app (Mac, Windows): the app's own executable runs the bundled CLI as Node; the app puts their folder first on the PATH it hands its terminals
- `src/`: the code, catalogued in [src](src/AGENTS.md); the built-in agent in [src/agent](src/agent/AGENTS.md); the API layer in [src/host/vscode](src/host/vscode/AGENTS.md); the window's page in [src/workbench](src/workbench/AGENTS.md)
- `test/shared.test.ts`: the RPC endpoint (replies, ordering, close), `when` clauses (every clause in the extension's manifest parses), keybindings (Document View's Cmd+B over Files, layouts, Windows chords, labels), contributions and menu order, webview URLs, quick input filtering
- `test/host-documents.test.ts`: the host's documents: Windows line endings kept and counted as VS Code counts them, `WorkspaceEdit` (overlaps refused), two source editors and the extension converging through `@codemirror/collab`, saving, reloading from disk only without unsaved changes, reverting; layered settings written with comments kept; a file opened again while open (KF-D79); places of a file while it is changed and not saved (KF-D125)
- `test/main-helpers.test.ts`: the webview resource-root check (`..`, Windows case and drives), the bootstrap put before a page's CSP, MIME types; thumbnails in a figure's proportions (KF-D74), the picture an agent (KF-D70) or the person (KF-D75) is shown; the login shell's environment, PATH entries, the app's data folder
- `test/extension-on-layer.test.ts`: the extension's own source activated on the layer with a fake workbench: its commands, views and editors; main.tex opened in Document View after the set-up prompt, its page, options and `document.load`; a file already open shown again in its one view; the raw source opened as a text editor on the same document; Send to Agent with the app's default `terminal` launch: a stand-in agent command run in a real pty in the project folder, the next request typed into the same terminal; a new paper opened in Editing (KF-D59); Send to Agent answered in the Agent tab, a paper set up for the agent after asking (KF-D60); the Settings page saying TeX is missing, its button opening the download page (KF-D119 v7), counting stored PDFs only when asked (KF-D124 v16); the paper's places in unsaved text (KF-D125 v31)
- `test/known-failures.test.ts`: app scenarios of docs/known-failures.md (KF-D54: Files and Review shown at start, ⌘B never hides Files, the start page's documents; KF-D55: Send to Agent and Settings once, above the document, no Split button, the right panel's tabs and buttons, ⌘J, where Review Threads opens; KF-D56: Document, PDF and Source in one place, what stays behind it, what a window opens on; KF-D60: what the chat shows of a run, the two models named, four tabs always in sight; KF-D61: the middle keeps room for its header; KF-D81: the agent's questions in the chat; KF-D114: an answer typed out; KF-D116: Send to Agent counts the person's changes; KF-D118: History after Threads; KF-D119: latexmk found on PATH as a shell finds it, what each system installs; KF-D125: where the Paper and Files lists stay scrolled, with the host as a window has it and a source editor's state)
- `test/paper.test.ts`: the left side's paper on fixture copies (titles, contents, marks where something waits, figures, references, versions, .tex files in no document: KF-D83), names and dates, the papers remembered between runs, and that `src/webview/theme.css` names only controls the extension's pages have
- `test/open-with.test.ts`: Markdown notes (KF-D61): the apps offered and remembered, Other…, what is refused, systems that cannot list apps, the notes listed on the left side
- `test/notes.test.ts`: notes added by hand, the folder's own view and pictures (KF-D76), a repository with much data around the paper (KF-D80), new files of any kind (KF-D83)
- `test/markdown-notes.test.ts`: a note shown formatted (KF-D75): where everything in it is (any text, as a property), links, keys, what is drawn around the cursor
- `test/new-paper.test.ts`: New paper (KF-D59): the folder and files made and compiled with real LaTeX, titles with special characters, math and Chinese, names taken, places gone or read-only, folder names, the last place remembered
- `test/agent.test.ts`: the built-in agent (KF-D60): whole rounds through Pi, the real CLI and a scripted model: requests, Stop, replacing its own suggestion, conversations over restarts, sub-agents on another model, instructions and memory and the file that takes them to another computer (KF-D68), no request finished unanswered (KF-D69), looking at pictures (KF-D70), what it will do when approved (KF-D71), its own mistakes shown quietly and suggestions nobody made (KF-D111, KF-D112), nothing recorded that names what is not there (KF-D113), answers held until checked (KF-D114), ids of a paper kept per person (KF-D115), the person's own changes checked (KF-D116), a revert checked (KF-D118), the scripts of a large repository (KF-D80), signing in, what each tool refuses, a paper never reviewed, paths taken out
- `test/agent-commands.test.ts`: commands the agent asks to run (KF-D81), really run in a shell, what a run did not reach (KF-D103) or left the same (KF-D112) and runs allowed ahead (KF-D104); `test/agent-skills.test.ts`: skills found, read and installed (KF-D82), with a stand-in GitHub
- `test/quitting.test.ts`: Save All, Don't Save and Cancel while the app quits (KF-D85), a quit while a file is being saved; `test/saving.test.ts`: text changed while its file is being written, two saves at once, a write that fails, a file another program changed too (which text it gets), closing and opening during a save, a drive that does not answer, files that are not UTF-8, behind links or gone, the text not chosen kept, in the host's documents and in the page (the unsaved mark, what closing asks and when); all of it in any order on a slow drive, with another program and another window writing, as a property: no text lost, nobody's change written over unasked, the file whole at any moment; `test/text-file.test.ts`: a file saved on a real disk: whole for a program reading it, its permissions, tags, day and links kept, as it was when the save fails, with a limit of time everywhere
- `test/secrets.test.ts`: the keys kept: encrypted or not at all, one window changing one at a time, read by Pi through the host
- `test/markdown.test.ts`: an agent's words read as safe parts (ids to open, tables, no HTML; no words lost, as a property)
- `test/command-code.test.ts`: Command Code (KF-D63): its list of models, kept for a start without a network, where each is asked, the conversation's id, refusals, the models of each plan (KF-D64)
- `test/account-models.test.ts`: only the models an account can use are offered (KF-D64): ChatGPT, an OpenAI key, OpenCode Go and Zen, changes, no network
- `test/agent-bundle.test.ts`: the engine bundled as the app ships it (KF-D62 to KF-D64): every way of signing in taken to its provider, the model it starts on, the name it asks under, in a process of its own (`test/support/built-engine.mjs`, a stand-in network)
- `test/support/scripted-pi.ts`: Pi with two scripted models and no network (`scriptedPi`, what each request asked and offered)
- `test/support/test-agent.ts`: the agent as a window sets it up, on a fixture copy (`testTools`, `testService`, `copyPaper`, `settled`)
- `test/support/fake-page.ts`: elements, the selectors asked for (others throw) and list scrolling as Chrome does it, enough to run the left side without a browser (`FakeElement`, `fakeGlobals`)
- `test/support/window-host.ts`: `windowHost`: a window's host on a folder without the extension, over a connection a test holds the page's end of
- `test/support/app-host.ts`: the host without Electron (`setUpHost` with a fake workbench and main process that record what they are told and press a dialog's first button, the pages it opens (`opened`); `waitForNote`); `vi.mock('vscode')` hands the extension its `api`

## Depends on / used by

Depends on the built extension (`npm run build` first) and, through it, on core. Nothing depends on the app.

## Build and test

`npm run build:app` (the repo build, then this package's), `npm run start:app -- <folder>` to open a folder from the repo, `npm run package:app` for `release/mac-<arch>/PalimTeX.app` (about 7 s). Unit tests run in `npm run check` (one file: npx vitest run packages/app/test/<file>); they need no Electron. To drive the real app: start it with `--remote-debugging-port`, `PALIMTEX_APP_DATA_DIR` and `PALIMTEX_MACHINE_DIR` set to temporary folders, on a temporary fixture copy; the page has `window.__palimtexWorkbench.run(command)`.

## Rules when changing here

- The extension runs unchanged: a missing VS Code API is added to the layer (src/host/vscode), not worked around in the extension.
- Every OS difference goes in `src/platform/`; shortcuts are written `CmdOrCtrl`; paths go through `path` and file URIs, never string joins with `/`.
- Webviews stay sandboxed iframes on their own `palimtex-webview://<id>` origin, loading files only inside their roots; the page reaches the main process only through the preload's channels.
- Pin dependencies exactly; the app's data lives in `<appData>/PalimTeX/desktop`, apart from core's records.
