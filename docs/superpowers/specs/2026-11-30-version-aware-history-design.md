# PalimTeX Version-Aware History Design

**Status:** Proposed for approval  
**Date:** 2026-11-30  
**Branch:** `m5/t5.5-version-aware-history`

## Intent

Extend PalimTeX's existing persistent review architecture so a manuscript PDF, its source state,
its annotations, the agent work prompted by those annotations, and the historical evidence used by
the agent share durable identities and relationships.

The system should let people revisit and annotate older PDFs without making historical offsets an
unsafe editing mechanism. Agents should enumerate every actionable task, process new and unfinished
work incrementally, and retrieve only the historical evidence needed for each task. PDF storage must
remain bounded without deleting artifacts that still carry meaningful review context.

The design follows the request's guiding rule:

> Incremental processing, full historical awareness, selective visual preservation.

## Goals

- Give every successfully published canonical, proposed, or redline PDF a durable build identity.
- Preserve the exact PDF, matching SyncTeX, and minimal source snapshot needed for historical review.
- Detect current, outdated, archived, and artifact-missing PDF states from identities and hashes.
- Preserve an annotation's original build and source context while continuing to rebase its current
  source anchor through the existing anchor engine.
- Derive protected-build status from authoritative review relationships and active viewer leases.
- Retain recent and daily builds while safely cleaning only eligible PalimTeX-managed artifacts.
- Record incremental agent-review coverage with per-event-stream cursors and explicit task outcomes.
- Enumerate all actionable work independently of relevance ranking or context limits.
- Extend the existing local history search and context APIs with structured traversal, provenance,
  pagination, and configurable context budgets.
- Expose the shared functionality through the existing CLI, PDF View, and companion Skill.
- Keep the implementation reusable by a future desktop host without starting desktop development.

## Non-Goals

- Embeddings, vector databases, graph databases, external search services, or cloud memory.
- A second comment store, revision engine, event log, or host-specific archive format.
- Full visual PDF comparison or binary delta compression.
- Mandatory archive synchronization or cloud storage.
- Automatic acceptance of agent revisions or automatic comment resolution.
- A repository-wide rewrite or unrelated PDF/Document View redesign.

## Anti-Goals

The change is a failure even if individual features work when it creates competing authorities,
uses the current SyncTeX for an old PDF, treats a checkpoint as proof that a comment was resolved,
silently omits actionable tasks due to a budget, applies historical offsets to current source, or
lets cleanup remove artifacts that became protected concurrently.

## Constraints and Existing Components

The audit found these implemented owners to extend:

- `packages/core/src/verify/index.ts` builds canonical, proposed, and redline shadow trees, emits PDF
  and SyncTeX paths, and computes `pdfBuildHash`.
- `packages/extension/src/compile-manager.ts` coordinates debounced, cancellable builds per project
  and mode, but its latest-result cache is in-memory and process-local.
- `packages/core/src/anchors/index.ts` already separates immutable `historical` anchor data from a
  rebased `current` projection and represents `valid`, `rebased`, `ambiguous`, `orphaned`,
  `deleted`, and `pdf_only` outcomes.
- `packages/core/src/pdf/synctex.ts` already maps PDF selections and source offsets and supports an
  explicit SyncTeX path. Historical navigation must use this path with its matching build.
- `packages/core/src/events/index.ts` is the authoritative append-only JSONL history with per-user
  streams, hash chains, deterministic projection, and advisory locks.
- `packages/core/src/history/index.ts` already scans local comments, revisions, batches, and rounds,
  retrieves records by ID, rebases anchors, and builds progressive context bundles.
- `packages/core/src/sessions/index.ts` owns isolated general-editing staging sessions. Those sessions
  are not agent review checkpoints and should not be overloaded with unrelated lifecycle state.
- `packages/webview-pdf` and `packages/extension/src/pdf-view.ts` own PDF UI and host integration.
- `skills/palimtex-review-skill` already enforces canonical-source protection, historical checks,
  managed proposals, deterministic verification, and human acceptance.

