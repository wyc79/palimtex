---
name: webview-pdf
description: The PDF View webview (@palimtex/webview-pdf), with PDF.js rendering, text and region selection, comment/highlight/revision pins (their cards are in the review sidebar), version history, zoom and reader mode; look here for anything shown or clicked inside PDF View.
depends: @palimtex/core (type imports only), @palimtex/core/browser, @palimtex/webview-doc (snippet editor, comment box helpers), pdfjs-dist
---

## Owns / does not own

Owns everything that runs inside the PDF View webview: page rendering, selection geometry, overlay pins, the comment box, the version banner, the failed-build banner and history list, zoom and scroll position.
Does not own the lists of comments, to-dos and suggestions (the review sidebar, packages/extension/src/sidebar: a pin click asks the host to reveal its card there), the VS Code side (panel, builds, SyncTeX lookups: packages/extension/src), PDF builds, archive and native PDF notes (packages/core/src/pdf) or the rich replace editor (packages/webview-doc).

## What is where

- `src/webview.ts`: browser entry bundled as the PDF View; renders pages with PDF.js and a text layer (full width: no lists beside them), mode toolbar, selection popover (with the To-do switch; Ask, only in the desktop app and for words on the paper's PDFs; Saving… until the host answers, D8; words matched only to the passage around them offer no replacement and say so, D51; Replace holds back half of a pair with `halfPairMessage`, D190), page right-click menu (Add To-do ▸, Make To-do on a pin, Add Checkpoint… outside reader mode, PalimTeX Settings…), comment/highlight/revision pins (start and end handles on the clicked comment move their edge by the distance dragged, and a click or a slip under 3 px changes nothing, D33; hover preview; click reveals the card in the sidebar, and on a suggestion's change mark also opens its small card with Accept and Reject, D22; double-click edits it there; an item with no pin, resolved or settled, outlined for a moment when shown, D10), to-do pins, version history (with the document's checkpoints and daily text versions, Rebuild this version and Save as checkpoint; Redline against this version on versions and Original or Proposed builds), Make Original… on a Proposed PDF (waits for the host's next version state; not in the app, D90), Hide Marks (no pins or marks drawn on any version until Show Marks, kept in the view's saved state; a located item outlined instead, D50), the places of the cards open in Review lit until folded, with a mark or without (D127), zoom, reader mode; `mountPdfWebview`
- `src/index.ts`: package entry re-exporting every module below except the browser entry
- `src/protocol.ts`: host/webview message and view-model types (pins only, a pin's to-do marker and suggested type, `pdf.revealCard`; comment messages only for a reader-mode PDF's notes; `pdf.commentSaved` answers a comment box's save; a failed build's `pdf.buildFailure`, `pdf.retryBuild` and `pdf.openBuildLog`, a pin's `change` and `pdf.reviewSuggestion` for change marks, grouped at the end; a pin's `replies` and `mine`, and `pdf.reviewShown`, D98; its `checkedQuote`, D186; `pdf.lit`, and an `unmarked` pin that is only a place to light, D127; `pdf.drafts` and `pdf.draftsChanged` carry the comment box's drafts); `PdfHostToWebviewMessage`, `PdfWebviewToHostMessage`, `PdfOverlayPin`, `PdfMode`, `PdfHistoryBuild`, `PdfCheckpoint`, `PdfVersionStatus` (a Proposed PDF's `suggestions`; `pdf.makeOriginal` asks the host), `BulkReviewAction`
- `src/transport.ts`: thin message transport and saved view state for VS Code webviews and browser tests; `createHostTransport`
- `src/selection.ts`: PDF-point/viewport geometry and selections (column-aware text, mid-line ranges, boxes cut to the selected words without line numbers (D11), handles snapping to whole words but not across the punctuation beside them (D33), a drag over several words taking a word cut at either end whole (D38), lines joined by line breaks so a word hyphenated at a line's end is rejoined (D51), region boxes, nearby text, right-click target, quote-narrowed boxes; a quote standing exactly once on the page found by its words, for captions SyncTeX places elsewhere, D58); `extractSelectedPdfRegion`, `computePdfTextRangeFromPoints`, `clampRegionRect`, `findNearbyPdfText`, `pickRightClickSelection`, `narrowRectsToQuote`, `findQuoteOnPage`
- `src/overlays.ts`: overlay pins by page and a pin's hover preview (author and first line; a change mark's says what changed), a mark's line boxes in reading order, one tint where changes are on the same words (D131); `groupOverlaysByPage`, `pinPreview`, `orderLineBoxes`, `overlapping`, `evenTints`. `src/bubble.ts`: the app's look of marks and boxes (D58; on when the host's stylesheet sets `--ptx-look: calm`, webview-doc's `hasCalmLook`): where the comment box, a change's card and the note beside a mark go (beside the words, whole on the page), a change as words, the note's content, its newest message with the earlier ones behind a triangle (none for a comment open in Review, D98); `boundsOf`, `placeBubble`, `placeUnfolding`, `changeWords`, `peekContent`; the parts of a mark another wrote than its first writer (`othersWords`, D132)
- `src/page-window.ts`: which pages are drawn (D100): those in view and near it; a page given up keeps its size, words and marks; `laidOutPages`, `pagesInView`, `pageWindow`
- `src/version-history.ts`: build history grouped by date (rebuilt versions, checkpoint PDFs and Redlines against an earlier version marked, which builds and checkpoints can be compared with), checkpoints and daily text versions by local day, and the one version banner; whether Make Original… is shown and can be clicked, and why not; `groupPdfBuildHistory`, `checkpointRows`, `textVersionRows`, `describePdfVersionStatus`, `describeMakeOriginal`
- `src/build-failure.ts`: a failed build's banner (KF D17): the first LaTeX error with its file and line, the engine and how it was chosen, the PDF still shown with its local time, its buttons; `parseLatexError`, `firstLatexError`, `describeBuildFailure`, `localTimeLabel`
- `src/change-marks.ts`: a suggestion's change mark on the Proposed PDF (KF D22): its card (what it is called, what was inserted, replaced or deleted, the comments it answers) and hover preview; `describeChangeMark`, `changePreview`
- `src/zoom.ts`: zoom limits and step, wheel, fit and scroll-target math; `clampZoom`, `stepZoom`, `wheelZoom`, `fitZoom`, `openZoom` (the view's width, for a host whose stylesheet sets `--ptx-pdf-open-zoom`: the desktop app), `zoomScrollTarget`
- `src/scroll-anchor.ts`: reading position as page plus offset, kept across reloads and zoom (P4); `captureScrollAnchor`, `scrollTopForAnchor`
- `src/drafts.ts`: the comment box's drafts (D21; the shared list and question come from webview-doc's comment-box): where one is (selected words, a box or a point), the same place selected again, and found again by its words in a new build; `pdfDraftAnchor`, `samePdfDraftAnchor`, `parsePdfDraftAnchor`, `relocatePdfDraftAnchor`. The browser entry keeps them in its state and on the host, shows each as a Draft pin, asks before throwing typed text away, and keeps undo, redo and copy in the box (D20). Its pictures are webview-doc's `PictureTray`; a reader-mode PDF's notes take none
- `src/styles.css`: PDF View styles on VS Code theme variables
- `src/css.d.ts`: type declaration for CSS imports
- `test/selection-overlays.test.ts`: selection extraction, pins by page and their hover preview (T3.2/T3.4, D5), a mark's lines in order (D58), one tint on shared words (D131); `test/bubble.test.ts`: where a box beside some words goes (D58), and a note that unfolds (D98); a mark’s parts by who wrote them (D132)
- `test/char-selection.test.ts`: selections that start or end mid-line (#5); boxes and handles not at line numbers or the row's edge (D11); handles that stop at a word's comma or bracket, keep hyphenated words whole (D33); a drag over several words that cuts a word at either end (D38); a word hyphenated at a line's end selected as the word (D51)
- `test/quote-rects.test.ts`: highlighting only the commented part of a sentence (#6); a caption's words found on the page, not when they stand twice or are too short (D58)
- `test/selection-context.test.ts`: comment targets for figures and right-clicks (P12, P13)
- `test/scroll-anchor.test.ts`: reading position across reloads and zoom (P4); `test/page-window.test.ts`: which pages are drawn and given up as one scrolls (D100)
- `test/zoom.test.ts`: PDF View zoom (#12)
- `test/build-failure.test.ts`: a failed build's first error and banner (D17)
- `test/change-marks.test.ts`: a change mark's card and hover preview (D22)
- `test/drafts.test.ts`: a draft's place: kept from a selection, matched when selected again, read back, found again in a new build (D21)
- `test/version-history.test.ts`: version history grouping and banners, daily text versions, rebuilt versions, checkpoints, Redline against an earlier version, Make Original… (only on a document's Proposed PDF, also without History when the host sends its status, D36; disabled out of date, empty or gone)

## Depends on / used by

Imports core types from @palimtex/core, `PdfTextItem` and runtime helpers from @palimtex/core/browser, the snippet editor from @palimtex/webview-doc, and pdfjs-dist.
Used by packages/extension (bundles the browser entry, its CSS and the PDF.js worker; the host imports the protocol types and `PdfOverlayPin`) and the PDF pages in scripts/webview-scenarios.

## Build and test

`npm run build` compiles this package and bundles the browser entry into the extension's dist folder (webview-pdf.js, .css and the worker). Unit tests run in Node with `npm run check` (vitest, on hand-built text items, no PDF.js).
Browser behaviour: `npm run build && npm run test:webview -- pdf` (needs Chrome).

## Rules when changing here

- Source runs in a browser: no Node APIs (fs, path, process) under src; tests may use them.
- Talk to the host only through the message types in the protocol module, sent with `createHostTransport`. Controls carry `data-action` names, which the desktop app's stylesheet (packages/app/src/webview/theme.css) uses; a renamed or new control is checked by packages/app/test/paper.test.ts.
- Runtime imports from core only through `@palimtex/core/browser`; `@palimtex/core` is for `import type` only.
- Rects are top-left PDF points; convert to screen pixels only with the selection helpers at the current scale, so boxes survive zoom.
- Keep logic pure in the small modules so it can be unit-tested; the browser entry only wires DOM and messages.
- A comment keeps its selected text (a point keeps nearby text), not just coordinates (P13).
- Known failures #2, #4, #5, #6, #10 to #14, P4, P12, D2, D5, D10, D11, D17, D20, D21, D22, D36, D38, D50, D51, D98 and D127 are replayed in scripts/webview-scenarios; keep them passing and add invented-content variants for new reports.
- No lists beside the pages (D5): comments, to-dos and suggestions are listed in the review sidebar; a pin points to its card there.
