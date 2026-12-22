# PalimTeX MVP Implementation Plan

> **Version:** 0.1.2 (aligned with `app-v0.1.2` — M1–M4 Complete; M5 In Progress; M6 Desktop App Mac preview published)
> **Date:** 2026-11-29  
> **Target Audience:** Any coding agent or engineer picking up this repository with zero prior conversation context. Read [system-design.md](../architecture/system-design.md), [technical-feasibility.md](../research/technical-feasibility.md), and [competitive-analysis.md](../research/competitive-analysis.md) before executing Phase 1.

**Workflow:** Branch-driven development — one branch per task named `m1/t1.N-<slug>`, merged `--no-ff` into `main` after `npm run check` passes.

---

## 1. Scope Reassessment & Vertical Slice Strategy

The full P0 specification spans five rich pillars plus General-Purpose Agent Track Changes. Building horizontal layers (e.g., finishing the entire visual editor before touching the review core or CLI) creates high integration risk and delays validation of PalimTeX's true differentiation.

Instead, we structure the MVP into **five vertical, end-to-end demonstrable milestones (M1–M5)** over a single TypeScript monorepo (`npm workspaces`). Every milestone ends with a runnable, tested vertical slice that preserves canonical source integrity.

```mermaid
flowchart LR
    M1["M1: Shared Review Core +\nHeadless CLI + General-Purpose\nStaging Sessions (Weeks 1–3)"]
    M2["M2: ProseMirror Document View +\nEditing & Suggesting Mode +\nFigure Transactions (Weeks 4–7)"]
    M3["M3: PDF View + Dual-Surface\nAnchors + Unified Sidebar\n(Weeks 8–10)"]
    M4["M4: Companion Skill (skill-skill\nTest-First) + Historical\nCross-Check (Weeks 11–12)"]
    M5["M5: Polish, Hardening,\nPerformance, Packaging &\n28-Step Demo (Weeks 13–14)"]

    M1 --> M2
    M1 --> M3
    M1 --> M4
    M2 --> M3
    M2 --> M5
    M3 --> M5
    M4 --> M5
```

### Estimated Total Effort
- **1 senior full-stack/VS Code engineer:** ~14 weeks (or ~8–10 weeks with 2 engineers / parallel coding-agent assistance working on M2, M3, and M4 in parallel after M1 locks down the core contracts).

---

## 2. Target Monorepo Layout (Created Starting in M1)

```text
palimtex/
├── package.json                     # npm workspaces root + shared scripts
├── tsconfig.base.json
├── packages/
│   ├── core/                        # @palimtex/core — zero VS Code deps
│   │   ├── src/
│   │   │   ├── project/             # root discovery, .tex \input graph, .bib parser
│   │   │   ├── source/              # lossless block scanner, unified-latex helpers, SourceOp
│   │   │   ├── anchors/             # anchor model, contextual rebaser, PDF text normalizer
│   │   │   ├── events/              # JSONL append-only log, advisory lockfile, state projector
│   │   │   ├── revisions/           # batches, conflict detector, dependency groups, staging capture
│   │   │   ├── transactions/        # WAL journal (tx-journal.json), asset staging & rollback
│   │   │   ├── history/             # progressive historical retriever, claim/section matcher
│   │   │   └── verify/              # deterministic checks (\cite, \ref, braces, shadow compile)
│   │   └── test/
│   ├── cli/                         # @palimtex/cli -> `palimtex` binary (bundles core)
│   ├── webview-doc/                 # ProseMirror Document View + KaTeX + redline marks
│   ├── webview-pdf/                 # PDF.js viewer + text/region selection + cards
│   └── extension/                   # VS Code extension host + Sidebar + LaTeX Workshop bridge
├── skills/
│   └── palimtex-review-skill/       # Built strictly with wyc79/skill-skill layout
│       ├── README.md
│       ├── LICENSE
│       ├── .gitignore
│       ├── palimtex-review/
│       │   ├── SKILL.md             # <500 lines; all mandatory rules & workflow map
│       │   └── references/
│       │       ├── batch-review.md
│       │       ├── general-editing.md
│       │       ├── historical-crosscheck.md
│       │       ├── verification.md
│       │       └── cli-protocol.md
│       └── evals/
│           ├── evals.json           # 12 cases (8 dev / 4 holdout) written BEFORE SKILL.md
│           ├── trigger_queries.json # 10 positive + 10 near-miss negative triggers
│           └── results/records.jsonl
├── tests/
│   ├── fixtures/                    # IEEEtran, acmart, CVPR, NeurIPS, thesis, CJK, malformed, repeated
│   └── e2e/                         # VS Code Extension Host + Webview Playwright/Mocha tests
└── docs/                            # Research, architecture, plans (already created)
```

