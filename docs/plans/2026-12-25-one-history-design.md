# One way of keeping history: the list and a design

Written 2026-12-25 for the owner. Nothing was changed: this is a reading of `main` (7d5d6ff) and of the cleanup fix still in progress (`m7/cleanup-keeps-versions`, ff14c23), plus runs of the built CLI on fixture copies in a temporary folder. What was run is in [Appendix C](#appendix-c-what-was-run).

**How to read it.** The questions, the recommendation, the short list and sections 1 to 4 are the fifteen minutes. Sections 5 to 12 are the rest of the design, each short. The appendices are the long tables.

## Questions for the owner

Each has my answer. The design below assumes these answers; where yours differs, the section named changes.

| # | Question | My answer |
|---|---|---|
| 1 | May the record of stored PDFs and versions live beside the stored files, outside git, instead of in the history that co-authors share? ([section 1](#1-two-parts-one-shape)) | Yes. 0.2 writes it there and keeps writing the shared copy too, so nothing changes for co-authors. Stopping the shared copy is a later step, on your word. |
| 2 | One history file per computer, instead of one per person or one for all? The Settings choice "Per-user files / Single shared file" goes away, and new ids carry a short code of the computer's file (`C-k7qm-012`) instead of a person's name (`C-ann-012`). ([section 2](#2-a-file-per-writer-and-numbered-steps)) | Yes. Ids are not shown on screen; agents use them, and the shape stays the one they already accept. |
| 3 | Is anybody but you still on 0.1? What should a co-author on 0.1 be told? ([section 8](#8-papers-made-with-01-and-co-authors-still-on-it)) | They keep working: each version reads what the other writes. In a synced folder a 0.1 cleanup can still delete what 0.2 keeps, and 0.2 cannot stop it. So 0.2 says so once, offers to set the paper's cleanup to Manual, and asks that they update. |
| 4 | "Keep daily versions for 365 days": counted from today's date, or from the last day the paper was worked on? ([section 6](#6-clocks)) | From the paper's last day of work. A paper left alone for two years loses nothing, and a wrong clock cannot age everything at once. |
| 5 | When a part of the record is lost for good (a deleted git branch, a file nobody has any more), cleanup keeps everything it might have named, for ever. Should a person be able to say "go by what is here"? ([section 4](#4-stored-content-and-reasons-to-keep)) | Yes, people only, and only into the 30-day holding folder. Build it with the holding folder. |
| 6 | With "agents may not decide" set for a paper, an agent's decision goes through today when the settings file cannot be read at that moment. May PalimTeX refuse instead? ([section 5](#5-settings)) | Yes: refuse. A setting that cannot be read means the careful answer. |
| 7 | The `.diff.md` file beside each person's history: keep writing it? | Stop for new files. No code reads it, it is a second copy of every comment's words, and git already shows the new lines of the history file. If you read them, say so and they stay. |
| 8 | When? | Steps 1 to 3 in 0.2: they are the two queued faults ("comments vanish from view", "a history cut short is broken by the next write"), fixed the lasting way. Steps 4 to 8 after the cleanup fix and the holding folder are merged. Step 9 not before 0.3. |

**Answers so far.** Question 3 (owner, 2026-12-25): "I'm the only person on 0.1 probably." So papers made with 0.1 must still open and lose nothing, and the note to co-authors on 0.1 can stay small.

Question 4 (owner, 2026-12-25): count the 365 days from the paper's last day of work, by one clock for every computer (UTC), and keep all manual checkpoints. As it will be built: the window is measured from the exact time each version was saved (already stored in UTC), so time zones and travel cannot shift it; the names of the day files stay as they are; a version dated later than this computer's today does not count as the last day of work; manual checkpoints are never removed by a cleanup, as today. A computer whose clock is wrong at the moment of the cleanup cannot be told from one that is right; the 30-day holding folder covers that case.

Question 2 (owner, 2026-12-25): "yes, one history file per computer". New numbers carry a short code of the computer's file. They are shown on screen today (cards, the Send list, a comment's hover). Owner, same day: keep the code inside, and show only the comment's plain number. As it will be built: the full id (`C-k7qm-012`) stays what is stored and what agents and the CLI use; the screen shows the author's name and the plain number ("Ann · 12"); the code is added on screen only for two entries that would otherwise read the same (one person, two computers); copying a comment's number for an agent copies the full id.

Owner, same day: a place in Settings for a display name, so a long name can be shortened and two people with the same name can choose different ones ("Annotator 1"). As it will be built: today's "author name" setting also names the person's history file, so changing it starts a new file and earlier comments keep the old name. With a file per computer the name is only a label: it can be set and changed at any time in Settings, in the app and in VS Code, earlier comments from that computer's file show the new name, and only the name is shown on screen.

Owner, same day: a display name that another computer already uses in the paper must be warned about, or better, names have to be different. As it will be built: within one paper every computer's display name is different. When a computer first writes in a paper, or its name is changed, and the paper's history already has that name from another computer, PalimTeX says so (the name, and when it was last used), offers a free name already filled in ("A 2"), and does not write under the taken name. Numbers are the same on every screen ("A · 12" for everybody). The computer's code is then never shown, except in the one case nothing can prevent: two computers that took the same name before either had seen the other; both are told at the next sync, and until one of them changes its name their entries carry the code.

Owner, same day: when that is found on a refresh or catch-up, the person is asked to change the display name, and no record may be lost. As it will be built: the notice comes when the other computer's entries arrive (a refresh, a pull, a sync), names both computers' entries, and asks for a new name with a free one filled in. Every entry is kept under the computer and number it was written with; the name is only a label on top, so a change of name rewrites no entry, moves none and drops none, and comments written under the shared name before the change stay, shown with the new name. Until the person answers, they can keep working; their entries carry the code. A test for this step must count every entry of both computers before and after the change of name.

Taken as recommended, with the owner told and no objection (2026-12-25): question 1 (the record of stored files lives beside them; the shared copy keeps being written), question 5 ("go by what is here": people only, into the holding folder), the second reader's two added questions (any co-author may empty the holding folder or say "go by what is here", with their name written down and the 30 days kept; a checkpoint deleted on one git branch goes to the holding folder). Question 6 is treated as a fault and is being built. Question 7 (`.diff.md`): stop writing it for new files (owner, 2026-12-25: go with the defaults for the remaining choices). Question 8: steps 1 and 2 are being built in 0.2; step 3 follows them in 0.2 now that question 2 is answered; steps 4 to 8 after the cleanup fix and the holding folder; step 9 not before 0.3.

## The recommendation in short

Keep **one history, in two parts with one shape, one writer and one reader**:

- **The paper's history** says what people and agents said and decided. It travels with the paper, through git or a synced folder. It stays where it is (`palimtex/history/`).
- **The storage record** says what is stored in this folder and why each thing is kept. It stays with the stored files and never goes through git.

Three rules do the work:

1. **A file has one writer.** Each computer appends only to its own file. Entries are known by their content, never by their number, and are put in order by a step number, never by a clock.
2. **Nothing is deleted on silence.** A stored thing goes only when every reason it was kept for has been ended by an entry, in a storage record that is known to be whole. What nothing names is kept.
3. **Everything else is a copy.** The day's record, the current-PDF record, the copy of the build entry in each PDF's folder, the cleanup's notes: each is either gone or worked out from the two parts, never trusted over them, and safe to delete.

No old file is rewritten. A paper made with 0.1 is read as it is, and 0.1 can read what 0.2 adds.

## What is recorded today, in short

The full list is in [Appendix A](#appendix-a-every-record). In short there are about 30 kinds of record in three places:

| Place | Who has it | What is there |
|---|---|---|
| `palimtex/history/`, `palimtex/config.json`, `palimtex/agent/`, the render folder | Co-authors, through git by default | Every comment, suggestion, decision, checkpoint, request to an agent and session, **and every PDF build**; all settings, the keep rules among them; notes for agents |
| `palimtex/snapshots/`, `build/`, `staging/`, `state/` | This folder only (git ignores them); every computer of a synced folder | Stored text (files named by content, a list per version, a record per day), stored PDFs (each with a copy of its build entry), which PDF is current, which is open, locks, journals, staging copies; in the fix in progress, the cleanup's notes |
| This computer's user folder, the app's data, VS Code's storage | One person on one computer | PDFs PalimTeX does not track, comment drafts, the built-in agent's conversations, window state, keys |

On a fixture copy, one render wrote the same build three times: as an entry in the history (2,939 bytes), as `manifest.json` in the PDF's folder, and as the current-PDF record. Its text was recorded twice more: the version's list of files, and the day's record that names the version.

**Five causes behind the faults found so far:**

1. **The shared history names things that are stored on one computer.** Builds, sessions and staged figures are entries in the history, which git carries to co-authors and moves back and forth between branches. The stored files stay where they are. So a history that is honest for its branch still says nothing about half of what is stored, and cleanup took silence for "unused".
2. **A file can have several writers.** A person's file is named after the person, so one person on two computers, or two people with the same name, write the same file. The system's files are named after the program (`system-palimtex-render.jsonl` for the CLI, `system-palimtex-vscode.jsonl` for VS Code and the app), so every computer that renders writes the same one. Git then conflicts, and a sync client makes a second copy.
3. **Entries are known by their number and ordered by the clock.** Two entries with one number: one is left out. An earlier entry with a later time: the next ones reuse its number. Replayed today on `main`: of four entries written after one dated an hour ahead, two were read. A reply to a comment whose author's clock is ahead: written, not shown (1 written, 0 shown).
4. **Missing means empty.** A history, a day's record, a list of files, a settings file that is not there or cannot be read is read as one that says nothing, and the reader acts on that. For cleanup that meant deleting. For "may agents decide" it means yes.
5. **Records that are replaced in place.** The day's record, the current-PDF record, the settings and now the cleanup's notes can each be an older copy, and nothing in them says so.

The fix in progress answers cause 4 for cleanup with checks and with notes of what was last seen. It works, at a price: two more files in `palimtex/state/`, marks in two folders, and four modules (2,354 lines added in `packages/core/src`). Its two reviews still found situations nobody had thought of after each round. The design below removes the causes, so the checks have less to check.

## The design

### 1. Two parts, one shape

| | The paper's history | The storage record |
|---|---|---|
| Says | What was said and decided: comments, replies, suggestions, decisions, rounds, checkpoints, requests to agents | What is stored here and why: each stored version and PDF, every reason to keep it, every reason ended, the keep rules as last set, staging sessions |
| Where | `palimtex/history/users/` (old files stay beside) | `palimtex/snapshots/record/` |
| Travels | With the paper: git, or the synced folder | With the stored files: never through git; through the synced folder |
| Who decides by it | Views, agents, the CLI | Cleanup, History's list of PDFs, the versions list |

Both are folders of append-only files of one entry per line, in today's entry shape with two fields added. One function writes them (`transact`, which takes the part to write to). One function reads them (`readHistory`), and everything else goes through it.

**Why two parts and not one.** Git moves the paper's history back when a branch is switched, and that is right: a comment belongs to the text it was made on. The stored files do not move. A record of them that moves is wrong half the time. And the day's version must be recorded up to once a minute, which the shared history was decided not to carry (decision Q18: "the event log does not grow with saves").

**The one rule between them.** The history can only give reasons to keep. When this folder sees an entry that names stored content (a checkpoint, a comment on a PDF, a pin), it writes that reason into the storage record: at once for an entry written here, and before any cleanup decides for entries that came from elsewhere. From then on the reason stands, whatever branch is checked out, until an entry that names it ends it (the checkpoint deleted, the pin taken off). So the storage record is the only thing that can let stored content go, and the history going backwards cannot make it do so.

The storage record sits in `palimtex/snapshots/` because every existing paper's `.gitignore` already ignores that folder, and because a person who deletes the stored versions then deletes their record with them.

### 2. A file per writer, and numbered steps

**A writer** is one computer working in one copy of the folder. It has its own file in each part: `users/w-k7qm.jsonl` in the history, `record/w-k7qm.jsonl` in the storage record. People, agents and PalimTeX itself on that computer all write to it; who acted stays in each entry (`actor`), as today.

An entry, with the two new fields:

```jsonc
{
  "schemaVersion": 2,
  "seq": 13,                      // its number in this file, as today
  "eventId": "EVT-w-k7qm-000013", // as today; no longer what an entry is known by
  "streamId": "w-k7qm",
  "step": 208,                    // NEW: one more than the highest step this writer had seen
  "seen": {                       // NEW: the last entry it had seen of every other file
    "users/w-9d2f.jsonl": "41:9c1e07ab33f0",
    "users/human-ben.jsonl": "7:5b0c2e91d4aa",
    "events.jsonl": "112:e41f7a00c2b9"
  },
  "type": "comment.replied",
  "at": "2026-12-25T11:13:37.601Z", // for showing only
  "actor": { "kind": "human", "name": "Ann" },
  "payload": { "commentId": "C-9d2f-004", "reply": { } },
  "prevHash": "…", "hash": "…"
}
```

- **An entry is known by its `hash`.** Two entries with one number are two entries. Nothing is left out for sharing a number.
- **Order is by `step`**, then by file name and number. A reply always has a higher step than the comment it answers, because its writer had seen the comment. Two things written apart, neither knowing of the other, get an order that every reader agrees on.
- **`seen` is how a reader knows what is missing.** If Ann's entry says she had seen number 41 of Ben's computer's file and only 30 are here, the rest has not arrived.
- **Ids come from the writer's own count**: `C-k7qm-012`, `REV-k7qm-003`, `BLD-k7qm-000004`. Two computers, or two branches, cannot give the same id to two things. Today a build's number is shared, and after a branch switch the first render fails with "Archive already exists for reserved build".

**When a writer starts a new file.** Each computer keeps a small note of the files it owns in this folder and the last entry it wrote to each (`palimtex/state/writer.<computer>.json`; the computer's own id is a random one kept in its user folder). Before writing it looks: is the file's last whole entry the one I wrote last, and is this the folder I wrote it in? If yes, it appends. If not (a branch was switched, an older copy came back, the folder was copied, the note is gone), it leaves that file alone and starts a new one.

So a file is only ever continued by the writer that left it, from where it left it. Two things follow:

- **Git merges without conflicts.** Of two branches, one always has the file as the other had it at the fork, or the file is new on one side. (By construction; to be replayed with real git in step 3.)
- **A sync client has nothing to make a conflict copy of**, since two computers never write one file.

**A file cut short.** The writer starts on a new line when the file does not end with one. The reader skips a line it cannot parse and says so; the chain of `prevHash` then tells whether an entry is really missing or only a half-written one was lost. Nothing else in the file becomes unreadable.

**Locks** stay as they are and get simpler in meaning: `palimtex/state/events.lock` keeps two programs on one computer from writing at once. Nothing depends on a lock holding between computers, which it never did (a lock from another computer is taken for a dead one and broken).

### 3. What "whole" means, and what every reader does

`readHistory(root)` returns the entries in order, the state worked out from them, and a plain statement of whether what it read is whole:

```ts
interface HistoryRead {
  entries: PalimtexEvent[];            // both parts, in step order
  state: ProjectedState;               // as today
  waiting: PalimtexEvent[];            // entries about something that is not here yet
  history: Wholeness;                  // the paper's history
  storage: Wholeness;                  // the storage record
}
interface Wholeness {
  whole: boolean;
  missing: Array<{ file: string; why: 'behind' | 'cut short' | 'a gap' | 'damaged' | 'not there'; from?: number; to?: number }>;
}
```

A part is **whole here** when every line parses and has the hash it claims, every entry follows one that is here, no file ends before what this computer's note or another entry's `seen` says it had, and no file is cut short.

| What happened | What the reader sees | Views and agents | Cleanup |
|---|---|---|---|
| **Behind**: an older copy of a file came back | The file ends before the note, or before another entry's `seen` | Show what is here. One quiet line: "Part of this paper's history from another computer has not arrived yet." | Removes nothing |
| **Cut short** | The last line is half there | The same; the next write does no harm | Removes nothing |
| **Merged from two branches** | More files, or more entries; all in step order | Everything is shown. Two decisions on one suggestion are both in its thread; the later step is its state | Goes on: reasons from both sides stand |
| **A co-author's part not here yet**, and something here says so | `seen` names entries that are not here | As behind. An entry about a comment that is not here waits in `waiting`; it is not dropped | Removes nothing |
| **A co-author's part not here yet**, and nothing here knows | Nothing | Nothing to say | Safe by rule 2: what nothing names is kept |
| **A git branch switched** | The history is whole, for this branch. The storage record did not move | This branch's comments | Goes on: the other branch's reasons are still in the storage record |

Writing never waits for wholeness: a comment can always be added. `palimtex status` gets `history.whole` and `storage.whole` with the list, so an agent can tell.

### 4. Stored content and reasons to keep

**Content is named by what it is.** That is already so for stored files (`snapshots/blobs/<sha256>`) and for a version's list of files (`SRC-<hash of the list>`). It becomes so for the rest: a PDF's entry carries the hash of its PDF and the version it was built from (it does today) and its id comes from its writer; a staged figure is stored once as a stored file (its record already carries the hash); a picture in a comment the same.

**Every stored thing is kept for named reasons, and each reason is an entry** in the storage record:

```jsonc
{ "type": "store.kept",     "payload": { "what": "SRC-2b92…", "why": "day:main.tex:2026-12-25" } }
{ "type": "store.kept",     "payload": { "what": "SRC-2b92…", "why": "pdf:BLD-k7qm-000004" } }
{ "type": "store.kept",     "payload": { "what": "BLD-k7qm-000004", "why": "checkpoint:CKP-9d2f-002", "from": "<hash of the history entry>" } }
{ "type": "store.released", "payload": { "what": "SRC-2b92…", "why": "day:main.tex:2026-12-25", "because": "replaced by SRC-77c0…" } }
{ "type": "store.rules_set","payload": { "recentBuilds": 50, "dailyTextVersionDays": 365, "cleanup": "automatic" } }
```

Reasons are: the version of a day; the text of a stored PDF; a checkpoint; a pin; a comment or a suggestion made on that PDF; "found here" (it was here when stock was first taken and nothing names it). The keep rules (the newest N PDFs, N days) are not entries: they are worked out over the PDFs and days the record lists.

**"Is this still needed" then has one answer**, from one function (`whatKeeps(root)`), used by cleanup, the Settings count, `pdf archive status` and History:

- **Kept**: it has a reason that no entry has ended, or a keep rule covers it, or a viewer on this computer has it open.
- **May go**: the storage record is whole, the thing was named at least once, and every reason it ever had has been ended by an entry.
- **Cannot be judged, so kept**: anything else. That covers a record that is behind, cut short or not there; a thing nothing has named yet (it arrived before its entry, as happens in a synced folder); a list of files that cannot be read.

The reason is written before the content. A crash then leaves a reason for something that is not there, which is harmless, and never content without a reason.

"May go" means the holding folder, as decided. The move is an entry too (`store.held`), and so is putting it back. The holding folder is then no new kind of record: it is a state of stored content.

**The way out** (question 5): `palimtex pdf archive cleanup --as-it-is`, and a button in Clean Up Now, for people only. It says what will go, then writes entries that take the record as it is: a part that will never arrive is no longer waited for, and reasons whose source is not in the history here are ended. Without it, a paper with a part lost for good would keep everything for ever.

### 5. Settings

`palimtex/config.json` stays the one shared file of what people chose for the paper. Three changes:

- **Nothing fills it in.** Today any command, `status` too, creates it or adds defaults (`ensureProjectIdentity`). Defaults are filled in when read, in memory. Only a person changing a setting, and setting a paper up, write the file.
- **The keep rules are also entries** (`store.rules_set`, with who set them). Cleanup goes by the entry. If the file later asks to keep **more**, that is taken at once. If it asks to keep **less** than was last set here, it may be an older copy or a co-author's choice, and nobody can tell which: cleanup waits and a person is asked once. The fix in progress already does this from its notes.
- **Unreadable means careful.** When the file cannot be read: no cleanup, and agents may not decide. Today `reviewSettings` falls back to "allowed" (`project/index.ts:171`, used by `assertMayDecide`), so a paper that turned agents' decisions off is open again for as long as its settings cannot be read. (Read in the code, not run.)

One more place holds keep rules: VS Code's own settings (`palimtex.pdfArchiveRecentBuilds`, `…DailyCanonicalDays`, `…Cleanup`). When one is set there, `syncArchiveSettings` copies it into the paper's `config.json` before every render and cleanup, so one person's choice becomes the paper's for every co-author. They stay, with the same test: asking to keep less than was last set here waits for a person.

### 6. Clocks

- **Order, identity and what is shown never use a clock.** Order is the step number. `at` is kept for showing "2 days ago" and nothing else.
- **No time written by one computer is compared with another computer's clock.** Today an open PDF is protected by a record that expires 60 seconds after it was written, judged by whichever computer runs the cleanup. It becomes: open on this computer, by a program that is still running (as locks are judged). A record from another computer cannot be judged here, so it keeps its PDF.
- **Two rules still count days**, both about old things. For "keep N days", days are counted from the last day the paper has a version for, not from today (question 4). For the 30 days in the holding folder, each cleanup notes that it saw the folder, and a thing's wait grows by the time since the last note, but by a week at most. So a clock that jumps, forward or back, ages a thing by one week, not by years, and a paper opened after a year away does not empty its holding folder on that day. What is in the folder was already judged unused; this guards the last step, the one that cannot be undone.

### 7. What each store becomes

| Today | Becomes |
|---|---|
| `history/events.jsonl`, `history/users/<person>.jsonl` | Stay, never written again by 0.2, read for ever as files without step numbers |
| `history/users/<person>.diff.md` | Stay; not written for new files (question 7) |
| Build entries in the history (`pdf.build_*`) | Entries of the storage record. Also written to the history as today until the owner says stop (question 1) |
| Session entries (`session.*`), with a path on this computer | Entries of the storage record. The suggestions a session produced stay in the history |
| `snapshots/SRC-…/manifest.json`, `snapshots/blobs/` | Stay: content, named by itself |
| `snapshots/daily/<document>/<day>.json` | A copy for 0.1; 0.2 reads the storage record. Later gone |
| `build/archive/<day>/<build>/manifest.json` | Stays, written once: a PDF's own label, from which the storage record can be taken again |
| `build/current/…json` | A copy for 0.1; never read to decide. Later gone |
| `state/viewers/` | Stays, per computer and program, not by time |
| `state/cleanup-memory.json`, `state/open-pdfs.json`, the marks, the day notes beside versions (fix in progress) | Become the storage record. Kept and compared until proved equal, then removed |
| Locks, journals, scratch folders, `editor-buffers.json` | Stay. Never read to decide what is kept |
| `config.json` | Stays; rules as in section 5 |
| `palimtex/agent/` | Stays |
| Staged figures (`staging/assets/<number>-<name>`) | Stored files named by content, kept for their suggestion |
| Pictures in comments (planned) | Stored files named by content in `palimtex/attachments/`, shared through git, never removed by a cleanup |
| The holding folder (planned) | A state of stored content, recorded as entries |
| Drafts, conversations, window state, PDFs outside projects | Stay on this computer. They name things in the paper by id only, and cope when the id is not there |

### 8. Papers made with 0.1, and co-authors still on it

**Nothing is converted.** The first time 0.2 writes in a 0.1 paper it starts its own file beside the old ones. The old files are not touched and not appended to. There is no migration of the history to prove or to undo.

**0.1 reads what 0.2 writes.** Checked in the 0.1 code: it reads every `.jsonl` in `history/users/` whatever its name, checks each file's chain by `seq` and `prevHash` (unchanged), ignores fields and entry types it does not know, and already accepts ids of the shape `C-<letters>-<number>`. 0.1 keeps ordering by time, as it does today. To be replayed with the released CLI in step 3.

**0.2 reads what 0.1 writes.** Entries without a step are placed by their time as today, but never before an earlier entry of their own file, and never after an entry that says it had seen them.

**The storage record is taken, not converted.** The first cleanup in a paper without one removes no stored version (the lead's decision for the fix in progress). It takes stock: one entry per stored thing with the reasons the old records give now, and "found here" for what nothing names.

**Proved equal, before anything is relied on:**

- For the history: on every history that 0.1 code can write, the new reader gives the same state as the old one (a property test), and on a damaged one it shows nothing less.
- For the storage record: a check that works out the cleanup plan both ways, from the old records with the fix's notes and from the storage record, and reports any difference. It runs in the tests on the sweep the fix already has, and as `palimtex history check` on real papers, changing nothing. Cleanup goes by the storage record only after that.

**Undo.** Open the paper with 0.1: it works, because the old records are still written. Removing `palimtex/snapshots/record/` and the note in `state/` returns the folder to what 0.1 knows. After the later step that stops the old records, undo is a command that writes them out again from the two parts; they are copies, so that is always possible.

**A co-author on 0.1.**

- Through git: nothing to fear. Their stored files are their own.
- In a synced folder: their comments and decisions arrive and ours reach them. But their cleanup still has 0.1's faults and reads only the old records. 0.2 notices that 0.1 is still writing (new entries without a step) and tells the person once, in plain words, offering to set the paper's cleanup to Manual. 0.1 obeys that after a render, unless that co-author has set VS Code's own cleanup setting, which is copied over the paper's; and their Clean Up Now still works. So the message also says: ask them to update. While 0.1 writes, 0.2 never takes a changed or missing old record as a reason to let something go.

### 9. What it costs

**Reading.** Measured today, by others: a history of 5,014 entries (6.3 MB) read and worked through in 26 ms; `readEvents` on 30,000 entries in 53 ms (review 1 of the cleanup fix) to about 105 ms (the lead's figure). The new reader's own speed is **not measured**. What is known:

- Ordering by step compares numbers where today's compares time strings.
- Checking every entry's hash is what costs. The fix in progress measured it: a cleanup plan over 5,000 entries went from 7 to 8 ms to 35 to 38 ms, over 30,000 from 56 to 59 ms to 225 to 227 ms. So views read without checking hashes, as today; cleanup and `verify` check.
- Commands that only review (comments, suggestions) do not read the storage record.

**Disk.** `seen` adds one short line per other file to each entry: with five computers, roughly a tenth of today's average entry of 1.2 KB (estimated, not measured). The storage record gets at most one entry a minute while text changes, each a few hundred bytes. The holding folder's size was accepted with it; the day's replaced versions are its largest part, and that should be measured in step 5.

**Code.** Counted today (lines that name the call, the definition included): `readEvents` 58 in core, 1 in the CLI, 4 in the extension; `transact` 43 in core, 1 in the CLI. The app's own code calls neither. Most of the change is in `core/src/events/` (the reader and the writer, an estimated 600 to 800 new lines) and in a new `store/` pair that replaces the deciding half of `pdf/archive.ts` and, once proved, the 1,135 lines of the fix's notes and checks. Every other folder changes by single lines or small parts. The table by folder is in [Appendix D](#appendix-d-the-change-by-folder).

### 10. The steps

Each is one branch, merges by itself, and leaves the app working. Before them: the cleanup fix and the holding folder merge as planned; they are the safety net, and their sweep becomes this design's test.

| # | Step | What it fixes by itself | Tested by |
|---|---|---|---|
| 1 | **One reader that says what it read.** `readHistory` over today's files: entries known by hash, a line that cannot be parsed skipped and named, an entry about something not here kept in `waiting`, wholeness reported. All callers move to it | Comments hidden in existing papers show again. A broken history can be read | Property: same state as the old reader on every healthy history. Damage sweep: nothing the old reader showed is lost. The replays of Appendix C as known-failure scenarios through the CLI |
| 2 | **A write never breaks a file.** New line first; the next number is the highest in the file plus one | The two queued faults at their source | Property: any order of clock jumps and cuts, everything written is read back |
| 3 | **A file per writer, steps, `seen`, ids from the writer** | One person on two computers, same names, the shared system file, branch merges, order by clock, id clashes | Two folders exchanging files in random order and in part: same state at the end, and "not whole" exactly while something is missing. Real git: branches, merge, no conflict. The released 0.1 CLI on a paper 0.2 wrote |
| 4 | **The storage record, written and compared, not yet used.** Stock-taking; `history check` | Nothing yet: it proves the record | The fix's sweep, plan both ways, no difference on healthy papers |
| 5 | **Cleanup goes by the storage record** (`whatKeeps`) | Every "a record was missing, behind or late" case at once | The fix's sweep (10,303 single and 9,000 double cases there) with older copies of every record and folders that arrived in part added: 0 lost |
| 6 | **The day's record, the current-PDF record and open PDFs become copies**; open PDFs judged by program, not time | Older copies of those records; clocks between computers | Sweep; a second computer with a clock two hours off |
| 7 | **Settings: nothing fills them in; keep rules as entries; unreadable means careful** | Lost or older keep rules; agents deciding when the setting cannot be read | Each way to lose the file, through the CLI and the Settings page |
| 8 | **Sessions to the storage record; staged figures and pictures in comments stored by content** | A path of this computer in the shared history; a suggestion with a figure that a co-author cannot accept | Replays with two folders |
| 9 | **Stop the copies** (build entries in the history, the day's and current-PDF records), on the owner's word, per paper, with the command that writes them out again | Fewer places | The undo, both ways, on fixture copies |

### 11. Considered and rejected

- **One SQLite file.** It cannot be merged by git, shows nothing in a diff, and is the known way to lose data in a synced folder, where two computers write one file. It needs native code in VS Code and the app. The architecture document rejected it for these reasons and they still hold. It could be a cache later, worked out from the entries.
- **Keeping everything as it is and adding checks.** This is the fix in progress, and it is needed now. But every new reader must then learn every way each of about 30 records can mislead, and the notes it keeps are one more record that can be behind. Two review rounds each found new cases. Its checks and its sweep are kept, as the proof of this design.
- **A store per co-author, merged on reading.** This is today's "per-user" history, and the design keeps its idea. What fails is "per person": one person has two computers, two people share a name, and the system has no person. And merging by clock.
- **One part only, everything in the shared history.** Git moves it and not the stored files (cause 1), and saves would make it grow (decision Q18).
- **Rewriting old histories into the new shape.** Against the rule, and not needed: old files can be read as they are.
- **A git merge rule for history files** (`.gitattributes`, keep both sides' lines). Not needed once a file has one writer, and it means writing into the person's repository settings.
- **A library that merges edits from several people** (Automerge, Yjs). Far more than needed: entries are only ever added, and one number orders them.
- **Summing up or trimming a long history.** Reading is fast enough (26 ms for 5,014 entries), and anything that rewrites a history brings back cause 5.

### 12. What I am unsure of

- **No real sync service was used.** How Drive, iCloud or Dropbox name second copies, and in what order parts arrive, is from the code, the reviews and known failure D3. Steps 3 and 5 should be tried on a real synced folder with two computers.
- **Git merges of the new files** are clean by construction; not yet run.
- **A folder put back from a backup onto the same path** continues its old file from the older end. If newer entries of that file exist elsewhere (a co-author, a git remote), the file then has two continuations. The reader shows both, since entries are known by content; git asks the person to keep both sides. I found no way to notice this at the moment of writing.
- **Old papers with two branches** that both wrote to `events.jsonl` can still conflict in git, as today. The new reader shows both sides, and two things with one id are told apart by which side an entry follows; this needs care in step 1.
- **Speed of the new reader** is not measured.
- **How often the day's version changes** in real use decides the size of the storage record and of the holding folder. Measure in step 4 on a real paper.
- **A PDF's folder is still named by a day** (`build/archive/<local day>/`), which is a clock. It only names a folder, and the entry holds the path, so I left it.

---

## Appendix A: every record

"Truth" means nothing else holds it. "Copy" means it can be worked out again. Behaviour is that of `main` unless "fix" says otherwise (the cleanup fix in progress).

### A.1 Shared with co-authors (git tracks it by default; a synced folder shares it)

| Record | Where, and its form | Written by, when | Read by | Truth or copy |
|---|---|---|---|---|
| History, one file | `palimtex/history/events.jsonl`. One JSON entry a line: `seq`, `eventId` (`EVT-000004`), `type`, `at`, `actor`, `payload`, `prevHash`, `hash`. 44 entry types | `transact` in core, for the CLI, VS Code, the app and agents, under `state/events.lock`. Appended and synced to disk. The CLI's `init` makes papers this way | `readEvents`, then `projectState`: throughout core, the CLI's `status`, the extension's `EventLogTailer` | Truth |
| History, a file per person | `palimtex/history/users/<kind>-<name>.jsonl`: `human-ann.jsonl`, `agent-claude.jsonl`, `system-palimtex-render.jsonl`, `system-palimtex-vscode.jsonl`, `system-palimtex-checkpoints.jsonl`, `human-cli.jsonl`. Same entries plus `streamId`; ids carry the name (`C-ann-001`, `EVT-human-ann-000001`) | The same, under two locks. VS Code and the app make new papers this way | The same; every `.jsonl` in the folder is read, merged by `at`, and of two entries with one `eventId` the first is kept | Truth |
| The readable copy | `history/users/<kind>-<name>.diff.md`: a heading and the words of each entry | `transact`, appended after each entry of that file, not synced to disk | People, in git. No code | Copy |
| Ids | Inside entries: `R001`, `C001`, `REV-001`, `BATCH-001`, `ANC-0001`, `SES-001`, `BLD-000001`, `CKP-001`, `SEND-001`; per person `C-ann-001` | `nextId`: one more than the highest number among the entries read, over all files | Everything | Worked out from what was read |
| Builds, pins, removals | Entries in the history: `pdf.build_reserved`, `_published` (the whole build record, 2,939 bytes on the fixture), `_publication_aborted`, `_pin_changed`, `_artifacts_removed`, `_restored`, `_protection_released`, `pdf.artifacts_relocated` | `publishPdfBuild`, `cleanupPdfArchive`, `setPdfBuildPinned`, as actor `system: palimtex-render` or the person | Cleanup, History, PDF View, checkpoints, versions list | Truth, about files that are not shared |
| Checkpoints | Entries: `checkpoint.created` (names a version and a build per document), `renamed`, `kept`, `deleted`, `pdf_recorded` | `snapshots/checkpoints.ts`; people only for rename, keep, delete | Cleanup, versions list, History | Truth |
| Sessions | Entries: `session.started` (with `stagingRelDir`, and `stagingAbsDir` when staging is in the system temp folder), `captured`, `discarded` | `sessions/index.ts` | `session status`, capture | Truth, about a folder that is not shared |
| Requests to an agent | Entries: `agent.requested`, `request_taken_back`, `request_answered`, `check_answered` | `revisions/requests.ts`; Send to Agent records first, then starts the agent | The sidebar, the built-in agent, `requests list` | Truth |
| Settings | `palimtex/config.json`, replaced whole: documents, render folder, engine, history mode, git policy, compile mode, the paper's id, keep rules (`retention`), checkpoint rules, search and context limits, review rules (`delegatedDecisions`), submission profiles, the tidy answer | `initProject`; `ensureProjectIdentity` on almost any command (fills defaults, and a date into `retention.dailyCanonicalBefore`); the Settings page; `roots set`, `checkpoint configure`, `pdf archive configure` | Everything | Truth |
| Notes for agents | `palimtex/agent/memory.json` (up to 100 notes), `instructions.md` | `project/agent-notes.ts`, under `state/agent-notes.lock`, written whole | The built-in agent, the skill | Truth |
| Git rules | `palimtex/.gitignore`: `staging/`, `state/`, `build/`, `snapshots/` | `initProject`, once, never updated | git | Truth |
| The current PDFs | `rendered_pdfs/<doc>.pdf`, `_proposed.pdf`, `_redline.pdf` | Each render; removed when no suggestion is pending | People; PDF View | Copy of the newest build |
| Notes inside a PDF | Standard annotations in a PDF PalimTeX does not build | `pdf/native-notes.ts` | PDF View, `pdf notes` | Truth, in the PDF itself |
| Submission copies | `submission/<profile>-<date>/` | `palimtex export` | People | Copy |
| Planned: pictures in comments | `palimtex/attachments/` | 0.2 | Cards, agents | Truth |
| Planned: reference PDFs | `bib_pdfs/`, with its own `.gitignore` | The person | Agents | The person's files |

### A.2 In the paper's folder, not in git (every computer of a synced folder has it)

| Record | Where, and its form | Written by, when | Read by | Truth or copy |
|---|---|---|---|---|
| Stored files | `snapshots/blobs/<sha256>[.gz]`, written once | `storeBlob`, under `state/snapshots.lock` | Rebuilding and restoring a version; cleanup | Truth (content) |
| A version's list of files | `snapshots/SRC-<hash>/manifest.json`, written once: each file's path, hash and size | `captureSourceSnapshot`: files first, then the list | Versions, rebuilds, cleanup | Truth (content) |
| The day's record | `snapshots/daily/<document>/<day>.json`: `snapshotId`, `savedAt`. The only file here that is replaced, up to once a minute. No entry is written (decision Q18) | `recordDailyTextVersion`: on save in VS Code and the app, on `status` and `render` in the CLI | Versions list, cleanup, the automatic checkpoint ("days away") | Truth: nothing else says which version is a day's |
| A stored PDF | `build/archive/<local day>/<build>/manuscript.pdf`, `.synctex.gz`, `manifest.json` (the build record again) | `publishPdfBuild`: reserve in the history, write the folder, publish in the history | PDF View, History, cleanup | PDF: truth. `manifest.json`: copy of the entry |
| Which PDF is current | `build/current/<document>/<kind>.json`, replaced | `publishPdfBuild`, and every cleanup | `readPdfBuildPointer`; cleanup takes it as a reason to keep | Copy, yet cleanup trusts it |
| Which PDF is open | `state/viewers/<id>.json`: `buildId`, `expiresAt` (60 s, renewed) | PDF View | Cleanup | Truth, for a minute |
| Journals | `build/publication-journal.json`, `build/render-move-journal.json`, `state/tx-journal.json` with `state/tx-backups/<id>/` | A publication, a folder move or tidy, an accept | Recovery at the next start | Truth while a step is under way |
| Locks | `state/events.lock`, `events-<file>.lock`, `build-publish.lock`, `snapshots.lock`, `agent-notes.lock`: `{pid, at}` | `withLockFile` | The same; one left by a program that is gone, or older than 30 s, is broken | Scratch |
| Unsaved text | `state/editor-buffers.json` | VS Code, while a file has unsaved changes | The CLI, before proposing | Scratch |
| Notes backups | `state/pdf-backups/`: one copy of a PDF from before each save of notes | `native-notes.ts` | The person, by hand | Truth (a backup) |
| Staged figures | `staging/assets/<number>-<name>`; the suggestion's entry names the path and the hash | `stageAsset` | Accepting; Proposed builds | Truth, named by a shared entry |
| Staging copies | `staging/sessions/<session>/` and `<session>.baseline.json`; in the system temp folder for a synced paper | `startSession` | `captureSession` | Truth until captured |
| Scratch | `build/work/<job>/` with `.palimtex-job.json` (`host`, `pid`, `startedAt`); `build/latest/` (a build nothing records, a failed build's log); `build/legacy/<day>/` (set aside by tidying) | Builds; tidying | Cleanup (left-behind folders, by owner program or by an hour untouched) | Scratch |
| Fix: the cleanup's notes | `state/cleanup-memory.json`: each copy of the history seen (last entries, what it keeps), versions named, days, rules last set, what people were told. `state/open-pdfs.json`. An empty `.cleanup-memory` in `snapshots/` and `build/`. The day a version was stored for, in or beside its list of files | Every `transact`; every cleanup; PDF View | Cleanup | A second truth, replaced in place |
| Planned: the holding folder | Inside `palimtex/`, not shared | Cleanup | Putting back; Empty now | Truth for 30 days |

### A.3 On this computer only

| Record | Where, and its form | Written by | Truth or copy |
|---|---|---|---|
| PDFs PalimTeX does not track | `<user folder>/PalimTeX/pdfs/<record>/record.json` (path, earlier paths, contents over time, file id, 10 earlier versions in `versions/`), `pdfs.lock`; `PALIMTEX_MACHINE_DIR` overrides | `pdf/untracked-pdfs.ts` | Truth |
| Comment drafts | VS Code's workspace storage: `palimtex.commentDrafts:<place>`, `palimtex.commentDraftsSaved`; also each webview's own state. In the app: `<app data>/workspaceStorage/<hash of the folder's path>/state.json` | `comment-drafts.ts`; the webviews | Truth until sent |
| The built-in agent's conversations | `<app data>/workspaceStorage/<hash of the folder's path>/agent/conversations/<id>.jsonl` (the last line for an id wins), `waiting.json`, `allowed-runs.json` | `agent/conversations.ts`, `service.ts` | Truth. Keyed by the folder's path: a moved folder starts empty |
| The built-in agent's own | `<app data>/agent/`: `accounts.json` (keys, encrypted by the system), `instructions.md`, `skills/`, `skills.json`, `models.json`, `device-id` | The app | Truth |
| The app's windows | `<app data>/app-state.json` (papers opened, window places), `settings.json`, `global-state.json`; the page's local storage (layout, last view, recent commands) | The app | Truth, of no weight |
| VS Code's and the app's PalimTeX settings | `palimtex.*`: author name, history mode for new papers, and keep rules which, when set, are copied into the paper's `config.json` before each render and cleanup there (`syncArchiveSettings`) | The person | Truth, and it writes over a shared one |
| In memory only | The last 1,000 request ids a view sent; the entries the tailer has seen (by `eventId`); file hashes | The hosts | Scratch |
| Scratch outside the folder | `<system temp>/palimtex-build/<hash>/<job>`, `<system temp>/palimtex-sessions/<hash>/<session>` for synced papers | Builds, sessions | Scratch; a session's copy is truth until captured |
| Planned: which reference has a PDF | This computer's user folder | 0.2 | Copy (looked up again) |

### A.4 What a reader concludes when a record misleads

On `main`, unless "fix" is named. "Cleanup deletes" means a stored version or PDF that was being kept.

| Record | Not there | Cannot be read, or cut short | An older copy | Arrives after what it names | Faults found from it |
|---|---|---|---|---|---|
| History, one file | Read as empty. Views show nothing. Cleanup deletes every version of a build or checkpoint | No permission: the command fails. Last line half there: ignored, and only `status` and `verify` look at the flag; **the next write joins it and nothing can be read any more** (replayed). A bad line in the middle: nothing can be read | Trusted. Cleanup deletes what the missing part names (331 of 424 cases in review 1's sweep). New entries reuse numbers and ids | A stored version with no entry yet is deleted by the next cleanup | Cleanup deleting kept versions; a history cut short broken by the next write; a merged history trusted though `status` calls it broken; a second copy `events (1).jsonl` never read |
| History, a file per person | That person's comments, pins and checkpoints do not exist. Cleanup deletes what they kept (21 of 58) | As above, for the whole history | As above. **An earlier entry with a later time makes the next ones reuse its number; they are left out when reading** (replayed: 4 written, 2 read) | A reply or decision sorted before its comment or suggestion is dropped by the reducer (replayed: 1 written, 0 shown) | Comments vanish from view; a co-author's checkpoint deleted before their file arrived; two computers writing `system-palimtex-render.jsonl` (git conflict, or a second copy of which one entry per number is read) |
| The readable copy | Nothing. The fix reads its presence as a sign that the person's file is missing | Nothing | Nothing | Nothing | None |
| Ids | — | — | A history that is behind gives out an id again; the second `comment.created` takes the first one's place in the state | — | Hidden comments; "Archive already exists for reserved build" after a branch switch, and that render's PDF is not stored |
| Settings | Made anew with defaults by the next command. The default rules then decide a cleanup ("keep 50" became "keep 10": 4 of 14 PDFs removed). **`delegatedDecisions` reads as allowed** | Most commands fail. `resolveHistoryMode` and `reviewSettings` do not: they fall back to what is on disk, and to "allowed" | Cannot be told from a person's change. "Keep 2" for "keep 50": 12 of 14 PDFs removed after a render | — | Lost and older keep rules; a healthy paper told its rules were lost (fix round 1); agents allowed to decide when the setting cannot be read (read in the code) |
| A version's list of files | The version cannot be opened. Cleanup deletes the files only it names, after an hour | The same | Written once, so there is none | Its files arrive first and are deleted after an hour if no list names them yet | The fault that started the cleanup fix |
| Stored files | The version cannot be opened; the same content stored again repairs it | Checked by hash when read | Written once | — | None by themselves |
| The day's record | The day's version is unnamed: cleanup deletes it at once | The same | Names the morning's version; cleanup deletes the evening's (7 of 12 with the fix's notes, 16 of 23 without) | The version arrives first and is deleted | The largest group in both reviews' sweeps |
| A stored PDF and its `manifest.json` | History says kept, the file is gone: shown as missing | A PDF or label that fails its hash check is shown as damaged | — | A folder with no entry: left alone, and to the fix a sign that the history is behind | The branch switch |
| Which PDF is current | The newest by the history is taken | Skipped | An older PDF is kept as "current", and where the newest one's file was gone, the one this record named was deleted; cleanup then wrote over the record | — | Named in the fix's table |
| Which PDF is open | The viewer is taken as closed | Skipped: the PDF on screen could be deleted | An expired copy: the open PDF is deleted. Judged by the clock of whichever computer cleans up | — | Open-PDF folder missing or emptied: 9 cases in review 1 |
| Locks | No lock | Broken when older than 30 s | — | — | Between computers they do not hold: another computer's lock looks like a dead program's (read in the code) |
| Staged figures, staging copies | The suggestion cannot be accepted; the session cannot be captured | The same | — | A co-author gets the suggestion through git and never the figure | Read in the code, not reported |
| Fix: the cleanup's notes | Marks show there was one: everything is kept for a day, then what is there is the start. No marks: a paper from 0.1, the first cleanup removes no version | Not written over | Knows less, keeps more | — | A second copy made by a sync client is taken in; made in two steps, so another program can read it empty (review 2, read not run) |
| Conversations, drafts | Start empty | A bad line is skipped | — | Names a request the paper no longer has: shown by number | None reported |

## Appendix B: where the documents and the code disagree

| Document | It says | The code |
|---|---|---|
| `docs/architecture/system-design.md` 7.1 | History is kept per person "by default" | `initProject` and the CLI's `init` default to one file. Only VS Code and the app ask for per person |
| The same, 7.2 | The lock keeps writers apart; entries have "sequence numbers and CRC/hash chaining" | The lock holds on one computer only. The chain is checked only by `status` and `verify`; no reader refuses or reports a broken one |
| The same, the folder list; `project/layout.ts` | `state/` holds "locks, journals, backups"; `config.json` holds "documents, render folder, retention, the tidy answer" | `state/` also holds which PDF is open, unsaved-text notes and (fix) the cleanup's notes. `config.json` also holds the paper's id, history mode, review rules, checkpoint rules, search and context limits, submission profiles |
| `packages/core/src/AGENTS.md`, rules | Every id is allocated inside `transact`, which holds the lock | True, and not enough: the number comes from the entries read, so a history that is behind gives an id out twice |
| `packages/core/src/snapshots/AGENTS.md` | A day's record is the only file replaced | True in `snapshots/`. `build/current/…json`, `config.json` and (fix) the notes are replaced too |
| `docs/plans/0.2-plan.md`, Found while building | Comments vanish "when the clock is behind the last entry of a person's history" | Wider: any earlier entry of that file with a later time does it, such as a PDF's entry dated by its publication. And a clock difference between two people drops replies and decisions without any number being reused |
| `docs/status.md` Q21 | A checkpoint "stores nothing of its own" | True; it follows that a checkpoint in a co-author's history names a version and a PDF that git never brought |

## Appendix C: what was run

All in a new folder under `$TMPDIR`, on copies of `tests/fixtures/basic-paper`, with the CLI and core as built on `main`, and `PALIMTEX_MACHINE_DIR` set to a folder there. One command at a time; one render. The folder was removed afterwards.

| Run | Result |
|---|---|
| `init`, a comment, `render`, `checkpoint add`, `session start`; then every file under `palimtex/` listed and read | The shapes in Appendix A. One build recorded three times; the day's record and the version's list as described; `state/` empty between commands |
| `init --history-mode per-user`, a comment by "Ann" and one by "Ben K" | `users/human-ann.jsonl`, `human-ben-k.jsonl`, `human-cli.jsonl`, each with a `.diff.md`; ids `C-ann-001` and `C-benk-002` (the count is shared, the name is not) |
| Core's `transact`, per person: one entry dated an hour ahead, then three with this clock | In the file: numbers 1, 2, 3, 3, 3. Read back: 2 of the 4 new entries. `verifyChain` false |
| A comment dated an hour ahead by one person, a reply by another with this clock | 1 reply written, 0 shown |
| `events.jsonl` cut by 40 bytes, then one more write | Before the write: 5 entries read, `truncatedTail` true. The write succeeds. After it: `CORRUPT_EVENT_LOG`, nothing can be read |

Not run: anything with real git or a real sync service; the Electron app; VS Code; any test suite. The sweep numbers quoted are the reviewers' and the implementer's, from `.worktrees/0.2/reports/T1b-cleanup-keeps-versions*.md`.

## Appendix D: the change by folder

Line counts are estimates, not measured.

| Folder | What changes | Size |
|---|---|---|
| `core/src/events/` | `read.ts` (the reader and wholeness; takes in `whole.ts` of the fix), `writer.ts` (own file, the note, step and `seen`), order; reducers unchanged | 600 to 800 lines new |
| `core/src/revisions`, `history`, `snapshots`, `pdf`, `verify`, `project`, `submission` | Each call of `readEvents` and `projectState` becomes `readHistory` | One line each |
| `core/src/pdf/`, `core/src/snapshots/` | `store/record.ts`, `store/keeps.ts` replace the deciding half of `archive.ts` and, once proved, the fix's `events/memory.ts`, `pdf/cleanup-checks.ts` and `pdf/unused-versions.ts` (1,135 lines) | 500 to 700 new; smaller in the end |
| `core/src/sessions/`, `transactions/` | Sessions write to the storage record; staged figures by content | Small |
| `core/src/project/` | No write on read; careful defaults | Small |
| `cli/` | `status` and `verify` say what is missing; `history check` | Small |
| `extension/src/` | `event-watcher.ts` knows entries by hash and watches both folders; Settings loses the history choice and gains the notices | Small to medium |
| `app/src/` | New papers no longer choose a history mode | A few lines |
