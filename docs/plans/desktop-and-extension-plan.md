# PalimTeX: Standalone Desktop Application, VS Code Extension, and Shared Core Architecture Plan

**Status:** Historical Proposal (2026-11-29) — superseded as an implementation plan by [desktop-app-plan.md](desktop-app-plan.md). `@palimtex/webview-pdf` is implemented, and the desktop app shipped as an Electron app running the unchanged extension on a VS Code API layer (Mac preview `app-v0.1.1` published on GitHub Releases). Kept below for historical context.  
**Target Scope:** Multi-distribution evolution into **PalimTeX Desktop**, **PalimTeX Extension** (VS Code & Open VSX-compatible IDEs), and **PalimTeX CLI + Companion Skill**  
**Primary Architectural Principle:** *One implementation, multiple application hosts, progressively loaded capabilities.*

---

## 1. Executive Summary & Guiding Principles

PalimTeX already maintains strict separation between its pure TypeScript manuscript engine (`@palimtex/core`), visual Document View (`@palimtex/webview-doc`), headless CLI (`@palimtex/cli`), and VS Code Extension Host (`@palimtex/extension`) `[Verified Repo Fact]`. Out of all TypeScript source files across the entire monorepo (`27,378` lines across `packages/`, `skills/`, and `docs/`), **only one file (`packages/extension/src/extension.ts`) imports `vscode`** `[Verified Repo Fact]`.

This existing discipline enables a low-risk evolution without rewriting any editor or review engine:

- **Unified Implementation Strategy (Strategy C — Shared UI + Shared `@palimtex/host-services` + Thin Host Shells):** Extract `HostTransport` and host-agnostic services (`outline`, `event-watcher`, `workspace-bridge`, `figure-bridge`, `buffer-sync`, `dictation`) out of `packages/extension/src/`, replace direct `acquireVsCodeApi()` calls in `packages/webview-doc/src/webview.ts` with a transport abstraction, and introduce a CSS token bridge (`--palimtex-*`) paired with `--vscode-*` fallbacks `[Recommendation]`.
- **Shared PDF Surface Built Once:** `packages/webview-pdf` does not yet exist (`docs/plans/mvp-plan.md` M3 tasks `T3.2–T3.6` are pending; `Render PDF` in `extension.ts:247` currently delegates to `vscode.open`) `[Verified Repo Fact]`. Implementing `@palimtex/webview-pdf` on top of `HostTransport` simultaneously completes Extension `T3.2–T3.6` and powers PalimTeX Desktop's Mode 1 PDF Reader from a single codebase `[Recommendation]`.
- **Desktop Host Selection (Experiment-Gated):** Select **Tauri v2 + On-Demand Node.js Sidecar** as the **Primary Desktop Candidate**, contingent on passing OS webview and sidecar gates (`Experiments D1–D4`) before irreversible shell work `[Recommendation]`. Keep **Minimal Electron** as the **Zero-Throwaway Fallback Candidate**—all shared packages (`@palimtex/core`, `@palimtex/host-services`, `@palimtex/webview-doc`, `@palimtex/webview-pdf`) run unmodified in either host `[Recommendation]`. Reject a **Code - OSS / VSCodium fork** due to IDE visual weight, multi-process resource overhead for ordinary PDF reading, and upstream merge maintenance `[Recommendation]`.
- **Three-Tier Progressive Loading:** Opening an ordinary PDF in PalimTeX Desktop initializes only the lightweight desktop shell, PDF rendering/navigation, and local annotation support—never starting ProseMirror, KaTeX, the LaTeX parser, a Node.js core runtime, `latexmk`, file watchers, or AI agents `[Recommendation]`.

---

## 2. Epistemic Labeling Legend & Evidence Discipline

Every architectural claim, measurement, and projection in this document uses an explicit epistemic label so future execution agents can distinguish measured repo facts from external constraints and open hypotheses:

- **`[Verified Repo Fact]`** — Directly observed in files or command outputs in this repository (`palimtex` `main` branch).
- **`[External Fact]`** — Documented behavior of external runtimes, frameworks, registries, or file format specifications (`Tauri v2`, `Electron`, `pdfjs-dist`, `pdf-lib`, `ISO 32000-1`, `VS Code Marketplace`, `Open VSX`, Apple/Windows signing toolchains).
- **`[Recommendation]`** — Proposed architectural decision derived from verified constraints and tradeoffs.
- **`[Estimate]`** — Engineering effort or size projection pending empirical benchmarking.
- **`[Experiment Required]`** — Unverified runtime hypothesis requiring a pass/fail measurement gate (`D1–D6`) before locking implementation choices.

No performance numbers are fabricated. Quantitative runtime baselines appear only where already measured in [docs/research/technical-feasibility.md](../research/technical-feasibility.md) or disk size commands run during this audit.

---

## 3. Repository Audit & Five-Tier Reuse Classification

### 3.1 Measured Inventory & Build Footprint

- **Repository size (`packages/`, `skills/`, `docs/`):** `27,378` total lines across TypeScript source, tests, skill definitions, evaluation harnesses, and documentation `[Verified Repo Fact]`:
  - `packages/core/src/`: 17 files, ~6,450 lines (`project/index.ts` 686, `events/index.ts` 997, `revisions/index.ts` 1027, `revisions/types.ts` 122, `anchors/index.ts` 283, `transactions/index.ts` 614, `sessions/index.ts` 644, `history/index.ts` 542, `verify/index.ts` 1102, `source/partition.ts` 501, `source/inline.ts` 364, `source/ops.ts` 236, `browser.ts` 26, utilities/index) `[Verified Repo Fact]`.
  - `packages/cli/src/index.ts`: 1,061 lines `[Verified Repo Fact]`.
  - `packages/webview-doc/src/`: 14 files, ~8,450 lines (`webview.ts` 2660, `track-changes.ts` 1081, `preview.ts` 917, `styles.css` 911, `projection.ts` 857, `popover.ts` 768, `structural-decorations.ts` 442, `editing.ts` 436, `schema.ts` 307, `suggesting.ts` 282, `protocol.ts` 192, `figures.ts` 138, `index.ts` 98) `[Verified Repo Fact]`.
  - `packages/extension/src/`: 7 files, `1,948` lines (`extension.ts` 1021, `figure-bridge.ts` 343, `workspace-bridge.ts` 178, `event-watcher.ts` 129, `outline.ts` 105, `buffer-sync.ts` 90, `dictation.ts` 82) `[Verified Repo Fact]`.
  - `skills/palimtex-review-skill/`: 15 files (`SKILL.md` 41 lines, 5 reference docs, `assets/AGENTS-template.md`, eval harness `evals.json` 286, `grade.mjs` 289, `trigger_queries.json` 102) `[Verified Repo Fact]`.
- **Current compiled artifact footprint (`du -sh` / `ls -lh`):** `[Verified Repo Fact]`
  - `packages/core/dist`: `596 KB`
  - `packages/cli/dist`: `72 KB`
  - `packages/webview-doc/dist`: `620 KB`
  - `packages/extension/dist`: `6.3 MB` total (`extension.cjs` `329 KB` + `830 KB` sourcemap, `extension.js` `39 KB`, `webview-doc.js` `1.2 MB` + `2.3 MB` sourcemap, `webview-doc.css` `1.4 MB` + `84 KB` sourcemap)
- **Empirical core baselines already measured in [docs/research/technical-feasibility.md](../research/technical-feasibility.md):** `[Verified Repo Fact]`
  - ProseMirror projection / parse pipeline: `1.042 ms` baseline paper parse; `12.747 ms` on `250 KB` source.
  - Event log replay (`projectState`): `2.283 ms` for `2,000` events.
  - Known compilation baseline gap: `fs.cpSync` self-copy issue previously noted in shadow compile design; addressed via isolated staging/temp directories.
- **Test baseline:** `18` test files, `100` passing Vitest tests (`8.57 s`) on `main` `[Verified Repo Fact]`.

### 3.2 Five-Tier Reuse Matrix

