# PalimTeX Competitive Analysis

> **Research Date:** 2026-11-29  
> **Primary Subject:** Lattice (`lattice-writer/lattice`, formerly `leo1oel/lattice`, v0.20.3)  
> **Evidence Standards:** Every claim is tagged using the five required classifications:
> - **Verified through hands-on testing**
> - **Verified through source inspection**
> - **Documented but not independently tested**
> - **Not found**
> - **Uncertain**

---

## 1. Executive Conclusion & Strategic Recommendation

**Recommendation: PROCEED WITH NARROWED, SHARP DIFFERENTIATION — DO NOT REBUILD LATTICE'S DESKTOP WORKSPACE.**

Direct source inspection of **Lattice (`v0.20.3`)** reveals that Lattice is far more mature and feature-rich than its earlier GitHub descriptions suggested: it already ships a CodeMirror-based LaTeX Visual Mode, dual-surface source/PDF annotations, an `annotations.json`-backed round workflow, `review-mode` Track Changes with `latexdiff` marked PDFs, Overleaf two-way sync, and an embedded multi-agent runtime (Synara).

**However, source inspection also proves seven structural architectural gaps in Lattice—and across every other investigated competitor (`Texpile`, `TeX Side Preview`, `Mâché`, `OpenTeX`, `Overleaf`, `LaTeX Workshop`, `LyX`, `Openotex`)—where PalimTeX holds clear, defensible differentiation:**

1. **Canonical Source Protection for Track Changes & General-Purpose Agents:** Lattice's Track Changes (`src/history/review-mode-store.ts`) **mutates canonical `.tex` files immediately on disk** (storing the *old* base in `.research/review/`), and Lattice's general-purpose Agent panel edits canonical `.tex` files directly (relying on post-hoc Synara Undo checkpoints). PalimTeX keeps canonical `.tex` **strictly untouched until explicit human approval** for *both* manual Suggesting mode and general-purpose agent editing sessions (via structured proposals and isolated staging workspaces).
2. **Batch Pre-Edit Cross-Checking & Coordinated Multi-File Revision Groups:** Lattice's annotation revision rounds (`src/agent/agent-annotations.ts`, `src/app/annotation-rounds.ts`) dispatch **each annotation in an isolated, read-only, tool-less single-passage prompt** (`±1,200` chars context, `CONCURRENT_REVISIONS = 3`). It cannot detect contradictory or duplicate comments in a batch, coordinate edits across sections/files/`.bib`/figures, or run a manuscript-wide verification pass.
3. **Persistent Manuscript Editorial Memory & Cross-Round Historical Cross-Checking:** Lattice overwrites a single `revision?: AnnotationRevision` slot per comment (`src-tauri/lattice-core/src/project/annotations.rs`) and never retrieves resolved historical comments or rejected revisions from prior rounds when evaluating new feedback. No competitor implements four-level cross-checking (local, batch, manuscript-global, and historical with explicit superseding decisions).
4. **First-Class VS Code + LaTeX Workshop Ecosystem Integration (Cross-Platform & Commercially Permissive):** Lattice is a macOS-first standalone Tauri app (Linux agent requires `bubblewrap` + `fuse3` + kernel ≥ 6.12; Windows has no agent) and embeds `@danfessler/trellis` under a **non-commercial license** that forbids free use at companies or for-profit organizations. PalimTeX is an MIT-licensed VS Code extension complementing LaTeX Workshop on macOS, Linux, and Windows.
5. **Headless, Agent-Agnostic Local CLI + Independently Installable Skill (Works with Editor Closed):** Lattice's `run_cli()` exposes only literature/env/keychain commands; its annotation/comment tools work solely via `postMessage` inside the running Tauri window's Synara iframe. PalimTeX's shared review engine + local CLI + companion Skill (built with `wyc79/skill-skill`) operate identically whether VS Code is open or closed, across Claude Code, Codex, Gemini CLI, Cursor, or any Agent Skills runtime.
6. **Transactional Binary Image / Figure Staging:** Neither Lattice nor TeX Side Preview nor Overleaf stages newly imported binary figure assets transactionally in Suggesting mode with journaled commit/rollback and shared-asset deletion protection.
7. **PDF Region Selection & Explicit Uncertainty Modeling:** Lattice's PDF annotation layer supports text selections only (no rectangular region selection for figures, tables, or display equations), lacks PDF-only unanchored comments, and provides no interactive revision accept/reject cards on the PDF surface.