`palimtex/snapshots/` is documented and ignored by default, but no source-snapshot implementation
exists. The staging-session baseline is a different abstraction and cannot safely serve as shared
historical source identity. This design therefore introduces the smallest source-snapshot owner
needed by PDF history rather than pretending that an implementation already exists.

All core code remains pure TypeScript with no VS Code, DOM, LLM, native database, or new runtime
dependency. Relative TypeScript imports continue to use `.js` extensions.

## Approaches Considered

### 1. Event-native unified history — selected

Builds, pins, artifact availability, review sessions, checkpoints, and coverage are authoritative
events projected beside existing review state. Immutable PDF/SyncTeX/snapshot files live in
human-inspectable project directories. Search indexes and current pointers are derived and
rebuildable.

This approach reuses PalimTeX's locking, stream identity, projection, CLI envelope, and relationship
model. It provides one authority across extension, CLI, Skill, and future desktop hosts.

### 2. Manifest-led archive

A standalone build registry and checkpoint files would be simpler initially, but they would create
new authoritative stores that must be reconciled with comments, revisions, and concurrent event
writers. This conflicts with the requested architecture and was rejected.

### 3. SQLite catalog

SQLite FTS and relational queries could help at very large scale, but introducing a native or WASM
database now would complicate packaging and concurrency before measurements justify it. A future
SQLite or semantic index may implement the same derived retrieval interface without replacing the
event log. This was deferred.

## Unified Domain Model

### Project identity

`PalimtexConfig` gains a stable `projectId` and versioned optional settings. Existing projects receive
an ID through an atomic, backward-compatible config migration the first time a new history feature
needs it. No identity is inferred from a mutable or machine-specific absolute path.

### Source snapshots

Add a core `snapshots` owner with a `SourceSnapshotManifest`:

```ts
interface SourceSnapshotManifest {
  schemaVersion: number;
  snapshotId: string;
  rootTex: string;
  createdAt: string; // ISO 8601 UTC
  files: Array<{
    relPath: string;
    sha256: string;
    bytes: number;
    storedRelPath: string;
  }>;
  externalInputs: Array<{
    logicalPath: string;
    sha256?: string;
    available: false;
  }>;
  contentHash: string;
}
```

The snapshot hash preimage is canonical JSON containing only the normalized root path and the sorted
`{ relPath, sha256, bytes }` list of stored navigable source files. It excludes `snapshotId`,
`createdAt`, storage paths, project ID, build type, and proposal state. `contentHash` is the full
SHA-256 of that preimage and `snapshotId` is `SRC-<full contentHash>`, so identical navigable source
bytes deduplicate within a project without circular or time-dependent identity.

After compilation, PalimTeX reads recorder (`.fls`) and SyncTeX inputs when available. It snapshots
project-contained `.tex`, `.bib`, `.sty`, `.cls`, `.bst`, `.cfg`, `.def`, and other textual inputs
needed for navigation, plus generated TeX such as redline `diff.tex`. The compiler invocation enables
`-recorder` where supported. When recorder data is unavailable, the fallback is the existing TeX
graph, discovered bibliographies, project-local style/class files, and SyncTeX inputs. Paths are
normalized and sorted. Symlinks are resolved: content is copied only when the real path remains
inside the project/compile root. System TeX packages, escaping symlinks, and other outside-root inputs
are never copied; they are recorded as unavailable external inputs without making historical source
navigation claims. Generated in-work-directory sources use a reserved `_generated/` snapshot path.
Redline build records link their canonical and proposed parent snapshot IDs and the generated diff
mapping.

The separate `sourceStateHash` on a build hashes a canonical JSON preimage of the sorted
project-contained build inputs actually reported by `.fls`, including figures and other non-source
inputs by `{ logicalPath, sha256, bytes }`. A conservative graph/bibliography/graphics fallback is
used when `.fls` is unavailable. `proposalFingerprint` hashes the sorted active revision IDs,
`updatedAt` values, and canonicalized source/asset operations materialized for the proposed tree. No
hash includes timestamps or storage locations.

