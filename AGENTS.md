# AGENTS.md

Guidance for AI agents (and people) working in this repo.

## What this is

PalimTeX is a local-first, dual-surface LaTeX review and editing system—combining the **PalimTeX desktop app** (`packages/app/`, Electron, Mac preview `app-v0.1.2`), a **VS Code extension** (Document View + PDF View + Unified Review Sidebar + Review Threads + History), a headless local CLI (`palimtex`), and a companion agent skill (`palimtex-review`) over one shared TypeScript review core (`@palimtex/core`). All work follows the phased roadmap in [docs/plans/mvp-plan.md](docs/plans/mvp-plan.md), the desktop app plan in [docs/plans/desktop-app-plan.md](docs/plans/desktop-app-plan.md), the architecture in [docs/architecture/system-design.md](docs/architecture/system-design.md), and the research baselines under [docs/research/](docs/research/). Check [docs/status.md](docs/status.md) for live milestone and task progress.

## Layout: folder catalogues

Each code folder has a catalogue: an `AGENTS.md` of at most 60 lines saying what the folder owns (and which neighbour owns nearby jobs), where each file and its main functions are, what it may depend on, how to test it, and the rules for changing it. **Before adding anything (a helper, store, parser, fixture, test suite, command or setting), read the catalogues of the folders the task touches and extend what is there.**

| Folder | Catalogue |
|---|---|
| `packages/core/src/` | [core/src](packages/core/src/AGENTS.md): pure TypeScript review core (`@palimtex/core`): events, source ops, anchors, revisions, transactions, sessions, history, LaTeX index, verify and render, project and roots |
| `packages/core/src/pdf/` | [core/src/pdf](packages/core/src/pdf/AGENTS.md): PDF builds and archive, render folder, Redline/Proposed changes, SyncTeX, PDF annotations, native PDF notes |
| `packages/core/src/snapshots/` | [core/src/snapshots](packages/core/src/snapshots/AGENTS.md): stored versions: build snapshots, the content-addressed blob store, daily text versions, finding, listing and restoring versions |
| `packages/core/src/submission/` | [core/src/submission](packages/core/src/submission/AGENTS.md): submission profiles and Export Submission Copy: flattening, bibliography, figure checks, the proof against the Original PDF |
| `packages/core/src/references/` | [core/src/references](packages/core/src/references/AGENTS.md): cited references' PDFs: `bib_pdfs/` and shared folders, the six states, text by page, the check of quoted words |
| `packages/core/test/` | [core/test](packages/core/test/AGENTS.md): core tests, core known-failure scenarios, and this catalogue check |
| `packages/cli/` | [cli](packages/cli/AGENTS.md): the `palimtex` CLI (thin JSON wrapper over core) and its tests |
| `packages/extension/` | [extension](packages/extension/AGENTS.md): bundling, media, and every contributed command and setting |
| `packages/extension/src/` | [extension/src](packages/extension/src/AGENTS.md): VS Code host: Document View, PDF View, sidebar host, Send to Agent's launch, setup, render folder |
| `packages/extension/src/settings/` | [extension/src/settings](packages/extension/src/settings/AGENTS.md): the Settings page, its Reference PDFs section, and the page What Tidying Moved |
| `packages/extension/src/sidebar/` | [extension/src/sidebar](packages/extension/src/sidebar/AGENTS.md): the review sidebar's snapshot, protocol and webview: comment threads, Send to Agent's list, the Review Threads page |
| `packages/extension/test/` | [extension/test](packages/extension/test/AGENTS.md): host tests with a faked `vscode` module, extension known-failure scenarios |
| `packages/webview-doc/` | [webview-doc](packages/webview-doc/AGENTS.md): Document View webview (ProseMirror projection, suggesting, figures) and its tests |
| `packages/webview-pdf/` | [webview-pdf](packages/webview-pdf/AGENTS.md): PDF View webview (PDF.js, overlays, selection, reader mode) and its tests |
| `packages/app/` | [app](packages/app/AGENTS.md): the desktop app (Electron, Mac first, Windows-ready) running the unchanged extension on its own VS Code API layer; build, start, tests |
| `packages/app/src/` | [app/src](packages/app/src/AGENTS.md): the app's main process, preload, extension host start-up, webview bootstrap, the messages between them, per-OS code |
| `packages/app/src/agent/` | [app/src/agent](packages/app/src/agent/AGENTS.md): the app's built-in agent: conversations, tools over the CLI, instructions, sub-agents, Pi |
| `packages/app/src/host/vscode/` | [app/src/host/vscode](packages/app/src/host/vscode/AGENTS.md): the app's `vscode` module: documents, settings, webviews, editors, quick input, terminals |
| `packages/app/src/shared/` | [app/src/shared](packages/app/src/shared/AGENTS.md): what the app's parts share: the messages between them, shortcuts, ⌘F, names and settings both sides read |
| `packages/app/src/speech/` | [app/src/speech](packages/app/src/speech/AGENTS.md): speech recognition on this computer (experimental): the models' files, the process one runs in, putting the paper's words right |
| `packages/app/src/workbench/` | [app/src/workbench](packages/app/src/workbench/AGENTS.md): the app window's page: one paper per window, Paper/Files left panel, Document/PDF/Source view, right panel (Review, Agent, To-dos, History, Terminal; Threads and Output when opened), source editor, formatted notes, palette |
| `scripts/webview-scenarios/` | [webview-scenarios](scripts/webview-scenarios/AGENTS.md): headless Chrome scenarios for the bundled webviews |
| `scripts/vscode-scenarios/` | [vscode-scenarios](scripts/vscode-scenarios/AGENTS.md): the built extension run inside a real VS Code on temporary fixture copies |
| `tests/fixtures/` | [fixtures](tests/fixtures/AGENTS.md): invented LaTeX projects used by the tests, and which suites use each |

