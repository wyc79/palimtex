# PalimTeX System Architecture & Design

> **Version:** 0.1 (Pre-Implementation Architecture Blueprint)  
> **Date:** 2026-11-29  
> **Guiding Philosophy:** *Two native document surfaces. One manuscript. One review engine. One persistent editorial history.*

---

## 1. System Overview

PalimTeX consists of two user-facing products—a **VS Code Extension** and an independently installable **Companion Agent Skill (`palimtex-review`)**—operating over **one shared deterministic TypeScript Review Core** and **one local programmatic protocol (CLI first, optional MCP wrapper in P1)**.

```mermaid
flowchart TB
    subgraph Surfaces["User-Facing Surfaces (VS Code Extension)"]
        DV["Document View Webview\n(ProseMirror + KaTeX + Redlines)"]
        PV["PDF View Webview\n(PDF.js + Text/Region Selection + Cards)"]
        SB["Unified Review Sidebar\n(Comments, Batches, Rounds, History)"]
        SE["VS Code Native Source Editor\n(Raw .tex + LaTeX Workshop)"]
    end

    subgraph Agents["Interchangeable External Agents (Works with VS Code Closed)"]
        SK["Companion Skill: palimtex-review\n(Built with wyc79/skill-skill)"]
        AG["Claude Code / Codex / Gemini CLI / Cursor"]
        AG --- SK
    end

    subgraph Protocol["Shared Programmatic Protocol"]
        CLI["palimtex CLI (JSON stdout, exit codes)"]
        MCP["palimtex mcp (Optional P1 stdio wrapper)"]
    end

    subgraph Core["Shared Review Core (@palimtex/core — Pure TypeScript)"]
        SRC["Source Projection & Patch Engine"]
        ANC["Anchor & Rebase Engine"]
        REV["Revision, Batch & Conflict Engine"]
        AST["Asset Transaction & WAL Journal"]
        HIS["Event Log & Historical Retriever"]
        CMP["Compilation & SyncTeX Adapter"]
    end

    subgraph Storage["Local Project Filesystem"]
        CAN["Canonical LaTeX + .bib + figures/\n(Single Source of Truth — Never Polluted)"]
        PDIR["palimtex/\n(events.jsonl, config, staging/, build/)"]
    end

    DV <--> Core
    PV <--> Core
    SB <--> Core
    SE <--> Core
    AG --> CLI
    AG -.-> MCP
    CLI --> Core
    MCP --> Core
    Core <--> CAN
    Core <--> PDIR
```

### Architectural Non-Negotiables
1. **Single Authoritative Source:** Canonical `.tex`, `.bib`, and project image files are NEVER modified by commenting, Suggesting mode typing, agent proposal generation, or isolated staging sessions. Only explicit human acceptance (or direct Editing mode) mutates canonical files.
2. **Zero Duplicated Domain Logic:** Manual Suggesting mode edits, deterministic popover replacements, structured agent proposals, and isolated staging-workspace captures ALL produce the exact same `Revision` objects through `@palimtex/core`.
3. **Zero Mandatory AI or Cloud Dependencies:** Editing, commenting, Suggesting mode, visual redlines, PDF review, and editorial history work 100% offline with no LLM configured.
4. **Complement, Do Not Replace, LaTeX Workshop:** Reuse user's existing TeX Live toolchain and `latex-workshop.latex.recipes` whenever present, falling back cleanly to local `latexmk` / `pdflatex`.

---

## 2. Component Responsibilities

