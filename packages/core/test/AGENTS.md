---
name: core/test
description: Vitest suites for `@palimtex/core`, the core known-failure scenarios, and the folder-catalogue check; look here before adding a core test so it joins the suite that already covers that behaviour.
depends: `@palimtex/core` (aliased to its source), a few direct imports from `../src/`, `vitest`, `fast-check`, `pdf-lib`, Node built-ins
---

## Owns / does not own

Owns tests of core behaviour, the replay of core-level user-reported failures, and the catalogue check.
CLI and extension tests live in those packages; fixture projects live in `../../../tests/fixtures/` (own catalogue); the failure list lives in the docs folder.

## What is where

**Core state and source**
- `smoke.test.ts`: schema version, exit codes, envelopes, `sha256Pure` matching `sha256`; sizes, counts and error text for people; local days beside UTC times (`withLocalDates`, set `TZ`). `atomic-file.test.ts`: atomic writes retry Windows rename contention but not other errors
- `events.test.ts`: event log hash chain, schema-1 replay, PDF build streams, truncated tail, stale and live locks, concurrent writers, replay timing, per-user streams
- `project.test.ts`: config migration, comment stripping (one line, whole files, offset-keeping), root discovery and ambiguity, include graph (missing inputs, cycles, `\input` without braces, with a fast-check property), init, nested palimtex folders
- `project-roots.test.ts`: main and supplement roots (discovery, recording, verify across documents; submission copies never documents and left out of builds), latest-only documents, connecting bib files, several main documents, a file's root document (`findRootTexForFile`), PDF quote fallback across the supplement
- `source.test.ts`: lossless partitioner and inline tokenizer on all fixtures, malformed input, definitions as one block and braces balanced across blocks (D26), CRLF, fast-check lossless and op properties, offset to line and character, op validation and rebase, partition timing
- `snapshots.test.ts`: source snapshot dedupe and identity (figures included), commented-out images left out, recorder inputs (and the .bib and .bst BibTeX or biber read), generated TeX, hash checks of schema-1 copies and blobs, traversal and junction escapes; blob store properties (byte-identical round trip, one blob per content, write-once), figures stored once, restoring a version
- `text-versions.test.ts`: daily text versions (one per document per day, only on changes, no events, file hashes reused), cleanup of expired versions and unused blobs (also after a render; the plan counts them), rebuilding a stored version (its own figures and references, current files named, latest PDF untouched), finding and listing versions, the non-blocking reader kept between VS Code updates (D8). `checkpoints.test.ts`: checkpoints (events and CKP IDs, names, people-only rename, Keep and delete), a kept build of the same text reused, PDFs built, failed or attached later, protection from every cleanup, from a past build (pinned), the automatic return checkpoint (injected clock, once per absence, setting, never in a folder not set up, text changed since, the cap and what pruning frees), resolving and listing them

**Review workflow and compile**
- `revisions.test.ts`: anchor rebasing, comment and revision lifecycles, no canonical mutation, op checks, overlaps (duplicate, related (D28) or contradictory comments), dependency groups, comment edit, reanchor and delete, supersede, checks against saved or unsaved text, status tests; D25: a suggestion already in the file (already applied, closed, pending again once taken out); D13: proposal ops placed from their text (UTF-16 offsets, insertions by context, ambiguity naming lines), invisible characters, the dry run and its round
- `todos.test.ts`: to-dos as comments (types, anchors that follow edits, done and reopen), people-only guards, agents' suggested types (field and older prefix), Make To-do, the note markers agent proposals and captures may not add (and legitimate LaTeX they may). `review-loop.test.ts`: comment threads from recorded events (order, the change, decisions), Send to Agent's unsent rule, requests and their refusals (D31), and a fast-check property (each event once per comment it concerns, threads in log order)
- `transactions.test.ts`: asset staging, WAL crash rollback and recovery, existing-asset protection, unsaved-buffer and human-only guards, overlapping accepts refused, multi-file dependency commits, accepting a batch; D24: an agent deciding on a person's quoted instruction, its refusals and the project setting
- `sessions.test.ts`: staging sessions capture text, bib and binary changes without touching canonical files; render output folders left out; incremental capture, discard, comment links, two-document staging, staging-location safety
- `history-verify.test.ts`: historical snapshot context and replacement checks (stored comments and PDF selections), cross-round history, `verifyProject` findings (incl. `@type(key,` entries, a stale pending suggestion, inputs TeX Live has, an unrecorded draft, duplicate comments, invisible characters) and shadow latexmk, a comment's context (passage first, anchor once), engine detection, proposed render without canonical changes
- `latex-index.test.ts`: BibTeX parsing, bib discovery and duplicate keys, biblatex, cite and ref parse and format, `\includegraphics` and `\graphicspath` parsing, labels after comment lines; pending revision amendment; PDF reading highlights and point anchors
- `latex-runner.test.ts`: latexmk fallback to direct engine passes, explicit compiler kept, same policy async, each run reported, cancel kills the process tree, the first LaTeX errors of a compile, the page count TeX reported (D34)
- `verify-compile-root.test.ts`: verify and render resolve graphics and class files from the root file's folder, where a suggested staged figure goes too
- `render-cloud-placeholders.test.ts`: shadow builds over cloud-only placeholder files (simulated failing copies)
- `render-scratch.test.ts`: where builds compile (project or system temp folder), scratch folders removed after success, failure and cancel, steps reported, kept PDF and SyncTeX of unrecorded builds, a failed build's kept log (D17), SyncTeX of removed folders still mapping, cleanup of leftover scratch folders
- `submission.test.ts`: submission profiles (default, saving, refusals), reading figures (PNG, JPEG, TIFF headers; vector and unknown), figure checks, flattening (`\input` with or without braces, `\include`, `\import`, `\subfile`, `\endinput`, cycles), the cited .bib, the PDF comparison (words per page; no `pdftotext`). `submission-export.test.ts`: Export Submission Copy with real latexmk, BibTeX, biber and pdftotext (basic-paper flattened with its `.bbl`, next free folder; the two-doc-paper supplement apart with its cited .bib, class and failing figures; biblatex; the Redline copied in; a folder per document; `--out` in the project refused; refusals writing nothing; `--check` on a fixed copy; an Original built with errors (malformed) warned with its first errors; TIFF placed apart, failing until a TIFF is put in upload). `support/images.ts`: PNG, JPEG and TIFF figures made at test time

