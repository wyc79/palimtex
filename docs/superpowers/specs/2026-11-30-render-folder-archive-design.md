# Render Folder and PDF Archive Layout Design

Date: 2026-11-30. Builds on the version-aware history design
(`2026-11-30-version-aware-history-design.md`) and the PDF View history UI (plan Task 5).

## Intent

Rendered PDFs currently pile up as `main_revised_<timestamp>.pdf` at the top of a render folder
configured per VS Code workspace, while PalimTeX's version archive is hidden in
`palimtex/build/archive/<UTC date>/<build-id>/manuscript.pdf`. Users look for history in the
render folder and find none.

This design makes the render folder the single, readable home of every recorded PDF, keeps all
other build information in `palimtex/build`, and makes the folder movable without ever losing a
file, even if the move stops abruptly.

## Decisions

- One render folder per project, stored in `palimtex/config.json` as `renderDir`; default
  `palimtex/rendered`; chosen once per project and changeable later through the existing
  **Set Render Output Folder** command / Explorer menu.
- Layout: latest copies on top, immutable archived PDFs under `archive/<local date>/`.
- Only Original (canonical) and Redline builds are recorded in the render folder. Proposed builds
  remain internal (`palimtex/build/archive`), still published so comments made in the Proposed
  view keep exact build provenance, still listed in PDF View History, and subject to cleanup.
- SyncTeX and manifests stay in `palimtex/build` (render folder holds PDFs only). External viewers
  therefore get no SyncTeX for render-folder PDFs; PalimTeX's viewer reads it from `build`.
- Moving the folder is copy → verify → commit → delete, journaled, and resumable.
- Choosing the same folder again continues: it resumes an interrupted move or re-runs organization.
- **Clean Up Old PDFs…** applies the existing keep rules to render-folder archives as well.
- Archived build records follow their files: moves append a relocation event (approach 1 of 3
  considered; rejected: read-time paths relative to the setting, and mirrored copies).

## Layout

```text
<project>/
├── palimtex/
│   ├── rendered/                                   # renderDir (default)
│   │   ├── main_revised.pdf                        # latest Original (any compile with a PDF)
│   │   ├── main_revised_redline.pdf                # latest Redline
│   │   └── archive/
│   │       └── 2026-11-30/                         # local date of publication
│   │           ├── main_revised_183646.pdf         # recorded Original build (immutable)
│   │           └── main_revised_redline_183702.pdf # recorded Redline build (immutable)
│   ├── build/
│   │   ├── archive/<UTC date>/<build-id>/          # manifest.json, manuscript.synctex.gz,
│   │   │                                           # and manuscript.pdf for Proposed builds only
│   │   ├── legacy/                                 # SyncTeX of migrated pre-archive PDFs
│   │   ├── work/<job-uuid>/                        # compiler workspaces (unchanged)
│   │   └── render-move-journal.json                # present only while a move is in flight
│   └── config.json                                 # renderDir
```

Naming:

- Top level: `<stem>.pdf` and `<stem>_redline.pdf` (no top-level Proposed copy), where `<stem>` is the root TeX basename
  without `.tex`. If two recorded roots share a basename, the second and later use
  `<stem>__<parent folder>`. Written atomically (temp file + rename).
- Archive: `archive/<YYYY-MM-DD>/<stem>[_redline]_<HHMMSS>.pdf` from the build's publication time
  in the machine's local time zone; a same-second collision appends `-2`, `-3`, ….
- No timestamped files are written at the top level any more (Render PDF's `timestamp` option is
  retired for the render folder).
- A compile that produces a PDF but exits with LaTeX errors updates the top-level copy (as today)
  and is not recorded.

## Redline Only With Pending Changes

A Redline exists only while pending or draft suggestions change this manuscript: a `.tex` file in
the root's `\input` graph, any other file under the compile root (e.g. `.bib`), or a staged asset.
Suggestions on another manuscript's `.tex` files do not count.

- Without such changes, a Redline render is not compiled or recorded and returns
  `noRedlineChanges` (CLI `render --mode redline` included).
- The PDF View disables Redline with a tooltip; a panel following the latest Redline returns to the
  Original when the last change is accepted or rejected (a historical Redline opened from History
  stays).