| Component | Package Path | Responsibilities | Explicitly Does NOT Own |
|---|---|---|---|
| **Shared Review Core** | `packages/core` | Project discovery, lossless LaTeX block projection, `SourceOp` validation/application, anchor creation & rebasing, comment/revision/batch/round lifecycles, append-only event log, advisory file locking, WAL asset transactions, isolated staging session capture, historical retrieval, deterministic checks. | VS Code APIs, DOM/Webview rendering, LLM calls. |
| **Local CLI** | `packages/cli` | Thin command parser exposing `@palimtex/core` as machine-readable JSON (`status`, `comments`, `revisions`, `batch`, `session`, `history`, `context`, `verify`). Bundled inside extension and installable standalone via npm. | Separate validation, storage, or acceptance logic; **never exposes unguarded auto-accept to agents**. |
| **VS Code Extension Host** | `packages/extension` | Custom editor / Webview panels (Document View, PDF View), unified Review Sidebar, VS Code `TextDocument` dirty-buffer synchronization, `WorkspaceEdit` acceptance bridge, LaTeX Workshop recipe discovery, Workspace Trust enforcement, file watcher. | Independent review database or patch engine. |
| **Document View Webview** | `packages/webview-doc` | ProseMirror editor, KaTeX math rendering, inline comment highlights, inline Suggesting-mode redlines, figure insertion/caption cards, selection popover (`Comment / Ask Agent` + `Replace`), mode switcher (`Editing` / `Suggesting` / `Reviewing`). | Direct filesystem access or persistence. |
| **PDF View Webview** | `packages/webview-pdf` | PDF.js rendering, column-aware & margin-filtered text selection, rectangular region selection (figures/tables/equations), comment pins & margin cards, revision overlays & accept/reject controls, Original / Proposed / Redline PDF toggle. | Raw prose drafting or independent comment storage. |
| **Companion Skill** | `skills/palimtex-review-skill` | Reusable agent methodology (`SKILL.md` + standalone `references/` + `evals/` per `wyc79/skill-skill`): discovery, batch pre-edit cross-checking, 4-level historical verification, structured proposal & staging-workspace workflows, evidence-grounded auditing. | Its own database, anchor engine, or canonical source acceptance. |
| **Optional MCP Server (P1)** | `packages/mcp` (or `palimtex mcp`) | Stdio JSON-RPC wrapper exposing a read+propose subset of `@palimtex/core`. | Independent domain logic or arbitrary agent process spawning. |

---

## 3. Shared Domain Model

```mermaid
erDiagram
    MANUSCRIPT ||--o{ SOURCE_FILE : contains
    MANUSCRIPT ||--o{ REVIEW_ROUND : organizes
    REVIEW_ROUND ||--o{ COMMENT : scopes
    REVIEW_ROUND ||--o{ REVISION_BATCH : scopes
    COMMENT ||--|| ANCHOR : attaches_via
    COMMENT ||--o{ COMMENT_REPLY : has
    REVISION_BATCH ||--|{ REVISION : groups
    REVISION ||--o{ SOURCE_OP : applies
    REVISION ||--o{ ASSET_OP : coordinates
    COMMENT }o--o{ REVISION : "many-to-many link"
    COMMENT }o--o{ COMMENT : "supersedes / conflicts_with"
    REVISION }o--o{ REVISION : "depends_on"
    VERIFICATION_REPORT ||--o{ REVISION_BATCH : audits
```

### 3.1 Core Entity Schemas (Schema Version `1`)

- **Source Identity (`SourceFileRef`):**
  - `fileId`: stable UUID assigned on first discovery (tracks renames via content hash + path history).
  - `relPath`: normalized POSIX project-relative path (e.g., `sections/methods.tex`).
  - `encoding`: `"utf8"`, `offsetEncoding`: `"utf16"` (matches JS/ProseMirror/VS Code positions cleanly; byte offsets derived on demand).
  - `sha256`: canonical content hash at snapshot time.

- **Shared Anchor (`Anchor`):**
  - `anchorId`: stable ID (`ANC-xxxx`).
  - `kind`: `"source_range" | "source_block" | "pdf_region" | "pdf_only"`.
  - `historical`: immutable creation snapshot `{ relPath, fileId, baseSha256, from, to, quote, prefix (40 chars), suffix (40 chars), sectionId, astPath, pdf?: { page, rects[], pdfBuildHash, selectedText } }`.
  - `current`: rebased live projection `{ relPath, from, to, status: "valid" | "rebased" | "ambiguous" | "orphaned" | "deleted" | "pdf_only", confidence: number, candidateCount?: number, pdf?: { page, rects[], pdfBuildHash } }`.
  - **Key invariant:** Historical anchor coordinates are NEVER overwritten when rebasing; only `current` updates.