---

## 3. Detailed Milestone Breakdown

### Milestone 1 (Weeks 1–3): Shared Review Core, Headless CLI & General-Purpose Agent Track Changes
**Goal:** A complete, headless, battle-tested review engine and `palimtex` CLI that works independently of VS Code, proving canonical source protection, both agent intake paths (structured proposals + isolated staging workspaces), WAL asset recovery, and historical retrieval.

**Tasks:**
1. **T1.1 Workspace Scaffolding:** Initialize TypeScript monorepo (`packages/core`, `packages/cli`), Vitest + `fast-check`, ESLint/Prettier.
2. **T1.2 Project Discovery & `.tex` Graph:** Discover `main.tex` (via `palimtex/config.json`, `% !TEX root`, or `\documentclass`), parse `\input`/`\include` graph, detect `figures/` conventions and `references.bib`.
3. **T1.3 Event Log & Concurrency Layer:** Implement `palimtex/history/events.jsonl` append-only writer with advisory lockfile (`events.lock`), schema version `1`, deterministic state materializer, and `palimtex/.gitignore` auto-generation.
4. **T1.4 Lossless LaTeX Block Partitioner & `SourceOp` Engine:** Implement byte-exact block/inline scanner (`concat(blocks) === source`), `@unified-latex/unified-latex-util-parse` inline enrichment, `SourceOp` validation (`expectedOriginal` + `baseSha256`), and contextual rebaser.
5. **T1.5 Anchors, Comments, Revisions & Batches:** Implement shared `Anchor` (`valid`/`rebased`/`ambiguous`/`orphaned`/`deleted`/`pdf_only`), `Comment`, `RevisionBatch`, `Revision` (with many-to-many `commentIds[]` allowing empty `[]` for general-purpose agent edits), `ReviewRound`, and `supersede` events.
6. **T1.6 Asset Transactions & Crash Recovery:** Implement `palimtex/staging/assets/`, `tx-journal.json` WAL commit/rollback, shared pre-existing asset protection (`reference_existing`), and startup recovery.
7. **T1.7 Isolated Agent Editing Workspace (`session` commands):** Implement `palimtex session start` (top-level entry copy skipping `palimtex`/`.git`, hardlinking existing images), `session capture [--incremental]` (diffing text + binary assets into a named `RevisionBatch` without touching canonical files), and `session discard`.
8. **T1.8 Historical Retrieval & Deterministic Verifier:** Implement progressive context retriever (`same-anchor`, `same-section`, `rejected-revisions`, keyword/claim overlap) and deterministic verifier (missing `\cite` keys, broken `\ref`, unbalanced environments/braces, optional shadow `latexmk`).
9. **T1.9 Local CLI (`palimtex`):** Wire all JSON-output subcommands (`status`, `comments`, `revisions`, `batch`, `session`, `history`, `context`, `verify`) with documented exit codes and no unguarded agent auto-accept.

**M1 Acceptance Criteria & Demo:**
- CLI creates Round 1 comments, accepts structured proposals, captures a multi-file general-purpose staging session (`sections/*.tex` + `references.bib` + new figure), verifies canonical files are SHA-256 unchanged, runs crash-recovery test cleanly, and retrieves Round 1 resolved/rejected decisions in Round 2.
- 100% pass on unit + `fast-check` lossless partition property tests across all fixtures.

---

### Milestone 2 (Weeks 4–7): VS Code Extension + ProseMirror Document View + Tracked Native Editing
**Goal:** First-class visual Markdown-like LaTeX authoring in VS Code with Editing & Suggesting modes, inline Track Changes redlines, figure insertion, and external raw-source sync.

**Dependencies:** M1 (`@palimtex/core`).

