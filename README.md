<p align="center">
  <img src="packages/app/resources/icon.png" width="80" alt="PalimTeX icon" />
</p>

<h1 align="center">PalimTeX</h1>

<p align="center">
  Local-first LaTeX review and editing with AI agents—your <code>.tex</code> files stay untouched until you accept a change.
</p>

<p align="center">
  <a href="https://github.com/wyc79/palimtex/releases/tag/app-v0.2.0"><strong>Download PalimTeX for Mac 0.2.0 (preview)</strong></a>
  ·
  <a href="docs/guide.md">User &amp; Developer Guide</a>
  ·
  <a href="docs/architecture/system-design.md">Architecture</a>
</p>

![PalimTeX desktop app showing Document View with inline tracked changes, a figure card, and the Review panel](docs/images/document-review.png)

## What It Does

PalimTeX lets you review and revise a LaTeX paper like a modern document instead of wrestling with raw diffs. Open your paper folder directly on disk—no cloud upload, no special LaTeX macros—and work across a formatted **Document View**, a typeset **PDF View** synced via SyncTeX, and **Source** when you need it.

**How the review loop works:**

1. **Read & mark up** — Leave comments or to-dos on the text or PDF, or type edits in **Suggesting** mode (kept apart under **Your changes**).
2. **Send to Agent** — Send waiting comments and your own changes to the built-in **Agent** (Pi, with your own account or API key) or an external agent (Claude Code, Codex, Gemini CLI, Antigravity) using the `palimtex` CLI.
3. **You decide** — Proposed edits arrive as inline suggestions in the text, an agent’s in blue and orange and a person’s in green and red, and as underlined marks on the PDF. **Accept**, **Reject**, **Accept and resolve**, or **Reject and instruct…**—nothing in your `.tex`, `.bib`, or image files changes until you approve it.

## Install for Mac (Preview `app-v0.2.0`)

1. Download **`PalimTeX-0.2.0-mac-arm64.zip`** (`123.43 MiB`, Apple silicon) from [GitHub Releases](https://github.com/wyc79/palimtex/releases/tag/app-v0.2.0), unzip, and move **`PalimTeX.app`** to `/Applications`.
2. **First launch:** Control-click (or right-click) `PalimTeX.app` → **Open** → **Open** (or **System Settings → Privacy & Security → Open Anyway**).
3. Allow **Keychain** access when prompted so macOS can store agent sign-ins and API keys encrypted.
4. *(For rendering PDFs)* Install **MacTeX** from [tug.org/mactex](https://tug.org/mactex/), then quit and reopen PalimTeX. Without TeX installed, text review and editing still work, and PalimTeX reminds you at start and in **Settings**.

<details>
<summary>Checksum, compatibility &amp; what’s not yet in 0.2.0</summary>

- **SHA-256 (`PalimTeX-0.2.0-mac-arm64.zip`):** `d742f85a48535216ec52a9d3da8df982f8d38c921665101880018b1e25789592`
- **macOS:** Declares macOS 13+; built and checked on macOS 26 (Apple silicon). Not yet notarized or tested on older macOS.
- **Not yet included:** Windows and Intel Mac builds, Claude Code / Codex inside the built-in **Agent** chat tab (use the **Terminal** tab for now), automatic updates, and Developer ID signing.

</details>

## More Views

| PDF View (Proposed with marks) | History (Revert & Bring back) |
|---|---|
| ![PDF View showing a two-column typeset PDF with green proposed change marks, amber comment highlight, and the Review panel](docs/images/pdf-review.png) | ![History tab listing rejected and accepted suggestions with Bring back and Revert buttons](docs/images/history.png) |

*Screenshots captured from the built `PalimTeX.app` (`0.1.1`, light mode) on a temporary copy of the invented `tests/fixtures/basic-paper` fixture.*

## What’s Included

| Component | Description | Setup |
|---|---|---|
| **Mac Desktop App** (`packages/app`) | Standalone Electron app: one window per paper, Document / PDF / Source, Review, built-in Pi Agent, To-dos, History, Terminal, Reference PDFs, and bundled `palimtex` CLI. | [Releases](https://github.com/wyc79/palimtex/releases/tag/app-v0.2.0) · [Guide](docs/guide.md#mac-desktop-app-app-v020-preview) |
| **VS Code Extension** (`packages/extension`) | Same Document View, PDF View, Review Sidebar, Threads, and Settings inside VS Code, Cursor, Antigravity, or VSCodium. *(Not yet on Marketplace.)* | [Guide](docs/guide.md#install-the-vs-code-extension-no-marketplace-needed) |
| **`palimtex` CLI** (`packages/cli`) | Headless JSON CLI for comments, proposals, staging sessions, renders, checkpoints, Redline comparisons, and venue submission exports. | [Guide](docs/guide.md#install-the-standalone-palimtex-cli--palimtex-review-skill) · [CLI Quickstart](docs/quickstart-m1.md) |
| **`palimtex-review` Skill** (`skills/palimtex-review-skill`) | Companion Agent Skill enforcing safe, zero-mutation review workflows for external coding agents. | [Skill README](skills/palimtex-review-skill/README.md) |

## Build from Source

Requires **Node.js `>= 20`**, `npm`, and (for compiling PDFs and full tests) TeX Live / MacTeX (`latexmk`, `latexdiff`, `synctex`) plus poppler `pdftotext`.

```bash
git clone https://github.com/wyc79/palimtex.git
cd palimtex
npm install
npm run build                          # core, CLI, webviews, extension
npm run start:app -- /path/to/paper    # build and run desktop app
npm run package:app                    # build PalimTeX.app (-- --dmg for DMG/zip)
npm run package:vsix                   # build palimtex.vsix
npm run install:skill                  # install palimtex-review skill locally
npm run check                          # typecheck, lint, format check, vitest
```

## Documentation & License

- [User & Developer Guide](docs/guide.md) — shortcuts, VS Code install options, workflow details, synced folders, repo layout, and scripts.
- [System Architecture](docs/architecture/system-design.md) · [Desktop App Plan](docs/plans/desktop-app-plan.md) · [MVP Roadmap](docs/plans/mvp-plan.md) · [Live Status](docs/status.md) · [Known Failures](docs/known-failures.md).
- Licensed under [MIT](LICENSE).
