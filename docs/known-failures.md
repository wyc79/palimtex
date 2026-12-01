# Known Failures

Every failure a user reported is replayed here the way it happened, through the surface they used: the `palimtex` CLI, the VS Code extension, or the PDF and Document View webviews. Each entry also has variations of the original conditions, and a build must pass all of them.

Rules for this suite:

- **No real data.**
  - Scenarios use `tests/fixtures/two-doc-paper` (invented content), stand-in PDFs, and generated PDFs.
  - Never copy text, file names, paths, names or IDs from a user's project. Model the *shape* of the failure instead.
- **One entry per report.**
  - Quote the report in its own words, leaving out any project details.
  - Name the variants, so a near-miss of the same failure is also covered.
- **A new report:** add an entry and scenarios with variants. Mark the entry *pending* until its fix lands, then link the tests.

## Running

| Suite | Command | What it drives |
|---|---|---|
| CLI scenarios | `npm run check` (`packages/cli/test/known-failures.test.ts`) | The built `palimtex` binary on copies of the fixture |
| Core scenarios | `npm run check` (`packages/core/test/known-failures.test.ts`) | Rendering, verify and redline on the fixture, with online-only placeholder copies simulated |
| Extension scenarios | `npm run check` (`packages/extension/test/known-failures.test.ts`) | The PDF View host with the real event tailer, setup, and bulk actions (VS Code API faked in `test/support/vscode-pdf-host.ts`) |
| Browser scenarios | `npm run build && npm run test:webview` | The bundled PDF View and Document View in headless Chrome (`scripts/webview-scenarios/`), driven by mouse, keyboard and wheel events against a generated PDF (43 scenarios) |

The browser scenarios need Chrome, or `CHROME_PATH` set to one. Without it they are skipped.

## Fixed: earlier reports

| ID | Report | Variants | Tests |
|---|---|---|---|
| O1 | "ECANCELED: operation canceled, copyfile '…/backup…/…tex' -> '…/palimtex/build/…'" | Old backup `.tex` (original). The same with `EDEADLK`. A placeholder nested deeper. An unused `.bib`. An unused image. Rendering the other document. `verify --compile` reports a warning. A placeholder the document needs is named as making the PDF incomplete. | core KF-O1 v1–v8; `render-cloud-placeholders.test.ts` |
| O2 | "the 'organize rendered pdf' option never shows up" | Choosing the current render folder again organizes it, or says it is already organized. | `packages/extension/test/render-folder.test.ts` |
| O3 | "still no archive folder in the rendered folder" | Two renders of different text: latest copy on top and both versions under `archive/<date>/`. The supplement gets its own latest copy and archive entry. Rendering the same text again keeps one archived copy (2026-12-01: identical builds count as one version). | core KF-O3 v1–v3 |
| O4 | "redline pdf should only render iff there are redline changes in docview" | No suggestions. A suggestion in the main text's section file only. A suggestion in the supplement only. A no-op suggestion. | core KF-O4 v1–v4 |

## Fixed: 2026-11-30 reports

