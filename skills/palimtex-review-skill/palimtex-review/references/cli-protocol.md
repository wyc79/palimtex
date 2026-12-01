# PalimTeX CLI & JSON Protocol Reference

All current `palimtex` commands emit `{ "schemaVersion": 2, "ok": true, "data": ... }` on success (exit `0`), or `{ "schemaVersion": 2, "ok": false, "error": { "code", "message", "exitCode" } }` on error (`2` validation, `3` lock timeout, `4` project not found). Readers should continue accepting schema-version 1 event history created by older projects.

## Key Commands for Agents

- **Project & Round Inspection:**
  - `palimtex status` (includes `roots`; `counts.revisionsConflicting` counts suggestions that no longer fit their files)
  - `palimtex roots list` / `palimtex roots set --main <tex> [--main <tex>]... [--supplement <tex>]...` / `palimtex roots history <tex> archive|latest-only` (see [multi-document.md](multi-document.md))
  - `palimtex init --root <tex> [--root <tex>]... [--supplement <tex>]... [--latest-only <tex>]...` (several `--root` for independent documents; without `--root`, a single document in a subfolder is found, and several are listed with suggestions)
  - `palimtex bib connect <file.bib>... [--root <tex>] --author <agent> --actor-kind agent` (proposes the `\bibliography` change)
  - `palimtex round list`
  - `palimtex round start --name "Round N"`
- **Comments (Read + Agent-Anchored Commenting):**
  - `palimtex comments list --open` (filter PDF comments with `--pdf <path> [--page <n>]`)
  - `palimtex comments get <commentId>`
  - Every listed or fetched comment carries a computed `location`: `reliability` (`exact`, `mapped`, `rebased`, `ambiguous`, `pdf_only`, `orphaned`, `deleted`), `confidence` (of the source mapping), `source` (`relPath`, `from`, `to`, `quote`) when mapped, and `pdf` (`relPath` of the commented PDF, `document` = the root `.tex` of the document whose PDF it is, such as the main text or the supplement, `page`, `kind` = `text`/`region`/`point`, `quote`, `nearbyText` such as a figure's legend, `buildId`, `buildAssociation` = `exact`/`hash_unique`/`untracked`/`legacy_unknown`, `rects`). Use `location.pdf.relPath` to open the right PDF and `location.pdf.document` to know which document the comment is about; `untracked` means a PDF PalimTeX did not build. Older PDF comments get `document` (and `relPath` when the PDF is found) once PDF View works them out; one without `document` was made on a PDF no longer known to be either document's.
  - `palimtex comments add --file <relPath> --quote "<unique quote>" --body "..." --author <agent> --actor-kind agent`
  - `palimtex comments reply <commentId> --body "..." [--needs-clarification] --actor-kind agent --author <agent>`
- **Comments saved inside a PDF (reader mode, works without a project):**
  - PDFs PalimTeX did not build (papers being read, PDFs rendered elsewhere) keep their comments in the PDF itself as standard highlights and sticky notes.
  - `palimtex pdf notes <file.pdf>` lists `notes`. Each has `id`, `page`, `kind`, `contents`, `author`, `quote`, `rects` (top-left PDF points), `replies` and `resolved`. The listing also returns the file's `sha256`.
  - Answer with `palimtex pdf notes <file.pdf> --reply <id> --body "..." --author <agent>`.
  - Other actions: `--add --page <n> --rect x,y,w,h [--kind highlight|note] [--quote "..."] --body "..."`, `--edit <id> --body`, `--resolve <id>`, `--reopen <id>`, `--delete <id>`.
  - Pass `--expect-sha <sha256>` from your last listing so a file changed by another app is never overwritten (`PDF_CHANGED`). Signed PDFs are refused (`PDF_SIGNED`).
  - Each save keeps one backup of the previous file.
- **PDF archive:**
  - `palimtex pdf archive status` shows the keep rules and what cleanup would remove.
  - `palimtex pdf archive configure [--recent <n>] [--daily-days <n>] [--cleanup automatic|manual]` changes them. `automatic` (the default) removes unprotected archived PDFs after each render.
  - Builds of identical sources count as one version, and only the newest copy is kept.
- **Text versions (earlier states of a document):**
  - `palimtex status` and `palimtex render` also store the day's text version of each document (its text and figures, one per day, only when they changed); the output says which (`dailyTextVersions`, `dailyTextVersion`).
  - `palimtex versions list [--root <tex>]` lists each document's daily versions and build snapshots with day, snapshot ID, size and the figures that changed.
  - `palimtex render --from-version <YYYY-MM-DD | SRC-id> [--root <tex>]` compiles a stored version as an Original PDF. It is recorded with `rebuiltFrom` and never replaces the latest PDF; files the version did not store are taken from the project and listed in `version.currentFilesUsed`.
  - `palimtex pdf archive configure --text-days <n>` sets how many days daily versions are kept (default 365).
- **History & Progressive Context:**
  - `palimtex history search "<query>"` (includes rejected revisions by default; pass `--no-rejected` to exclude them)
  - `palimtex history get <id>`
  - `palimtex context --comment <commentId>` (or `--round <id>` / `--file <relPath>`)
- **Structured Proposals (`palimtex revisions propose --file <proposal.json>`):**
  ```json
  {
    "batchName": "Address C001 & nearby consistency",
    "roundId": "R002",
    "instruction": "...",
    "revisions": [
      {
        "commentIds": ["C001"],
        "groupId": "GRP-1",
        "dependsOnRevisionIds": [],
        "citedHistoryIds": ["R001:C003"],
        "explanation": "Update method claim & fix nearby agreement",
        "sourceOps": [
          {
            "opId": "op-1",
            "relPath": "sections/methods.tex",
            "from": 120,
            "to": 145,
            "expectedOriginal": "...",
            "replacement": "...",
            "contextPrefix": "...",
            "contextSuffix": "...",
            "kind": "replace"
          }
        ],
        "assetOps": []
      }
    ]
  }
  ```
- **Pending and conflicting suggestions:**
  - `palimtex revisions list` checks every suggestion against the files first, then lists the ones awaiting a decision: `pending` and `conflicting` (`--pending` for pending only, `--all` for every status).
  - A suggestion whose text was edited, whose insertion point's surrounding text changed, or whose inserted passage is already in the file becomes `conflicting` with a `conflictReason`. A suggestion whose text only moved follows it.
  - Accepting a conflicting suggestion is refused (`REVISION_CONFLICTING`) and nothing changes. To keep the change, propose it again against the current text.
- **Isolated Staging Sessions (General Editing):**
  - `palimtex session start --name "..." --instruction "..." [--staging project|temp]` (copies only the root documents' folders; cloud-synced projects stage in the system temp folder by default; `data.stagingDir` is where to edit, and files you create outside the copied folders are not captured)
  - `palimtex session status <sessionId>` (after a final capture it reports `captured` with no file changes)
  - `palimtex session capture <sessionId> --agent <name> --instruction "..." [--comment <ids>] [--notes <notes.json>]` (a final capture removes the editable copy; `--incremental` keeps it)
  - `palimtex session discard <sessionId>`
- **Verification & Shadow Render:**
  - `palimtex verify --batch <batchId> [--compile] [--root <tex>]` (default: every root document; findings carry `details.rootTex`)
  - `palimtex render --mode proposed [--root <tex>] [--no-archive]` (`--no-archive` keeps only the latest PDF for this render)