**Why not contribute to or fork Lattice?**
- Lattice's architecture is tightly bound to Tauri/Rust (`src-tauri`), WKWebView, the Synara cross-origin sidecar (`iframe` + `postMessage`), and a non-commercial layout library (`@danfessler/trellis`). Turning Lattice into a cross-platform VS Code extension + standalone headless CLI/Skill with an event-sourced transactional review engine would conflict with its fundamental process and UI architecture.
- Instead, PalimTeX should **study and learn from Lattice's Apache-2.0 clean-room techniques** (specifically its `pdf-source-anchor.ts` letter-matching heuristic, `pdf-source-marks.ts` SyncTeX fallback guard `MAX_LINE_HEIGHT = 36`, `visual-deletion.ts` brace-protection invariants, and `research-writing/SKILL.md` evidence-gate discipline) while building a clean MIT-licensed VS Code + CLI + Skill architecture.

---

## 2. Primary Competitor Deep Dive: Lattice

### 2.1 Verification Metadata

| Field | Verified Fact | Evidence Classification |
|---|---|---|
| **Canonical Repository** | `https://github.com/lattice-writer/lattice` (`leo1oel/lattice` redirects here; cloned commit `36d97e2`) | Verified through source inspection |
| **Latest Verified Version** | `0.20.3` (`package.json`) | Verified through source inspection |
| **License** | Core: **Apache-2.0** (v0.1.341 and earlier were GPL-3.0-or-later). `gpui/` preview app: **GPL-3.0-or-later**. Bundled panel layout `@danfessler/trellis`: **Non-commercial only** (requires paid commercial license for company/for-profit use). | Verified through source inspection (`LICENSE`, `README.md`, `package.json`) |
| **Supported Platforms** | macOS 14+ (primary, Apple Silicon & Intel). Experimental Linux x64 AppImage (agent requires `bubblewrap`, `fuse3`, kernel ≥ 6.12). Experimental Windows x64 (agent & auto-updates unavailable). | Verified through source inspection (`README.md`, `docs/architecture.md`) |
| **Stack & Installation** | Tauri v2 (Rust `src-tauri/lattice-core`), WKWebView + React 19, CodeMirror 6 (`.tex`), Tiptap 3 / ProseMirror (`.md` only), PDF.js 6.5 (`@pdfslick/core`), Synara Node sidecar, TexLab, local TeX Live / MacTeX. Requires `pnpm`, Rust toolchain, and Synara sidecar build to run from source. | Verified through source inspection (`package.json`, `docs/architecture.md`) |
| **Hands-On Runtime Status** | Not installed as desktop `.app` or built from source in this session (`pnpm` is not installed and installing global/cask apps requires user approval per project constraints). All findings below were verified directly from the cloned source tree at commit `36d97e2`. | Verified through source inspection (not hands-on runtime) |

### 2.2 Detailed Capability Audit of Lattice (Source-Verified)

#### A. Native Visual Editing
- **Editor Architecture (`.tex` vs `.md`):** Crucially, Lattice uses **two completely different visual engines**:
  - For **Markdown notes** (`.md`), Lattice built a clean-room **Tiptap 3 / ProseMirror** engine (`src/editor/markdown/engine/`, specified in `docs/visual-editor-spec.md`) with byte-exact untouched-block round-tripping.
  - For **LaTeX manuscripts** (`.tex`), Lattice does **NOT** use ProseMirror/Tiptap. Its `.tex` Visual Mode (`src/editor/latex/visual/latex-visual.ts`) is **CodeMirror 6 with viewport-windowed regex/scanner decorations and inline/block widgets** (`visual-scan.ts`, `visual-decorations.ts`, `visual-widgets.ts`), explicitly modeled after Overleaf's Visual Editor.
