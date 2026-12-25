# Review of "One way of keeping history"

Second reader, 2026-12-25. The design: `docs/plans/2026-12-25-one-history-design.md`. Checked against `main` (d73699c), the released 0.1 (`app-v0.1.2`), and the cleanup fix in progress (`.worktrees/lane-a`). No code was changed. What was run is at the end.

## Verdict

**Sound with the changes listed.** The main idea is right: two parts, one writer for each file, order that does not come from a clock, and nothing deleted because a record is silent.
**Not ready to build as written.** Four of its rules, followed to the letter, still hide comments or let go of text that is kept (changes 1 to 4 below).
**The two queued faults do not have to wait.** They can be fixed now without any decision from the owner. I tried it on a copy.

## What must change in the design before it is built

**1. Two comments with one number.** Step 1 says entries are known by their content and the rest stays as it is ("reducers unchanged"). That does not bring hidden comments back. When the clock is behind, the hidden comments all got the *same comment number*, and the list of comments is kept by number, so each one replaces the one before it.

| 11 comments written, the first dated an hour ahead | Shown |
|---|---|
| 0.1 today | 2 |
| Step 1 as written | 3 |
| Step 1, with a second thing of the same number given its own name when read | 11 |

The same happens when two git branches are merged keeping both sides: C002 on each side, one shown. The design mentions this only in section 12, as something that "needs care". It is the heart of step 1. It needs a rule for the second thing's name, and for which of the two a later reply or decision means.

**2. When a reason to keep ends.** Section 4 ends a reason by its name ("day:main.tex:2026-12-25", "checkpoint:CKP-001"). Three cases let go of text that is still wanted:

- *The other reason has not arrived.* In a synced folder Ann's version of the day and Ben's checkpoint are the same text, so they are one stored version. Ann types on; her day's reason ends. Ben's checkpoint has not arrived. The version has been named and all its known reasons are ended, so it may go. Section 3 calls this case "safe by rule 2". It is not: rule 2 protects only what was *never* named.
- *Two reasons with one name.* Two computers keep the same version for the same day, or two branches from 0.1 each have a CKP-001. Ending one ends both.
- *Deleted on one git branch only.* A checkpoint deleted on a branch is still there on `main`. Its reason is ended for the whole folder.

What to write instead: (a) an ending names the entry it ends, by its hash; (b) a thing that the history in front of us still names is always kept, even if its reason was ended before; (c) **before the holding folder deletes anything for good, everything is judged again**, and whatever is named by then goes back. With (c) the holding folder is the real protection for all three cases, for 30 days. The design does not say this anywhere.

**3. "Whole" is defined in a way that contradicts its own table.**

- The definition says no file may end before what this computer's note says. After an ordinary branch switch this computer's own file does end earlier. By the definition the history is then not whole; by the table it is. Replayed with real git: "not whole" after each switch.
- The definition says no file is cut short. A file that was cut once and is then left alone (as section 2 says) stays cut for ever. So cleanup would be off for ever.
- It is not said whether cleanup needs the history to be whole, or only the storage record. Section 4 says one thing, the table another.
- When a merge picks one side, or a branch is deleted, "has not arrived yet" is untrue: it never will. The words on screen must allow for that.

**4. "Keep for 365 days", counted from the last day worked (question 4).** This is worse than today when a clock was ever wrong. One version dated 2036 by mistake stays in the record and becomes "the last day". Run with today's function: 300 days of work, one version dated 2036, keep 365 days. Counted from today: 301 of 301 kept. Counted from the last day: **1 of 301**. What works: keep the last 365 days *that have a version*. One wrong day then uses up one place and no more.

**5. The note of what this computer wrote is in the wrong place, and says too little.**

- It is in `palimtex/state/`. A backup, or a sync service, that puts the paper back puts the note back too. That is the hole the design says it cannot notice. A second copy in the user folder notices it.
- It covers only this computer's own files. An older copy of *another* computer's file is noticed only if something written since had seen the newer one. The note should hold the last entry seen of every storage-record file.
- An agent that runs without access to the user folder (a sandbox, a container, a cloud machine) cannot read or keep the computer's id there. Each run could then start a new history file. The design needs an answer for this. (Reasoned, not run.)

**6. The settings part closes half of its hole.** I ran what the designer only read: with "agents may not decide" set, an agent's Accept **went through and changed the paper's .tex file** in four cases: `config.json` could not be opened, was cut short, was gone, or was an older copy. The design refuses in the first two only. "Gone" would still mean "allowed". The rule should be: no settings file in a paper that has a history means the careful answer. For an older copy, this choice needs an entry too, as the keep rules get.

