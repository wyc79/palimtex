# Feedback Backlog (2026-11-30)

This backlog covers user feedback from real use on a Google Drive manuscript with a main and a supplementary document. It has four sources:

- the agreed multi-root steps (**M1–M4**);
- nine requests (**#1–#9**);
- eleven reported problems (**P1–P11**);
- five later requests (**#10–#14**);
- one more request (**#15**): buttons in both views to resolve or delete all comments, and accept or reject all suggestions;
- five problems with PDF comment records found while an agent worked through them (**P12–P16**).

Every cause below was checked against the code on `main` at `d30f55b`, and P4 also against the project's event log. Sizes: **S** is under half a day, **M** is one to two days, **L** is several days.

## Recommended order

| # | Workstream | Items | Size | Why this position |
|---|---|---|---|---|
| A | Stop the Proposed rebuild loop | P4 (host side) | S–M | **Done** (`m5/proposed-refresh-loop`). It had filled the archive with 40 identical Proposed builds in about 5 minutes (56 MB on Drive). |
| B | Quick fixes | #3, #2 (native find), P6, P7+P8, P10 | S each | **Done** (`m5/quick-fixes`). |
| I | PDF comment records an agent can use | P12–P16 | S–M | **Done** (`m5/pdf-comment-records`). |
| G | Comment parity in PDF View, plus bulk actions | #10, #12, #13, #14, #15 | S each | **Done** (`m5/pdf-view-parity`). |
| C | Main and supplementary documents (roots) | M1–M4, #9, P5, #7, #8 | L overall | **Done** (`m5/multi-root`), except M3 (optional). |
| D | Session capture | P9, P3, P11 (P10 in B) | M | **Done** (`m5/session-capture`). |
| E | Figures in Document View | P1, P2, #1 | M | **Done** (`m5/docview-figures`). |
| F | Precise PDF ↔ source mapping | #4, #5, #6, P4 (webview side) | M–L | **Done** (`m5/pdf-precision`). |
| H | Comment on any PDF, saved in the PDF | #11 | L | **Done** (`m5/pdf-reader-mode`). |

## A. Stop the Proposed rebuild loop

**P4. The PDF preview keeps reloading and the scroll position jumps.** Confirmed.

- **Evidence:** `palimtex/history/users/system-palimtex-render.jsonl` holds 40 `pdf.build_published` events for `proposed` with the same `proposalFingerprint` (`ea17716d…`) and `sourceStateHash` (`c847d675…`). They came about 8 seconds apart, from 06:45 to 06:47 UTC.
- **Cause:**
  1. The event tailer callback calls `scheduleProposedAutoRefresh` on any new event (`packages/extension/src/extension.ts:289-293`).
  2. Each Proposed build appends `pdf.build_reserved` and `pdf.build_published`, which fire the tailer again. Then an 800 ms debounce runs (`compile-manager.ts:237-268`), then another build.
  3. Each finished build posts `pdf.load` (`pdf-view.ts:412`). The hash always differs because `SOURCE_DATE_EPOCH` is not set (`core/src/pdf/synctex.ts:45-54`).
  4. Comment events also trigger a full rebuild, and `proposeReplace` schedules twice (`pdf-view.ts:954` plus the tailer).
- **Fix:**
  - Auto-refresh only on events that change proposed text (`revision.*`, `batch.*` acceptance, asset staging). Never on `pdf.*` or comment events.
  - Skip the build when the displayed build already has the same `proposalFingerprint` and `sourceStateHash`.
  - In `openRenderedPdf`, reassign `webview.options` only when `localResourceRoots` actually changes (`pdf-view.ts:1153-1156`). Do not post `pdf.load` for the build that is already displayed.
  - Set `SOURCE_DATE_EPOCH` for reproducible output, which can be done separately.
  - Add a regression test: publishing a build must not schedule another one.
- **Done** (`m5/proposed-refresh-loop`):
  - Background refresh now builds only when the new events include a `revision.*` event (`eventsChangeProposedPdf` in `core/src/pdf/proposed-changes.ts`). The extension's event tailer passes its events to `scheduleProposedAutoRefresh`.
  - Showing the build that is already on screen posts a state update instead of `pdf.load`.
  - `webview.options` is replaced only when the resource roots change. A PDF folder inside the project no longer adds a new root for every build.
  - Tests: one wires a real `EventLogTailer` to the manager, and one checks reopening the displayed build. Both failed before the fix.
- **Not done here:**
  - `SOURCE_DATE_EPOCH`;
  - comparing proposal fingerprints before compiling (not needed once only suggestion events trigger builds);
  - the webview-side scroll fixes, which remain under F.
- **Archive cleanup:** on the affected project, the existing cleanup would remove 30 of the duplicate Proposed builds (42.9 MB of 62.9 MB archived). The 10 most recent stay under `retention.recentBuilds: 10`.

## B. Quick fixes

**Done** (`m5/quick-fixes`):

- **#3:** a tie `~` projects as an `escape_char` atom. It renders as a plain non-breaking space (`palimtex-tie`) and serializes back to `~`.
- **#2:**
  - `enableFindWidget` is on for both custom editors and both PDF panels.
  - **PalimTeX: Find in View** is in the Document View right-click menu (`webview/context`).
  - The PDF menu has **Find…**, which posts `pdf.find`.
- **P6:** `status` reads `rootTex` from `config.json` and adds `rootTexExists`.
- **P7/P8:** `verify` resolves `\includegraphics` from the root `.tex` folder first. `--compile` copies that folder and runs latexmk inside it.
- **P10:** `captureSession` accepts `commentIds`, validated like proposals, and CLI `session capture` accepts `--comment <ids>`. The skill references document it.

- **#3. `~` shows up literally ("Section~3")** (S).
  - Cause: `normalizePlainTextWithMap` (`webview-doc/src/projection.ts:73-94`) passes `~` through unchanged. Raw and table previews already convert it (`inline-views.ts:25-37`).
  - Fix: map `~` to U+00A0 one character for one, so the offset maps are unchanged. Map U+00A0 back to `~` in `serializeInlineNodes` (`projection.ts:395`) so it produces no diff and the source stays lossless. `\~` is a separate escape token, so it is unaffected.
- **#2. Search in both views (quick version)** (S).
  - Cause: no panel sets `enableFindWidget`. That covers `pdf-view.ts:1126-1130` and `:1177-1181`, and the custom editors in `extension.ts:1170-1175`. The PDF webview's custom menu has only "Add Comment Here" (`webview-pdf/src/webview.ts:344-349`).
  - Fix:
    - Set `enableFindWidget` on both panels and both custom editors.
    - Add a right-click **Find…** item that runs `editor.action.webvieweditor.showFind`.
    - Limits: matches that span lines or hyphenation are missed. A custom search bar (M) is a later option, tracked under F.
- **P6. `palimtex status` shows `rootTex: null`** (S).
  - Cause: status returns `state.rootTex` (`cli/src/index.ts:401`), which only the CLI `init` event sets. Extension setup and later edits to `config.json` are never read back.
  - Fix: read roots from the config through `discoverRootTex` now, and from the roots list after C.
- **P7 + P8. `verify` resolves paths from the project root** (S–M, one shared fix).
  - P7: `assetExists` (`core/src/verify/index.ts:381-412`) tries only paths relative to the project root plus `\graphicspath`. It never tries the root `.tex` file's folder, so every figure in the root's `figures/` subfolder is reported missing.
  - P8: `verify --compile` copies the whole project and runs latexmk with `cwd` at the project root and `targetTex: <subfolder>/<root>.tex` (`:712`, `:736-745`). The `.cls` file next to the main `.tex` is not found.
  - Fix:
    - Split the root into a compile folder and a file name, as rendering already does with `findRootTexForFile`.
    - Resolve assets relative to the compile folder.
    - Compile with `cwd` set to the compile folder, reusing `populateShadowTree`.
- **P10. Capture can't link its revisions to comments** (S).
  - Cause: `CaptureSessionOptions` has no comment field, and `commentIds: []` is hardcoded (`core/src/sessions/index.ts:534`, `:555`). Proposals already support `commentIds` with back-links (`events/index.ts:800-808`).
  - Fix: add `commentIds` to the capture options and the CLI `session capture --comment <ids…>`, validated as proposals are.

## C. Main and supplementary documents (roots)

**Done** (`m5/multi-root`):

- **M1:**
  - `config.roots` (`path`, `role` main/supplement, optional `history` and `bib`), with `rootTex` kept as the main one.
  - Core API: `listProjectRoots`, `setProjectRoots`, `updateProjectRoot`, `getProjectRootConfig` (`core/src/project/roots.ts`).
  - `status` returns `roots`.
- **#9:**
  - `scanRootCandidates` scans subfolders for `\documentclass` files and suggests main, supplement or ignore. It ignores backups and `standalone` figures. On the affected project it found the main document and the supplement in 95 ms.
  - Extension setup asks only when more than one document is possible: a main pick, then a multi-pick for supplements. **PalimTeX: Choose Main and Supplementary Documents** changes them later.
  - CLI: `init --supplement`, `roots list`, `roots set`.
- **P5:**
  - `initProject` refuses a missing root before creating anything.
  - Extension setup no longer falls back to `main.tex`.
  - Consolidation falls back to the scanned main document.
- **M2:**
  - `verify` checks each document on its own and tags findings with `details.rootTex`. `summary.documents` gives per-document counts, and `--root` limits the check to one document.
  - `\ref` into another document passes only with `\externaldocument`. Otherwise `BROKEN_REF` names the document and the fix.
  - `SUPPLEMENT_REF_OUT_OF_RANGE` flags typed "Supplementary Table S3" or "Figure S5" beyond the supplement's floats.
  - Revisions on another document's files are left to that document's check.
- **M4:** the skill reference `references/multi-document.md` covers documents, verifying and moving content, and is linked from `SKILL.md` and the CLI reference.
- **#7:**
  - `connectBibliographyFiles` proposes extending `\bibliography{…}` or adding `\addbibresource{…}`, and records the file in the document's `bib`. `discoverProjectBibliography` treats recorded files as registered.
  - Available as **PalimTeX: Connect Bibliography Files…** and CLI `bib connect`.
- **#8:**
  - `history: "latest-only"` per document skips archiving but still writes the latest copy to the render folder.
  - Available as **PalimTeX: Set PDF History for This Document**, CLI `roots history`, and a one-off `render --no-archive`.
- **Also fixed:** `render` now runs TeX in the root `.tex` folder, so `palimtex render` works when the root is in a subfolder, the same problem P8 fixed in `verify`.
- **Not done:** M3, ordered builds that share `.aux` files for `\externaldocument`. Optional; the per-document compile runs on its own.

The rest of C builds on M1, which needs a roots list in the config. Today the config holds one `rootTex` string (`core/src/project/index.ts:34`).

- **M1. Record every root document** (M).
  - Add `roots: [{ path, role: "main" | "supplement", history?: "archive" | "latest-only", bib?: string[] }]` to `PalimtexConfig`, keeping `rootTex` as an alias for the main root.
  - Code that assumes one root and must loop over roots or accept a root:
    - `discoverRootTex` (`project/index.ts:156`);
    - `verifyProject` (`verify/index.ts:450`);
    - CLI `verify` and `status`;
    - extension `runVerification` (`extension.ts:1294`);
    - `buildLatexProjectIndex` (`extension.ts:399`, `:707`);
    - session `getRootPdfName` (`sessions/index.ts:118-126`).
  - Rendering is already root-aware (`renderStemForRoot`).
- **#9. Setup asks which `.tex` files are main or supplementary** (M, needs M1).
  - Today `discoverRootTex` scans only top-level `.tex` files and silently picks `main.tex` when several exist (`project/index.ts:185-241`). Extension setup never asks.
  - Fix: scan recursively for `\documentclass` files (reuse `DOC_CLASS_RE` and `findRootTexForFile`). Offer a QuickPick to mark each as Main, Supplementary or Ignore. Add CLI `init --root a.tex --root b.tex`.
- **P5. Setup writes `rootTex: "main.tex"` without checking it exists** (S, folded into #9).
  - Cause: extension setup keeps the default `main.tex` when discovery fails (`extension/src/project-initialization.ts:53-58`, same in `consolidateNestedPalimtex`). `initProject` never checks the file.
  - Fix: validate in `initProject`, and prompt instead of guessing.
- **M2. Verify every root, plus checks across documents** (M, needs M1).
  - Run the existing checks per root.
  - Accept references into another root when `\externaldocument` is present.
  - Flag typed references such as "Supplementary Table S3" whose number doesn't match the supplement's actual numbering. The current manuscript has about 10 of these and no `\externaldocument`.
- **M3. Ordered builds that share `.aux` files for `\externaldocument`** (M, optional).
  - Shadow builds skip `.aux` and isolate each root today.
- **M4. Skill procedure for moving content between documents** (S).
  - The skill (`skills/palimtex-review-skill/palimtex-review/`) never mentions several roots or `--root`.
  - Add the procedure: a paired delete in one document and insert in the other, linked with `groupId`/`dependsOnRevisionIds`. Update labels and references, then verify both roots.
- **#7. Choose which `.bib` files to connect** (M, needs M1).
  - Cause: `discoverProjectBibliography` (`latex/index.ts:167-226`) treats only the given root's `\bibliography`/`\addbibresource` files as registered and walks the whole project every time. With two roots, the supplement's `.bib` looks unconnected.
  - Fix: add a `bib` list per root in the config and a **PalimTeX: Connect Bibliography Files…** multi-select command. Adding the `\addbibresource` line to the source itself stays a proposed revision.
- **#8. One-off render mode that keeps only the latest PDF** (M, needs M1).
  - The switch already exists: `RenderPdfOptions.skipArchivePublication` (`verify/index.ts:111`, read at `:1183`). Without archiving, the latest copy is still written to the render folder. Nothing exposes it.
  - Fix: a per-root `history: "latest-only"` setting read by `prepareRenderJob`, plus CLI `render --no-archive` and an extension command.
  - Caveat: a root with no build records has no History panel entries and no build-pinned PDF anchors.

## D. Session capture

**Done** (`m5/session-capture`):

- **P9:**
  - `startSession` copies only the root documents' folders (whole project when a root is at the top), without backup-like folders. The scope is recorded on the session.
  - It stages in the system temp folder for cloud-synced paths (`defaultStagingLocation`), or as chosen with `--staging project|temp`.
  - A final capture deletes the copy and baseline; an incremental one keeps them.
- **P3:**
  - `\includegraphics` targets match an asset with or without folders and extension, also through `\graphicspath` and `./`.
  - A new figure no change names shares a `groupId` with the capture's `.tex` revisions, so `acceptRevisions` pulls it in. The card names the file.
  - Sidebar cards list the figure files.
- **P11:**
  - Each revision describes its own change (`describeFileChange`), and the instruction stays on the batch.
  - `notes` (CLI `--notes notes.json`) set a file's explanation and `commentIds`. Notes for files the capture did not change are refused.

- **P9. `session start` copies the whole project and leaves the copy** (M).
  - Cause: `collectFiles` walks everything except top-level `palimtex/.git/node_modules` (`sessions/index.ts:77-79`, `:168-193`), reads every file inside `transact`, and stores a text baseline. A non-incremental capture never deletes the copy (`:612-618`); only `discardSession` does.
  - Fix: copy only the root's compile folder or `\input` graph (after M1). Allow staging outside the cloud folder. Delete the staging copy and baseline after a successful non-incremental capture.
- **P3. A separate "Captured N staged binary asset(s)" card** (S–M).
  - Cause: `revisionMentionsAsset` (`sessions/index.ts:398-407`) misses `\includegraphics{figures/figS6}`, which has a folder and no extension, and paths resolved through `\graphicspath`. An unmatched asset becomes a standalone revision with no `groupId`. The sidebar model drops `assetOps` (`extension/src/sidebar/model.ts:70-90`).
  - Fix: parse `\includegraphics` targets and normalize them through `\graphicspath` and the extension list. Give any asset still unmatched a shared `groupId` with the `.tex` revisions, so `acceptRevisions` pulls both in through `getDependencyGroup`. Name the files on the card and show `assetOps` in the sidebar.
- **P11. Every captured revision gets the same batch explanation** (S–M).
  - Cause: `explanation: opts.instruction ?? generic` is copied onto each per-file revision (`sessions/index.ts:539-541`).
  - Fix: accept a capture notes file (`--notes notes.json`) that maps each file or hunk to an explanation and `commentIds` (shared with P10). Keep the instruction only on the batch. Optionally split revisions by hunk.

## E. Figures in Document View

**Done** (`m5/docview-figures`):

- **P1:**
  - The extension maps pending `replace_asset` and `import_new` staged files to `\includegraphics` targets (`resolvePendingFigureImages`, using the shared `graphicsTargetMatches`) and sends `pendingImageUris` with every load and state update.
  - Figure cards show **Proposed (pending)** next to the current image, refreshed in place.
- **P2:** an op whose text adds a figure environment renders as a figure card after the block that holds the insertion point. It shows the image and caption, in both views, and never appears inline inside a heading.
- **#1:**
  - Figure cards have **Comment**, and right-clicking the image does the same: both open the comment popover over the figure's source range.
  - Comments covering a whole block add a node decoration that outlines the card.

- **P1. A pending image replacement isn't shown** (M).
  - Cause: images resolve only from files on disk (`extension.ts:385-395` → `figure-bridge.ts:204`), and `stagedAssetId` is always `null` (`webview-doc/src/projection.ts:318`). A pending `replace` on a figure block gets only a block class (`structural-decorations.ts:296-330`), and a `replace_asset` revision with no text ops gets no decoration at all.
  - Fix: send the staged file URIs of pending asset ops to the webview, and have the figure card show the current and proposed images side by side.
- **P2. A pending figure insertion renders as heading-sized text** (S–M; inferred from code, not yet reproduced).
  - Cause: an insert at a block's end maps inline into the preceding block (`popover.ts:494`, where `<= block.to` counts as inside). The insert widget then renders the figure LaTeX inside the heading (`structural-decorations.ts:233-288`). The fallback target `?? blockRanges[0]` (`:187-190`) can also land on the first heading.
  - Fix: when the inserted text contains `\begin{figure`, render a read-only figure-card widget at the block boundary, following the existing display-equation special case (`:98-106`).
- **#1. Comment on an image (click or right-click)** (M).
  - Cause: the figure card is `contentEditable=false` with `stopEvent: () => true` (`webview-doc/src/webview.ts:739-883`), so the selection popover never opens. Unlike raw blocks and tables, `figure_block` is not wired to `openSubSelectionPopover`. Comments that are not inline are not highlighted either (`structural-decorations.ts:352`).
  - Fix: open the comment popover from a click or `contextmenu` on the image, covering the figure's source range. Add a node decoration for comments at block level.

## F. Precise PDF ↔ source mapping

**Done** (`m5/pdf-precision`):

- **#4:**
  - `locatePdfPointInSource` (core) maps a PDF point to a file, line and offset through SyncTeX. The three copies of the SyncTeX-hit-to-project-file mapping are now one helper.
  - PDF View sends `pdf.locateSource` on Cmd/Ctrl+click and from right-click **Show in Document View** / **Show in Source**.
  - The host opens Document View or the editor, and explains when there is no SyncTeX position or when the PDF is the Redline.
- **#5:**
  - Selection text prefers the browser's exact selection when it is part of the items' text.
  - Handles move by character, extending to whole words.
  - The PDF.js `endOfContent` helper keeps drags between lines from jumping.
- **#6:**
  - Overlays from SyncTeX line boxes are marked `approximate` and carry the source quote, and lookups cover the start and end lines.
  - PDF View clips them to the quoted words (`narrowRectsToQuote`).
- **P4 (webview):**
  - Pages render off-screen and swap in, and the position is kept as page plus fraction (`scroll-anchor.ts`).
  - Loads and renders are serialized by generation. The same build is not redrawn. A `pdf.scrollTo` during rendering is applied afterwards.
- **#2 (custom search bar):** not done. Native find from B covers Cmd/Ctrl+F.

- **#4. PDF click-to-locate** (M).
  - Document View → PDF already works through **Show in PDF**. PDF → source works only from existing pins and cards (`webview-pdf/src/webview.ts:829-843`).
  - Fix:
    - Add a `pdf.locateSource {page, point}` message, sent on Cmd/Ctrl+click or double-click.
    - Add **Show in Document View** and **Show in Source** context items.
    - Extract a core helper `locatePdfPointInSource` from the point path in `synctex.ts:512-545`.
    - Disable it in Redline, where SyncTeX points into `diff.tex`.
- **#5. PDF selection snaps to whole lines** (M).
  - Cause: `extractSelectedPdfRegion` keeps every intersecting text item with its full `str` (`webview-pdf/src/selection.ts:118-128`). Handle drags snap to item indices (`:142-196`). pdflatex emits about one item per line.
  - Fix:
    - Build the quote from the DOM selection: map each span to its item index and character offset, then slice the first and last items.
    - Move handles by character, using `caretRangeFromPoint` or interpolated character x.
    - Add pdf.js's `endOfContent` mechanism.
- **#6. Commenting part of a sentence in Document View highlights the whole paragraph in the PDF** (M–L).
  - Cause: overlay lookup uses only `from` (`extension/src/pdf-overlays.ts:67`). `resolveSourceOffsetsToPdfBoxes` maps one source line to every PDF line box with that line number (`synctex.ts:866-908`), and an unwrapped paragraph is one source line.
  - Fix: take the line boxes for both `from` and `to`. Match the stripped quote against the page's PDF text items, clip to the matching characters, and cache the result in `anchor.current.pdf` with the build hash. Fall back to line boxes.
- **#2 (full search)**: a custom find bar over the PDF text items and the Document View source, with highlights. Matches span lines. M per view.
- **P4 (webview side)** (M).
  - Cause:
    - `currentPdfBuildHash` is assigned before `prevHash` is read (`webview-pdf/src/webview.ts:1626`, `:1659`).
    - `renderPdfPages` clears the viewport, resetting the scroll to 0 (`:1320`).
    - Loads are neither serialized nor cancelled (`:1672`).
    - A `scrollTo` that arrives mid-render is overwritten by the final restore.
  - Fix:
    - Add a load-generation token.
    - Capture scroll as page plus fraction before any await.
    - Swap pages in place.
    - Queue `scrollTo` until rendering finishes.

## G. Comment parity in PDF View

**Done** (`m5/pdf-view-parity`). Each item was checked in headless Chrome against the bundled webviews.

- **#10:**
  - The PDF comment popover and the inline edit and reply boxes have **🎙 Dictate** (`pdf.dictate`).
  - Both views share `startDictation` (`extension/src/review-prompts.ts`).
- **#12:**
  - Zoom keeps the content under the cursor in place (`zoomScrollTarget`).
  - Ways to zoom:
    - `+`, `−` and `0` while the PDF has focus. Cmd/Ctrl+= is left to VS Code's window zoom.
    - Ctrl/Cmd + scroll and trackpad pinch.
    - **↔ Fit width** and **⤢ Fit page** toolbar buttons.
    - Right-click **Zoom In**, **Zoom Out**, **Fit Width** and **Fit Page**.
  - Zoom limits are 25–400%.
- **#13:**
  - Double-clicking a comment card, or its highlight on the page, opens an inline editor (Save, Dictate, Cancel; Cmd/Ctrl+Enter saves) that posts `pdf.commentEdit`.
  - **Reply** opens a reply box that posts `pdf.commentReply`.
  - Unsent text survives state updates.
- **#14:**
  - In PDF View, clicking any card scrolls to and pulses its own box on the page. The card is focused in place, so a double-click still lands. Clicking a highlight scrolls its card into view and flashes it.
  - In Document View, clicking a highlight now also scrolls its card into view and flashes it.
- **#15:**
  - Section headers in both views have **Accept all** / **Reject all** (suggestions) and **Resolve all** / **Delete all** (comments). Each covers exactly the items listed; Document View lists the current file.
  - The extension runs these through `runBulkReview` (`extension/src/bulk-review.ts`). Resolving does not ask; deleting, rejecting and accepting ask once in a modal. Items that no longer apply are skipped.

- **#10. Dictate in PDF comments** (S).
  - Document View has a **🎙 Dictate** button in the comment popover and the edit box (`webview-doc/src/webview.ts:1085-1096`, `:1573-1580`). It posts `comment.dictate`, and the extension calls `triggerOsDictation` (`extension/src/dictation.ts`, `extension.ts:658`). PDF View has none.
  - Fix: add a `pdf.dictate` message handled with the same `triggerOsDictation`. Show the button in the PDF comment popover and the edit box from #13.
- **#12. Zoom in PDF View, including from the right-click menu** (S–M).
  - The toolbar has − / % / + buttons: 15% steps between 50% and 275%, reset to 125% (`webview-pdf/src/webview.ts:178-186`, `:1599-1613`).
  - Missing:
    - Cmd/Ctrl + `+` / `−` / `0`;
    - Ctrl+wheel and trackpad pinch;
    - Fit Width and Fit Page;
    - right-click Zoom In, Zoom Out and Fit Width items.
  - Fix: add these.
  - Shared problem: each zoom re-renders every page and clears the viewport, so the position jumps. Keep the point under the cursor fixed by applying the scroll capture from P4's webview-side fix.
- **#13. Double-click a comment in PDF View to edit it** (S).
  - The extension already handles `pdf.commentEdit` (`extension/src/pdf-view.ts:1046-1049`), but the PDF webview never sends it. Its comment cards have no Edit button, no double-click handler and no reply box (`webview-pdf/src/webview.ts:1130-1218`).
  - Document View already supports double-click to edit (`webview-doc/src/webview.ts:2625`).
  - Fix: double-clicking a comment card, or its highlight on the page, opens an inline edit box (Save, Dictate, Cancel) that posts `pdf.commentEdit`. Add a reply box that posts the existing `pdf.commentReply`.
- **#14. Comment ↔ highlight navigation in both views** (S).
  - Document View: clicking a comment card already scrolls to and flashes its highlight (`webview-doc/src/webview.ts:2605-2623`). Clicking a highlight marks the card active (`:3012-3021`) but does not scroll the comments rail to it.
  - PDF View: clicking a highlight marks the card active (`webview-pdf/src/webview.ts:829-846`) but does not scroll the rail. Clicking a card does nothing; only its **Locate** button scrolls to the page (`:1170-1174`).
  - Fix:
    - In both views, clicking a card scrolls to and flashes its highlight.
    - Clicking a highlight scrolls its card into view and flashes it.
    - The **Doc View** and **Source** buttons stay for jumping across views.

## H. Comment on any PDF, saved in the PDF itself

**Done** (`m5/pdf-reader-mode`), with the safe defaults:

- **Core:** `core/src/pdf/native-notes.ts` lists, adds (highlight or sticky note), replies (`/IRT`), edits, resolves (review-state reply) and deletes standard annotations. The quote is stored under a custom `/PTXQuote` key.
- **Every write:**
  - checks the hash the file had when it was read (`PDF_CHANGED`);
  - refuses signed PDFs (`PDF_SIGNED`);
  - saves through pdf-lib and writes atomically.
- **Backups:** one per PDF, replaced on each save. Inside a project they go under `palimtex/state/pdf-backups/` (gitignored); otherwise in `.palimtex-pdf-backups/` at the workspace root, or next to the PDF from the CLI.
- **Reader mode:**
  - A PDF with no SyncTeX and no recorded build opens without project setup. Its notes appear as comment cards.
  - Comment actions write into the file. The replacement section, mode buttons and locate items are hidden.
  - A file changed on disk prompts **Reload** instead of overwriting.
- **CLI:** `palimtex pdf notes <file.pdf>` (list, `--add`, `--reply`, `--edit`, `--resolve`, `--reopen`, `--delete`, `--expect-sha`), documented in the skill.
- **Not done:** older PalimTeX project comments made on untracked PDFs before reader mode stay in the project history (sidebar and `comments list`). They are not copied into the PDF.

- **#11. Annotate PDFs that PalimTeX doesn't track** (L), for example papers you're reading or PDFs rendered elsewhere. Comments are saved as standard PDF annotations that Acrobat, Foxit and Preview can show, and the agent can still read them.
- **Today:**
  - PalimTeX opens every `*.pdf` as an optional editor (`extension/package.json:33-40`). It refuses to open one outside an initialized project and shows a setup page instead (`pdf-view.ts:1320-1333`).
  - A PDF without SyncTeX opens as `standaloneExternal` (`:1351`). Its comments still go to the project's event log as PDF-only anchors, not into the file.
  - Native annotations can be imported but not written. `parseExternalPdfAnnotations` reads them with `pdf-lib` (`core/src/pdf/annotations.ts:307`).
  - The comment popover always shows **Suggest deterministic replacement** (`webview-pdf/src/webview.ts:287-338`), even with no source behind the PDF.
- **Fix:**
  1. Add a reader mode for PDFs that are not a PalimTeX build, whether outside a project or inside one with no SyncTeX and no build record. No project setup is required.
  2. Show the native annotations already in the PDF as comment cards, with author, date and replies (`/IRT`).
  3. Write new, edited, resolved and deleted comments back as standard Highlight and Text (sticky note) annotations through a `@palimtex/core` writer next to the importer. Fill in `/Contents`, `/T`, `/M`, `/NM` and `/QuadPoints`, and write the file atomically.
  4. Hide the replacement section and all source actions in reader mode.
  5. Add a headless CLI `palimtex pdf notes <file.pdf> [--add/--reply/--resolve]` that needs no project, and a skill section, so the agent can read and answer these comments.
- **Decisions needed before building:**
  - **Saving.** pdf-lib rewrites the whole file instead of appending an incremental update. Options:
    - rewrite with a backup (simple, but breaks digital signatures);
    - write an incremental update by hand (keeps the original bytes, more work).
    - Signed PDFs must be refused either way.
  - **When to save.** Saving immediately can conflict with Acrobat or Drive holding the file. A safer flow is to detect hash changes since the PDF was loaded and warn before overwriting.
  - **PDFs inside a project.** Whether a PDF inside a project that isn't a build (a reference paper in the repo) also uses reader mode, or offers both reader mode and project comments.

## I. PDF comment records an agent can use

**Done** (`m5/pdf-comment-records`):

- **P12:**
  - A plain drag that selects no text becomes a box.
  - A right-click inside the last selection or box reuses it (`pickRightClickSelection`).
  - Checked in headless Chrome against the bundled viewer and a generated PDF: a drag across a figure, a right-click inside it, a right-click elsewhere, and **Find…**.
- **P13:** points and empty boxes store `nearbyText` (`findNearbyPdfText`: text within 36 pt, else the closest line, capped at 200 characters).
- **P14:**
  - PDF anchors store `pdfRelPath`.
  - Without a viewer build ID, a unique hash match records `buildId` with `hash_unique`.
  - With no match, the anchor records `untracked`. PDF annotation import records the imported PDF's path the same way.
- **P15:** `comments list` and `comments get` add a computed `location` (`describeAnchorLocation`). `comments list` also takes `--pdf <path>` and `--page <n>`. The skill CLI reference documents both.
- **P16:** PDF-only anchors use `confidence` = `mappingConfidence` (0). Older records are normalized during projection (`normalizeLegacyAnchor`).

Checked against comments on the affected project.
- C-013 is a point comment about a figure.
- C-014 is a two-line text selection.
- Both were made on a supplement PDF that the project's own scripts rendered outside PalimTeX.

- **P12. C-013 was saved as a 12×12 point although a range was selected** (S–M).
  - Cause: a plain drag without Shift over a figure selects no text, so mouseup opens nothing (`webview-pdf/src/webview.ts:1477-1520`). A later right-click finds no selection and saves a point (`:1581-1587`, `makePointAnchorRect`).
  - Other ways to end up with a point:
    - the popover's `popTextarea.focus()` clears the DOM selection (`:698`);
    - the right-click is more than 8 pt from the selection (`isPointNearRects(..., 8)`).
  - Region boxes require Shift+drag or the region tool (`:1415`).
  - Fix:
    - A plain drag that selects no text becomes a region box.
    - Right-clicking inside the last selection or region reuses it.
    - Remember the last selection so focusing the popover doesn't lose it.
- **P13. PDF comments don't save the selected text** (S). Partly confirmed.
  - Text and region selections do store `anchor.historical.pdf.selectedText` (C-014 has it, extended to whole lines by #5), but it is not copied into `anchor.current`. Point comments store no text at all.
  - Fix:
    - Store the text of the PDF items inside or nearest the box, such as a figure's caption or legend, as `nearbyText` for points and empty regions.
    - Show the quote in the location summary from P15.
- **P14. A comment stores the PDF's hash but not its file** (S).
  - Cause: `AnchorHistoricalPdf` has `pdfBuildHash` and `buildId` but no path (`core/src/anchors/index.ts:15-29`). For a PDF opened from the Explorer, the panel has no `buildId` (`extension/src/pdf-view.ts` `resolveCustomEditor`), so the anchor records `buildAssociation: legacy_unknown` (`core/src/pdf/synctex.ts:497`). C-013's hash matches no build record; only hashing every PDF found the file.
  - Fix:
    - Record `pdfRelPath` (project-relative, or absolute outside the project) on every PDF anchor, set from the panel's `pdfPath` when the comment or highlight is created.
    - When the panel has no `buildId`, look up a build by `pdfSha256` and record `hash_unique`.
- **P15. `palimtex comments list` shows no page or position for PDF comments** (S). Not reproduced.
  - The current CLI returns the same full records from `list` as from `get`, including `anchor.historical.pdf.page`/`rects` (checked with the installed CLI, linked to this repo's build).
  - The real gaps:
    - `--file` filters only on `anchor.historical.relPath`, so PDF comments cannot be selected by PDF;
    - nothing summarizes where a comment points.
  - Fix:
    - Add `--pdf <path>` and `--page <n>` filters.
    - Add a computed `location` to `list` and `get`: `{ pdf: { relPath, page, kind: text|region|point, quote, nearbyText }, source?: { relPath, line, quote }, reliability }`.
    - Document it in the skill's CLI reference.
- **P16. Contradictory reliability fields** (S).
  - Cause: `createPdfAnchor` sets `current.confidence: 1.0` for every PDF-only anchor (`core/src/anchors/index.ts:199-201`). `historical.pdf.mappingConfidence` defaults to 0 for the same anchor, and `buildAssociation` falls back to `legacy_unknown`, a value meant for comments that predate build records.
  - Fix:
    - Use one meaning: confidence of the source mapping, so 0 or absent for PDF-only anchors.
    - Add a `buildAssociation: "untracked"` value for PDFs that are not PalimTeX builds.
    - Normalize older records during projection.
    - Check the PDF View badge (`formatAnchorBadge`) and the sidebar for consumers that read `confidence`.
- **Related:** P14 and P15 also serve H, the reader mode for untracked PDFs. Recording `pdfRelPath` now lets H show existing comments on the right file later.

