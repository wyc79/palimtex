# PalimTeX Status

**Current Milestone:** M4 Complete (Headless & Contract Verified) & M3 Partial (**Quick Render PDF** Done) — **M3 Remaining Next** (PDF.js View, SyncTeX & Unified Review Sidebar)  
**Latest Verified Run:** `npm run check` (`tsc -p tsconfig.json`, `eslint .`, `prettier --check .`, `vitest run`: **18 test files, 73 tests passing**, `6.18s`) + `npm run build` (`extension.cjs`, `webview-doc.js`, `webview-doc.css`).

## Milestones & Tasks

| Milestone / Task | Status | Scope & Verified Artifact |
|---|---|---|
| **M0** Foundation & Fixtures | Done | Docs, roadmap, `tests/fixtures/{basic-paper,cjk-paper,malformed}` (`basic-paper` compiled via `latexmk` in `/tmp`) |
| **M1 (T1.1–T1.9)** Core & CLI | Done | `@palimtex/core` & `@palimtex/cli` (`init`, `status`, `round`, `comments`, `revisions`, `batch`, `session`, `history`, `context`, `verify`, `recover`, `render`, `consolidate`), plus `per-user` history streams (`palimtex/history/users/<actor>.jsonl` + `.diff.md`) & outermost `findProjectRoot` consolidation |
| **M2 / T2.1–T2.6** VS Code Document View & UX Polish | Done | `CustomTextEditorProvider`, Markdown prose unwrapping, Word-style inline Track Changes, KaTeX `\label` fix, inline Figure Card image + expandable caption + no-op guard, HTML table preview (`preview.ts`), anchored inline comment highlights + OS Dictation trigger (`🎙 Dictate`) + double-click edit + `×` delete + draggable range handles, workspace-root unification prompt |
| **M3 (Partial)** Quick Render PDF | Done | `findRootTexForFile`, `detectLatexEngine`, shadow `renderPdf`/`renderPdfAsync` (`-f` non-fatal BibTeX/warning resilience, default `rendered_pdfs/` with `_YYYYMMDD-HHmmss` timestamps), `palimtex render`, Explorer context + Document View `Folder...` & `Render PDF` buttons, `PalimTeX: Set Render Output Folder`, `Open in System Preview` |
| **M3 (Remaining)** PDF.js View, SyncTeX & Sidebar | Pending | PDF.js viewer + area selection, SyncTeX uncertainty (`anchors`), Unified Review Sidebar |
| **M4** `palimtex-review` Skill (`wyc79/skill-skill` layout) | Done (Headless Verified) | `skills/palimtex-review-skill/` (`README.md`, `LICENSE`, `.gitignore`, `palimtex-review/{SKILL.md,references/*,assets/AGENTS-template.md}`, 12-case + 20-trigger `evals/`, `grade.mjs`, `m4-skill.test.ts`); interactive VS Code reload & live external multi-model 3x LLM eval arms remain user-triggered |
| **M5** Polish, Packaging & Performance | Pending | Full packaging, docs & end-to-end polish |

## Decisions Recorded

- **Q1:** Per-file `CustomTextEditorProvider` + outline rail for P0.
- **Q2:** Structural-suggestion decorations prototyped (`Split ¶` / `Merge ¶` / `Format` / `+ Figure`).
- **Q3:** Immutable snapshot batch per `session capture`.
- **Q4:** Publishing and licensing deferred until later.
- **Q5:** Skills live under `skills/palimtex-review-skill/` matching `wyc79/skill-skill` (`palimtex-review/` installable unit alongside `evals/`), enforcing surrounding grammar/fact checks on deterministic edits and preferring inline anchored agent comments (`--actor-kind agent`) over detached summary lists.
