# PalimTeX User & Developer Guide

Detailed setup, workflow, and development reference moved out of the main [README](../README.md) to keep the landing page concise.

---

## Mac Desktop App (`app-v0.1.2` preview)

- **Papers home (`Cmd+Shift+N`):** **New paper** (`Cmd+N`) creates a project folder (`main.tex` and `references.bib`, initialized for review, opened in Editing mode); **Open paper** (`Cmd+O`) opens an existing LaTeX folder. Each paper opens in its own window.
- **Left panel (`Cmd+Shift+E`):** Switch between **Paper** (documents, contents with change bars and comment counts, figures, references, versions, and Markdown notes) and **Files** (the project folder, with New File). Use **`Cmd+P`** for Go to File and **`Cmd+Shift+P`** for the Command Palette.
- **Middle view (one at a time):** **Document** (`Cmd+1`), **PDF** (`Cmd+2`), and **Source** (`Cmd+3`). Markdown notes open formatted in place (`Cmd+/` toggles plain Markdown; open them in an external editor such as Typora beside the filename).
- **Right panel (`Cmd+Option+B`):**
  - **Review:** Open items grouped into **Your changes** (your typed suggestions, with **Accept all**), **Next to send**, **Waiting for you**, and **With the agent** (with **Take back** / **Take all back**), plus folded **Resolved** items and **More** (Verify, bulk actions).
  - **Agent (`Cmd+L`):** Built-in chat on Pi (`@earendil-works/pi-coding-agent`, pinned `1.10.0`). Sign in with a **ChatGPT** plan or **OpenRouter**, or add an API key (**OpenCode Go**, **Command Code**, **Claude**, **OpenAI**, **Gemini**, **DeepSeek**, **Mistral**, plus **xAI**, **Moonshot AI**, **MiniMax**, and **OpenCode Zen** under more providers). Custom or local servers can be configured in `~/Library/Application Support/PalimTeX/desktop/agent/models.json`. Keys are encrypted via Electron `safeStorage` (macOS Keychain). Includes **Memory** (private/shared instructions, paper notes, import/export), **Skills** (local or link-installed `SKILL.md` skills), and **Sessions** (parallel conversations, switch/delete).
  - **Threads:** Every comment thread on one filterable page (can move to the middle and back).
  - **History:** Accepted and rejected changes grouped by day, with **Revert** or **Bring back**.
  - **Terminal (`Cmd+J`):** Integrated shell for Claude Code, Codex, Gemini CLI, or other tools. The bundled `palimtex` CLI is placed first on its `PATH`.
  - **Output:** Opens on demand for logs.
- **Find (`Cmd+F`):** Looks through the part of the window you clicked last: the view in the middle, the list on the left, or the tab on the right. The line under a part's header shows which one has the keys. `Enter` and `Shift+Enter` (or `Cmd+G` and `Cmd+Shift+G`) go to the next and the previous match, `Esc` closes the box. In lists and comments, folded parts open while they hold a match. In Source and notes the box also has **Match case**, **Regexp**, **Whole words**, **Replace** and **Replace all**.
- **Top bar above the document:** **Send to Agent** (shows the count of waiting comments and your own changes; lists **Your changes** first) and **Settings** (`Cmd+,`).

---

## Install the VS Code Extension (No Marketplace Needed)

Prerequisites: **Node.js `>= 20`**, `npm`, **VS Code `>= 1.90`** (also works in Cursor, Antigravity, or VSCodium), optional TeX distribution (`latexmk`, `latexdiff`, `synctex`), and optional poppler `pdftotext` (for word-level submission proofs and `npm run check`).

```bash
git clone https://github.com/wyc79/palimtex.git
cd palimtex
npm install
npm run build
```

### Option A — `.vsix` Package (Recommended)

```bash
npm run package:vsix
code --install-extension palimtex.vsix
```

On Windows PowerShell:

```powershell
npm run package:vsix
code --install-extension .\palimtex.vsix --force
```

- Or open VS Code → **Extensions** (`Cmd+Shift+X` / `Ctrl+Shift+X`) → **`...`** → **Install from VSIX...** → select `palimtex.vsix`.
- If `code` is missing on macOS, run **`Shell Command: Install 'code' command in PATH`** from the Command Palette or call `"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"`.

### Option B — Offline Permanent Copy (No `vsce` / No Network)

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

Then run **`Developer: Reload Window`**. *(Replace `.vscode/extensions` with `.cursor/extensions` or `.antigravity/extensions` if needed.)*

### Option C — Run Without Installing (`--extensionDevelopmentPath`)