| Tier | Classification | Modules / Files | Reuse Strategy | Required Changes |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | **100% Host-Agnostic Pure Browser & Algorithmic Core** | `packages/core/src/browser.ts` (`source/*`, `stripComments`), `anchors/index.ts` (types & `createPdfOnlyAnchor`/`rebaseAnchor`), `revisions/types.ts`, `webview-doc/src/{schema,projection,preview,editing,suggesting,track-changes,popover,figures,structural-decorations,protocol}.ts` | Reuse verbatim across Desktop, Extension, and Browser/Tests `[Verified Repo Fact]` | Add optional PDF identity fields to anchor schema (`P1`/`P2`); zero VS Code/Node leakage |
| **Tier 2** | **100% Host-Agnostic Node.js Core & CLI** | `packages/core/src/{project,events,revisions,transactions,sessions,history,verify,util}/*`, `packages/cli/src/index.ts`, `skills/palimtex-review-skill/*` | Reuse verbatim in VS Code Extension Host, Desktop Node Worker/Sidecar, and CLI `[Verified Repo Fact]` | Fix wording at `SKILL.md:12`; add multi-host buffer identity awareness in `checkUnsavedBuffers` `[Recommendation]` |
| **Tier 3** | **Thin Webview Host-Bridge Shims** | `packages/webview-doc/src/{webview.ts,styles.css}`, `packages/extension/scripts/bundle.mjs` | Keep single UI implementation; swap only transport & CSS tokens `[Verified Repo Fact]` | Abstract `acquireVsCodeApi()` (`webview.ts:68, 1102`) behind `HostTransport`; add `--palimtex-*` theme layer; inline `.woff2` only in pure-web builds `[Recommendation]` |
| **Tier 4** | **Zero-VS Code Extension Backend Helpers** | `packages/extension/src/{buffer-sync.ts,event-watcher.ts,outline.ts,workspace-bridge.ts,figure-bridge.ts,dictation.ts}` | Extract verbatim into shared `@palimtex/host-services` package `[Verified Repo Fact]` | Parameterize actor string (`workspace-bridge.ts:155`) & Accessibility prompt (`dictation.ts:47`); key `buffer-sync.ts` per `(relPath, hostInstanceId, pid)` `[Recommendation]` |
| **Tier 5** | **Host-Specific Shell Adapters (Rewrite per Host)** | `packages/extension/src/extension.ts` (`1,021` lines), future Desktop Shell (`src-tauri` or `electron`), Extension vs Desktop packaging scripts | Keep `extension.ts` cleanly scoped to VS Code APIs; write thin Desktop adapter implementing the identical host contract `[Recommendation]` | Migrate pure logic out of `extension.ts` into `@palimtex/host-services`; leave VS Code panel, `WorkspaceEdit`, `TreeDataProvider`, and status commands in `packages/extension/` |

---

## 4. Complete Host-Coupling Vector Inventory

Detailed inspection of every file in `packages/` and `skills/` identified **18 discrete host-coupling vectors**. Every vector has a narrow, mechanical boundary `[Verified Repo Fact]`.

| # | Vector | Exact Location(s) | Current Host Binding | Target Abstraction |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `vscode` module import | `packages/extension/src/extension.ts:1` | Sole `import * as vscode from 'vscode'` in repo | Stays inside `packages/extension/` only |
| 2 | Author & setting resolution | `extension.ts:63-81`, `extension.ts:125-176` (`resolveAuthorName`, `resolveConfiguredHistoryMode`, `resolveConfiguredRenderOutputDir`, `chooseRenderOutputDir`) | `vscode.workspace.getConfiguration('palimtex')` & `showOpenDialog` | `HostConfigStore` (`settings.json` / Desktop prefs + Extension `WorkspaceConfiguration`) |
| 3 | Workspace / root resolution | `extension.ts:83-90` (`resolveProjectRootForUri`) | `vscode.workspace.getWorkspaceFolder` + `@palimtex/core` `findProjectRoot` | `@palimtex/host-services` calling `findProjectRoot` / standalone file fallback |
| 4 | Custom editor & webview hosting | `extension.ts:276-460` (`PalimtexDocumentEditorProvider`, `localResourceRoots`) | `vscode.window.registerCustomEditorProvider`, `WebviewPanel` | VS Code `CustomTextEditorProvider` vs Desktop window/tab router |
| 5 | Webview resource URI mapping | `extension.ts:344-405` (`buildLoadMessage`, `webview.asWebviewUri`) | `vscode-webview:` scheme | `HostTransport.resolveResourceUrl(absPath)` (VS Code `asWebviewUri` vs Desktop `asset://` / custom protocol) |
| 6 | Webview HTML shell & CSP | `extension.ts:407-429` (`buildHtml`, `webview.cspSource`, nonce) | VS Code inline CSP + script nonce | Shared HTML template helper parameterized by `cspSource` & bundle base URL |
| 7 | Dirty buffer synchronization | `extension.ts:466-498`, `extension.ts:921-935`, `buffer-sync.ts:1-90` | `vscode.workspace.onDidChangeTextDocument` + `EditorBufferRegistry` | `@palimtex/host-services` multi-host `EditorBufferRegistry` backed by FS/editor dirty hooks |
| 8 | Surgical edit & card writes | `extension.ts:513-525` (`edit.applyOps`), `extension.ts:743-762` (`figure.updateCard`) | `vscode.WorkspaceEdit.replace()` against live `TextDocument` | `TextBufferWriter` interface (`WorkspaceEdit` in VS Code; atomic disk + undo buffer in Desktop) |
| 9 | Post-accept save sync | `extension.ts:590-630` (`revision.accept`, `batch.accept`) | Re-reads or saves `TextDocument` on disk reconciliation | `@palimtex/core` `acceptRevisions` + `HostBufferAdapter.reloadOrSync(relPath)` |
| 10 | Raw source jump | `extension.ts:630-638` (`source.jumpToOffset`) | Opens `vscode.TextEditor` at `document.positionAt(offset)` | `HostNavigationAdapter.openSourceAtOffset` (VS Code editor vs Desktop lazy CodeMirror 6 drawer) |
| 11 | File pickers & external open | `extension.ts:137-176`, `extension.ts:247`, `extension.ts:669-701` | `showOpenDialog`, `vscode.commands.executeCommand('vscode.open', pdfUri)`, `vscode.env.openExternal` | `DialogService` & `HostShellService` (`dialog` / `shell.openExternal`) |
| 12 | Diagnostics, output & progress | `extension.ts:118-123` (`getOutputChannel`), `extension.ts:178-274` (`renderPdfForUri` + `withProgress` + `show*Message`) | `OutputChannel`, `withProgress`, toast APIs | `NotificationService` & `JobProgressReporter` |
| 13 | Command & keybinding registry | `extension.ts:938-987`, `packages/extension/package.json` | `vscode.commands.registerCommand`, `activeCustomEditorId == 'palimtex.documentView'` | Extension retains VS Code palette/keybindings; Desktop uses native app menu + webview keymap |
| 14 | Actor & OS hint strings | `workspace-bridge.ts:155`, `dictation.ts:47` | Hardcoded `'vscode-extension'` actor; `'...Accessibility for VS Code...'` | Parameterized `actorName` & `hostAppName` injected by caller |
| 15 | Concurrent buffer-map schema | `buffer-sync.ts:18-75` | `buffers: Record<relPath, Entry>` overwrites across processes | Key per `hostInstanceId` + PID/timestamp stale eviction (`P1`) |
| 16 | Webview RPC transport | `packages/webview-doc/src/webview.ts:68, 1102` (26 `postMessage` calls), `window.addEventListener('message')` (~line `2422`) | Direct `acquireVsCodeApi()` | Single `createHostTransport()` module supporting VS Code, Tauri, Electron, and test mock |
| 17 | Webview theme variables | `packages/webview-doc/src/styles.css` (e.g., lines `15-18`, `34-75`, `157-434`, `891-907`) | `--vscode-*` variables (all already include CSS fallbacks!) `[Verified Repo Fact]` | Map `--palimtex-*` semantic tokens defaulting to `var(--vscode-..., <fallback>)` in Extension and light/dark tokens in Desktop |
| 18 | CSS font inlining & Skill copy | `packages/extension/scripts/bundle.mjs` (`.woff2/.woff/.ttf: 'dataurl'` -> `1.4 MB` `webview-doc.css`); `skills/.../SKILL.md:12` | All 3 KaTeX font formats inlined; Skill mentions "VS Code Document View" | Inline `.woff2` only (`[Estimate]` drops CSS >60%); reword `SKILL.md:12` to "PalimTeX Document View" |

---

## 5. Target Multi-Distribution Architecture

The target system preserves a strict **one-way dependency DAG**: shells depend on shared UI/services, which depend on `@palimtex/core`, while CLI and Companion Agent Skills interact purely with project files, `events.lock`, and JSON envelopes `[Recommendation]`.

```mermaid
flowchart TB
    subgraph Surfaces["Shared Interactive UI Surfaces"]
        DOC["@palimtex/webview-doc (ProseMirror + KaTeX)"]
        PDF["@palimtex/webview-pdf (PDF.js + Annotations)"]
        REV["@palimtex/review-ui (Shared Sidebar / Cards)"]
    end

    subgraph Bridges["Host Transport & Shared Services"]
        TR["HostTransport (postMessage / IPC / Test Mock)"]
        HS["@palimtex/host-services (watcher, outline, buffer-sync, workspace/figure bridge)"]
        CORE_B["@palimtex/core/browser (lossless source/ + stripComments)"]
        CORE_N["@palimtex/core (Node.js events, anchors, revisions, verify, history)"]
    end

    subgraph Hosts["Thin Application Hosts & Agent Interface"]
        EXT["PalimTeX Extension (VS Code + Open VSX)"]
        DESK["PalimTeX Desktop (Tauri v2 + Lazy Sidecar / Fallback Electron)"]
        CLI["@palimtex/cli + palimtex-review Skill"]
    end

    DOC --> CORE_B
    DOC --> TR
    PDF --> TR
    REV --> TR

    EXT --> HS
    EXT --> CORE_N
    DESK --> HS
    DESK --> CORE_N
    CLI --> CORE_N

    HS --> CORE_N
    HS --> DOC
    HS --> PDF

    EXT -. hosts .-> DOC
    EXT -. hosts .-> PDF
    DESK -. hosts .-> DOC
    DESK -. hosts .-> PDF
```

