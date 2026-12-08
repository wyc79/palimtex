# PalimTeX

Local-first dual-surface LaTeX manuscript review and editing system—combining a **VS Code Document View** (Markdown-like prose rendering, Word-style Track Changes, inline math/figures/tables, and shadow PDF compilation), a headless **`palimtex` CLI**, and the **`palimtex-review`** companion Agent Skill over one shared TypeScript review core (`@palimtex/core`).

> **Note:** PalimTeX is not yet published on the VS Code Marketplace. Install it directly from this GitHub repository using any of the options below.

---

## Features at a Glance

- **Visual LaTeX Document View in VS Code:** Unwraps prose environments (`abstract`, `quote`, theorems, etc.) cleanly, renders equations via KaTeX, previews HTML tables and inline **Figure Cards** (with expandable captions and image previews), and provides click-to-jump `\input` cards and raw `.tex` navigation.
- **Word-Style Track Changes & Modes:** Switch between **Suggesting** (inline strikethrough/insertion redlines), **Editing** (direct canonical edits), and **Reviewing** (read-only), or toggle **Redline** vs. **Clean Proposed**.
- **Shadow PDF Rendering:** Click **Render PDF** in Document View (or run `palimtex render`) to compile a timestamped PDF (`<name>_YYYYMMDD-HHmmss.pdf`) into `rendered_pdfs/` (or any folder selected from Explorer / the toolbar **`Folder...`** button) with your pending revisions and unsaved buffer edits applied—without dirtying or mutating canonical `.tex` files.
- **Safe Human-in-the-Loop AI Workflow (`palimtex` CLI + `palimtex-review` Skill):** Agents can inspect comment batches, flag contradictions, cross-check prior round decisions/rejections, post anchored inline comments directly beside passages, and propose revisions via structured JSON or isolated staging sessions—never mutating canonical `.tex`, `.bib`, or image files until you click **Accept**.

---

## Prerequisites

- **Node.js `>= 20`** and `npm`
- **VS Code `>= 1.90`** (also works in Cursor, Antigravity, or VSCodium)
- **TeX distribution with `latexmk`** (optional — needed for **Render PDF** and `palimtex verify --compile`, e.g., MacTeX / TeX Live / MiKTeX)

---

## Step 1 — Download & Build from GitHub

Clone the repository (or click **Code → Download ZIP** on GitHub and extract it):

```bash
git clone https://github.com/wyc79/palimtex.git
cd palimtex
npm install
npm run build
```

This builds `@palimtex/core`, `@palimtex/cli`, `@palimtex/webview-doc`, and the bundled VS Code extension under `packages/extension/dist/`.

---

## Step 2 — Install the VS Code Extension (No Marketplace Needed)

Pick whichever installation method fits your workflow:

### Option A — Build & Install a `.vsix` Package (Recommended)

From the repo root, build a self-contained `.vsix` file (uses `@vscode/vsce` via `npx`) and install it permanently into VS Code:

```bash
npm run package:vsix
code --install-extension palimtex.vsix
```

On Windows PowerShell, the equivalent install command is:

```powershell
npm run package:vsix
code --install-extension .\palimtex.vsix --force
```

- **Install via UI instead of CLI:** Open VS Code → **Extensions** (`Cmd+Shift+X` / `Ctrl+Shift+X`) → **`...` (Views and More Actions)** → **Install from VSIX...** → select `palimtex.vsix` from this repo.
- **macOS `code` command missing?** Open VS Code Command Palette (`Cmd+Shift+P`) → run **`Shell Command: Install 'code' command in PATH`**, or call `"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"` directly.
- Installing or activating the extension does **not** create files in the workspace. Project state is created only after one of the explicit initialization choices below.

### Option B — Offline Permanent Install into VS Code Extensions Folder (No `vsce` / No Network)

If `npx @vscode/vsce` cannot run in an offline environment, copy the built extension directly into your VS Code extensions directory:

**macOS / Linux:**

```bash
EXT_DIR="$HOME/.vscode/extensions/palimtex.palimtex-0.1.0"
mkdir -p "$EXT_DIR"
cp packages/extension/package.json "$EXT_DIR/"
cp -R packages/extension/dist "$EXT_DIR/"
```

**Windows (PowerShell):**

```powershell
$ExtDir = "$env:USERPROFILE\.vscode\extensions\palimtex.palimtex-0.1.0"
New-Item -ItemType Directory -Force -Path $ExtDir | Out-Null
Copy-Item packages\extension\package.json $ExtDir\
Copy-Item -Recurse -Force packages\extension\dist $ExtDir\
```

Then run **`Developer: Reload Window`** (`Cmd+Shift+P` / `Ctrl+Shift+P`) in VS Code. *(If using Cursor/Antigravity, replace `.vscode/extensions` with `.cursor/extensions` or `.antigravity/extensions`.)*

### Option C — Run Directly Without Installing (`--extensionDevelopmentPath`)

Useful if you want to test PalimTeX immediately without installing anything permanently into your editor profile:

```bash
code --extensionDevelopmentPath="$PWD/packages/extension" /path/to/your-latex-paper
```