**Tasks:**
1. **T2.1 Extension Host & Buffer Sync:** Register PalimTeX Custom Editor / Document View Webview panel, watch `events.jsonl` (live tailing external CLI updates), track dirty `TextDocument` buffers (`editor-buffers.json`), and implement `WorkspaceEdit` acceptance bridge.
2. **T2.2 ProseMirror Document Schema & Projection:** Map `@palimtex/core` block partition into ProseMirror (`heading`, `paragraph`, `bullet_list`, `ordered_list`, `figure_block`, `raw_latex_block`; marks `bold`, `italic`, `comment_highlight`, `pending_insert`, `pending_delete`; atomic inline nodes `inline_math`, `citation_chip`, `ref_chip`, `protected_macro`). Render math via KaTeX.
3. **T2.3 Native Editing Mode:** Direct caret typing, Backspace/Delete preserving adjacent atomic macros, paragraph splitting/merging, basic inline formatting (`Cmd/Ctrl+B`/`I`), Markdown-like input shortcuts (`## `, `- `, `1. `), copy/cut/paste, CJK/IME composition buffering (`view.composing`), and unified Undo/Redo synced with VS Code.
4. **T2.4 Suggesting Mode & Keystroke Grouping:** Intercept ProseMirror transactions in Suggesting mode, coalesce contiguous typing (`1500 ms` / caret-move / boundary rules) into logical `Draft` → `Pending` revisions without mutating canonical `.tex`, render inline visual insertions/deletions, support editing pending suggestions in place, and handle Editing-over-Pending conflict detection.
5. **T2.5 Figure & Image Insertion:** Support selecting existing project images, importing local images, paste/drag-drop between paragraphs, editable caption/label/width card, and staged asset transactions in Suggesting mode.
6. **T2.6 Selection Popover & Inline Revision Controls:** Contextual popover with `Comment / Ask Agent` (persists immediately; never auto-invokes an agent) and deterministic `Replace` (shows editable native LaTeX snippet), plus inline Accept/Reject cards for single revisions, dependency groups, and batches, and Clean-Proposed vs. Redline view toggle.

**M2 Acceptance Criteria & Demo:**
- User opens multi-file test manuscript in VS Code, edits prose directly next to `\method{}`, splits/merges paragraphs, inserts a figure with caption/label, switches to Suggesting mode, types tracked edits, verifies canonical `.tex` is untouched, edits a pending suggestion, accepts one and rejects another, edits raw `.tex` in parallel VS Code tab and sees conflict/rebase handling work cleanly.

---

### Milestone 3 (Weeks 8–10): PDF View, Dual-Surface Sync, Shadow Compilation & Unified Sidebar
**Goal:** Complete dual-surface review across Document View and publication-accurate PDF View backed by one shared state and sidebar.

**Dependencies:** M1, M2.

**Tasks:**
1. **T3.1 Compilation & LaTeX Workshop Bridge:** Detect and reuse `latex-workshop.latex.recipes` when installed (fallback: `latexmk -pdf -synctex=1`); implement debounced cancellable shadow builds for **Proposed Clean PDF** (`palimtex/build/proposed/`) and optional non-fatal **Redline PDF** (`latexdiff --flatten` in `palimtex/build/redline/`); enforce VS Code Workspace Trust and safe shell-escape defaults.
2. **T3.2 PDF.js Webview & Smart Selection:** Ship PalimTeX's own built-in PDF.js custom viewer inside VS Code (do NOT rely on stock VS Code's built-in file viewer, which opens `.pdf` as raw binary unless a separate PDF extension is installed); update `Render PDF` to open rendered PDFs in PalimTeX's PDF.js Webview (or System Preview by user preference, never a raw binary text tab). Implement column-aware text selection with `lineno` margin-number filtering, ligature/hyphenation normalization, and Shift/tool-toggled **rectangular region selection** for figures/tables/equations.
3. **T3.3 Bidirectional SyncTeX + Explicit Uncertainty Anchoring:** Implement `synctex edit` + `±10`-line normalized alignment for PDF → Source anchoring (degrading cleanly to `source_block` or `pdf_only` when confidence `< 0.85` or ambiguous) and `synctex view` + `MAX_LINE_HEIGHT = 36` pt guard for Source → PDF comment & revision markers.
4. **T3.4 Dual-Surface Revision Cards & Controls:** Render comment pins, revision highlights, and accept/reject cards on PDF View synchronized in real time with Document View; support Original / Proposed / Redline PDF switcher and `"Reveal in Document View"` / `"Jump to Source"`.
5. **T3.5 Unified Review Sidebar:** Single VS Code Tree/Webview sidebar displaying active Review Round, Open Comments (Document + PDF + PDF-only), Pending Revision Batches (manual + comment-driven agent + general-purpose agent sessions), Conflict warnings, Verification findings, and searchable Historical Rounds/Comments/Rejected Revisions with Reopen & Supersede controls.
6. **T3.6 External PDF Reader Annotations Import & Provenance:** Parse standard PDF annotations (`/Text` sticky notes, `/Highlight`, `/StrikeOut`, `/Underline`, `/FreeText` — author, timestamp, page, rect, quoted text, comment body) from externally annotated PDFs (macOS Preview, Adobe Acrobat, Zotero, PDF Expert, Notability, etc.) via `@palimtex/core` and `palimtex pdf import-annotations <annotated.pdf>`. Anchor imported comments to `.tex` via SyncTeX + normalized quote matching (degrading cleanly to `pdf_only` when ambiguous or unmapped), deduplicate repeated imports by annotation fingerprint/ID, and persist them in the per-user history stream (`palimtex/history/users/<actor>.jsonl` + `.diff.md`) with full provenance (source PDF filename, external annotation ID, author, timestamp).