- Only what is current is shown: the top-level `<stem>_redline.pdf` is removed once no changes
  remain. A copy identical to a recorded build is deleted (the archive keeps it); any other copy
  (e.g. a Redline compile with LaTeX errors, never recorded) is filed into `archive/` as legacy.
  Organize applies the same rule and never restores a Redline copy without pending changes.

## Data Model Changes

- `PalimtexConfig.renderDir?: string` — project-relative POSIX path, must resolve inside the
  project (real path, no `..`, no symlink escape). Absent means one-time setup has not run.
- `PdfBuildRecord.artifacts.pdfRelPath` keeps meaning "where the PDF is now":
  `<renderDir>/archive/...` for canonical/redline, the build archive directory for proposed.
  `synctexRelPath` and `manifestRelPath` stay in the build archive directory.
- New event `pdf.artifacts_relocated`
  `{ moveId, fromRenderDir, toRenderDir, builds: [{ buildId, pdfRelPath }] }`; the projector
  updates each listed build's `pdfRelPath`. Recorded in the existing hash-chained log under
  `transact`.
- Archive validation stops requiring the PDF to sit beside the manifest: the PDF is located by the
  projected record and validated by `pdfSha256` and containment in a managed PDF root
  (`palimtex/build/archive` or `<renderDir>/archive`). Manifest validation is otherwise unchanged.
- Files in `<renderDir>/archive` not referenced by any build record are **legacy** files: never
  listed in History and never deleted by PalimTeX.

## Publishing

Publication keeps the existing journaled protocol (reserve → temp → rename → published event →
pointer). For canonical/redline builds the PDF's temp file and final rename happen inside
`<renderDir>/archive/<date>/`, and the publication journal records that path so existing crash
recovery can finish or abort it. After publication the top-level latest copy is replaced
atomically. Proposed builds publish exactly as today.

## One-Time Setup

- **New projects:** initialization (CLI `init`, **Initialize Current Project**, first-open consent)
  writes `renderDir: "palimtex/rendered"`; the consent dialog states where PDFs will go and that
  it can be changed later.