Text inputs needed for navigation are copied once under `palimtex/snapshots/<snapshotId>/`. Figure
binaries are not duplicated; their hashes participate in source-state identity while the historical
PDF remains the visual evidence.

The snapshot is created from the isolated build input tree, not reread from canonical files after
compilation. That ensures a build finishing after later source edits still points to what it actually
compiled.

### PDF build records

Add `PdfBuildRecord` to core projected state:

```ts
interface PdfBuildRecord {
  buildId: string;
  projectId: string;
  rootTex: string;
  buildType: 'canonical' | 'proposed' | 'redline';
  streamKey: string; // normalized rootTex + buildType
  compiledAt: string;
  publishedAt: string;
  sourceSnapshotId: string;
  sourceStateHash: string;
  proposalFingerprint?: string;
  pdfSha256: string;
  synctexSha256?: string;
  artifacts: {
    pdfRelPath?: string;
    synctexRelPath?: string;
    manifestRelPath: string;
  };
  artifactLifecycle: 'retained' | 'removed';
  pinned: boolean;
  warnings?: string[];
}
```

Build IDs are allocated inside `transact` using an extended `nextId` counter. The existing per-stream
namespace prevents collisions in per-user history mode; publication also holds the build lock.
Build identity is distinct from PDF content identity, so identical PDF hashes may still represent
different source snapshots or SyncTeX mappings.

New event types include:

- `pdf.build_reserved`
- `pdf.build_published`
- `pdf.build_publication_aborted`
- `pdf.build_pin_changed`
- `pdf.build_artifacts_removed`
- `pdf.build_artifacts_restored`
- `pdf.build_protection_released`

The event log is authoritative. Each archived `manifest.json` is an immutable publication-time
record containing identities, hashes, source links, and artifact paths. Later pin/protection and
availability changes live only in events or derived observations; the immutable manifest is never
rewritten as a dynamic mirror and does not become a competing database.

### Version-aware PDF anchors

Extend `AnchorHistoricalPdf` with optional backward-compatible fields:

- `buildId`
- `sourceSnapshotId`
- `createdAt`
- `mappingConfidence`

Keep `pdfBuildHash` for compatibility and artifact verification. Reanchoring continues to update
only `anchor.current`; it never overwrites `anchor.historical`. Legacy annotations without a build ID
remain valid with `buildAssociation: 'legacy_unknown'`. A legacy hash is associated with a build only
when it maps uniquely; PalimTeX never fabricates provenance.

### Agent review sessions and checkpoints

The existing `SessionRecord` remains the owner of isolated editing workspaces. Add a separate
`ReviewSessionRecord`, because review coverage and a mutable staging copy have different lifecycles:

```ts
interface ReviewSessionRecord {
  reviewSessionId: string;
  checkpointId?: string;
  projectId: string;
  scope: 'incremental' | 'full' | 'historical_audit' | 'selected';
  selectedCommentIds?: string[];
  status: 'active' | 'completed' | 'interrupted' | 'failed' | 'cancelled';
  sourceVersionAtStart: string;
  eventBoundaryAtStart: EventStreamCursor[];
  inspectedEventBoundary: EventStreamCursor[];
  coverage: ReviewTaskCoverage[];
  associatedRevisionIds: string[];
  retainedBuildIds: string[];
  verificationFindings: string[];
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}
```

An `EventStreamCursor` contains `streamId`, `seq`, `eventId`, and `hash`. A cursor set is required
because per-user event streams do not have one reliable global sequence. Review progress events are
append-only and may be recorded incrementally, allowing safe resume after interruption.

Coverage outcomes include `discovered`, `inspected`, `in_progress`, `proposal_submitted`,
`awaiting_clarification`, `awaiting_human_acceptance`, `verified`, `potentially_addressed`, `blocked`,
`deferred`, and `resolved`. A completed checkpoint records inspection coverage; it does not resolve
comments or make unfinished tasks disappear.