Not catalogued: `docs/` (plans, research, status and the known-failures list; records, read directly) and `skills/palimtex-review-skill/` (structured by its own `README.md`).

**Upkeep:** a commit that adds, removes, renames or changes the job of a file updates its folder's catalogue in the same commit, whether or not the task's file list names the catalogue. `packages/core/test/catalogues.test.ts` (part of `npm run check`) fails when a file is missing from its catalogue, a catalogue names a path that does not exist, a fixture folder is not listed, or a catalogue grows past 60 lines (split it into a subfolder catalogue and add that to the index).

## Toolchain & checks

- **Runtime & modules:** Node.js `>=20`, npm workspaces, ESM with `NodeNext` (`"type": "module"`). All relative imports inside TypeScript source must use `.js` extensions (e.g. `import { sha256 } from '../util/hash.js'`).
- **Standard checks:** Run `npm run check` (`tsc -p tsconfig.json` + `eslint .` + `prettier --check .` + `vitest run`) and `npm run build` (`tsc -b packages/core packages/cli packages/webview-doc packages/webview-pdf packages/extension && npm run bundle:extension`). Use `npm run build:app`, `npm run start:app -- <folder>`, and `npm run package:app` for the desktop app, `npm run install:skill` to install/update `palimtex-review`, and `npm run format` to auto-format. The vitest suites compile with TeX Live (`latexmk`, BibTeX, biber, `latexdiff`, `synctex`) and need poppler's `pdftotext` on PATH (the submission export tests expect their proof to compare each page's words; without it they fail).
- **Test workers and synchronous runs:** `vitest.setup.ts` (loaded before every test file) lets each vitest worker's event loop run before and after every test, and fails a test that alone blocks it for more than 30 s. Vitest fails the whole run with `Timeout calling "onTaskUpdate"` when a worker cannot read its replies for 60 s, and synchronous CLI spawns and builds in a row used to add up to that (44 CLI tests blocked one worker for 58–61 s). A test that runs many builds awaits them (`renderPdfAsync`, `runLatexCompile`, async `spawn`) or is split, rather than raising the limit.
- **This computer's folder in tests:** PDFs PalimTeX does not track are recorded in the user's data folder (`~/Library/Application Support/PalimTeX` on macOS). `vitest.machine-dir.ts` gives each test file its own temporary one through `PALIMTEX_MACHINE_DIR` (CLI runs a test starts inherit it), and the real VS Code runner gives its run one; a test that counts records sets a fresh one itself.
- **Known failures:** Every user-reported failure is replayed with variants in [docs/known-failures.md](docs/known-failures.md) (CLI, core and extension scenarios run in `npm run check`; webview scenarios run with `npm run build && npm run test:webview`, which needs Chrome). Add an entry and scenarios for every new report, with invented content only: never real manuscript text, file names, paths, or personal details.
- **Real VS Code scenarios:** `npm run build && npm run test:vscode` launches the built extension in a real VS Code (pinned version downloaded into the git-ignored `.vscode-test/`, or `VSCODE_EXECUTABLE`; throwaway profile, other extensions disabled) and runs `scripts/vscode-scenarios/` against temporary fixture copies with real latexmk. It needs a display and opens a window, so like `test:webview` it is not part of `npm run check`; run it when a change touches activation, commands, custom editors, webviews or renders.
- **Fixture compilation:** Verify `tests/fixtures/basic-paper` only in a temporary copy (e.g. `/tmp/bp` with `latexmk -pdf -synctex=1 -interaction=nonstopmode main.tex`). Never leave TeX build artifacts in the repo.
- **Environment notes:** On this macOS setup, `/usr/bin/git` hits an `xcode-select` error inside the sandbox; use `/Library/Developer/CommandLineTools/usr/bin/git` (git writes to `.git/` require running outside the sandbox). `npm install` also requires network access.