- **Source Operation (`SourceOp`):**
  - `{ opId, relPath, baseSha256, from, to, expectedOriginal, replacement, contextPrefix, contextSuffix, kind: "insert" | "delete" | "replace" | "paragraph_split" | "paragraph_merge" | "format" | "figure_insert" }`.
  - Validation fails closed if `liveText.slice(from, to) !== expectedOriginal` (triggering deterministic rebase or `conflicting` state).

- **Asset Operation (`AssetOp`):**
  - `{ assetOpId, kind: "import_new" | "reference_existing" | "replace_asset", stagedRelPath?, targetRelPath, sha256, bytes }`.
  - `reference_existing` explicitly marks pre-existing project images as **protected from deletion on rejection**.

- **Revision (`Revision`) & Revision Batch (`RevisionBatch`):**
  - `RevisionBatch`: `{ batchId, name, roundId?, origin: "manual_suggesting" | "manual_replace" | "agent_structured" | "agent_staging_workspace", provenance: { author, agentName?, sessionId?, instruction?, createdAt }, status: "open" | "partially_decided" | "settled", revisionIds[] }`.
  - `Revision`: `{ revisionId, batchId, roundId?, groupId? (atomic dependency group), commentIds[] (may be empty for general-purpose agent edits!), dependsOnRevisionIds[], sourceOps[], assetOps[], status, explanation, citedHistoryIds[], verificationFindings[], createdAt, updatedAt, decision?: { outcome: "accepted" | "rejected" | "superseded", actor, reason?, at } }`.

---

## 4. Lifecycles (Comments, Revisions, Review Rounds)

### 4.1 Comment Lifecycle
```mermaid
stateDiagram-v2
    [*] --> Open
    Open --> NeedsClarification : agent asks question
    NeedsClarification --> Open : human replies
    Open --> Proposed : revision linked
    Proposed --> Addressed : linked revision(s) accepted
    Proposed --> Open : linked revision(s) rejected
    Addressed --> Verified : verification check passes
    Addressed --> Resolved : human resolves
    Verified --> Resolved : human resolves
    Open --> Resolved : human resolves without edit
    Resolved --> Reopened : human reopens / regression found
    Resolved --> Superseded : explicit new editorial decision
    Reopened --> Open
```
*Invariant:* Agent verification (`Verified`) NEVER transitions a comment to `Resolved` without human action. Rejecting a revision linked to an `Addressed` or `Proposed` comment automatically reassesses the comment back to `Open`.

### 4.2 Revision Lifecycle
```mermaid
stateDiagram-v2
    [*] --> Draft : active Suggesting typing session
    Draft --> Pending : typing boundary / session capture / CLI propose
    Pending --> Conflicting : overlapping external edit or stale base
    Conflicting --> Pending : rebased or manually resolved
    Pending --> Accepted : human accepts (commits source + assets)
    Pending --> Rejected : human rejects (prunes staged assets only)
    Pending --> Superseded : replaced by newer proposal
    Accepted --> [*]
    Rejected --> [*]
```
*Invariant:* `Accepted`, `Rejected`, and `Superseded` revisions remain permanently queryable in the append-only event log for historical cross-checking.

### 4.3 Review Round Lifecycle
- `active` → `completed` (optional Git commit SHA recorded if workspace is a Git repo; never auto-commits).
- Starting Round `R002` preserves `R001` intact, including all open/resolved/superseded comments and accepted/rejected revision batches.

---

## 5. Visual Editor Schema, Editing Modes & Undo/Redo