**7. There is a second writer of history, and it is not in the list.** When a paper's folder contains another PalimTeX folder further down, "Consolidate Now" (also `palimtex consolidate`, and tidying, which can run by itself) copies that folder's entries into the main history and deletes the inner folder.

- Run on a fixture: 3 comments inside, 1 outside. Afterwards **1 of 4 is shown**.
- The inner folder's stored versions were **deleted for good**. By the code, its stored PDFs are too.

This is a fault in 0.1 and `main` today. It should be in the queue now, whatever becomes of the design.

**8. A cut file and a co-author on 0.1.** Section 2 has the writer start a new line after a half-written one. A 0.1 co-author can then read **nothing** of the history (run: `CORRUPT_EVENT_LOG`). The writer should take the half line out first, keeping a copy of it in `palimtex/state/`.

**9. The storage record grows with every save.** Each change of the day's version writes two entries. Measured: about 1.1 KB a pair, so up to 0.5 MB and 960 entries for an eight-hour day, at most. A hundred such days are about 57 MB; reading and checking that took 0.6 s here, at every cleanup. In a synced folder the whole file may be sent again each minute. The design gives the size of one entry and not the sum. Better: write the day into the version's own list of files, as the fix in progress already does, and give the record no entry for it. Also write in `seen` only what changed since the writer's last entry; with 20 files it is most of the entry (1.3 KB against 0.5 KB with one).

## What the owner should know before answering

- **Two faults can be fixed tonight, with no answer needed.** Question 8 ties them to step 3, which is the step that changes what co-authors receive. They need only steps 1 and 2.
- **Question 6 is a fault, not a choice.** The paper set a rule and PalimTeX did not keep it. It should be fixed now.
- **Question 4: please do not take the recommended answer as worded.** See change 4.
- **Question 2 says numbers are not shown on screen. They are, by the code:** on the cards and in the Send list in VS Code, and when hovering a comment in Document View. They would read "C-k7qm-012 · Ann".
- **The steps are not equal.** Steps 1 and 2 are small and safe. Step 3 cannot be taken back once co-authors have the new files, though 0.1 can read them. Step 5 decides what is deleted and is the riskiest. Steps 4 to 8 can wait until the holding folder has been in use for a while; nothing is lost by waiting.
- **When the hidden comments come back,** some may be months old and still open. A person should be told once ("8 comments that were written and never shown are now in the list").

---

# The detail

## 1. Is the list right and complete?

**Mostly right.** Checked on a fixture copy (comment, render, checkpoint, session), by git's own status, or in the code:

| Row | Checked how | Result |
|---|---|---|
| History, one file | Run | Right. Six entries, shapes as listed |
| History per person, ids, readable copy | Run and code | Right. The readable copy is not forced to disk |
| Kinds of entry | Counted | 44, right |
| Builds in the history | Run | Right: 2,939 bytes, the same number |
| One build recorded three times | Run | Right: entry, `manifest.json`, current-PDF record |
| Checkpoints, sessions | Run | Right. The checkpoint holds only names |
| Settings | Run | Right. Set-up writes no paper id and no keep rules; the next command fills them in |
| Git rules | Run, and all three tags | Right: 0.1.0 to 0.1.2 all ignore `snapshots/` |
| Current PDFs | `git status` | Right: `rendered_pdfs/` is not ignored |
| Stored files, version lists, day's record | Run | Right |
| Which PDF is open | Code | Right: 60 seconds |
| VS Code's keep rules copied over the paper's | Code (`archive-settings.ts:29`) | Right, and wider: a value in the paper's own `.vscode/settings.json` counts, and git can carry that file to every co-author |
| Drafts, conversations, untracked PDFs | Code | Right |
| Calls to change (58 and 43 in core) | Counted | Right |

**Wrong in the list:**

- **Locks.** "Older than 30 s is broken" is not so. When the lock names a program number, its age is ignored. Run: a five-day-old lock, as another computer might leave it, naming a number that is in use here. Every write failed with `LOCK_TIMEOUT`, and would until that program ends. Section 2 says such a lock "is taken for a dead one and broken". It should name its computer.
- **Clocks.** "Two rules still count days." There are more: the automatic checkpoint ("days away"), which also removes older automatic ones; the old one-PDF-per-day rule; and the one-hour waits for stored files and build folders.
- **Staged figures** are named `AOP-<8 letters>-<name>`, not by number. Of no weight.

**Missing from the list:**

