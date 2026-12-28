# PalimTeX System Architecture & Design

> **Version:** 0.1.1 (aligned with `app-v0.1.1` — Living Architecture Doc for Desktop App, VS Code Extension, CLI & Skill)  
> **Date:** 2026-12-20  
> **Guiding Philosophy:** *Two native document surfaces. One manuscript. One review engine. One persistent editorial history.*

---

## 1. System Overview

PalimTeX consists of a **Desktop App** (`packages/app/`, Electron, Mac preview `app-v0.1.1`), a **VS Code Extension** (`packages/extension/`), and an independently installable **Companion Agent Skill (`palimtex-review`)**—all operating over **one shared deterministic TypeScript Review Core** (`@palimtex/core`) and **one local programmatic protocol (`palimtex` CLI)**. The desktop app runs the unchanged extension bundle on its own VS Code API layer and adds a paper-first workbench plus a built-in Pi agent talking over the bundled CLI.

```mermaid
flowchart TB
    subgraph Surfaces["User-Facing Surfaces (Desktop App & VS Code Extension)"]
        APP["Desktop App Workbench\n(packages/app: Electron + VS Code API Layer)"]
        DV["Document View Webview\n(ProseMirror + KaTeX + Redlines)"]
        PV["PDF View Webview\n(PDF.js + Text/Region Selection + Marks)"]
        SB["Unified Review Sidebar\n(Comments, Batches, Threads, History)"]
        SE["Source Editor\n(CodeMirror 6 in App / VS Code Native)"]
    end

    subgraph Agents["Interchangeable Agents (Built-in Pi or External)"]
        PI["Built-in Agent (Desktop App)\n(Pi 1.10.0 + PalimTeX Tools)"]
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
    APP --> DV
    APP --> PV
    APP --> SB
    APP --> SE
    PI --> CLI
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
| **Desktop App** | `packages/app` | Electron shell (Mac first, Windows-ready) running the unchanged extension bundle on its own VS Code API layer (`src/host/vscode`), paper-first workbench (`Paper`/`Files` left panel, `Document`/`PDF`/`Source` middle view, `Review`/`Agent`/`Threads`/`History`/`Terminal`/`Output` right panel), CodeMirror 6 source editor & formatted Markdown notes, bundled `palimtex` CLI, and built-in Pi agent (`src/agent`) with system-encrypted sign-ins/keys. | Independent review engine or duplicating extension webviews. |
| **Local CLI** | `packages/cli` | Thin command parser exposing `@palimtex/core` as machine-readable JSON (`init`, `status`, `round`, `comments`, `requests`, `todos`, `revisions`, `batch`, `session`, `history`, `context`, `verify`, `roots`, `bib`, `recover`, `render`, `export`, `versions`, `checkpoint`, `pdf`, `layout`, `consolidate`). Bundled inside `PalimTeX.app` and installable standalone via npm. | Separate validation, storage, or acceptance logic; **never exposes unguarded auto-accept to agents**. |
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
  - **Following the text (KF D120):** acceptance carries every open comment on the files it changes through its edits (`carryAnchor`) in the same transaction; checking the files finds moved words again (`followAnchor`). Both are recorded as `comment.reanchored` with `carried: true`, which does not count as someone touching the comment. Resolved comments are placed when shown (`placeComments`), not recorded.
  - **Only their place changed (KF D176):** where words were typed above them, a check of the files writes one `revision.moved` entry for all such suggestions and one `comment.moved` for all such comments (`core/src/events/moved.ts`), with their IDs, where each is now and a short code of the words it is on, in place of a whole `revision.rebased` or `comment.reanchored` for each. What is read from them is the same. A mark whose words or the text around them changed, or stand twice in the file, is written whole: versions before 0.2 leave the short entries out and look for the words from the last whole one. An accept writes whole ones.

- **Source Operation (`SourceOp`):**
  - `{ opId, relPath, baseSha256, from, to, expectedOriginal, replacement, contextPrefix, contextSuffix, kind: "insert" | "delete" | "replace" | "paragraph_split" | "paragraph_merge" | "format" | "figure_insert" }`.
  - Validation fails closed if `liveText.slice(from, to) !== expectedOriginal` (triggering deterministic rebase or `conflicting` state).

- **Asset Operation (`AssetOp`):**
  - `{ assetOpId, kind: "import_new" | "reference_existing" | "replace_asset", stagedRelPath?, targetRelPath, sha256, bytes, replacesSha256? }`.
  - `replacesSha256` (`replace_asset`) is the file it was made to replace: accepting refuses when the paper has another one now, unless told to go on, and then keeps that one as an earlier version. Suggestions from before it was recorded have none: the file is kept in any case.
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
All commands emit JSON by default (`{ schemaVersion: 2, ok: true|false, data?, error? }`; `--json` is accepted anywhere and ignored, `--pretty` indents output), with deterministic exit codes (`0` success, `2` validation/stale-conflict error, `3` lock/concurrency error, `4` project not found), `localDates` alongside UTC timestamps, and project-root auto-discovery (`palimtex/config.json`). Schema-1 event history remains readable for backward compatibility.

- `palimtex init` / `status` / `recover` / `layout [check|apply]` / `consolidate` — project setup, state summary (including `activeRounds`, `revisionWarnings`, `layout`), crash recovery, and folder tidying.
- `palimtex agent-decisions [allowed|off]` — whether agents may decide here on a person's instruction, and why not; choosing it is a person's (`--human-confirm`).
- `palimtex round start|complete|list` — review rounds.
- `palimtex comments list [--brief]|get|thread|add|reply|anchor|resolve|reopen` & `palimtex todos list [--open|--done] [--brief] [--pdf]` — anchored comments, threads, candidate re-anchoring, and read-only to-do listing.
- `palimtex requests list [--open]|show|checked|done` — **Send to Agent** requests (`SEND-001`), including `changesToCheck` for the person's own edits.
- `palimtex revisions list|show|validate|propose [--dry-run [--compile] [--render]] [--replaces]|accept|reject|close|restore` & `palimtex batch list|show|accept` — structured proposals, dry-run checks/renders, decisions, and `restore` (revert / bring back).
- `palimtex session start|status|capture|discard` — isolated staging workspaces for broader agent edits.
- `palimtex history search|get` & `palimtex context --comment|--round|--file` — editorial memory and progressive untrusted-data-delimited context bundles.
- `palimtex verify [--round|--batch] [--compile] [--engine] [--include-info]` — deterministic checks and optional scratch compilation.
- `palimtex roots list|set|history|engine` & `palimtex bib connect` — multi-document roots, PDF history mode, engine override, and bibliography connection.
- `palimtex render [--mode original|proposed|redline] [--from-version] [--against] [--batch|--revisions] [--out]` / `versions list` / `checkpoint add|list|rename|keep|delete|configure` / `export --profile [--check] [--redline-against]` — builds, daily text versions, checkpoints, Redlines against earlier versions (including `git:<ref>`), and venue submission copies.
- `palimtex pdf notes|import-annotations|history|info|context|pin|unpin|archive status|configure|cleanup|held|put-back|empty` — native PDF notes (including reader mode outside projects with machine-level records), external annotation import, and archive management.
- **Explicit Agent Boundary:** `--human-confirm` is for the person only; agents must never pass it. An agent may accept, reject, or close only on the person's explicit quoted instruction (`--actor-kind agent --author <agent> --on-behalf-of <person> --instruction "<their words>"`), refused if either field is missing or if `review.delegatedDecisions` is `"off"` in `palimtex/config.json`, or cannot be told: in a paper with a history, a file that cannot be read, is damaged or gone, says it in a form PalimTeX does not know (another name inside `review`, or the name outside it), or says nothing where it said `"off"` before (noted in `palimtex/state/agents-may-not-decide`). Another setting PalimTeX does not know that says "off" (a newer version's, say) leaves it in doubt only while the rule is not set. Settings made again after they were lost say `"off"`, and so do those of a paper an inner folder was merged into whose settings did not tell; the note says which; a person chooses Allowed or Off under Agents’ Decisions in Settings. Off removes nothing from the file; Allowed removes only the entries that may turn agents off in a form PalimTeX does not know, which the page names before. An agent puts a kept text back into its file (`palimtex kept-texts put-back`) on the same terms. The settings file is replaced in place and nothing in it says whether it is an older copy, so a person's choice (in Settings, or `palimtex agent-decisions allowed|off --human-confirm`) is also an entry of the history, `settings.agent_decisions_set`, with who chose it and when; what the settings of an older paper say already is written once, as found and nobody's choice. The stricter of the two holds: with Off chosen last, a file that says Allowed or nothing lets no agent decide, and with Allowed chosen last a file that says Off is Off; Settings then says what differs and offers both. Of several computers' files the last choice is the same whatever order they are read in and whatever their clocks say: Off holds until a person allows agents who had read that very entry (`seen`), and Allowed holds only while no part of the history is known to be missing that they did not know to be. Each computer remembers the last choice in any history it reads, for whatever it reads it, outside the paper too, so an older copy of the whole folder does not allow agents either. A decision goes by the settings and the history as they are read then; only a page that shows the rule may go by a reading that is kept. Versions that do not know the entry pass over it. Only people resolve or reopen comments and to-dos.

---

## 7. Persistence, Concurrency & Crash Recovery

### 7.1 Project-Local Directory Layout

One shape for every project, defined once in `packages/core/src/project/layout.ts` (`PROJECT_LAYOUT`). `palimtex init` creates it, `palimtex layout` prints it, and `palimtex layout check` / `layout apply` (Tidy Project Folders in VS Code) bring an older folder into it. The tree below is `formatProjectLayout()` (a test keeps them equal); the person's own files (`main.tex`, `sections/`, `figures/`, `.bib`) sit beside these folders. `bib_pdfs/` is there only when somebody made it.

```text
rendered_pdfs/                  what the person opens, copies and submits: PDFs only, always current
  <doc>.pdf                     the newest Original, replaced in place
  <doc>_proposed.pdf            the newest Proposed PDF, only while suggestions are pending
  <doc>_redline.pdf             the pending suggestions marked, only while suggestions are pending
  <doc>_redline_vs_<label>.pdf  the changes since an earlier version (render --against)