**Keep a window on one build (refresh after each update):** Option C runs whatever `packages/extension/dist` holds, so the next `npm run build` changes the extension under a window that is already open. To avoid that, run a frozen copy and refresh it after each update:

```bash
npm run refresh:extension -- /path/to/your-latex-paper
```

This builds, copies the built extension to `.worktrees/stable-extension-<commit>` (`<commit>-modified` when the checkout has uncommitted changes), and opens the paper in a new VS Code window running that copy. It uses `code` from your PATH, or else the copy inside the VS Code app (`/Applications/Visual Studio Code.app` or `~/Applications`), so the shell command need not be installed; set `PALIMTEX_CODE` to another editor's command line (Cursor, VSCodium) to use that instead. Without a folder it prints the launch command. It also lists older copies; delete one once no window runs it.

---

## Step 3 — Install the `palimtex` CLI (Optional, for Terminal & AI Agents)

Link `@palimtex/cli` globally so `palimtex` is available anywhere in your shell:

```bash
npm link -w @palimtex/cli
palimtex --help
```

Or run it directly from the repo without linking globally:

```bash
node /path/to/palimtex/packages/cli/dist/index.js --help
```

---

## Step 4 — Install the `palimtex-review` Agent Skill (Optional)

Install the companion skill (structured per [`wyc79/skill-skill`](https://github.com/wyc79/skill-skill)) into your coding agent's global skills folder:

```bash
# Generic Agents / Codex / Antigravity
mkdir -p ~/.agents/skills
cp -R skills/palimtex-review-skill/palimtex-review ~/.agents/skills/palimtex-review

# Claude Code
mkdir -p ~/.claude/skills
cp -R skills/palimtex-review-skill/palimtex-review ~/.claude/skills/palimtex-review
```

Or install via the Agent Skills CLI once hosted on GitHub:

```bash
npx skills add wyc79/palimtex --skill palimtex-review
```

For always-on zero-mutation paper guardrails inside a manuscript repository, append [skills/palimtex-review-skill/palimtex-review/assets/AGENTS-template.md](skills/palimtex-review-skill/palimtex-review/assets/AGENTS-template.md) to that paper's `AGENTS.md`.

---

## Quick Start

1. **Initialize review tracking once per manuscript:** Open the manuscript folder in VS Code and run **`PalimTeX: Initialize Current Project`** from the Command Palette, or initialize from a terminal:
   ```bash
   cd /path/to/your-latex-paper
   palimtex init --start-round "Round 1"
   ```
   You can also skip this step and open a `.tex` or `.pdf` with PalimTeX; the first PalimTeX view asks whether to **Initialize Project** or choose **Not Now**. Choosing **Not Now** creates nothing.
2. **Open any `.tex` file in VS Code:** Right-click the `.tex` file in Explorer → **Open With...** → **PalimTeX Document View** (or run **`PalimTeX: Open in Document View`** from the Command Palette).
3. **Edit, review & comment:**
   - Select text in Document View to attach a **Comment** (type or click **🎙 Dictate** for OS Dictation). Double-click any open comment card to edit it, click **`×`** to delete, or click a highlight and drag its **start/end handles** to resize the range.
   - **Unsent comments are kept as drafts.** Text typed in a comment box (Document View or PDF View) or in a sidebar reply or edit box stays when you click elsewhere, copy from another app, switch tabs, close the view or reload the window. A **✎ Draft** pin marks where each kept draft is; click it, or select the same words again, to go on typing. **Escape** or **Cancel** on a box with typed text asks **Discard what you typed?** (**Discard** / **Keep as draft**). Saving the comment clears its draft.
   - Inside these boxes, **Cmd/Ctrl+C, V, X** copy, paste and cut, and **Cmd/Ctrl+Z** and **Cmd+Shift+Z** (Ctrl+Y or Ctrl+Shift+Z on Windows and Linux) undo and redo the typing, never the document. In PDF View, **Cmd/Ctrl+C** right after selecting words copies those words.
   - Type directly in **Suggesting** mode for Word-style inline Track Changes.
   - Click **Render PDF** (or run **`PalimTeX: Render PDF`**) to compile a timestamped PDF into `rendered_pdfs/` with pending edits applied. Right-click any folder in Explorer → **`PalimTeX: Set Render Output Folder`** (or click **`Folder...`** in Document View) to change the default output location.
   - Each build picks its TeX engine from the document: a `% !TEX program = xelatex` line, a latexmkrc, or packages such as fontspec (also in files the root `\input`s) mean XeLaTeX or LuaLaTeX, else pdfLaTeX. To choose one yourself, set **`palimtex.engine`** in VS Code Settings or run `palimtex roots engine <file.tex> xelatex`.
   - When a build fails, PDF View says which build failed (Original, Proposed or Redline), the engine and how it was chosen, and the first LaTeX error with its file and line. The last good PDF stays on screen, labelled (for example *Showing Original from 22:30 — Proposed build failed*). **Retry with XeLaTeX** (offered after a pdfLaTeX build) builds that PDF once more with XeLaTeX, as the `palimtex.engine` setting would (set it to `xelatex` to keep it); **Open log** opens the failed build's LaTeX log (kept in `palimtex/build/latest/`).
   - PDF View on a document's Original shows each new Original build of that document as soon as it is recorded, from PDF View, Render PDF, the `palimtex` CLI or an agent, and keeps your page; an older build opened from **History** stays until you choose **Open Latest**. A copy opened from the Explorer (the render folder's `<document>.pdf`, or `<document>.pdf` in an older `rendered_pdfs/` folder) follows the same way, and an older copy that a later build left behind opens on that build and says so.
   - When an agent proposes suggestions (for example with `palimtex revisions propose`), PDF View opens beside your editor, without taking focus, on the Proposed PDF with each change marked: new or replaced text highlighted, and a mark in the margin where text was deleted (on every page the deleted text covered). Hover a mark to see what changed; click it for a small card with the suggestion's REV id, the comments it answers, and **Accept** and **Reject** for that suggestion alone. PDF View builds the Proposed PDF once for the batch, or shows the agent's own `palimtex render --mode proposed` build when it matches. Your own Suggesting edits never start a build. Set `palimtex.showAgentChanges` to `notify` to be asked first, or `off`. **Original**, **Proposed** and **Redline** switch views and keep your page.
4. **Accept / Reject revisions:** Review cards in the right rail and click **Accept** or **Reject** (human acceptance is required before canonical `.tex` files change).
5. **Collaborating on Google Drive, Box, or Git:**
   - PalimTeX keeps one overarching `palimtex/` folder at the workspace root and writes per-collaborator timestamped streams under `palimtex/history/users/<actor>.jsonl` alongside human-readable Markdown diffs in `<actor>.diff.md` (with collision-free IDs such as `C-alice-001` / `REV-bob-001`). Set your name in VS Code Settings via `palimtex.authorName`.
   - If older edits created nested `palimtex/` subfolders (e.g. inside `latex_source/`), run **`PalimTeX: Consolidate Nested palimtex Folders`** (or `palimtex consolidate`) to merge them into the single workspace root store.
   - In a Google Drive, OneDrive or Dropbox folder, make the project folder **available offline** (see [Projects in Synced Folders](#projects-in-synced-folders)).

Initialization creates `palimtex/config.json`, a generated `palimtex/.gitignore`, and local `history/`, `state/`, and `staging/` directories. A newly generated, untracked store with no reviews can be discarded safely; after using PalimTeX, inspect it first because it may contain comments, revisions, sessions, or PDF history you want to keep.

---

## Projects in Synced Folders

PalimTeX works in a folder that Google Drive, OneDrive or Dropbox syncs, but **make the project folder available offline** first:

- **Google Drive for desktop:** right-click the project folder → **Offline access** → **Available offline**. Alternatively, switch Drive to **Mirror files** in its preferences, which keeps all of My Drive on the computer.
- **OneDrive:** right-click the folder → **Always keep on this device**.
- **Dropbox:** right-click the folder → **Make available offline**.

**Why:** by default these apps *stream* files. They keep only a placeholder on disk until something opens the file, and they upload each new file soon after it is written.

PalimTeX reads every source file of a document to build it and to place comments, and it writes its history and PDFs into `palimtex/`. While the sync app downloads or uploads, it can hold up that read or write for seconds, which looks like PalimTeX hanging.

**What PalimTeX already handles:**

- Builds of a synced project compile in the system temp folder.
- A file that will not download is skipped and named.
- Document View, PDF View and the sidebar wait only for the file they need.

A few steps still wait for the disk: recording a comment or suggestion, saving a finished build's PDF, and accepting a suggestion. When one takes over a second, the **PalimTeX** output panel shows a line such as `slow: Document View comment.create 3.0 s`. If those lines appear often, check that the folder is still available offline.

---

## Repository Layout

- `packages/core/` — Pure headless TypeScript core (`@palimtex/core`): event log, lossless block/inline scanner, OT/rebase ops, anchors, revisions, staging transactions, history search, verifier, and shadow PDF compiler.
- `packages/cli/` — Headless CLI (`@palimtex/cli`) with structured JSON output envelopes.
- `packages/webview-doc/` — ProseMirror + KaTeX visual Document View surface (`@palimtex/webview-doc`).
- `packages/extension/` — VS Code Extension Host (`@palimtex/extension`) and `esbuild` bundler / `.vsix` packager.
- `skills/palimtex-review-skill/` — Installable `palimtex-review` Agent Skill + eval suite (`requirements.md`, `evals.json`, `trigger_queries.json`, `grade.mjs`).
- `docs/` — [System Design](docs/architecture/system-design.md), [MVP Roadmap](docs/plans/mvp-plan.md), and [Live Status](docs/status.md).

## Development & Verification

```bash
npm run check   # TypeScript typecheck + ESLint + Prettier check + Vitest suite
npm run build   # Build all workspaces + extension bundles
npm run format  # Format files with Prettier
```

## License

[MIT](LICENSE)