---

## 6. Desktop Shell Architecture: Options & Decision Framework

### 6.1 Architectural Decomposition Options

| Approach | Summary | Verdict | Reason |
| :--- | :--- | :--- | :--- |
| **Strategy A: Split Codebases** | Separate standalone PDF/LaTeX desktop app codebase alongside VS Code extension | **Rejected** `[Recommendation]` | Violates single-implementation rule; doubles track-changes, parser, and anchor maintenance |
| **Strategy B: Electron Monolith Inside Repo** | Embed Electron inside extension package or ship single Node-bound runtime only | **Fallback Only** `[Recommendation]` | Larger base binary & memory even when user only opens an ordinary 2-page PDF |
| **Strategy C: Shared UI + `@palimtex/host-services` + Thin Shell** | One shared frontend + `HostTransport` + `@palimtex/host-services`, hosted by VS Code Extension OR Thin Desktop Shell | **Selected Architecture** `[Recommendation]` | Zero duplication of core/UI logic; isolates host runtime so Tauri vs Electron can be benchmark-switched without rewriting features |

### 6.2 Concrete Desktop Runtime Candidates

| Dimension | Option A: Code - OSS / VSCodium Fork | Option B: Minimal Electron Shell | Option C: Tauri v2 + Lazy Node Sidecar | Option D: Localhost Daemon + Browser UI |
| :--- | :--- | :--- | :--- | :--- |
| **Visual UX Fit** | Poor — looks & acts like an IDE | Strong — clean document-first macOS/Win/Linux app | Strong — native window, small footprint | Weak — browser tab lacks native menus, `open-file`, drag-drop OS shell feel |
| **Mode 1 Ordinary PDF Process Tree** | Heavy Electron + Extension Host + Workspace services | Chromium Main + Renderer + GPU (Node available in main/utility process) `[External Fact]` | Rust Core + OS WebView (`WKWebView`/`WebView2`/`WebKitGTK`); **Node sidecar stays unspawned (`0 MB`)** `[Recommendation]` | Node server + full desktop browser tab |
| **Unpacked / Installer Size** | Very large (`>300 MB`) `[Estimate]` | `~80–150+ MB` compressed installer (bundles Chromium + Node) `[External Fact]` | Pure Rust shell `~3–15 MB`; **with Node SEA sidecar (`~30–50+ MB`/arch): `~40–65 MB` total** `[External Fact]` / `[Estimate]` | Small CLI + user's browser |
| **WebView Rendering Consistency** | Uniform Chromium `[External Fact]` | Uniform Chromium across macOS/Win/Linux `[External Fact]` | 3 engines: `WKWebView` (macOS), `WebView2` (Win), `WebKitGTK` (Linux) `[External Fact]` | Depends on user's installed browser |
| **PDF.js `<canvas>` Memory Risk** | Low (Chromium memory controls) | Low | **Moderate-High on macOS `WKWebView` (`WebContent` jetsam/crash) & Linux `WebKitGTK`** `[External Fact]` / `[Experiment Required]` | Low-Moderate |
| **ProseMirror IME / Selection Fidelity** | High (Chromium) | High (Chromium) | **Needs Linux `WebKitGTK` + CJK `WKWebView` validation** `[Experiment Required]` | High |
| **Maintenance & Upstream Burden** | **Extreme** (monthly upstream merges & CVE churn) | Low-Moderate (`electron-builder`, Chromium upgrades) | Low-Moderate (Tauri Rust core + sidecar SEA packaging/codesigning) | Low, poor desktop UX |
| **Decision Role** | **Rejected** | **Pre-Planned Fallback** | **Primary Candidate (Gated by `D1–D4`)** | **Rejected as Primary** |

### 6.3 Critical Sidecar Nuance for Option C (Tauri v2)

Pure Rust Tauri apps are `3–15 MB` `[External Fact]`, **not** apps bundling `@palimtex/core` CLI binaries compiled via Node.js Single Executable Applications (SEA). A Node.js SEA embeds Node + V8 (`~30–50+ MB` per architecture before compression) `[External Fact]`. The real architectural payoff of **Tauri v2 + Lazy Sidecar** is therefore **Tiered Progressive Process Isolation** `[Recommendation]`:

1. **Mode 1 (Ordinary PDF Reader):** Rust handles file reads (chunked range/byte streaming to WebView), OS dialogs, local SQLite/JSON annotation storage, and optional `pdf-lib` fallback/export trigger. **The Node.js sidecar does not spawn at all** (`0` Node RSS overhead).
2. **Mode 2 (Standalone `.tex` Reader/Editor):** `@palimtex/core/browser` runs in-process inside the WebView (`projection`, `partition`, `inline`, `ops`) while Rust handles atomic disk save/watch. Node sidecar spawns **only** if project-wide history, verification, or revision transaction commits require `@palimtex/core` Node modules.
3. **Mode 3 (Full Manuscript Workspace):** Lazy-spawns persistent `@palimtex/core` JSON-RPC Node sidecar (one per active workspace or multiplexed by workspace path) + on-demand `latexmk` invocation.

If `Experiments D1–D4` show unacceptable `WKWebView` `WebContent` crashes on multi-hundred-page PDFs, `WebKitGTK` ProseMirror regressions, or macOS hardened-runtime SEA codesigning friction, switching the shell host to **Minimal Electron (`Option B`)** in `P0`/`P3` requires replacing only the thin shell adapter without altering `@palimtex/core`, `@palimtex/host-services`, `@palimtex/webview-doc`, or `@palimtex/webview-pdf` `[Recommendation]`.

---

## 7. Unified `HostTransport`, `@palimtex/host-services`, and Theme Bridge

### 7.1 Shared Host Services Package (`packages/host-services`)

Move the six `vscode`-free files currently residing in `packages/extension/src/` into `packages/host-services/src/` `[Recommendation]`:

1. `buffer-sync.ts` — generalized `EditorBufferRegistry` keyed per host instance (`hostId` + `pid`) instead of overwriting by `relPath` alone.
2. `event-watcher.ts` — `chokidar` / `fs.watch` abstraction observing `palimtex/state/events.jsonl` and debouncing reloads.
3. `outline.ts` — headless section/structure extractor from `@palimtex/core` AST.
4. `workspace-bridge.ts` — parameterized actor (`'vscode-extension' | 'palimtex-desktop'`) calling `@palimtex/core` `transact`, `proposeRevisions`, `acceptRevisions`, `rejectRevision`.
5. `figure-bridge.ts` — asset lookup, staging, size/caption resolution using `@palimtex/core/transactions`.
6. `dictation.ts` — OS dictation helper with host-supplied accessibility guidance copy instead of hardcoded `"VS Code"` text (`dictation.ts:47`).

### 7.2 Frontend `HostTransport` Interface (`packages/webview-shared` or `@palimtex/host-transport`)

Both `@palimtex/webview-doc` and `@palimtex/webview-pdf` communicate exclusively through one narrow typed interface `[Recommendation]`:

```ts
export type HostCapability =
  | 'pdf.render'
  | 'pdf.exportEmbedded'
  | 'tex.visualEdit'
  | 'tex.rawDrawer'
  | 'workspace.projectStore'
  | 'workspace.compilePdf'
  | 'workspace.agentBridge';

export interface HostMessageEnvelope<T = unknown> {
  type: string;
  requestId?: string;
  payload: T;
}

export interface HostTransport {
  readonly hostKind: 'vscode-extension' | 'desktop-tauri' | 'desktop-electron' | 'test-mock';
  postMessage<T = unknown>(message: HostMessageEnvelope<T>): void;
  request<TReq = unknown, TRes = unknown>(type: string, payload: TReq): Promise<TRes>;
  onMessage(handler: (message: HostMessageEnvelope) => void): () => void;
  resolveResourceUrl(absoluteOrRelativePath: string): Promise<string> | string;
  getState<T>(): T | undefined;
  setState<T>(state: T): void;
}
```

### 7.3 Host Shell Adapter Contract (`PalimtexHostAdapter`)

Implemented twice—once in `packages/extension/src/extension.ts` (`vscode`), once in `apps/desktop` (Tauri Rust/Sidecar or Electron Main) `[Recommendation]`:

- `config`: `getAuthorName()`, `getHistoryMode()`, `getRenderOutputDir()`, `getPreferences()`, `onDidChangeConfig()`.
- `dialogs`: `openFile(filters)`, `openDirectory()`, `saveFile(defaultName, filters)`, `confirm(message)`.
- `files`: `readFileBytes(path)` / chunked range read (for large PDFs), `writeFileAtomic(path, bytes)`, `openExternal(urlOrPath)`, `revealInFinderOrExplorer(path)`.
- `buffers`: `readLiveText(path)`, `applySourceOps(path, ops)`, `saveIfManagedDirty(path)`.
- `navigation`: `openRawSourceAtOffset(path, offset)` (VS Code editor vs Desktop collapsible CodeMirror 6 drawer).
- `notifications`: `showInfo/Warn/Error`, `withProgress(title, task)`, `appendLog(line)`.

