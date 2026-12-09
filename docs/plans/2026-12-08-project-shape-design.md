# One project shape, the agent's CLI report, Send to Agent from the Proposed PDF, untracked PDFs: design

Status: agreed with the owner on 2026-12-08. Built in four tracks, each on its own branch.

## The requests

The owner, after a round with an agent on a real project (no project details here):

- "If I copy out of the rendered PDF, I always have the old version instead of the new proposed version. How are these replaced? … in the rendered PDF folder, there's no archive like we discussed earlier."
- "I asked the agent to initialize this repo as a palimtex repo, but there's like convoluted folders. … there's render PDF, there's a palimtex folder, and there's a rendered folder. Like have a uniform shape, like about how to like start a folder from scratch, how to transform a current folder, etc. Don't like confuse the user or confuse the agent."
- The review loop: "user will start from my original PDF. It makes some comments, and AI reports back with the proposed PDF. And then user make comments on the proposed PDF, and the previous proposed PDF automatically becomes the original … And also, when agent reports back, it should automatically go to the proposed PDF."
- "If a PDF is not tracked in palimtex, then its versions are in machine location. … once we use a palimtex to open a PDF that is not tracked, start reserving the pointer to the PDF … and also compare it to previous record in case the file was just moved instead of like actually a new file."
- Six problems the agent reported with the CLI and the skill (Track 1).

What was found in the project (read-only):

- The folder the person copied from, `rendered_pdfs/`, is an older version's output folder. The code lists it as legacy and never writes it, so its PDF was the Dec 7 build while PDF View, which follows build records, showed the newest. A copy taken from it for submission was that Dec 7 build.
- The current render folder was `palimtex/rendered/`, inside PalimTeX's own folder. Its `archive/<day>/` holds the actual PDF files of the Original builds (the build records point at them).
- `palimtex/build/archive/` had an empty folder named for the next UTC day.

## Decisions

| Question | Owner's answer |
|---|---|
| What happens to a Proposed PDF's suggestions when the person comments on it and sends to the agent? | **B:** Send to Agent asks once whether to accept them and make it the Original first. |
| Which file is always the newest Original? | **`rendered_pdfs/<doc>.pdf`**, replaced in place; dated versions only inside `palimtex/`. |
| Is the Proposed PDF a visible file? | **Yes:** `<doc>_proposed.pdf` beside it while suggestions are pending, removed when none are. |
| What does a bare `palimtex render` build? | **The Original.** |
| Where are versions of a PDF PalimTeX does not track? | **A machine-level folder**, with a pointer to the file that survives moves and renames. |
| Should an older-shaped project be tidied by itself? | **Ask once and remember** the answer. |

## Track 1: the agent's report (known failures D37–D42)

| ID | Report | Fix |
|---|---|---|
| D37 | The skill never mentions `requests show` or `requests done`, so the agent would have left the request open. | The skill's workflow starts with pending requests and ends with `requests done`. A test fails when a CLI command family is missing from the skill's protocol doc. |
| D38 | A quote taken from a PDF selection was stored with the last letter of its last word lost with mapping confidence 1. | Find where the letter is lost and keep whole words. The skill says an edit's expected original comes from the source text (`context`), never from a comment's `quote`. |
| D39 | `render --mode proposed --no-archive` recorded a build and archived it, against its help. | It records nothing and archives nothing; the PDF is kept where an unrecorded build's is, and the result says where. |
| D40 | A Proposed render's JSON named the render folder as its output, but the PDF was elsewhere. | The result names the PDF file itself (after Track 2, the visible `<doc>_proposed.pdf`). |
| D41 | A bare `palimtex render` built the Proposed PDF. | It builds the Original. Help and skill say so. |
| D42 | Every `verify` run listed the same 12 MALFORMED_BLOCK notices, which say they are not errors. | Notices (severity info) are counted, not listed; `--include-info` lists them. |

**As built (Track 1):** what the replays found changed two fixes. D37: the repository's skill already had the requests commands; the agent read a copy installed a week earlier, so `npm run install:skill` now installs the current skill, and the test covers every subcommand, not only families. D39: `--no-archive` already recorded nothing; the build the agent saw was VS Code's (D22), recorded under the CLI's name. VS Code's builds now record `system:palimtex-vscode`, `pdf history` shows `builtBy`, and a render says `recorded`. D40 makes `outputDir` the PDF's own folder and `renderedCopyPath` the render-folder copy; Track 2 moves these copies to `rendered_pdfs/`. Details in [known failures](../known-failures.md) and status Q84.

## Track 2: one project shape

### The shape