| What | Why it matters |
|---|---|
| Merging an inner PalimTeX folder (`consolidateNestedPalimtex`) | Writes history and deletes stored versions. Change 7 |
| The journal of an accept as a record that can mislead | It is listed, but not in A.4. Run: an older `state/` put back, then `palimtex recover`. The accepted change and a paragraph written after it were **gone from the .tex file**, while the history says "accepted". Only that command does it; the skill tells agents about it |
| Older PDFs in `<render folder>/archive/<day>/` | Cleanup still reads and removes them |
| `build/archive/quarantine/` | PDFs set aside by recovery; only tests call it |
| Entries of the older kind `review.*` | Cleanup still takes them as a reason to keep. The design's list of reasons leaves them out |
| `.palimtex-pdf-backups/` beside PDFs, the app's log, the copies kept while an agent's command runs | Little weight |

**The replays.** All three are right: 2 of 4 read; reply 1 written, 0 shown; after a cut of 40 bytes and one write, nothing readable. The two things found by reading are right too; the first was run (change 6).

## 2. Does it remove the class of fault?

It removes the largest part: silence no longer deletes, and one number no longer hides another entry. These holes are left.

| Situation | Under the design | Hole |
|---|---|---|
| C1, branch switch, then renders | Closed. Numbers cannot clash; reasons stay | A checkpoint deleted on one branch (change 2) |
| C2, a person's file missing | Closed if it was seen here once | If it was never seen and the PDF or text has another reason that ended: goes (change 2) |
| C3, merged by hand | Entries closed | Two things with one number (change 1) |
| C4, lost keep rules | Closed at step 7 | Until then the fix's own memory of the rules must stay. The design does not say so |
| C5, a PDF removed by name keeps its text | **Not answered.** It must say that removing a PDF by name does not end its text's reasons | Yes |
| C6, unknown things in the daily folder | Closed: that folder no longer decides | The same is needed for the new folder: a file there that is not understood (`….jsonl.icloud`) means not whole. Not said |
| "Cannot be noticed": a day's record gone | Closed | |
| "Cannot be noticed": an older history | Closed only where a note or `seen` speaks | Change 5 |
| N1, older day's record | Closed | The same for an older copy of another computer's storage record (change 5) |
| N2, text arrives before its record | Closed for text nothing named yet | Open for text that already had another reason (change 2) |
| N3, older settings; open PDF | Closed for keep rules and open PDFs | Open for "agents may not decide" (change 6) |
| N4, first cleanup after the update | Closed: what nothing names is kept | Text named by a day at stock-taking and by a checkpoint on another branch: change 2 |
| Comments vanish, clock behind | Entries read | Numbers clash (change 1) |
| Reply ahead of its comment | Closed | A 0.1 co-author still does not see it |
| Cut file, next write | Closed for 0.2 | Breaks it for 0.1 (change 8). A line already joined by 0.1 holds one good entry; the reader should look for it, not only skip the line |
| Render after a branch switch not stored | Closed | |

| Situation | What a reader sees and does | Hole |
|---|---|---|
| Co-author's part not here yet | Noticed if something here has seen it; else nothing | Change 2 |
| Parts arrive in any order | Entries wait for what they are about; same end state | None found. The order of old entries among new ones needs an exact rule: it is given in one sentence |
| Git branch switched | Comments of this branch; stored things stay | Changes 2 and 3 |
| Two branches merged, both sides' lines | New files: merged with no conflict (**run with real git**). Old files: conflict as today | Change 1 |
| Merged by picking one side | Entries that saw the other side say it is missing, for ever | Cleanup stays off until "go by what is here"; the message is untrue (change 3) |
| Conflict copy from a sync service | Read, known by content | None |
| Older copy of one file | Own history file: a new file is started, and the gap is said. Settings: only the keep rules are guarded | Changes 5 and 6. `agent/memory.json` is replaced whole and stays unguarded: a note can be lost without a word |
| A file cut short | The rest is read | Changes 3 and 8 |
| Two programs at once, one computer | The lock | None |
| One person, two computers | Two files | None |
| Clock wrong, behind or ahead | Order is right | Change 4. Holding folder: say plainly that a clock that went *back* adds nothing, and compare a computer only with its own notes. Else two computers whose clocks differ empty it early |
| Paper copied to make a new one | Another folder, so a new file | None |
| Paper restored from a backup | Goes on from the older end; numbers are given twice | Changes 1 and 5 |

One thing people will notice: order by step is not order by time. A co-author who worked apart for a month has low steps, so today's comment by them would sort below yesterday's. Lists shown to people should use the time, but never put an answer before its question.

## 3. The nine steps

