---
name: core/src/pdf
description: The PDF side of the core (build records and archive retention, the render folder, Proposed and Redline inputs, SyncTeX mapping, PDF text normalization, imported PDF annotations and notes saved inside PDFs); look here for anything about compiled or annotated PDFs.
depends: Node built-ins, `pdf-lib`, and sibling core modules (events, project, snapshots, revisions, anchors, source, latex, util)
---

## Owns / does not own

Owns what happens around a compiled PDF: recording and archiving builds, the rendered copies users see, mapping PDF points and selections to source, and PDF annotations.
Compiling (latexmk, engines, shadow worktrees) lives in `../verify/`; anchors in `../anchors/`; comments and revisions in `../revisions/`. The PDF View UI lives in the webview-pdf package.

## What is where

- `index.ts`: re-exports this folder for the core entry (native notes are re-exported there directly)
- `builds.ts`: build record types and stream keys; `PdfBuildRecord` (a rebuilt stored version has `rebuiltFrom`, a Redline against an earlier version `against`), `RedlineAgainst`, `PdfBuildType`, `pdfBuildStreamKey`, `newestStreamBuild` (a stream's latest PDF, never a rebuild or Redline against an earlier version while it has another build), `listPdfBuilds`, `selectPdfBuilds`
- `archive.ts`: publishing builds, retention and cleanup (also of scratch folders builds left behind, daily text versions past their window, and snapshots and blobs nothing uses; a live checkpoint's builds and snapshots are kept, its builds even against a forced cleanup), pins, viewer leases, status and restore, the PDF and SyncTeX of a build no record keeps (in palimtex/build/latest); `publishPdfBuild`, `keepUnrecordedBuildOutput`, `recoverPdfPublications`, `readPdfBuildPointer`, `planPdfArchiveCleanup` (also counts the snapshots and stored files cleanup would remove), `cleanupPdfArchive`, `setPdfBuildPinned`, `updatePdfArchiveSettings`, `acquireViewerLease`, `renewViewerLease`, `releaseViewerLease`, `listPdfBuildSummaries`, `getPdfBuildStatus` (through a given file reader; a Proposed or Redline build checked against the suggestions in memory, not a copy of the project), `getPdfArchiveStats`, `restorePdfBuildArtifacts`
- `render-folder.ts`: the user-facing render folder (latest copy, a Redline against an earlier version's own `<base>_redline_vs_<label>.pdf`, plus dated archive, `archive/<local day>/` by `localDateKey`), journaled folder moves, setup and Organize; `resolveRenderDir`, `projectRenderDir`, `writeLatestRenderedCopy`, `allocateRenderedArchivePath`, `isRenderedBuildType`, `moveRenderFolder`, `recoverRenderFolderMove`, `cancelRenderFolderMove`, `previewRenderFolderMove`, `planRenderFolderOrganize`, `organizeRenderFolder`, `pruneStaleRedlineCopies`
- `proposed-changes.ts`: the Proposed text: which suggestions make it up, the one applier of suggestions' ops to a file (also used by verify, archive status and acceptance), staged figures placed in a compile-root copy, whether a Redline is needed; `activeProposalRevisions`, `applyRevisionOps`, `applyRevisionsToFileText`, `groupRevisionsByCompileFile`, `compileRelPath`, `copyStagedAssets`, `hasPendingRedlineChanges` (through a given reader too), `eventsChangeProposedPdf`
- `documents.ts`: the one answer to which document (root .tex file) a PDF and a PDF comment are of: build record, viewer, file or folder name, or (older comments) a PDF with the same hash in the render and output folders, recorded as `comment.pdf_document_inferred`; which comments a document's PDF lists and which documents read a file; `resolvePdfDocument`, `matchPdfToRootDocument`, `findPdfByHash`, `buildDocument`, `pdfAnchorDocument`, `recordPdfCommentDocuments`, `selectCommentsForPdf`, `documentReadsFile` (both through a given reader too)
- `synctex.ts`: SyncTeX runs and parsing, PDF point to source (inputs in a build's scratch folder map by its layout, after the folder is gone or the project moved), PDF selection to anchor (with its PDF file and document; the quote is looked for first within the lines SyncTeX names for the selection's first and last boxes, then ±10 lines around, D27), source to PDF boxes; `runSynctexEdit`, `runSynctexView`, `runSynctexEditAsync`, `runSynctexViewAsync`, `resolveSourceOffsetsToPdfBoxesAsync` (without blocking, stopped after a timeout; anchoring and locating also take a reader and an edit runner), `parseSynctexEditOutput`, `parseSynctexViewOutput`, `applyMaxLineHeightGuard`, `mapSynctexInputToProjectRelPath`, `locatePdfPointInSource`, `anchorPdfSelectionToSource`, `resolveSourceOffsetsToPdfBoxes`, `buildTexProcessEnv`, `collectProjectTexFiles`
- `text-utils.ts`: browser-safe PDF text normalization and quote-to-source alignment (`\\`, `\\[2pt]` and `\newline` read as a space; font, size, colour and spacing commands with their arguments as nothing, D27); `normalizePdfSelectionText`, `expandLigatures`, `rejoinHyphenatedWords`, `detectColumnBands`, `filterLinenoMarginItems`, `orderColumnAwareItems`, `stripLatexWithOffsetMap`, `alignNormalizedQuoteToSourceWindow`, `alignQuoteWithinLines`, `findQuotePassages`, `findBlockAtLine`, `MAX_LINE_HEIGHT_PT`
- `anchor-candidates.ts`: the passages an undecided PDF comment's quote matches (ambiguous, or PDF-only with candidates) and someone's choice of one, recorded as `comment.reanchored` with the choice (D27); `needsAnchorChoice`, `listCommentAnchorCandidates`, `chooseCommentAnchorCandidate`
- `annotations.ts`: imports annotations from externally annotated PDFs as comments with provenance and dedupe; `parseExternalPdfAnnotations`, `importExternalPdfAnnotations`, `parsePdfDate`, plus PDF object helpers used by native notes
- `compare.ts`: a copy's PDF against the Original PDF of its document: page counts (pdf-lib), then the words on each page in content stream order through `pdftotext` when it is on PATH (else `pages-only`, said so); `comparePdfText`, `PdfTextComparison`
- `native-notes.ts`: standard notes stored inside PDFs PalimTeX does not build, to-dos among them (Subject `To-do`, keys PalimTeXKind Todo and PalimTeXTodoType, a `TODO(type):` prefix; done is the review state Completed; an agent's tag is the key PalimTeXSuggestedTodo); `classifyNativePdfTodo` (the one to-do parser), `listNativePdfNotes`, `addNativePdfNote`, `makeNativePdfTodo`, `replyNativePdfNote`, `editNativePdfNote`, `resolveNativePdfNote`, `resolveNativePdfNotes`, `deleteNativePdfNote`, `deleteNativePdfNotes`, `nativeNotesBackupPath`, `PdfNotesError`

## Depends on / used by

Imports `pdf-lib` (annotations, native notes) and core modules in `../events/`, `../project/`, `../snapshots/`, `../revisions/`, `../anchors/`, `../source/`, `../latex/` (browser-safe parsers) and `../util/`. Never imports `../verify/`.
Used by `../verify/` (publishes builds after compiling; builds Proposed text), `../submission/` (the proof of a copy), by `../transactions/` (`applyRevisionOps`), by events and history (build record types), by the CLI and extension through `@palimtex/core`, and by the webviews through `@palimtex/core/browser` (text utils only).

## Build and test

Built with the core (`npm run build`). Tests: `pdf-archive`, `pdf-synctex`, `pdf-locate`, `pdf-annotations`, `pdf-comment-records`, `native-notes`, `render-folder`, `redline-changes`, `redline-against`, `submission` (the comparison) in the core test folder; run one with `npx vitest run packages/core/test/<file>`, all with `npm run check`.

## Rules when changing here

- No VS Code, DOM or LLM dependencies; relative imports end in .js; `pdf-lib` is the only PDF library; an external PDF tool (`pdftotext`) is optional, found on PATH, and its absence is said.
- Publishing, archive cleanup, leases, restores and render-folder moves run under the build-publish lock (palimtex/state/build-publish.lock via `withEventLock`); build IDs come from `nextId` inside `transact`.
- Only Original (canonical) and Redline PDFs are copied into the render folder; Proposed builds stay internal (`isRenderedBuildType`).
- The render folder must be inside the project and outside PalimTeX's own state, history, snapshot, build and staging folders.
- The PDF text utils are re-exported by the browser entry: keep them free of `node:` imports.
- A PDF comment records its PDF file and document when made; an older one gets its document only as a new event (never edit `historical`). Never hash PDFs under palimtex/build (hundreds of builds); hashes are cached per size and modification time.
- Uncertain PDF-to-source mappings stay `ambiguous` or `pdf_only`; never invent a source span. SyncTeX boxes taller than `MAX_LINE_HEIGHT_PT` are guarded.
- Native notes refuse to write when the PDF changed since it was read (`PDF_CHANGED`) or is signed (`PDF_SIGNED`), and keep one backup per PDF.