```text
my-paper/
  main.tex, sections/, figures/, refs.bib   the person's files: only they (or suggestions they accept) change them
  rendered_pdfs/                            what the person opens, copies and submits; always current
    main.pdf                                newest Original
    main_proposed.pdf                       newest Proposed, only while suggestions are pending
    main_redline.pdf                        changes marked, only while it applies
  palimtex/                                 PalimTeX's records; never needed by hand
    config.json                             documents, render folder name, retention, the tidy answer
    history/                                every comment, suggestion, decision and build
    snapshots/                              stored text versions (daily, checkpoints, each build's text)
    build/                                  every recorded PDF by day (archive/<day>/<build>/), pointers, working files
    staging/                                figures and agent work not yet accepted
    state/                                  locks, journals, backups
```

- `rendered_pdfs/` holds PDFs only. A build's SyncTeX stays with its record (PDF View already finds a build's SyncTeX from its record, D30 v7).
- The render folder keeps its setting (`renderDir`); a new project's default is `rendered_pdfs`. It must be inside the project and outside `palimtex/`.
- Records: every recorded build's PDF and SyncTeX are in `palimtex/build/archive/<local day>/<build>/`. Retention is unchanged (recent builds per document and type, one Original per day for a set number of days, checkpoints and pinned builds kept, the text of any day kept for a year and rebuildable).

### One definition

`packages/core/src/project/layout.ts` defines the shape: each folder, what it is for, who writes it, whether git ignores it. Everything else follows it:

- `palimtex init` (and Initialize Project in VS Code) creates it.
- The conversion below plans against it.
- `palimtex layout` prints it, and `palimtex status` reports whether the project matches it.
- The architecture doc and the skill describe it; a test fails when the skill's description and the definition disagree.

### Starting from scratch

`palimtex init` creates `palimtex/` with the config (the documents asked for, as today) and records the render folder as `rendered_pdfs`. The first build creates `rendered_pdfs/`.

### Converting an existing folder

