---
name: extension/src/sidebar
description: The review sidebar's snapshot, protocol and browser code, and the Review Threads page that reuses it; look here for anything listed or clicked in the sidebar, a comment's thread, Send to Agent's list, or the threads page.
depends: @palimtex/core (snapshot building, host side), @palimtex/webview-doc (snippet editor, comment box helpers, browser side), KaTeX's CSS
---

## Owns / does not own

Owns what the review sidebar shows and sends: the snapshot built from core state, the message types, the webview's tabs, cards, threads and Send to Agent's list, and the Review Threads page (the same bundle with `data-mode="threads"`).
Does not own the host that runs the actions and opens the page (`../sidebar-provider.ts`), how the agent is started (`../agent-launch.ts`), review state, threads and requests themselves (packages/core: `buildCommentThreads`, `unsentAgentItems`, `requestAgent`).

## What is where

- `css.d.ts`: module declaration so webview code can import CSS files; `styles.css`: sidebar styles, the thread, Send to Agent's list and the Review Threads page too
- `model.ts`: builds the sidebar snapshot from core state: where each card is from (core's `describeAnchorLocation`), which documents list it (core's `selectCommentsForPdf`), From another PDF, highlights, to-do counts, a reader-mode PDF's notes, how well each comment is anchored and the passages an undecided one matches (core's `listCommentAnchorCandidates`, D27), suggestions' documents (core's `documentReadsFile`), group, conflict reasons and editable text (Document View's `buildRevisionCards`); settled suggestions, accepted too, for the Resolved group (D10), each saying who decided (an agent on a person's behalf too, D24); ones already in the file with why (D25); duplicate and related comments not conflict reasons (D13, D28); where clicking a card goes, by the view in front (D30); from the update's state and files read through the kept reader (D8); each comment's thread and what no agent has had, from the event log read once (D31, D35); each document's files in reading order only when asked (the Review Threads page); the items by section only when asked (the calm list, D58) (`buildSidebarSnapshot`, `commentLocateTarget`, `FrontView`)
- `threads.ts`: core's thread entries as a card shows them (who, what happened, the words, a suggestion's change; one entry per request; Accept and Reject on a pending suggestion's entry; Resolve on the last accepted or already-applied one while the comment is addressed and no newer suggestion is pending, D35), whether a comment has gone to an agent, Send to Agent's items with their documents, each finished request's note as the agent's change summary, newest first, its threads saying only "answered … (summary at the top)" (D52), and whether the agent's last word waits for the person (`agentSaidOn`; `approvalWords`, what Approve records; D71) (`sidebarThread`, `sendStateOf`, `sidebarUnsentItems`, `sidebarChangeSummaries`)
- `protocol.ts`: sidebar snapshot item and message types (`SidebarSnapshot`, `SidebarThreadEntry`, `SidebarUnsentItem`, `SidebarChangeSummary`, `SidebarCardRef`, `SidebarHostToWebviewMessage`, `SidebarWebviewToHostMessage`, `SidebarPdfNoteMessage`)
- `webview.ts`: browser code for the sidebar tabs: open items (first the agent's change summaries, D52; filters incl. To-dos, From another PDF, Highlights and a document, which covers suggestions too; anchor badges, an undecided comment's passages with Choose (D27), to-do checkboxes, reply and edit boxes, Resolve/Delete/Accept/Reject all, Make To-do, click to locate, a pin's card revealed, the reader-mode PDF's notes group, suggestion cards with conflict reasons, Accept/Reject group and an Edit box on Document View's snippet editor; a card already in the file with one Close button, D25; Approve, Instruct… and Send again after an agent's answer, D71; last, the folded Resolved group of resolved comments and settled suggestions saying who decided, D10, D24; duplicate and related comments named apart from conflicts in the alert, D13, D28), verify, history: rounds and search; each card's thread folded to its newest entry, Send to Agent on a card and Send to Agent… and Threads on the toolbar (D31, D35; the list kept open when the person cancels, D45); in page mode the Review Threads page; where the host's stylesheet asks for the calm look (webview-doc's `hasCalmLook`), the same actions, boxes and lists drawn as the calm list (D58) (`mountSidebarWebview`)
- `calm-list.ts`: what the desktop app's calm list shows (D58), no DOM: open items in three parts, next to send (newest first), waiting for the person and with the agent (D88), in reading order, a suggestion on the comment it answers, the filter row's choices that list something, and the one line about what is not as usual (`calmParts`, `turnOf`, `calmFilters`, `calmNotice`, `calmThread`; places and events in plain words, D91: `placeWords`, `whatHappened`; a send told by the title of what it took and the passage on top of its messages, D92: `calmThread`, `quoteWords`)
- `calm-view.ts`: draws its cards, their More and a menu, Accept and resolve with the other ways behind its arrow (D86), a suggested picture beside the present one (D81); a card's actions as data both looks use (`CardAction`, `drawCalmComment`, `drawCalmRevision`, `openMenu`)
- `summary-view.ts`: draws the agent's change summaries first in the list and on the Review Threads page, read-only (no pin, reply, edit or resolve): the newest open until folded, earlier ones behind "N earlier summaries" (D52); in the calm list its first lines until opened (D58) (`renderChangeSummaries`, `SummaryFolds`)
- `thread-view.ts`: draws a thread: the newest entry with "N earlier", or all; who (agent badge), what, when, the words, a suggestion's change struck and inserted, its Accept, Reject or Resolve; in the calm list an arrow for whose words they are, and You (D89) (`renderThread`, `fromArrow`, `nameFor`, `messageTitle`, `timeOf`, `entryTime`)
- `send-panel.ts`: Send to Agent's list: the whole project or one document (the one in front first), each new comment and each reply under its comment, ticked, a note box kept through redraws, Send and Cancel (`renderSendPanel`, `sendItemsInScope`, `chosenSendItems`, `sendItemKey`)
- `threads-page.ts`: the Review Threads page's filters (round, status, author, sent) and grouping by document and file in reading order (`groupThreads`, `matchesThreadFilters`, `threadFilterChoices`, `threadComments`)

## Depends on / used by

`model.ts`, `threads.ts` and `protocol.ts` run in the host (imported by `../sidebar-provider.ts`); `webview.ts` and the files it imports are bundled for the browser as webview-sidebar.js. Tests: ../../test/sidebar.test.ts, calm-list.test.ts, review-loop.test.ts, known-failures.test.ts; browser scenarios in scripts/webview-scenarios/pages/sidebar*.html.

## Build and test

`npm run build` bundles the webview; `npx vitest run packages/extension/test/sidebar.test.ts packages/extension/test/review-loop.test.ts`; `npm run test:webview -- sidebar` for the browser scenarios.

## Rules when changing here

- The webview and host talk only through `protocol.ts`; a new action is a new message type handled in `../sidebar-provider.ts`, for the sidebar and the page alike.
- A card's action is added once, in `commentActions` or `revisionActions`, for both looks; VS Code and the Review Threads page keep theirs.
- Controls carry `data-action` names (an action's `name`), which the desktop app's stylesheet (packages/app/src/webview/theme.css) uses; a renamed or new control is checked by packages/app/test/paper.test.ts.
- Threads and what is unsent come from core; nothing here stores them or writes events.
- Reading every document's files costs a pass over the project on each update: keep it behind `readingOrder` (only while the page is open).
