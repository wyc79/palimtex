# Review loop: comment threads, Send to agent, one view of all threads

Design for the 2026-12-08 requests 2–4 and problem e ([KF D31, D35](../known-failures.md)). Confirmed with the owner on 2026-12-08:

| Question | Decision |
|---|---|
| How Send to Agent reaches the agent | Record the request in the event log, then start Claude Code in a VS Code terminal with a prompt naming it (section 2) |
| What the file-level Send gathers | The whole project by default; a dropdown narrows it to the document in front. A document's PDF View, its Document View and the text editor on any of its files are the same document, so they gather the same items. |
| Where all threads are read | A page in the editor area (section 3) |
| How much of a thread a sidebar card shows | The newest entry, the earlier ones folded |

## What a person and an agent need

- A person should see what happened to each comment where the comment is: what the agent said, what it proposed (explanation and change), and who decided it.
- A person should hand work to the agent from VS Code, in one go for a whole file: new comments and replies such as "agreed, go ahead" or "no, keep the original".
- An agent should get that hand-off as one request, with each item's thread, and answer in each item's own thread.
- The agent rules stay: agents never accept or reject on their own, and never resolve or reopen comments.

## 1. A thread on each comment (request 2, problem e)

**Data: built from the event log, nothing new stored.** Core's new `commentThread(projectRoot, commentId)` lists, in time order:

| Entry | From event | Shows |
|---|---|---|
| Comment | `comment.created` | author, words it is on, body |
| Reply | `comment.replied` | person or agent, body |
| Edited | `comment.edited` | the new body |
| Proposed | `revision.proposed` with the comment in `commentIds` | "Claude proposed REV-016 in BATCH-003: <explanation>", the change (removed and inserted text per op), its status now |
| Decided | `revision.accepted`, `rejected`, `closed` | by whom (on whose behalf, quoted, D24), reason |
| Status | `comment.status_changed`, `comment.reopened`, `comment.superseded` | resolved, verified, reopened, superseded, by whom |
| Sent | `agent.requested` (section 2) | "Sent to agent in SEND-002 at 14:05" on each item sent |
| Answered | `agent.request_answered` (section 2) | "Claude answered SEND-002", with its note |

**Review sidebar.** A comment card shows its thread under the comment. It is folded to the newest entry ("3 earlier") and opens with a click. A Proposed entry shows the explanation and the change (deleted text struck through, inserted text marked), with Accept and Reject as on suggestion cards. When a linked suggestion has been accepted and the comment is still `addressed`, that entry has **Resolve** (problem e; the status rule stays as it is). The reply box sits at the end of the thread.

**CLI for agents.** `palimtex comments thread <id>` gives the same entries as JSON. `comments list --brief` also lists `linkedRevisions` (id and status) per comment (problem b).

## 2. Send to agent (request 3)

**Data: one new event.** `agent.requested`, with an ID `SEND-001` allocated in `transact` like the others. Its payload:

- `items`: `{ commentId }` for a new comment, or `{ commentId, replyId }` for a new reply.
- `note`: the person's optional message to the agent.
- The document it was sent from.

`agent.request_answered` (agent: `SEND-001`, note) closes it. An item is **unsent** when a person wrote it (actor kind human) on an open comment (not a highlight), no `agent.requested` lists it, and no agent has replied or proposed on that comment since (Q77: work an agent did before Send to Agent existed, or straight from the CLI, is not sent again). Each sent item's thread says when it was sent, so the next send picks up only what is new, and the person sees what the agent has and has not received.

**UI.**

- **Send to Agent…** for a file: a button on the review sidebar's toolbar, on PDF View's and Document View's toolbars, and the command `PalimTeX: Send to Agent…`. It gathers the unsent items of the whole project; a dropdown narrows them to the document in front (main text or supplement, made on its PDF or its source alike). They are shown as a short list in the sidebar (each new comment, and each reply under the comment it answers), every item ticked, with an optional note box. Untick to leave an item out; **Send** sends the rest.
- **Send to Agent** on one card sends that comment's unsent items, or the comment itself when nothing in it is unsent.

**How the agent is reached: the event log as the queue, then start the agent.** Send records `agent.requested`, then:

- `palimtex.agentLaunch: terminal` (default) opens a VS Code terminal named "PalimTeX agent" in the project folder and runs `palimtex.agentCommand` (default `claude`) with one prompt. For example: `Use the palimtex-review skill to answer PalimTeX request SEND-002 (palimtex requests show SEND-002).` An agent terminal that is already open gets the prompt typed into it instead of a second one.
- `clipboard` copies that prompt for an agent running elsewhere. `none` only records the request.
- An agent can also find requests itself: `palimtex requests list --open`.

**Agent side (CLI and skill).**

- `palimtex requests show SEND-002`: the request as one batch. Each item gives its comment, where it is (file and line, quote), its whole thread so far, and which entry is the new one.
- Answers go in each item's own thread: `comments reply <C-id>` for words, and `revisions propose` with `commentIds` for changes.
- `palimtex requests done SEND-002 --note "…"` says it has finished.
- The palimtex-review skill gets a "Requests from the person" step that does this. Its rules stay: never accept, reject, resolve or reopen.

This settles problem a. "Agree with the two proposed changes" is now a reply on each thread it answers, recorded in PalimTeX, and the request carries it to the agent with that thread.

## 3. One place to read all threads (request 4)

**PalimTeX: Review Threads**, a page in the editor area (wide enough for a conversation), opened by the command and by a button on the sidebar's toolbar.

- It lists every comment thread of the project in full, grouped by document and file in reading order.
- Filters: round, comment status, author (each person and agent by name), and sent (unsent, sent and waiting, answered).
- The same actions as the sidebar (Reply, Accept, Reject, Resolve), through the same host handlers.
- Clicking a comment shows it in the view in front (KF D30).

## Tests

- Core: `commentThread` from recorded events, with property tests that every listed event appears once and entries stay in time order.
- `agent.requested` and its unsent rule (new comments and replies only, IDs under the lock).
- CLI: `requests list/show/done`, `comments thread`, `--brief` linked revisions.
- Extension, with the fake host: the thread on cards, Resolve after accept, Send to Agent's list (untick, note, send, marks), the launch settings (terminal, clipboard, none), the Review Threads page and its filters.
- Browser scenarios for the sidebar thread and the threads page. Real VS Code: Send to Agent opens the terminal with the prompt; the person's reply then the agent's answer show in the thread.
- Known failures: D31 (the hand-off recorded on its thread) and D35 (Resolve on the accepted entry), with variants.

## As built

Built as designed, with these choices made while building (recorded as Q77–Q80 in [status](../status.md)):

- **Send to Agent… on PDF View and Document View** is a button on VS Code's title bar of those editors (and of the Render PDF panel), not inside their webviews' own toolbars. It runs the same command as the palette and the sidebar's title bar. The sidebar's toolbar also has **Send to Agent…** and **Threads**.
- **Resolve on the accepted entry** is not offered while a newer suggestion on the same comment is still pending (core keeps such a comment addressed), and an entry closed as already in the text (D25) offers it too (Q78).
- **The agent terminal** is reused only while it is open; a closed one is replaced. PalimTeX cannot tell whether the agent in an open terminal has exited, in which case the prompt is typed into its shell (Q79).
- **Review Threads** shows the project the sidebar shows. Files are listed in the order their document reads them (core's `buildTexGraph`), worked out only while the page is open (Q80). Its filters also include the document.
