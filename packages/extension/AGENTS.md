---
name: extension
description: The PalimTeX VS Code extension package: its manifest, bundling and VSIX scripts, icon, and contributed commands and settings; look here to bundle, package, or add a command or setting.
depends: @palimtex/core, @palimtex/webview-doc, @palimtex/webview-pdf (bundled in by esbuild); vscode at runtime
---

## Owns / does not own
Owns the manifest, the build and packaging scripts, the media, and the contributions below (commands, then settings). Review logic lives in packages/core.
Host code is catalogued in `src/AGENTS.md`, tests in `test/AGENTS.md`; the Document and PDF webviews are packages/webview-doc and packages/webview-pdf.

## What is where
- `package.json`: manifest: activation events, custom editors, sidebar view, commands, keybindings, menus (the `palimtex.addTodo` submenu in both views' right-click menus, contributed once with one `when`: VS Code warns about a repeat, D12; Send to Agent… on the views' title bars), settings
- `tsconfig.json`: composite build of src into dist; references core, webview-doc, webview-pdf
- `scripts/bundle.mjs`: esbuild bundles of the host (CJS, vscode external) and the doc, pdf, sidebar and settings webviews (KaTeX fonts inlined in the first three); copies the PDF.js worker; lists every shipped file in dist/bundle-manifest.json
- `scripts/package-vsix.mjs`: stages the files named in dist/bundle-manifest.json plus the icon and runs vsce to make palimtex.vsix
- `scripts/refresh-stable-copy.mjs`: copies package.json, media and the files named in dist/bundle-manifest.json into .worktrees/stable-extension-<commit> (`-modified` with uncommitted changes) so a window keeps one build; prints and (given a folder) runs the `--extensionDevelopmentPath` launch with `code` on PATH, else the VS Code app's own command line, or PALIMTEX_CODE; lists older copies
- `media/palimtex-icon.svg`: activity-bar icon for the PalimTeX Review container