| ID | Report | Variants | Tests |
|---|---|---|---|
| P4 | "The manuscript.pdf preview keeps reloading and its scroll position jumps around." | One suggestion rebuilds once, not again on its own events. Comments added, resolved or deleted. A reading highlight. Pinning a build. Two quick suggestions. Rejecting a suggestion. "Show in PDF" on the PDF already shown. | extension KF-P4 v1–v7 (6 of 7 fail with the fix reverted) |
| P5 / #9 | "Setting up a project whose .tex files are in a subfolder writes rootTex: "main.tex" without checking that the file exists." / "when initializing: go through the repo of tex and ask user which texs should be used as main, which as supp" | CLI init without `--root` in a two-document folder lists both. One document in a subfolder is found. A missing `--root` creates nothing. `--root` with `--supplement`. In the extension: asks once with backups ignored, cancel sets nothing up, one document needs no question, an empty folder fails cleanly. Follow-up ("make it one single pop-up and choose the main and supplementary"): one pop-up shows every document's role, selecting a document opens its role list (Main, Supplementary, Not tracked, latest PDF only) and Back keeps the role, Save needs a main document, closing changes nothing, current settings are kept. | CLI KF-P5/#9 v1–v4; extension KF-P5/#9 v1–v4; `root-documents.test.ts` |
| P6 | "palimtex status still reports rootTex: null after config.json names an existing file." | Set up without the CLI. Config edited to another root. Root deleted reports `rootTexExists: false`. | CLI KF-P6 v1–v3 |
| P7 | "palimtex verify looks for \includegraphics files from the project root, so every figure is reported missing" | Figures next to each document. A really missing figure is the only one reported, for its document. A bare name through `\graphicspath`. | CLI KF-P7 v1–v3 |
| P8 | "palimtex verify --compile runs from the project root, so it can't find the class file next to the main .tex" | Both documents compile with a local class. `--root` compiles one. A really missing class fails clearly. `palimtex render` with and without `--root`. | CLI KF-P8 v1–v4 |
| M2 | "they should be able to cross-reference" (main text and supplement) | Typed numbers within range. "Supplementary Figure S3", "Fig.~S4", "Supplementary Table~S2" and "Tables S5" beyond range. A commented-out mention. `\ref` into the supplement without, then with, `\externaldocument`. | CLI KF-M2 v1–v4 |
| #2 | "pdf and docview need to both support search (cmd/ctrl+f and right click)" | Find enabled on both editors and panels. PDF right-click **Find…**. Document View right-click menu entry. | browser `pdf-view.html` #2; `activation.test.ts`, `pdf-history.test.ts` |
| #3 | "in docview the Section x table x is rendered as: Section~ xxx" | `Section~\ref`, `Table~2`. A tie at a paragraph start. A tie inside `\emph`. Viewing produces no edits. | browser `document-view.html` #3 v1–v3; `projection.test.ts` |
| #7 | "for unconnected bibs: have function/cmd+shift+p option to choose which ones to connect" | Connect to the main document. Connecting again is refused. Connect to the supplement. | CLI KF-#7 v1–v3; `root-documents.test.ts` |
| #8 | "a one-off mode to not keep multiple versions of rendered pdf" | A latest-only supplement next to an archiving main text. One-off `--no-archive`. | CLI KF-#8 v1–v2 |
| #8 (resumes) | "the two canonical files … are like a person's two directions of application … They should support separate palimtex version control … And for the tailored version, that's what I meant by generated per position and should be one-off. And only kept one copy." | Setup without `--root` lists all three resumes and suggests latest-only for the tailored one. Three independent documents are set up, with `verify` per document. Each canonical resume keeps its own versions and latest copy. The tailored copy, regenerated for a new posting, keeps one PDF and no versions. A suggestion on one resume gives only that resume a Redline. Retention counts each resume separately. Comments stay with their resume. In the extension, one setup pop-up where the tailored copy's role list marks it as keeping only its latest PDF. | CLI KF-#8 resumes v1–v7 on `tests/fixtures/resume-set` (fictional); `project-roots.test.ts`; `root-documents.test.ts` |
| P10 | "Session capture has no option to link its revisions to the comment they answer" | One comment. Several comments. An unknown comment is refused and nothing is captured. | CLI KF-P10 v1–v3 |
| #10 | "pdf should also have dictate on comment" | Dictate in the comment popover. Dictate in the inline edit box. | browser `pdf-view.html` #10 v1–v2; `pdf-history.test.ts` |
| #12 | "zooming in zooming out in pdf view (can also add to right click)" | `+`, `−`, `0`. Typing `+` in a comment box does not zoom. Ctrl/Cmd + scroll and pinch. Right-click zoom. Fit width and fit page. | browser `pdf-view.html` #12 v1–v4 |
| #13 | "in pdf view also double click comment to change" | Double-click a card. A draft survives a state update. Dictate then Save. Double-click the box on the page. Escape cancels. Reply then Send. | browser `pdf-view.html` #13 v1–v5 |
| #14 | "click on comment to locate in file, click on highlight in file to go to comment" | A PDF card click pulses its box. A PDF box click reveals and flashes its card. A Document View highlight far down reveals its card. | browser `pdf-view.html` #14 v1–v2, `document-view.html` #14 |
| #15 | "add a button to approve all comments or delete all comments. And suggestions" | All four buttons send exactly the listed items, in both views. Resolve all skips resolved comments and highlights. Cancelled Delete all changes nothing. Accept all takes only pending items, across both documents. Accept all after Reject all asks nothing. | browser #15 (both pages); extension KF-#15 v1–v4; `bulk-review.test.ts` |
| P12 | "C-013 was saved as a 12×12 point, although you selected a range." | Plain drag across a figure. Drag that also covers the caption. A tiny click-drag opens nothing. Right-click inside the last box after closing the popover. The same spot on another page. Right-click away gives a point with nearby text. Drag after zooming. In the extension, a box saved with its size. | browser `pdf-view.html` P12 v1–v7; extension KF-P12–P14 v2 |
| P13 | "PDF comments don't save the selected text, only page coordinates" | A range keeps its text. A point keeps nearby text. | CLI KF-P13–P16 v3; extension KF-P12–P14 v1 |
| P14 | "A comment stores the PDF's hash but not its file name" | A PDF PalimTeX did not build (`untracked`). The render folder's latest copy opened from the Explorer, matched by hash to its build. | extension KF-P12–P14 v1, v3 |
| P15 | "palimtex comments list shows no page or position for PDF comments" | Not reproduced. List by `--pdf` and `--page`. An absolute `--pdf` path. Other pages excluded. | CLI KF-P13–P16 v1–v2 |
| P16 | "mappingConfidence: 0 / buildAssociation: legacy_unknown in one place and confidence: 1 in another" | New records use one value. An older record is normalized when read. | CLI KF-P13–P16 v4 |
| #11 | "compatibility to comment on any pdf and save comment natively to pdf like foxit adobe acrobat if palim project is not tracking this pdf … and the agent can still see it, and hide the deterministic replacement section" | Outside a project there is no setup prompt, and comments, replies and resolve are saved into the PDF. Inside a project, a PDF PalimTeX did not build uses reader mode while a recorded build does not. Notes from another reader app are listed and answerable. A file changed on disk is not overwritten. A signed PDF is refused. One backup is kept per PDF, outside or inside a project. Reader mode hides the replacement section, mode buttons and locate items. | CLI KF-#11 v1–v5; browser `pdf-reader-mode.html` #11 v1–v2; `native-notes.test.ts`; `pdf-history.test.ts` |
| #4 | "doc view have click to locate, pdf does not" | Cmd/Ctrl+click opens the spot in Document View, and a plain click does nothing. Right-click **Show in Source** and **Show in Document View**. A real SyncTeX round trip maps two different source files to their lines. A PDF without SyncTeX, or the Redline PDF, explains why nothing opens. | browser `pdf-view-precision.html` #4 v1–v3; `pdf-locate.test.ts`; `pdf-history.test.ts` |
| #5 | "in pdf when i select and dont start from beginning of the row, it auto starts from the beginning of row, and moving handle does not support moving to non beginning places" | A real browser selection from mid-line keeps only those words. A selection that wraps lines is exact at both ends. Handles move by character within a line and across lines. Line numbers in the browser text fall back to whole items. | browser `pdf-view-precision.html` #5; `char-selection.test.ts` |
| #6 | "if i marked a sub-sentence in docview, the whole paragraph will be marked in pdf view" | A part of a line is drawn over just those words. Words wrapping onto the next line are covered. LaTeX source (`\emph`, `~`) matches typeset text. Unmatched words keep the line boxes. The comment's end line is looked up too. | browser `pdf-view-precision.html` #6; `quote-rects.test.ts`; `pdf-overlays.test.ts` |
| P4 (webview) | "its scroll position jumps around" (after a real reload) | A new build keeps the page and spot, and the pages never disappear while rendering. The same build again does not redraw. Two quick reloads end on the newest. A jump requested during a reload lands after it. Position survives zoom and fewer pages. | browser `pdf-view-precision.html` P4 v1–v4; `scroll-anchor.test.ts` |
| #1 | "docview comment on image: right click" | The figure card's **Comment** button comments on the whole figure. Right-clicking the image opens the same box instead of the browser menu. A commented figure is outlined. | browser `document-view-figures.html` #1 v1–v3; `figures-docview.test.ts` |
| P1 | "Document View keeps showing the current image while an image replacement is pending, so you can't see a figure change before accepting it" | A pending replacement shows current and proposed images side by side, arriving with a state update and no reload. After the suggestion is settled, one image remains. The extension maps staged files to include targets. | browser `document-view-figures.html` P1 v1–v2; `figures.test.ts` |
| P2 | "A pending figure insertion shows up in Document View as large section-heading text instead of a figure card" | Insertion after a heading (original), in the middle of a paragraph, and in Clean Proposed view, all shown as a card between blocks with its image and caption. Replacing a whole figure also shows a card. | browser `document-view-figures.html` P2 v1; `figures-docview.test.ts` |
| P3 | "Session capture puts images in a separate 'Captured N staged binary asset(s)' card that doesn't say what it is or that the .tex change depends on it" | A new figure included with folders and no extension (original), as a bare name through `\graphicspath`, or as `./name.png` lands on the same card. A figure no change names is grouped, named, and pulled in when its `.tex` side is accepted. The sidebar names the figure files. | CLI KF-P3 v1–v2; `sessions.test.ts`; `sidebar.test.ts` |
| P9 | "session start copies the whole project into palimtex/staging/ (about 5 minutes on Google Drive) and leaves the copy there after capture" | Only the documents' folder is copied, without unrelated folders or backups. `--staging temp` keeps the copy out of the project and capture removes it. Cloud-synced paths default to temp. An incremental capture keeps the copy and the final one removes it. | CLI KF-P9 v1–v3; `sessions.test.ts` |
| P11 | "Every captured revision gets the same batch-level explanation, so no card says what that card changes" | Each card describes its own file's change and the instruction stays on the batch. A notes file sets a file's explanation and comment link. A note for an unchanged file is refused and nothing is captured. | CLI KF-P11 v1–v3; `sessions.test.ts` |

