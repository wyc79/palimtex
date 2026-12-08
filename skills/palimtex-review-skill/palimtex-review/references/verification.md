# Verification & Final Handoff Protocol

Before completing any `palimtex-review` workflow:

1. **Deterministic verification in-memory (required):**
   ```zsh
   palimtex verify --round <roundId>
   # or for a specific batch:
   palimtex verify --batch <batchId>
   ```
   Inspect `data.ok` and `data.findings`. Check for:
   - `MISSING_CITE_KEY`: `\cite{...}` referencing keys absent from `.bib`
   - `BROKEN_REF`: `\ref{...}` / `\eqref{...}` / `\cref{...}` missing matching `\label{...}`
   - `MISSING_ASSET`: `\includegraphics{...}` not backed by project files or staged assets
   - `CONFLICTING_REVISIONS` / `OVERLAPPING_COMMENTS` / `DUPLICATE_COMMENTS` / `UNSAVED_BUFFERS` (`RELATED_COMMENTS`, an agent's follow-up on a comment, is an info finding: no action needed)
   - `INVISIBLE_CHARACTERS`: a pending suggestion adds a no-break, zero-width or other invisible character (`details.excerpt` shows it as `⟨U+00A0⟩`); propose your text again with ordinary spaces unless it is wanted
2. **Before proposing, check the draft:** `palimtex revisions propose --file <proposal.json> --dry-run --compile` runs every check and compiles the draft in a scratch folder without recording anything (`verify.summary.shadowCompile.latexErrors` names the first LaTeX errors).
3. **Shadow compilation check (recommended when structural/math/figure edits were proposed):**
   ```zsh
   palimtex verify --batch <batchId> --compile
   ```
   Or render a full shadow proposed PDF for review with:
   ```zsh
   palimtex render --mode proposed
   ```
4. **Never force acceptance:** Leave all pending revisions cleanly in `'pending'` status for human review in VS Code Document View or CLI (`palimtex revisions accept --human-confirm`, the person's own). Accept only when the person told you to in so many words, recorded on their behalf (`--actor-kind agent --on-behalf-of <person> --instruction "<their words>"`; SKILL.md invariant 2).
5. **Canonical check:** Verify canonical files were never touched (`git status` or checksums show only `palimtex/` changed), apart from suggestions the person told you to accept.