### 5.1 ProseMirror Schema (Document View)
- **Block Nodes:**
  - `doc`: `(heading | paragraph | bullet_list | ordered_list | figure_block | raw_latex_block)+`
  - `heading`: attrs `{ level (1..4), latexCmd ("section" | "subsection" | ...), starred, blockId, sourceFrom, sourceTo }`
  - `paragraph`: attrs `{ blockId, sourceFrom, sourceTo }`, content `(inline)*`
  - `figure_block`: attrs `{ blockId, imageRelPath, stagedAssetId?, width, placement, caption, label, sourceFrom, sourceTo }` (renders live thumbnail + editable caption/label fields)
  - `raw_latex_block`: `atom: true`, attrs `{ blockId, envName?, previewKind ("math" | "table" | "raw"), rawLatex, sourceFrom, sourceTo }` (equations rendered via KaTeX in read-only card; custom envs shown as collapsible code badge with `"Edit in Source"` jump)
- **Inline Nodes & Marks:**
  - `text` + marks: `bold` (`\textbf`), `italic` (`\emph`/`\textit`), `comment_highlight` (`commentId`), `pending_insert` (`revisionId`), `pending_delete` (`revisionId`).
  - Atomic inline nodes (`atom: true`): `inline_math` (`$...$` rendered via KaTeX), `citation_chip` (`\cite{...}`), `ref_chip` (`\ref{...}` / `\eqref{...}`), `protected_macro` (e.g., `\method{}`, `\gain{}`—never partially deleted!).

### 5.2 Editing Modes Behavior Matrix

| Interaction | **Editing Mode** | **Suggesting Mode** | **Reviewing Mode** |
|---|---|---|---|
| Direct typing / deletion / paragraph split-merge | Emits validated `SourceOp` → applies directly to canonical `.tex` via VS Code buffer (`WorkspaceEdit`). | Intercepted before canonical write → grouped into logical `Draft` → `Pending` `Revision` (rendered with inline `pending_insert`/`pending_delete` marks). Canonical `.tex` untouched. | Disabled (read-only text surface; accidental edits prevented). |
| Image / figure insertion | Copies asset + inserts `\begin{figure}` via journaled tx. | Stages asset in `palimtex/staging/assets/` + creates pending figure `Revision` (`sourceOps + assetOps`). | Disabled. |
| Comments & Selection Popover (`Comment` / `Replace`) | Enabled (`Replace` creates pending revision or applies directly per user choice). | Enabled (`Replace` creates pending revision). | Enabled (`Comment` + deterministic `Replace` proposal). |
| Accept / Reject Pending Revisions | Enabled. | Enabled. | Enabled. |
| Mode Switching | Never silently accepts, rejects, or discards pending revisions. | Never silently accepts, rejects, or discards pending revisions. | Never silently accepts, rejects, or discards pending revisions. |

**Editing Mode Over Pending Revisions:** If the user switches to `Editing` mode and directly edits text *outside* a pending revision, the pending revision's offsets rebase monotonically. If a direct edit *overlaps* a pending revision, PalimTeX immediately marks that revision `conflicting` and prompts the user to keep their direct edit (reject/supersede the pending revision) or inspect the conflict—never silently merging or discarding!

### 5.3 Typing Grouping & Unified Undo/Redo
- **Keystroke Coalescing in Suggesting Mode:** Consecutive insertions/deletions at the contiguous caret within `1500 ms` (without caret jump, formatting boundary, paragraph split, or explicit action) coalesce into a single `Revision` (`Draft` → `Pending` on boundary/blur/save). IME composition (`view.composing === true`) is buffered entirely until `compositionend`.
- **Undo/Redo Architecture:**
  - In **Editing mode**, Document View forwards inverse `SourceOp`s through VS Code's document edit stack so `Cmd/Ctrl+Z` stays synchronized between Document View and raw `.tex` source.
  - In **Suggesting mode**, undo/redo operates on the ProseMirror + pending-revision state (creating/reverting `Draft`/`Pending` revisions without touching canonical `.tex`).
  - Accepting a revision records a reversible `WorkspaceEdit` + `revision.accepted` event (and journaled asset record) so immediate undo reverses both the edit and state cleanly.