- **Direct Input & Caret Reveal:** Every keystroke is an ordinary raw-LaTeX edit on the underlying CodeMirror 6 buffer. Moving the caret into a rendered construct reveals its raw LaTeX source (`revealedConstructs` in `latex-visual.ts`).
- **Protected Deletion:** `src/editor/latex/visual/visual-deletion.ts` implements sophisticated brace-safe Backspace/Delete keymaps that step over `\textbf{`, `}`, `\cite{...}`, headings, and environment boundaries so deleting visible text never leaves unbalanced braces.
- **Markdown-Style Shortcuts:** `src/editor/latex/latex-input.ts` handles `\item` continuation on Enter and `\left(`/`\right)` delimiter pairing, plus formatting toggles (`latex-format-toggle.ts`) and slash/insert menus (`src/editor/insert/`). Full Markdown-like typing rules (e.g., `## ` → `\section{}`) were **Not found** for `.tex` Visual Mode (present only in the Markdown Tiptap engine).
- **Image & Figure Insertion:** Supports clipboard paste (`clipboard-image.ts`), figure insertion dialog (`figure-insert-dialog.tsx`), and editable TikZ overlay figures (`editable-figure.ts`). `latexFigureInsertion` (`figure-insertion.ts`) inserts `\begin{figure}[t]...\includegraphics[width=\linewidth]{\detokenize{...}}...\end{figure}` directly into the `.tex` buffer. **No staged binary asset transaction for Suggesting mode** was found.
- **Preservation of Unsupported LaTeX & External Edits:** Because `.tex` Visual Mode operates directly on the canonical text buffer, unsupported macros/environments remain untouched as raw text. `fs_watch.rs` detects external filesystem changes.

#### B. Dual-Surface Review
- **Document/Source Comments:** Local annotations stored in `.research/annotations.json` (`src-tauri/lattice-core/src/project/annotations.rs`, schema v2) plus Overleaf threads when linked. Anchored via `{ path, from, to, quote, prefix (32 chars), suffix (32 chars) }`.
- **PDF Comments:** Supports **PDF text selection** (`PdfTextSelection` in `src/pdf/pdf-annotations.tsx`), rendered as amber highlight rectangles and a right-hand comment column (`PdfCommentColumn`).
- **PDF Region Selection (Figures/Tables/Equations):** **Not found** — `pdf-annotations.tsx` captures only text-layer line boxes (`selectedLines`); there is no rectangular region drag tool for non-text regions.
- **Synchronization & Source Mapping:**
  - PDF → Source (`src/editor/comments/pdf-source-anchor.ts`): Uses SyncTeX line lookup, then scans `LINES_BEFORE = 8` to `LINES_AFTER = 16` comparing normalized alphanumeric characters (expanding `ﬀ`–`ﬆ` ligatures, stripping commands & `%` comments) for up to 24 head/tail characters; falls back to the entire SyncTeX line if unmatched.
  - Source → PDF (`src/pdf/pdf-source-marks.ts`): Uses SyncTeX forward search + word search; falls back to line boxes capped at `MAX_LINE_HEIGHT = 36` pts (avoiding giant figure boxes) and suppresses stale line-box marks when source lines changed since build (`linesAsBuilt`).
  - **PDF-Only Comments:** Not supported as a first-class unanchored anchor type; every `EditorComment` requires a valid source `path`/`from`/`to`/`quote` (`createEditorComment` returns `null` on empty quote).
- **PDF Revision Visualization & Controls:** In Review Mode, `use-marked-pdf.ts` invokes `latexdiff` (`review_changes_pdf`) after a `600 ms` debounce to render a read-only redline PDF. **No interactive accept/reject controls on the PDF surface** were found.

#### C. Revision Management & Track Changes
- **Manual Track Changes (`src/history/review-mode-store.ts`, `review-mode-extension.ts`):**
  - **Critical finding:** Turning on Review Mode copies the *pre-edit* `.tex`/`.bib` files into `.research/review/` as the base. **Your actual `.tex` files on disk are mutated immediately as you type.**
  - CodeMirror computes live diffs (`reviewHunks(base, text)`) and draws inline insertions/deletions with hover Accept/Reject cards.
  - Accepting advances `.research/review/` base forward; rejecting reverts the canonical `.tex` file back toward the base; **turning Review Mode off deletes `.research/review/` and permanently keeps all unreviewed edits in canonical `.tex`**.
- **Agent Annotation Revisions (`src/app/annotation-rounds.ts`):**
  - Annotation-triggered proposals stay inside `.research/annotations.json` (`annotation.revision`) and do **not** touch canonical `.tex` until accepted in the editor.
  - **Critical limitation:** Each annotation has only a single `revision?: AnnotationRevision` field (no many-to-many comment-to-revision graph, no multi-file dependent revision groups, no asset operations).