- **Already-initialized projects without `renderDir`** (e.g. this user's): before the first render
  after the update, a modal shows the proposed folder (prefilled from the deprecated VS Code
  `palimtex.renderOutputDir` when it resolves inside the project, else the default) and a summary:
  - loose timestamped PDFs (`<stem>[_redline]_<YYYYMMDD-HHMMSS>.pdf`) in the old folder are filed
    as legacy files into `archive/<date>/<stem>[_redline]_<HHMMSS>.pdf`; their `.synctex.gz` files
    and the top-level latest copies' SyncTeX move to `palimtex/build/legacy/`;
  - recorded canonical/redline builds whose PDFs are in `palimtex/build/archive` are relocated into
    `<renderDir>/archive/` (relocation event);
  - stale pre-archive scratch folders `palimtex/build/{canonical,proposed,redline}` and
    `palimtex/build/shadow-*` are deleted;
  - other files in the old folder are left untouched; an old folder outside the project is never
    modified.

  Buttons: **Set Up** (default folder), **Choose Folder…**, **Not Now** (cancels this render;
  asked again next time). Setup runs through the same journaled mover as folder moves and writes
  `renderDir` only when it commits.
- The CLI never migrates: without `renderDir` it renders into `palimtex/rendered` and leaves setup
  to the extension. `--out-dir` stays as a one-off override for the top-level copy only.

## Moving the Render Folder

Entry point: **Set Render Output Folder** (command and Explorer context menu). Targets must
resolve inside the project and must not contain, or be contained by, the current folder.

Protocol (all steps under `build-publish.lock`, the lock publication and cleanup already use):

1. **Plan.** List every file under the current folder (managed archive PDFs, legacy files, latest
   copies, and any other user files) with size and SHA-256. Refuse if a target path exists with
   different content; identical content is accepted as already copied.
2. **Journal.** Atomically write `render-move-journal.json`
   `{ moveId, from, to, phase: "copying", files: [{ relPath, sha256, size }] }`.
3. **Copy.** For each file not already present with a matching hash: copy to
   `<target>.ptx-tmp-<moveId>`, fsync, rename into place, re-hash and compare to the journal.
   Any mismatch stops the move with the source untouched.
4. **Commit.** Under the event transaction lock append `pdf.artifacts_relocated` (carrying
   `moveId`), atomically write `renderDir`, then set the journal phase to `committed`.
5. **Delete.** Remove each source file whose current hash still equals the journal hash (a file
   edited during the move is kept and reported), then empty directories of the old folder.
6. **Finish.** Delete the journal; report moved count, bytes, and any kept files.

### Interruption, recovery, and Continue

- **Committed journal** (stopped after the relocation event): completed automatically before any
  publish, cleanup, or move, and by `palimtex recover`: ensure `renderDir` equals `to`, then finish
  steps 5–6. A journal still marked `copying` whose `moveId` already appears in a
  `pdf.artifacts_relocated` event is treated as committed.
- **Uncommitted journal** (stopped while copying): nothing is rolled back automatically. The
  old folder stays authoritative (`renderDir` unchanged), renders keep publishing there, and the
  extension shows: "Moving rendered PDFs to <to> was interrupted." with **Continue** and
  **Cancel Move**.
  - **Continue**, or choosing `<to>` again in Set Render Output Folder, re-runs the protocol from
    step 1. It re-plans the source (including files published meanwhile) and skips files already
    verified at the target.
  - **Cancel Move** deletes target files whose hash matches the journal, plus `*.ptx-tmp-*`
    leftovers, and then deletes the journal. Source files are never touched.
- **Choosing the current folder again with no move pending** runs **Organize**: re-files stray
  timestamped PDFs at the top level as legacy files, restores missing top-level latest copies from
  the latest available recorded builds, and reports "Already organized" when nothing changes.
  With a move pending, choosing the current folder asks whether to cancel that move.

## Cleanup

`planPdfArchiveCleanup`/`cleanupPdfArchive` keep their keep rules (latest per stream, recent N,
daily canonical, pins, annotations, revisions/review evidence, viewer leases, current pointers).
Removing a build deletes its PDF wherever its record points (render folder or build archive) plus
its build-archive metadata, then empty `archive/<date>/` folders. `assertManagedStorageRoot`
accepts `<renderDir>/archive` in addition to `palimtex/build/archive`. Legacy files and top-level
copies are never removed. The confirmation dialog mentions both locations.

## PDF View and History

- History rows and Open Build use the projected `pdfRelPath` (render folder or build archive) and
  the build-archive SyncTeX.
- **Open Archive Folder** reveals `<renderDir>/archive` (falls back to `palimtex/build/archive`
  when only Proposed builds exist).
- Panels for the latest build may display the top-level copy only when the build was not
  recorded; recorded builds display their immutable archive PDF.

## Error Handling

- Missing render folder: recreated on publish; missing archived PDFs surface as `missing`
  availability (existing behavior).
- Render folder on a cloud drive: copy failures (`ECANCELED`, `EDEADLK`) during a move stop the
  move before commit with the source intact and a message naming the file; Continue retries.
- Invalid `renderDir` in config (outside project, unreadable): rendering refuses with a message
  pointing to Set Render Output Folder; nothing is moved.
- A move never deletes a source file whose verified copy is not committed.

## Testing

- Core: publish layout and naming (local date, collisions, redline suffix, proposed stays
  internal); relocation event projection; validation by hash outside the manifest directory;
  move protocol with injected crashes after each step (copying, before/after event, during delete)
  proving no file loss and correct recovery/Continue/Cancel; refusal cases (outside project,
  nested, conflicting content); cleanup deleting render-folder PDFs and empty date folders while
  keeping legacy files; legacy migration never deleting user PDFs.
- Extension: one-time setup prompt (default, choose folder, not now), Set Render Output Folder for
  a new folder, the same pending target (Continue), and the current folder (Organize); interrupted
  move notification actions.
- CLI: `render` writes the new layout using `renderDir` or the default; `recover` finishes a
  committed move.

## Non-Goals

- Moving the render folder from the CLI.
- Render folders outside the project.
- Archiving Proposed PDFs into the render folder.
- Deduplicating identical PDFs across builds.