## Branch workflow

- Work on one branch per task from `main`: `m1/t1.N-<slug>` for milestone tasks or `docs/<slug>` for documentation updates.
- Keep `npm run check` green before committing.
- Merge into `main` with `--no-ff` (`Merge <branch>`) and delete the merged branch (`git branch -d <branch>`).
- Never commit directly to `main` outside initial doc setup, and push, publish, or change licensing only when explicitly asked.

## How to work

- **Reuse before writing new.** Before adding a helper, store, parser, validator, fixture or script, read the catalogues of the folders involved and search existing modules (especially `@palimtex/core`), then extend them. Write something new only when the existing code cannot cover the job, and explain why in your report. Keep one pipeline per job and one interface for similar mechanisms (for example, manual Suggesting edits, structured agent proposals, and isolated staging-workspace captures all produce `Revision` objects through `@palimtex/core`). If a task's file list excludes the file holding what should be reused, stop and ask for it to be added.
- **Modular design & one-way dependencies.** Each responsibility has one owner module behind a small interface. Dependencies point one way: VS Code extension / Webviews / CLI / Skill → `@palimtex/core`. Keep `@palimtex/core` free of VS Code, DOM, and LLM dependencies so it builds and tests headlessly.
- **Core invariants:**
  - Never mutate canonical `.tex`, `.bib`, or project image files outside explicit human acceptance: a person's own, or an agent's on the person's instruction, recorded as the agent on their behalf with the words quoted (`--actor-kind agent --on-behalf-of --instruction`; a project can turn this off with `review.delegatedDecisions: "off"`), or direct Editing mode.
  - Preserve lossless block and inline partitioning (`blocks.map(b => b.raw).join('') === source` and `tokens.map(t => t.raw).join('') === text`), guarded by `fast-check` property tests.
  - Allocate all IDs (`R001`, `C001`, `REV-001`, `BATCH-001`, `ANC-0001`, `SES-001`) inside `transact` under `palimtex/state/events.lock`.
- **Verify in proportion.** Write tests for real behavior and edge cases, add property tests for invariants, and run `npm run check` before merging.
- **Build in waves.** Give each item one implementer and one focused review (what was asked for, and nothing made worse than `main`), then merge it once `npm run check` and the scenario suites it touches pass. A review may send a branch back once; a second check is made only when the fault loses or miswrites the paper's text in ordinary use. Write every other finding to a list instead of holding the branch, rare cases with how to replay them, and join branches that change the same files early. Once every feature is in, sort the list by cause and fix each group together, looking first for one cause behind several. Before a release, run one hardening wave on the whole and work through the list; the same rules hold in it. Review until clean only for a fix that goes straight to users.
- **Always end with a human-readable summary & measured numbers only.** After finishing any task, always return a brief, human-readable summary to the user—leading in plain language with what changed and why it matters, using short sections/tables, citing only directly measured results/timings (stating plainly when something was not measured), and naming the next step.
- **Keep status current.** Update [docs/status.md](docs/status.md) and decisions in [docs/plans/mvp-plan.md](docs/plans/mvp-plan.md) as tasks merge.
