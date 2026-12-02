# PalimTeX CLI & JSON Protocol Reference

All current `palimtex` commands emit `{ "schemaVersion": 2, "ok": true, "data": ... }` on success (exit `0`), or `{ "schemaVersion": 2, "ok": false, "error": { "code", "message", "exitCode" } }` on error (`2` validation, `3` lock timeout, `4` project not found). Readers should continue accepting schema-version 1 event history created by older projects.

## Key Commands for Agents

- **Project & Round Inspection:**
  - `palimtex status` (includes `roots`; `counts.revisionsConflicting` counts suggestions that no longer fit their files; `counts.todosOpen` and `counts.todosDone` count to-dos)
  - `palimtex roots list` / `palimtex roots set --main <tex> [--main <tex>]... [--supplement <tex>]...` / `palimtex roots history <tex> archive|latest-only` (see [multi-document.md](multi-document.md))
  - `palimtex init --root <tex> [--root <tex>]... [--supplement <tex>]... [--latest-only <tex>]...` (several `--root` for independent documents; without `--root`, a single document in a subfolder is found, and several are listed with suggestions)
  - `palimtex bib connect <file.bib>... [--root <tex>] --author <agent> --actor-kind agent` (proposes the `\bibliography` change)
  - `palimtex round list`
  - `palimtex round start --name "Round N"`