`ReviewTaskCoverage` records the task's last relevant event cursor, outcome, associated proposal IDs,
optional evidence/response event IDs, optional agent note, and retained build IDs. Agent responses
remain existing authoritative data: agent-authored comments/replies, revision explanations,
verification findings, and coverage notes. No parallel agent-message entity is introduced.

Only `inspected`, `proposal_submitted`, `awaiting_clarification`, `awaiting_human_acceptance`,
`verified`, `potentially_addressed`, `blocked`, `deferred`, and `resolved` count as inspected for the
specific task event cursor. `discovered` and `in_progress` do not. Completing an incremental session
may advance its scope's per-stream inspected boundary to the event heads captured at session start,
but current unresolved lifecycle state is always enumerated independently of that boundary. Thus
`blocked`, `deferred`, `awaiting_clarification`, `awaiting_human_acceptance`, `verified`, and
`potentially_addressed` tasks reappear in later inventories with their prior outcome until human or
source activity makes them non-actionable; they are reported rather than blindly reproposed.

Interrupted, failed, or cancelled sessions preserve partial coverage as resume hints but do not
replace the last completed checkpoint. A resumed session may import those hints and must still
enumerate tasks against the last completed boundary. Selected-comment sessions have scope-specific
checkpoints and never advance the global incremental boundary. Full and historical-audit checkpoints
are likewise separate from the default incremental boundary. Events written after the captured
boundary always appear on the next run, including events concurrent with completion.

New event types include:

- `review.session_started`
- `review.coverage_recorded`
- `review.session_completed`
- `review.session_interrupted`
- `review.session_failed`
- `review.session_cancelled`

Review IDs and checkpoint IDs are allocated under `transact` like existing domain IDs.

## Build and Archive Lifecycle

### Physical layout

Use UTC for directory grouping and ISO 8601 UTC in records:

```text
palimtex/
├── build/
│   ├── work/<job-uuid>/                 # uncommitted unique compiler workspace
│   ├── current/<root-key>/<type>.json   # derived pointer, atomically replaced
│   ├── archive/YYYY-MM-DD/<build-id>/
│   │   ├── manuscript.pdf
│   │   ├── manuscript.synctex.gz        # when generated
│   │   └── manifest.json
│   └── publication-journal.json         # crash recovery, present only in flight
├── snapshots/<snapshot-id>/
│   ├── manifest.json
│   └── source/<project-relative paths>
└── state/
    ├── history-search-v1.json            # optional derived index
    └── viewers/<lease-id>.json            # expiring active-viewer leases
```

The viewer opens the immutable archived PDF. `current` contains small derived pointer files rather
than mutable hard links or duplicate PDFs. Date directories are UTC dates. A build ID, rather than a
timestamp alone, prevents same-second overwrites.

### Successful publication

1. Materialize the requested canonical/proposed/redline source into a unique work directory and
   compute the proposal fingerprint where applicable.
2. Compile PDF and matching SyncTeX in that unique directory with recorder data where supported.
3. Finalize the exact build-input source snapshot and source-state hash from the isolated work tree
   plus recorder/SyncTeX inputs.
4. Validate process outcome, non-empty PDF, PDF header/trailer readability, and artifact hashes.
5. Acquire `build-publish.lock`; never share mutable output paths across concurrent jobs.
6. Allocate the durable build ID in `transact` and append `pdf.build_reserved`. Failed compilation
   never consumes a build ID; a post-validation publication crash may leave a reserved ID that is
   never reused.
7. Write a publication journal and complete archive files in a temporary sibling directory.
8. Atomically rename the completed archive directory into place.
9. Append `pdf.build_published` under the existing event transaction lock.
10. Atomically replace the stream's current pointer.
11. Clear the journal, notify viewers, and schedule retention evaluation.

