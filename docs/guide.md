# PalimTeX User & Developer Guide

Detailed setup, workflow, and development reference moved out of the main [README](../README.md) to keep the landing page concise.

---

## Mac Desktop App (`app-v0.1.2` preview)

- **Papers home (`Cmd+Shift+N`):** **New paper** (`Cmd+N`) creates a project folder (`main.tex` and `references.bib`, initialized for review, opened in Editing mode); **Open paper** (`Cmd+O`) opens an existing LaTeX folder. Each paper opens in its own window.
- **Left panel (`Cmd+Shift+E`):** Switch between **Paper** (documents, contents with change bars and comment counts, figures, references, versions, and Markdown notes) and **Files** (the project folder, with New File). A new note goes to the `notes` folder if there is one, else beside the main document; **Settings → Notes** names another folder. Use **`Cmd+P`** for Go to File and **`Cmd+Shift+P`** for the Command Palette.
- **Middle view (one at a time):** **Document** (`Cmd+1`), **PDF** (`Cmd+2`), and **Source** (`Cmd+3`). Markdown notes open formatted in place (`Cmd+/` toggles plain Markdown; open them in an external editor such as Typora beside the filename).
- **Right panel (`Cmd+Option+B`):** Its tabs are **Review**, **Agent**, **To-dos**, **History**, and **Terminal**. **Threads** and **Output** come up when something needs them and stay until the window closes. To choose which tabs there are and in which order, right-click them or open **Settings → Layout**.
  - **Review:** Open items grouped into **Your changes** (your typed suggestions, with **Accept all**), **Next to send**, **Waiting for you**, and **With the agent** (with **Take back** / **Take all back**), plus folded **Resolved** items and **More** (Verify, bulk actions).
  - **Agent (`Cmd+L`):** Built-in chat on Pi (`@earendil-works/pi-coding-agent`, pinned `1.10.0`). Sign in with a **ChatGPT** plan or **OpenRouter**, or add an API key (**OpenCode Go**, **Command Code**, **Claude**, **OpenAI**, **Gemini**, **DeepSeek**, **Mistral**, plus **xAI**, **Moonshot AI**, **MiniMax**, and **OpenCode Zen** under more providers). Custom or local servers can be configured in `~/Library/Application Support/PalimTeX/desktop/agent/models.json`. Keys are encrypted via Electron `safeStorage` (macOS Keychain). Includes **Memory** (private/shared instructions, paper notes, import/export), **Skills** (local or link-installed `SKILL.md` skills), and **Sessions** (parallel conversations, switch/delete).
  - **To-dos:** What you still have to do for the paper. Type one in the field at the top (**Add a to-do**) and press `Enter`: it is about the paper as a whole. Those you made on words of the paper are listed below it. Tick one when it is done; the done ones are folded at the end.
  - **History:** Accepted and rejected changes grouped by day, with **Revert** or **Bring back**.
  - **Terminal (`Cmd+J`):** Integrated shell for Claude Code, Codex, Gemini CLI, or other tools. The bundled `palimtex` CLI is placed first on its `PATH`.
  - **Threads:** Every comment thread on one filterable page (can move to the middle and back). **`PalimTeX: Review Threads`** in the Command Palette opens it.
  - **Output:** PalimTeX's log.