## Fixed: 2026-12-01 reports

| ID | Report | Variants | Tests |
|---|---|---|---|
| D1 | "PalimTeX accepts an inserted passage without checking the text around its position, so a stale insertion can paste text mid-sentence … suggestions whose text was already changed on disk stayed 'pending' instead of being flagged as conflicting, and Document View's 'Reject all' skips conflicting suggestions and those on non-.tex files, so it can't clear a whole stale batch" | A figure insertion after the text above it changed lands after the figure it follows (original). A figure already added by hand is not added again. A sentence inserted after a reworded sentence is not pasted. Replacements whose text changed on disk are listed as conflicting with a reason before anyone accepts, and `status` counts them. Suggestions in one file accepted one at a time all land. Two in one sentence accepted from the end both land. One on the words just accepted becomes conflicting. An edit elsewhere leaves suggestions pending. Reject all clears the whole batch, conflicting and `.bib` included, and names the other files. Reject all leaves unlisted batches alone. Accept all skips a conflicting suggestion and says so. | CLI KF-D1 v1–v8 (7 of 8 failed before the fix; v6 guards against false conflicts); extension KF-D1 v1–v3 (2 of 3 failed before; v2 guards the scope); `source.test.ts` "suggestions checked against the text around them" |

## Pending: reported, fix not landed yet

Each needs scenarios with variants when its fix lands. Workstream letters refer to `docs/plans/2026-11-30-feedback-backlog.md`.

| ID | Report | Workstream |
|---|---|---|