### 7.4 CSS Theme Token Bridge

`packages/webview-doc/src/styles.css` already provides explicit fallback colors beside `--vscode-*` variables `[Verified Repo Fact]`. Refactor CSS declarations cleanly using a two-layer variable mapping `[Recommendation]`:

```css
:root {
  --palimtex-bg: var(--vscode-editor-background, var(--pt-bg, #ffffff));
  --palimtex-fg: var(--vscode-editor-foreground, var(--pt-fg, #1e1e1e));
  --palimtex-border: var(--vscode-panel-border, var(--pt-border, #d4d4d8));
  --palimtex-accent: var(--vscode-focusBorder, var(--pt-accent, #2563eb));
  /* Suggesting / track changes / card tokens inherit similarly */
}
```

- **In VS Code / Open VSX IDEs:** `--vscode-*` resolves live to the user's active IDE theme with zero visual regression.
- **In PalimTeX Desktop:** Desktop sets `--pt-*` across Light, Dark, and Warm Paper reading themes independently of any IDE theme.

---

## 8. PalimTeX Desktop Mode 1: Standalone PDF Reader

### 8.1 Scope & UX Goals

When a user opens an `.pdf` file without a `.tex` project, PalimTeX Desktop launches directly into a minimal, distraction-free reading surface competitive with lightweight everyday readers (Preview, Skim, SumatraPDF) `[Recommendation]`:

- **First-screen chrome:** Document canvas + collapsible minimal top/floating bar (Page `n / N`, zoom / fit-width / fit-page, continuous vs single-page scroll, text search, outline drawer toggle, highlight/comment tool toggle). No file explorer tree, revision diff sidebar, compile logs, or AI banners shown unless invoked `[Recommendation]`.
- **Capabilities supported natively inside `@palimtex/webview-pdf`:**
  - Streaming/byte-range `pdfjs-dist` loading so large PDFs open immediately without eagerly decoding every page canvas `[External Fact]` / `[Recommendation]`.
  - Text selection (`TextLayer`), find-in-document with match cycling & highlights, Outline/TOC (`pdfDocument.getOutline()`), local user Bookmarks, and named page/destination jumps.
  - Text highlights (preserving quad geometry across line wraps), sticky-note text annotations, rectangular region annotations, and multi-reply comment threads anchored via `pdf_only` anchors.

### 8.2 Document Identity, Fingerprinting & Hybrid Annotation Persistence

To uphold the invariant **"never silently mutate original files"** while still allowing cross-app exchange `[Recommendation]`:

1. **Multi-Signal PDF Document Identity:**
   - Primary exact match: `sha256` of raw PDF bytes (`fileSha256`) + PDF trailer `/ID` array (`[permanentId, modifyingId]` when present per `ISO 32000-1`) `[External Fact]` / `[Recommendation]`.
   - File re-save / path move resilience: Canonical normalized filename + file size + first-N-pages extracted text fingerprint (`SimHash` / normalized chunk hashes) + PDF page count & page MediaBox dimensions `[Recommendation]`. When a user opens a moved or slightly re-saved PDF whose `fileSha256` changed but whose trailer permanent `/ID` or text/page-geometry fingerprint matches a stored local annotation workspace, Desktop prompts cleanly to re-link or rebase annotations `[Recommendation]`.
2. **Non-Mutating Default Persistence (Hybrid Store):**
   - Creating a highlight, region box, or comment thread in Desktop **never modifies the original `.pdf` file on disk**.
   - **Standalone PDF Storage Location:** Defaults to an application-managed local store indexed by document fingerprint (e.g., OS app-data `~/Library/Application Support/PalimTeX/pdf-annotations/<docKey>/` or user-opt-in `.palimtex.json` portable sidecar alongside the PDF) `[Recommendation]`. Avoid littering user `~/Downloads` or `Desktop` folders with hidden dotfiles unless the user explicitly chooses "Save Portable Sidecar (`.palimtex-notes.json`)" or works inside a Git/PalimTeX workspace `[Recommendation]`.
   - **Manuscript Workspace Storage:** When a PDF corresponds to a PalimTeX manuscript build (`palimtex/config.json` present), PDF annotations flow directly into the project's canonical `palimtex/state/events.jsonl` as `pdf_region` (when SyncTeX maps to TeX) or `pdf_only` anchors `[Verified Repo Fact]` / `[Recommendation]`.
3. **Explicit Interoperability Operations (Import & Export via `pdf-lib` + XFDF):**
   - **On Open (Non-destructive Import):** `pdfjs-dist` (`page.getAnnotations()`) reads pre-existing embedded PDF `/Annots` (`/Highlight`, `/Underline`, `/StrikeOut`, `/Square`, `/FreeText`, `/Text`, `/Popup`) created by Preview, Adobe Acrobat, Zotero, or Chrome, surfacing them read-only or promoting them into editable PalimTeX comment threads with preserved `externalAnnotId` `[External Fact]` / `[Recommendation]`.
   - **Explicit "Export Annotated PDF..." / "Save Embedded Copy":** Uses `pdf-lib` (or Rust/JS hybrid writer) to write standard `ISO 32000-1` `/Annots` dictionaries (`/Highlight` with `/QuadPoints`, `/Square` `/Rect`, `/FreeText`, `/Text` + `/Popup` reply chains + `/AP` appearance streams where supported) into a **new file or explicit user-confirmed overwrite** `[External Fact]` / `[Recommendation]`.
   - **Portable XFDF Export/Import:** Support XFDF XML import/export for interoperability with Acrobat/Zotero/enterprise review tools `[Recommendation]`.

---

## 9. PalimTeX Desktop Mode 2: Standalone Native LaTeX Reader & Editor

### 9.1 Opening Files Outside VS Code or Managed Projects

Users must be able to open:
- A single standalone `.tex` file (with `\documentclass` + `\begin{document}`).
- An uncompiled `.tex` fragment / chapter (`\section{...}` included elsewhere, no preamble).
- A multi-file manuscript folder without an initialized `palimtex/` directory.

**Resolution Rules Outside VS Code `[Recommendation]`:**
1. Search upward via `findProjectRoot` (`packages/core/src/project/index.ts`) for `palimtex/config.json`; if absent, scan upward (bounded depth `<= 3`) for `\documentclass` via existing `discoverRootTex` or fall back to the opened file itself as single-file root `[Verified Repo Fact]` / `[Recommendation]`.
2. **Relative Assets (`\includegraphics`, `\bibliography`, `\input`):** Resolve relative to the discovered root `.tex` file's parent directory (or `\graphicspath` entries parsed safely within the root folder) and map through `HostTransport.resolveResourceUrl()` `[Recommendation]`.
3. **Zero-TeX Guarantee:** `@palimtex/webview-doc` renders sections, paragraphs, lists, tables, figures, inline/display KaTeX math, `\cite`, `\ref`/`\eqref`, captions, and Track Changes **purely in TypeScript + KaTeX (`@palimtex/core/browser`)** with zero dependency on `pdflatex`, `xelatex`, `latexmk`, VS Code, or any AI agent `[Verified Repo Fact]` / `[Recommendation]`. Missing TeX binaries only disable the "Compile PDF" action with a clear, non-blocking message.
4. **Ephemeral vs Project-Tracked Mode:** Opening a standalone `.tex` file works directly in **Direct Editing** or **Suggesting** mode backed by atomic OS file saves; creating persistent cross-session review rounds/history offers a lightweight opt-in ("Initialize `palimtex/` review history in this folder" vs storing local session notes in app-data) so casual readers never get surprise folders `[Recommendation]`.

### 9.2 Optional Lazy Raw LaTeX Drawer

Rather than embedding Monaco, LSP servers, or an IDE workspace in Desktop, implement an **optional collapsible Raw Source Drawer** powered by `@codemirror/state` + `@codemirror/view` + lightweight LaTeX syntax highlighting `[Recommendation]`:

- **Lazy-loaded only when the user clicks `"Edit in Source"`** on an unsupported construct card, equation block, table card, or toggles "Show Raw `.tex`". Zero bundle/parse cost until opened `[Recommendation]`.
- Shares the exact `applyOps` / `HostTransport` sync loop with `@palimtex/webview-doc` so edits in either pane update the same canonical document buffer cleanly `[Recommendation]`.

---

## 10. PalimTeX Desktop Mode 3: Full Manuscript Workspace

When opening a project containing `palimtex/config.json` (or converting an open manuscript folder into a tracked workspace), PalimTeX Desktop exposes the complete end-to-end PalimTeX review suite `[Verified Repo Fact]` / `[Recommendation]`:

- **Flexible Pane Layout:** Document View only, PDF View only, or synchronized Split View (`Document View | Compiled PDF | Unified Review Sidebar`).
- **SyncTeX Bidirectional Navigation (`T3.3`):** Clicking a paragraph/equation/figure in Document View highlights and scrolls the compiled PDF region via SyncTeX; clicking/selecting text in the compiled PDF jumps Document View and anchors annotations with dual `source_range` + `pdf_region` coordinates `[Verified Repo Fact]` / `[Recommendation]`.
- **Unified Track Changes & Managed Agent Workflow:**
  - Human manual edits in `Suggesting` mode and agent-generated proposals from `palimtex` CLI (`R001`, `C001`, `REV-001`, `BATCH-001`) render through the exact same Revision Card + diff + conflict/dependency grouping pipeline (`@palimtex/core/revisions`) `[Verified Repo Fact]`.
  - **Strict Human Gate Preserved:** Agents never directly overwrite canonical `.tex` or `.bib` files; all agent proposals stage through `proposeRevisions` / `captureSession` and require explicit human Accept / Reject (`acceptRevisions` + `withEventLock` + SHA-256 chain verification) `[Verified Repo Fact]`.
- **Full Manuscript Capabilities:** Review rounds (`startRound`/`completeRound`), general-purpose agent sessions (`startSession`/`captureSession`), asset/figure staging (`stageAsset`), historical search & cross-checking (`history/index.ts`), `verifyProject`, and crash recovery (`recoverIncompleteTransaction`)—all invoking the identical `@palimtex/core` Node modules used by VS Code and CLI `[Verified Repo Fact]`.

---

## 11. Shared Annotation, Comment & Revision Data Model

Inspection of `packages/core/src/anchors/index.ts` confirms PalimTeX **already models standalone PDF anchors without fabricated TeX locations** `[Verified Repo Fact]`:

- Existing types in `anchors/index.ts:5-58`:
  - `AnchorKind = 'source_range' | 'source_block' | 'pdf_region' | 'pdf_only'`
  - `AnchorStatus = 'valid' | 'rebased' | 'ambiguous' | 'orphaned' | 'deleted' | 'pdf_only'`
  - `AnchorCurrentPdf` & `AnchorHistoricalPdf` (`page`, `rects: PdfRect[]`, `pdfBuildHash?`, `selectedText?`)
  - `createPdfOnlyAnchor` (`157–167`) and `rebaseAnchor` (`209–283`), which explicitly preserves `'pdf_only'` anchors across source edits without erroring `[Verified Repo Fact]`.

### Schema Extensions Needed (Additive & Backwards-Compatible)

Extend `Anchor` and standalone store metadata additively (defaulting cleanly when absent in existing project `events.jsonl`) `[Recommendation]`:

1. **`pdfIdentity` (optional metadata on `pdf_only` / `pdf_region` anchors & standalone manifest):**
   - `fileSha256: string`, `trailerPermanentId?: string`, `pageCount: number`, `textFingerprint?: string` (enables version matching and orphan warnings when an external PDF changes without a `.tex` source) `[Recommendation]`.
2. **`pdfAnnotationMeta` (optional interoperable geometry & external origin metadata):**
   - `annotKind: 'highlight' | 'underline' | 'strikeout' | 'region' | 'freetext' | 'note'`
   - `color?: string`, `quadPoints?: PdfQuad[]`, `externalAnnotId?: string`, `sourceOrigin?: 'palimtex' | 'embedded-pdf-import' | 'xfdf-import'` `[Recommendation]`.
3. **Storage Container Symmetry:**
   - **Inside a PalimTeX Workspace:** Stored in `palimtex/state/events.jsonl` under `events.lock` with full SHA-256 hash chaining (`EventLog`).
   - **Standalone PDF Outside Workspace:** Stored using the **identical `Event` / `Anchor` / `CommentThread` JSON schema** in an isolated local store (`<appData>/pdf-stores/<docKey>/events.jsonl` or user-saved `.palimtex-notes.json`), guaranteeing zero schema divergence if the user later promotes a standalone annotated PDF into a tracked project or exports it `[Recommendation]`.

---

## 12. Progressive Capability Loading & Resource Lifecycle

PalimTeX Desktop enforces strict tier boundaries on both **code bundle splitting (Vite/esbuild dynamic `import()`)** and **OS process activation** `[Recommendation]`.

```mermaid
flowchart LR
    LAUNCH["Launch App / Open Target"] --> DETECT{"Detect Target Type"}

    DETECT -->|"Ordinary .pdf (no project)"| T1["Tier 1: PDF Reader Mode"]
    DETECT -->|"Standalone .tex (no palimtex/)"| T2["Tier 2: Visual LaTeX Editor"]
    DETECT -->|"Folder with palimtex/ or Compile"| T3["Tier 3: Full Manuscript Workspace"]

    T1 -->|"User runs Convert to Project / Links .tex"| T2
    T2 -->|"User initializes Review History / Compiles"| T3
    T3 -->|"All project tabs closed + idle timeout"| IDLE["Dispose Watchers & Reap Node Sidecar"]
```

### Initialization Matrix by Usage Mode

| Component / Process | Tier 1: Ordinary PDF | Tier 2: Standalone `.tex` | Tier 3: Full Manuscript Workspace |
| :--- | :--- | :--- | :--- |
| Desktop Shell + OS Menus/Dialogs | Loaded | Loaded | Loaded |
| `@palimtex/webview-pdf` (`pdfjs-dist` worker) | **Loaded (on demand)** | Not loaded until PDF opened | **Loaded** |
| Local PDF Fingerprint & Annotation Store | **Loaded (Rust/lightweight)** | N/A | Project `events.jsonl` |
| `@palimtex/webview-doc` + ProseMirror + KaTeX | **NOT loaded** | **Loaded** | **Loaded** |
| `@palimtex/core/browser` (`partition`/`inline`/`ops`) | **NOT loaded** | **Loaded** | **Loaded** |
| Lazy CodeMirror 6 Raw Source Drawer | **NOT loaded** | **Loaded only on `"Edit in Source"` click** | **Loaded only on click** |
| `@palimtex/core` Node.js Sidecar Process | **NOT spawned (`0 MB`)** | **NOT spawned unless history/verify invoked** | **Spawned lazily per active workspace** |
| `EventWatcher`, `buildTexGraph`, `EditorBufferRegistry` | **NOT started** | **NOT started** (single-file watcher only) | **Started** |
| `latexmk` + SyncTeX Subprocess | **Never invoked** | **Never invoked** | **On-demand "Render PDF" only** |
| Agent CLI / Companion Skill Execution | **Never invoked** | **Never invoked** | **Explicit external CLI or user button only** |

### Explicit Resource Disposal Rules `[Recommendation]`

- **Closing a PDF tab:** Terminates/caches the `pdfjs-dist` `PDFDocumentProxy` (`pdfDoc.destroy()`), releases offscreen `<canvas>` backing buffers immediately (critical on `WKWebView`), and clears search index memory `[External Fact]` / `[Recommendation]`.
- **Closing a `.tex` / Workspace tab:** Flushes pending debounced state, unregisters host entries in `EditorBufferRegistry`, closes `chokidar`/`fs.watch` handles, and terminates the workspace Node.js sidecar after a short idle grace period (e.g., `15–30 s` without active tasks/locks) `[Recommendation]`.

---

## 13. Shared PDF Engine (`@palimtex/webview-pdf`) & Asset Pipeline Optimization

Because `T3.2–T3.6` in `docs/plans/mvp-plan.md` are still pending `[Verified Repo Fact]`, building `packages/webview-pdf` directly against `HostTransport` yields **zero wasted work**:

1. **Architecture of `packages/webview-pdf`:** `[Recommendation]`
   - Uses `pdfjs-dist` with an explicit Web Worker (`pdf.worker.mjs`) compliant with both VS Code `webview.cspSource` and Tauri/Electron CSP.
   - **Windowed Canvas Virtualization:** Renders only visible pages + `±2` pre-render buffer pages via `IntersectionObserver`, evicting off-viewport page bitmaps (`canvas.width = 0; canvas.height = 0`) and limiting device-pixel-ratio scaling at extreme zoom to prevent macOS `WKWebView` `WebContent` memory termination `[External Fact]` / `[Recommendation]`.
   - **Overlay Stack per Page:** Canvas layer -> `TextLayer` (native text selection & search highlights) -> SVG/DOM Annotation Overlay (PalimTeX comments, highlights, SyncTeX flash indicators) -> Drag-selection capture layer for region comments.
   - **Adapter Hooks:** In Extension/Mode 3, clicking PDF text or region sends `{ page, rects, selectedText }` over `HostTransport` so host resolves SyncTeX -> `source_range` + `pdf_region`; in Mode 1, host records a `pdf_only` anchor without needing SyncTeX.
2. **Font Bundle Optimization Finding (`bundle.mjs`):**
   - Today `packages/extension/scripts/bundle.mjs` sets `.woff2: 'dataurl'`, `.woff: 'dataurl'`, `.ttf: 'dataurl'`, causing `webview-doc.css` to swell to **`1.4 MB`** because KaTeX bundles all three font formats for legacy IE/old browser compatibility `[Verified Repo Fact]` / `[External Fact]`.
   - Modern VS Code Electron, `WKWebView`, `WebView2`, and `WebKitGTK` all support `.woff2` `[External Fact]`. Changing Desktop/Extension webview CSS bundling to serve `.woff2` (external asset via `asWebviewUri`/`asset://` or `.woff2`-only subset) reduces CSS bundle size substantially without losing a single mathematical glyph `[Recommendation]` / `[Estimate]`.

