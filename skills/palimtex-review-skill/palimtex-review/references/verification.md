# Verification & Final Handoff Protocol

Before completing any `palimtex-review` workflow:

1. **Deterministic verification in-memory (required):**
   ```zsh
   palimtex verify --round <roundId>
   # or for a specific batch:
   palimtex verify --batch <batchId>
   ```
   Inspect `data.ok` and `data.findings` (errors and warnings; notices, severity `info`, are only counted in `summary.infos` unless you add `--include-info`). Check for:
   - `MISSING_CITE_KEY`: `\cite{...}` referencing keys absent from `.bib`
   - `BROKEN_REF`: `\ref{...}` / `\eqref{...}` / `\cref{...}` missing matching `\label{...}`
   - `MISSING_ASSET`: `\includegraphics{...}` not backed by project files or staged assets
   - `CONFLICTING_REVISIONS` / `OVERLAPPING_COMMENTS` / `DUPLICATE_COMMENTS` / `UNSAVED_BUFFERS` (`RELATED_COMMENTS`, an agent's follow-up on a comment, is a notice: no action needed)
   - `INVISIBLE_CHARACTERS`: a pending suggestion adds a no-break, zero-width or other invisible character (`details.excerpt` shows it as `⟨U+00A0⟩`); propose your text again with ordinary spaces unless it is wanted
2. **Before proposing, check the draft:** `palimtex revisions propose --file <proposal.json> --dry-run --compile` runs every check and compiles the draft in a scratch folder without recording anything (`verify.summary.shadowCompile.latexErrors` names the first LaTeX errors; `shadowCompile.pageCount` and `shadowCompile.previousBuild.pageCount` give the draft's pages and the latest Original's, so a page an edit added shows without reading the log). Add `--render <out.pdf>` (and `--mode redline` for the marked-up view) to build the draft's PDF the way PDF View builds it, written to that file with its SyncTeX, nothing recorded.
3. **Shadow compilation check (recommended when structural/math/figure edits were proposed):**
   ```zsh
   palimtex verify --batch <batchId> --compile
   ```
4. **Look at the pages, as the author will (required after layout, figure, table or long edits):** `verify --compile` only says the text compiles. Build what PDF View shows for your batch alone, on top of the Original text, and open the PDF:
   ```zsh
   palimtex render --mode proposed --batch <batchId>
   palimtex render --mode redline --batch <batchId> --out /tmp/<name>-redline.pdf
   ```
   `--revisions <id…>` builds named suggestions instead. These builds are never recorded and never become the latest Proposed or Redline PDF; the PDF is at `data.pdfPath` (with `--out`, that file). Check page breaks, figures and tables, overfull lines and anything a suggestion moved. `palimtex render --mode proposed` without `--batch` builds every pending suggestion, as PDF View does; a bare `palimtex render` builds the Original.
5. **Engine:** every build reports `engine`, `engineSource` and `engineReason` (fontspec in a file the root `\input`s means xelatex). If a build used the wrong engine, pass `--engine xelatex` (or `pdflatex`, `lualatex`) to `verify`, the dry run or `render`, and tell the author, who can set it for every build with `palimtex roots engine <tex> <engine>` (or the `palimtex.engine` setting in PalimTeX / VS Code). `engineRetry` means pdflatex was refused by a package and the build ran again with xelatex.
6. **Never force acceptance:** Leave all pending revisions cleanly in `'pending'` status for human review in PalimTeX Document View (desktop app or VS Code) or CLI (`palimtex revisions accept --human-confirm`, the person's own). Accept only when the person told you to in so many words, recorded on their behalf (`--actor-kind agent --on-behalf-of <person> --instruction "<their words>"`; SKILL.md invariant 2).
7. **Canonical check:** Verify canonical files were never touched (`git status` or checksums show only `palimtex/` and the render folder `rendered_pdfs/` changed), apart from suggestions the person told you to accept.
