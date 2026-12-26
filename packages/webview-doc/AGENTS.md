---
name: webview-doc
description: The Document View webview (@palimtex/webview-doc), with the lossless ProseMirror projection of LaTeX, Editing/Suggesting/Reviewing modes, Track Changes, previews, figure cards and the backslash command picker; look here for anything shown or typed inside Document View.
depends: @palimtex/core (type imports only), @palimtex/core/browser (runtime), prosemirror-*, katex
---

## Owns / does not own

Owns everything that runs inside the Document View webview: LaTeX to ProseMirror projection and back to source ops, editing and suggesting controllers, previews, cards and popovers.
Does not own the VS Code side (panel, buffer sync, applying ops, figure import: packages/extension/src), review state and ops (packages/core/src) or the PDF View (packages/webview-pdf).

## What is where

- `src/webview.ts`: browser entry bundled as the Document View; builds the editor over the whole view (no cards list: a clicked highlight or suggestion asks the review sidebar for its card), toolbar, outline, raw-block/figure/table cards, and handles host messages (Add To-do opens the comment box; the box says Saving… until the host answers, D8; a resolved or settled item's sidebar card outlines where it was for a moment, D10; what the cards open in Review are about stays lit through every redraw, `light`, D127; typed text is kept as a draft per selection, its words marked with a pin, asked about before it is thrown away, and back after a reload, D21); `mountDocumentWebview`
- `src/index.ts`: package entry re-exporting the pure modules below for the extension host, the PDF webview and tests (not the browser entry)
- `src/protocol.ts`: host/webview message and mode types (a `suggest.sync` and its `suggest.synced` reply share an id, as a `comment.create` and its `comment.saved`; `review.lit` gives every `LitPlace` of the open cards, PDF View's too, D127); `HostToWebviewMessage`, `WebviewToHostMessage`, `EditorMode`, `ViewMode`, `SuggestSyncAction`, `SuggestSyncReply`, `OutlineFile`; `document.load`'s `readOnly`: why a file can be read and commented on and not changed (T28)
- `src/schema.ts`: ProseMirror schema (paragraph, heading, lists, figure/caption/raw LaTeX blocks, math and cite/ref/label chips, comment and pending insert/delete marks); `palimtexSchema`
- `src/projection.ts`: lossless projection of a .tex source through core `partition`/`tokenizeInline` into a doc, and minimal source ops back; lists keep their own options, labels and indentation, each run of words its own place in the file, and an op on a block not mapped exactly is checked against what the editor shows (D77); `projectLatexToDoc`, `serializeBlockNode`, `inlineRuns`, `inlineTokensToPMNodes`, `diffProjectedBlocksToSourceOps`, `serIdxToOrigOffset`, `headingPrefixLen`
- `src/editing.ts`: Native Editing: atomic-safe Backspace/Delete/Enter, bold/italic/underline, input rules, IME guard, Reviewing read-only guard, typed U+00A0 stored as a space (D9); `NativeEditingController`, `createNativeEditingPlugins`, `createTypedSpacePlugin`, `createPalimtexInputRules`, `safeBackspace`
- `src/suggesting.ts`: Suggesting mode, coalescing typing into pending revisions (core rechecks them after direct edits); one sync with the host at a time, ended only by its own reply, whose effects outlast older states (D9); `SuggestingController`, `SuggestSyncTracker`
- `src/track-changes.ts`: inline Track Changes with pending insert/delete marks, hydrating revisions into the doc and syncing edits back; `rewriteSuggestingTransaction`, `hydrateInlineRevisionsIntoDoc`, `extractTrackedRuns`, `planSuggestingSync`
- `src/structural-decorations.ts`: decorations for suggestions and comments (redline, structural badges, figure/equation suggestions, highlights, to-do margin markers; the clean view shows only what the Proposed PDF compiles; none for a suggestion already in the file, D25; the person's words under the agent's correction struck in amber, D118); `buildSuggestionDecorations`, `isDisplayEquationLatex`, `isFigureLatex`
- `src/popover.ts`: selection to source-range mapping both ways, comment/replace popover actions, revision card models (the review sidebar's suggestion groups and conflicts); `resolveSelectionToSourceRange`, `resolveSourceRangeToPmRange`, `buildCommentAction`, `buildDeterministicReplaceAction`, `buildRevisionCards`
- `src/preview.ts`: pure LaTeX preview helpers (balanced args, KaTeX cleanup, tables, caption ranges, macro expansion; `\includegraphics`, comments and brace scanning come from core); `extractBalancedCommandArg`, `prepareKatexLatex`, `parseLatexTable`, `tableInBlock` (which blocks draw a table as cells, for the card and the light), `expandPreviewMacros`
- `src/inline-views.ts`: KaTeX and chip node views for inline atoms, images outside a figure, rich snippet rendering; `createInlineAtomNodeViews`, `renderKatexPrepared`, `renderRichLatexSnippet`. `src/layout.ts`: how LaTeX that only lays out is shown (D72): layout environments in words, an image's width, rows of images and centred text, commands that say nothing to a reader; `environmentLabel`, `inlineImage`, `isLayoutCommand`, `markOf`, `layoutDecorations`
- `src/figures.ts`: figure environment LaTeX and validated insert/update ops; `buildFigureLatex`, `makeInsertFigureOp`, `makeUpdateFigureOp`, `normalizeFigureIncludePath`
- `src/snippet-editor.ts`: single-region rich editor with raw LaTeX fallback (used by the PDF View replace box and the sidebar's suggestion Edit box); `createDocSnippetEditor`, `canEditSnippetAsRichDoc`, `computeSnippetLatexFromDoc`, `computeMinimalSnippetDiff`
- `src/command-catalog.ts`: catalogue of insertable LaTeX commands and context filtering; `LATEX_COMMAND_CATALOG`, `filterLatexCommands`
- `src/command-composition.ts`: backslash command pre-edit state machine and ProseMirror plugin (no doc change until confirmed); `CommandCompositionController`, `createCommandCompositionPlugin`
- `src/parameter-picker.ts`: shared citation/reference parameter picker popup; `createParameterPicker`
- `src/todo-toggle.ts`: the comment box's To-do switch and the to-do type picker (also used by PDF View and Make To-do); `createTodoToggle`, `createTodoTypePicker`; `src/comment-box.ts`: what every comment, reply and edit box shares (also PDF View's and the sidebar's): drafts kept per anchor and found again by their words, a sent draft marked with its save until the host has recorded it (D21), undo and redo kept inside text fields (D20), the Discard / Keep as draft question; `putDraft`, `findDraft`, `mergeDrafts`, `markSaving`, `settleSaving`, `forgetSaved`, `relocateSourceAnchor`, `keepEditHistoryInTextFields`, `createDiscardPrompt`
- `src/look.ts`: whether the host's stylesheet asks for the app's calm look (`--ptx-look: calm`; VS Code's does not, D58); `hasCalmLook`. `src/lit.ts`: what is lit for a span of the source, block by block, so every span lights something (D127); `litDecorations`, `cellsDrawnIn`; what stays chosen in a view when other cards are opened or folded (PDF View's too); `chosenAfter`. `src/change-words.ts`: a suggestion's change as the words struck and inserted, what stays shortened; `changeParts`, `drawChange` (both also used by PDF View and the sidebar), and the agent's correction with the person's words between (`correctionParts`, `drawCorrection`, D118). `src/styles.css`, `src/css.d.ts`: Document View styles on VS Code theme variables; the CSS import type
- `test/projection.test.ts`: schema and lossless projection, an `\input` preamble's definitions as raw blocks (D26), figure cards only for one live unstarred image, fast-check zero-edit zero-op property, LaTeX tie (#3); a heading's label on its own line (D57); reads basic-paper and malformed fixtures. `test/lists.test.ts` (lists, D77; D73), `test/nested-formatting.test.ts` (D77), both with random edits; `test/layout.test.ts` (D72)
- `test/editing.test.ts`: Native Editing (atomic macros, byte-exact undo, CJK/emoji IME, input rules, underline, Enter, typed spaces D9); reads basic-paper and cjk-paper
- `test/suggesting.test.ts`: Suggesting coalescing, in-place revision editing, Track Changes, clean view without conflicting suggestions, one suggestion per typed word however the host answers (D9), the person's words before the agent's correction (D118); uses a temp copy of basic-paper
- `test/popover.test.ts`: selection popover mapping, comment and to-do actions, and revision cards (grouped by all linked suggestions, unlike core's accept closure); reads basic-paper
- `test/preview.test.ts`: math, figure and table preview helpers; reads basic-paper
- `test/figures-docview.test.ts`: pending figure insertions as cards (P2), comments on a figure (#1), words, captions, figures and tables lit (D127); `test/lit.test.ts`: for any span of any fixture, every block that draws some of it is lit and no other, inside words only words, and chosen words exactly (fast-check, D127); reads every fixture
- `test/snippet-editor.test.ts`: snippet editor helpers for the single-region PDF replace; `test/change-words.test.ts`: a change as words (D58), a correction as one (D118); `test/command-composition.test.ts`: backslash command composition, filtering by packages and mode, Enter confirm
- `test/comment-box.test.ts`: comment box drafts (one per anchor, merged, read back, following their words, a save's mark kept while the text is the same and settled by the answer) and which keys undo or redo on each platform (D20, D21)

## Depends on / used by

Imports core types from @palimtex/core and runtime code from @palimtex/core/browser, plus prosemirror-* and katex. Never imports vscode or the extension.
Used by packages/extension (bundles the browser entry; the host imports the protocol types, figure op helpers and revision cards; the sidebar the snippet editor and comment box helpers), packages/webview-pdf (snippet editor, comment box helpers) and the Document View pages in scripts/webview-scenarios.

## Build and test

`npm run build` compiles this package and bundles the browser entry into the extension's dist folder (webview-doc.js and .css). Unit tests run in Node with `npm run check` (vitest; `@palimtex/webview-doc` resolves to the source index).
Browser behaviour: `npm run build && npm run test:webview -- document-view` (needs Chrome).

## Rules when changing here

- Source runs in a browser: no Node APIs (fs, path, process) under src; tests may use them.
- Talk to the host only through the message types in the protocol module; a new message needs its type there and a handler in the extension host. Controls carry `data-action` names, which the desktop app's stylesheet (packages/app/src/webview/theme.css) uses; a renamed or new control is checked by packages/app/test/paper.test.ts.
- Runtime imports from core only through `@palimtex/core/browser`; `@palimtex/core` is for `import type` only.
- Keep projection lossless: core partition and inline tokens rejoin to the exact source, and an unedited doc diffs to zero ops (fast-check guarded).
- Never write canonical files: Editing sends ops, Suggesting sends revision proposals, Reviewing is read-only, and creating a comment never starts an agent.
- Atomic inline nodes (math, cite, ref, macros) are selected before deletion and never merged into raw LaTeX or figure blocks.
- Known failures #1, #3, #14, P1, P2, D6 (no list beside the text; the review sidebar holds the cards), D9, D20, D21, D72, D73, D77 and D127 are covered here and in scripts/webview-scenarios; keep them passing and add invented-content variants for new reports.
