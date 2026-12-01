# PalimTeX CLI & JSON Protocol Reference

All current `palimtex` commands emit `{ "schemaVersion": 2, "ok": true, "data": ... }` on success (exit `0`), or `{ "schemaVersion": 2, "ok": false, "error": { "code", "message", "exitCode" } }` on error (`2` validation, `3` lock timeout, `4` project not found). Readers should continue accepting schema-version 1 event history created by older projects.

## Key Commands for Agents

- **Project & Round Inspection:**
  - `palimtex status` (includes `roots`)
  - `palimtex roots list` / `palimtex roots set --main <tex> [--supplement <tex>]...` / `palimtex roots history <tex> archive|latest-only` (see [multi-document.md](multi-document.md))
  - `palimtex bib connect <file.bib>... [--root <tex>] --author <agent> --actor-kind agent` (proposes the `\bibliography` change)
  - `palimtex round list`
  - `palimtex round start --name "Round N"`
- **Comments (Read + Agent-Anchored Commenting):**
  - `palimtex comments list --open` (filter PDF comments with `--pdf <path> [--page <n>]`)
  - `palimtex comments get <commentId>`
  - Every listed or fetched comment carries a computed `location`: `reliability` (`exact`, `mapped`, `rebased`, `ambiguous`, `pdf_only`, `orphaned`, `deleted`), `confidence` (of the source mapping), `source` (`relPath`, `from`, `to`, `quote`) when mapped, and `pdf` (`relPath` of the commented PDF, `page`, `kind` = `text`/`region`/`point`, `quote`, `nearbyText` such as a figure's legend, `buildId`, `buildAssociation` = `exact`/`hash_unique`/`untracked`/`legacy_unknown`, `rects`). Use `location.pdf.relPath` to open the right PDF; `untracked` means a PDF PalimTeX did not build.
  - `palimtex comments add --file <relPath> --quote "<unique quote>" --body "..." --author <agent> --actor-kind agent`
  - `palimtex comments reply <commentId> --body "..." [--needs-clarification] --actor-kind agent --author <agent>`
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
- **Isolated Staging Sessions (General Editing):**
  - `palimtex session start --name "..." --instruction "..." [--staging project|temp]` (copies only the root documents' folders; cloud-synced projects stage in the system temp folder by default; `data.stagingDir` is where to edit)
  - `palimtex session status <sessionId>`
  - `palimtex session capture <sessionId> --agent <name> --instruction "..." [--comment <ids>] [--notes <notes.json>]` (a final capture removes the editable copy; `--incremental` keeps it)
  - `palimtex session discard <sessionId>`
- **Verification & Shadow Render:**
  - `palimtex verify --batch <batchId> [--compile] [--root <tex>]` (default: every root document; findings carry `details.rootTex`)
  - `palimtex render --mode proposed [--root <tex>] [--no-archive]` (`--no-archive` keeps only the latest PDF for this render)
