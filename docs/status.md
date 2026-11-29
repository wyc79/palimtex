# PalimTeX Status

**Current Milestone:** M2 Complete — **M3 Next** (PDF.js View, SyncTeX & Unified Review Sidebar)  
**Latest Verified Run on M2 (`m2/t2.6-popover-controls`):** `npm run check` (`tsc -p tsconfig.json`, `eslint .`, `prettier --check .`, `vitest run`: **16 test files, 61 tests passing**, `5.34s`) + `npm run build` (`extension.cjs` 261 KB, `webview-doc.js` 1.1 MB, `webview-doc.css` 1.4 MB; `projectLatexToDoc methods.tex = 0.13ms`). VS Code Extension Development Host interactive UI verification is pending human launch.

## Milestones & Tasks

| Milestone / Task | Status | Scope & Verified Artifact |
|---|---|---|
| **M0** Foundation & Fixtures | Done | Docs, roadmap, `tests/fixtures/{basic-paper,cjk-paper,malformed}` (`basic-paper` compiled via `latexmk` in `/tmp`) |
| **M1 (T1.1–T1.9)** Core & CLI | Done | `@palimtex/core` & `@palimtex/cli` (`init`, `status`, `round`, `comments`, `revisions`, `batch`, `session`, `history`, `context`, `verify`, `recover`) |
| **M2 / T2.1** Extension Host & Outline | Done | `CustomTextEditorProvider`, `EditorBufferRegistry`, `EventLogTailer`, manuscript outline, UTF-16→line/col bridge |
| **M2 / T2.2** ProseMirror Schema & Projection | Done | Lossless LaTeX ↔ ProseMirror projection (`projectLatexToDoc`, `diffProjectedBlocksToSourceOps`) & `structural-decorations.ts` |
| **M2 / T2.3** Native Rich-Text Editing | Done | `@palimtex/core/browser`, `NativeEditingController`, bold/italic/Enter/Backspace/InputRules, IME guard, Reviewing read-only |
| **M2 / T2.4** Suggesting Mode & View Toggle | Done | `SuggestingController` (1500 ms coalescing, edit-in-place supersede), `reconcileEditingOverPending`, Redline vs Clean Proposed toggle |
| **M2 / T2.5** Figures & Asset Bridge | Done | Editable `figure_block` card ops, `listProjectImages`, QuickPick/import/drop image Staging/Reference transactions |
| **M2 / T2.6** Selection Popover, Inline Cards & External Reconciliation | Done | Selection→source resolver, `Comment` (`autoInvokeAgent: false`) + deterministic `Replace`, dependency/batch cards, full UI & external conflict detection |
| **M3** PDF.js View, SyncTeX & Sidebar | Pending | PDF.js viewer + area selection, SyncTeX uncertainty (`anchors`), Unified Review Sidebar |
| **M4** `palimtex-review` Skill & Agent Adapters | Pending | Companion skill & structured/workspace workflow integration |
| **M5** Polish, Packaging & Performance | Pending | Full packaging, docs & end-to-end polish |

## Decisions Recorded

- **Q1:** Per-file `CustomTextEditorProvider` + outline rail for P0.
- **Q2:** Structural-suggestion decorations prototyped (`Split ¶` / `Merge ¶` / `Format` / `+ Figure`).
- **Q3:** Immutable snapshot batch per `session capture`.
- **Q4:** Publishing and licensing deferred until later.