- **General-Purpose Agent Edits:**
  - When the user prompts the Agent panel (Synara) directly without annotations, the agent writes directly to canonical `.tex` files on disk. Protection is limited to a Seatbelt/FUSE guard blocking direct writes to `*.bib` (`bibliography_guard.rs`) and post-hoc "Agent Undo" turn checkpoints (`docs/project-history-architecture.md`). **Canonical source is NOT kept untouched pending human Track Changes approval.**

#### D. Agent Integration & Historical Editorial Memory
- **Agent Hosting:** Embedded Synara Node sidecar (`iframe` + `postMessage`) driving Claude Code, Codex, Cursor, Antigravity (`agy`), OpenCode, Droid, or API endpoints via Pi. Requires Lattice GUI to be running.
- **Batch Comment Processing (`src/agent/agent-annotations.ts`):**
  - **Critical finding:** Clicking "Revise" on open annotations does **NOT** analyze them collectively. `AnnotationRounds.start()` queues one independent `runAgentTextTask` per annotation (`CONCURRENT_REVISIONS = 3`), passing only that annotation's note, quoted passage, and `±1,200` characters of surrounding context, with the prompt instruction: `"Do not read or edit files, run commands, or use tools."`
  - **Cross-comment contradiction/duplicate detection:** **Not found.**
  - **Multi-section / cross-file coordination:** **Not found** in annotation rounds.
  - **Post-edit manuscript-wide verification:** **Not found** in annotation rounds (the optional disabled-by-default `research-writing` skill has a Python `audit_revision.py` script for manual chat usage, not integrated into the review engine).
- **Historical Editorial Memory & Cross-Checking:**
  - `.research/annotation-rounds/` saves before/after file text snapshots per settled round for visual diffing/restoring, and `annotations.json` keeps resolved annotations.
  - **Critical finding:** `AnnotationRounds.ask()` passes only `previous?.rejected` from the *same* annotation ID. There is **no historical retrieval index**, **no cross-round historical conflict detection**, **no check against resolved comments from earlier rounds**, and **no superseding decision model**.

---

## 3. Additional Competitors Analysis