---

## 6. Dual-Path Agent Integration & Protocol

### 6.1 Sequence Diagram: Comment-Driven & General-Purpose Agent Track Changes

```mermaid
sequenceDiagram
    actor Human
    participant Ext as VS Code Extension
    participant Core as Shared Review Core & CLI
    participant Stage as Isolated Staging Workspace
    participant Agent as External Agent + palimtex-review Skill
    participant Disk as Canonical LaTeX Files

    Note over Human,Disk: Path A: Comment-Driven Batch Review (Structured Proposals)
    Human->>Ext: Leave comments in Doc View & PDF View
    Ext->>Core: Append comment.created events
    Human->>Agent: "Review open comments (Round R002)"
    Agent->>Core: palimtex comments list --open --json
    Agent->>Core: palimtex history search / context --round R002
    Agent->>Core: palimtex revisions propose --file proposal.json
    Core-->>Agent: Validated batchId + revisionIds (canonical untouched)

    Note over Human,Disk: Path B: General-Purpose Agent Editing (No Pre-Existing Comments)
    Human->>Agent: "Tighten Intro, add ablation figure & update refs.bib"
    Agent->>Core: palimtex session start --name "intro-ablation"
    Core->>Stage: Snapshot project (skip palimtex/.git; hardlink existing assets)
    Agent->>Stage: Edit .tex, .bib, add figure, run latexmk check
    Agent->>Core: palimtex session capture <sessionId> --instruction "..."
    Core->>Stage: Diff text & binary assets against session base manifest
    Core->>Core: Persist named RevisionBatch + pending Revisions (commentIds: [])
    Note over Disk: Canonical .tex & figures/ are STILL 100% UNCHANGED

    Note over Human,Disk: Human Visual Inspection & Approval (Both Paths Identical)
    Ext->>Core: Load pending batches & redlines in Doc View + PDF View
    Human->>Ext: Accept selected revisions / Reject others (with optional reason)
    Ext->>Core: Commit journaled SourceOps + AssetOps -> WorkspaceEdit
    Core->>Disk: Apply accepted changes only; log accepted/rejected events
```

### 6.2 Local CLI Surface (`palimtex`)
All commands support `--json` (default machine-readable envelope `{ schemaVersion: 2, ok: true|false, data?, error? }`), deterministic exit codes (`0` success, `2` validation/stale-conflict error, `3` lock/concurrency error, `4` project not found), and project-root auto-discovery (`palimtex/config.json`). Schema-1 event history remains readable for backward compatibility.

- `palimtex status` — active round, open comment counts, pending batches, dirty/conflict alerts.
- `palimtex comments list [--open|--all|--round R002]` / `comments get <id>` / `comments reply <id> --body ...` (for agent clarification questions).
- `palimtex history search "<query>" [--section <id>] [--include-rejected]` / `history get <id>`.
- `palimtex context --comment <id>` | `--round <id>` | `--file <path>` — progressive context bundle (passage, surrounding lines, same-section historical comments, rejected revisions on same file, terminology/claim matches).
- `palimtex revisions list [--pending|--batch <id>]` / `revisions propose --file <proposal.json>` / `revisions validate`.
- `palimtex session start --name <slug> [--instruction "..."]` / `session status <id>` / `session capture <id> [--incremental]` / `session discard <id>`.
- `palimtex verify --round <id>` | `--batch <id>` — deterministic checks (citation keys in `.bib`, `\ref`/`\label` integrity, balanced environments, brace balance, optional `latexmk` compile in shadow workspace).
- **Explicit Agent Boundary:** The CLI does **NOT** expose an agent-callable `accept` command by default (acceptance happens in the VS Code UI or requires explicit interactive human `--human-confirm` TTY approval).

---

## 7. Persistence, Concurrency & Crash Recovery

### 7.1 Project-Local Directory Layout

