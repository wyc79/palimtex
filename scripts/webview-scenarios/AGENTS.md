---
name: webview-scenarios
description: Headless Chrome scenarios that replay known failures against the bundled Document View, PDF View and Settings page webviews; look here before adding a browser-level test for a webview.
depends: the built bundles in the extension's dist folder (from npm run build), Node built-ins and pdf-lib (runner only); no source imports
---

## Owns / does not own

Owns the browser scenario runner, the shared page helpers, and one HTML page per view or failure group.
Does not own the webview code (packages/webview-doc, packages/webview-pdf, the Settings page in packages/extension/src), unit tests (each package's test folder) or the known-failure list (docs/known-failures.md).

## What is where

- `run.mjs`: runner for `npm run test:webview`; finds Chrome, generates a two-page PDF with invented text (served as scenario.pdf) a later build of it with a line added above page 1's text (moved.pdf) and a two-column page with line numbers in both margins (served as lineno.pdf), serves pages, kit and bundles on localhost, drives each page over the DevTools protocol, prints pass/fail per scenario; optional page-name filter
- `scenario-kit.js`: helpers loaded by every page; fakes `acquireVsCodeApi` to record posted messages and keep the view's saved state in `window.__vscodeState` (a page can set it first, as after a reload), and defines `scenario`, `finish`, `wait`, `posted`, `clearPosted`, `button`, `check`
- `pages/document-view.html`: Document View; #3 v1–v3 (LaTeX tie shows as a space, viewing makes no edits), D6 v1 (no cards list: the text takes the whole view), #14 and D6 v2 (a highlight or suggestion clicked asks the sidebar for its card), D6 v4 (outlined when its sidebar card is clicked), D6 v9 (a pending citation's Raw LaTeX asks for its Edit box), D10 v4–v5 (a resolved comment and settled suggestions not drawn; their sidebar cards outline where they were for a moment)
- `pages/document-view-sync.html`: Document View Suggesting with a fake host that answers late, out of order or after more typing; D9 original, v1–v6 (one typed word stored once, no U+00A0 in what is sent)
- `pages/document-view-todos.html`: Document View to-dos; todos v1–v4, v7 (the comment box's To-do switch and types, Add To-do from VS Code's menu, Custom…, the margin marker), D14 (the switch's label on one line), D8 v11 (the comment box says Saving… and sends once until the host answers)
- `pages/document-view-drafts.html`: Document View comment box drafts; D21 v14–v20 (Close and Escape ask before throwing typed text away, Keep as draft marks the words with a pin, a new selection or a click in the text keeps the draft, saving clears it, back after a reload, following its words through edits), v26 (the draft sent marked with its save, forgotten once the host has recorded it), D20 v9 (undo and redo keys in the box on each platform, not the document's, not passed to VS Code)
- `pages/document-view-figures.html`: Document View figure cards; #1 v1–v3 (commenting on a figure), P1 v1–v2 (pending image replacement side by side), P2 v1 (pending figure insertion shown as a card)
- `pages/pdf-view.html`: PDF View; P12 v1–v7 (box comments over figures, right-click targets, after zoom), #2 (Find…), #10 v1 (Dictate), #12 v1–v4 (zoom), #13 v4 (a double-clicked box asks the sidebar to edit it), #14 v1–v2 (a sidebar card pulses its box; a box click asks the sidebar for its card), D5 v1–v2 (no lists beside the pages; pin hover preview), D10 v6 (a resolved comment's card outlines its place for a moment, no pin)
- `pages/pdf-view-drafts.html`: PDF View comment box drafts; D21 original, v6–v13 (text kept after a click back on the page, Escape and Cancel ask first, a Draft pin per kept draft, the same words selected again bring it back, placed again in a new build (moved.pdf), saving clears it, back after a reload, the host's drafts per PDF), v25 (the draft sent marked with its save, forgotten once the host has recorded it), D20 v7 (undo and redo keys on each platform), v10 (copy right after selecting words), D17 v8 (a failed build's banner leaves the open box and the draft pins)
- `pages/pdf-view-precision.html`: PDF View; #4 v1–v3 (Cmd/Ctrl+click and right-click locate), #5 (mid-line selection), #6 (only the commented words highlighted), P4 v1–v4 (scroll position across reloads)
- `pages/pdf-view-lineno.html`: PDF View on the generated lineno.pdf; D11 original, v1–v4 (the highlight and its start and end handles at the selected words, not at a line number on the left or right or the row's edge; single- and multi-line, from mid-line, to the last word)
- `pages/pdf-view-documents.html`: PDF View on one document's PDF; D2 v1, v4 (comments from another PDF never drawn, nothing listed beside the pages, pins redrawn on a state update without a reload)
- `pages/pdf-view-builds.html`: PDF View builds; KF-D17 v1–v7 (a failed build's banner: which build, engine, error at its file and line, the PDF still shown and marked, kept through state updates, Retry with XeLaTeX and Open log asked of the host, cleared by a good build, Dismiss)
- `pages/pdf-view-changes.html`: PDF View on the marked Proposed PDF; KF-D22 v1, v3, v1b, v8, v8b, v8c, v9 (a replacement marked as new text and a deletion in the margin, the deleted text on hover, a mark's card with its REV id, change and the comment it answers and no list beside the pages, Accept and Reject on the card for that suggestion only, a card going with its mark, Original, Proposed and Redline keeping the page)
- `pages/pdf-view-todos.html`: PDF View to-dos; todos v1–v7 (right-click Add To-do ▸ and PalimTeX Settings…, the switch, to-do pins, Make To-do on a tagged pin, Add To-do from VS Code's menu, reader mode), add checkpoint v1–v2 (right-click Add Checkpoint… asks the host; none in reader mode), D8 v12 (the comment box says Saving… and sends once until the host answers)
- `pages/pdf-reader-mode.html`: PDF View reader mode for an untracked PDF; #11 v1–v2 (the PDF's own notes as pins that ask the sidebar for their cards, no mode buttons or locate items)
- `pages/sidebar.html`: the review sidebar; sidebar v1–v6 (where each card is from, click to locate, From another PDF, the To-dos filter and checkboxes, Make To-do, Show To-dos)
- `pages/sidebar-drafts.html`: the sidebar's reply and edit boxes; D21 v21–v22 (Escape and Cancel ask before throwing typed text away, Keep as draft, an edit asks only when changed, back after a reload, drafts per project), v27 (a reply sent takes its draft with it), D20 v8 (undo and redo keys)
- `pages/sidebar-docview.html`: the sidebar as Document View's one list; D6 v5–v9 (a suggestion's conflict reasons, Accept/Reject group, card click to Document View, the Edit box with a rich editor and Raw LaTeX, kept through updates, opened from Document View); moved from Document View's rail: #14 (a far card revealed), #15 (bulk buttons for its document), todos v5–v6 (checkboxes, Make To-do)
- `pages/sidebar-single-list.html`: the sidebar as the single list; D5 v3–v6 (a pin's card revealed, filters switched to show it, highlights, a suggestion's Source), #13 v1–v3, v5–v6 and #10 v2 (edit, reply, Dictate), #15 (bulk buttons), D2 v2–v3, v5 (document filter, From another PDF), #11 v3–v5 (a reader-mode PDF's notes group), D5 v7 (anchor badges), D27 v8 (an ambiguous card lists the passages its quote matches; Choose sends one once, then the badge says Anchored), D6 v10 (the document filter covers suggestions), D10 original, v1–v3 (resolved comments and settled suggestions in one folded Resolved group at the end, newest first, Reopen and Delete there, by document, click to show where it was; a revealed resolved comment unfolds it), D13 (sidebar) (the same comment saved twice named as a duplicate in the alert, not a conflict), D28 (sidebar) (an agent's follow-up named as related), D25 (sidebar) (a suggestion already in the file: its reason, Close only), D24 (sidebar) (a Resolved card saying an agent decided on the person's behalf, quoted), D8 v13 (Delete, Resolve and Start Round wait for the host's answer)
- `pages/pdf-view-history.html`: PDF View History; text versions v1–v3 (daily text versions listed newest first with Rebuild this version, the rebuild request, a rebuilt version's banner), checkpoints v1–v3 (listed with Automatic and their PDF, opened or rebuilt, Save as checkpoint on Original builds only), redline against v1–v3 (Redline against this version on a day, an Original build and a checkpoint; a Redline against a version named in History and its banner)
- `pages/settings.html`: the extension's Settings page; settings v1–v7 (role dropdown per document, saving roles, cleanup mode and keep rules, Clean Up Now offered for stored versions nothing uses (v3b), own settings with errors and results shown, Daily text versions (days) in the Text Versions section, its checkpoint list with rename, Keep and Delete, the automatic checkpoint settings), submission v1–v2 (each venue profile's requirements, a change saving the whole list, Add Profile, Export…, Remove)

## Depends on / used by

The runner uses Node built-ins and pdf-lib (installed through @palimtex/core). Pages load the built webview-doc, webview-pdf (with its worker), webview-sidebar and webview-settings bundles and CSS from the extension's dist folder, served by file name.
Used by `npm run test:webview` and cited in the tests column of docs/known-failures.md. Not part of `npm run check`.

## Build and test

Run `npm run build` first; the runner exits with an error naming any missing bundle. Then `npm run test:webview` for all pages, or `npm run test:webview -- pdf` for pages whose name contains "pdf".
Needs Chrome or Chromium; set `CHROME_PATH` when it is not in a standard place. Without Chrome the run is skipped (exit 0), which is not a pass.

## Rules when changing here

- Each page loads the kit before the bundle, registers every case with `scenario(name, fn)`, then calls `finish()`; a page that never finishes counts as a failure.
- Name each scenario with its known-failure ID and variant (for example "#13 v2: ..."), matching docs/known-failures.md, and update the scenario count there.
- Drive the view as a user would (mouse, keyboard, wheel events) and check what it shows or posts to the host (`posted(type)`).
- Invented content only: never real manuscript text, file names, paths or personal details; the PDF is generated by the runner.
- Any new HTML file in the pages folder is picked up automatically; give it a name the filter can match (view name first).