```bash
code --extensionDevelopmentPath="$PWD/packages/extension" /path/to/your-latex-paper
```

To keep an open window pinned to a frozen build while continuing to build the repo:

```bash
npm run refresh:extension -- /path/to/your-latex-paper
```

This copies shipped files to `.worktrees/stable-extension-<commit>` (`-modified` with uncommitted changes) and launches VS Code (falling back from `code` on `PATH` to the VS Code app's own binary; set `PALIMTEX_CODE` for another editor).

---

## Install the Standalone `palimtex` CLI & `palimtex-review` Skill

The Mac desktop app bundles `palimtex` inside its integrated Terminal and already includes the skill rules for its built-in agent. For external terminals and coding agents (Claude Code, Codex, Gemini CLI, Antigravity):

```bash
# CLI
npm link -w @palimtex/cli
palimtex --help
# (Or run without linking: node /path/to/palimtex/packages/cli/dist/index.js --help)

# Skill (copies into ~/.claude/skills, ~/.agents/skills, and ~/.codex/skills where present)
npm run install:skill
# Or via Agent Skills CLI:
npx skills add wyc79/palimtex --skill palimtex-review
```

Re-run `npm run install:skill` after updating the repo so agents read the newest copy. For always-on zero-mutation guardrails inside a manuscript repository, append [skills/palimtex-review-skill/palimtex-review/assets/AGENTS-template.md](../skills/palimtex-review-skill/palimtex-review/assets/AGENTS-template.md) to that paper's `AGENTS.md`.

---

## Manuscript Workflow Details

- **Initialization:** Opening or activating the extension never writes files. Use **New paper** in the desktop app, **`PalimTeX: Initialize Current Project`** in VS Code (or click **Initialize Project** when first opening a `.tex`/`.pdf`), or `palimtex init --start-round "Round 1"`. This creates `palimtex/` (`config.json`, `.gitignore`, `history/`, `agent/`, `snapshots/`, `build/`, `staging/`, `state/`), and rendered PDFs live in `rendered_pdfs/` by default. Tidy older project layouts with **`PalimTeX: Tidy Project Folders`** or `palimtex layout check` / `palimtex layout apply`. Afterwards **What Tidying Moved** shows where every file was and is now, what was deleted and what was left; **Settings → Show What Moved** opens it again.
- **Comments, drafts & editing keys:** Unsent text in Document View, PDF View, reply, and edit boxes is preserved as drafts (`✎ Draft` pins) across clicks, tab switches, closes, and reloads. Inside those boxes, **Cmd/Ctrl+C, V, X** and **Cmd/Ctrl+Z / Shift+Z** (or **Ctrl+Y** on Windows/Linux) stay inside the box and never undo the document. Right after selecting PDF words, **Cmd/Ctrl+C** copies them. Double-click any message you wrote (replies too) to edit it in place.
- **To-dos:** Toggle **To-do** in any comment box (or right-click **Add To-do ▸**) to track `Verify`, `Add evidence`, `Write more`, or custom items. Agents tag suggestions with `--suggest-todo`; only people create to-dos or mark them done.
- **Engines & build failures:** Each build picks `pdflatex`, `xelatex`, or `lualatex` automatically (`palimtex/config.json`, `% !TEX program`, `latexmkrc`, or preamble packages such as `fontspec`, retrying once with XeLaTeX if needed). Override with `palimtex.engine` or `palimtex roots engine <file.tex> xelatex`. Failed builds keep the last good PDF on screen and offer **Retry with XeLaTeX** and **Open log**.
- **Versions, Redline & submission export:**
  - **Checkpoints** (`PalimTeX: Add Checkpoint…`, `palimtex checkpoint add`) keep named snapshots and Original PDFs.
  - **Kept texts** (**Compare with** on the desktop app's left side; `palimtex kept-texts`) are the texts a file did not get when another program changed it under your unsaved words. Open one to read it with what differs from the file as it is now marked, or choose **Put This Text Back**: the text it replaces is kept too.
  - **Redline Against Earlier Version…** (`palimtex render --mode redline --against <earlier>`) compares against a checkpoint, daily version, build, folder, `.tex` file, or `git:<ref>` (including BibTeX reference changes).
  - **Export Submission Copy…** (`palimtex export --profile <name>`) writes a venue-ready copy under `submission/<profile>-<date>/` with figure checks and a word/page proof against the Original PDF.
  - **Hide Marks** in PDF View hides all overlays until **Show Marks**. In VS Code, **Make Original…** on a matching Proposed PDF accepts its suggestions and promotes that PDF directly.
- **Reader Mode (external PDFs):** Opening a PDF outside any project saves comments and to-dos as standard PDF annotations, with earlier versions stored in `~/Library/Application Support/PalimTeX/pdfs/` on macOS (`%APPDATA%\PalimTeX\pdfs\` on Windows, `$XDG_DATA_HOME/palimtex/pdfs/` on Linux).
- **Delegated decisions:** Canonical `.tex` files change only when you accept (or explicitly instruct an agent to accept on your behalf, recorded with your quoted words via `--actor-kind agent --on-behalf-of --instruction` unless **Agents’ Decisions** in Settings is Off: `review.delegatedDecisions` in `palimtex/config.json`). Your last choice is kept in the paper's history too: when the settings file says something else, as an older copy put back by a sync does, the stricter of the two holds until you choose again in Settings, or with `palimtex agent-decisions allowed --human-confirm`.
- **Collaboration (Google Drive, OneDrive, Dropbox, Git):** One `palimtex/` store lives at the workspace root. Each computer writes a history file of its own in `palimtex/history/users/`, so nothing in it has to be joined by hand. A comment or suggestion is called by who made it and its number, `Ann · 12`; click that to copy its whole number (`C-k7qm-012`) for an agent or the command line. Your name is Display name in PalimTeX Settings: change it at any time, and what you wrote before follows. When a co-author's computer has the name already, PalimTeX says so and offers a free one. Merge older nested stores with **`PalimTeX: Consolidate Nested palimtex Folders`** or `palimtex consolidate`.

---

## Projects in Synced Folders

PalimTeX works in Google Drive, OneDrive, and Dropbox folders **when kept available offline**:

- **Google Drive for desktop:** right-click folder → **Offline access** → **Available offline** (or **Mirror files**).
- **OneDrive:** right-click folder → **Always keep on this device**.
- **Dropbox:** right-click folder → **Make available offline**.

Builds of synced projects compile in the system temp folder, cloud-only placeholders that will not download are skipped and named, and views wait only for the files they need. Disk-bound steps exceeding one second log `slow: <step> <N> s` in the **PalimTeX** output panel.

---

## Repository Layout

Each code folder carries a concise `AGENTS.md` catalogue indexed in the root [AGENTS.md](../AGENTS.md).

- `packages/core/` — Pure TypeScript review core (`@palimtex/core`): event log, project discovery & layout, lossless block/inline scanner, OT/rebase ops, anchors, revisions, staging sessions & WAL transactions, history, verifier, PDF builds/archive/notes, snapshots, and submission export.
- `packages/cli/` — Headless `palimtex` CLI (`@palimtex/cli`) emitting JSON envelopes (`--pretty` to indent; `--json` accepted and ignored).
- `packages/webview-doc/` — ProseMirror + KaTeX Document View webview (`@palimtex/webview-doc`).
- `packages/webview-pdf/` — PDF.js PDF View webview (`@palimtex/webview-pdf`).
- `packages/extension/` — VS Code Extension Host (`@palimtex/extension`), Review Sidebar, Review Threads, History, Settings page, bundler, and `.vsix` packager.
- `packages/app/` — Electron desktop app (`@palimtex/app`, Mac first, Windows-ready) running the unchanged extension on its own VS Code API layer, with the paper-first workbench and built-in Pi agent.
- `skills/palimtex-review-skill/` — Installable `palimtex-review` Agent Skill, references, and 20-case + 20-trigger eval suite.
- `scripts/webview-scenarios/` — Headless Chrome scenarios for the bundled webviews.
- `scripts/vscode-scenarios/` — Built extension scenarios run inside a real VS Code.
- `tests/fixtures/` — Invented LaTeX projects used by tests.

---

## Development & Verification

```bash
npm run check                        # TypeScript typecheck + ESLint + Prettier check + Vitest suite
npm run build                        # Build core, CLI, both webviews, and extension bundles
npm run build:app                    # Build repo + desktop app (@palimtex/app)
npm run start:app -- /path/to/paper  # Build app and launch it
npm run package:app                  # Package PalimTeX.app (-- --dmg for DMG and zip)
npm run package:vsix                 # Package palimtex.vsix
npm run install:skill                # Install/update palimtex-review skill locally
npm run test:webview                 # Run headless Chrome webview scenarios (needs Chrome)
npm run test:vscode                  # Run real VS Code scenarios (needs display + latexmk)
npm run format                       # Format files with Prettier
```

Quit any running copy launched from `packages/app/release/` before re-packaging. `npm run check` compiles fixtures with TeX Live (`latexmk`, BibTeX, `biber`, `latexdiff`, `synctex`) and requires poppler's `pdftotext` on `PATH`.