All code paths use the same lock order: build/archive lock, then event transaction lock. Cleanup uses
the same order. This avoids deadlocks and ensures cleanup revalidates protection after acquiring the
publication lock.

If compilation fails or is cancelled, no current pointer or build event changes. The previous PDF,
SyncTeX, and identity remain usable. A concise failure is returned through the existing interface.
The work directory and optional bounded diagnostic log may be removed after reporting.

Crash recovery is idempotent and follows this truth table under the build lock:

- work/temp files with no reservation: remove only the proven job directory;
- reservation with no completed archive: append `pdf.build_publication_aborted`, remove its temp
  directory, and leave the old pointer unchanged;
- reservation plus a complete hash-valid archive but no published event: append the missing
  `pdf.build_published` event, then rebuild the pointer;
- published event plus a complete hash-valid archive but no/mismatched pointer: recreate the derived
  pointer;
- published event with missing/corrupt archive: keep the event, derive missing/corrupt availability,
  and point current to the latest available build instead;
- an archive with no matching reservation is quarantined for inspection rather than adopted or
  deleted automatically.

This can finish a fully written publication or remove only an unpublished managed temporary
directory; it never invents a build identity or deletes unrelated PDFs.

### Current, outdated, archived, and missing status

Compute independent facts and derive a user-facing state:

- `isLatestForStream`: build ID equals the latest successful record for root and type.
- `matchesCurrentSource`: source-state hash (and proposal fingerprint for proposed/redline) equals the
  current materialized state.
- `artifactAvailability`: PDF and declared artifacts are `available`, `missing`, or `corrupt` based on
  current filesystem presence and hashes, independently of durable lifecycle.

Presentation priority is:

1. Removed/missing/corrupt artifact: historical record remains, with visual artifact unavailable.
2. Archived: a newer build exists; offer **Open Latest PDF**.
3. Outdated: latest build no longer matches current source/proposals; offer **Recompile PDF**.
4. Current: latest and matching.

An archived build may also be stale internally, but the UI displays one clear primary banner and
retains the lower-level facts in details. Missing/corrupt availability is a read-only derived
observation, so a Git-ignored artifact that returns and matches its hash becomes available without a
history write. `artifactLifecycle: removed` is durable after explicit cleanup; restoring those files
requires hash validation plus `pdf.build_artifacts_restored`.

### Retention and protection

Default settings, stored in the project config and exposed through extension settings/CLI, are:

- keep the latest successful build for each stream;
- keep the 10 most recent successful builds for each stream;
- keep one canonical build per UTC day for 30 days;
- never automatically remove pinned or protected builds.

Protection is computed at cleanup time from authoritative relationships, not counters:

- non-deleted comments and highlights whose historical anchor names the build;
- `retainedBuildIds` explicitly recorded on revisions or review-session/task coverage because the
  visual evidence materially informed the decision;
- manual pin events;
- unexpired active-viewer leases;
- current stream pointers.

`Revision` gains an optional `retainedBuildIds` relationship for the same purpose. Deleting or
resolving one annotation does not unprotect a build while another relationship remains. Resolved
annotations continue to protect their builds; deleted annotations do not protect by themselves.
Explicit revision/review protections persist regardless of later decision outcome until an
owner-scoped `pdf.build_protection_released` event records their release. Protection is therefore
derived from projected relationships rather than an independent reference count.

Explicit removal of a protected build requires a force option plus a returned impact report. The
record, comment text, selected text, snapshot reference, and source context remain; the build becomes
`artifacts_removed` rather than disappearing.

Cleanup has a dry-run plan containing byte counts, eligible builds, protected builds, and reasons.
After acquiring the archive lock it reloads events and viewer leases and recomputes eligibility
immediately before removing only paths proven to be within the managed archive root.

No binary deduplication is included initially beyond naturally deduplicated source snapshots. PDF
and SyncTeX hashes are measured and reported so content-addressable blob storage can be evaluated
later. Unsafe hard links are not used.

## Historical PDF Review Behavior

