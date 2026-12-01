# AGENTS.md

Guidance for AI agents (and people) working in this repo.

## What this is

PalimTeX is a local-first, dual-surface LaTeX review and editing system—combining a VS Code extension (Document View + PDF View + Unified Review Sidebar), a headless local CLI (`palimtex`), and a companion agent skill (`palimtex-review`) over one shared TypeScript review core (`@palimtex/core`). All work follows the phased roadmap in [docs/plans/mvp-plan.md](docs/plans/mvp-plan.md), the architecture in [docs/architecture/system-design.md](docs/architecture/system-design.md), and the research baselines under [docs/research/](docs/research/). Check [docs/status.md](docs/status.md) for live milestone and task progress.

## Layout & existing utilities to reuse

- `packages/core/src/`: Pure TypeScript core (`@palimtex/core`, zero VS Code/DOM/LLM dependencies), re-exported from `packages/core/src/index.ts`:
  - `project/index.ts`: `findProjectRoot`, `discoverRootTex`, `stripComments`, `buildTexGraph`, `initProject`, `ProjectError`.
  - `events/index.ts`: `readEvents`, `verifyChain`, `withEventLock`, `transact`, `projectState`, `createInitialState`, `nextId`, `LockError`, `EventLogError`.
  - `source/partition.ts`: `partition` (lossless contiguous block scanner).
  - `source/inline.ts`: `tokenizeInline` (lossless inline math/cite/ref/label/format/macro/escape/comment tokenizer).
  - `source/ops.ts`: `makeOp`, `validateOp`, `applyOps`, `invertOp`, `locateTextAnchor`, `rangesOverlap`, `rebaseOp`, `OpError`.
  - `anchors/index.ts`: `createSourceAnchor`, `anchorFromLineRange`, `createPdfAnchor`, `createPdfOnlyAnchor`, `rebaseAnchor`, `findEnclosingSectionId`.
  - `revisions/index.ts` & `revisions/types.ts`: `startRound`, `completeRound`, `createComment`, `replyComment`, `resolveComment`, `reopenComment`, `promoteHighlightToComment`, `isHighlightComment`, `isActionableComment`, `proposeRevisions`, `validateProposalInputs`, `rejectRevision`, `supersedeRevision`, `amendPendingRevision`, `formatRevisionDiff`, `detectRevisionConflicts`, `detectOverlappingComments`, `getDependencyGroup`, `ReviewError`.
  - `latex/index.ts` & `latex/commands.ts`: `buildLatexProjectIndex`, `detectLatexPackages`, `discoverProjectBibliography`, `discoverProjectLabels`, `parseBibtexEntries`, `parseCitationCommand`, `formatCitationCommand`, `parseReferenceCommand`, `formatReferenceCommand`, `formatCitationDisplay`, `searchBibEntries`, `searchLabelEntries`.
  - `transactions/index.ts`: `stageAsset`, `referenceExistingAsset`, `checkUnsavedBuffers`, `acceptRevisions`, `recoverIncompleteTransaction`, `TransactionError`, `SimulatedCrashError`.
  - `sessions/index.ts`: `startSession`, `getSessionStatus`, `captureSession`, `discardSession`, `SessionError`.
  - `history/index.ts`: `searchHistory`, `getHistoryItem`, `buildContextBundle`, `wrapUntrustedData`, `extractKeywords`.
  - `verify/index.ts`: `verifyProject` (cite/ref/asset/malformed checks + optional shadow `latexmk`).
  - `util/hash.ts` & `util/canonical-json.ts`: `sha256`, `canonicalJson`.
- `packages/cli/src/`: Thin CLI wrapper (`@palimtex/cli`, `commander`, JSON envelope `ok`/`fail` + `EXIT_CODES` from `@palimtex/core`): `init`, `status`, `round`, `comments`, `revisions`, `batch`, `session`, `history`, `context`, `verify`, `recover`, `render`.
- `packages/webview-doc/src/`: Pure + browser Document View surface (`@palimtex/webview-doc`, `prosemirror-*`, `katex`): `protocol.ts`, `schema.ts`, `projection.ts`, `preview.ts`, `inline-views.ts`, `snippet-editor.ts`, `command-catalog.ts`, `command-composition.ts`, `parameter-picker.ts`, `structural-decorations.ts`, `editing.ts`, `suggesting.ts`, `figures.ts`, `popover.ts`, `styles.css`, `webview.ts`.
- `skills/palimtex-review-skill/`: `wyc79/skill-skill`-structured companion Agent Skill (`README.md`, `LICENSE`, `.gitignore`), installable `palimtex-review/` (`SKILL.md`, `references/`, `assets/AGENTS-template.md`), and `evals/` (`requirements.md`, `evals.json`, `trigger_queries.json`, `profiles/`, `grade.mjs`).
- `packages/extension/src/`: VS Code Extension Host (`@palimtex/extension`, `esbuild` bundle to `dist/`): `extension.ts`, `buffer-sync.ts`, `event-watcher.ts`, `outline.ts`, `workspace-bridge.ts`, `figure-bridge.ts`, plus `scripts/bundle.mjs`.
- `tests/fixtures/`:
  - `basic-paper/`: Compiling 2-column multi-file manuscript (6 sections + `references.bib` + `figures/*.png` + duplicated paragraph for ambiguity tests).
  - `cjk-paper/`: CJK + emoji (`xeCJK`) fixture.
  - `malformed/`: Unbalanced braces, unclosed environment, stray delimiters.
  - `two-doc-paper/`: Main text + separate supplement in `src/` with a local class, figure subfolders, a backup folder, and an unconnected `.bib` (invented content; used by the known-failure scenarios).