---

## 14. CLI & Companion Agent Skill Host-Agnostic Integration

Both `@palimtex/cli` (`1,061` lines in `packages/cli/src/index.ts`) and `skills/palimtex-review-skill/palimtex-review/SKILL.md` (`41` lines) already interact strictly with on-disk files under `palimtex/` via `--json` command envelopes and `withEventLock` `[Verified Repo Fact]`.

- **No Host Coupling to Break:** CLI requires zero awareness of whether the open UI is PalimTeX Desktop, VS Code Extension, both simultaneously, or headless CI `[Verified Repo Fact]`.
- **Minor Copy Fix:** Update `skills/palimtex-review-skill/palimtex-review/SKILL.md:12` from `"visible in VS Code Document View"` to `"visible in PalimTeX Document View (Desktop or VS Code)"` `[Verified Repo Fact]` / `[Recommendation]`.
- **Optional CLI Desktop Integration (Non-Intrusive):**
  - Offer a single optional desktop action (`"Copy CLI Workspace Command"` / `"Install palimtex CLI to PATH"`) hidden under an advanced/review menu so coding-agent users can quickly connect Claude Code, Codex, or Antigravity to the opened workspace, while ordinary PDF/LaTeX users never see agent configuration prompts `[Recommendation]`.

---

## 15. Multi-Host Concurrency, Locking & Crash Recovery

A user or workflow can inspect the same manuscript simultaneously in **PalimTeX Desktop**, **VS Code Extension**, and **PalimTeX CLI / Agent Skill** `[Recommendation]`. Auditing existing concurrency primitives shows:

- **What already protects multi-host writes `[Verified Repo Fact]`:**
  - `packages/core/src/events/index.ts` (`withEventLock`, `transact`) acquires an atomic lockfile (`palimtex/state/events.lock`), re-reads `events.jsonl`, validates hash chains, allocates monotonic IDs (`R001`, `C001`, `REV-001`, `BATCH-001`, `ANC-0001`, `SES-001`), and appends atomically under POSIX rename/write discipline.
  - `packages/extension/src/event-watcher.ts` watches `events.jsonl` and refreshes open webview projections whenever CLI or another host commits new events.
  - `packages/core/src/transactions/index.ts` records crash-safe intent/backup/commit markers and exposes `recoverIncompleteTransaction`.
- **Verified Multi-Host Gap Found in `packages/extension/src/buffer-sync.ts` (`lines 18–75`) `[Verified Repo Fact]`:**
  - `EditorBufferRegistry` currently writes `palimtex/state/editor-buffers.json` with schema `{ buffers: Record<relPath, { isDirty, sha256, updatedAt }> }`.
  - **Failure mode:** If VS Code has `sections/intro.tex` dirty (`isDirty: true`) and Desktop opens and closes `sections/intro.tex` cleanly (`isDirty: false`), Desktop removes or overwrites `buffers['sections/intro.tex']`, silently blindfolding `checkUnsavedBuffers()` inside `@palimtex/core/transactions` and CLI `acceptRevisions` `[Verified Repo Fact]`!
- **Required Multi-Host Fix (`P1`) `[Recommendation]`:**
  1. Evolve `editor-buffers.json` cleanly (preserving backwards compatibility with `@palimtex/core` readers) to record per-host entries: `buffers[relPath].hosts[hostInstanceId] = { hostKind, pid, isDirty, sha256, updatedAt }`.
  2. `checkUnsavedBuffers` reports unsaved risk if **any alive host instance** has `isDirty: true` (pruning stale entries whose `pid` is no longer running via `process.kill(pid, 0)` + staleness TTL) `[Recommendation]`.
  3. On `acceptRevisions`, both Desktop and VS Code watch `events.jsonl` + target `.tex` file mtime/hash, cleanly reloading non-dirty views and surfacing a clear merge/conflict prompt if the human currently has conflicting unsaved keystrokes in that file.

---

## 16. VS Code Extension, Open VSX & Compatible IDE Distribution

Preserving and expanding Extension distribution leverages the exact `package-vsix.mjs` + `bundle.mjs` build already verified `[Verified Repo Fact]`:

- **Why Existing Packaging Already Travels Cleanly:** `packages/extension/scripts/package-vsix.mjs` sets `"dependencies": {}` in the staged VSIX manifest and ships self-contained `extension.cjs`, `webview-doc.js`, and `webview-doc.css` (`webview-pdf.js/.css` once added) `[Verified Repo Fact]`.
- **Single `.vsix`, Dual Registry Strategy `[External Fact]` / `[Recommendation]`:**
  - **Visual Studio Marketplace:** Published via `@vscode/vsce publish` (note Microsoft Marketplace ToS strictly permits Marketplace downloads only for official Microsoft VS Code products `[External Fact]`).
  - **Open VSX Registry (`open-vsx.org`):** Published via `ovsx publish` (Eclipse Foundation) with verified namespace registration, serving **VSCodium, Cursor, Windsurf, Google Antigravity, Eclipse Theia**, and open-source Code-OSS builds from the exact same `.vsix` artifact `[External Fact]` / `[Recommendation]`.
- **Preserved Extension Behavior:**
  - Keep `customEditors` (`palimtex.documentView`), future `palimtex.pdfView`, all 10 `palimtex.*` commands, and the 6 `activeCustomEditorId == 'palimtex.documentView'` contextual keybindings verbatim `[Verified Repo Fact]`.
  - Keep optional VS Code-native enhancements (e.g., future `TreeDataProvider` unified sidebar `T3.5` hosting the shared `@palimtex/review-ui` webview or tree nodes).

---

## 17. Desktop Packaging, Signing, Auto-Update & OS File Associations

| Platform | Package Formats | Code Signing & Trust Requirements `[External Fact]` | Auto-Update Channel `[Recommendation]` | File Associations & Single-Instance Routing `[Recommendation]` |
| :--- | :--- | :--- | :--- | :--- |
| **macOS** (`arm64` + `x64` or Universal) | `.app` inside `.dmg` (plus `.tar.gz`/`.app` update zip) | Developer ID Application certificate (`codesign --deep --options runtime --entitlements ...`) + Apple `xcrun notarytool submit` + `xcrun stapler staple`. **If bundling Node SEA inside Tauri, hardened runtime entitlements (`com.apple.security.cs.allow-jit` / `allow-unsigned-executable-memory` if V8 JIT enabled) must be signed on the sidecar binary itself `[External Fact]` / `[Experiment Required]`** | Signed manifest (`latest.json` / `latest-mac.yml`) verified against pinned Ed25519/CodeSignature before replacing `.app` | `CFBundleDocumentTypes` for `.pdf` and `.tex` declared in `Info.plist`, plus macOS `open-file` AppleEvent forwarding into the single running app window/tab manager |
| **Windows** (`x64`, optional `arm64`) | NSIS `.exe` installer / MSI | Authenticode EV or **Azure Trusted Signing** to avoid Windows Defender SmartScreen warnings; **both shell binary and any sidecar `.exe` must be signed `[External Fact]`** | Signed update installer (NSIS differential/full or Tauri updater) | **Strictly opt-in checkboxes in installer / first-run preferences** (`"Make PalimTeX an Open With option"` rather than overwriting user defaults); second-instance CLI arg forwarding (`single-instance` plugin / Electron `second-instance`) |
| **Linux** (`x64`) | `.AppImage` + `.deb` (optional Flatpak later) | GPG/checksum release signatures + signed update metadata (`Ed25519`) | AppImage/deb manual + in-app update notification / Tauri updater if AppImage | `.desktop` `MimeType=application/pdf;text/x-tex;` installed cleanly without altering `xdg-mime default` unless user explicitly opts in |

**File-Association Guardrail:** Never hijack system defaults on install (`Preview.app`, `Acrobat`, `TeXworks`). Register capability in `Open With...` and provide an explicit in-app `"Set as Default PDF Reader"` prompt only if requested `[Recommendation]`.

---

## 18. Benchmarking & Resource Footprint Evaluation Plan

Before committing desktop distribution packaging (`P3`), run a reproducible cross-platform benchmark suite covering **7 comparison targets** across **18 telemetry signals** `[Experiment Required]` (no speculative target values assumed beyond measuring cleanly):

### Seven Baselines to Measure Side-by-Side
1. **Native Baseline PDF Readers:** Apple Preview (`macOS`), Skim (`macOS`), SumatraPDF (`Windows`), Okular/Evince (`Linux`).
2. **Feature-Rich PDF Annotator:** Zotero built-in PDF reader (PDF.js-based reference point) `[External Fact]`.
3. **IDE Extension Baseline:** VS Code + PalimTeX Extension (+ optional LaTeX Workshop).
4. **Candidate C1:** Tauri v2 pure shell (Mode 1, zero Node sidecar).
5. **Candidate C2:** Tauri v2 + lazy Node.js SEA sidecar (Mode 2 & Mode 3).
6. **Candidate B:** Minimal Electron shell (Mode 1, Mode 2, Mode 3).
7. **Baseline A (sanity reference only):** VSCodium / Code - OSS clean install.