- **Comments (Read + Agent-Anchored Commenting):**
  - `palimtex comments list --open` (filter PDF comments with `--pdf <path> [--page <n>]`)
  - `palimtex comments get <commentId>`
  - Every listed or fetched comment carries a computed `location`: `reliability` (`exact`, `mapped`, `rebased`, `ambiguous`, `pdf_only`, `orphaned`, `deleted`), `confidence` (of the source mapping), `source` (`relPath`, `from`, `to`, `quote`) when mapped, and `pdf` (`relPath` of the commented PDF, `document` = the root `.tex` of the document whose PDF it is, such as the main text or the supplement, `page`, `kind` = `text`/`region`/`point`, `quote`, `nearbyText` such as a figure's legend, `buildId`, `buildAssociation` = `exact`/`hash_unique`/`untracked`/`legacy_unknown`, `rects`). Use `location.pdf.relPath` to open the right PDF and `location.pdf.document` to know which document the comment is about; `untracked` means a PDF PalimTeX did not build. Older PDF comments get `document` (and `relPath` when the PDF is found) once PDF View works them out; one without `document` was made on a PDF no longer known to be either document's.
  - `palimtex comments add --file <relPath> --quote "<unique quote>" --body "..." --author <agent> --actor-kind agent [--suggest-todo verify|evidence|write]`
  - `palimtex comments reply <commentId> --body "..." [--needs-clarification] --actor-kind agent --author <agent>`
- **To-dos (read-only for agents):**
  - A to-do is a comment (`annotationKind: "todo"`, `todoType`: `verify`, `evidence`, `write` or the author's own words) that the author acts on. Done is `resolved`; it can be reopened.
  - Only people create to-dos, mark them done or reopen them (in Document View, PDF View or the sidebar). Agents get `AGENT_CANNOT_CREATE_TODO`, `AGENT_CANNOT_MAKE_TODO`, `AGENT_CANNOT_RESOLVE` or `AGENT_CANNOT_REOPEN_TODO`.
  - To suggest one, tag your comment with `--suggest-todo <type>`: it is stored as `suggestedTodoType`, and the author's Make To-do is the approval. Older agent comments starting `To-do (verify):` (or `evidence`, `write`) are listed with the same `suggestedTodoType`.
  - `palimtex todos list [--open|--done] [--pdf <file.pdf>]` lists to-dos with `done`, `typeLabel` and `location`, plus `counts` (`open`, `done`). `--pdf` keeps the to-dos of that PDF's document and adds `pdfTodos`, the to-dos saved inside the PDF (works without a project).
- **No notes in manuscript text:** `revisions propose` and `session capture` refuse edits that add `% TODO`, `\todo`/`\fixme`, `TODO`/`FIXME`, `XXX`, `[CITATION NEEDED]`, coloured placeholders or verify markers to `.tex` or `.bib` text (`AGENT_NOTE_IN_SOURCE`: "Put notes on an anchored comment: palimtex comments add … --suggest-todo <type>"). Nothing is recorded; move the note to a comment and propose again.
- **Comments saved inside a PDF (reader mode, works without a project):**
  - PDFs PalimTeX did not build (papers being read, PDFs rendered elsewhere) keep their comments in the PDF itself as standard highlights and sticky notes.
  - `palimtex pdf notes <file.pdf>` lists `notes`. Each has `id`, `page`, `kind`, `contents`, `author`, `quote`, `rects` (top-left PDF points), `replies` and `resolved`, plus `todo` (`type`, `done`) for a to-do and `suggestedTodoType` for a tagged note. The listing also returns the file's `sha256` and `todoCounts` (`open`, `done`).
  - To-dos in a PDF are standard annotations other readers show: Subject `To-do`, keys `/PalimTeXKind /Todo` and `/PalimTeXTodoType /Verify` (`/Evidence`, `/Write`, or a text string for the author's own words), and contents starting `TODO(verify): ` for readers that drop those keys (`contents` in the listing is without the prefix). Done is the standard review state `Completed`. A tagged note carries `/PalimTeXSuggestedTodo /Verify`.
  - Answer with `palimtex pdf notes <file.pdf> --reply <id> --body "..." --author <agent>`.
  - Other actions: `--add --page <n> --rect x,y,w,h [--kind highlight|note] [--quote "..."] [--suggest-todo verify|evidence|write] --body "..."`, `--edit <id> --body`, `--resolve <id>`, `--reopen <id>`, `--delete <id>`. Do not resolve or reopen to-dos: that is the reader's call.
  - Pass `--expect-sha <sha256>` from your last listing so a file changed by another app is never overwritten (`PDF_CHANGED`). Signed PDFs are refused (`PDF_SIGNED`).
  - Each save keeps one backup of the previous file.
- **PDF archive:**
  - `palimtex pdf archive status` shows the keep rules and what cleanup would remove.
  - `palimtex pdf archive configure [--recent <n>] [--daily-days <n>] [--cleanup automatic|manual]` changes them. `automatic` (the default) removes unprotected archived PDFs after each render.
  - Builds of identical sources count as one version, and only the newest copy is kept.
- **Text versions (earlier states of a document):**
  - `palimtex status` and `palimtex render` also store the day's text version of each document (its text and figures, one per day, only when they changed); the output says which (`dailyTextVersions`, `dailyTextVersion`).
  - `palimtex versions list [--root <tex>]` lists each document's daily versions, build snapshots and checkpoints with day, snapshot ID, size and the figures that changed.
  - `palimtex render --from-version <YYYY-MM-DD | CKP-id | checkpoint name | SRC-id> [--root <tex>]` compiles a stored version as an Original PDF. It is recorded with `rebuiltFrom` and never replaces the latest PDF; files the version did not store are taken from the project and listed in `version.currentFilesUsed`.
  - `palimtex pdf archive configure --text-days <n>` sets how many days daily versions are kept (default 365).
  - `palimtex render --mode redline --against <YYYY-MM-DD | CKP-id | checkpoint name | SRC-id | BLD-… | folder | file.tex | git:<ref>> [--root <tex>]` marks every change in the current Original text since that earlier version, one document per run (run it again with `--root` for the supplement). A folder is matched by the document's relative path, then its file name; `git:<ref>` is only read, in a git repository. The render folder gets `<base>_redline_vs_<label>.pdf` (`data.renderedCopyPath`) and the build records `against`. BibTeX reference lists are compared too (added and removed references marked); when they cannot be (biblatex, or a side without its `.bib`), `warningsSummary` says so.
- **Submission copy (see [submission-packaging.md](submission-packaging.md)):**
  - `palimtex export --profile <name> [--root <tex>] [--out <dir>] [--redline-against <earlier>]` builds the document's Original PDF, then writes a venue-ready copy into `submission/<profile>-<YYYY-MM-DD>/` (one `<document>/` folder in it per document when the project has several), or `--out` (outside the project or under `submission/`; elsewhere in the project: `OUT_IN_PROJECT`); the folder written is always new (`-2`, `-3`, … when the name exists): one `.tex` when the profile asks, the bibliography as it asks (`bbl` pasted in; `bib` one file with the cited entries; `keep`), the class and style files the build read, and only the figures it used, renamed by the profile's scheme (placement `separate`: also copied into `upload/`, where the venue's files are checked; the `.tex` keeps compilable ones). The project's files are only read. `--redline-against` takes what `render --against` takes and adds `<base>_redline_vs_<label>.pdf`.
  - `palimtex export --profile <name> --check <folder> [--root <tex>]` checks a copy again as it is (after you fixed its figures); it writes nothing.
  - `data`: `folder`, `mainFile`, `files`, `tex` (`inlined`, `missing`, `notes`), `bibliography` (`requested`, `done`, `files`, `entries`, `missingKeys`, `note`), `figures[]` (`n`, `file`, `inTex` when placed apart, `source`, `type`, `vector`, `width`, `height`, `dpi`, `color`, `status`, `checks[]` with `check`, `status`, `required`, `found`), `figureSummary`, `otherImages`, `unresolvedFigures`, `proof` (`status`: `same` | `different` | `pages-only` | `not-compiled`; `pages`, `extractor`, `textNotCompared`, `differingPages[]` with `onlyInOriginal` and `onlyInCopy` words, `compile`), `redline` (`ok`, `against`, `file`), `warnings`.
  - A figure check is `unknown` when the file does not state the value (a vector PDF or EPS has no dpi): never a pass. PalimTeX never converts figures; fix them natively in the copy's folder, then `--check`.
  - `warnings` include a profile that asks for TIFF figures in the `.tex` (TeX cannot include TIFF: placement `separate` is needed).
  - Errors: `PROFILE_NOT_FOUND` (lists the profiles), `ORIGINAL_NOT_BUILT` (the document does not compile; nothing written), `OUT_IN_PROJECT`, `COPY_NOT_FOUND`, `ROOT_REQUIRED`, `INVALID_OPTIONS`.
- **Checkpoints (named versions kept until deleted):**
  - `palimtex checkpoint add "<name>" [--note "..."] [--from-build BLD-…] --actor-kind agent --author <agent>` keeps every document's text, figures and Original PDF (`--from-build`: that Original build's text and PDF, pinned). PDFs no kept build already holds are compiled before it returns (`pdfs`). Add one before a large change when the author wants a way back.
  - `palimtex checkpoint list [--root <tex>]` lists them with each document's `pdf` (`ready`, `pending`, `failed`). Renaming, Keep and deleting are the author's: agents get `CHECKPOINT_HUMAN_ONLY`.
  - The first command after the author was away (no new text version for `checkpoints.automaticAfterDays`, default 7) saves the text as left as an automatic checkpoint and says so on stderr; stdout stays one envelope. Its PDF is built by the next `render`, which then lists `checkpointPdfs`.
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