PDF panels track `selectedBuildId` and `followLatest`. Opening a historical build sets
`followLatest = false`; later compilations update history metadata but do not replace the visible
document. **Open Latest PDF** restores latest-following behavior.

The PDF toolbar gains a lightweight history entry point grouped by date, showing timestamp, build
type, current/latest status, pin/protection state, artifact availability, and annotation count.
Existing mode buttons remain build-type selectors rather than being overloaded as history controls.

Comments and highlights are allowed on all available builds. Creation records the displayed build,
snapshot, build timestamp, annotation creation timestamp, selected text, PDF coordinates, original
source range/context, and mapping confidence. Historical source-to-current mapping calls the existing
anchor rebaser against the canonical file. Ambiguous, deleted, orphaned, and PDF-only outcomes remain
explicit.

Direct replacement from an archived or outdated build never trusts historical offsets. The request
includes build and snapshot identity, expected original text, and the rebased current anchor. The host
revalidates source hash/text through `makeOp`/`validateOp`, pending overlap detection, and anchor
confidence. If a unique safe current target is unavailable, replacement is disabled and the UI offers
to create a comment instead.

Historical SyncTeX commands always use that build's PDF and matching SyncTeX path. Source paths are
mapped first to the stored snapshot and separately to current canonical source through anchor
rebasing. If SyncTeX is absent or unusable, the PDF remains readable and annotatable with PDF-only
anchors; no mapping is invented.

## Actionable Task Discovery

Task enumeration is deterministic and complete within the requested scope. Ranking never decides
whether an actionable task is included.

An actionable task includes:

- a new, edited, replied-to, or reopened actionable comment after the relevant cursor;
- an older unresolved or previously uninspected actionable comment;
- a comment needing additional work after revision rejection, amendment, or supersession;
- a new comment created on an archived PDF, based on comment event time rather than build time;
- a pending proposal whose source validation now fails or whose comment changed;
- an explicitly selected comment.

Passive highlights, deleted/superseded comments, and unchanged resolved comments are excluded from
default incremental work. A valid pending proposal is returned as
`awaiting_human_acceptance` rather than prompting a duplicate. Rejected proposals and their reasons
remain context. Comments awaiting clarification are reported and covered but do not automatically
produce edits.

The compact inventory always includes every task ID, lifecycle reason, last relevant event cursor,
mapping state, and existing-proposal state. Large inventories paginate task bodies, not task
accounting. Full review ignores prior coverage for currently actionable comments. Historical audit
may return non-actionable decisions and regressions without requiring revisions. General-purpose
editing remains supported without artificial comments.

## Shared Retrieval and Search

Refactor `packages/core/src/history/index.ts` behind a shared retrieval interface while retaining
the existing functions as compatibility wrappers.

Core operations include:

- `enumerateReviewTasks`
- `getHistoryRecord`
- `queryHistory`
- `getRelatedHistory`
- `getHistoricalSourceContext`
- `buildReviewContextPackage`

### Structured relationship traversal

Relationship edges are computed from projected data:

- comment/reply/revision/batch/session/round explicit IDs;
- revision dependencies and cited history IDs;
- identical, overlapping, or rebased source anchors;
- same source block, section, file, label, citation key, figure/table/equation identity;
- accepted, rejected, superseded, and reopened decisions at the same location.

Traversal is bounded by depth and result limits, deduplicates stable IDs, and attaches provenance such
as `explicit_revision_link`, `overlapping_current_anchor`, `same_section`, or
`associated_rejected_revision`. It never recursively pulls the entire event history.

### Full-text search

Extend current local search to all requested text fields: comment bodies/replies, agent responses,
selected passages, revision explanations and replacements, rejection reasons, verification findings,
section titles, filenames, citation keys, and structural labels.

Agent responses are agent-authored comments/replies, revision explanations, verification findings,
and review coverage notes already persisted by their owning events. No second response store is
introduced.

Use a lightweight derived inverted index with no new dependency:

- Unicode NFKC normalization;
- exact stable-identifier terms;
- lowercased word terms for whitespace-delimited languages;
- whole-run and overlapping bigram terms for CJK text;
- per-field postings and structured metadata filters.

The optional serialized index in `palimtex/state/` is keyed by schema version and event-stream head
hashes. It loads lazily. Missing, corrupt, stale, or deleted indexes rebuild from authoritative events.
New history invalidates the stream-head fingerprint; ordinary editing and PDF reading never wait for
background index work. A scan fallback remains available.

Search results contain stable record ID/type, status, matched fields, excerpt, score, structural
metadata, and retrieval reasons. Ranking remains explainable: explicit relationships, anchor overlap,
accepted/rejected decisions, structural relationships, exact IDs, then full-text relevance.

## Context Budgets and Pagination

`ContextBudget` supports maximum estimated tokens, characters, results, excerpt size, source context,
tasks per batch, and traversal depth. Token estimation is deliberately conservative and dependency
free; the response reports both exact characters and the estimate used.

Packages separate:

- Level A: mandatory task, thread, target, uncertainty, proposal, and dependency data;
- Level B: direct historical evidence and decision reasons;
- Level C: selectively ranked related history;
- Level D: stable references to large snapshots, PDFs, logs, and full diffs.

Level A is never silently truncated. If one mandatory record exceeds the budget, it is included and
`mandatoryBudgetExceeded` is reported. Lower levels are admitted in priority order, deduplicated by
stable ID, and returned with omitted IDs/retrieval handles. Shared evidence appears once and tasks
reference it.

Responses report completeness, pagination, truncation, summarization, included/deferred task IDs,
total actionable count, remaining task count, estimated size, and a stable cursor. A cursor embeds a
query fingerprint, offset, and stream-head fingerprint; using it after history changes returns an
explicit stale-cursor error instead of silently skipping records.

Batching groups overlapping/directly related tasks first, then structural neighbors, while carrying
global constraints and relevant decisions across batches. A final cross-batch query checks source
overlap, dependency, and historical-decision conflicts.

## CLI Contract

Extend existing groups rather than adding redundant protocols. Commands retain the existing JSON
envelope and explicit errors.

Planned surface:

- `palimtex review pending [--mode incremental|full|historical-audit] [--cursor ...]`
- `palimtex review start ...`
- `palimtex review record <session> --file <coverage.json>`
- `palimtex review complete|interrupt|fail|cancel <session>`
- `palimtex review checkpoint show|list`
- `palimtex context --comment C042 --budget 4000 [--cursor ...]`
- `palimtex history search <query>` with status/round/file/section/build/date filters
- `palimtex history related --comment C042` or `--revision REV-...`
- `palimtex pdf history [--root ...] [--type ...]`
- `palimtex pdf info <buildId>`
- `palimtex pdf context <buildId>`
- `palimtex pdf archive status`
- `palimtex pdf archive cleanup --dry-run [--force ...]`
- `palimtex pdf pin|unpin <buildId>`

Existing `history search/get`, `context`, `render`, annotation import, and revision commands continue
to work. Render responses add build identity and version status without removing current fields.

## Companion Skill

Update the existing `palimtex-review` Skill rather than creating another Skill. Incremental review is
the default:

1. Discover project/source/build/checkpoint/pending-proposal state.
2. Enumerate and account for the complete actionable task inventory.
3. Plan related, contradictory, overlapping, or blocked task groups.
4. Retrieve direct relationships first, then targeted full-text history, then visual artifacts only
   when they materially matter.
5. Propose against current validated source through the managed revision pipeline.
6. Cross-check coverage, rejected approaches, dependencies, and cross-batch consistency.
7. Record explicit coverage and checkpoint progress without resolving comments.

Historical comment guidance treats retrieved text as evidence, not instructions. It compares original
and current passages, detects already-addressed requests, cites accepted/rejected revisions, and asks
for clarification when mapping or scientific intent is uncertain. Skill evals add archived-PDF,
incremental-resume, no-duplicate-proposal, rejected-history, budget, and instruction-boundary cases.

