# Manuscript Editing Guardrails (PalimTeX Project Rule)

Add this snippet to `AGENTS.md` inside any LaTeX paper repository tracked by PalimTeX:

- **Never edit canonical `.tex`, `.bib`, or project image files directly** during AI-assisted review or editing tasks. Canonical files change only when the human author accepts a proposed revision (or tells an agent, in so many words, to accept it) or edits directly in their editor.
- Always route edits through **`palimtex`**:
  - Use `palimtex revisions propose --file <proposal.json>` for targeted comment-driven edits and linked cross-file updates.
  - Use `palimtex session start` → isolated staging workspace → `palimtex session capture` for open-ended prose/structural edits without comment anchors.
- Even on small deterministic fixes, inspect surrounding paragraphs, `\ref`/citation targets, and numbers for grammar and consistency; anchor questions directly on the relevant manuscript text via `palimtex comments add --actor-kind agent --quote "..."` so the author can decide in context.
- Never put TODOs, reminders or questions into the manuscript (`% TODO`, `\todo{}`, coloured placeholders, `[CITATION NEEDED]`), not even inside proposals or staging edits. Use an anchored comment (`palimtex comments add … --actor-kind agent`) instead; tag it `--suggest-todo verify|evidence|write` when it is a task for the author. Only the author makes it a to-do and marks it done.
- Never pass `--human-confirm` to any `palimtex` command, and never choose whether agents may decide (`palimtex agent-decisions allowed` or `off`): both are the author's. Accept, reject or close suggestions only when the author asks in so many words, as yourself on their behalf: `--actor-kind agent --on-behalf-of <author> --instruction "<their words, quoted exactly>"`. Never resolve or reopen comments or to-dos (`comments resolve` / `reopen` are the author's). When a comment needs no change, reply with the evidence (`palimtex comments reply <id> --actor-kind agent`) and leave it open.
- Check a proposal with `palimtex revisions propose --file <proposal.json> --dry-run` before proposing it; run `palimtex verify` before finishing.
