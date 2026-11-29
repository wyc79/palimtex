# PalimTeX Technical Feasibility & Experimental Findings

> **Research Date:** 2026-11-29  
> **Test Environment:** macOS (Apple Silicon), Node.js `v23.1.0`, npm `10.9.0`, Python `3.9.6`, TeX Live 2024 (`pdfTeX 3.141592653-2.6-1.40.26`, `latexmk`, `synctex 1.5`, `latexdiff 1.3.2`), `pdftotext`, `sqlite3`.  
> **Scope:** Hands-on isolated prototypes (Experiments A–G + General-Purpose Agent Track Changes + Scaling Benchmarks) executed on copies of the standardized multi-file two-column LaTeX test manuscript.

---

## 1. Executive Technical Verdict

All seven high-risk technical mechanisms—including **General-Purpose Agent Track Changes** via both structured proposals and isolated staging workspaces—are **technically feasible** without heavy custom infrastructure, provided we adopt four disciplined architectural choices validated by our experiments:

1. **Lossless Block-Partitioned Projection into ProseMirror** (not full-file LaTeX regeneration and not raw-buffer-only CodeMirror live-reveal).
2. **Event-Sourced JSONL Canonical Log + Derived In-Memory/SQLite Index** (zero native C++ addon pain in VS Code, sub-3 ms replay for 2,000 events, Git-portable).
3. **Explicit Uncertainty in PDF-to-Source Anchoring** (SyncTeX is empirically proven to be line-only and distorted on figures/equations; `lineno` margin numbers and ligatures pollute naive text extraction).
4. **Dual-Path Agent Intake (Structured CLI/MCP Proposals + Isolated Staging Workspace Diff Capture)** feeding **one shared revision engine**, paired with `wyc79/skill-skill` test-first skill engineering.

---

## 2. Structured Visual Editor Framework Evaluation

We evaluated four primary open-source editor approaches for PalimTeX's **Document View** inside a VS Code Webview:

| Dimension | **ProseMirror (Direct)** | **Tiptap (v2/v3 over ProseMirror)** | **Lexical (Meta)** | **CodeMirror 6 Live-Reveal (Lattice `.tex` approach)** |
|---|---|---|---|---|
| **License** | **MIT** | Core **MIT**; Track Changes Pro is **Commercial** | **MIT** | **MIT** |
| **Document Model** | Strict immutable tree schema (`Node`, `Mark`, `Step`) | ProseMirror schema wrapped in extension API | Mutable-within-update node tree (`EditorState`) | Flat UTF-16 text buffer + `Decoration` / `WidgetType` overlays |
| **Reflowable Markdown-like Authoring** | **Excellent** (true paragraphs, lists, headings, figure cards independent of raw `.tex` line wraps) | **Excellent** | **Good** (more boilerplate for custom atomic LaTeX marks) | **Weak** (raw `\section{}` / `\textbf{}` reveals on caret entry; hard `.tex` line wraps persist) |
| **Protected Atomic LaTeX Nodes** | **First-class** (`atom: true`, `isolating: true` inline & block nodes) | **First-class** (via ProseMirror) | Supported (`DecoratorNode`), trickier selection/backspace edges | Requires complex custom keymaps (`visual-deletion.ts`, ~300 LOC of token-stepping rules) |
| **Non-Mutating Suggesting Mode (Track Changes)** | **Excellent** (inline `insertion`/`deletion` marks + transaction interception; MIT `prosemirror-suggestion-mode` & Apache-2.0 `manuscripts-track-changes` prove feasibility) | **Good** (same ProseMirror core, but avoid paid Tiptap Pro Track Changes) | Possible via custom `TextNode` subclasses, less mature open-source Track Changes ecosystem | **Awkward** (Lattice had to mutate canonical `.tex` immediately and diff against `.research/review/` base) |
| **IME Composition (CJK / Multilingual)** | Battle-tested DOM observer with explicit `view.composing` state | Inherits ProseMirror | Good (`isComposing()`), historically had more Safari/WebKit IME edge regressions | Battle-tested |
| **VS Code Webview Bundle & Control** | **Small, zero React coupling in core editor**, full transaction control | Adds wrapper abstraction + version churn (note Lattice needed patches for `@tiptap/react` & `prosemirror-view`) | React-centric (`@lexical/react`), moderate bundle | Small, but VS Code already provides Monaco for raw `.tex` source |

