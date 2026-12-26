# Batch Review, Contradiction Detection & Contextual Auditing

## Step 1: Audit All Open Comments Together
Before generating revisions:
1. Run `palimtex comments list --open --brief` to read all active comments together rather than in isolation (each anchor once; `comments get <id>` for one comment's full location).
2. Check for:
   - **Contradictions:** e.g. `C001` asks to move content/detail to an appendix while `C002` asks to expand it in Section 3. Do NOT silently pick one side. Record replies on both (`palimtex comments reply C001 --body "Conflicts with C002..." --needs-clarification --actor-kind agent --author <agent>`) and highlight any disputed passage directly. <!-- rule: contradicting-comments -->
   - **Duplicates:** Propose one shared revision linked to both comment IDs instead of duplicate patches. <!-- rule: contradicting-comments -->
   - `palimtex status` (`conflicts.overlappingComments`) and `palimtex verify` flag overlapping open comments for you. `duplicate_comments` / `DUPLICATE_COMMENTS` means the same text over overlapping ranges, usually one comment saved twice: answer once, naming both IDs, and do not report it as a contradiction. `related_comments` / `RELATED_COMMENTS` (info) means an agent's comment sits inside another comment's range or names its ID, such as your own follow-up question on the person's comment: answer them together, and do not report it as a contradiction. `contradictory_comments` / `OVERLAPPING_COMMENTS` means other overlapping comments whose texts differ: read both and decide whether they really conflict. To keep a follow-up from looking like a conflict, anchor it inside the comment it is about, or name that comment's ID in its body. <!-- rule: contradicting-comments -->

## Step 2: Contextual Grammar & Fact-Check Pass (Even on Deterministic Edits)
Even when an ask looks purely local or mechanical (renaming a term, updating a number, applying a single phrasing tweak):
1. Read the full enclosing paragraph and cross-referenced sections (`palimtex context --comment <id>` or `--file <rel>`).
2. Verify:
   - Subject-verb agreement, punctuation, articles, and smooth transitions around your change.
   - Consistency between abstract, introduction, results text, figures, and tables (if you change a value or metric in one place, propose a coupled `groupId` / `dependsOnRevisionIds` revision across all matching locations).
   - Every `\ref{...}` and `\cite{...}` in the touched neighborhood still matches its statement.
3. If something nearby needs fixing and the fix is clear and grounded, include a clean separate `Revision` in the proposal. If it is ambiguous or missing empirical evidence, anchor a comment right on that span instead of guessing. <!-- rule: read-around-a-change -->

## Step 3: Comments That Need No Change
When the text already does what a comment asks (or the ask rests on a misreading), propose nothing for it and do not resolve it: only a person resolves or reopens a comment or to-do. Reply with the evidence and leave the comment open for the person: <!-- rule: already-done -->
```zsh
palimtex comments reply C004 \
  --body "Already done: Section 3 states the sample size (n = 48) in its first sentence. No change needed." \
  --author claude-code --actor-kind agent
```

## Step 4: Prefer Inline Anchored Comments Over Detached Lists
Use `palimtex comments add` with `--actor-kind agent` whenever you need human judgment on a specific passage:
```zsh
palimtex comments add \
  --file sections/results.tex \
  --quote "improved accuracy by 3.1%" \
  --body "Introduction reports +2.8% on the same split; confirm which number is final?" \
  --author claude-code \
  --actor-kind agent
```
When the passage needs work from the author (a fact to verify, evidence to add, more to write), add `--suggest-todo verify|evidence|write`. The author turns it into a to-do or dismisses it; never write the task into the `.tex` text. <!-- rule: no-notes-in-the-paper -->
Only place questions in your final chat summary when they are global manuscript decisions with no concrete text span to anchor onto. <!-- rule: ask-where-it-belongs -->
