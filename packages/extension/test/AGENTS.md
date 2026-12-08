---
name: extension/test
description: Vitest suites for the VS Code Extension Host (activation, PDF View, renders, setup, sidebar, Settings page) with a faked vscode module; look here to test or replay a bug in the extension.
depends: ../src modules, @palimtex/core, @palimtex/webview-doc and @palimtex/webview-pdf types, vitest, pdf-lib
---

## Owns / does not own

Owns the extension tests and the fake VS Code host they share. The code under test is in ../src (own catalogue).
Fixtures live in tests/fixtures/ at the repo root (own catalogue); browser webview scenarios live in scripts/webview-scenarios and real VS Code scenarios in scripts/vscode-scenarios at the root.

## What is where

- `activation.test.ts`: activation and ordinary commands create no project state until setup is accepted; declined setup blocks PDF and sidebar actions; a PDF pin or a click in Document View reveals its sidebar card (the sidebar opened first if never shown), the sidebar's edit, reply, highlight, bulk and Dictate actions, a suggestion's Edit and accepting it (its unsaved file saved first), a reader-mode PDF's notes group; dirty buffers; find in both views; Render PDF compiles the open file's own document and shows steps, step times and Cancel; Redline Against Earlier Version… (document and version picked, or passed; what its list offers); right-click Add Checkpoint… for the view's project; Export Submission Copy… (profile and document picked or passed, progress, the report and Open Folder, a refusal shown); Jump to Raw LaTeX Source from Document View; a Document View suggestion sync answered after its state update with what it stored, also when refused (D9); the three views opened through activation (jump to source; accepting a batch from the sidebar, whichever view is in front); the automatic checkpoint taken on activation or when the sidebar first shows a project, and Add Checkpoint… from the palette
- `checkpoints.test.ts`: the automatic return checkpoint on a project's first touch (notice, text changed, never outside a set-up project, once per absence), checkpoint PDFs built in the background (also those the CLI left pending; failures said), Add Checkpoint… and Save as checkpoint with input boxes; no project file read synchronously
- `bulk-review.test.ts`: `runBulkReview` resolves without asking, deletes, accepts or rejects only after confirmation, and skips items that no longer apply
- `comment-drafts.test.ts`: comment drafts kept by the host (D21): per scope in workspace storage (an emptied scope removed, the newest 200 kept, in memory without storage); PDF View given its drafts before its PDF and again after it was closed and opened; Document View and the sidebar given theirs again after the window reloads; none in the project's files
- `compile-manager.test.ts`: LaTeX Workshop recipe detection and shell-escape stripping, Workspace Trust, the compile config built from both, debounced and cancelled shadow builds (also by the caller's signal), build selection and viewer leases
- `figures.test.ts`: figure insertion in Suggesting and Editing modes, figure card edits, image and table path resolution (multi-folder and per-document `\graphicspath`), pending figure images
- `host.test.ts`: buffer registry, event tailing, outline (supplement-only files), source ops to line/column edits, live and external edits judged as on opening (moved, changed, dependent suggestions), dictation commands, daily text versions after saves (delay, one run a minute, on stop), and the manifest's commands, keybindings, settings and right-click menus (Add To-do ▸, PalimTeX Settings…, Add Checkpoint… but not for reader-mode PDFs; Export Submission Copy… in the palette; no submenu twice in one menu, D12)
- `known-failures.test.ts`: replays user-reported failures catalogued in docs/known-failures.md through the PDF View host on the two-doc-paper fixture, each with variants (D2: each document's PDF draws only its own comments, and the sidebar lists them by document; D4 v7–v8: daily text versions on save give up on a table file that stalls or is cloud-only without blocking the host, with a faked `node:fs`; #15 and D1 bulk buttons driven on the sidebar; D8: the whole extension activated on the fake, with a section and a SyncTeX file that do not download (faked `node:fs` and `node:child_process`): the host keeps turning while comments, keystrokes, deletes, builds and opening the views run, one update per change, nothing read or rebuilt again, no build from a suggestion, repeated requests recorded once, the slow-step log, the sidebar staying on the project in front; D27 v7: an ambiguous PDF comment's passages listed on its card, one chosen there re-anchors it, its badge and Document View following; D24: a Resolved card saying an agent accepted on the person's behalf, quoted; D25: a suggestion typed in by hand and saved, already applied and closed from the sidebar, skipped by Accept all and batch accept)
- `pdf-history.test.ts`: PDF View version history, pinning and cleanup (stored versions nothing uses too; a pinned and an open PDF keep theirs), daily text versions and Rebuild this version, checkpoints in History (open, rebuild, Save as checkpoint), Redline against this version (built apart, shown named), Redline, Proposed PDF auto-refresh (turned on), PDF comment records, dictation, the sidebar's bulk actions, reader mode (its notes listed in the sidebar, pins revealing their cards)
- `pdf-replace.test.ts`: PDF View Replace proposes one suggestion for a resolved selection, or refuses with its own message (build, selection, moved text, overlap, missing file, linked folder)
- `pdf-overlays.test.ts`: `resolvePdfOverlaysForState` places source, PDF-only and revision pins via SyncTeX; to-do pins and suggestions, also from reader-mode notes; none for resolved comments, done to-dos, settled suggestions (D10) or ones already in the file (D25)
- `project-initialization.test.ts`: existing projects recognised; setup only after consent; main and supplement question; one consent prompt for concurrent callers
- `refresh-stable-copy.test.ts`: `npm run refresh:extension`'s copy step in an invented repo with stand-in `git` and `code`: only the shipped files copied, named by commit (`-modified`, or date and time without git), the same commit refreshed in place, older copies listed, nothing made without a complete build; a project opened through `code` on PATH, the VS Code app's own command line when PATH has none (the owner's setup), or PALIMTEX_CODE, and what is missing or failed said
- `render-folder.test.ts`: one-time render folder setup, moves only after confirmation, continue or cancel an interrupted move, organize, outside folders refused
- `root-documents.test.ts`: main and supplement picker in one pop-up; latest-only PDF history and bibliography connection commands
- `settings.test.ts`: Settings page host: document roles, PDF history, archive rules, Daily text versions (days) and cleanup saved to the project (builds kept meanwhile reported; stored versions nothing uses offered, a checkpoint's kept), Text Versions (checkpoints renamed, kept, deleted after asking; automatic checkpoint settings), submission profiles (the default one, added, saved, refused) and Export…, personal settings saved to VS Code
- `sidebar.test.ts`: `buildSidebarSnapshot` gathers round, comments by surface, batches, conflicts, verify and history; captured figure cards; to-do counts and labels, where each card is from, From another PDF, where a card click goes; documents listing each comment, highlights apart, Reopen on closed ones, a reader-mode PDF's notes; suggestions' group, conflict reasons, editable text and documents, anchor badges (D6); settled suggestions, accepted too, for the Resolved group (D10); duplicate and related comments not conflicts (D13, D28)
- `support/sidebar-view.ts`: the review sidebar on one project driven as its webview would, over the recording fake (`openSidebar`, `RecordingSidebar`)
- `support/vscode-pdf-host.ts`: recording fake of the vscode API for PDF View host tests, including progress notifications with Cancel, output channel lines, input boxes answered from a queue, context keys set and the active panel; also what `activate` registers (custom editors, the sidebar view, commands, settings, text document events) (`vscodeModule`, `vscodeState`, `resetVscodeState`, `dictationModule`, `RecordingPanel`, `RecordedProgress`)

## Depends on / used by

Imports the modules in ../src directly (vitest aliases the workspace packages to their src). Run by the root vitest config.

## Build and test

One file: npx vitest run packages/extension/test/<file>. Full suite: `npm run check`. Bundle: `npm run build`. Webview scenarios: `npm run test:webview` (needs Chrome, after a build). The built extension in a real VS Code: `npm run test:vscode` (after a build).

## Rules when changing here

- Tests fake the vscode module with vi.mock; PDF View host tests reuse the recording fake in support rather than writing another.
- Work in temporary copies of fixtures and remove them after each test; leave no TeX build output in the repo.
- Use invented content only: never real manuscript text, file names, paths or personal details.
- Every new user-reported failure gets an entry in docs/known-failures.md and scenarios with variants in the known-failures suite.
