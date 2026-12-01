# General-Purpose Editing via Isolated Staging Sessions

When the user asks for broader polishing, restructuring, or open-ended editing with **no existing comment anchors**, use PalimTeX's staging workspace rather than touching canonical `.tex` files or hand-coding fragile byte offsets:

1. **Start an isolated session:**
   ```zsh
   palimtex session start --name "Polish intro and discussion" --instruction "Improve flow, grammar, and claim clarity"
   ```
   Read `data.stagingDir` and `data.session.sessionId` from the JSON response.
2. **Edit only inside `data.stagingDir`:**
   - Apply your prose edits directly to `.tex` files inside `data.stagingDir` (keeping malformed environments untouched).
   - Staging edits are manuscript text only: no `% TODO`, `\todo{}`, placeholders or notes to the author (invariant 6). Everything you would note goes on an anchored comment.
   - Check `git`-free progress at any time with `palimtex session status <sessionId>`.
3. **Run surrounding grammar & fact-check + inline agent comments:**
   - While reviewing `data.stagingDir`, verify adjacent citations, `\ref` targets, and numerical claims.
   - For any claim needing human verification (missing dataset detail, ambiguous baseline metric), anchor an agent comment directly onto the **canonical** text span using `palimtex comments add --file <rel> --quote "<exact canonical phrase>" --body "..." --author <agent> --actor-kind agent`. When it is a task for the author, add `--suggest-todo verify|evidence|write`.
   - A capture that adds a note to `.tex` or `.bib` text is refused (`AGENT_NOTE_IN_SOURCE`); take the note out of the staging copy, comment instead, and capture again.
4. **Capture diff into a pending RevisionBatch:**
   ```zsh
   palimtex session capture <sessionId> \
     --agent <agentName> \
     --instruction "Polish prose; respected C003 / REV-002" \
     --comment C003
   ```
   Pass `--comment <ids>` (comma-separated) when the edits answer existing comments, so each captured revision links to them; a reply alone does not create the link.
   Each captured file becomes its own card. Give each one a reason with `--notes notes.json`, mapping project-relative files to `{"explanation": "...", "commentIds": ["C003"]}`. Otherwise PalimTeX describes the change itself. A new figure is attached to the card whose `\includegraphics` names it; keep figure files and the lines that include them in the same capture.
   This converts staged edits into exact validated `SourceOp`s inside a pending `RevisionBatch`, cleans up or preserves your snapshot, and leaves canonical files SHA-256 identical until human acceptance.
5. **Abandon safely if unneeded:** Run `palimtex session discard <sessionId>` if no valid edits remain.