**Recommendation: ProseMirror directly** (with thin React/Webview chrome for popovers, cards, and figure dialogs).
- **Why ProseMirror over CodeMirror 6:** CodeMirror 6 excels at raw source editing (which VS Code's native Monaco editor + LaTeX Workshop already covers!). Document View's whole reason to exist is true reflowable Markdown-like prose authoring and non-mutating visual Track Changes—precisely what ProseMirror's schema + `Step` transaction pipeline was built for.
- **Why direct ProseMirror over Tiptap:** Direct ProseMirror eliminates wrapper indirection when intercepting every `Transaction` to map `Step` ranges back to minimal LaTeX `SourceOp`s and to coalesce keystrokes in Suggesting mode.

---

## 3. LaTeX Projection & Minimal Source Operation Feasibility

**Core Design Invariant (Verified in Experiment A):**
Do **NOT** convert LaTeX → Markdown → LaTeX, and do **NOT** serialize the entire AST on save. Instead, partition each `.tex` file into a contiguous sequence of **lossless source-mapped blocks** where:
$$\text{concat}(\text{block}_1.\text{raw}, \dots, \text{block}_k.\text{raw}) \equiv \text{canonicalSource} \quad (\text{byte-for-byte})$$

- **Editable projected blocks:** `heading` (`\section`, `\subsection`, `\subsubsection`, respecting document class), `paragraph` (containing plain text, `\textbf`, `\textit`, `\emph`, and atomic inline nodes `\cite`, `\ref`, `\label`, `$...$`, custom macros `\method{}`), `list` (`itemize`/`enumerate`), and structured `figure_block` (caption/label/width/path editable via card).
- **Protected verbatim blocks (`raw_latex_block`):** Preamble, `%` comment blocks, `\begin{equation}`, `\begin{align}`, `\begin{table}`, `\begin{tikzpicture}`, custom environments (`\begin{proofsketch}`), and any malformed or unparseable construct.
- **LaTeX Parsing Strategy:** Combine a **fast deterministic block-partition scanner** (handling arbitrary/malformed `.tex` without crashing, `1.04 ms` on `methods.tex`, `12.75 ms` on a 250 KB / ~50-page manuscript) with **`@unified-latex/unified-latex-util-parse` (MIT)** selectively inside editable paragraphs/figures where structured macro argument parsing and `unist` positional offsets add fidelity. If parsing fails on malformed LaTeX, gracefully degrade that block to a read-only `raw_latex_block` with a `"Jump to Source"` button.

---

## 4. Empirical Results: Technical Feasibility Experiments (A–G)

All experiments were executed reproducibly against isolated copies of our compiling standardized test manuscript (`main.tex` + 6 `\input` sections + `references.bib` + 2 PNG figures).

### Summary Table of Actual Measured Results

| Experiment | Objective | Outcome | Measured Metrics / Key Empirical Findings |
|---|---|---|---|
| **Exp A: Native Visual Editing** | Project `methods.tex`, type prose, delete adjacent to `\method{}`, split/merge paragraphs, preserve `\begin{proofsketch}` & `\begin{equation}`, test Unicode/CJK/IME, undo/redo. | **PASS** | Parse: **`1.042 ms`** (13 blocks); minimal `SourceOp`: **`0.042 ms`**; adjacent `\method{}` 100% intact; unsupported environments byte-exact; simulated CJK/emoji IME (`ni` → `你` → `你好 (中文测试 🧪)`) caused `0` premature commits; full undo restored **byte-exact** canonical source. |
| **Exp B: Tracked Native Editing** | Suggesting mode typing/deletion across 31 keystroke events, coalescing, in-place suggestion edit, selective accept/reject, canonical SHA-256 verification. | **PASS** | 31 keystroke events grouped into **2 logical revisions** (`REV-001`, `REV-002`) across caret jump & `1500 ms` window; canonical `methods.tex` **SHA-256 identical** prior to accept; editing `REV-001` in place succeeded; accepting `REV-001` & rejecting `REV-002` preserved rejected history and applied only `REV-001`. |
| **Exp C: Image & Asset Transactions** | Stage newly imported PNG (`ablation-new.png`) in Suggesting mode, generate `\begin{figure}`, simulate mid-commit crash, verify recovery, verify reject preserves shared `architecture.png`. | **PASS** | Staged asset kept outside `figures/` until accept; simulated crash **after** asset copy and **before** `.tex` patch left orphaned target asset which **WAL/journal recovery rolled back cleanly** with zero broken `\includegraphics`; clean commit succeeded (`9.24 ms` total); rejecting separate revision deleted only staged temp PNG and left pre-existing `figures/architecture.png` **SHA-256 identical**. |
| **Exp D: Dual-Surface Anchors & Real PDF/SyncTeX/latexdiff** | Compile 2-column + `lineno` `main.pdf`, run real `synctex view`/`edit`, `pdftotext -bbox-layout`, `latexdiff --flatten`, test anchor rebasing & duplicate-paragraph ambiguity. | **PASS** | Real `latexmk` build: ~4 s (`main.pdf` 219 KB, `main.synctex.gz` 21 KB). **Critical empirical catches:** (1) `synctex edit` returns **line-only** (`Column: -1`); (2) `synctex view` on `results.tex` figure returned `W=337.15 pt, H=180.00 pt` (oversized float box); (3) `pdftotext` interleaved `lineno` margin numbers (`1..50`) and soft line-wrap hyphens (`source-\nmapped`); (4) `latexdiff --flatten` (`255 ms` + `2,114 ms` build = `2.37 s`) collapses `\input` files so `diff.synctex.gz` points to `diff.tex`, **not** canonical `sections/*.tex`. Anchor rebaser passed monotonic shift (`rebased`), flagged duplicated paragraph explicitly as **`ambiguous`** (refused to guess), and flagged deleted passage as **`orphaned`**. |
| **Exp E: External Modification & Conflict Handling** | Non-overlapping external edit, overlapping external edit, unsaved VS Code buffer newer than disk, and file rename (`methods.tex` → `methodology.tex`). | **PASS** | Non-overlapping edit safely **`rebased`**; overlapping edit flagged **`conflict`** (refused overwrite); unsaved editor buffer newer than disk returned **`blocked_unsaved_buffer`**; renamed file detected by content SHA-256 (`10.22 ms` total). |
| **Exp F: Shared Engine, CLI & General-Purpose Agent Track Changes** | Process Round 1 comments (incl. contradictory `C003` vs `C004`) via structured proposal AND capture a general-purpose agent session (`BATCH-GP-202`, **zero comments**, editing `introduction.tex` + `references.bib`) via isolated staging workspace. | **PASS** | Overlapping contradictory comments `["C003", "C004"]` detected deterministically pre-edit; BOTH structured proposals (`REV-001`/`REV-002`) AND isolated staging-workspace diff capture (`sections/introduction.tex`, `references.bib`) wrote into the **same shared revision engine**; canonical manuscript **SHA-256 100% unchanged** across all 8 files prior to human acceptance. **Real engineering catch:** Node `fs.cpSync` throws `ERR_FS_CP_EINVAL` if staging inside `<root>/palimtex/staging/sessions/` by copying `<root>` directly—must copy top-level entries individually skipping `palimtex/` and `.git/`. |
| **Exp G: Historical Cross-Checking** | Complete Round 1 (accept `C003`/`REV-001`, reject `REV-002`), start Round 2 with conflicting `C016` ("Strengthen generalizability claims..."), retrieve history, record superseding decision. | **PASS** | Deterministic retriever surfaced resolved **`C003`** AND rejected **`REV-002`** from Round 1 by section + lexical overlap; explicit `comment.superseded` event updated `C003` while preserving full audit trail. |
| **Scaling Benchmark** | 250 KB (~50-page thesis, 2,999 blocks) parse + 2,000-event JSONL replay vs. `sqlite3` CLI WAL/FTS5 init. | **PASS** | 250 KB lossless parse: **`12.747 ms`**; 2,000-event JSONL replay: **`2.283 ms`**; `sqlite3` CLI cold start + WAL + FTS5 query: `156.278 ms`. |

---

## 5. Deep-Dive Feasibility Assessments

### 5.1 PDF Source Mapping & Region Selection
Our hands-on tests on `main.pdf` confirm four rules that MUST govern PDF View:
1. **Margin Line-Number Filtering (`lineno`):** Filter PDF.js text items whose `x` coordinate lies outside the page's detected column ink bounds (e.g., `< 65 pt` or `> 545 pt` on US Letter two-column) before concatenating selection text.
2. **Column-Aware Selection & Normalization:** Group PDF.js text items by column band (detecting multi-column gutters via horizontal projection gaps), expand Unicode ligatures (`ﬀ`, `ﬁ`, `ﬂ`, `ﬃ`, `ﬄ`, `ﬅ`, `ﬆ`), rejoin end-of-line soft hyphens (`-\n`), and strip TeX command tokens from candidate source windows.
3. **Never Guess Exact Character Ranges from SyncTeX Alone:** `synctex edit` gives `Column: -1`. Use SyncTeX to locate the candidate file + line window (`±10` lines), align normalized text to obtain a `confidence ∈ [0, 1]` score, and degrade to **block-level anchor** (or **PDF-only comment** for figures/equations/tables/region drags) whenever confidence `< 0.85` or multiple occurrences exist.
4. **PDF Region Selection:** Support Shift/mode-toggled rectangular bounding boxes `{ page, rect: { x, y, w, h }, pdfBuildHash }` for commenting on figures, tables, and display equations, mapped to enclosing LaTeX float/equation environments when SyncTeX hits a single environment, or stored cleanly as `PDF-only` otherwise.

### 5.2 General-Purpose Agent Track Changes: Two Complementary Paths
External coding agents (Claude Code, Codex, Gemini CLI) routinely edit files directly with `edit_file` / shell tools. **Filesystem watching alone CANNOT protect canonical source** because by the time an `fs.watch` event fires, the agent has already overwritten the `.tex` file on disk.

We evaluated two complementary mechanisms that both feed the **exact same shared revision engine**:
1. **Path 1 — Structured Proposal Submission (`palimtex revisions propose` / MCP):** Best for targeted comment-driven review rounds and surgical edits. Agent submits `{ batchId, commentIds[], ops: SourceOp[], assetOps[], explanation }`. Deterministic engine validates `expectedOriginal` & hashes before persisting pending revisions.
2. **Path 2 — Isolated Agent Editing Workspace (`palimtex session start` → agent edits normally → `palimtex session capture`):** Best for general-purpose agent sessions ("rewrite Section 3, add ablation figure, update bibliography") where the agent wants its normal file-editing tools and `latexmk` verification without manually crafting JSON patches!
   - `palimtex session start --name "polish-intro"` snapshots the manuscript (copying top-level entries excluding `palimtex/`, `.git/`, and build caches; hardlinking large binary assets in `figures/` to avoid duplication!) into `palimtex/staging/sessions/<sessionId>/` and records a base manifest of SHA-256 hashes.
   - The agent works freely inside that isolated directory (can even run `latexmk` there to verify compilation!).
   - `palimtex session capture <sessionId>` (can be invoked incrementally mid-session or at session end!) diffs every modified/added/deleted text and binary file against the base manifest, produces minimal validated `SourceOp`s + staged `AssetOp`s grouped under one named **Revision Batch** with full provenance (`agent`, `sessionId`, `instruction`), and registers them in the shared engine while canonical `.tex` stays **100% untouched**.
   - **Security honesty:** As noted in Section 8.3, a Skill or CLI convention alone is NOT a hard OS security boundary against an agent given unrestricted write access to the repo root. For stronger enforcement, PalimTeX will support launching agents with `cwd = stagingDir` and (where supported by the agent runtime, e.g., Claude Code `--add-dir` / Codex sandbox) read-only access to the canonical root.

### 5.3 Companion Skill Development (`wyc79/skill-skill`) & CLI vs. MCP
- **Skill Framework:** Build `skills/palimtex-review-skill/` strictly following **`wyc79/skill-skill`** (MIT):
  - **Depth:** `Standard` (publicly shared skill: 8–15 versioned eval cases with ~1/3 holdout split, 3 runs per case, 8–10 positive & 8–10 near-miss negative trigger queries, fixed-in-advance release gate, JSONL tracking in `evals/results/records.jsonl`).
  - **Necessity & Layering (Step 1 of `skill-skill`):** Always-on repository invariants ("never mutate canonical `.tex` directly; always use `palimtex`") belong in optional project instructions (`AGENTS.md` / `CLAUDE.md`) + CLI/workspace architecture. The `palimtex-review` Skill owns the multi-step review, batch cross-checking, historical retrieval, staging-workspace capture, and post-edit verification workflows.
  - **Structure:** Keep `SKILL.md` concise (`< 500` lines) containing every mandatory rule/decision, with standalone one-level-deep per-task references (`references/batch-review.md`, `references/general-editing.md`, `references/historical-crosscheck.md`, `references/verification.md`, `references/cli-protocol.md`).
- **CLI First, MCP as Optional P1 Wrapper:**
  - **Local CLI (`palimtex`)** works universally across Claude Code, Codex, Gemini CLI, Cursor, Antigravity, and terminal scripts with zero daemon or port-management overhead and works seamlessly when VS Code is closed.
  - **MCP Server (`palimtex mcp`)** in P1 will be a thin stdio JSON-RPC adapter calling the exact same `@palimtex/core` functions—zero duplicated validation or storage logic.

### 5.4 Persistence Model Evaluation
| Option | Pros | Cons | Verdict |
|---|---|---|---|
| **Append-only JSONL Event Log (`palimtex/history/events.jsonl`) + Derived Cache** | Human-inspectable, Git-diffable, zero native binary dependencies (works cleanly inside VS Code extension host on all OSes/architectures!), `2.28 ms` replay for 2,000 events, trivially portable & exportable. | Requires file lock (`flock`/lockfile) for concurrent VS Code + CLI writes; full-text search needs an in-memory BM25/inverted index or optional SQLite cache for >10k events. | **Selected Canonical Store for MVP** |
| **SQLite (`better-sqlite3` / `node:sqlite`)** | Fast FTS5 search, native ACID transactions & WAL concurrency. | Native Node addons (`better-sqlite3`) are notorious pain points in cross-platform VS Code extensions (Electron ABI mismatches across VS Code updates); Node 22/23 built-in `node:sqlite` is still experimental and not guaranteed in VS Code's bundled Node runtime; binary `.sqlite` files are poor for Git diffs. | **Optional Disposable Derived Search Index (P1), never canonical store** |
| **Single Mutable JSON Snapshot** (like Lattice `annotations.json`) | Simple read/write. | Loses granular history of superseded/rejected revisions, prone to partial-write corruption and merge conflicts. | **Rejected as canonical store** (kept only as a disposable materialized snapshot cache) |

---

## 6. Highest-Risk Failure Modes & Mitigations

1. **Failure Mode 1: Lossy or Destructive LaTeX Visual Edits** (e.g., breaking nested braces, custom macros, or preamble).
   - *Mitigation:* Lossless block-partition invariant enforced by property-based tests (`fast-check`); atomic inline nodes for all unrecognized macros; any block whose round-trip fails degrades to read-only `raw_latex_block` + `"Edit in Source"`.
2. **Failure Mode 2: Desync Between VS Code Unsaved Buffers, Extension State, and Headless CLI.**
   - *Mitigation:* Every revision/comment carries `baseFileHash`. Before applying a CLI or UI acceptance inside VS Code, check `TextDocument.isDirty` and live buffer hash; CLI `revisions propose` never writes canonical `.tex` (only appends to `palimtex/history/events.jsonl` under an advisory lockfile with atomic temp-file + rename!). Only human-triggered acceptance mutates canonical `.tex` via `vscode.WorkspaceEdit` (when open) or atomic write (when headless/explicitly requested).
3. **Failure Mode 3: False-Positive PDF Anchors or Misleading Redline SyncTeX.**
   - *Mitigation:* Explicit confidence scoring + `ambiguous` / `pdf_only` anchor states; never auto-apply a replacement from an ambiguous PDF anchor without showing the exact LaTeX snippet for human confirmation; never reuse flattened `latexdiff` SyncTeX offsets as canonical source offsets.
4. **Failure Mode 4: Partial Failure During Multi-File + Binary Figure Acceptance.**
   - *Mitigation:* Write-ahead transaction journal (`palimtex/state/tx-journal.json`) verified in Experiment C: stage assets → record journal → apply asset copies → apply `.tex` edits → mark committed → prune staged copies; on startup, automatically detect and roll back/recover incomplete journals.
5. **Failure Mode 5: Agent Bypassing Managed Proposals (Writing Directly to Canonical `.tex`).**
   - *Mitigation:* Encourage isolated staging workspaces (`palimtex session start`) as default for general-purpose agent edits; document honestly that Skills are workflow guidance, not OS sandboxes; detect unexpected external canonical edits cleanly via hash drift and rebase/flag pending revisions without silent data loss.