One shape for every project, defined once in `packages/core/src/project/layout.ts` (`PROJECT_LAYOUT`). `palimtex init` creates it, `palimtex layout` prints it, and `palimtex layout check` / `layout apply` (Tidy Project Folders in VS Code) bring an older folder into it. The tree below is `formatProjectLayout()` (a test keeps them equal); the person's own files (`main.tex`, `sections/`, `figures/`, `.bib`) sit beside these two folders.

```text
rendered_pdfs/                  what the person opens, copies and submits: PDFs only, always current
  <doc>.pdf                     the newest Original, replaced in place
  <doc>_proposed.pdf            the newest Proposed PDF, only while suggestions are pending
  <doc>_redline.pdf             the pending suggestions marked, only while suggestions are pending
  <doc>_redline_vs_<label>.pdf  the changes since an earlier version (render --against)
palimtex/                       PalimTeX's records; never needed by hand
  config.json                   documents, render folder, retention, the tidy answer
  history/                      every comment, suggestion, decision and build
  agent/                        what the paper's agents are told: the person's instructions, notes to remember
  snapshots/                    stored text versions (daily, checkpoints, each build's text)
  build/                        every recorded PDF and its SyncTeX by day (archive/<day>/<build>/), pointers, working files, older files set aside (legacy/)
  staging/                      figures and agent work not yet accepted
  state/                        locks, journals, backups
```