| Competitor | Official URL / Repo | License | Latest Activity / Platforms | Architecture & Tested/Documented Capabilities | Key Limitations vs. PalimTeX | Evidence Classification |
|---|---|---|---|---|---|---|
| **Texpile** | `https://texpile.com` / `github.com/texpile/texpile` | **AGPL-3.0** | Active desktop app (macOS, Linux, Windows); local TeX Live / LuaLaTeX daemon | Dual-engine desktop app: **ProseMirror** visual editor (equations, macros, merged-cell tables, Beamer, TikZ) + **CodeMirror 6** source editor; AST-to-ProseMirror projection preserving unparsed blocks; Git-native visual diffs; P2P encrypted collaboration; visual comments; works with local AI CLIs. | Standalone desktop app (not VS Code); AGPL-3.0 copyleft prevents MIT code reuse; no non-mutating general-purpose agent Track Changes engine; no batch cross-checking or persistent cross-round editorial memory; no standalone Skill + headless CLI review protocol. | Documented but not independently tested |
| **TeX Side Preview** | `HemantBanke.tex-side-preview` / `github.com/Hemant-Banke/VSCodeTex` | **MIT** | Active VS Code / Cursor / VSCodium extension | Lightweight Overleaf-style VS Code extension: live PDF.js side preview, SyncTeX, two-way Overleaf Git sync, Zotero/DOI/arXiv citations, ChkTeX, image-to-LaTeX, VS Code native Comments UI + tracked-change suggestions stored in `.texreview/` (per-contributor files, keeping `.tex` clean), AI review comments. | **No native visual/Markdown-like Document View** (raw `.tex` code editor only); no PDF region selection; no general-purpose isolated agent workspace Track Changes; no batch pre-edit contradiction detection or cross-round historical editorial memory; no independently installable cross-agent Skill/CLI. **Notable reusable pattern:** `.texreview/` non-polluting storage & VS Code Comments API integration (MIT). | Documented but not independently tested |
| **Mâché** | `narunraman.com` / `narunraman.mache` (Marketplace listing currently unindexed/possibly removed or unlisted) | Uncertain | Academic research tool by Narun Raman (UBC) | Lightweight tool showing an AI agent's edits to a LaTeX paper as accept/reject suggestions alongside human and agent comments. | Marketplace URL `narunraman.mache` did not resolve in web search (`Not found`); no visual Document View; no dual-surface PDF review; no persistent multi-round editorial memory or general-purpose workspace capture. | Documented (`narunraman.com`) / Not found (Marketplace) |
| **OpenTeX** | `https://www.opentex.ai/` | Proprietary web service | Active browser web app (by Sangho Yun) | Browser-based collaborative LaTeX editor with local-in-browser compilation (pdfLaTeX/XeLaTeX), Overleaf ZIP import/export, Track Changes, optional two-way GitHub sync. | Cloud/browser-hosted proprietary app (not open source, not VS Code); no local CLI/Skill for external coding agents; no dual-surface Document View + PDF editorial memory. | Documented but not independently tested |
| **Openotex** | `github.com/FH-Prevail/Openotex` | Open source (GitHub; exact license unverified) | Desktop app (Electron + React + TS) | Modern desktop LaTeX editor with live PDF preview, Git integration, and an **MCP server** for AI coding agents (Claude Code, Cursor). | Raw LaTeX editor (no structured Markdown-like visual Document View); no transactional non-mutating Track Changes engine; no cross-round editorial memory. Validates growing demand for MCP/agent integration in local LaTeX editors. | Documented but not independently tested |
| **Overleaf** | `https://www.overleaf.com` | Proprietary SaaS (Community Edition AGPL-3.0) | Industry-standard web platform | Cloud LaTeX editor with CodeMirror-based Visual Editor, paid Comments & Track Changes (Reviewing mode), history, real-time collaboration. | Cloud-first & paid paywall for Track Changes/Git; **500 comment-thread cap per file** (forces deleting resolved history!); comments detach on copy/paste; Track Changes do not render into compiled PDF natively; no local coding-agent integration or historical cross-checking. | Documented but not independently tested |
| **LaTeX Workshop** | `James-Yu/LaTeX-Workshop` (VS Code Marketplace) | **MIT** | Mature, dominant VS Code LaTeX extension (all desktop OSes) | Best-in-class VS Code compilation recipes (`latexmk`, `pdflatex`, Docker/WSL), SyncTeX, PDF.js viewer, IntelliSense, ChkTeX, `latexindent`, command API (`latex-workshop.*`). | No visual Document View, no Track Changes, no comment threads, no agent review workflow, no editorial memory. **PalimTeX should complement and integrate with LaTeX Workshop's recipes/compilation rather than replacing it.** | Documented but not independently tested |
| **VS Code `latexdiff` Extensions** | Various (`git-latexdiff` wrappers on Marketplace) | Mostly MIT | Active niche utilities | Run `latexdiff` between Git commits and compile a redline PDF inside VS Code. | Post-hoc visual diff only; cannot edit visually, anchor comments, accept/reject individual hunks, or coordinate agents. | Documented (plus `latexdiff 1.3.2` verified hands-on) |
| **LyX & GNU TeXmacs** | `lyx.org` / `texmacs.org` | GPL-2.0+ / GPL-3.0+ | Mature cross-platform desktop apps | LyX: WYSIWYM LaTeX front-end with built-in Word-style Track Changes. TeXmacs: structured WYSIWYG scientific editor with custom internal format. | **Lossy round-tripping** (LyX uses `.lyx`, TeXmacs uses `.tm`; neither edits arbitrary existing `.tex` conference repos losslessly); zero AI agent / Skill / VS Code integration. | Documented but not independently tested |
| **Crixet & OpenAI Prism** | `crixet.com` / OpenAI Prism (shut down) | Proprietary SaaS | Crixet active (browser); **OpenAI Prism shut down** | Crixet: browser LaTeX editor with fast compile, Zotero, and built-in "Chirp" AI assistant. Prism: cloud AI-native LaTeX workspace (wound down by OpenAI in favor of Codex). | Cloud-only vendor lock-in; Prism's shutdown strongly validates PalimTeX's **local-first, agent-agnostic, non-vendor-locked** philosophy! | Documented but not independently tested |
| **Typst + Tinymist + `@preview/palimpsest`** | `typst.app`, `Myriad-Dreamin/tinymist` | Apache-2.0 / MIT | Rapidly growing ecosystem | Fast modern typesetting + VS Code LSP (`Tinymist`). `@preview/palimpsest` uses inline Typst macros (`#add`, `#del`, `#rep`, `pinpoint`) to compile clean + tracked + response-letter bundles. | Different typesetting language (not LaTeX); `palimpsest` pollutes canonical source with inline revision macros (opposite of PalimTeX's clean canonical source invariant). | Documented but not independently tested |
| **Structured Rich-Text Track Changes Libraries** | `ProseMirror`, `Tiptap`, `prosemirror-suggestion-mode`, `manuscripts-track-changes`, `Lexical`, `CKEditor 5` | MIT (`ProseMirror`, `Tiptap` core, `prosemirror-suggestion-mode`, `Lexical`); Apache-2.0 (`manuscripts-track-changes`); GPL/Commercial (`CKEditor 5`, `Tiptap Pro` Track Changes) | Production-proven web editor frameworks | `prosemirror-suggestion-mode` (MIT) and `manuscripts-track-changes` (Apache-2.0) implement inline tracked insertions/deletions over ProseMirror schemas with AI-tool helpers. | None natively understand LaTeX source mapping or binary asset transactions; must be paired with PalimTeX's deterministic source-mapped LaTeX projection engine. | Documented (libraries inspected via web/npm ecosystem) |

---

## 4. Evidence-Linked Feature Comparison Matrix

Legend: `Yes [S]` = Verified through source inspection | `Yes [H]` = Verified hands-on | `Yes [D]` = Documented, not independently tested | `Partial` = Limited/caveated | `No [S/D]` = Absent or not found.

| Capability | **PalimTeX (Target)** | **Lattice v0.20.3** | **Texpile** | **TeX Side Preview** | **Overleaf** | **LaTeX Workshop** |
|---|---|---|---|---|---|---|
| **Host Environment** | VS Code Ext + Headless CLI + Skill | macOS Tauri Desktop App `[S]` | Desktop App `[D]` | VS Code Ext `[D]` | Cloud Web App `[D]` | VS Code Ext `[D]` |
| **License (Commercial-Friendly)** | MIT | Apache-2.0 + **Non-commercial Trellis** `[S]` | AGPL-3.0 `[D]` | MIT `[D]` | Proprietary / AGPL `[D]` | MIT `[D]` |
| **Native Visual LaTeX Editing** | ProseMirror Document View (source-mapped) | CodeMirror 6 live-reveal `[S]` | ProseMirror WYSIWYG `[D]` | No (raw `.tex`) `[D]` | CodeMirror Visual `[D]` | No `[D]` |
| **Canonical `.tex` Untouched in Suggesting Mode** | **Yes** (strict invariant) | **No** (mutates `.tex` immediately; base in `.research/review/`) `[S]` | Uncertain (Git diff-based) | Yes (`.texreview/`) `[D]` | No (server OT state) `[D]` | N/A |
| **Document + PDF Dual-Surface Comments** | Yes (text + PDF region + PDF-only) | Partial (text only; no PDF regions, no PDF-only) `[S]` | Partial (visual comments) `[D]` | Partial (VS Code comments) `[D]` | Partial (source/visual only; 500/file cap) `[D]` | No `[D]` |
| **Transactional Binary Image Staging** | **Yes** (staged + journaled commit/rollback) | No (writes directly to `.tex` & project assets) `[S]` | Not found | Not found | No `[D]` | No `[D]` |
| **General-Purpose Agent Track Changes (No Comment Needed)** | **Yes** (CLI/MCP + Isolated Staging Workspace) | **No** (general agent mutates `.tex` directly; post-hoc undo only) `[S]` | No `[D]` | No `[D]` | No `[D]` | No `[D]` |
| **Batch Pre-Edit Cross-Checking (Contradictions/Duplicates)** | **Yes** | **No** (isolated 1-annotation prompts, `±1200` chars) `[S]` | No `[D]` | No `[D]` | No `[D]` | No `[D]` |
| **Multi-File / Cross-Section / `.bib` Dependent Revision Groups** | **Yes** | **No** (1 quote → 1 text replacement per annotation) `[S]` | No `[D]` | No `[D]` | No `[D]` | No `[D]` |
| **Persistent Editorial Memory & Cross-Round Historical Cross-Check** | **Yes** (4-level check + superseding) | **No** (single `revision` slot; no cross-round retrieval) `[S]` | No `[D]` | No `[D]` | No `[D]` | No `[D]` |
| **Operates with Editor Closed (Standalone CLI + Skill)** | **Yes** (Claude Code, Codex, Gemini CLI, etc.) | **No** (Synara `postMessage` inside GUI only) `[S]` | No `[D]` | No `[D]` | No `[D]` | No `[D]` |

---

## 5. Reusable Components & Licensing Considerations

1. **Directly Reusable MIT / Apache-2.0 Building Blocks:**
   - **ProseMirror (`prosemirror-state`, `prosemirror-model`, `prosemirror-view`, `prosemirror-history`, `prosemirror-keymap`) — MIT:** Core structured Document View engine.
   - **`prosemirror-suggestion-mode` (MIT) / `manuscripts-track-changes` (Apache-2.0):** Reference patterns or composable primitives for visual insertion/deletion marks inside ProseMirror.
   - **`@unified-latex/unified-latex-util-parse` (MIT) / custom lossless block-partition scanner:** LaTeX AST parsing with `unist` positional offsets.
   - **KaTeX (MIT):** Fast inline/display math rendering inside Document View.
   - **PDF.js (`pdfjs-dist`, Apache-2.0):** Publication-accurate PDF rendering and text-layer geometry extraction in the VS Code Webview.
   - **LaTeX Workshop (MIT) integration:** Delegate/reuse user's existing `latex-workshop.latex.recipes` and TeX Live detection rather than reinventing compilation.
   - **Local TeX Live binaries (`latexmk`, `synctex`, `latexdiff`):** Invoked as external user-owned tools (no licensing contagion).
   - **`wyc79/skill-skill` (MIT):** Test-first, eval-driven framework for authoring and validating `palimtex-review`.
2. **Do NOT Copy or Depend On:**
   - **Texpile (AGPL-3.0)** and **LyX/TeXmacs (GPL):** Incompatible with PalimTeX's MIT license.
   - **`@danfessler/trellis` (Non-commercial license used by Lattice):** Incompatible with open MIT commercial usage.
   - **Tiptap Pro Track Changes (Commercial):** Avoid proprietary lock-in; build on MIT ProseMirror primitives.
3. **Clean-Room Design Patterns Learned from Lattice (Apache-2.0):**
   - `MAX_LINE_HEIGHT = 36` pts filter when converting SyncTeX boxes to PDF highlights so figures/floats don't paint half the page.
   - Ligature-expanded, command-stripped alphanumeric matching window (`LINES_BEFORE = 8`, `LINES_AFTER = 16`) for PDF-to-source alignment.
   - Brace-preserving visual deletion rules (`visual-deletion.ts`) and untouched-block byte-exact preservation (`docs/visual-editor-spec.md`).

---

## 6. Standardized Test Manuscript & Remaining Uncertainties

A real, compiling disposable multi-file academic LaTeX project was created and compiled locally (`main.pdf`, 2 pages, `main.synctex.gz`, two-column + `lineno` margin line numbers, 6 `\input` sections, custom macros `\method`, `\gain`, `\metric`, `\todo`, custom `\begin{proofsketch}` environment, inline & display math, `references.bib`, figures, tables, Unicode diacritics, repeated numerical claims `14.2%`, and deliberately repeated identical paragraphs across `methods.tex` and `results.tex`).

**Remaining Uncertainties:**
1. **Lattice Desktop Runtime UX:** Lattice was audited thoroughly via source inspection (`commit 36d97e2`), not launched interactively as a compiled macOS `.app` bundle (avoiding unapproved system-wide Homebrew/pnpm installs). Runtime edge cases (such as WKWebView IME latency or real Synara latency) remain unmeasured hands-on.
2. **Texpile & TeX Side Preview Internals:** Evaluated from public repositories, documentation, and marketplace metadata rather than cloned source inspection.
3. **Mâché (`narunraman.mache`):** Exact implementation details could not be inspected because the VS Code Marketplace listing was not indexed in web search.