**M3 Acceptance Criteria & Demo:**
- Comment created on two-column PDF (both text selection with `lineno` and rectangular figure region) appears immediately in Document View & Sidebar with one shared ID; accepting/rejecting a revision in either surface updates both surfaces and refreshes Proposed PDF; duplicate-paragraph comment explicitly flags `ambiguous`; broken `latexdiff` build never blocks Document View or canonical PDF; externally annotated PDF imported via `palimtex pdf import-annotations` creates deduplicated comments with SyncTeX/`pdf_only` anchors and recorded provenance.

---

### Milestone 4 (Weeks 11–12): Companion Skill (`palimtex-review`) via `wyc79/skill-skill` Test-First Workflow
**Goal:** Independently installable, cross-agent companion Skill (`palimtex-review`) engineered, baseline-tested, graded, and gated using **`wyc79/skill-skill`** (`Standard` depth).

**Dependencies:** M1 (CLI finalized). Can run in parallel with M3.

**Tasks (Strictly Following `wyc79/skill-skill` Steps 0–9):**
1. **T4.1 Step 0–2 (Depth, Metrics, Necessity & Spec):** Lock `Standard` depth; turn on `requirement coverage` + skill-specific metrics: (a) *Canonical Source Zero-Mutation Rate* (`100%` required), (b) *Batch Contradiction Detection Recall*, (c) *Historical Regression Citation Recall*. Write numbered requirements doc (`skills/palimtex-review-skill/evals/requirements.md`) separating always-on project rules (`AGENTS.md` template) from triggered Skill workflows.
2. **T4.2 Step 3 (Write Eval Suite BEFORE `SKILL.md`):** Author `evals/evals.json` (12 realistic multi-file LaTeX cases, 8 dev / 4 holdout, covering: single comment, batch with contradictory + duplicate comments, general-purpose edit via staging workspace without comments, multi-section numerical claim consistency, Round 2 historical conflict against resolved `C003`, repeat of previously rejected `REV-002`, missing-evidence audit without fabrication, malformed LaTeX graceful handling, and multi-turn clarification) plus `evals/trigger_queries.json` (10 positive, 10 near-miss negative triggers like "compile my latex file" or "format bibtex").
3. **T4.3 Step 4 (No-Skill Baseline):** Run eval cases with agent WITHOUT `palimtex-review` skill; record raw outputs and failures (expected baseline failures: directly mutating canonical `.tex`, missing `palimtex history search`, missing batch contradiction detection).
4. **T4.4 Step 5 (Author `palimtex-review/SKILL.md` & References):** Keep `SKILL.md` `< 500` lines with all mandatory invariants inline (never edit canonical `.tex`, always run batch + historical cross-check before proposing, never fabricate evidence/citations, use `session start/capture` for general edits, never self-accept) and 5 standalone per-task references (`batch-review.md`, `general-editing.md`, `historical-crosscheck.md`, `verification.md`, `cli-protocol.md`). Validate against Agent Skills spec.
5. **T4.5 Step 6–9 (Runs, Cheapest-First Grading, JSONL Recording & Release Gate):** Run 3 repeats per case; grade via deterministic scripts first (canonical SHA-256 unchanged, valid JSON proposal submitted, exact historical IDs cited, CLI exit code 0) followed by blinded rubric judge for explanation quality; log every run in `evals/results/records.jsonl`; pass fixed release gate before marking ready.
6. **T4.6 External PDF Comment Batch Workflow (Planned Follow-Up after `T3.6`):** Extend `palimtex-review` (`SKILL.md`, `references/`, and `evals/`) so agents can ingest comments imported from external PDF readers (`T3.6`), run the same batch contradiction + surrounding grammar/fact cross-checks, propose tracked revisions, and keep the complete audit trail in `palimtex/history/`.

