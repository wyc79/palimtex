---
name: cli
description: The headless palimtex command-line tool, a thin commander wrapper over the shared core that prints JSON envelopes; look here to add or change a CLI command or its tests.
depends: @palimtex/core, commander
---

## Owns / does not own

Owns command parsing, option handling, the JSON ok/fail envelope and exit codes for the palimtex bin.
Review logic, state, renders and file writes belong to packages/core; the agent workflow that drives this CLI is the palimtex-review skill in skills/palimtex-review-skill.

## What is where

- `package.json`: package manifest; the palimtex bin points at the built index
- `tsconfig.json`: composite build of src into dist; references core
- `src/index.ts`: the whole CLI: builds the commander program with global --project and --pretty, runs each action through core and prints the envelope (`createProgram`)
- `test/cli.test.ts`: end-to-end runs of the built CLI: PDF history and cleanup, roots, PDF comments, main plus supplement setup, exit code 4 outside a project, the full review workflow with the --human-confirm guard (a batch accepted twice), sessions, history, verify, PDF annotation import, unsaved buffers in status, to-dos (`--suggest-todo`, `todos list` by document, status counts, to-dos saved in PDFs), text versions (status and render take the day's version, versions list, render --from-version, palimtex --version, archive configure --text-days), checkpoints (add with PDFs built, --from-build, people-only actions, the automatic one on the first command after days away with its stderr notice, its PDFs filled by the next render, configure), Redline against an earlier version (render --against a folder or a build, refusals), Export Submission Copy (`export` into submission/<profile>-<date>, `--check` on the copy, refusals; run without blocking the worker)
- `test/known-failures.test.ts`: replays user-reported failures catalogued in docs/known-failures.md through the spawned CLI on the two-doc-paper fixture, each with variants
- `test/m4-skill.test.ts`: checks the palimtex-review skill layout, references and evals, then runs headless demos through its grader (also a submission export graded against flattening the project in place)
- `test/smoke.test.ts`: in-process `createProgram`: init a temp project and read the status envelope

Command groups in the index: init; status; round (start, complete, list); comments (list, get, add, reply, resolve, reopen); todos (list, read-only: people create to-dos and mark them done); revisions (list, show, validate, propose, accept, reject); batch (list, show, accept); session (start, status, capture, discard); history (search, get); context; verify; roots (list, set, history); bib (connect); recover; render (with --from-version to rebuild a stored text version or checkpoint, --against for a Redline against an earlier version; also builds pending checkpoint PDFs); export (--profile, --root, --out, --redline-against; --check re-checks a copy); versions (list); checkpoint (add, list, rename, keep, delete, configure); pdf (notes, import-annotations, history, info, context, archive status, configure, cleanup); consolidate. A preAction hook takes the automatic return checkpoint before any command and says so on stderr.

## Depends on / used by

Imports only @palimtex/core and commander. Used by people and agents as the palimtex command, by the palimtex-review skill, and by the tests here.

## Build and test

`npm run build` (tsc -b); one file: npx vitest run packages/cli/test/<file>; full suite `npm run check`. The root vitest global setup builds core and CLI once, since most tests spawn the built CLI. Those spawns are synchronous: the root `../../vitest.setup.ts` lets the worker answer vitest between tests and fails a test that blocks it for over 30 s, so split or await a test that runs many renders.

## Rules when changing here

- Keep the CLI thin: new behaviour goes into @palimtex/core and is called from here; no parallel pipeline.
- Every action goes through runAction, so output is one ok or fail envelope with an exit code from EXIT_CODES; a new core error class needs a branch in `mapError`.
- Accepting into canonical files (revisions accept, batch accept) requires --human-confirm.
- Relative imports use .js extensions; every new user-reported failure gets scenarios with variants in the known-failures suite.
