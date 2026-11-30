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
   - `CONFLICTING_REVISIONS` / `OVERLAPPING_COMMENTS` / `UNSAVED_BUFFERS`
2. **Shadow compilation check (recommended when structural/math/figure edits were proposed):**
   ```zsh
   palimtex verify --batch <batchId> --compile
   ```
   Or render a full shadow proposed PDF for review with:
   ```zsh
   palimtex render --mode proposed
   ```
3. **Never force acceptance:** Leave all pending revisions cleanly in `'pending'` status for human review in VS Code Document View or CLI (`palimtex revisions accept --human-confirm`).
4. **Canonical check:** Verify canonical files were never touched (`git status` or checksums show only `palimtex/` changed).