## Contributions
- palimtex.findInView: Find in View (Document View right-click menu)
- palimtex.openSettings: open the Settings page (gear on the sidebar title, after Send to Agent… and Review Threads; at its Agent section with `agent` as its argument, D128)
- palimtex.openSettingsHere: PalimTeX Settings… in both views' right-click menus (not in the palette)
- palimtex.addTodoVerify, addTodoEvidence, addTodoWrite, addTodoCustom: Add To-do ▸ Verify, Add evidence, Write more, Custom… (both views' right-click menus and the palette): the comment box with the To-do switch on
- palimtex.showTodos: show the sidebar's To-dos filter (the desktop app shows its To-dos tab instead)
- palimtex.addCheckpoint: Add Checkpoint… (palette): a name and an optional note, then every document's text, figures and PDF; palimtex.addCheckpointHere: the same in both views' right-click menus, for the view's project (not in the palette; left out for a PDF PalimTeX did not build, context key `palimtex.pdfReaderMode`)
- palimtex.putBackRemoved: Put Back Removed Versions… (palette, and Put Back… on the Settings page): a list of the PDFs and text versions that cleanups removed and that are not deleted yet
- palimtex.sendToAgent: Send to Agent… (the sidebar's, PDF View's and Document View's title bars, the palette): the sidebar's list of comments and replies no agent has had, for the whole project or the document in front, then one request and the agent started (KF D31)
- palimtex.refresh: Refresh (the palette, and the Refresh button on the sidebar's toolbar; the app's button and ⌘R, a key VS Code uses itself): looks for co-authors' comments and changed text now (KF D130). palimtex.openReviewThreads: Review Threads (the sidebar's title bar, the palette): every comment thread of the project on one page in the editor area, with filters
- palimtex.makeProposedOriginal: Make the Proposed PDF the Original (the palette; PDF View's Make Original… on a Proposed PDF): asks first, accepts the suggestions the Proposed PDF in front shows, and records that same PDF as the document's newest Original
- palimtex.chooseRootDocuments, setPdfHistory, connectBibliography: choose main and supplementary documents; keep PDF versions or only the latest for this document; connect bibliography files to a document
- palimtex.initializeProject, openDocumentView, openRawSource, renderPdf: initialize the current project; open a .tex file in Document View; jump to the raw LaTeX source; render the PDF
- palimtex.exportSubmission: Export Submission Copy… (palette, and Export… on the Settings page): a venue profile and a document (or passed: a file of it or the project folder, and the profile's name), then the copy, its figure checks and proof in the PalimTeX output, and Open Folder
- palimtex.redlineAgainst: Redline Against Earlier Version… (a document's current text against a stored version, past build, folder or .tex file; takes a file of the document and the earlier version as arguments)
- palimtex.openPdfView: open PDF View
- palimtex.importPdfAnnotations: import annotations from an external PDF
- palimtex.runVerification: run deterministic verification
- palimtex.startRound, completeRound: start a review round, complete the active one
- palimtex.chooseRenderOutputDir: set the render output folder (Explorer folder menu); the current folder, or one still inside palimtex/, runs Tidy first
- palimtex.tidyProjectFolders: Tidy Project Folders (palette): every change in a modal, then the older shape tidied into the one shape (KF D44). palimtex.consolidateStores: merge PalimTeX folders further down into the project's, after showing what changes
- palimtex.doc.toggleBold, toggleItalic, toggleUnderline, undo, redo: in Document View (Cmd/Ctrl+B, I, U, Z; redo Cmd+Shift+Z, Ctrl+Y, Ctrl+Shift+Z)
- palimtex.authorName (setting): not used any more; taken over once as the display name, which PalimTeX Settings changes
- palimtex.renderOutputDir (setting): deprecated and no longer read (the render folder is `renderDir` in palimtex/config.json)
- palimtex.pdfOpenMode (setting): builtin PDF View (default) or the OS viewer
- palimtex.autoRefreshProposedPdf (setting): rebuild the Proposed PDF after every suggestion change (default off since KF D8: PDF View says it is outdated and Recompile PDF rebuilds it). palimtex.showAgentChanges (setting): when an agent's suggestions land, open (default) the Proposed PDF beside the editor with each change marked, notify first, or off (KF D22)
- palimtex.pdfArchiveRecentBuilds (setting): recent builds kept per root and build type (default 10)
- palimtex.pdfArchiveDailyCanonicalDays (setting): days keeping one canonical build per day, for builds from before daily text versions (default 30)
- palimtex.pdfArchiveCleanup (setting): automatic (default) or manual archive cleanup
- palimtex.agentLaunch, palimtex.agentCommand (settings): how Send to Agent reaches the agent: a new Claude Code chat in the window with the request's prompt in its box (default; the terminal without Claude Code), a "PalimTeX agent" terminal running the command (default `claude`) with the prompt, the prompt copied, or none (only recorded); in the desktop app its own agent (`app`, its default); chosen in the Settings page's Agent section (D128); palimtex.colors (setting): the colours of changes, comments and to-dos a person chose, set on the Settings page, a paper’s own settings left out (D132)
- palimtex.allowShellEscape, palimtex.engine (settings): allow shell-escape flags from LaTeX Workshop recipes (default off); the engine of every build: auto (default: the document, then the recipe, decides; KF D15), pdflatex, xelatex or lualatex

## Depends on / used by
Bundles pull core, webview-doc and webview-pdf in from their src via an exact-match alias; VS Code loads the bundled host from dist. The root scripts bundle:extension, package:vsix and refresh:extension (after a build) run the three scripts.

## Build and test
`npm run build` (tsc -b, then bundle:extension into dist); `npm run check` runs every test; `npm run package:vsix` makes the VSIX; `npm run refresh:extension [-- <folder>]` makes a frozen copy (tested by test/refresh-stable-copy.test.ts).

## Rules when changing here
- A new command needs both a commands entry here and a registerCommand call in the host; host.test.ts checks the ids and settings defaults.
- Do not add a workspaceContains activation event; the host test forbids it. A new webview bundle also needs its files in REQUIRED_FILES.