- **Ask about words:** Select words in Document View or PDF View and press **Ask** in the comment box. The Agent tab opens with the words attached. Type a question, or press **Explain this**, **Question this**, or **Read this as a reviewer**. What you had already typed in the comment box moves to the message box, to be sent from there; the three buttons send their own question at once and leave it there. The answer comes in the chat: no comment is made and nothing changes in the paper. If the answer makes you want a change, ask for it there, and it arrives in Review as a suggestion.
- **Saving by itself:** What you type is saved when you click somewhere else or go to another view or window, and every minute while you go on typing. `Cmd+S` saves at once, and undo still takes back what was saved. Beside the paper's title, at the top of the left side, stands a green check when every file of the paper is saved, and a dot while something in it is not. Beside the file's name, the header shows a dot while that file is not saved. While the left side is hidden, the header shows the check too. Point at either to read what it means. **Settings → Saving** changes the minutes (1 to 60) or turns it off. Comments, suggestions, and what you accept or reject are always saved at once. It never writes over another program's change: when a file was changed elsewhere while you have unsaved words in it, PalimTeX tells you and leaves it alone. Press `Cmd+S` to choose **Save My Text**, **Use the File’s Text**, or **Decide Later**. The question says whether the text you do not choose is kept (see Kept texts, below).
- **Undo (`Cmd+Z`):** Takes back your own changes one at a time, through saves and past your own Accept or Reject; `Cmd+Shift+Z` brings them back. It never takes back an agent's suggestion, a co-author's change, or a change that was accepted or rejected. When a co-author's change or an agent's suggestion arrives in the file you have open, `Cmd+Z` goes back only as far as that: what you typed before it stays in the text, and you change it by hand (or reject your own suggestion in Review). If their change is in the very paragraph you were typing in, their change is taken as it is, and the words you had typed there that were not yet saved are shown in a note above the text (“You had written: …”), to type again.
- **Find (`Cmd+F`):** Looks through the part of the window you clicked last: the view in the middle, the list on the left, or the tab on the right. The line under a part's header shows which one has the keys. `Enter` and `Shift+Enter` (or `Cmd+G` and `Cmd+Shift+G`) go to the next and the previous match, `Esc` closes the box. In lists and comments, folded parts open while they hold a match. In Source and notes the box also has **Match case**, **Regexp**, **Whole words**, **Replace** and **Replace all**.
- **Top bar above the document:** **Refresh** (`Cmd+R`), **Send to Agent** (shows the count of waiting comments and your own changes; lists **Your changes** first; **Settings → Agent** says whether it goes to PalimTeX's agent or to one in the Terminal), and **Settings** (`Cmd+,`).
- **Refresh:** Looks whether co-authors' comments, suggestions, changed text, and pictures have reached the paper's folder, and says on the button what it found, such as `2 new comments` or `Nothing new`. PalimTeX also looks by itself every few seconds while its window is in front, so you need the button only when you do not want to wait. In VS Code it is **`PalimTeX: Refresh`** in the Command Palette, or **↻** in the review sidebar, and the status bar says what it found.
- **Dictation (experimental):** **Dictate** in a comment, reply, or to-do box uses the system's dictation unless you choose **PalimTeX’s own, on this computer** in **Settings → Dictation**. That one runs a speech model on your Mac, and nothing you say leaves the computer. Choose a model there (SenseVoice Small, Cohere Transcribe 2 Nano, or Qwen3-ASR 0.6B) and press **Download**; none comes with the app, and **Delete** removes it again. Press **Dictate** and speak, then press it again, or `Esc`: what you said is written at the cursor. **Language** helps when short sentences come out in the wrong language. With **Put the paper’s words right**, a word that comes close to a term of your paper, or to one of the words you list there, is written as that term; undo right after dictating brings back what was heard. It is new and little tried: it may get words wrong, and it may change.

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

- **Initialization:** Opening or activating the extension never writes files in a folder that is not set up for review. (A paper last used with 0.1 is brought over when the desktop app opens it: see **Papers from 0.1** below.) Use **New paper** in the desktop app, **`PalimTeX: Initialize Current Project`** in VS Code (or click **Initialize Project** when first opening a `.tex`/`.pdf`), or `palimtex init --start-round "Round 1"`. This creates `palimtex/` with `config.json`, `.gitignore`, `history/`, `staging/`, and `state/`. Other folders are made in it when they are needed: `snapshots/` and `build/` for stored versions and PDFs, `agent/` for what the app's agent is told about the paper, `attachments/` for the pictures in comments, `held/` for what a cleanup removed, and `merged-folders/` for older PalimTeX folders merged into this one. Rendered PDFs live in `rendered_pdfs/` by default. Tidy older project layouts with **`PalimTeX: Tidy Project Folders`** or `palimtex layout check` / `palimtex layout apply`. Afterwards **What Tidying Moved** shows where every file was and is now, what was deleted and what was left; **Settings → Show What Moved** opens it again.
- **Comments, drafts & editing keys:** Unsent text in Document View, PDF View, reply, and edit boxes is preserved as drafts (`✎ Draft` pins) across clicks, tab switches, closes, and reloads. Inside those boxes, **Cmd/Ctrl+C, V, X** and **Cmd/Ctrl+Z / Shift+Z** (or **Ctrl+Y** on Windows/Linux) stay inside the box and never undo the document. Right after selecting PDF words, **Cmd/Ctrl+C** copies them. Double-click any message you wrote (replies too) to edit it in place. A `%` you type among words in Document View is written `\%` in the file, so that it shows in the PDF. In Editing, `&`, `#`, `_`, and `^` typed among words are written as LaTeX signs too (`\&`, `\#`, `\_`, and `\textasciicircum{}`), while pasting leaves them as pasted. A `$` you type or paste without a second `$` in its paragraph (or on its side of a formula already there) can begin a formula while you stay in that paragraph; once you move to another paragraph or leave the text—or when you enter it in a footnote, heading, or caption field—it is written `\$` in the file.
- **Pictures in comments:** Paste or drop a picture into a comment, a reply, a to-do, or the note you send with Send to Agent, or press **Add Picture…** to choose one. PNG, JPEG, GIF, and WebP are taken, up to six in one comment, each up to 4 MB and 50 million pixels; of anything else, take a screenshot and add that. Click a picture to see it large. An agent can look at them too, if its model takes pictures. They are kept with the paper and go to co-authors, with the details a photo carries, such as where and when it was taken. Notes inside a PDF that is not your paper's take words only. In the app's Agent tab you can add pictures to a message as well: those are kept on your computer with the conversation, not with the paper.
- **To-dos:** Toggle **To-do** in any comment box (or right-click **Add To-do ▸**) to track `Verify`, `Add evidence`, `Write more`, or custom items. In the app, the **To-dos** tab lists them all and takes new ones about the whole paper; in VS Code, **`PalimTeX: Show To-dos`** shows only the to-dos in the review sidebar, and a new one is made on words of the paper or a place on the PDF. Agents tag suggestions with `--suggest-todo`; only people create to-dos or mark them done.
- **Who changed what:** Words a person adds are green and words a person deletes are red; an agent's are blue and orange, in the text, in the marks on the PDF, and in the review list. The Redline PDF has colours of its own, printed by LaTeX: new words are blue and deleted words are red, whoever wrote them. When you change words inside an agent's suggestion, your part has your colours. Point at words in the text that an agent or a co-author changed to read whose they are; words only you changed say nothing. **Settings → Colours** changes these colours and those of comments and to-dos; only you see them so. On a change of your own that still waits, open its card: **Add a note** says what it is for, to a co-author or the agent.
- **Another template or citation format:** When an agent suggests one, the settings of the format are one card, to accept or reject at once: the class, the packages, the bibliography style, and the citations. The card says in words what changes and, once the PDFs are built, how many pages the Original and the Proposed PDF have. **Open the Proposed PDF** shows the result, **Show the source lines** the LaTeX. Changed words have cards of their own, and so have lines that a new template wants written another way, such as the authors and their affiliations. Accept those too, or the paper has the new template with the old author lines.
- **Engines & build failures:** Each build picks `pdflatex`, `xelatex`, or `lualatex` automatically (`palimtex/config.json`, `% !TEX program`, `latexmkrc`, or preamble packages such as `fontspec`, retrying once with XeLaTeX if needed). Override with `palimtex.engine` or `palimtex roots engine <file.tex> xelatex`. Failed builds keep the last good PDF on screen and offer **Retry with XeLaTeX** and **Open log**.
- **Versions, Redline & submission export:**
  - **Checkpoints** (`PalimTeX: Add Checkpoint…`, `palimtex checkpoint add`) keep named snapshots and Original PDFs.
  - **Kept texts** (**Compare with** on the desktop app's left side; `palimtex kept-texts`) are the texts a file did not get when another program changed it under your unsaved words. Open one to read it with what differs from the file as it is now marked, or choose **Put This Text Back**: the text it replaces is kept too.
  - **Redline Against Earlier Version…** (`palimtex render --mode redline --against <earlier>`) compares against a checkpoint, daily version, build, folder, `.tex` file, or `git:<ref>` (including BibTeX reference changes).
  - **Export Submission Copy…** (`palimtex export --profile <name>`) writes a venue-ready copy under `submission/<profile>-<date>/` with figure checks and a word/page proof against the Original PDF.
  - **Stored PDFs** are cleaned up after each render, unless you set **Cleanup** to **Manual** in **Settings → PDF Archive**, where you also set how many versions to keep. Press **Show How Much Space They Take** there to count them; then **Clean Up Now** appears. What a cleanup removes can be put back for about a month, and its space is free only after that. To put something back, run **`PalimTeX: Put Back Removed Versions…`** from the Command Palette and choose from the list: a PDF is pinned then and a text version becomes a checkpoint, so that the next cleanup leaves them. In Settings, **Put Back…** does the same, and **Empty Now** deletes for good, after asking, all that could still be put back; both appear only after you pressed **Show How Much Space They Take**, and only when there is something to put back. On the command line, `palimtex pdf archive held` lists it, `palimtex pdf archive put-back <id>` puts back what you name by its `id` from that list, and `palimtex pdf archive empty --human-confirm` deletes it all (without `--human-confirm` it only says what would go).
  - **Hide Marks** in PDF View hides all overlays until **Show Marks**. In VS Code, **Make Original…** on a matching Proposed PDF accepts its suggestions and promotes that PDF directly.
- **Reader Mode (external PDFs):** Opening a PDF outside any project saves comments and to-dos as standard PDF annotations, with earlier versions stored in `~/Library/Application Support/PalimTeX/pdfs/` on macOS (`%APPDATA%\PalimTeX\pdfs\` on Windows, `$XDG_DATA_HOME/palimtex/pdfs/` on Linux).
- **Files that are not UTF-8:** They can be read and commented on, not changed: a change made here would damage their accented letters. Save such a file as UTF-8 in another editor first, and if it has a line like `\usepackage[latin1]{inputenc}`, write `utf8` there instead of `latin1`.
- **Delegated decisions:** Canonical `.tex` files change only when you accept (or explicitly instruct an agent to accept on your behalf, recorded with your quoted words via `--actor-kind agent --on-behalf-of --instruction` unless **Agents’ Decisions** in Settings is **Off**: `review.delegatedDecisions` in `palimtex/config.json`). That setting is about agents that use the `palimtex` command, such as Claude Code or Codex, in the app's Terminal or outside the app. With **Allowed**, the usual choice, such an agent can accept, reject, or close a suggestion when you tell it to; it has to quote your words, and they are kept with the decision. With **Off**, only people decide, and agents can still comment and suggest. The app's own agent, in the Agent tab, does not decide on changes to the paper with either choice: accept or reject them in Review. The one thing it accepts itself is a change to a script it runs, once you chose **Run everything in this paper without asking**, and only while the setting is **Allowed**. Your last choice is kept in the paper's history too: when the settings file says something else, as an older copy put back by a sync does, the stricter of the two holds until you choose again in Settings, or with `palimtex agent-decisions allowed --human-confirm`.
- **Collaboration (Google Drive, OneDrive, Dropbox, Git):** One `palimtex/` store lives at the workspace root. Each computer writes a history file of its own in `palimtex/history/users/`, so nothing in it has to be joined by hand. A comment or suggestion is called by who made it and its number, `Ann · 12`; click that to copy its whole number (`C-k7qm-012`) for an agent or the command line. Your name is Display name in PalimTeX Settings: change it at any time, and what you wrote before follows. When a co-author's computer has the name already, PalimTeX says so and offers a free one. Merge older nested stores with **`PalimTeX: Consolidate Nested palimtex Folders`** or `palimtex consolidate`.
- **Papers from 0.1:** The first time the desktop app opens a paper last used with PalimTeX 0.1, it brings the paper's review history (comments, replies, suggestions, decisions, to-dos, checkpoints) over into the form 0.2 uses. First it copies the history exactly as it was into `palimtex/state/history-0.1-backup/` in the paper's folder; that copy stays on this computer. It tells you once that it did, and names anything it could not place for certain. If the history cannot be brought over yet, nothing is changed, you can go on working, and PalimTeX says so once and tries again the next time you open the paper. From the command line, or before using the paper in VS Code, which does not do this by itself, run `palimtex history convert` in the paper's folder (`--dry-run` only says what it would do). Once a paper was opened with 0.2, go on with 0.2 for it on every computer; do not open it with 0.1 again.

---

## Reference PDFs

An agent can check whether a paper you cite says what your sentence says, when it has that paper's PDF. PalimTeX only reads these PDFs: it downloads none and changes none. You choose where they are in **Settings → Reference PDFs**:

- **This paper's folder:** **Open bib_pdfs** makes the folder `bib_pdfs/` in the paper's folder and shows it; drop PDFs in. Co-authors who share the paper's folder have them too. When PalimTeX makes the folder, Git leaves the PDFs out.
- **Shared folders:** **Add Folder…** names a folder used for every paper on this computer, with the folders in it.
- **Zotero and Mendeley:** When their own folder with PDFs is on this computer, **Use Zotero’s PDFs** or **Use Mendeley’s PDFs** adds it. Mendeley's has only the papers it has downloaded: open a paper in Mendeley once to have it there. If you keep the PDFs somewhere else, use **Add Folder…**.

PalimTeX takes a PDF for the cited paper when the `.bib` entry names the file, when the DOI or arXiv number agrees, or when the file is named after the citation key, such as `smith2020.pdf`. An entry that gives no DOI or arXiv number can also be matched by its title, first author, and year, when all three agree with one PDF only. In the app, once there is a folder to look in, Settings lists each reference as one of these:

| It says | It means |
|---|---|
| **In this paper's folder**, **In the shared folder** | The agent can read its PDF. |
| **Not sure** | A PDF may be the paper. Settings says what agrees and what does not: open it and answer **Yes** or **No** (**None of these** when there are several). |
| **No PDF found** | None of the folders has it. |
| **PDF without readable text** | There is a PDF, such as a scan, but no text in it to read. |

If a PDF is not the paper you cite, look for **This is not the paper** beside it: it is there for a PDF found by its title, by a number it only names (or that only the entry's `url` gives), and for one you confirmed. **Take back** undoes it. Where there is no such button, the PDF was found by the file name in the `.bib` entry, by the PDF's own DOI or arXiv number, or by its own name. Then take the wrong PDF out of `bib_pdfs/`, if it is there, and put the right one in, named after the citation key (`smith2020.pdf` for `\cite{smith2020}`). The right one alone is not enough: a wrong PDF in the same folder that carries the paper's DOI goes before it.

Then ask the agent, for example, to check the citations in the introduction. Where a sentence does not fit the cited paper, it leaves a comment, and it is told to hand over that paper's own words with their page. At the end the agent tells you how many citations are supported, how many have a comment, and which it could not check for lack of a PDF. The text it reads goes to the model provider you chose.

PalimTeX checks a quote only when the agent hands it over as one:

- **Checked:** Words handed over as a quote of the cited paper. They must be on the page it names, counted from the PDF's first page, or the comment is not saved. The comment shows them in a box of their own, with “Checked against the PDF of smith2020, page 4”. This says what PalimTeX found when the comment was saved; it does not look again when you change the PDF. Words that run on to the next page with only the page number between are also accepted (with either page named, as `pages 4 and 5`); where a running head, a note, or anything else stands between, they are quoted page by page.
- **Not checked:** Everything outside such a box, also a quote written in the same words, and whether the agent's conclusion is right. When much depends on a comment, open the PDF at that page.

In VS Code, Settings has the folders but not the list. Use the command line there, in the paper's folder; the extension does not bring it, so [install the `palimtex` CLI](#install-the-standalone-palimtex-cli--palimtex-review-skill) first. It is `palimtex references list` for the list, and `palimtex references confirm <citation key> --pdf <file> --human-confirm` to answer (`--none` in place of `--pdf <file>`: it is not the paper; `--take-back`: undo that). `palimtex references read` and `search` give a PDF's text by page.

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
