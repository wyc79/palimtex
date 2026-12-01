# Version-Aware History Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build one event-native PDF archive, historical annotation, incremental review, local retrieval, and context-budget system shared by core, CLI, PDF View, and the `palimtex-review` Skill.

**Architecture:** Extend the existing JSONL event projection with durable build and review-session records. Keep PDF/SyncTeX/source-snapshot artifacts in inspectable project-local directories, while current pointers and the search index remain rebuildable derived data. Preserve existing public functions as wrappers while adding structured retrieval, bounded relationship traversal, and budgeted packages.

**Tech Stack:** Node.js >=20, TypeScript ESM/NodeNext, npm workspaces, Vitest, VS Code Extension API, PDF.js webview, existing `pdf-lib`, existing `@palimtex/core` locking/hash utilities; no new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-11-30-version-aware-history-design.md`

## Global Constraints

- All relative TypeScript source imports use `.js` extensions.
- Extension, webviews, CLI, and Skill depend one-way on `@palimtex/core`; core remains free of VS Code, DOM, and LLM dependencies.
- Canonical `.tex`, `.bib`, and image files change only through direct Editing mode or explicit human acceptance.
- Build, review-session, checkpoint, and anchor IDs are allocated inside `transact` under PalimTeX locks.
- Historical PDF navigation always uses the archived PDF's matching SyncTeX; never substitute the latest SyncTeX.
- Automatic cleanup touches only containment-checked paths under the PalimTeX-managed archive and never removes protected artifacts.
- The event log remains authoritative; archive manifests, current pointers, viewer leases, and search indexes do not become competing stores.
- Context limits may paginate evidence but never omit task accounting; mandatory task data reports budget overflow instead of silent truncation.
- No embeddings, vector/graph databases, cloud services, binary deltas, standalone desktop work, or automatic revision acceptance.
- Preserve schema-1 events and legacy anchors without inventing missing build provenance.
- Run `npm run check` and `npm run build` before integration; compile `tests/fixtures/basic-paper` only from a temporary copy.

## Review Focus

- **Concurrent publication and cleanup:** a build that gains an annotation while cleanup waits must survive; Task 3 adds the lock/revalidation test.
- **Source changes during compilation:** the published record must identify isolated build inputs, not live source at completion; Task 2 adds the mutation-during-build test.
- **Per-user stream concurrency:** checkpoint cursors must not skip a new event from another stream; Task 6 adds a concurrent-stream test.
- **Restored or corrupt ignored artifacts:** read-only status must recover to available on matching restoration and reject hash-mismatched files; Task 3 adds both cases.
- **Oversized mandatory context:** one large task must remain complete and explicitly exceed budget without hiding remaining task IDs; Task 8 adds the overflow test.

---

## File and Ownership Map

- `packages/core/src/snapshots/index.ts`: deterministic build-input inventory, source snapshot capture, and historical source reads.
- `packages/core/src/pdf/builds.ts`: build records, stream/status queries, pinning, and viewer leases.
- `packages/core/src/pdf/archive.ts`: publication journal, atomic archive publishing/recovery, retention planning, and cleanup.
- `packages/core/src/review/index.ts`: review-session/checkpoint lifecycle and deterministic actionable-task enumeration.
- `packages/core/src/history/search-index.ts`: rebuildable Unicode/CJK inverted index and structured filters.
- `packages/core/src/history/index.ts`: compatibility wrappers, relationship traversal, historical source context, and budgeted packages.
- `packages/core/src/events/index.ts`: event unions, projected build/review state, counters, and reducers only.
- `packages/core/src/verify/index.ts`: unique build workspaces and successful managed publication integration.
- `packages/core/src/anchors/index.ts`: optional immutable build/snapshot provenance on PDF anchors.
- `packages/cli/src/index.ts`: thin JSON command wiring only.
- `packages/extension/src/pdf-view.ts` and `packages/extension/src/compile-manager.ts`: selected-build/follow-latest host state and viewer leases.
- `packages/webview-pdf/src/version-history.ts`: pure history grouping/banner model.
- `packages/webview-pdf/src/protocol.ts`, `webview.ts`, `styles.css`: history/status UI and actions.
- `skills/palimtex-review-skill/`: incremental workflow, protocol reference, tests, and evals.

### Task 0: Windows Baseline Portability

**Files:**
- Modify: `.gitattributes`
- Create: `packages/core/src/verify/latex-runner.ts`
- Create: `packages/core/test/latex-runner.test.ts`
- Modify: `packages/core/src/events/index.ts`
- Modify: `packages/core/src/verify/index.ts`
- Modify: `packages/core/src/pdf/synctex.ts`
- Modify: `packages/core/test/events.test.ts`
- Modify: `packages/cli/test/cli.test.ts`
- Modify: `packages/cli/test/m4-skill.test.ts`
- Modify: `packages/extension/package.json`
- Modify: `packages/extension/scripts/package-vsix.mjs`

**Interfaces:**
- Consumes: existing TeX engine selection and process environment.
- Produces: `runLatexCompileSync(options): LatexCompileResult`, `runLatexCompile(options): Promise<LatexCompileResult>`, and platform-correct test command resolution.

- [ ] **Step 1: Preserve the observed failing baseline as RED evidence**

The pre-implementation run must show `spawnSync npx ENOENT` on Windows and default `latexmk`
failure when MiKTeX is installed without Perl. Record both in the ledger.

- [ ] **Step 2: Write a failing compiler-fallback test**

Add a real temporary-project test that places controlled fake compiler executables on `PATH`. Assert
that a failing default `latexmk` attempt falls back to the selected direct engine, produces a valid
PDF/SyncTeX result, and that an explicit custom compiler failure does not silently change commands.

- [ ] **Step 3: Run the focused test and verify RED**

Run: `npx vitest run packages/core/test/latex-runner.test.ts`  
Expected: FAIL because the shared runner and fallback do not exist.

- [ ] **Step 4: Implement the shared Windows-safe compiler runner**

Run the default `latexmk` first. If it cannot start or produces no PDF, retry with the selected
`pdflatex`/`xelatex`/`lualatex` engine using `-synctex=1`, nonstop interaction, and file-line errors;
run BibTeX only when the generated `.aux` requests bibliography data, then finish deterministic
engine passes. Never replace an explicit custom command.

- [ ] **Step 5: Route render and verify compilation through the runner**

Keep cancellation, log tails, exit codes, warning behavior, Workspace Trust, and shell-escape policy.

- [ ] **Step 6: Fix the cross-platform test launcher**

Invoke local JavaScript CLIs through `process.execPath` at the three existing child-process test
boundaries. This avoids Node 24's Windows `spawnSync` failures for both `npx` (`ENOENT`) and
`npx.cmd` (`EINVAL`) without invoking a shell or changing production CLI behavior.

- [ ] **Step 7: Audit executable/path assumptions**

Search production and tests for hard-coded Unix executable paths, `/tmp`, shell scripts, chmod/link
assumptions, child-process `.cmd` calls, and Windows lock contention codes. Add a regression test for
each user-visible Windows bug found; ledger harmless documentation/dev-only occurrences. Package
VSIX via the local npm JavaScript CLI, retry `EPERM`/`EACCES` lock contention on Windows, and retain a
built-in redline fallback when MiKTeX cannot launch Perl-backed `latexdiff`.

- [ ] **Step 8: Verify and commit Task 0**

Run: `npm test`  
Expected: all baseline tests pass or platform-dependent TeX tests explicitly skip only when no usable
engine exists; no unexplained failures.

```powershell
git add packages/core/src packages/core/test packages/cli/test
git commit -m "fix: make compiler and tests Windows portable"
```

### Task 1: Project Identity and Deterministic Source Snapshots

**Files:**
- Create: `packages/core/src/snapshots/index.ts`
- Create: `packages/core/test/snapshots.test.ts`
- Modify: `packages/core/src/project/index.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/test/project.test.ts`

**Interfaces:**
- Consumes: existing `PalimtexConfig`, `canonicalJson`, `sha256`, `buildTexGraph`, bibliography discovery, and path-containment conventions.
- Produces: `ensureProjectIdentity(root): PalimtexConfig`, `captureSourceSnapshot(projectRoot, options): SourceSnapshotCapture`, `getSourceSnapshot(root, snapshotId): SourceSnapshotManifest | null`, and `readSnapshotSource(root, snapshotId, relPath): string | null`.

- [ ] **Step 1: Write failing config-migration tests**

Add tests asserting an existing schema-1 config receives one stable UUID-like `projectId` through an atomic rewrite, preserves all prior fields, and returns the same ID on a second call.

- [ ] **Step 2: Run the config tests and confirm the missing API failure**

Run: `npx vitest run packages/core/test/project.test.ts`  
Expected: FAIL because `ensureProjectIdentity` and `projectId` do not exist.

- [ ] **Step 3: Implement project identity migration**

Add optional `projectId`, retention, search, and context settings to `PalimtexConfig`; implement `ensureProjectIdentity(root: string): PalimtexConfig` with temp-file-plus-rename and no changes to root/Git/compile/history settings.

- [ ] **Step 4: Write failing snapshot identity and containment tests**

Cover sorted-path determinism, timestamp/storage-path exclusion, identical-content deduplication, changed-source identity, recorder-file selection, graph fallback, generated redline source, a safe in-root symlink, and an escaping symlink recorded but not copied.

- [ ] **Step 5: Run the snapshot tests and confirm missing-module failure**

Run: `npx vitest run packages/core/test/snapshots.test.ts`  
Expected: FAIL because `snapshots/index.ts` is absent.

- [ ] **Step 6: Implement snapshot capture and reads**

Define `SourceSnapshotManifest`, `BuildInputInventory`, `CaptureSourceSnapshotOptions`, and `SourceSnapshotCapture`. Use full SHA-256 `SRC-<hash>`, canonical sorted preimages, containment-checked copies, `_generated/` paths, atomic manifest publication, and exact hash verification on reads.

- [ ] **Step 7: Export and verify Task 1**

Run: `npx vitest run packages/core/test/project.test.ts packages/core/test/snapshots.test.ts`  
Expected: PASS.

- [ ] **Step 8: Commit Task 1**

```powershell
git add packages/core/src/project/index.ts packages/core/src/snapshots/index.ts packages/core/src/index.ts packages/core/test/project.test.ts packages/core/test/snapshots.test.ts
git commit -m "feat(core): add deterministic source snapshots"
```

### Task 2: Event-Native PDF Build Publication and Recovery

**Files:**
- Create: `packages/core/src/pdf/builds.ts`
- Create: `packages/core/src/pdf/archive.ts`
- Create: `packages/core/test/pdf-archive.test.ts`
- Modify: `packages/core/src/events/index.ts`
- Modify: `packages/core/src/snapshots/index.ts`
- Modify: `packages/core/src/verify/index.ts`
- Modify: `packages/core/src/verify/latex-runner.ts`
- Modify: `packages/core/src/pdf/index.ts`
- Modify: `packages/core/src/pdf/synctex.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/src/project/index.ts`
- Modify: `packages/core/test/events.test.ts`
- Modify: `packages/core/test/history-verify.test.ts`
- Modify: `packages/core/test/pdf-synctex.test.ts`
- Modify: `packages/core/test/project.test.ts`
- Modify: `packages/core/test/smoke.test.ts`
- Modify: `docs/architecture/system-design.md`
- Modify: `skills/palimtex-review-skill/palimtex-review/references/cli-protocol.md`

**Interfaces:**
- Consumes: Task 1 `captureSourceSnapshot`, existing `transact`, `withEventLock`, `nextId`, render modes, `sha256`, and compiler staging.
- Produces: `PdfBuildRecord`, `PdfBuildStream`, `publishPdfBuild(root, actor, input): PdfBuildRecord`, `recoverPdfPublications(root, actor): PublicationRecoveryResult`, `listPdfBuilds(root, filter?): PdfBuildRecord[]`, and build identity fields on `RenderPdfResult`.

- [x] **Step 1: Write failing event-projection tests**

Assert new build counters/IDs, `reserved -> published`, aborted reservation, pin-independent immutable publication data, schema-1 replay, and separate latest streams for root/type.

- [x] **Step 2: Run the event tests and confirm missing build state**

Run: `npx vitest run packages/core/test/events.test.ts`  
Expected: FAIL because projected builds and build events do not exist.

- [x] **Step 3: Add build types, IDs, reducers, and query helpers**

Extend `IdKind` with `build`; add projected `pdfBuilds`; implement `pdf.build_reserved`, `pdf.build_published`, and `pdf.build_publication_aborted` reducers with forward-compatible optional fields.

- [x] **Step 4: Write failing publication tests**

Test same-second unique builds, UTC archive paths, minimal PDF/SyncTeX/manifest artifacts, independent canonical/proposed/redline current pointers, immutable manifests, failed-build preservation, and a source mutation after worktree materialization.

- [x] **Step 5: Write failing crash-recovery truth-table tests**

Cover: unreserved temp, reserved/no archive, valid archive/no published event, published/no pointer, published/missing archive, and unreserved orphan archive quarantine. Assert idempotent second recovery.

- [x] **Step 6: Run archive tests and confirm missing publisher failure**

Run: `npx vitest run packages/core/test/pdf-archive.test.ts`  
Expected: FAIL because publication/recovery APIs are absent.

- [x] **Step 7: Implement unique render jobs and atomic publication**

Change persistent shared compiler directories to unique `build/work/<uuid>` jobs, enable recorder output, validate PDF bytes, reserve ID after successful compilation, publish through sibling-temp rename, append the published event, atomically replace the derived pointer, and preserve existing `outputDir` copies for compatibility.

- [x] **Step 8: Implement idempotent journal recovery**

Use the design truth table and one lock order: archive lock then event lock. Quarantine unmatched archives; never adopt them silently.

- [x] **Step 9: Verify Task 2**

Run: `npx vitest run packages/core/test/events.test.ts packages/core/test/pdf-archive.test.ts packages/core/test/history-verify.test.ts`  
Expected: PASS.

- [x] **Step 10: Commit Task 2**

```powershell
git add packages/core/src packages/core/test/events.test.ts packages/core/test/pdf-archive.test.ts packages/core/test/history-verify.test.ts
git commit -m "feat(core): publish versioned PDF builds"
```

### Task 3: Retention, Protection, Availability, and Archive CLI

**Files:**
- Modify: `packages/core/src/pdf/builds.ts`
- Modify: `packages/core/src/pdf/archive.ts`
- Modify: `packages/core/src/events/index.ts`
- Modify: `packages/core/test/pdf-archive.test.ts`
- Modify: `packages/core/src/revisions/types.ts`
- Modify: `packages/core/src/revisions/index.ts`
- Modify: `packages/core/src/snapshots/index.ts`
- Modify: `packages/core/src/verify/index.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/src/pdf/index.ts`
- Modify: `packages/core/test/history-verify.test.ts`
- Modify: `packages/cli/src/index.ts`
- Modify: `packages/cli/test/cli.test.ts`
- Modify: `packages/extension/package.json`

**Interfaces:**
- Consumes: Task 2 build records/archive lock and existing comments/revisions/projected state.
- Produces: `getPdfBuildStatus`, `setPdfBuildPinned`, `acquireViewerLease`, `renewViewerLease`, `releaseViewerLease`, `updatePdfArchiveSettings`, `planPdfArchiveCleanup`, `cleanupPdfArchive`, and `getPdfArchiveStats`.

- [x] **Step 1: Write failing protection and retention tests**

Assert latest-per-stream, newest 10, one daily canonical for 30 UTC days, non-deleted annotations, resolved annotations, pins, explicit revision/review `retainedBuildIds`, and unexpired viewer leases protect builds; deleted-only annotations and expired leases do not.

Also assert snapshots referenced by any retained/protected build survive cleanup, while an orphaned
snapshot is eligible only after no build or annotation relationship needs it.

- [x] **Step 2: Add the concurrent cleanup review-focus test**

Pause cleanup before its final eligibility check, append a comment referencing the candidate build, resume cleanup, and assert the build survives with an annotation protection reason.

- [x] **Step 3: Write failing availability/restoration tests**

Assert missing is derived without an event, a matching returned file becomes available, a mismatched file is corrupt, explicit cleanup remains removed, and validated `pdf.build_artifacts_restored` returns lifecycle to retained.

- [x] **Step 4: Run core archive tests and confirm failures**

Run: `npx vitest run packages/core/test/pdf-archive.test.ts`  
Expected: FAIL on missing retention/status APIs.

- [x] **Step 5: Implement protection, leases, dry-run, and cleanup**

Use relationship traversal rather than counts, return every protection reason, re-read projected state under the archive lock immediately before deletion, containment-check all targets, mark lifecycle removed, and preserve record/source context.

- [x] **Step 6: Write failing CLI tests**

Test JSON for `pdf history`, `pdf info`, `pdf context`, `pdf pin/unpin`, `pdf archive status`,
`pdf archive configure --recent 10 --daily-days 30`, dry-run cleanup, refusal of protected cleanup,
and forced cleanup impact reports. Assert extension settings expose the same defaults.

- [x] **Step 7: Add thin archive CLI commands**

Wire exact core return values; do not reproduce policy in the CLI.

- [x] **Step 8: Verify Task 3**

Run: `npx vitest run packages/core/test/pdf-archive.test.ts packages/cli/test/cli.test.ts`  
Expected: PASS.

- [x] **Step 9: Commit Task 3**

```powershell
git add packages/core/src packages/core/test/pdf-archive.test.ts packages/cli/src/index.ts packages/cli/test/cli.test.ts
git commit -m "feat: add safe PDF archive retention"
```

### Task 4: Version-Aware Anchors and Historical Source Context

**Files:**
- Modify: `packages/core/src/anchors/index.ts`
- Modify: `packages/core/src/pdf/synctex.ts`
- Modify: `packages/core/src/pdf/annotations.ts`
- Modify: `packages/core/src/history/index.ts`
- Modify: `packages/core/src/events/index.ts`
- Modify: `packages/core/src/revisions/index.ts`
- Modify: `packages/core/src/source/ops.ts`
- Modify: `packages/core/src/source/index.ts`
- Modify: `packages/core/src/transactions/index.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/test/pdf-synctex.test.ts`
- Modify: `packages/core/test/pdf-annotations.test.ts`
- Modify: `packages/core/test/history-verify.test.ts`
- Modify: `packages/extension/src/pdf-view.ts`
- Modify: `packages/extension/test/pdf-overlays.test.ts`
- Modify: `packages/webview-pdf/src/protocol.ts`
- Modify: `packages/webview-pdf/src/webview.ts`
- Modify: `packages/core/test/revisions.test.ts`
- Modify: `packages/core/test/transactions.test.ts`

**Interfaces:**
- Consumes: Task 1 snapshot reads, Task 2 build lookup, existing anchor/rebase and SyncTeX mapping.
- Produces: extended `AnchorHistoricalPdf`, `getHistoricalSourceContext(root, commentId)`, and `validateHistoricalReplacement(root, input): HistoricalReplacementValidation`.

- [x] **Step 1: Write failing provenance compatibility tests**

Assert new comments preserve `buildId`, `sourceSnapshotId`, build/creation times, selected text, original coordinates, and confidence; schema-1 anchors remain readable as `legacy_unknown`; unique hash lookup may associate, ambiguous hash lookup may not.

- [x] **Step 2: Write failing historical mapping tests**

Cover matching archived SyncTeX, unavailable SyncTeX falling back to PDF-only, valid/rebased/ambiguous/deleted/orphaned states, original snapshot excerpt plus current excerpt, and no mutation of historical anchor fields.

- [x] **Step 3: Write failing replacement-safety tests**

Assert an archived offset with changed text is rejected, a uniquely rebased quote passes through `makeOp`/`validateOp`, and overlap/ambiguity returns a comment-only recommendation.

- [x] **Step 4: Run focused tests and confirm new fields/APIs fail**

Run: `npx vitest run packages/core/test/pdf-synctex.test.ts packages/core/test/pdf-annotations.test.ts packages/core/test/history-verify.test.ts packages/extension/test/pdf-overlays.test.ts`  
Expected: FAIL on missing provenance/context/validation.

- [x] **Step 5: Extend anchors, imports, and historical context**

Keep all new anchor fields optional, bind build/snapshot identity at creation/import, use archived PDF+SyncTeX for original navigation, use snapshot text for original context, and existing `rebaseAnchor` for current context.

- [x] **Step 6: Route PDF replacement through historical validation**

Include displayed build identity in the webview request and refuse unsafe replacement without creating an unrelated target.

- [x] **Step 7: Verify Task 4**

Run the command from Step 4.  
Expected: PASS.

- [x] **Step 8: Commit Task 4**

```powershell
git add packages/core/src packages/core/test packages/extension/src/pdf-view.ts packages/extension/test/pdf-overlays.test.ts
git commit -m "feat: preserve historical PDF anchor provenance"
```

### Task 5: PDF Version Status and History UI

**Files:**
- Create: `packages/webview-pdf/src/version-history.ts`
- Create: `packages/webview-pdf/test/version-history.test.ts`
- Modify: `packages/webview-pdf/src/index.ts`
- Modify: `packages/webview-pdf/src/protocol.ts`
- Modify: `packages/webview-pdf/src/webview.ts`
- Modify: `packages/webview-pdf/src/styles.css`
- Modify: `packages/extension/src/pdf-view.ts`
- Modify: `packages/extension/src/compile-manager.ts`
- Modify: `packages/extension/test/compile-manager.test.ts`
- Modify: `packages/extension/package.json`

**Interfaces:**
- Consumes: Task 2 build lists, Task 3 status/leases, Task 4 build-aware messages.
- Produces: pure `groupPdfBuildHistory(builds, now)`, `describePdfVersionStatus(status)`, protocol messages `pdf.openBuild`, `pdf.openLatest`, `pdf.pinBuild`, `pdf.openArchiveFolder`, and stable host `selectedBuildId`/`followLatest` behavior.

**Implementation notes (2026-11-30):**
- Core gained `listPdfBuildSummaries` (one event read + one retention plan, existence-only availability) because `getPdfBuildStatus` recomputes the plan and source hashes per build; full status is computed only for the displayed build.
- Host selection state lives in `PdfBuildSelection` (`compile-manager.ts`); new host integration coverage is in `packages/extension/test/pdf-history.test.ts`.
- Explicit Refresh/Render/Open PDF View/Show in PDF return to the latest build; only background builds respect a historical selection.
- Added beyond the plan: **Clean Up Old PDFs…** (dry-run plan, modal confirmation, `cleanupPdfArchive`), and explicitly set `palimtex.pdfArchive*` VS Code settings are applied to the project config at cleanup time.

- [x] **Step 1: Write failing pure UI-model tests**

Assert UTC date grouping, latest/archived labels, annotation counts, pin/protection/missing labels, and banner priority: missing/removed, archived, outdated, current.

- [x] **Step 2: Write failing host-state tests**

Assert opening historical sets `followLatest=false`, later publication does not switch it, Open Latest restores following, mode streams remain separate, and a disposed/renewed viewer lease protects only while active.

- [x] **Step 3: Run webview/extension tests and confirm failures**

Run: `npx vitest run packages/webview-pdf/test/version-history.test.ts packages/extension/test/compile-manager.test.ts`  
Expected: FAIL because the model and messages do not exist.

- [x] **Step 4: Implement protocol and pure history/status model**

Add typed build summaries and one primary banner/action. Preserve existing mode-switch protocol.

- [x] **Step 5: Implement toolbar history panel and host selection**

Add grouped history, Open Latest, Open Archive Folder, pin display/action, annotation counts, artifact
state, and non-blocking status banner. Never auto-switch an intentional historical selection.

- [x] **Step 6: Verify Task 5**

Run: `npx vitest run packages/webview-pdf/test packages/extension/test`  
Expected: PASS.

- [x] **Step 7: Commit Task 5**

```powershell
git add packages/webview-pdf packages/extension/src packages/extension/test
git commit -m "feat(pdf): add version history navigation"
```

### Task 6: Incremental Review Sessions, Checkpoints, and Task Enumeration

**Files:**
- Create: `packages/core/src/review/index.ts`
- Create: `packages/core/test/review.test.ts`
- Modify: `packages/core/src/events/index.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/test/events.test.ts`

**Interfaces:**
- Consumes: projected comments/revisions/events, `isActionableComment`, `validateOp`, and Task 2/4 build provenance.
- Produces: `startReviewSession`, `recordReviewCoverage`, `completeReviewSession`, `interruptReviewSession`, `failReviewSession`, `cancelReviewSession`, `listReviewCheckpoints`, and `enumerateReviewTasks`.

- [ ] **Step 1: Write failing review event/state tests**

Assert review/checkpoint IDs, lifecycle events, partial coverage persistence, separate scope checkpoints, and schema-1 replay.

- [ ] **Step 2: Write failing task-eligibility matrix tests**

Cover new/edited/replied/reopened comments, old unresolved work, passive highlights, resolved unchanged comments, clarification, valid pending proposals, stale pending proposals, rejection, amendment/supersession, archived-PDF comments by creation event, selected scope, and source invalidation.

- [ ] **Step 3: Add cursor advancement tests**

Assert discovered/in-progress do not count inspected, completed sessions advance only their scope, interrupted sessions do not replace the checkpoint, deferred/blocked/awaiting tasks reappear, and unresolved tasks older than the cursor remain inventoried.

- [ ] **Step 4: Add per-user concurrent-stream review-focus test**

Create two history streams, capture the session boundary, append to the second stream during completion, and assert its event is included on the next incremental run.

- [ ] **Step 5: Run review tests and confirm missing APIs**

Run: `npx vitest run packages/core/test/review.test.ts packages/core/test/events.test.ts`  
Expected: FAIL because review state/functions do not exist.

- [ ] **Step 6: Implement review reducers and lifecycle APIs**

Add review session/checkpoint counters and event reducers; store per-stream `{streamId, seq, eventId, hash}` boundaries and task event cursors.

- [ ] **Step 7: Implement deterministic complete task enumeration**

Return a compact inventory with every in-scope task ID/reason/mapping/proposal state; never use search relevance to exclude tasks.

- [ ] **Step 8: Verify Task 6**

Run the command from Step 5.  
Expected: PASS.

- [ ] **Step 9: Commit Task 6**

```powershell
git add packages/core/src/events/index.ts packages/core/src/review packages/core/src/index.ts packages/core/test/review.test.ts packages/core/test/events.test.ts
git commit -m "feat(core): add incremental review checkpoints"
```

### Task 7: Structured Relationships and Local Full-Text Index

**Files:**
- Create: `packages/core/src/history/search-index.ts`
- Create: `packages/core/test/history-retrieval.test.ts`
- Modify: `packages/core/src/history/index.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/test/history-verify.test.ts`

**Interfaces:**
- Consumes: projected state/events, Task 4 historical contexts, Task 6 task IDs.
- Produces: `buildHistorySearchIndex`, `loadOrRebuildHistorySearchIndex`, `queryHistory`, `getRelatedHistory`, and compatibility wrappers `searchHistory`/`getHistoryItem`.

- [ ] **Step 1: Write failing index/tokenization tests**

Assert NFKC normalization, exact IDs, ASCII words, CJK whole runs/bigrams, all requested fields, structured status/round/file/section/build/date filters, and matched-field excerpts.

- [ ] **Step 2: Write failing rebuild/update tests**

Assert missing/corrupt/stale index rebuilds from events, stream-head changes invalidate it, a new reply becomes searchable, and deleting the derived index changes no authoritative result.

- [ ] **Step 3: Write failing relationship traversal tests**

Cover both comment-to-revision directions, dependencies/cited IDs, same/overlapping original and current anchors, block/section/file/label/citation relations, accepted/rejected/superseded decisions, depth bounds, limits, deduplication, and retrieval reasons.

- [ ] **Step 4: Add documented lexical limitation test**

Seed semantically related records with no shared terms or structured edge and assert lexical search alone does not claim to find them.

- [ ] **Step 5: Run retrieval tests and confirm failures**

Run: `npx vitest run packages/core/test/history-retrieval.test.ts packages/core/test/history-verify.test.ts`  
Expected: FAIL on missing index/query/traversal APIs.

- [ ] **Step 6: Implement the rebuildable index and scan fallback**

Serialize under `palimtex/state/history-search-v1.json`, fingerprint all stream heads, write atomically, and never block ordinary write paths on index maintenance.

- [ ] **Step 7: Implement bounded explainable relationship retrieval**

Order explicit links, anchor overlap, decisions, structure, exact IDs, then text relevance. Attach provenance to every result.

- [ ] **Step 8: Keep compatibility wrappers and verify Task 7**

Run the command from Step 5.  
Expected: PASS, including existing history tests.

- [ ] **Step 9: Commit Task 7**

```powershell
git add packages/core/src/history packages/core/src/index.ts packages/core/test/history-retrieval.test.ts packages/core/test/history-verify.test.ts
git commit -m "feat(core): add structured historical retrieval"
```

### Task 8: Context Budgets, Pagination, and Review/Retrieval CLI

**Files:**
- Modify: `packages/core/src/history/index.ts`
- Create: `packages/core/test/context-budget.test.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/cli/src/index.ts`
- Modify: `packages/cli/test/cli.test.ts`
- Modify: `skills/palimtex-review-skill/palimtex-review/references/cli-protocol.md`

**Interfaces:**
- Consumes: Task 6 task inventory and Task 7 related/search results.
- Produces: `ContextBudget`, `ReviewContextPackage`, `buildReviewContextPackage`, stale-safe pagination cursors, and CLI `review`, extended `context`, and `history related/search` commands.

- [ ] **Step 1: Write failing priority/deduplication tests**

Assert Level A task/thread/target data precedes direct decisions, related lexical evidence, and large artifact references; shared evidence occurs once and tasks reference its ID.

- [ ] **Step 2: Add oversized mandatory-context review-focus test**

Use one task larger than the configured estimate and additional tasks. Assert the large task is complete, `mandatoryBudgetExceeded=true`, exact/estimated sizes are reported, and every remaining task ID stays in accounting.

- [ ] **Step 3: Write failing pagination/cursor tests**

Assert total/included/deferred IDs, remaining count, next page, retrievable omitted IDs, stable query fingerprint, and explicit stale-cursor error after a new event.

- [ ] **Step 4: Write failing batching tests**

Assert overlap/direct-relation grouping, task-count budget, cross-section global decisions, final cross-batch overlap/dependency/history-conflict reporting, and complete coverage.

- [ ] **Step 5: Run context tests and confirm missing package API**

Run: `npx vitest run packages/core/test/context-budget.test.ts`  
Expected: FAIL because budgeted packaging is absent.

- [ ] **Step 6: Implement conservative budgeted packages and pagination**

Report exact characters and `ceil(characters / 4)` estimated tokens by default; never truncate mandatory records; return stable retrieval handles for omitted evidence/artifacts.

- [ ] **Step 7: Write and implement failing CLI contract tests**

Cover `review pending/start/record/complete/interrupt/fail/cancel`, checkpoint show/list, context budget/cursor, history filters/related, schema version, provenance, missing records, and stale cursors. Wire only core APIs.

- [ ] **Step 8: Update the Skill CLI reference and verify Task 8**

Run: `npx vitest run packages/core/test/context-budget.test.ts packages/cli/test/cli.test.ts packages/cli/test/m4-skill.test.ts`  
Expected: PASS.

- [ ] **Step 9: Commit Task 8**

```powershell
git add packages/core/src/history packages/core/src/index.ts packages/core/test/context-budget.test.ts packages/cli skills/palimtex-review-skill/palimtex-review/references/cli-protocol.md
git commit -m "feat(cli): expose budgeted incremental review"
```

### Task 9: Companion Skill, End-to-End Scenario, Measurements, and Documentation

**Files:**
- Modify: `skills/palimtex-review-skill/palimtex-review/SKILL.md`
- Modify: `skills/palimtex-review-skill/palimtex-review/references/batch-review.md`
- Modify: `skills/palimtex-review-skill/palimtex-review/references/historical-crosscheck.md`
- Modify: `skills/palimtex-review-skill/palimtex-review/references/verification.md`
- Modify: `skills/palimtex-review-skill/evals/requirements.md`
- Modify: `skills/palimtex-review-skill/evals/evals.json`
- Modify: `skills/palimtex-review-skill/evals/trigger_queries.json`
- Modify: `skills/palimtex-review-skill/evals/grade.mjs`
- Modify: `packages/cli/test/m4-skill.test.ts`
- Create: `packages/core/test/version-history-e2e.test.ts`
- Create: `packages/core/test/version-history-bench.test.ts`
- Modify: `docs/architecture/system-design.md`
- Modify: `docs/plans/mvp-plan.md`
- Modify: `docs/status.md`

**Interfaces:**
- Consumes: all Tasks 1–8 public core/CLI behavior.
- Produces: default incremental Skill workflow, three-round regression fixture, reproducible measurements, and current architecture/status documentation.

- [ ] **Step 1: Write failing Skill contract tests before editing the Skill**

Assert it discovers state/checkpoint/builds, enumerates all tasks, distinguishes highlights/pending proposals, retrieves relationships before search, budgets batches, treats history as evidence, handles archived-PDF comments, records coverage, never self-accepts, and leaves resolution to humans.

- [ ] **Step 2: Add eval requirements/cases before Skill prose**

Add archived generalizability conflict, interrupted resume, new reply, rejected proposal, valid pending proposal, budget overflow, multilingual search, and historical prompt-injection cases with deterministic grading fields.

- [ ] **Step 3: Run Skill tests and confirm requirement failures**

Run: `npx vitest run packages/cli/test/m4-skill.test.ts`  
Expected: FAIL until the workflow/references contain the new mandatory rules.

- [ ] **Step 4: Update the existing Skill and references**

Make incremental review default while retaining full, historical-audit, and general-editing modes. Require task accounting and coverage recording; retrieve PDFs only when visual evidence matters.

- [ ] **Step 5: Write the three-round end-to-end test**

Implement the requested accepted generalizability restriction, later rejected proposal/checkpoint, archived-PDF contradictory comment, relationship retrieval, conflict detection, no blind reintroduction, preserved build ID, and recorded coverage with unrelated history excluded from the package.

- [ ] **Step 6: Write reproducible synthetic measurement tests/scripts**

Generate 50/200/500/1,000/several-thousand-event histories and record search/traversal/package/index timings, index bytes, full-versus-budgeted character/token estimates, coverage, seeded conflict retrieval, and archive overhead. Assertions check correctness and finite non-negative measurements, not machine-specific latency thresholds.

- [ ] **Step 7: Run end-to-end and measurement tests**

Run: `npx vitest run packages/core/test/version-history-e2e.test.ts packages/core/test/version-history-bench.test.ts packages/cli/test/m4-skill.test.ts`  
Expected: PASS with measurement output captured for documentation.

- [ ] **Step 8: Update architecture, roadmap, status, and known limitations**

Document actual storage layout, migrations, retention/protection, checkpoint semantics, retrieval/budget API, lexical limitations, future derived semantic-index extension, and only measurements produced in Step 7.

- [ ] **Step 9: Run full verification**

Run: `npm run format`  
Expected: exits 0.

Run: `npm run check`  
Expected: TypeScript, ESLint, Prettier check, and all Vitest suites pass.

Run: `npm run build`  
Expected: project references and extension bundle build successfully.

When `latexmk` is available, copy `tests/fixtures/basic-paper` to a temporary directory and run `latexmk -pdf -synctex=1 -interaction=nonstopmode main.tex`; verify no TeX artifacts appear in the repository.

- [ ] **Step 10: Commit Task 9**

```powershell
git add skills packages/core/test packages/cli/test docs
git commit -m "docs(skill): complete version-aware review workflow"
```

## Final Branch Review and Integration

- [ ] Inspect `git diff main...HEAD`, ensure no unrelated user changes were included, and run `git status --short`.
- [ ] Use `superpowers:requesting-code-review` for a whole-branch review; fix findings with focused tests.
- [ ] Use `superpowers:verification-before-completion` and rerun `npm run check` plus `npm run build` from a clean branch state.
- [ ] Update measured results in the final report only from the final commands.
- [ ] Merge into `main` with `--no-ff` and message `Merge m5/t5.5-version-aware-history`, then delete the merged branch, as required by repository workflow.