`palimtex layout check` lists every change; `palimtex layout apply` makes them. Both run one plan from core, which replaces the separate older tools (the render folder's one-time setup and Organize, Consolidate Stores, the leftover-folder cleanup). The plan covers:

- A render folder inside `palimtex/` (`palimtex/rendered`): the setting becomes `rendered_pdfs`. Dated PDFs move into `palimtex/build/archive/<day>/<build>/`, with their records updated through the existing journaled move (`pdf.artifacts_relocated`). The newest copies (Original, Redline) are written to `rendered_pdfs/`.
- Older output folders (`rendered_pdfs` with stale copies, `rendered_main`, `rendered_supplementary`): a PDF there that is a recorded PalimTeX build is replaced by the current copy, or removed when it is not one of the current names. Its SyncTeX goes too. A file PalimTeX did not build is listed and left where it is.
- Nested `palimtex/` stores: consolidated into one (as Consolidate Stores did).
- `.palimtex-pdf-backups/` folders: moved to the machine-level folder (Track 4).
- Old working folders (`build/proposed`, `build/shadow-*`, `build/canonical`, `build/redline`, `build/legacy`) and empty day folders: removed.

Safety: moves are journaled (copy, verify, commit, delete), so an interrupted run continues where it stopped. Nothing the person made is deleted or overwritten; only PDFs PalimTeX built itself are replaced.

### Ask once and remember

The project's config keeps the answer (`layout.tidy`: `ask`, the default, `auto` or `off`).

- In VS Code, the first time PalimTeX opens a project whose shape differs, it asks once: "This project's folders are in an older shape … Tidy them?", with the plan's list. **Tidy** applies it and sets `auto`, so later changes (after an update) are tidied without asking. **Not now** asks again next session. **Never** sets `off`; the command PalimTeX: Tidy Project Folders still works.
- The CLI never tidies by itself. `palimtex status` reports the plan's summary, and the skill tells the agent to say so to the person and run `layout apply` only on their instruction.

### What the person sees

- Every new Original (a compile in VS Code, `palimtex render`, Make Original…) replaces `rendered_pdfs/<doc>.pdf` in place.
- Every Proposed build replaces `rendered_pdfs/<doc>_proposed.pdf`. When no suggestion of that document is pending (all decided, or made the Original), it is removed.
- PDF View opened on `rendered_pdfs/<doc>.pdf` shows that file, which is now always the newest Original.

**As built (Track 2):** as designed, with these differences. Copies that no record keeps (PDFs with PalimTeX's names whose builds were cleaned up) are set aside in `palimtex/build/legacy/<day>/`, never deleted, so `build/legacy` is kept rather than removed. `palimtex consolidate` stays as its own command, merging nested stores from the folder it is run in; `layout apply` merges a project's. The deprecated `palimtex.renderOutputDir` setting is no longer read. A copy in `palimtex/rendered/` of a project whose config names no render folder still follows new builds until the project is tidied. `.palimtex-pdf-backups/` waits for Track 4. Replaying found emptied day folders left in the build archive by cleanup and by an aborted publication; both are removed now. The fixture run found every build naming `rendered_pdfs` among its skipped folders; the project's own render folder is left out without a word. Details in [known failures](../known-failures.md) D43, D44 and status Q85.

## Track 3: Send to Agent from the Proposed PDF (loop B)

- Send to Agent (the sidebar, the palette, PDF View's title bar), with suggestions pending on the documents being sent, asks once: "Accept the N suggestions and make them the Original before sending?" — **Accept and Send**, **Send Only**, **Cancel**.
- Accept and Send: when the document's newest Proposed PDF still matches its files and suggestions, it becomes the Original as Make Original does (nothing compiled); otherwise the suggestions are accepted and the Original is compiled. Suggestions the person rejected stay rejected. Then the request is sent.
- A comment made on the Proposed PDF on words that were only in a suggestion could not be placed in the files then (the words were not in them). Once they are accepted, it is placed again against the files.
- When the agent's batch lands, PDF View turns to the new Proposed PDF (exists since D22); checked also for a PDF View opened from the Explorer.

**As built (Track 3):** as designed. The documents asked about are the one chosen, else those whose PDFs list the comments being sent, else every document. A suggestion counts for a document when it changes a file that document reads. A comment is placed after an acceptance only when its words now appear in a changed file more often than before. With several such passages it is left for the person to choose. This holds for every acceptance (Make Original, the sidebar, the CLI), not only Send to Agent's, and the accept result names the comments placed. Cancel accepts and sends nothing and keeps the list open with its note. The Explorer check found a gap. A PDF View opened on the render folder's Proposed copy (`<doc>_proposed.pdf`, new in Track 2) followed nothing. It now follows that document's Proposed PDFs, and the agent's batch turns it. Replaying found that a Proposed PDF counts as out of date once a suggestion is made on any document: its fingerprint covers every pending suggestion in the project. That is unchanged here, so such a document is accepted and compiled rather than made the Original from its PDF. Details in [known failures](../known-failures.md) D45, D46 and status Q86.

## Track 4: PDFs PalimTeX does not track

- A machine-level folder per user: `~/Library/Application Support/PalimTeX/` on macOS, `%APPDATA%\PalimTeX\` on Windows, `$XDG_DATA_HOME/palimtex/` (default `~/.local/share/palimtex/`) on Linux; `PALIMTEX_MACHINE_DIR` overrides it (tests).
- It keeps one record per PDF opened in reader mode: its current path and every earlier one, its content hashes over time, the file identifier inside the PDF (the trailer's `/ID`), and its earlier versions (the file as it was before each save of notes).
- Opening such a PDF:
  - Found by its path: the same record. A changed hash means it was edited elsewhere: a new version is recorded.
  - Not found by path, but matched by content hash or the PDF's file identifier: if the old path no longer exists, the file was moved or renamed. The pointer is updated, its history kept, and PDF View says where it was seen before. If the old path still exists, it is a copy: a new record noting what it was copied from.
- Saving notes still writes into the file in place; the version from before goes to the machine-level folder instead of `.palimtex-pdf-backups/` in the person's folder.
- PDFs inside a PalimTeX project are never recorded there: their records stay in the project.

**As built (Track 4):** as designed, with these choices. A record keeps the last 10 earlier versions, each stored once by its contents; before, one backup was kept and replaced. A copy needs the same contents as a recorded PDF that is still where it was. A matching file identifier alone counts only for a move, since some programs give every PDF they write the same identifier. A `.palimtex-pdf-backups/` folder an older version left beside a PDF outside any project joins that PDF's record the next time it is opened or saved; the folder goes once empty. One inside a project is moved by Tidy Project Folders into `palimtex/state/pdf-backups/`, not to this computer's folder, because a project's PDFs keep their records in the project; this differs from the Track 2 plan. Only backups named for the project's own PDFs move. The older version also kept backups of PDFs elsewhere at the workspace root; Tidy leaves those, and each joins its PDF's record when that PDF is next opened with the folder open (found after merging, D47 v7). `palimtex pdf notes` records the PDF as PDF View does and reports `machineRecord`. Tests and the real VS Code runner each use a folder of their own (`PALIMTEX_MACHINE_DIR`), never the person's. Details in [known failures](../known-failures.md) D47, D48 and status Q87.

## Tests

Each track: the reported failures replayed with variants in the known-failures suites (CLI on two-doc-paper, the extension host, the browser, real VS Code), every new test seen failing on the old code first, and the full runs (`npm run check`, `test:webview`, `test:vscode`, the built CLI over every fixture compared with main) before merging.