**M4 Acceptance Criteria & Demo:**
- With VS Code **closed**, external Claude Code / Codex / Gemini CLI runs `palimtex-review` on both (a) a comment batch with contradictions + historical regression and (b) a general-purpose editing request via isolated staging workspace. Opening VS Code shows every pending revision visually ready for human accept/reject with cited historical IDs (`C003`, `REV-002`).

---

### Milestone 5 (Weeks 13–14): Hardening, Performance Verification, Packaging & End-to-End Demo
**Goal:** Production readiness, representative template/stress testing, packaging, and passing the full 28-step end-to-end demonstration (Section 19).

**Tasks:**
1. **T5.1 Fixture Regression Suite:** Test across `IEEEtran`, `acmart`, `CVPR`, `NeurIPS`, multi-file thesis, CJK/Unicode (`xeCJK`/`CJKutf8`), 50-page large manuscript, deliberately malformed LaTeX, repeated passages, and external Git checkout scenarios.
2. **T5.2 Performance Verification Against Measured Targets:**
   - Document projection (single chapter `< 50 KB`): `< 15 ms` (50-page `< 250 KB`: `< 50 ms`).
   - Native typing & Suggesting-mode keystroke latency: `< 16 ms` p95 (never blocks on compilation).
   - Comment creation & accept/reject state commit: `< 50 ms`.
   - 2,000-event history replay / retrieval: `< 25 ms`.
3. **T5.3 Packaging & Distribution:**
   - Bundle `@palimtex/core` + `palimtex` CLI inside the VS Code `.vsix` (auto-offering PATH shim or workspace invocation so extension users need zero manual CLI setup).
   - Publish standalone CLI (`npm i -g palimtex`) for headless-only / CI / remote agent users.
   - Distribute `palimtex-review` independently via `npx skills add <owner>/palimtex` (matching `wyc79/skill-skill` layout where `evals/` stays in repo and only `SKILL.md` + `references/` install).