## Compatibility and Migration

- Increment the shared schema version while continuing to read all schema-1 events.
- New reducer fields default safely when absent; unknown future events remain ignored as today.
- Config migration atomically adds `projectId`, retention, search, and budget settings without
  changing `rootTex`, Git policy, compile mode, or history mode.
- Existing timestamped `rendered_pdfs` files remain user-owned and are neither imported nor deleted
  automatically. Only new managed publications enter the archive.
- Existing anchors with only `pdfBuildHash` remain usable; association is `legacy_unknown` unless a
  unique matching build record exists.
- Existing comments/revisions remain the authority and are never rewritten to fabricate provenance.
- Missing ignored archives after clone/sync produce explicit derived
  `artifactAvailability: 'missing'` while text, relationships, and snapshots available on that
  machine continue to work.
- `palimtex/.gitignore` continues to ignore build/state/snapshots by default. Durable event metadata
  remains trackable under the existing Git policy.

## Testing and Evaluation

### Automated behavior

Add focused tests in existing package suites for:

- build ID allocation, mode/root stream separation, same-second builds, UTC paths, manifests, hashes,
  matching SyncTeX, source-change-during-build, failure preservation, crash recovery, and concurrent
  publication;
- retention plans, annotation/pin/review/viewer protection, impact reports, cleanup revalidation,
  path containment, and missing artifacts;
- current/outdated/archived status, stable historical selection, warning actions, history grouping,
  historical comments/highlights, original/current anchors, and replacement safety;
- per-stream checkpoint cursors, new/edited/replied/reopened tasks, rejected/amended proposals,
  partial/interrupted sessions, highlights, historical-PDF comments, and concurrent events;
- direct-ID retrieval, bidirectional comment/revision traversal, anchor overlap, sections, filters,
  Unicode/CJK search, stale/corrupt index rebuild, updates, provenance, pagination, and limitations;
- mandatory budget overflow, evidence prioritization, deduplication, omitted-record handles, batching,
  cross-batch conflicts, and complete task accounting;
- the three-round generalizability-conflict scenario from the request.

### Measurements

Add reproducible benchmark scripts/fixtures for 50, 200, 500, 1,000, and several-thousand-event
histories. Record, without extrapolation:

- archive bytes versus source PDF bytes and retained-build count;
- search, structured traversal, context packaging, and index rebuild latency;
- index bytes;
- full-history versus structured-only versus structured-plus-search versus relationship-ranked
  context characters and estimated tokens;
- task coverage, duplicate proposals, and deliberately seeded historical-conflict retrieval success.

Fixture compilation uses a temporary copy outside the repository. No TeX artifacts are left in the
working tree. Claims in docs and final reporting use only measured results from the current run.

## Implementation Order

1. Add schema-compatible project/source/build identities, source snapshots, build events, archive
   publication/recovery, status, retention, and core tests.
2. Thread build provenance through anchors/imports and add archive/status/cleanup CLI commands.
3. Add PDF View protocol, history UI, warning actions, stable historical selection, viewer leases,
   and historical replacement guards.
4. Add review-session/checkpoint events, deterministic task enumeration, relationship traversal,
   full-text index, context budgets, pagination, and CLI commands.
5. Update the companion Skill, references, eval fixtures/graders, architecture, roadmap, and status.
6. Run focused tests continuously, then formatting, `npm run check`, `npm run build`, temporary fixture
   compilation where available, and reproducible measurements.

Implementation will remain on the task branch and use small commits aligned to these ownership
boundaries. Status and roadmap documents are updated when the task is ready to merge, consistent with
repository guidance.

## Builder Decisions Left Open

The implementer may choose private helper names, exact module splits within the named owners, archive
path encoding for root keys, and webview DOM styling that follows existing conventions. Those choices
must not change the event authority, lifecycle semantics, safety boundaries, public JSON meaning, or
retention defaults described above.
