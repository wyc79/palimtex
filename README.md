# PalimTeX

Local-first LaTeX manuscript review and editing system—combining the **PalimTeX desktop app for Mac** (preview `app-v0.1.1`), a **VS Code extension** (Document View, PDF View, Unified Review Sidebar, Review Threads, and Settings), a headless **`palimtex` CLI**, and the **`palimtex-review`** companion Agent Skill over one shared TypeScript review core (`@palimtex/core`).

Your manuscript stays in its own folder on disk. Canonical `.tex`, `.bib`, and image files are never changed by commenting, Suggesting mode typing, or agent proposals until you explicitly accept a change (or edit directly in Editing mode, or explicitly instruct an agent to accept on your behalf).

---

## Features at a Glance

- **Standalone Mac Desktop App (Preview):** One window per paper with a calm, paper-first layout—documents, contents, figures, references, versions, notes, and folder files on the left; **Document**, **PDF**, or **Source** in the middle; **Review**, **Agent**, **Threads**, **History**, **Terminal**, and on-demand **Output** tabs on the right. Runs the shared core and unchanged extension UI inside Electron with a bundled `palimtex` CLI.
- **Visual Document View:** Unwraps prose environments cleanly, renders equations via KaTeX, previews HTML tables and inline **Figure Cards** (with expandable captions and image previews), handles layout environments and labelled lists, and provides click-to-jump `\input` cards and raw `.tex` navigation.
- **Built-in PDF View:** PDF.js viewer with column-aware text selection (filtering margin line numbers and rejoining hyphenated words across line breaks), rectangular region selection for figures/tables/equations, bidirectional SyncTeX navigation, change marks on Proposed PDFs (hover to preview, click for Accept/Reject), **Hide Marks** / **Show Marks**, version history, and **Reader Mode** for PDFs PalimTeX did not build (saving standard PDF annotations with machine-level version backups outside the project).
- **Track Changes, Comments, To-dos & History:** Switch between **Suggesting**, **Editing**, and **Reviewing** modes, or toggle **Redline** vs. **Clean Proposed**. Comment boxes keep unsent text as drafts (`✎ Draft` pins) across clicks, tab switches, closes, and reloads; undo, redo, and copy stay inside comment boxes. In the desktop app, your own typed suggestions sit apart under **Your changes** (with **Accept all** and agent grammar/consistency checking), and the **History** tab lists accepted and rejected changes with **Revert** and **Bring back**.
- **Safe Human-in-the-Loop AI:**
  - **Built-in agent (Desktop App):** Runs on Pi (`@earendil-works/pi-coding-agent`, pinned `1.10.0`) with PalimTeX's own tools over the `palimtex` CLI—it can only read, comment, reply, suggest, and ask before running commands or installing skills. Supports persistent per-paper conversations, parallel sessions, read-only sub-agents on a separate model, instructions and paper memory, ID validation against the review record, and system-encrypted sign-ins/keys (macOS Keychain).
  - **External agents (VS Code, Terminal, or headless):** Click **Send to Agent** (opens a new Claude Code chat in VS Code by default, or uses a terminal/clipboard) or drive any coding agent (Claude Code, Codex, Gemini CLI, Antigravity) with the `palimtex` CLI and `palimtex-review` skill—even with the UI closed.
- **Builds, Versions & Submission Packaging:** Automatic TeX engine selection (`pdflatex` / `xelatex` / `lualatex` from config, `% !TEX program`, `latexmkrc`, or preamble packages such as `fontspec`, with automatic retry on XeLaTeX), content-addressed daily text versions, named **Checkpoints** (plus automatic return checkpoints after days away), **Redline Against Earlier Version** (including `git:<ref>` and BibTeX reference diffs), and **Export Submission Copy** with venue profiles, figure checks, and page/word proofs against the Original PDF.
- **One Clean Project Shape:** `rendered_pdfs/` holds only each document's newest PDFs (`<doc>.pdf`, plus `<doc>_proposed.pdf` and `<doc>_redline.pdf` while suggestions are pending), and `palimtex/` holds every record, history stream, snapshot, build archive, and staged asset.

---

## Option 1 — Download PalimTeX for Mac (Preview)

Download the latest preview build from GitHub Releases:

- **Release:** [PalimTeX for Mac 0.1.1 (preview)](https://github.com/wyc79/palimtex/releases/tag/app-v0.1.1) ([all releases](https://github.com/wyc79/palimtex/releases))
- **File:** `PalimTeX-0.1.1-mac-arm64.zip` (`122.68 MiB`)
- **SHA-256:** `4862fa23ed4e596a9615a872df266424b32c8d4f8fa113d713de9a2c9134e5f0`
- **Compatibility:** Apple silicon Macs only. The app declares macOS 13 or later; it has been built and checked on macOS 26 (not yet tested on older macOS versions).

### Installing the Mac App

1. Download `PalimTeX-0.1.1-mac-arm64.zip`, unzip it, and move **`PalimTeX.app`** to `/Applications`.
2. Because this preview is ad-hoc signed and not yet notarized by Apple, **the first time you open it**, Control-click (or right-click) `PalimTeX.app` → **Open** → **Open**. If macOS only offers to move it to the Bin, open **System Settings → Privacy & Security** and click **Open Anyway** next to PalimTeX.
3. When macOS asks for access to the **Keychain** (where PalimTeX keeps agent sign-ins and API keys encrypted), choose **Allow** / **Always Allow**. Each new preview build asks again because the app is not Developer ID signed yet.
4. *(For rendering PDFs)* Install a TeX distribution that includes `latexmk`: download **MacTeX** from [tug.org/mactex](https://tug.org/mactex/) and run its installer, then quit and reopen PalimTeX. Without TeX installed, you can still review and edit text, and PalimTeX reminds you in the first window at every start and in **Settings**.

Optional: verify the download checksum before unzipping:

```bash
shasum -a 256 PalimTeX-0.1.1-mac-arm64.zip
```

### Using the Mac App

- **Papers home (`Cmd+Shift+N`):** Click **New paper** (`Cmd+N`) to create a fresh project folder (`main.tex` and `references.bib`, already initialized for review, opened in Editing mode) or **Open paper** (`Cmd+O`) to open an existing LaTeX folder. Each paper opens in its own window.
- **Left panel (`Cmd+Shift+E`):** Switch between **Paper** (documents, section contents with change bars and comment counts, figures, references, versions, and Markdown notes) and **Files** (the project folder, with New File). Use **`Cmd+P`** for Go to File and **`Cmd+Shift+P`** for the Command Palette.
- **Middle view (one at a time):** **Document** (`Cmd+1`), **PDF** (`Cmd+2`), and **Source** (`Cmd+3`). Markdown notes open formatted in place (`Cmd+/` switches to plain Markdown, or open them in an external editor such as Typora).
- **Right panel (`Cmd+Option+B`):**
  - **Review:** Open items grouped into **Your changes** (your typed suggestions, with **Accept all**), **Next to send**, **Waiting for you**, and **With the agent** (with **Take back** / **Take all back**), plus folded **Resolved** items and **More** (Verify, bulk actions).
  - **Agent (`Cmd+L`):** Built-in chat (Pi). Open accounts/models to sign in with a **ChatGPT** plan or **OpenRouter**, or add an API key (**OpenCode Go**, **Command Code**, **Claude**, **OpenAI**, **Gemini**, **DeepSeek**, **Mistral**, plus **xAI**, **Moonshot AI**, **MiniMax**, and **OpenCode Zen** under more providers). Custom or local servers can be configured in `~/Library/Application Support/PalimTeX/desktop/agent/models.json`. The **Memory** page manages private and shared instructions, paper notes, and import/export between computers; **Skills** manages local or link-installed `SKILL.md` skills; **Sessions** switches, configures, or deletes conversations.
  - **Threads:** Every comment thread on one filterable page (can move to the middle and back).
  - **History:** Accepted and rejected changes grouped by day, with **Revert** or **Bring back**.
  - **Terminal (`Cmd+J`):** Integrated shell for running Claude Code, Codex, Gemini CLI, or any other command-line tool. The bundled `palimtex` CLI is placed first on its `PATH`.
  - **Output:** Appears when logs are opened.
- **Top bar above the document:** **Send to Agent** (shows the count of waiting comments and your own changes; sends them together and lists **Your changes** first) and **Settings** (`Cmd+,`).

### Not Yet in Preview `0.1.1`

- Windows builds and Intel Mac builds (the codebase is kept Windows-ready, but installers are not shipped yet).
- Claude Code and Codex inside the built-in **Agent** chat tab (use them in the **Terminal** tab for now).
- Automatic updates and Apple notarization / Developer ID signing.

---

## Option 2 — Build from Source (Desktop App, VS Code Extension, CLI, Skill)

> **Note:** The VS Code extension is not yet published on the VS Code Marketplace. Build and install it from this repository using the steps below.

### Prerequisites

- **Node.js `>= 20`** and `npm`
- **VS Code `>= 1.90`** *(if using the VS Code extension; also works in Cursor, Antigravity, or VSCodium)*
- **TeX distribution with `latexmk`**, `latexdiff`, and `synctex` *(optional — needed for PDF rendering, Redline PDFs, and `palimtex verify --compile`, e.g., MacTeX / TeX Live / MiKTeX)*
- **poppler `pdftotext`** *(optional for everyday use; needed by Export Submission Copy's word-level proof and by `npm run check`)*

### Step 1 — Clone & Build

```bash
git clone https://github.com/wyc79/palimtex.git
cd palimtex
npm install
npm run build
```

This builds `@palimtex/core`, `@palimtex/cli`, `@palimtex/webview-doc`, `@palimtex/webview-pdf`, and the bundled VS Code extension under `packages/extension/dist/`.

### Step 2 — Run or Package the Desktop App

```bash
# Build and launch the desktop app on a paper folder (or omit the folder for Papers home)
npm run build:app
npm run start:app -- /path/to/your-latex-paper

# Package packages/app/release/mac-<arch>/PalimTeX.app (ad-hoc signed, no downloads)
npm run package:app

# Also build DMG and zip release artifacts (downloads dmgbuild on first run)
npm run package:app -- --dmg
```

Quit any running copy launched from `packages/app/release/` before re-packaging.

### Step 3 — Install the VS Code Extension (No Marketplace Needed)

Pick whichever installation method fits your workflow:

#### A — Build & Install a `.vsix` Package (Recommended)

From the repo root, build `palimtex.vsix` (uses `@vscode/vsce` via `npx`) and install it into VS Code:

```bash
npm run package:vsix
code --install-extension palimtex.vsix
```

On Windows PowerShell:

```powershell
npm run package:vsix
code --install-extension .\palimtex.vsix --force
```

- **Install via UI:** Open VS Code → **Extensions** (`Cmd+Shift+X` / `Ctrl+Shift+X`) → **`...`** → **Install from VSIX...** → select `palimtex.vsix`.
- **macOS `code` command missing?** Open Command Palette (`Cmd+Shift+P`) → **`Shell Command: Install 'code' command in PATH`**, or call `"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"` directly.
- Installing or activating the extension does **not** create files in the workspace. Project state is created only after explicit initialization.

#### B — Offline Permanent Copy (No `vsce` / No Network)

Copy the built extension directly into your VS Code extensions directory:

**macOS / Linux:**

```bash
EXT_DIR="$HOME/.vscode/extensions/palimtex.palimtex-0.1.0"
mkdir -p "$EXT_DIR"
cp packages/extension/package.json "$EXT_DIR/"
cp -R packages/extension/media "$EXT_DIR/"
cp -R packages/extension/dist "$EXT_DIR/"
```

**Windows (PowerShell):**

```powershell
$ExtDir = "$env:USERPROFILE\.vscode\extensions\palimtex.palimtex-0.1.0"
New-Item -ItemType Directory -Force -Path $ExtDir | Out-Null
Copy-Item packages\extension\package.json $ExtDir\
Copy-Item -Recurse -Force packages\extension\media $ExtDir\
Copy-Item -Recurse -Force packages\extension\dist $ExtDir\
```

Then run **`Developer: Reload Window`** (`Cmd+Shift+P` / `Ctrl+Shift+P`) in VS Code. *(If using Cursor or Antigravity, replace `.vscode/extensions` with `.cursor/extensions` or `.antigravity/extensions`.)*

#### C — Run Directly Without Installing (`--extensionDevelopmentPath`)

```bash
code --extensionDevelopmentPath="$PWD/packages/extension" /path/to/your-latex-paper
```

To keep an open window pinned to a frozen build while you continue building the repo:

```bash
npm run refresh:extension -- /path/to/your-latex-paper
```

This builds, copies the shipped files to `.worktrees/stable-extension-<commit>` (`-modified` with uncommitted changes), and launches VS Code (falling back from `code` on `PATH` to the VS Code app's own binary; set `PALIMTEX_CODE` for another editor).

### Step 4 — Install the `palimtex` CLI (Optional, Standalone)

The Mac desktop app already ships `palimtex` inside its integrated Terminal. For external terminals and coding agents:

```bash
npm link -w @palimtex/cli
palimtex --help
```

Or run it directly without linking globally:

```bash
node /path/to/palimtex/packages/cli/dist/index.js --help
```

### Step 5 — Install the `palimtex-review` Agent Skill (Optional)

The built-in desktop agent already includes these rules. For external coding agents (Claude Code, Codex, Gemini CLI, Antigravity):

```bash
# Copies into ~/.claude/skills, ~/.agents/skills, and ~/.codex/skills (those that exist)
npm run install:skill

# Or target specific skills folders
npm run install:skill -- ~/.agents/skills
```

Or via the Agent Skills CLI:

```bash
npx skills add wyc79/palimtex --skill palimtex-review
```

Re-run `npm run install:skill` after updating the repo so agents read the newest skill copy. For always-on zero-mutation guardrails inside a manuscript repository, append [skills/palimtex-review-skill/palimtex-review/assets/AGENTS-template.md](skills/palimtex-review-skill/palimtex-review/assets/AGENTS-template.md) to that paper's `AGENTS.md`.

---

## Quick Start (Manuscript Workflow)

1. **Initialize review tracking once per manuscript:**
   - In the desktop app, **New paper** initializes automatically; opening an existing folder prompts you before creating `palimtex/`.
   - In VS Code, run **`PalimTeX: Initialize Current Project`** from the Command Palette (or open a `.tex`/`.pdf` and choose **Initialize Project** when prompted; choosing **Not Now** creates nothing).
   - From a terminal:
     ```bash
     cd /path/to/your-latex-paper
     palimtex init --start-round "Round 1"
     ```
   Initialization creates `palimtex/` (`config.json`, generated `.gitignore`, `history/`, `agent/`, `snapshots/`, `build/`, `staging/`, `state/`). Rendered PDFs live in `rendered_pdfs/` by default. Projects from older versions can be tidied with **`PalimTeX: Tidy Project Folders`** or `palimtex layout check` / `palimtex layout apply`.
2. **Open a paper:** Open a `.tex` file in **Document View** (in VS Code: right-click → **Open With...** → **PalimTeX Document View**, or run **`PalimTeX: Open in Document View`**).
3. **Edit, comment & add to-dos:**
   - Select text in Document View or PDF View (or drag a box over a figure/table/equation in PDF View) to leave a **Comment** or toggle **To-do** (`Verify`, `Add evidence`, `Write more`, or custom). Unsent text is saved as a draft (`✎ Draft` pin) until you save or discard it.
   - Inside comment, reply, and edit boxes, **Cmd/Ctrl+C, V, X** and **Cmd/Ctrl+Z / Shift+Z** (or **Ctrl+Y** on Windows/Linux) stay inside the box and never undo the document. Right after selecting PDF words, **Cmd/Ctrl+C** copies them.
   - Type directly in **Suggesting** mode for inline Track Changes without mutating canonical `.tex`. Double-click any message you wrote (replies too) to edit it in place.
4. **Render, compare & export PDFs:**
   - Click **Render PDF** (or run `palimtex render`) to build into `rendered_pdfs/` (`<doc>.pdf`, plus `<doc>_proposed.pdf` and `<doc>_redline.pdf` while suggestions are pending). Every recorded build's PDF and SyncTeX live in `palimtex/build/archive/<day>/<build>/`.
   - Each build chooses its TeX engine automatically (`palimtex/config.json`, `% !TEX program`, `latexmkrc`, or preamble packages such as `fontspec`, retrying once with XeLaTeX if needed). Override with `palimtex.engine` or `palimtex roots engine <file.tex> xelatex`.
   - When a build fails, PDF View names the build, engine, and first LaTeX error, keeps the last good PDF on screen, and offers **Retry with XeLaTeX** (after pdfLaTeX) and **Open log**.
   - **Checkpoints** (`PalimTeX: Add Checkpoint…`, `palimtex checkpoint add`) keep named snapshots and PDFs; **Redline Against Earlier Version…** (`palimtex render --mode redline --against <earlier>`) compares against a checkpoint, daily version, build, folder, `.tex` file, or `git:<ref>` (including BibTeX reference changes); **Export Submission Copy…** (`palimtex export --profile <name>`) writes a venue-ready copy under `submission/<profile>-<date>/` with figure checks and a proof against the Original PDF.
   - **Hide Marks** in PDF View hides all overlays until **Show Marks**. In VS Code, **Make Original…** on a matching Proposed PDF accepts its suggestions and promotes that PDF directly (in the desktop app, accept suggestions in **Review** instead).
   - Opening a PDF outside any project opens **Reader Mode**: notes are saved inside the PDF as standard annotations, with earlier versions kept in your computer's PalimTeX app data folder (`~/Library/Application Support/PalimTeX/pdfs/` on macOS).
5. **Send to Agent & accept/reject safely:**
   - Click **Send to Agent** (or open a card's menu) to send unsent comments, replies, approvals, and—in the desktop app—**Your changes** to be checked.
   - In **Review**, use **Accept**, **Accept and resolve**, **Accept and instruct…**, **Reject**, or **Reject and instruct…** (behind the arrow beside **Accept**). Canonical `.tex` files change only when you accept (or explicitly instruct an agent to accept on your behalf, recorded with your quoted words unless `review.delegatedDecisions` is `"off"`).
6. **Collaborating on Google Drive, OneDrive, Dropbox, or Git:**
   - PalimTeX keeps one `palimtex/` store at the workspace root and writes per-collaborator history streams under `palimtex/history/users/<actor>.jsonl` with Markdown diffs in `<actor>.diff.md` (collision-free IDs such as `C-alice-001` / `REV-bob-001`). Set your name via `palimtex.authorName`.
   - Use **`PalimTeX: Consolidate Nested palimtex Folders`** (or `palimtex consolidate`) to merge older nested stores.
   - In synced folders, mark the project **available offline** (see below).

---

## Projects in Synced Folders

PalimTeX works in folders synced by Google Drive, OneDrive, or Dropbox, **as long as the project folder is kept available offline**:

- **Google Drive for desktop:** right-click the project folder → **Offline access** → **Available offline** (or switch Drive to **Mirror files**).
- **OneDrive:** right-click the folder → **Always keep on this device**.
- **Dropbox:** right-click the folder → **Make available offline**.

**Why:** Streaming cloud apps leave placeholders on disk and upload files right after writes, which can stall reads and writes for seconds.

**What PalimTeX handles:** Builds of synced projects compile in the system temp folder, cloud-only placeholder files that will not download are skipped and named, and Document View, PDF View, and the sidebar wait only for the files they need. Steps that still wait on disk (recording a comment or suggestion, saving a finished build's PDF, accepting a suggestion) log `slow: <step> <N> s` in the **PalimTeX** output panel when they exceed one second.

---

## Repository Layout

Each code folder carries a concise `AGENTS.md` catalogue indexed in the root [AGENTS.md](AGENTS.md).

- `packages/core/` — Pure headless TypeScript core (`@palimtex/core`): event log, project discovery & layout, lossless block/inline scanner, OT/rebase ops, anchors, revisions, staging sessions & WAL transactions, history, verifier, PDF builds/archive/notes, snapshots, and submission export.
- `packages/cli/` — Headless `palimtex` CLI (`@palimtex/cli`) printing JSON envelopes (`--pretty` to indent; `--json` accepted and ignored).
- `packages/webview-doc/` — ProseMirror + KaTeX Document View webview (`@palimtex/webview-doc`).
- `packages/webview-pdf/` — PDF.js PDF View webview (`@palimtex/webview-pdf`).
- `packages/extension/` — VS Code Extension Host (`@palimtex/extension`), Review Sidebar, Review Threads, History, Settings page, `esbuild` bundler, and `.vsix` packager.
- `packages/app/` — Electron desktop app (`@palimtex/app`, Mac first, Windows-ready) running the unchanged extension on its own VS Code API layer, with the paper-first workbench and built-in Pi agent.
- `skills/palimtex-review-skill/` — Installable `palimtex-review` Agent Skill (`install.mjs`), standalone references, and 20-case + 20-trigger eval suite.
- `scripts/webview-scenarios/` — Headless Chrome scenarios for the bundled webviews.
- `scripts/vscode-scenarios/` — Built extension scenarios run inside a real VS Code.
- `tests/fixtures/` — Invented LaTeX projects used by the test suites.
- `docs/` — [System Design](docs/architecture/system-design.md), [MVP Roadmap](docs/plans/mvp-plan.md), [Desktop App Plan](docs/plans/desktop-app-plan.md), [Known Failures](docs/known-failures.md), [M1 CLI Quickstart](docs/quickstart-m1.md), and [Live Status](docs/status.md).

## Development & Verification

```bash
npm run check          # TypeScript typecheck + ESLint + Prettier check + Vitest suite
npm run build          # Build core, CLI, both webviews, and extension bundles
npm run build:app      # Build repo + desktop app (@palimtex/app)
npm run start:app -- /path/to/paper   # Build app and launch it
npm run package:app    # Package PalimTeX.app (-- --dmg for DMG and zip)
npm run package:vsix   # Package palimtex.vsix
npm run install:skill  # Install/update palimtex-review skill locally
npm run test:webview   # Run headless Chrome webview scenarios (after npm run build; needs Chrome)
npm run test:vscode    # Run real VS Code scenarios (after npm run build; needs display + latexmk)
npm run format         # Format files with Prettier
```

`npm run check` compiles fixtures with TeX Live (`latexmk`, BibTeX, `biber`, `latexdiff`, `synctex`) and requires poppler's `pdftotext` on `PATH` for the submission export proof tests.

## License

[MIT](LICENSE)