### Measured Process-Tree Telemetry (Whole Process Tree: Shell + WebView/Renderer + GPU + Sidecar)
1. Cold launch time to first window paint (`ms`).
2. Cold launch time to **Mode 1 interactive first page** on small (5-page, `<1 MB`), medium (40-page ML paper), and stress (300-page `50+ MB` vector/scan PDF) fixtures.
3. Cold launch time to **Mode 2 interactive Document View** (`tests/fixtures/basic-paper/sections/01_intro.tex` & `250 KB` stress `.tex`).
4. Idle RSS & private dirty memory (`MB`) summed across **all child processes** in Mode 1, Mode 2, and Mode 3.
5. Peak RSS (`MB`) during continuous rapid scrolling/zooming (`50%` -> `300%`) across a 300-page PDF.
6. Frame rate / dropped frames (`FPS` / jank count) during continuous scroll and zoom.
7. Document View keystroke-to-paint latency (`p50` / `p95` `ms`) in Suggesting mode with KaTeX + Track Changes active.
8. Sidecar spawn latency (`ms`) when escalating from Tier 1/2 -> Tier 3.
9. Idle memory reclamation (`MB` freed `30 s` after closing last Mode 3 workspace tab).
10. Compressed installer size (`MB`) and unpacked disk footprint (`MB`) on macOS, Windows, and Linux.

---

## 19. Phased Migration & Implementation Roadmap (`P0`–`P8`)

Aligns directly with existing milestones in [docs/plans/mvp-plan.md](mvp-plan.md) (`M3 T3.2–T3.6` PDF View + Unified Sidebar and `M5` packaging/polish) so **neither Extension nor Desktop duplicates M3/M5 work** `[Recommendation]`:

```mermaid
flowchart TB
    P0["P0: Experiments D1-D4 & Benchmark Harness"] --> P1["P1: Extract @palimtex/host-services, HostTransport & Theme Bridge"]
    P1 --> P2["P2: Build Shared @palimtex/webview-pdf (Completes Extension M3 T3.2-T3.6)"]
    P2 --> P3["P3: Desktop Shell Bootstrap + Mode 1 Standalone PDF Reader"]
    P2 --> P6["P6: Extension Parity, Multi-Host Lock Tests & Open VSX"]
    P3 --> P4["P4: Desktop Mode 2 Standalone LaTeX Reader/Editor + Lazy Raw Drawer"]
    P4 --> P5["P5: Desktop Mode 3 Full Manuscript Workspace & SyncTeX Compile"]
    P5 --> P7["P7: Signing, Notarization, Auto-Update & Opt-In Associations"]
    P6 --> P8["P8: Cross-Host Regression, Leak Audits & Release Gate"]
    P7 --> P8
```

| Phase | Scope & Key Deliverables | MVP Alignment | Dependency Gate |
| :--- | :--- | :--- | :--- |
| **`P0`** | Disposable host probes (`D1–D4`), measurement scripts, lock/decision on **Tauri v2 + Lazy Sidecar** vs **Minimal Electron** | Pre-M3 gate | None |
| **`P1`** | Create `packages/host-services` (move 6 zero-`vscode` helpers from `extension/src/`), extract `HostTransport` in `webview-doc`, add `--palimtex-*` CSS vars, fix `buffer-sync.ts` multi-host keys, switch webview fonts to `.woff2`-only, update `SKILL.md:12` | M3 prerequisite | `P0` decision |
| **`P2`** | Implement `packages/webview-pdf` (`pdfjs-dist` virtualized canvas + `TextLayer` + region/text highlights + `pdf-lib` `/Annots` import/export) + shared `@palimtex/review-ui` components wired through `HostTransport` | **Completes Extension M3 `T3.2–T3.6`** | `P1` |
| **`P3`** | Desktop shell skeleton (`apps/desktop`) with strict Tier 1 progressive load, **Mode 1 Standalone PDF Reader**, PDF fingerprinting, non-mutating local/sidecar persistence, explicit Save/Export Annotated PDF & XFDF | New Desktop Mode 1 | `P0` + `P2` |
| **`P4`** | **Desktop Mode 2 Standalone `.tex` Reader & Editor** reusing `@palimtex/webview-doc`, root/asset resolution outside VS Code, zero-TeX visual flow, lazy CodeMirror 6 raw `.tex` drawer | New Desktop Mode 2 | `P1` + `P3` |
| **`P5`** | **Desktop Mode 3 Full Manuscript Workspace**: lazy Node `@palimtex/core` sidecar + JSON-RPC bridge, split Document/PDF/Review Sidebar, SyncTeX jump, on-demand `latexmk` compilation, review rounds/history/verify, CLI workspace handoff | Shared with M3/M4 | `P2` + `P4` |
| **`P6`** | Dual-publish pipeline (`vsce` Marketplace + `ovsx` Open VSX), verify Extension parity across VS Code, Cursor, Antigravity, VSCodium; multi-host `events.lock` + `editor-buffers.json` stress validation | **Aligns with M5** | `P2` |
| **`P7`** | macOS Developer ID + `notarytool` + sidecar entitlements, Windows Authenticode/Trusted Signing, Linux AppImage/`.deb`, signed auto-updater, opt-in OS file associations & `open-file`/`second-instance` routing | Release packaging | `P5` |
| **`P8`** | Full cross-platform E2E suite, memory leak / `WebContent` stability runs, accessibility audit, docs/telemetry verification | GA Release Gate | `P6` + `P7` |

---

## 20. Rough Effort Estimates & Critical Path `[Estimate]`

All estimates assume one primary implementation engineer/agent working sequentially with existing test/lint discipline (`[Estimate]` — calibrate once `P0` spikes finish):

- **`P0` (Spikes & Benchmark Harness):** `3–5` engineering days.
- **`P1` (`@palimtex/host-services` + `HostTransport` + CSS/font/buffer fixes):** `4–6` days.
- **`P2` (Shared `@palimtex/webview-pdf` + Extension `T3.2–T3.6`):** `8–12` days.
- **`P3` (Desktop Shell + Tier 1 Mode 1 PDF Reader + Hybrid `/Annots` Persistence):** `7–10` days (`+3–4` days if Electron fallback needed only for shell wiring, though Electron PDF stability requires fewer workarounds).
- **`P4` (Desktop Mode 2 Standalone `.tex` + Lazy Raw Drawer):** `4–6` days.
- **`P5` (Desktop Mode 3 Workspace + Lazy Sidecar + Compile/SyncTeX/Agent Gate):** `6–9` days.
- **`P6` (Extension Parity + Open VSX + Concurrent Multi-Host Stress Tests):** `3–4` days.
- **`P7` (Signing, Notarization, Auto-Update, OS Associations):** `4–7` days (often calendar-bounded by Apple/Microsoft cert provisioning).
- **`P8` (Cross-OS E2E, Memory Leak Audits, Final Polish):** `4–6` days.
- **Total Sequential Envelope:** `~43–65` engineering days (`~9–13` weeks), with `P0 -> P1 -> P2 -> P3 -> P4 -> P5` forming the critical path.

---

## 21. Required Experiments & Technical Gates (`D1–D6`) `[Experiment Required]`

No irreversible Desktop shell code should begin until `D1–D4` pass objective thresholds `[Recommendation]`:

| ID | Hypothesis / Unknown | Test Protocol | Concrete Pass / Escalation Gate |
| :--- | :--- | :--- | :--- |
| **`D1`** | macOS `WKWebView` & Linux `WebKitGTK` handle heavy PDF.js canvas memory & scroll without `WebContent` process crashes | Render 300-page high-DPI vector+image PDF in Tauri v2 WebView, scroll 0->300 at `200%` zoom repeatedly with virtualization | **Pass:** Zero `WebContent` terminations, peak RSS bounded & reclaimed on scroll/close. **Fail -> Choose Minimal Electron (`Option B`)** |
| **`D2`** | `WebKitGTK` & `WKWebView` render `@palimtex/webview-doc` ProseMirror `contenteditable`, CJK IME (`tests/fixtures/cjk-paper`), KaTeX, and drag-selection identically to Chromium | Run interactive input, IME composition, Suggesting cursor movement, and table/popover coordinate placement on macOS + Ubuntu LTS | **Pass:** Zero broken selection rects, zero dropped CJK IME compositions. **Fail -> Choose Minimal Electron** |
| **`D3`** | Node.js SEA (wrapping `@palimtex/core` + CLI) compiles, codesigns, and passes macOS notarization (`hardened runtime`) cleanly for `arm64`/`x64` + Win `x64` | Build throwaway Node SEA (`@palimtex/cli`), sign with `codesign --options runtime`, measure binary size + cold spawn `status --json` latency | **Pass:** Clean launch under Gatekeeper/Defender, deterministic exit, reasonable size vs Electron. **Fail -> Evaluate slim Node tarball vs Minimal Electron** |
| **`D4`** | Tauri IPC / custom binary protocol sustains `10–100 MB` PDF byte transfers and low-latency editor sync without UI stalls | Benchmark chunked binary read (`range` vs Tauri custom protocol `pdf://`) & ProseMirror op roundtrips | **Pass:** Non-blocking first-page paint & smooth scroll. **Fail -> Adjust custom protocol streaming or fallback to Electron** |
| **`D5`** | `pdf-lib` preserves existing structure cleanly when adding `/Highlight` (`/QuadPoints`), `/Square`, `/FreeText`, `/Text` annotations to diverse real-world PDFs | Round-trip corpus: `pdfLaTeX`, `XeLaTeX`, Overleaf, arXiv, Word/Print-to-PDF, and encrypted/permissions-flagged PDFs; inspect in Apple Preview, Adobe Reader, Chrome, and re-import via `pdfjs-dist` | **Pass:** Zero corrupted cross-ref tables, visible highlights in Preview/Chrome, clean handling of read-only/encrypted PDFs (prompting decrypted Save-As copy) |
| **`D6`** | Simultaneous Desktop + VS Code + CLI editing maintains zero lost dirty flags and zero corrupted `events.jsonl` chains | Concurrent chaos script: dirty file in Host A, open/close in Host B, CLI `propose` + `acceptRevisions` + kill mid-transaction + `verifyChain` | **Pass:** `checkUnsavedBuffers` catches active dirty host; stale killed PID evicted cleanly; `verifyChain` passes `100%` |