**PDF**
- `pdf-archive.test.ts`: archive retention and protection (the daily-PDF rule only for PDFs from before daily text versions; a rebuilt version never the latest), freshness (a Proposed build checked without copying the project, D8), identical builds as one version, cleanup mode and safety, publication and its recovery
- `render-folder.test.ts`: render folder config and layout, publication recovery, journaled folder moves, setup and Organize, cleanup
- `redline-changes.test.ts`: Redline only with pending changes (its reference list marked, or said to be unmarked), stale copies, `eventsChangeProposedPdf`, `applyRevisionOps` (at once, in order, skip, stop), `proposedChanges` (inserted, replaced and deleted spans in the Proposed text, later steps moving earlier spans, one mark per op, what the build leaves out, D22); `redline-against.test.ts`: Redline against an earlier version with real latexdiff (a stored version, a checkpoint, a build, a folder by file name or relative path, a .tex file, a git ref in a temporary repository; main and supplement apart; reference lists marked or said to be unmarked; the ordinary Redline still the latest and unchanged); `make-original.test.ts`: Make Original on two-doc-paper with real latexmk (the suggestions in the files the Proposed PDF read accepted, the same PDF recorded as the newest Original and the render folder's latest copy, the supplement's suggestion and the comments untouched, an agent refused; refused with nothing accepted when out of date, empty, gone or not a Proposed build; a file changed after the check named and nothing recorded)
- `pdf-synctex.test.ts`: PDF text normalization, lineno filtering, SyncTeX parsing and line-height guard, page counts from a plain or gzipped SyncTeX (D34), shell-escape stripping, real SyncTeX on basic-paper (also without blocking); D27: quotes across line breaks and font commands, two-line titles on a two-doc-paper copy, choosing among candidates
- `pdf-locate.test.ts`: PDF click-to-locate via SyncTeX; nothing for a PDF without SyncTeX. `pdf-annotations.test.ts`: PDF date parsing; external annotation import with SyncTeX anchoring, provenance and dedupe
- `pdf-comment-records.test.ts`: PDF comment records (untracked PDFs, outside paths, build copies by hash), `describeAnchorLocation`, `anchorSpan`, legacy confidence; which document a PDF comment is of (build, viewer, file or folder name, older comments by hash, never palimtex/build) and which comments a document's PDF lists (D2); which document's latest Original copy a PDF file is (D18)
- `native-notes.test.ts`: notes saved inside PDFs: add, list, reply, edit, resolve, delete, bulk delete, changed or signed refusal, one backup, concurrent saves; to-dos in the PDF (keys, prefix, Completed, the one parser, agent tags, Make To-do)

**Repo checks**
- `known-failures.test.ts`: replays user-reported failures catalogued in `../../../docs/known-failures.md` (core scenarios, with variants) on the two-doc-paper fixture, the engine resolver on xelatex-preamble (D15, D16) and local days with TZ empty, set or changed (D19); a faked `node:fs` simulates placeholders and copies that stall or crawl. `catalogues.test.ts`: checks every folder catalogue lists its files (also header, 60-line cap, existing paths, fixture folders, root index)

## Depends on / used by

Tests import `@palimtex/core`, which vitest aliases to the core source (`../src/`). They use the basic-paper, malformed, resume-set and two-doc-paper fixtures (the source suite reads every fixture) and copy them to temp folders before writing.

## Build and test

One file: `npx vitest run packages/core/test/<file>`. Full suite: `npm run check` (typecheck, lint, format, all vitest suites). Vitest global setup builds core and CLI first. Suites that compile (e.g. pdf-synctex, history-verify, submission-export) call the real latexmk and synctex (submission-export also biber and poppler's `pdftotext`, which must be on PATH), synchronously in most tests; `../../../vitest.setup.ts` lets the worker answer vitest between tests and fails a test that blocks it for over 30 s, so await builds (`renderPdfAsync`) in a test that runs many.

## Rules when changing here

- Add to the suite that already covers the behaviour; a new user-reported failure gets an entry in the failure list and scenarios with variants in the known-failures suite.
- Invented content only (no real manuscript text, file names, paths or personal details); work in temp copies, never in the fixtures, and leave no TeX build artifacts in the repo.
- Keep the lossless-partitioning fast-check properties in the source suite.
