---
name: core/src/snapshots
description: Stored versions of a document's text and figures (`@palimtex/core`): source snapshots of builds, the content-addressed blob store, daily text versions, and finding, listing and restoring stored versions; look here before storing or reading any earlier state of the project's files.
depends: Node built-ins (fs, path, crypto, zlib) and sibling core modules (events for the lock and build records, project, latex, util)
---

## Owns / does not own

Owns what is stored under palimtex/snapshots/: snapshot manifests (`SRC-<hash>/manifest.json`), the blobs they name (`blobs/<sha256>[.gz]`), and daily version pointers (`daily/<document key>/<YYYY-MM-DD>.json`).
Build records, archive retention and the cleanup that removes unused snapshots and blobs live in `../pdf/archive.ts`; compiling a stored version is `../verify/` (`fromVersion`); the CLI and the extension only call these.

## What is where

- `index.ts`: snapshot identity, capture and reads; schema 1 (full copies per folder) is still read, schema 2 stores every file (figures too) once as a blob; `captureSourceSnapshot` (under the snapshots lock), `captureSourceSnapshotLocked`, `getSourceSnapshot`, `readSnapshotSource`, `readSnapshotFile` (text or figure bytes), `restoreSnapshotFiles` (a version into a folder), `isTextInputFile` (what a snapshot stores as text), `computeSourceSnapshotIdentity`, `computeBuildInputInventory`, `computeSourceStateHashForInputs`, `SNAPSHOTS_LOCK`, `fileStamp`; file hashes reused while size, file times and inode are unchanged (`reuseHashes`); every project file read through one reader (`readFile`, default synchronous)
- `blobs.ts`: the content-addressed store, write-once and atomic; text gzipped, binaries only when that saves 10%; `storeBlob`, `readBlob` (checks the hash and that the store is not linked elsewhere), `findBlob`, `listBlobs`, `blobsDir`
- `daily.ts`: one text version per document per local day, taken only when its text or figures changed, a later change that day replacing it, no event written; `recordDailyTextVersion`, `recordDailyTextVersions` (every document, never throws, synchronous: the CLI), `recordDailyTextVersionsAsync` (VS Code: every file read without blocking, with the builds' stall timeout; a file that stalls or is cloud-only makes that document `skipped`, nothing written), `listDailyTextVersions`, `partitionDailyTextVersions` (what cleanup keeps), `removeDailyTextVersion`, `localDateKey`, `dailyVersionsDir`
- `versions.ts`: finding a stored version by day or snapshot ID, and listing daily versions and build snapshots per document with size and changed figures; `resolveTextVersion`, `listTextVersions`, `TextVersionError`

## Depends on / used by

Imports `../events/` (`withEventLock`, build records for listing), `../project/` (roots, config, include graph), `../latex/`, `../util/`. Used by `../pdf/archive.ts` (publishing and cleanup), `../verify/` (build snapshots, rebuilding a version, a Redline against a stored version), `../pdf/synctex.ts` and `../history/` (historical text), the CLI (`status`, `render`, `versions list`) and the extension (daily versions on save, PDF View's History).

## Build and test

Built with the core (`npm run build`). Tests: `snapshots` (identity, schema 1 and 2 reads, blob store properties) and `text-versions` (daily versions, cleanup, rebuild, listing) in the core test folder, plus `pdf-archive`; run one with `npx vitest run packages/core/test/<file>`.

## Rules when changing here

- Everything under palimtex/snapshots/ must be safe in a synced folder (Google Drive): files named by content are written once (temp file, then rename), never rewritten; a day's pointer is the only file replaced, at most once a minute from VS Code.
- Write blobs and manifests, and remove them, only under `SNAPSHOTS_LOCK`; cleanup leaves blobs younger than an hour.
- Never write an event for a daily version. Never store TeX Live's own files (they are `externalInputs`).
- In the extension host, read project files only through `recordDailyTextVersionsAsync` (a synchronous read of a cloud-only file freezes VS Code, KF D4); read every file a snapshot needs before writing any of it.
- A snapshot ID hashes the root, its text files and (when there are any) its binary files; keep schema-1 manifests readable and their IDs valid.
