---
name: core/src/snapshots
description: Stored versions of a document's text and figures (`@palimtex/core`): source snapshots of builds, the content-addressed blob store, daily text versions, named checkpoints (manual and automatic), and finding, listing and restoring stored versions; look here before storing or reading any earlier state of the project's files.
depends: Node built-ins (fs, path, crypto, zlib) and sibling core modules (events for the lock and build records, project, latex, util)
---

## Owns / does not own

Owns what is stored under palimtex/snapshots/: snapshot manifests (`SRC-<hash>/manifest.json`), the blobs they name (`blobs/<sha256>[.gz]`), and daily version pointers (`daily/<document key>/<YYYY-MM-DD>.json`); and checkpoints, which are events (`checkpoint.*`, projected in `../events/`) naming snapshots and builds.
Build records, archive retention and the cleanup that removes unused snapshots and blobs live in `../pdf/archive.ts` (it keeps what live checkpoints name); compiling a stored version is `../verify/` (`fromVersion`); the CLI and the extension only call these.

## What is where

- `index.ts`: snapshot identity, capture and reads; schema 1 (full copies per folder) is still read, schema 2 stores every file (figures too) once as a blob; `captureSourceSnapshot` (under the snapshots lock), `captureSourceSnapshotLocked`, `getSourceSnapshot`, `readSnapshotSource`, `readSnapshotFile` (text or figure bytes), `restoreSnapshotFiles` (a version into a folder), `isTextInputFile` (what a snapshot stores as text), `LOCAL_SUPPORT_EXTENSIONS` (class and style files kept beside sources; also what a submission copy takes without a build record), `computeSourceSnapshotIdentity`, `isInVersionsOf` (whether a document's versions hold a file, told by its .tex files alone), `computeBuildInputInventory` (a build's inputs: what latexmk's recorder lists, plus the .bib and local .bst BibTeX read, from its .blg, and biber's data sources, from its .bcf), `computeSourceStateHashForInputs`, `SNAPSHOTS_LOCK`, `fileStamp`; file hashes reused while size, file times and inode are unchanged (`reuseHashes`); every project file read through one reader (`readFile`, default synchronous), some as another text has them (`overlay`)
- `blobs.ts`: the content-addressed store, write-once and atomic; text gzipped, binaries only when that saves 10%; `storeBlob`, `readBlob` (checks the hash and that the store is not linked elsewhere), `findBlob`, `blobListSteps` (every blob, as file steps), `blobsDir`
- `daily.ts`: one text version per document per local day, taken only when its text or figures changed, a later change that day replacing it, no event written; `recordDailyTextVersion`, `recordDailyTextVersions` (every document, never throws, synchronous: the CLI), `recordDailyTextVersionsAsync` (VS Code: every file read without blocking, with the builds' stall timeout; a file that stalls or is cloud-only makes that document `skipped`, nothing written), `listDailyTextVersions` (its steps: `dailyTextVersionSteps`), `partitionDailyTextVersions` (what cleanup keeps), `removeDailyTextVersion`, `dailyVersionsDir`; the local day is `localDateKey` in `../util/format.ts`
- `daily.ts` also holds the one non-blocking reader of project files for snapshot code in VS Code (`AsyncProjectFileReader`, `ProjectFileUnavailableError`, `stalledFileError`), used by daily versions and checkpoints, and kept per project by VS Code's views: `revalidate` forgets files changed since, `prefetch`, `text` (the same function until a file changes), `unavailable: 'empty'` for views, `isUtf8`
- `checkpoints.ts`: named checkpoints (CKP-001), each a snapshot and an Original PDF build per document; add (all documents now, or a past build, which it pins), rename, Keep, delete (people only), a kept build of exactly that text reused (its recorded source state), pending PDFs built through a caller's render, the automatic return checkpoint (after N days away, once per absence, capped) and its notice; a text of one file about to be written over or dropped kept as one, in the documents it is in and without their figures (`keepFileText`, `documentsOfFile`: the desktop app's question; `keptFile` marks it, its PDF state is `none`); `addCheckpoint`, `createCheckpoint`, `checkpointFromBuild`, `renameCheckpoint`, `keepCheckpoint`, `deleteCheckpoint`, `checkpointNameProblem`, `listCheckpoints`, `getCheckpoint`, `findCheckpoint`, `captureDocumentVersion`, `attachCheckpointPdfs`, `pendingCheckpointPdfs`, `recordCheckpointPdf`, `buildCheckpointPdfs`, `takeAutomaticCheckpoint`, `textChangedSince`, `describeAutomaticCheckpoint`, `updateCheckpointSettings`, `checkpointHoldings` (what cleanup keeps), `CheckpointError`
- `versions.ts`: finding a stored version by day, checkpoint (ID or exact name) or snapshot ID, and listing daily versions, build snapshots and checkpoints per document with size and changed figures; `resolveTextVersion`, `listTextVersions`, `TextVersionError`

## Depends on / used by

Imports `../events/` (`withEventLock`, `transact`, build records for listing), `../project/` (roots, config, include graph), `../latex/`, `../util/`, and `../verify/` only for types (a caller's render) and its shadow tree module (watched reads). Used by `../pdf/archive.ts` (publishing and cleanup), `../verify/` (build snapshots, rebuilding a version, a Redline against a stored version), `../pdf/synctex.ts` and `../history/` (historical text), the CLI (`status`, `render`, `versions list`, `checkpoint`) and the extension (daily versions on save, checkpoints, PDF View's History, the Settings page).

## Build and test

Built with the core (`npm run build`). Tests: `snapshots` (identity, schema 1 and 2 reads, blob store properties), `text-versions` (daily versions, cleanup, rebuild, listing) and `checkpoints` in the core test folder, plus `pdf-archive`; run one with `npx vitest run packages/core/test/<file>`.

## Rules when changing here

- Everything under palimtex/snapshots/ must be safe in a synced folder (Google Drive): files named by content are written once (temp file, then rename), never rewritten; a day's pointer is the only file replaced, at most once a minute from VS Code.
- Write blobs and manifests, and remove them, only under `SNAPSHOTS_LOCK`; cleanup leaves blobs younger than an hour.
- Never write an event for a daily version. Never store TeX Live's own files (they are `externalInputs`).
- In the extension host, read project files only through `recordDailyTextVersionsAsync` (a synchronous read of a cloud-only file freezes VS Code, KF D4); read every file a snapshot needs before writing any of it.
- A snapshot ID hashes the root, its text files and (when there are any) its binary files; keep schema-1 manifests readable and their IDs valid.
- Checkpoint IDs come from `nextId` inside `transact`; rename, Keep and delete refuse anyone but a person (`CHECKPOINT_HUMAN_ONLY`). The automatic checkpoint never runs, or writes, in a folder without palimtex/config.json, and reads only PalimTeX's own storage (the extension reads project files only through `AsyncProjectFileReader`).
