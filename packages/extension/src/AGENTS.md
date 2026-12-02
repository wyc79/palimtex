---
name: extension/src
description: The VS Code Extension Host and its small webviews (review sidebar, Settings page); look here for commands, Document View and PDF View hosting, renders, project setup and sidebar or settings UI.
depends: @palimtex/core, @palimtex/webview-doc and @palimtex/webview-pdf (protocol types and helpers), vscode
---

## Owns / does not own

Owns activation, command handlers, the Document View and PDF View custom editors, the sidebar and Settings page.
Review state, revisions, renders and file writes belong to packages/core; the Document View and PDF View browser code belongs to packages/webview-doc and packages/webview-pdf.

## What is where

- `extension.ts`: activation entry; registers Document View (to-dos from its comment box; a clicked highlight or suggestion reveals its sidebar card; each suggestion sync answered with what it stored, D9), PDF View, sidebar, commands (Add To-do, Settings…, Show To-dos, Add Checkpoint… and its right-click form for a view's project, Export Submission Copy…, card locate) and buffer/event watchers; the first use of a set-up project (activation, a view or the sidebar showing it, a save) touches its checkpoints (`activate`, `deactivate`)
- `archive-settings.ts`: copies archive settings set in VS Code into the project config before renders and cleanup; the one Clean Up Now prompt and notice for PDF View and the Settings page: archived PDFs, leftover build folders, stored versions nothing uses (`syncArchiveSettings`, `cleanUpArchiveNow`, `describeOtherLeftovers`, `ARCHIVE_VSCODE_KEYS`)
- `buffer-sync.ts`: records unsaved editor buffers so CLI and agent writes refuse stale files (`EditorBufferRegistry`)
- `bulk-review.ts`: resolve or delete all listed comments, accept or reject all listed suggestions (`runBulkReview`, `BulkReviewAction`)
- `checkpoints.ts`: checkpoints in VS Code: the automatic return checkpoint on a project's first touch this session with its notice (text changed meanwhile or not), checkpoint PDFs built in the background behind the render progress notification, Add Checkpoint… and History's Save as checkpoint (input boxes); project files read only through core's `AsyncProjectFileReader` (`CheckpointService`)
- `compile-manager.ts`: LaTeX Workshop recipe detection, Workspace Trust check, the one compile config for Render PDF and PDF View builds, debounced shadow builds (a caller's signal cancels them too) and builds run apart (a rebuilt stored version), PDF build selection and viewer leases (`detectLatexWorkshopRecipe`, `checkCompileTrust`, `resolveCompileConfig`, `ShadowBuildManager`, `PdfBuildSelection`, `coreViewerLeaseClient`)
- `dictation.ts`: per-platform OS dictation command and trigger (`buildOsDictationCommand`, `triggerOsDictation`). `event-watcher.ts`: tails the shared and per-user event logs for events appended by CLI, agents or collaborators (`EventLogTailer`)
- `figure-bridge.ts`: figure inserts through core revisions and asset staging; image, table-input and pending-image lookup for Document View (`insertFigureTransaction`, `listProjectImages`, `resolveDocumentImageFiles`, `resolveDocumentTableInputs`, `resolvePendingFigureImages`)
- `outline.ts`: ordered outline of included files and section headings for Document View navigation (`buildManuscriptOutline`)
- `pdf-overlays.ts`: places the given comments (the PDF's document's) and pending revisions on PDF pages via SyncTeX, not resolved comments or settled suggestions (D10); to-do pin markers (`resolvePdfOverlaysForState`, `todoPinFields`)
- `pdf-reader-mode.ts`: shows notes stored inside a PDF PalimTeX did not build as comments, to-dos and pins (none for resolved ones, D10); the sidebar's actions on them as PDF View messages (`notesToComments`, `notesToOverlays`, `readerMessageFor`)
- `pdf-view.ts`: PDF View custom editor and Render PDF panel: PDF.js webview, pins of the document shown (core's `selectCommentsForPdf`; older ones first get theirs recorded), a pin click revealing its sidebar card (comment and suggestion actions are the sidebar's; only a reader-mode PDF's notes are saved here), right-click Add Checkpoint… (none in reader mode, which sets the `palimtex.pdfReaderMode` context key while in front), to-dos (also saved in reader-mode PDFs), the reader-mode PDF in front whose notes the sidebar lists, showing a comment at its page, version history with the document's checkpoints and daily text versions, Rebuild this version and Save as checkpoint, a Redline against an earlier version built and shown apart (History's Redline against this version, the palette command), builds behind the render progress notification (`PalimtexPdfViewManager`, `PdfViewHostCallbacks`)
- `project-initialization.ts`: consent gate before creating the palimtex store, root choice, setup-required page (`ProjectInitializationGate`, `initializeExtensionProject`, `obviousProjectRoots`, `buildProjectSetupRequiredHtml`; core's `hasProjectConfig` says whether a project is set up)
- `render-progress.ts`: the one progress notification for Render PDF and PDF View builds (current step, seconds elapsed, Cancel) and step times in the PalimTeX output channel (`withRenderProgress`, `describeRenderStep`, `RenderStepLog`, `palimtexOutputChannel`)
- `render-folder.ts`: project render folder setup, Set Render Output Folder moves, interrupted-move prompt (`resolveProjectRenderFolder`, `hasRenderFolder`, `ensureRenderFolder`, `chooseRenderFolder`, `offerPendingRenderMove`)
- `text-versions.ts`: takes the daily text versions of a project's documents after saves without blocking the host (core's `recordDailyTextVersionsAsync`; a file that stalls or is cloud-only skips that document's version and is named in the PalimTeX log), at most once a minute per project, and when the extension stops (`DailyTextVersionScheduler`)
- `redline-against.ts`: PalimTeX: Redline Against Earlier Version…: which document (a file's, else asked) and which earlier version (its checkpoints, daily versions and past builds, or a folder or file) (`chooseRedlineAgainst`, `pickRedlineAgainst`, `redlineAgainstChoices`)
- `submission-export.ts`: PalimTeX: Export Submission Copy…: which profile (given, the only one, or picked) and document, the export behind a progress notification with Cancel (the compile config of renders), the report in the PalimTeX output and a summary with Open Folder (`exportSubmissionCopy`, `describeSubmissionStep`, `formatSubmissionReport`, `summarizeSubmissionReport`)
- `review-prompts.ts`: prompts and review actions shared by the views (`startDictation`, `confirmBulkReview`); accepting a batch, a card's suggestions or Accept all saves their unsaved files first (`acceptBatchFromView`, which says when nothing is pending, `acceptRevisionsFromView`, `saveFilesOfSuggestions`)
- `root-documents.ts`: main and supplement picker in one quick pick; PDF history and bibliography commands; the document a command acts on (`pickProjectRoots`, `chooseRootDocuments`, `setDocumentPdfHistory`, `connectBibliography`, `rootTexForFile`, `resolveRootDocument`, `initialDocumentChoices`, `rootsFromChoices`)
- `sidebar-provider.ts`: webview view provider for the Unified Review Sidebar, the one list of comments, to-dos and suggestions; runs its actions through core (reply, edit, bulk, Make To-do, locate, a suggestion's Edit), a reader-mode PDF's notes through PDF View, and reveals the card of a PDF pin or of what was clicked in Document View (`PalimtexSidebarProvider`, `SidebarHostCallbacks`)
- `workspace-bridge.ts`: maps source ops to VS Code line/column edits (core's `offsetToLineCol`); checks suggestions against the editor text after an edit through core's `checkRevisionsAgainstDisk` (`sourceOpsToLineColEdits`, `reconcileExternalTextChange`)
- `settings/panel.ts`: Settings page host: project settings to the project config (Text Versions: checkpoints renamed, kept and deleted through core; submission profiles saved through core, Export… running the command), personal settings to VS Code (`openSettingsPanel`, `refreshSettingsPanel`, `SettingsPanelDeps`)
- `settings/protocol.ts`: Settings page state and message types (`SettingsState`, `SettingsCheckpointRow`, `SettingsHostToWebviewMessage`, `SettingsWebviewToHostMessage`); `settings/styles.css`: its styles
- `settings/webview.ts`: browser code that renders the Settings page, its submission profile editor too (`mountSettingsWebview`)
- `sidebar/css.d.ts`: module declaration so webview code can import CSS files; `sidebar/styles.css`: sidebar styles
- `sidebar/model.ts`: builds the sidebar snapshot from core state: where each card is from (core's `describeAnchorLocation`), which documents list it (core's `selectCommentsForPdf`), From another PDF, highlights, to-do counts, a reader-mode PDF's notes, how well each comment is anchored, suggestions' documents (core's `documentReadsFile`), group, conflict reasons and editable text (Document View's `buildRevisionCards`); settled suggestions, accepted too, for the Resolved group (D10); duplicate comments not conflict reasons (D13); where clicking a card goes (`buildSidebarSnapshot`, `commentLocateTarget`)
- `sidebar/protocol.ts`: sidebar snapshot item and message types (`SidebarSnapshot`, `SidebarCardRef`, `SidebarHostToWebviewMessage`, `SidebarWebviewToHostMessage`, `SidebarPdfNoteMessage`)
- `sidebar/webview.ts`: browser code for the sidebar tabs: open items (filters incl. To-dos, From another PDF, Highlights and a document, which covers suggestions too; anchor badges, to-do checkboxes, reply and edit boxes, Resolve/Delete/Accept/Reject all, Make To-do, click to locate, a pin's card revealed, the reader-mode PDF's notes group, suggestion cards with conflict reasons, Accept/Reject group and an Edit box on Document View's snippet editor; last, the folded Resolved group of resolved comments and settled suggestions, D10; duplicate comments named apart from conflicts in the alert, D13), verify, history: rounds and search (`mountSidebarWebview`)

## Depends on / used by

Host files import @palimtex/core and the vscode API; the webview.ts files import their protocol types and CSS, and the sidebar's also the snippet editor from @palimtex/webview-doc and KaTeX's CSS.
The bundle script builds the host to dist/extension.cjs and each webview to its own browser bundle; the tests in ../test import these modules.

## Build and test

`npm run build` (tsc -b, then bundle); `npm run check` for lint, types and all tests; one file: npx vitest run packages/extension/test/<file>.

## Rules when changing here

- Dependencies point one way: this host imports @palimtex/core; core never imports vscode or DOM code.
- Comments, suggestions and figure inserts go through core (`createComment`, `proposeRevisions`, `stageAsset`, `acceptRevisions`); no parallel pipeline and no direct canonical writes outside acceptance or Editing mode.
- Webviews and host talk only through the message types in the protocol files here and in webview-doc and webview-pdf.
- Do not create project state on activation or ordinary edits; ask through `ProjectInitializationGate` first (activation tests).
- Run `resolveCompileConfig` (which runs `checkCompileTrust`) before compiling; shell escape stays off unless the allowShellEscape setting is on.
- Relative imports use .js extensions; a new command also goes in the package manifest.