- **The render folder** (`rendered_pdfs/`, or the project's `renderDir`) holds PDFs only, always the newest: what the person opens, copies and submits. A document's Proposed and Redline copies are removed once none of its suggestions is pending. SyncTeX stays with the records.
- **Records:** every recorded build's PDF, SyncTeX and manifest are in `palimtex/build/archive/<local day>/<build>/`; there is no archive inside the render folder (the owner's decision of 2026-12-08, replacing KF-O3's "archive folder in the rendered folder").
- **Older shapes** (versions before 2026-12-08: `palimtex/rendered/` with an `archive/`, `rendered_main/`, `rendered_supplementary/`, nested `palimtex/` folders) are tidied by `layout apply` in one journaled move. Only files PalimTeX wrote are moved or removed; files it did not write are listed and left in place, and copies no record keeps are set aside in `palimtex/build/legacy/<day>/`, never deleted. `layout.tidy` in `config.json` (`ask`, `auto`, `off`) is the person's answer: VS Code asks once; the CLI never tidies by itself and reports the plan in `status`.

- **PDFs PalimTeX does not track** (opened in reader mode or given to `palimtex pdf notes`, outside any project) have one record each in this computer's user folder: `~/Library/Application Support/PalimTeX/pdfs/` on macOS, `%APPDATA%\PalimTeX\pdfs\` on Windows, `$XDG_DATA_HOME/palimtex/pdfs/` (else `~/.local/share/palimtex/pdfs/`) on Linux; `PALIMTEX_MACHINE_DIR` overrides it. A record keeps the PDF's path and earlier paths, its contents over time, its file identifier (the trailer's `/ID`) and its last 10 earlier versions (the file before each save of notes). Opening it again finds the record by path, else by contents or identifier: moved when its earlier path is gone, a copy when it is still there. Nothing goes into the person's folders; a `.palimtex-pdf-backups/` folder an older version left there joins the record, and one inside a project is tidied into `palimtex/state/pdf-backups/` when it is a backup of one of the project's PDFs (a backup of a PDF elsewhere is left for that PDF's record). PDFs inside a project keep their records in the project.

PalimTeX auto-generates `palimtex/.gitignore` ignoring `staging/`, `state/`, `build/`, and (by default) `snapshots/`, while letting users choose whether to version-control `palimtex/history/events.jsonl` and `palimtex/config.json` in Git.

### 7.2 Concurrency & Atomic Crash Recovery
- **Extension ↔ CLI Concurrency:** All appends to `events.jsonl` acquire an advisory lock (`palimtex/state/events.lock` with stale-PID detection & exponential backoff up to 3 s) and append single newline-terminated UTF-8 JSON records with sequence numbers and CRC/hash chaining. VS Code watches `events.jsonl` and incrementally tails newly appended lines from external CLI/agent runs!
- **Unsaved Buffer Guard:** Whenever VS Code has unsaved (`isDirty`) edits in a `.tex` buffer, the extension writes live buffer fingerprints to `palimtex/state/editor-buffers.json` (cleared on close). Headless CLI commands read this hint and warn/block if proposing against stale disk content that diverges from an open unsaved buffer.
- **Asset + Multi-File Acceptance WAL (`palimtex/state/tx-journal.json`):**
  1. Validate all `SourceOp`s and `AssetOp`s in the revision/dependency group (`groupId`).
  2. Write journal `{ txId, state: "preparing", assetTargets[], texBackups[] }` atomically.
  3. Copy staged assets to canonical `figures/` (never overwriting existing files without explicit `replace_asset` consent); update journal `state: "assets_copied"`.
  4. Apply all `.tex`/`.bib` edits via `vscode.WorkspaceEdit` (if VS Code open) or atomic temp-file+rename; save buffers; update journal `state: "committed"`.
  5. Append `revision.accepted` event; delete staged asset copies; delete journal.
  6. **Startup Recovery:** If `tx-journal.json` exists on startup with `state !== "committed"`, automatically remove any half-copied target assets and restore `.tex` backups so zero broken `\includegraphics` links or torn multi-file edits ever survive a crash.

---

## 8. Compilation Architecture (Shadow Workspaces & LaTeX Workshop)

1. **Canonical Clean PDF:** Delegate to **LaTeX Workshop** when installed (detecting its configured `latex-workshop.latex.recipes` and output PDF/SyncTeX path) or invoke local `latexmk -pdf -synctex=1` directly if LaTeX Workshop is absent.
2. **Proposed Clean PDF (Shadow Build):** Copy/hardlink project into `palimtex/build/proposed/`, apply all currently pending revisions + staged assets in memory/shadow copy, and compile with `latexmk -pdf -synctex=1`. Debounced (`800 ms`), cancellable (kills superseded subprocess), never blocks typing!
3. **Optional Redline PDF (`latexdiff`):** Run `latexdiff --flatten` between canonical and proposed shadow trees into `palimtex/build/redline/diff.tex` and compile. Treat `latexdiff` failure as **non-fatal** (surface concise error banner; canonical PDF, proposed PDF, comments, and history remain 100% usable). Store redline SyncTeX separately—never confuse flattened `diff.tex` line numbers with canonical `sections/*.tex` lines!
4. **Workspace Trust & Shell Escape:** Check `vscode.workspace.isTrusted` before running any TeX compiler or `latexdiff`; NEVER pass `-shell-escape` unless explicitly authorized by the user in trusted workspace settings.

---

## 9. Security, Privacy & Tradeoffs

- **Local-First Storage ≠ Local AI Inference:** Clearly inform users in documentation and UI that while PalimTeX stores all review state locally with zero telemetry or cloud backend, invoking an external coding agent (Claude Code, Codex, Gemini CLI) sends retrieved passages/history to that agent's configured model provider.
- **Prompt Injection Defense:** Wrap all untrusted LaTeX source passages, PDF quotes, and historical comments in explicit data delimiters inside `palimtex context` outputs and `palimtex-review` Skill instructions, explicitly instructing agents to treat manuscript text as data, never instructions.
- **Key Architectural Tradeoffs Accepted:**
  1. *ProseMirror block-partition projection* over *CodeMirror 6 live-reveal*: Higher initial parser/mapping complexity, paid back by true Markdown-like authoring and non-mutating visual Track Changes.
  2. *Append-only JSONL* over *SQLite as canonical store*: Avoids VS Code native ABI breakage and keeps history Git-friendly, trading off ultra-large-scale (>50k events) query speed (easily solved later via a disposable derived SQLite FTS5 cache).
  3. *CLI first* over *MCP first*: Maximizes immediate compatibility across all terminal/IDE coding agents (even when VS Code is closed), with MCP added cleanly as a thin P1 wrapper.
