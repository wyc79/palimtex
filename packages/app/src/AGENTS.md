---
name: app/src
description: The desktop app's processes (main, preload, extension host, webview bootstrap), and per-OS code; look here for windows, menus, URL schemes, IPC, the host's start-up or OS differences.
depends: electron, node-pty (through the layer), jsonc-parser, vscode-uri
---

## Owns / does not own

Owns the main process, the preload, the extension host's start-up and the views' first script. The `vscode` module itself is in [host/vscode](host/vscode/AGENTS.md); what the parts of the app share, their messages first, in [shared](shared/AGENTS.md); the built-in agent in [agent](agent/AGENTS.md); the window's page is in [workbench](workbench/AGENTS.md).

## What is where

- `main/main.ts`: the main process: single instance, folders from argv or the last session, one `ProjectWindow` per paper (its folder), the Papers window, figure thumbnails for the left side (only files inside the window's folder), the login shell's PATH, whether TeX is missing (the first window of each start says so, KF D119), IPC handlers (webview pages checked against the window's id prefix, popup menus, message boxes), `PALIMTEX_APP_DATA_DIR` for test runs, log at `<userData>/logs/main.log`
- `main/thumbnails.ts`: `thumbnailSize`: the size to ask for a figure's thumbnail in, in the picture's own proportions (KF D74); a raster's from core `readFigureInfo`, a PDF's from its page box; `pictureToLookAt`: a figure as a model can take it (KF D70); `pictureToShow`: as the person sees it (KF D75, D76)
- `main/window.ts`: `ProjectWindow`: the sandboxed window, its extension host (`utilityProcess` with a `MessageChannelMain` port to the page), the host's native requests (dialogs, clipboard, links, reveal), telling the host when it comes to the front, asking before closing with unsaved files (`will-prevent-unload`), but not while one is only being saved (`closeWaits`); a closed window's host ends once its files are saved (`stopHost`); `main/host-environment.ts`: the environment that host starts with, and how many files it reads at once
- `main/quitting.ts`: `Quitting`: a quit goes on after Save All and ends at Cancel (KF D85), and waits for files still being saved (`mayEnd`; no Electron, tested)
- `main/menu.ts`: `buildApplicationMenu`: PalimTeX, File (New Paper…, New File…, Papers, Open Paper…), Edit, View (Document, PDF, Source), Review (the extension's main commands and Add To-do), Window, Help; the window's own shortcuts are shown from `APP_KEYBINDINGS` (macOS registers them all the same)
- `main/protocols.ts`: palimtex-app://workbench/ (never cached) and `palimtex-webview://<id>/` (`registerSchemes`, `handleSchemes`): a webview's page with the bootstrap and theme put before its CSP (`injectIntoHead`) and its files only inside its roots (`isInsideRoot`); `WebviewContentRegistry`, `mimeType`
- `main/new-paper.ts`: New paper (KF D59): `createPaper` (the folder, main.tex, references.bib, core's `initProject`; never into a folder that is there), `titleSource` (a typed title as LaTeX), `savedSetting` (one of the person's settings, read before a window's host is there)
- `main/app-state.ts`: `AppStateStore`: the papers opened before (folder, title, when), open folders, window bounds, where the last new paper was put, the app a note was opened in last
- `main/open-with.ts`: `OpenWith`: a paper's Markdown file in another app (KF D61): the apps for it, the last used first, only files and apps it offered
- `main/secrets.ts`: `SecretStore`: the agent's sign-ins, each encrypted by the system (Electron `safeStorage`) or kept only until the app quits; one window changes one at a time
- `preload.ts`: `window.palimtex`: the allowed invoke channels and events, and the host's port handed to the page
- `host/main.ts`: the host entry (a utility process): transports, activation of the extension's dist/extension.cjs when the page is ready, its `HostReadyParams`
- `host/setup.ts`: what the host builds apart from its connections, shared with the tests: `setUpHost` (services and the `vscode` module), `provideVscodeModule` (`require('vscode')`), `createExtensionContext`, `disposeExtension`, `registerWorkbenchHandlers` (open editors, commands, files, documents, webview and terminal events), `projectDocuments` (the folder's documents: core's `scanRootCandidates`, then other .tex files and Markdown notes), `watchFolder`; `palimtex.app.texMissing`, which the Settings page asks (KF D119); `palimtex.app.showPicture`, a comment's picture over the window; what the extension's Refresh asks (`lookAtFiles`, `readLists`, `refreshSays`, KF D130); `palimtex.app.sideTabs` and `setSideTabs`, the person's choice of the right side's tabs, told to every open window; `withUnsaved` (the paper's places where they are in unsaved text, KF D125)
- `host/saving-by-itself.ts`: `SavingByItself`: when what is typed is saved without ⌘S (0.2): the person went somewhere else (`movedOn`, told by the page), or the set minutes passed with something unsaved; never while a suggestion is stored (`whileStoring`); a file it has to leave alone told once; joined to the window in setup.ts (`palimtex.app.saving`, `setSaving` for the Settings page).
- `host/other-text.ts`: `keepOtherText`: the text the person does not choose for a file another program changed too, kept as an earlier version (core's `keepFileText`), where this window lists that version under Compare with, and within 3 s (`isOtherTextKept`); `host/kept-texts.ts`: `KeptTexts`: such a text read beside its file as it is here now, with what it is and why it cannot be put back in words, and the file's own text kept the same way before it is (`makeRoom`)
- `host/files.ts`: `findFiles`: the folder's files for every list, the paper's and the scripts always among them however much data there is (KF D80), `HIDDEN`; `host/notes.ts`: notes made and copied in by hand (KF D76) and any new file (KF D83), in folders made when they are not there: `notesFolder` (the one Settings name first, KF D134), `createNote`, `addNotes`, `createFile`
- `host/paper.ts`: `PaperReader`: the paper as the left side lists it: each document's title, contents with what waits for review (`paperContents`), figures, bibliographies, versions and latest PDF, .tex files in no document (`unused`), all from core, read without blocking (`folderReader`); which documents it lists (`listedDocuments`), and the project of a file in the folder opened (`projectRootIn`)
- `host/agent.ts`: `setUpAgent`: the window's `AgentService` with its settings, told when they change on the Settings page (KF D128), the CLI and Pi loaded when needed; `palimtex.app.sendToAgent` (the extension's Send to Agent lands here), `agentReady` (asked before: tells the person when nobody can take it, KF D106), `askAbout` (Ask on a selection: `attachedPassage` cuts a long one, and the tab gets it; whether its file is saved is said as it is then and again as the question goes out, once what is saved by itself has been, `passageNow`) and `takenBack`; `MainCredentials` (Pi's keys, kept by the main process); its commands end with the host, which the main process ends by a signal (Windows has none: phase C); `host/references.ts`: `registerReferences`: `palimtex.app.references`, asked by the Settings page: the CLI looks for the PDFs of references, or records the person's answer, in its own process
- `platform/index.ts`: `PlatformServices`, `platformFor`, `currentPlatform`, `appDataFolder`, `withPathEntries`; `startCommand`, `endCommand` (a command of the agent with everything it starts, KF D81); `copyWhole` (a file with what the system keeps beside its content, for a save), `replacesOpenFiles`; `findProgram` (a command on PATH, as a shell finds it), `texMissing` and each system's `texDownload` (KF D119); which addresses the system is given (`isForSystem`), the pages of its settings among them (`settingsPages`, KF D185)
- `platform/posix.ts`: macOS and Linux: the login shell's environment (`parseEnvOutput`), shell, TeX and CLI folders, Mac title bar
- `platform/apps.ts`: opening a file in another app: what macOS lists for it (`macAppsFor`, `usableApps`), Windows' own question
- `platform/win32.ts`: Windows: PowerShell, MiKTeX and TeX Live folders, title bar overlay
- `webview/bootstrap.ts`: first script of every webview page: `acquireVsCodeApi`, host messages as `message` events, undo and redo keys kept in the page's text boxes (D133), other unhandled shortcuts and right-clicks and focus to the workbench, theme classes; `webview/find-in-view.ts`: `findInView`: ⌘F in this page only, which part of each page is looked through (the paper, a PDF's pages, the cards), `palimtex:looking` told to the review's lists, which unfold what has the words; `webview/keep-focus.ts`: `keepFocusWithin`: a page drawn again behind what the person is in does not take the focus (D133)
- `webview/theme.css`: the app's look of the extension's pages, put before each page's own styles: the `--vscode-*` variables in the window's colours, light and dark, VS Code's default webview styles, then each page restyled by its `data-action`, `data-group` and `data-info` names (controls shown elsewhere in the window are hidden, KF D55, D56); it sets `--ptx-look: calm`, on which the review list and the PDF's marks and boxes draw their quieter look (KF D58); VS Code's look of the pages does not change

## Depends on / used by

Main and host are Node (Electron); `shared/` is imported by every part, so it stays free of Node and DOM APIs except types. Built by ../scripts/build.mjs.

## Build and test

See ../AGENTS.md. Pure parts are tested in ../test; the main process and windows only by starting the app.

## Rules when changing here

- A new message gets its name in `shared/protocol.ts` and a handler on the other side in the same change; requests are answered, notifications are not.
- The page gets a new IPC channel only through `preload.ts`'s lists; a webview gets nothing from the main process directly.
- OS differences only in `platform/`.