| Step | Changes on disk | 0.1 keeps working | Merges alone | Could be simpler |
|---|---|---|---|---|
| 1. One reader | Nothing | Yes | Yes, with change 1 | Yes. Keep `readEvents` and change its inside, instead of moving 58 calls. Report wholeness from the same place |
| 2. Safe writing | Same shape; right numbers | Yes, with change 8 | Yes | It is about ten lines. "The highest number" must count all files of that person, also a conflict copy |
| 3. File per writer | New files in `users/`, new ids, two new fields. **Shared** | Yes: run, both history modes. 0.1 listed, answered and numbered on correctly | Yes | `seen` only when changed. In its own file a writer should never date an entry before its last one; else 0.1 reports a broken history (run) |
| 4. Storage record, compared | New `snapshots/record/`; not in git, but in synced folders | Yes: 0.1's cleanup and tidy check left it alone (run) | Yes | No entry for each change of the day (change 9) |
| 5. Cleanup goes by it | What is deleted | Yes | Only with the fix's memory of the keep rules kept until step 7, and of open PDFs until step 6 | For one release, remove only what the old way **and** the new way both let go |
| 6. Older records become copies | Little | Yes | Yes | Could be part of 5 |
| 7. Settings | Fewer writes to a shared file | Yes | Yes | The careful answer can go in now. The paper's id must be written at set-up: it is random, so "filled in when read" would give a new one each time |
| 8. Sessions, figures, pictures | Moves to new places | A 0.1 co-author cannot accept a figure stored the new way unless the old copy is written too. Not said | Yes | It has nothing to do with history. It can be its own task |
| 9. Stop the copies | Shared history loses its PDF entries | 0.1 co-authors stop seeing new PDFs | Yes | Leave out until everybody is on 0.2 |

**The claim "0.1 can read what 0.2 adds"** holds. The code of 0.1.2 that reads history, and its command line, are the same as `main`'s, so I used `main`'s build as the 0.1 co-author. Exceptions: change 8, and any case where clocks differ, which is as bad for them as today.

### What can be built now, before the owner decides

| What | How | Tried |
|---|---|---|
| Comments vanish when the clock is behind | Reader: an entry is known by its hash; order by time, but never before an earlier entry of its own file; a second thing with one number gets a name of its own. Writer: the next number is the highest of that person's entries plus one | Yes: 11 of 11 shown in an old paper. In a paper written with the new writer, **0.1 shows all 11 too** |
| A reply not shown when its comment's clock is ahead | Reader: an entry about something not there yet waits for it | Yes: shown. (0.1 still hides it) |
| A history cut short is broken by the next write | Writer: take the half line out, keep a copy, then add. Reader: skip a line it cannot read and say so | Yes: 0.1 and the new reader both read it afterwards. A paper that 0.1 already broke opens again |
| Agents decide when the settings cannot be read or are gone | `reviewSettings`: refuse in a paper that has a history | No: simple, not tried |

This was about 40 lines on a copy of the built code. On a healthy paper with 200 entries by two people the comments came out the same as before. It is steps 1 and 2 without the storage half, and it changes no shape and no file name. One limit: a new reply to a comment that was hidden names it by its new name, which 0.1 does not know.

**Left for step 3:** two decisions on one thing by people whose clocks differ can still come out in the wrong order.

Also ready to be queued, as faults of their own: the inner-folder merge (change 7), the lock from another computer, and an older accept journal.

## 4. The eight questions

| # | The owner's to decide? | Is the recommended answer right? | What each answer costs |
|---|---|---|---|
| 1. Record beside the stored files | Yes | Yes | Yes: a new kind of file in every paper, and builds written twice until step 9. No: the fix's notes and checks stay for good |
| 2. File per computer, new ids | Yes, but it is two questions | Yes to both, once "not shown on screen" is corrected | Yes: longer numbers in VS Code and in messages to agents. No: one person on two computers stays broken |
| 3. Who is on 0.1 | Yes: only he knows | Yes, with the exceptions in part 3 | Nobody: steps 8 and 9 get simpler. Somebody: the copies stay |
| 4. 365 days from when | Yes | **No.** The last 365 days that have a version | From today: a paper left alone loses its old versions. From the last day: one wrong clock loses nearly all. Days with a version: more disk |
| 5. "Go by what is here" | Yes | Yes. Needed earlier than thought: a merge that picks one side already leads there | No: such papers keep everything for ever |
| 6. Refuse when settings cannot be read | **No**, a fault | Yes, and also when they are gone or older | Yes: an agent is refused now and then. No: a rule the paper set is not kept |
| 7. `.diff.md` | Yes | Yes | The fix takes such a file as a sign that a person's history is missing. New files need `seen` for that |
| 8. When | Yes | **Partly.** Steps 1 and 2 now; step 3 after question 2; 4 to 8 later | |

**Missing questions:**

