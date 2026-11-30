# Historical Cross-Checking Protocol

Never repeat rejected edits or silently undo prior resolved author decisions across review rounds.

## Before Drafting Revisions
1. Run `palimtex history search "<keywords>"` using key domain terms, symbol names, section titles, and phrases from the user request or open comment (rejected revisions are included by default).
2. When relevant hits appear (`Cxxx`, `REV-xxx`, `BATCH-xxx`, `Rxxx`), inspect exact decision rationales:
   ```zsh
   palimtex history get REV-002
   palimtex history get C003
   ```
3. Check two concrete failure modes:
   - **Resolved decision conflict (`Cxxx`):** If a previous round resolved a comment with an explicit author choice (for example keeping terminology concise rather than expanding everywhere), do **not** propose an edit reversing it without highlighting the trade-off. Cite `R001:C003` (or `C003`) in `citedHistoryIds` and anchor a clarification comment if needed.
   - **Previously rejected suggestion (`REV-xxx`):** Do **not** re-propose an edit with the same rejected rationale or diff. If a reviewer now asks for something close to rejected `REV-002`, cite `REV-002` in `citedHistoryIds` / comment body and either propose an alternative addressing the prior rejection reason or ask inline via `palimtex comments add --actor-kind agent`.

## Recording Citations
Always populate `citedHistoryIds` on every structured `palimtex revisions propose --file <proposal.json>` item (and mention prior IDs in `palimtex session capture --instruction "..."`) when relying on or navigating around prior round history.
