# PalimTeX Status

**Current Milestone:** M4 Complete (Headless & Contract Verified) & M3 Partial (**Quick Render PDF** Done) — **M3 Remaining Next** (PDF.js View, SyncTeX & Unified Review Sidebar)  
**Latest Verified Run:** `npm run check` (`tsc -p tsconfig.json`, `eslint .`, `prettier --check .`, `vitest run`: **18 test files, 100 tests passing**, `8.57s`) + `npm run build` (`extension.cjs`, `webview-doc.js`, `webview-doc.css`).

## Milestones & Tasks

| Milestone / Task | Status | Scope & Verified Artifact |
|---|---|---|
| **M0** Foundation & Fixtures | Done | Docs, roadmap, `tests/fixtures/{basic-paper,cjk-paper,malformed}` (`basic-paper` compiled via `latexmk` in `/tmp`) |
| **M1 (T1.1–T1.9)** Core & CLI | Done | `@palimtex/core` & `@palimtex/cli` (`init`, `status`, `round`, `comments`, `revisions`, `batch`, `session`, `history`, `context`, `verify`, `recover`, `render`, `consolidate`), plus `per-user` history streams (`palimtex/history/users/<actor>.jsonl` + `.diff.md`) & outermost `findProjectRoot` consolidation |
| **M2 / T2.1–T2.6** VS Code Document View & UX Polish | Done | `CustomTextEditorProvider`, Markdown prose unwrapping, Word-style inline Track Changes (hydrated `pending_insert`/`pending_delete` marks for seamless cursor traversal, hesitate/append coalescing via `supersedeRevisions` + `suggest.sync`, normalized mark attrs, and mark-aware offset mapping), first-class `\underline` + `B`/`I`/`U`/Undo/Redo toolbar & contextual VS Code keybindings (`Cmd/Ctrl+B/I/U/Z/Shift+Z/Y`), KaTeX `\label` fix, inline Figure Card image + expandable caption + no-op guard, HTML table preview (`preview.ts`), anchored inline comment highlights + OS Dictation trigger (`🎙 Dictate`) + double-click edit + `×` delete + draggable range handles, workspace-root unification prompt; Table Cards with click-cell / drag-region commenting (inline & `\input` tables), `\makecell`/siunitx/custom-macro expansion, rendered first-class `caption_block` with inline editing/redlines/comments, instant inline `$...$`/`\ref`/`\cite`/`\texttt` InputRules + KaTeX/equation suggestion cards, neutral gray Equation Cards (click rendered to comment + editable/commentable raw LaTeX) with green/red diff colors, cleanly rendered inline macros (`\texttt`, `\textsc`, `\underline`, `\url`, `\href`, `\num`/`\SI`), and pointer-release down-right comment popover |
| **M3 (Partial)** Quick Render PDF | Done | `findRootTexForFile`, `detectLatexEngine`, shadow `renderPdf`/`renderPdfAsync` (`-f` non-fatal BibTeX/warning resilience, default `rendered_pdfs/` with `_YYYYMMDD-HHmmss` timestamps), `palimtex render`, Explorer context + Document View `Folder...` & `Render PDF` buttons, `PalimTeX: Set Render Output Folder`, `Open in System Preview` |
| **M3 (Remaining)** PDF.js View, SyncTeX, External Annotations & Sidebar | Pending | `T3.2–T3.6`: Built-in PDF.js viewer (replacing raw `vscode.open` binary fallback on `Render PDF`) + area selection, SyncTeX uncertainty (`anchors`), Dual-Surface Revision Cards, Unified Review Sidebar, External PDF reader annotations import (`palimtex pdf import-annotations`) & provenance |
| **M4** `palimtex-review` Skill (`wyc79/skill-skill` layout) | Done (Headless Verified; `T4.6` planned post-`T3.6`) | `skills/palimtex-review-skill/` (`README.md`, `LICENSE`, `.gitignore`, `palimtex-review/{SKILL.md,references/*,assets/AGENTS-template.md}`, 12-case + 20-trigger `evals/`, `grade.mjs`, `m4-skill.test.ts`); interactive VS Code reload & live external multi-model 3x LLM eval arms remain user-triggered; `T4.6` extends skill for external PDF reader batch comments once `T3.6` lands |
| **M5** Polish, Packaging & Performance | Pending | Full packaging, docs & end-to-end polish |

## Decisions Recorded

- **Q1:** Per-file `CustomTextEditorProvider` + outline rail for P0.
- **Q2:** Structural-suggestion decorations prototyped (`Split ¶` / `Merge ¶` / `Format` / `+ Figure`).
- **Q3:** Immutable snapshot batch per `session capture`.
- **Q4:** Publishing and licensing deferred until later.
- **Q5:** Skills live under `skills/palimtex-review-skill/` matching `wyc79/skill-skill` (`palimtex-review/` installable unit alongside `evals/`), enforcing surrounding grammar/fact checks on deterministic edits and preferring inline anchored agent comments (`--actor-kind agent`) over detached summary lists.
- **Q6:** PalimTeX uses its own built-in PDF.js Webview (`T3.2`) for in-VS-Code PDF viewing and commenting (replacing `vscode.open` binary fallback on `Render PDF`), and plans external PDF reader annotation import (`T3.6`) plus `palimtex-review` batch-change and history-recording support (`T4.6`) — recorded in plan, deferred until M3 implementation.