4. **T5.4 Execute & Verify Full 28-Step End-to-End Demonstration** (plus General-Purpose Agent Track Changes demo).
5. **T5.5 Version-Aware PDF History:** Preserve immutable source snapshots and canonical/proposed/redline PDF archives with retention, recovery, current pointers, and historical anchor provenance. Since 2026-12-08 (status Q85) one project shape: every recorded PDF in `palimtex/build/archive/<day>/<build>/`, the render folder `rendered_pdfs/` with only each document's newest PDFs, and `palimtex layout check`/`apply` (Tidy Project Folders) bringing older folders into it. Since status Q86, Send to Agent offers to make the pending suggestions the Original before sending: the newest Proposed PDF when it still matches, else a compile. Every acceptance places comments made on a Proposed PDF on the words it added. Since status Q87, a PDF outside any project keeps its record and earlier versions in this computer's user folder, and is found again after a move or rename. Reader mode has no Send to Agent (the owner's decision of 2026-12-08): without the source an agent could only answer in the notes, so review with an agent happens in a project, where an annotated PDF of one's own paper comes in through Import External PDF Annotations.
6. **T5.6 Explicit Initialization & Windows Hardening:** Keep extension installation/activation side-effect-free; provide `palimtex init`, **PalimTeX: Initialize Current Project**, and first-view consent; guard stateful extension entry points; and tolerate transient Windows atomic-rename contention without weakening publication locks.

### Milestone 6 (from 2026-12-16): Desktop App, Mac First, Windows-Ready
A standalone app that runs the extension unchanged on its own VS Code API layer, then agents with persistent chat (built-in Pi, Claude Code, Codex, terminal), then Windows. Mac preview `app-v0.1.2` (`PalimTeX-0.1.2-mac-arm64.zip`) is published as a pre-release on GitHub Releases. Decisions, phases and progress: [desktop-app-plan.md](desktop-app-plan.md).

---

## 4. Explicit Scope Boundaries

| Tier | Included Capabilities |
|---|---|
| **P0 (MVP — M1–M5)** | Lossless block-mapped ProseMirror Document View; Editing + Suggesting modes; native typing/deletion/paragraph split-merge/basic formatting/IME/Unicode/undo-redo; figure insertion + staged asset WAL transactions; PDF.js View with text + region selection + `lineno`/ligature filtering + SyncTeX block fallback; external PDF reader annotation import (`palimtex pdf import-annotations`) + `palimtex-review` batch handling & provenance recording; dual-surface comments & accept/reject; Proposed Clean PDF shadow build; shared review engine + JSONL event log; local `palimtex` CLI; General-Purpose Agent Track Changes (structured proposals + isolated staging workspace); `palimtex-review` Skill built via `wyc79/skill-skill`; 4-level cross-checking & cross-round historical memory with Reopen/Supersede; Unified Sidebar. |
| **P1 (Post-MVP Follow-Up)** | Reviewing mode lock; full `latexdiff` Redline PDF integration with separate redline-mapping overlay; optional `palimtex mcp` stdio server; one-click agent launch adapters (Claude Code/Codex/Gemini CLI); disposable SQLite FTS5 index for >10k-event histories; advanced anchor rebasing across moved paragraphs; Markdown/JSON review history & response-letter export; independent second-session verification agent. |
| **P2 (Longer-Term)** | Visual table & multi-line equation editing; cross-manuscript editorial memory; multi-reviewer attribution/sync; Overleaf two-way sync; Typst & Markdown support; optional local semantic retrieval embeddings. |
| **Explicitly Out of Scope** | Lossless WYSIWYG editing of arbitrary TeX/TikZ; full MS Word parity; bundled LaTeX distribution; mandatory accounts, cloud backend, billing, or proprietary LLM hosting; real-time OT/CRDT multiplayer infrastructure. |

---

## 5. Major Unresolved Questions & Early Prototype Risks

1. **Question 1 — ProseMirror Multi-File View Scope:** Should Document View open one `.tex` file per VS Code tab (matching VS Code's `CustomTextEditorProvider` model cleanly) or also offer a stitched whole-manuscript virtual Document View across `\input` files? *Recommendation for P0:* Per-file `CustomTextEditorProvider` first (zero buffer-ownership fights with VS Code), with a section outline rail for instant cross-file jumps; evaluate stitched whole-manuscript view in P1. **Decision:** Approved default — per-file `CustomTextEditorProvider` + outline rail for P0 (M2).
2. **Question 2 — Suggesting Mode Representation of Formatting & Paragraph Splits:** Inline text insertions/deletions map cleanly to `pending_insert`/`pending_delete` marks, whereas structural suggestions (splitting a paragraph, wrapping text in `\textbf{}`) require careful ProseMirror decoration/block-badge rendering so the visual view stays uncluttered. *Mitigation:* Prototype ProseMirror structural suggestion rendering during week 1 of M2 before building full toolbar chrome. **Decision:** Approved default — prototype structural-suggestion rendering in week 1 of M2.
3. **Question 3 — General-Purpose Staging Workspace Sync During Active Sessions:** For incremental mid-session review (`palimtex session capture --incremental`), if the user accepts Revision 1 from an ongoing agent session while the agent is still editing in the staging workspace, should `session sync` pull newly accepted canonical changes back into staging? *Recommendation for P0:* Treat each `session capture` as an immutable snapshot batch; if canonical advances, prompt or auto-rebase on next `session start` rather than mutating a live agent's working tree underneath it. **Decision:** Approved default — immutable snapshot batch per `session capture`, no live sync into staging, rebase on next `session start`.
4. **Question 4 — Publisher Namespace & Marketplace Release:** Confirm GitHub org/username and VS Code Marketplace publisher ID (`<publisher>.palimtex`), plus run live npm/RDAP/USPTO checks before any public release. **Decision:** Deferred until pre-release (no publishing, no remote, no licensing changes during M1).
