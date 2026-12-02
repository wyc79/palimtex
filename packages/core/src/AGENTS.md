---
name: core/src
description: The pure TypeScript review core (`@palimtex/core`) that owns the event log, project discovery, source partitioning and edits, anchors, comments and revisions, acceptance, staging sessions, history, the LaTeX index, verify and render, and submission copies; look here before adding any review logic.
depends: Node built-ins and `diff`; no other workspace package (`pdf-lib` only in the pdf subfolder)
---

## Owns / does not own

Owns the review state and logic shared by the CLI, extension and webviews; they call it rather than re-implement it.
PDF builds, archive, render folder, SyncTeX and PDF annotations live in `pdf/`; stored versions (build snapshots, the blob store, daily text versions, checkpoints) in `snapshots/`; submission profiles and Export Submission Copy in `submission/` (each its own catalogue). Commands live in the CLI package, UI in the extension and webview packages, tests in `../test/`.

## What is where

- `index.ts`: Node entry; `SCHEMA_VERSION`, `EXIT_CODES`, `ok` and `fail` envelopes; re-exports every module below
- `browser.ts`: browser entry (`@palimtex/core/browser`) for webviews; source ops, PDF text utils, LaTeX command parsers, the comment strippers, the status and to-do tests, `anchorSpan` and the format helpers below
- `events/index.ts`: hash-chained event log (single or per-user streams), lock, state projection, IDs; `readEvents`, `verifyChain`, `withEventLock`, `transact`, `projectState`, `createInitialState`, `nextId`, `resolveHistoryMode`, `isProcessAlive`, `LockError`, `EventLogError`
- `project/index.ts`: project root and root-file discovery, include graph (`buildTexGraph` reads through a given reader when one is passed; its one parser of include and bibliography commands with offsets, `findTexIncludes` (also TeX's `\input name` without braces), `findBibliographyCommands`, and of where an include is, `resolveTexGraphPath`), config, init; `findProjectRoot`, `discoverRootTex`, `buildTexGraph`, `initProject`, `hasProjectConfig`, `readProjectConfig`, `ensureProjectIdentity`, `consolidateNestedPalimtex`, `ProjectError`, `PROJECT_SKIP_DIRS` (folders every project walk skips), `LEGACY_RENDER_DIRS`
- `project/roots.ts`: main and supplement root documents in config, and the one resolver of a file's root document (`findRootTexForFile`: configured roots, then `% !TEX root`, then heuristics); `scanRootCandidates`, `listProjectRoots`, `getProjectRootConfig`, `setProjectRoots`, `updateProjectRoot`, `isBackupLikeDir` (backup, archive and `submission` copy folders), `hasDocumentClass`, `texRootMagicComment`, `rootRoleFromName` (the one main/supplement name test)
- `project/scratch.ts`: where builds compile (`palimtex/build/work/<job>` in a local project, the system temp folder for a cloud-synced one) and the scratch folders builds left behind; `isCloudSyncedPath` (also sessions' staging default), `buildScratchRoot`, `createBuildJobDir`, `removeBuildJobDir`, `listLeftoverBuildFolders`, `removeLeftoverBuildFolders`
- `project/strip-comments.ts`: browser-safe `%` comment removal; `stripComments` (one line), `stripCommentsFromText` (whole file or block), `blankCommentsInText` (keeps offsets)
- `source/index.ts`: re-exports the three browser-safe modules below
- `source/partition.ts`: lossless contiguous block scanner; `partition`, `Block`, `BlockKind`
- `source/inline.ts`: lossless inline tokenizer (math, cite, ref, label, format, macro, escape, comment); `tokenizeInline`
- `source/ops.ts`: hash-checked text edits (`SourceOp`); `makeOp`, `validateOp`, `applyOps`, `invertOp`, `transformOp`, `rebaseOp`, `findAllOccurrences`, `locateTextAnchor`, `rangesOverlap`, `offsetToLineCol` (the one offset to line and character), `OpError`
- `anchors/index.ts`: source and PDF anchors (a PDF anchor records its PDF file and document) and their rebasing; `createSourceAnchor`, `anchorFromLineRange`, `createPdfAnchor`, `createPdfOnlyAnchor`, `rebaseAnchor`, `withPdfDocument`, `describeAnchorLocation`, `findEnclosingSectionId`; `anchors/span.ts` (browser-safe): `anchorSpan`, where an anchor points now, else where it was made
- `revisions/types.ts`: record types `Comment`, `Revision`, `RevisionBatch`, `SessionRecord`, `AssetOp`, `BatchConflict`
- `revisions/status.ts`: browser-safe, the one definition of active (pending, draft, conflicting) and proposed (pending, draft) suggestions and closed comments; `isActiveRevision`, `isProposedRevision`, `isClosedComment`, `isHighlightComment`, `isActionableComment`, the status sets
- `revisions/todos.ts`: browser-safe; to-dos are comments (`annotationKind: 'todo'`, done = resolved); types and labels, the agent-suggested type (field or older `To-do (type):` prefix), and the note markers agents may not add to .tex or .bib; `isTodoComment`, `isOpenTodo`, `isDoneTodo`, `todoTypeLabel`, `normalizeTodoType`, `suggestedTodoTypeOf`, `findAddedNoteMarkers`, `TODO_TYPES`
- `revisions/index.ts`: rounds, comment lifecycle (to-dos people-only: create, `makeTodo`, reopen), proposals (agents' refused when they add notes, `refuseAddedNoteMarkers`), rejection, conflicts, the one check of suggestions against their files; `startRound`, `createComment`, `replyComment`, `resolveComment`, `reanchorComment`, `proposeRevisions`, `rejectRevision`, `supersedeRevisions`, `amendPendingRevision`, `checkRevisionsAgainstDisk`, `fitRevisionOps`, `detectRevisionConflicts`, `getDependencyGroup`, `formatRevisionDiff`, `ReviewError`
- `transactions/index.ts`: human acceptance with a WAL journal, crash recovery, asset staging; `acceptRevisions`, `acceptBatch` (the one batch accept for CLI and views), `batchPendingRevisions`, `recoverIncompleteTransaction`, `stageAsset`, `referenceExistingAsset`, `checkUnsavedBuffers`, `TransactionError`
- `sessions/index.ts`: isolated agent staging copies captured as revision batches (an agent capture adding notes is refused); `startSession`, `getSessionStatus`, `captureSession`, `discardSession`, `SessionError`
- `history/index.ts`: history search and agent context bundles; `searchHistory`, `getHistoryItem`, `buildContextBundle`, `getHistoricalSourceContext`, `validateAnchoredReplacement` (the one check of a replacement made on an older PDF; PDF View calls it), `validateHistoricalReplacement` (the same for a stored comment), `wrapUntrustedData`, `extractKeywords`
- `latex/commands.ts`: pure (browser-safe) LaTeX and BibTeX parsing, formatting, search; the one balanced-delimiter scanner `findBalanced`, `findIncludeGraphics`, `parseGraphicsPaths`, the one .bib scanner `scanBibtexBlocks`, `parseBibtexEntries`, `parseCitationCommand`, `formatCitationCommand`, `parseReferenceCommand`, `formatReferenceCommand`, `formatCitationDisplay`, `searchBibEntries`, `searchLabelEntries`, `skipWs`
- `latex/index.ts`: project-wide bibliography, label and package index; `buildLatexProjectIndex`, `discoverProjectBibliography`, `discoverProjectLabels`, `detectLatexPackages`, `graphicsTargetMatches`
- `latex/connect-bib.ts`: `connectBibliographyFiles` (proposes the bibliography command edit, records bib files on a root)
- `verify/index.ts`: deterministic checks (cite, ref, asset, malformed; an input only TeX Live has, found with kpsewhich, is not missing) and canonical, proposed and redline shadow compiles in a scratch folder removed afterwards (one step pipeline: `renderPdf` runs it on the calling thread, `renderPdfAsync` without blocking, with `onProgress` steps and cancel; `fromVersion` compiles a stored text version; `against` makes a Redline of the Original text against an earlier version; every Redline compares BibTeX reference lists through `.bbl` files); `verifyProject`, `renderPdf`, `renderPdfAsync`, `RenderProgress`, `detectLatexEngine`, `sanitizeLatexArgs`; its build steps for other scratch-folder work (submission copies): `copyTreeStep`, `runStep`, `runRenderStepsAsync`, `buildCompilerInvocation`, `renderOutputDirs`, `readBlgErrorSummary`
- `verify/redline-against.ts`: what a Redline against an earlier version compares with (a stored version, a build, a folder or .tex file, `git:<ref>`), its file-name label, where a document is in an earlier copy, and the git and BibTeX commands the render runs; `resolveRedlineAgainst`, `redlineAgainstLabel`, `locateAgainstRoot`, `recordedAgainst`, `bibliographyPasses`, `gitAgainstCommands`
- `verify/shadow-tree.ts`: what a build copies (no backup-like or render output folders, named in `skippedDirs`; only some files with `keepFile`) and the copy itself, synchronous or not blocking with a stall timeout and cancel, and one file read the same way (`readFileWatched`, daily text versions in VS Code); `listShadowTreeSync`, `listShadowTree`, `copyShadowTreeSync`, `copyShadowTree`, `readFileWatched`, `isCloudPlaceholderError`, `BuildCopyError`, `DEFAULT_COPY_STALL_MS`, `isCloudPlaceholderError`
- `verify/latex-runner.ts`: runs latexmk, falling back to direct engine passes; async runs report each run (`onRun`) and cancel kills the whole process tree; the first errors of a compile with their `l.<n>` lines (a render's `latexErrors`); `runLatexCompileSync`, `runLatexCompile`, `firstLatexErrors`
- `util/hash.ts`, `util/sha256-pure.ts`, `util/canonical-json.ts`: hashing; `sha256` (Node crypto), `sha256Pure` (no Node built-ins, for browser-safe code), `canonicalJson` (sorted-key JSON for hashing)
- `util/atomic-file.ts`: the one atomic writer, `writeFileAtomicSync` (temp file, fsync, rename with Windows retry), plus `renameWithWindowsRetrySync`, `sleepSync`. `util/format.ts`: browser-safe text for people, also used by the CLI, extension and webviews; `formatBytes`, `plural`, `errorMessage`
- `util/paths.ts`: the shared path helpers; `toPosix`, `isContained`, `fromProjectRel`, `resolveInsideRoot` (symlink-safe, caller supplies the error), `readFileInsideRoot` (reads a project file, or says why not), `stagedAssetPath`, `rootStorageKey` (a document's folder name in palimtex/build and palimtex/snapshots)

## Depends on / used by

Imports Node built-ins and `diff` (revisions, sessions). Used by `@palimtex/cli` and `@palimtex/extension` through the Node entry, and by `@palimtex/webview-doc` and `@palimtex/webview-pdf` through the browser entry (plus types).

## Build and test

Build with `npm run build` (core compiles to dist). Tests are in `../test/`; vitest aliases `@palimtex/core` to this source. One file: `npx vitest run packages/core/test/<file>`; everything: `npm run check`.

## Rules when changing here

- No VS Code, DOM or LLM dependencies: core builds and tests headlessly. Relative imports end in .js (NodeNext ESM).
- Partitioning stays lossless: `blocks.map(b => b.raw).join('') === source` and `tokens.map(t => t.raw).join('') === text` (fast-check properties in the tests).
- Allocate every ID (R001, C001, REV-001, BATCH-001, ANC-0001, SES-001, builds, CKP-001) with `nextId` inside `transact`, which holds palimtex/state/events.lock.
- Canonical .tex, .bib and image files change only through `acceptRevisions` with a human actor (or direct Editing mode); proposals, sessions, verify and render work on copies.
- `rebaseAnchor` updates `anchor.current` only; never mutate `anchor.historical`.
- Anything the browser entry re-exports must not import `node:` modules (hash with `sha256Pure`).
- Errors are classes with `code` and `exitCode` from `EXIT_CODES`; the CLI turns them into its JSON envelope.