bib_pdfs/                       the cited papers' PDFs and nothing else, when the person keeps them with the paper
palimtex/                       PalimTeX's records; never needed by hand
  config.json                   documents, render folder, retention, the tidy answer
  history/                      every comment, suggestion, decision and build
  attachments/                  the pictures in comments and replies, each once; never part of the paper
  agent/                        what the paper's agents are told: the person's instructions, notes to remember
  merged-folders/               PalimTeX folders from further down that were merged into this one, as they were
  snapshots/                    stored text versions (daily, checkpoints, each build's text)
  held/                         what a cleanup removed, for about a month, then deleted for good
  build/                        every recorded PDF and its SyncTeX by day (archive/<day>/<build>/), pointers, working files, older files set aside (legacy/)
  staging/                      figures and agent work not yet accepted
  state/                        locks, journals, backups
```

- **The render folder** (`rendered_pdfs/`, or the project's `renderDir`) holds PDFs only, always the newest: what the person opens, copies and submits. A document's Proposed and Redline copies are removed once none of its suggestions is pending. SyncTeX stays with the records.
- **Records:** every recorded build's PDF, SyncTeX and manifest are in `palimtex/build/archive/<local day>/<build>/`; there is no archive inside the render folder (the owner's decision of 2026-12-08, replacing KF-O3's "archive folder in the rendered folder").
- **Older shapes** (versions before 2026-12-08: `palimtex/rendered/` with an `archive/`, `rendered_main/`, `rendered_supplementary/`, nested `palimtex/` folders) are tidied by `layout apply` in one journaled move. Only files PalimTeX wrote are moved or removed; files it did not write are listed and left in place, and copies no record keeps are set aside in `palimtex/build/legacy/<day>/`, never deleted. When nobody was asked (`auto`), tidying leaves nested `palimtex/` folders alone. `layout.tidy` in `config.json` (`ask`, `auto`, `off`) is the person's answer: VS Code and the desktop app ask once; the CLI never tidies by itself and reports the plan in `status`. What the last tidying did, noted as it was done (`TidyReport`), is in `palimtex/state/last-tidying.json`, and a page shows it.

- **A `palimtex/` folder further down** in a project is merged into the project's own on the person's word (`palimtex consolidate`, Consolidate Now, or tidying they asked for; `packages/core/src/consolidate/`), and nothing is lost by it. Its history joins as one new file, `history/users/merged-<folder>-<hash>.jsonl`, each entry with who wrote it, when, and which entry of which folder it was (`origin`). A number the project uses already is replaced by a new one wherever it is named, also in citations and in the sentences PalimTeX writes itself (`mergedFrom` on each comment, suggestion, PDF … says what it was; the pairs are in the `project.consolidated` entry), and paths are the project's. Stored versions, PDFs, staged pictures and open sessions are copied and compared. That history file is the one step that merges: until it is there everything copied is taken away again when something fails; from then on an interrupted merge is finished by merging again. Then everything is read back from the project's folder, and only when it is all there is the old folder moved, whole, to `palimtex/merged-folders/<folder>-<day>/`. It is never deleted. When anything cannot be read or opened, or would not be the same afterwards, nothing is merged and the person is told why; what was damaged before comes over as it is, and is said. A copy of the project kept inside it (or of another inner folder), and a paper in a git repository of its own, stay as they are; when somebody went on in the copy, the notice at opening, `status` and `layout check` say how many entries were added there and how to read them. Settings of both folders: the one that keeps more, or allows less, holds.

- **PDFs of cited references** (`packages/core/src/references/`) are found in `bib_pdfs/` and in the folders a person shares between papers on this computer (Settings), and only read. `bib_pdfs/` is never a document of the paper and is left out of builds, staging copies and submission copies; when PalimTeX makes it, it gets a `.gitignore` of its own. Which reference has which PDF, what was read in each PDF, the person's answer about an unsure one and the shared folders are kept in this computer's user folder (`references/`), as a co-author has other folders. A place is behind one interface (`places.ts`: which references have a PDF there, and a PDF's text by page), so that a reference manager can be another.

- **Pictures in comments** (`packages/core/src/revisions/pictures.ts`) are files of `palimtex/attachments/`, named by their content (`<sha256>.png`, `.jpg`, `.gif` or `.webp`), so the same picture is there once. A comment, a reply or what is written with Send to Agent names its pictures by hash and kind (`pictures`, a field older versions ignore), never by a path. A picture is stored before the entry that names it, under the same lock. What it is told by its first bytes; SVG is not taken; each can have up to 4 MB and 50 million pixels (told by its header, before anything draws it; one that came with the folder and has more is named and not drawn), and an entry up to six. They travel with the history (git, a synced folder) and nothing removes them: a deleted comment is still in the history. A picture not sent yet is on this computer only, with the draft it is in. Those of a message typed in the desktop app's Agent tab are no part of this: like the message, they stay on this computer with its conversation (`packages/app/src/agent/message-pictures.ts`).

- **PDFs PalimTeX does not track** (opened in reader mode or given to `palimtex pdf notes`, outside any project) have one record each in this computer's user folder: `~/Library/Application Support/PalimTeX/pdfs/` on macOS, `%APPDATA%\PalimTeX\pdfs\` on Windows, `$XDG_DATA_HOME/palimtex/pdfs/` (else `~/.local/share/palimtex/pdfs/`) on Linux; `PALIMTEX_MACHINE_DIR` overrides it. A record keeps the PDF's path and earlier paths, its contents over time, its file identifier (the trailer's `/ID`) and its last 10 earlier versions (the file before each save of notes). Opening it again finds the record by path, else by contents or identifier: moved when its earlier path is gone, a copy when it is still there. Nothing goes into the person's folders; a `.palimtex-pdf-backups/` folder an older version left there joins the record, and one inside a project is tidied into `palimtex/state/pdf-backups/` when it is a backup of one of the project's PDFs (a backup of a PDF elsewhere is left for that PDF's record). PDFs inside a project keep their records in the project.

- **The rules for what to keep are in the history too** (`packages/core/src/events/keep-rules.ts`, KF D151): `palimtex/config.json` says what they are, each change is also an entry (`settings.keep_rules_set`), and each computer remembers the last one in its own folder. Settings that keep less than what was last set can be an older copy: cleanups then remove nothing until a person chooses.
- **What a cleanup removes is held** in `palimtex/held/`, for about a month (`packages/core/src/snapshots/held.ts` for the folder, `../pdf/give-back.ts` for the rule and the count). Each time things are set aside they go, whole and by renaming, into a folder of their own (`<UTC day>-<random>/`), at the path they had in the project, with a list written before the first of them is moved (`list.json`: what, where, how large, why, when, by whom). So a thing is found by where it lies, also when the list is lost. Before each cleanup, and when something is missing on opening, it is worked out what would be kept if everything held were still in place, by the cleanup's own rules, and all of that is put back: stored files, versions, days, PDFs, then the entry (`pdf.build_artifacts_restored`). Only a reason brings a thing back; a doubt (a record that cannot be read, rules that were lost) only keeps things from being deleted for good. What a person removed by name comes back when it is asked for. Each computer counts the 30 days for itself, in its user's folder (`held/<project>.json` beside the untracked PDFs), from when it first saw the things and a week at most for each look, so a wrong clock deletes nothing early. The folder has its own `.gitignore`: git does not carry it, a synced folder does. A person can empty it at once (Empty Now, `pdf archive empty`), or say to go by what is here when a part of the history is lost for good (`cleanup --as-it-is`); both are written down with their name in `palimtex/held/said/`.
- **Daily text versions** are kept for a number of days (365) before the last work on the paper: the latest version of any of its documents that is not dated later than now. A paper left alone loses none.

PalimTeX auto-generates `palimtex/.gitignore` ignoring `staging/`, `state/`, `build/`, and (by default) `snapshots/`, while letting users choose whether to version-control `palimtex/history/` and `palimtex/config.json` in Git.

### 7.2 Concurrency & Atomic Crash Recovery
- **Host ↔ CLI Concurrency:** All appends to the event logs acquire an advisory lock (`palimtex/state/events.lock`, waited for up to 3 s with exponential backoff; one left by a program of this computer that has ended is taken over at once, one another computer wrote or with nothing to read in it after 2 s: `packages/core/src/util/lock-file.ts`) and append single newline-terminated UTF-8 JSON records with sequence numbers and CRC/hash chaining. A log cut short in its last line is read without it; the next write first waits until the file has been left alone for 5 s, moves the cut file to `palimtex/state/unfinished-history/` and puts one with its whole lines in its place; that write's answer, `status` (`historyProblem`) and `verify` name the file until a person removes it, unless the history has all of it by then. A line further up that is no entry (cut, garbled, or an entry of 0.1 written onto one that had been cut short) stays in the file as it is, and every whole entry is read around it (`packages/core/src/events/damaged-lines.ts`): the computer whose file it is starts another one, `status`, `verify`, every answer of the CLI and a notice in VS Code and the app name the file and the line, a comment that others answered and that stood there is shown as one that cannot be read, and until the line is whole or a person says so, cleanups remove nothing, agents decide nothing, an accept that was cut off is not undone, the folder is not merged, and rendered copies that no suggestion seems to need stay (`hasOpenHole`, `packages/core/src/snapshots/held.ts`). Staged pictures stay as long as the line is damaged, whatever a person said, as they could not be put back (noted in `palimtex/state/pictures-left.json`). A person who allows agents meanwhile says in that entry where lines could not be read (`without`): that settles those lines and no others, and an Off that turns out to stand there holds. A line whose entries are in another copy of the same file is no loss (`lostLines`); only cleanups wait for it. A lock names its program, when that was started, when the lock was taken, and the computer: one whose program is gone is broken, as is one from before this computer was started. A computer has one code wherever others can read it, in locks, in the history and in the lists of what a cleanup removed (`computerName`, `packages/core/src/util/this-computer.ts`): the beginning of a hash of a number drawn at random, which stays in this computer's user folder (`computer-number`). VS Code and the desktop app watch the event logs and incrementally tail newly appended lines from external CLI/agent runs.
- **One history file for each computer:** a computer writes one file in a paper, `palimtex/history/users/w-<code>.jsonl`, for its people, its agents and PalimTeX itself (`packages/core/src/events/writer.ts`). So git has nothing to join in it by hand, and a synced folder makes no second copies of it. The code is four signs drawn at random; it stands in every number given there (`C-k7qm-012`), so two computers never give one number. A note, kept in this computer's user folder and in `palimtex/state/`, says where the computer left its file; a synced folder shares the second one, so the paper's folder stands in it as a hash, not as its path. It goes on with it only from there: after a branch switch, in a copied or moved folder, with an older copy put back, or with its clock more than ten minutes behind, it starts another one, and its numbers go on. Each entry has a `step`, one more than the highest its writer had read, and says how far each other file had been read (`seen`), which also tells of a part that is missing. The first entry of a file says whose it is (`writer.started`). Files of versions before 0.2 (`events.jsonl` for all, or one for each person) are read beside these and never written to; a number that 0.1 gave twice is told apart when it is read (`twice.ts`).
- **Names are labels:** an entry keeps the name of its moment, and is read with the name its computer's person has in this paper now (`writer.named`, `packages/core/src/events/names.ts`). Whose something is, its file says, not its name. Nothing is written under a name that another computer has in the paper; while two have one name, because they took it before they saw each other, what is of either is read with its computer's code, `Ann (k7qm)`. The people and agents an entry names in itself, who wrote a part of a suggestion (`writtenBy`) and its note (`noteBy`), are kept in the same way: with their computer's code and the name alone, never `Ann (k7qm)`, and read with the name of now. So two co-authors' agents of one name are two (`isSameWriter`, `packages/core/src/revisions/writers.ts`). The files of versions before 0.2 do not say whose they are. So each computer remembers what its person was called then (the older setting in its own settings, never in a folder's, or the user's name on the computer; `names-before-0.2.json` in its folder), and its first entry in such a paper records which of those names there are its own (`earlier` in `writer.named`). Until it has written there, that computer alone reads them so (`readEvents`); a name that two computers claim is nobody's. The user's name alone does not say that a computer ever had 0.1, so it claims nothing that another one has recorded, and nothing that 0.2 wrote in a folder merged since (`origin.eventId` says by which version an entry was first written).
- **What people read, and what agents use:** on screen a comment or suggestion is called by who made it and its number, `Ann · 12`, and a PDF, round or request by a word and its number, `PDF 42`. One function works that out for a whole paper (`ShownNames`, `packages/core/src/revisions/shown.ts`), no two things read the same (`PDF 1 (Ann)` where another computer has a PDF 1 too), and the hosts send the words to their pages with each message. The whole number is what is stored, what the command line prints (with `shown` beside it), and what a click on the name copies. The command line also takes the name where one thing has it, and says which it took. The person's name is set on this computer for every paper, or for one where another computer has it (`packages/core/src/events/naming.ts`); before the first entry under a taken name they are asked for another one, and two computers found with one name are told.
- **Order of several history files:** each file keeps its own order; a time that does not fit the times around it in its file (a wrong clock) counts as its neighbour's; entries with a step are in the order of their steps, whatever the clocks said; the older files are joined to them by time, and an entry waits until what it is about has been made (`packages/core/src/events/order.ts`). What a merge of an inner `palimtex/` folder found written is no later than the merge: nobody writes on in those files, so nothing later in them could show that a clock was ahead. With every clock right this is the order by time.
- **Unsaved Buffer Guard:** Whenever VS Code has unsaved (`isDirty`) edits in a `.tex` buffer, the extension writes live buffer fingerprints to `palimtex/state/editor-buffers.json` (cleared on close). Only the desktop app signs that note, and it stops counting once the app has ended; VS Code keeps unsaved text when it is quit, so its note always counts. Headless CLI commands read this hint and warn/block if proposing against stale disk content that diverges from an open unsaved buffer.
- **Asset + Multi-File Acceptance WAL (`palimtex/state/tx-journal.json`):**
  1. Validate all `SourceOp`s and `AssetOp`s in the revision/dependency group (`groupId`).
  2. Take the accept's lock (`accept.lock`, shared with `recover`) and every lock its history entry needs, then copy each file it changes to `palimtex/state/tx-backups/<txId>/`, then write journal `{ txId, state: "preparing", revisionIds[], sourceTargets[], assetTargets[], startedAt, historyEnd, pid }` atomically; a target has the hashes of the file before and after, `historyEnd` the hash of the history's last entry.
  3. Copy staged assets to canonical `figures/` (never overwriting existing files without explicit `replace_asset` consent); update journal `state: "assets_copied"`.
  4. Apply all `.tex`/`.bib` edits via `vscode.WorkspaceEdit` (if VS Code open) or atomic temp-file+rename; save buffers; update journal `state: "committed"`.
  5. Append `revision.accepted` event; delete staged asset copies; delete journal.
     Each file is compared with what the accept was planned on right before it is replaced. When one was changed meanwhile, or cannot be written, the accept puts back what it had changed (through the same code as 6) and says which file it was.
  6. **Recovery (`palimtex recover`, only when a person or agent runs it; accepting is refused until then):** An accept that stopped half way is undone: half-copied assets go and the files from before it come back, so no broken `\includegraphics` link or torn multi-file edit survives a crash. `palimtex/state/` can be older than the paper (put back by a sync or a backup) or another paper's, so files change only when the history holds `historyEnd`, no file of the history holds one of the accept's suggestions as accepted, this accept was not undone before, nothing else was accepted on its files since, and each file is, by its hash, as before or as after the accept. As the whole `palimtex/` folder can be the older copy, that is not enough: the computer also notes in PalimTeX's own folder, outside the paper, which accepts it began there, how each ended, how far the history was, and the very file it wrote each time (its number, size and time). A file is put back only where that note says that this accept was cut off here, the history has nothing less than it had, and the file is still the one the accept wrote, not the same words written again. Otherwise no file of the paper changes; where nobody can tell (another computer, a sandbox, a record by 0.1), the text from before the accept and the text now are kept as kept texts, so the person can still go either way. How far an undo has got is written into the journal after each file, so one that was stopped goes on where it was and leaves alone what is written into a file that is back already. Each file is copied as it was just before. After an undo the suggestions on those files wait again as when the accept began. In every case the journal and copies move to `palimtex/state/unused-accept-records/<when>-<why>/` and are kept.

---

## 8. Compilation Architecture (Shadow Workspaces & LaTeX Workshop)

1. **One Engine Resolver:** Every build (Original, Proposed, Redline, `verify --compile`, dry-run render, Export Submission Copy) resolves its engine once (`--engine` / `palimtex.engine`, `config.json` per document, `% !TEX program`, `latexmkrc`, preamble packages such as `fontspec`, VS Code's LaTeX Workshop recipe when present, else `pdflatex`). A `pdflatex` build stopped by a package requiring XeTeX/LuaTeX is retried once with `xelatex`.
2. **Per-Build Scratch Folders & Archive:** Every build compiles in a temporary scratch folder (`palimtex/build/work/<job>` locally; system temp for cloud-synced projects) removed afterwards. Recorded builds keep their PDF, SyncTeX, and manifest in `palimtex/build/archive/<local day>/<build>/`, and `rendered_pdfs/` holds only each document's newest copies (`<doc>.pdf`, plus `<doc>_proposed.pdf` and `<doc>_redline.pdf` while pending).
3. **Proposed & Redline Builds on Demand:** Typing or commenting never triggers a build (`palimtex.autoRefreshProposedPdf` defaults to `false`). When an agent's suggestions land, PDF View opens/reuses the matching Proposed PDF with change marks (`palimtex.showAgentChanges`, default `open`). Redline builds run `latexdiff --flatten` (with draft BibTeX passes so added/removed references are marked) and treat `latexdiff` failures as **non-fatal**.
4. **Workspace Trust & Shell Escape:** Check `vscode.workspace.isTrusted` before running any TeX compiler or `latexdiff`; NEVER pass `-shell-escape` unless explicitly authorized by the user in trusted workspace settings.

---

## 9. Security, Privacy & Tradeoffs

- **Local-First Storage ≠ Local AI Inference:** Clearly inform users in documentation and UI that while PalimTeX stores all review state locally with zero telemetry or cloud backend, using the desktop app's built-in agent (sign-ins/API keys kept encrypted by the OS via Electron `safeStorage`, e.g., macOS Keychain) or invoking an external coding agent (Claude Code, Codex, Gemini CLI) sends retrieved passages/history to the chosen model provider.
- **Prompt Injection Defense:** Wrap all untrusted LaTeX source passages, PDF quotes, and historical comments in explicit data delimiters inside `palimtex context` outputs and `palimtex-review` Skill instructions, explicitly instructing agents to treat manuscript text as data, never instructions.
- **Key Architectural Tradeoffs Accepted:**
  1. *ProseMirror block-partition projection* over *CodeMirror 6 live-reveal*: Higher initial parser/mapping complexity, paid back by true Markdown-like authoring and non-mutating visual Track Changes.
  2. *Append-only JSONL* over *SQLite as canonical store*: Avoids VS Code native ABI breakage and keeps history Git-friendly, trading off ultra-large-scale (>50k events) query speed (easily solved later via a disposable derived SQLite FTS5 cache).
  3. *CLI first* over *MCP first*: Maximizes immediate compatibility across all terminal/IDE coding agents (even when VS Code is closed), with MCP added cleanly as a thin P1 wrapper.