---

## 22. Verification & Cross-Surface Regression Strategy

1. **Preserve Core & Property Tests:** Keep all `vitest` + `fast-check` tests (including `blocks.map(b => b.raw).join('') === source` and `tokens.map(t => t.raw).join('') === text`) running headlessly on every PR (`npm run check`) `[Verified Repo Fact]`.
2. **Host-Agnostic Frontend Test Harness:** Run Playwright UI tests against `@palimtex/webview-doc` and `@palimtex/webview-pdf` mounted over an in-memory `HostTransport` mock, verifying Suggesting track changes, popovers, KaTeX, PDF text/region annotations, and virtualization before testing inside shells `[Recommendation]`.
3. **Desktop Shell Integration Suite:** Automated launch tests verifying Tier 1 Mode 1 startup **asserts zero spawned Node child processes**, Mode 2 edits `.tex` without LaTeX installed, and Mode 3 cleans up watchers/sidecar on window close `[Recommendation]`.
4. **Multi-Host Concurrency & Crash Recovery Tests:** Execute `D6` scenarios including `SimulatedCrashError` (`packages/core/src/transactions/index.ts`) across overlapping Desktop + Extension + CLI runs `[Verified Repo Fact]` / `[Recommendation]`.
5. **Isolated Fixture Compilation:** Continue running `latexmk -pdf -synctex=1 -interaction=nonstopmode` strictly in temporary copies (e.g., `/tmp`), never writing build artifacts into the repo `[Verified Repo Fact]`.

---

## 23. Key Risks, Mitigations & Open Product Questions

### Technical Risks
1. **`WebKitGTK` Linux LTS Fragmentation (`D1`/`D2`):** Older Ubuntu/Debian LTS `WebKitGTK` packages sometimes lag on modern CSS/ProseMirror IME quirks `[External Fact]` -> *Mitigation:* Gate on `D2`; bundle or pin Electron if Linux WebKit fails editorial typing fidelity.
2. **Bundled Node.js SEA Antivirus / Hardened Runtime Friction (`D3`):** Unsigned/unusual Node SEA binaries trigger Windows SmartScreen or macOS Gatekeeper blocks `[External Fact]` -> *Mitigation:* Sign sidecar binaries identically to main executable or fall back to Electron where Node runs inside the standard signed framework bundle.
3. **Encrypted or Quirky Real-World PDFs in `pdf-lib` (`D5`):** Some publisher/arXiv PDFs use object streams or restrictive permissions that break naive incremental saves `[External Fact]` -> *Mitigation:* Detect write limitations upfront, offer "Export Unencrypted Annotated Copy" / XFDF fallback, and **never overwrite originals silently**.
4. **Dual-Host Dirty-Buffer Blind Spots (`buffer-sync.ts`):** Already identified in Section 15 -> *Mitigation:* Land multi-host `EditorBufferRegistry` refactoring in `P1` before any Desktop code touches projects.

### Open Decisions for Product Owner Approval Before Implementation
1. **Desktop Runtime Gate Policy:** Confirm proceeding with **Tauri v2 + Lazy Node Sidecar** as Primary Candidate if `D1–D4` pass, with automatic fallback to **Minimal Electron** if `D1`, `D2`, or `D3` misses its pass bar.
2. **Standalone PDF Annotation Storage Default:** Confirm defaulting standalone (non-workspace) PDF annotations to **OS application data directory keyed by PDF fingerprint** (clean, zero clutter in `~/Downloads`), with explicit **"Export Annotated PDF"** and **"Save Portable `.palimtex-notes.json` Sidecar"** menu actions.
3. **Multi-Window vs Multi-Tab Desktop UX:** Decide whether opening two files from Finder/Explorer opens tabs in a single window (`Preview`/`VS Code`-style) or separate document windows (`macOS Preview` multi-window default with `Window -> Merge All Windows`).
4. **Raw Source Drawer Editor Scope:** Confirm lazy-loaded **CodeMirror 6** (lightweight highlighting + bracket match + jump-to-offset sync) rather than bundling heavier Monaco inside Desktop.

---

## 24. Strict Scope Boundaries & Non-Goals

To preserve lightweight simplicity and a single maintainable architecture, future implementation phases **must NOT**:

- Build a second independent LaTeX parser, ProseMirror schema, or track-changes state machine.
- Turn PalimTeX Desktop into a general code IDE (no terminal emulator, git commit graph, multi-language LSPs, extension plugin store, or debugger inside Desktop).
- Require VS Code, a LaTeX installation, or any LLM/coding agent to open and read PDFs or `.tex` documents.
- Silently modify original PDFs when a user highlights or comments, or silently mutate canonical `.tex` / `.bib` files from an AI agent outside human acceptance.
- Silently hijack system default `.pdf` / `.tex` associations during installation.
- Re-open or duplicate keyboard shortcut conflict work already delivered in `packages/extension/package.json`.

---

## 25. Milestone Acceptance Criteria (`P0`–`P8`)

Each phase is complete only when every gate below passes objective inspection:

- **`P0` Done:** Recorded benchmark report across Baselines 1–7 (`18` telemetry metrics) + signed Go/No-Go decision on Tauri v2 vs Electron grounded in `D1–D4` outputs.
- **`P1` Done:** `npm run check` & `npm run build` green; zero `acquireVsCodeApi()` calls remaining in UI modules outside `HostTransport`; `packages/host-services` builds with zero `vscode` imports; `buffer-sync.ts` tracks concurrent hosts independently (`D6` unit test passes); `webview-doc.css` omits legacy `.woff`/`.ttf` bloat.
- **`P2` Done:** `packages/webview-pdf` completes `T3.2–T3.6` inside VS Code Extension (`Render PDF`, SyncTeX jump, dual-surface revision cards, unified review sidebar, external `/Annots` import) with automated Vitest + Playwright mock-transport tests green.
- **`P3` Done:** Desktop opens `tests/fixtures/basic-paper` compiled PDF and external real-world PDFs directly; process inspection confirms **zero Node.js sidecar spawned**, zero ProseMirror/KaTeX chunks loaded; highlights, regions, and comment threads persist across restarts cleanly without modifying original `.pdf` bytes; explicit "Export Annotated PDF" produces `/Annots` visible in macOS Preview/Chrome (`D5` pass).
- **`P4` Done:** Desktop opens standalone `.tex` files, fragments, and folders without `palimtex/` or TeX Live installed; visual reading, Suggesting track changes, image display, and lazy CodeMirror 6 source drawer edits round-trip cleanly into valid LaTeX.
- **`P5` Done:** Desktop opens full manuscript workspace; lazy Node sidecar activates on demand; SyncTeX links Document View <-> PDF View; CLI agent proposals appear in Review UI and mutate `.tex` only after explicit human Accept; closing workspace tab shuts down watchers and reclaims sidecar within idle timeout.
- **`P6` Done:** Single `.vsix` installs and passes smoke tests in VS Code, Cursor/Antigravity/VSCodium (`ovsx` dry-run/publish ready); concurrent Desktop + VS Code + CLI stress suite (`D6`) completes with `0` corrupted `events.jsonl` chains or lost dirty states.
- **`P7` Done:** Signed & notarized macOS `.dmg`, signed Windows installer, Linux `.AppImage`/`.deb` install cleanly without OS security warnings; opt-in file associations route Finder/Explorer opens to active Desktop instance; auto-update signature check verified on staged manifest.
- **`P8` Done:** Full CI regression (`unit` + `fast-check` + Playwright UI + Desktop E2E + multi-host chaos + `WC`/`RSS` leak audit over 300-page PDF) green; performance baseline table documented against targets in Section 18.