- `docs/`: Research (`competitive-analysis.md`, `technical-feasibility.md`, `naming.md`), architecture (`system-design.md`), and execution plan (`mvp-plan.md`).

## Toolchain & checks

- **Runtime & modules:** Node.js `>=20`, npm workspaces, ESM with `NodeNext` (`"type": "module"`). All relative imports inside TypeScript source must use `.js` extensions (e.g. `import { sha256 } from '../util/hash.js'`).
- **Standard checks:** Run `npm run check` (`tsc -p tsconfig.json` + `eslint .` + `prettier --check .` + `vitest run`) and `npm run build` (`tsc -b packages/core packages/cli packages/webview-doc packages/extension && npm run bundle:extension`). Use `npm run format` to auto-format.
- **Known failures:** Every user-reported failure is replayed with variants in [docs/known-failures.md](docs/known-failures.md) (CLI, core and extension scenarios run in `npm run check`; webview scenarios run with `npm run build && npm run test:webview`, which needs Chrome). Add an entry and scenarios for every new report, with invented content only: never real manuscript text, file names, paths, or personal details.
- **Fixture compilation:** Verify `tests/fixtures/basic-paper` only in a temporary copy (e.g. `/tmp/bp` with `latexmk -pdf -synctex=1 -interaction=nonstopmode main.tex`). Never leave TeX build artifacts in the repo.
- **Environment notes:** On this macOS setup, `/usr/bin/git` hits an `xcode-select` error inside the sandbox; use `/Library/Developer/CommandLineTools/usr/bin/git` (git writes to `.git/` require running outside the sandbox). `npm install` also requires network access.

## Branch workflow

- Work on one branch per task from `main`: `m1/t1.N-<slug>` for milestone tasks or `docs/<slug>` for documentation updates.
- Keep `npm run check` green before committing.
- Merge into `main` with `--no-ff` (`Merge <branch>`) and delete the merged branch (`git branch -d <branch>`).
- Never commit directly to `main` outside initial doc setup, and push, publish, or change licensing only when explicitly asked.

## How to work

- **Reuse before writing new.** Before adding a helper, store, parser, validator, or script, search existing modules (especially `@palimtex/core`) and extend them. Write something new only when the existing code cannot cover the job, and explain why in your report. Keep one pipeline per job and one interface for similar mechanisms (for example, manual Suggesting edits, structured agent proposals, and isolated staging-workspace captures all produce `Revision` objects through `@palimtex/core`). If a task's file list excludes the file holding what should be reused, stop and ask for it to be added.
- **Modular design & one-way dependencies.** Each responsibility has one owner module behind a small interface. Dependencies point one way: VS Code extension / Webviews / CLI / Skill → `@palimtex/core`. Keep `@palimtex/core` free of VS Code, DOM, and LLM dependencies so it builds and tests headlessly.
- **Core invariants:**
  - Never mutate canonical `.tex`, `.bib`, or project image files outside explicit human acceptance (or direct Editing mode).
  - Preserve lossless block and inline partitioning (`blocks.map(b => b.raw).join('') === source` and `tokens.map(t => t.raw).join('') === text`), guarded by `fast-check` property tests.
  - Allocate all IDs (`R001`, `C001`, `REV-001`, `BATCH-001`, `ANC-0001`, `SES-001`) inside `transact` under `palimtex/state/events.lock`.
- **Verify in proportion.** Write tests for real behavior and edge cases, add property tests for invariants, and run `npm run check` before merging.
- **Always end with a human-readable summary & measured numbers only.** After finishing any task, always return a brief, human-readable summary to the user—leading in plain language with what changed and why it matters, using short sections/tables, citing only directly measured results/timings (stating plainly when something was not measured), and naming the next step.
- **Keep status current.** Update [docs/status.md](docs/status.md) and decisions in [docs/plans/mvp-plan.md](docs/plans/mvp-plan.md) as tasks merge.