- **In a synced folder, one person's cleanup is everybody's.** May any co-author empty the holding folder, or say "go by what is here", for all? My answer: yes, with their name written down and the 30 days kept.
- **A checkpoint deleted on one git branch:** does its text go for the other branches too? My answer: it goes to the holding folder, and comes back if a branch that still has it is opened in time.

## 5. What it costs, and what could go wrong

**The riskiest step is 5**, because it decides what is deleted. Next is 3, because it is shared.

**The new record could lose something if** all of these were true: stock was taken while part of the history was away or another branch was open; the thing had another reason at that time; that reason then ended; and the missing part did not come back within the 30 days. With change 2 (judge again before deleting for good) only the last condition is left.

**The proof is good, and has two gaps:**

- "No difference on healthy papers" says nothing about damaged ones. There the test should be: the new way never lets go of anything the old way keeps, unless the case is written down with its reason.
- Both ways can be wrong together. By my reading, the fix also loses a checkpoint deleted on a branch that contains all of `main` (`noteHistory` in `events/memory.ts`; not run). A comparison cannot find that. The sweep needs: deleted on one branch, a shared text with one reason not arrived, two things with one number, a clock ahead once.

**Removing only what both ways let go**, for one release, is cheap and covers most mistakes in the new one.

**Getting back.** Removing `snapshots/record/` does return the folder to what 0.1 knows, as long as the old records are written. It does not bring back what was deleted, so step 5 must not come before the holding folder. For step 3 there is no way back in a shared paper, only a way to go on: 0.1 reads the files.

**Size.** The estimate of 600 to 800 lines for the reader and writer is likely too low once change 1 is in. I did not measure it.

## 6. Can the owner read it cold?

Mostly. The questions first, with answers, work well, and so does the short list of three places. What gets in the way:

- **What matters most is buried.** Hidden comments that stay hidden are one line in section 12. That two faults can be fixed at once is not said at all; question 8 suggests the opposite.
- **The questions use words explained only later:** "storage record", "the shared copy", "holding folder", "taking stock". One sentence each at the top would do.
- **Words never explained:** "projected", "reducer", "stream", "sweep", "journal", "marks", and codes such as Q18, D3 and `m7/…`.
- **Question 2 holds two decisions** (files and numbers). Question 1 asks about a place, but the real change is that git no longer carries it.
- **Section 3's table** is the best part for a cold reader. It should come before the code blocks of section 2.
- **Certain where it should not be:** "safe by rule 2", "a wrong clock cannot age everything at once", "ids are not shown on screen", "Git merges without conflicts" (true for merges, now run; a single commit picked from a branch did conflict).

## What was run

In a new folder under `$TMPDIR`, on copies of `tests/fixtures/basic-paper`, with `main`'s built core and command line, and a separate user folder. One render, through `heavy.sh`. No test suite, no app, no VS Code, no real sync service. The folder was removed afterwards.

| Run | Result |
|---|---|
| Set-up, comment, render, checkpoint, session; all files listed; `git status --ignored` | As in part 1 |
| The three replays | As the designer reports |
| 11 comments after a clock ahead | Shown: 2 today, 3 by step 1 as written |
| Two branches of one history file joined, both sides' lines kept | 3 entries read, 2 comments shown |
| New line after a half line, read by 0.1's reader | `CORRUPT_EVENT_LOG` |
| A file in the design's shape read by 0.1, both history modes | Listed; reply and next number right; no chain error |
| The same with a clock that went back an hour | Reply hidden, `BAD_EVENT_CHAIN` |
| 0.1's cleanup and tidy check beside `snapshots/record/` | Folder left alone |
| The writer's rule with real git: branch, both write, merge, squash, one commit picked | Merge and squash clean; the picked commit conflicts; "not whole" by the definition after each switch |
| An agent's Accept with decisions turned off | Refused as set. Went through, file changed: no permission, cut short, gone, older copy |
| Inner PalimTeX folder merged by `palimtex consolidate` | 1 of 4 comments shown; inner stored versions deleted |
| Older accept journal, then `palimtex recover` | Accepted change and later paragraph gone from the file |
| A lock naming a program number in use here, five days old | `LOCK_TIMEOUT` |
| Today's day rule, counted two ways, with one version dated 2036 | 301 and 1 of 301 kept |
| Size and reading of the storage record, made up in the design's shape | 515 and 612 bytes an entry; 100,000 entries: 152 ms to read, 458 ms to check |
| The small fix on a copy of the built core | As in part 3 |

The computer was busy (load about 14), so take the times as rough. "Read, not run" is said where it applies. Section 2's table is reasoned from the design's rules, since none of it is built.
