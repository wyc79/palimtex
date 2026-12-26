---
name: app/src/workbench
description: The desktop app window's page (no framework): one paper per window, its contents on the left, one view of it at a time in the middle (Document, PDF, Source), the right panel (Review, Agent, To-dos, History, Terminal and others in tabs), source editor, webview frames, quick input, notifications, shortcuts; look here for anything drawn in the app's window outside a webview.
depends: CodeMirror 6 (state, view, collab, commands, search, language, legacy-modes stex, @lezer/highlight), xterm.js
---

## Owns / does not own

Owns the page at palimtex-app://workbench/. The extension's webviews draw Document View, PDF View, Review & History and Review Threads themselves; this page places their frames. Documents, settings and commands of the extension live in the host (../host/vscode).

## What is where

- `main.ts`: entry: connects to the host, builds every part, handles each `WorkbenchMethods` request and notification, focus context keys (the part last clicked, D133), the window title and edited dot, menus' commands, the command palette (recent first) and Go to File, right-click menus; going to a place in the view shown (`showPlace`, `showPaperView`, the extension's `palimtex.showPlace`), ⌘W (what is over the paper, else the window), the view kept per folder, the warning that TeX is missing (KF D119), the test hook `window.__palimtexWorkbench`
- `bridge.ts`: `native` (the preload's `window.palimtex`) and `connectHost` (the host's port as an RPC endpoint)
- `dom.ts`: `h` (element builder), `icon` and `iconButton` (line icons drawn here, 16 px, stroke 1.5; an icon button always has its name)
- `commands.ts`: `ContextKeys` (values for `when`), `CommandService` (local commands first, else the host; `runHost`), `KeybindingService` (the app's bindings from ../shared/keybindings.ts and the extension's, `dispatch`; `dispatchFromView` for a press a view left)
- `layout.ts`: `Layout`: three columns, each with its own header that drags the window: the paper, the middle (`centerTitle`, `centerActions`), the right panel; no title bar, tab bar or status bar, nothing below the document (KF D55); sashes; widths kept in localStorage, both sides shown at every start (`startState`, KF D54), narrower where the middle needs the room (`fittedWidths`)
- `views.ts`: the rules of the one place in the middle (no DOM, tested, KF D56): which paper view something is (`paperViewOf`), what stays behind the one shown (`staysBehind`) and is opened by the switch (`waitingView`), which hidden views close (`viewsToClose`), where a window opens (`savedView`), `viewName`, what the header says of unsaved text behind the view shown (`unsavedElsewhere`, D133)
- `editors.ts`: `EditorArea`: every open view (webview panels, source text), one shown; the others stay loaded behind it; a picture on its own; unsaved and not-yet-seen marks, ⌘S for all unsaved text whichever view is shown (D133), asking before closing unsaved files, cycling, a webview panel taken or given without its frame (`adoptWebview`, `releaseWebview`); told to the host as one tab group; `saving.ts`: `FilesBeingSaved` (no view of one closes before it is over; a slow one is shown), `HeldWindow` and `askCloseAnyway` (nor does the window, unless the person says so: `closing` decides), `askWhoseText` (the question when another program changed a file under unsaved text) (no DOM, tested)
- `view-header.ts`: `ViewHeader`: the Document, PDF and Source switch (a dot on a view that changed unseen), what is shown, what is not saved behind it, × on anything that is not the paper's, Add to the paper for a .tex file in no document (KF D83), Send to Agent with how much waits (KF D87; the person's changes to be checked too, D116) and Settings
- `open-with.ts`: `OpenWithButton`: beside a Markdown file's name, the app it opens in and a menu of others, with Formatted or Plain Markdown here (KF D61, D75; `openLabel`, `appMenu`, `noteMenu`)
- `paper-panel.ts`: `PaperPanel`: the left side: the paper's title and menu, the Paper and Files switch, Go to file, New file in Files (KF D83); the paper's list: documents, contents (a change bar where suggestions wait, a count of comments), figures, references, versions to compare with (`listedVersions`), notes and adding them (KF D76); both lists scroll only when the person goes to another section or file, once the list is in sight (`reveal`), never for typing or a redraw; places move along with unsaved changes (`edited`) (KF D125); a file just made is in sight (`showMade`, KF D134); `fileUri`, `fsPath`, `firstPlace`; `left-side.ts`: what the list is told: `connectLeftSide` (documents changed in the host, the left side shown again), `markWhere` (where the person is), `placeIn` (a place chosen in it, for a view) (no DOM, tested)
- `files-panel.ts`: `FilesPanel`: the folder as it is (KF D76; `folderTree`); `panelRow`, the rows both lists are made of; `stored.ts`: `readList`, `writeList` (short lists in localStorage); `pictures.ts`: `PictureCache`: figures as data URLs, read once until a file beside them changes
- `labels.ts`: `baseName`, `shortPath` (a path from the home folder), `dayLabel`, `count` (no DOM, tested)
- `title-actions.ts`: which title actions show where (no DOM, tested): `headerCommands` (the middle's: Send to Agent, Settings, whatever is shown), `reviewTitleCommands` (less `SHOWN_ELSEWHERE`), `buttonLabel`, `sendTitle`, `sendCount`
- `webviews.ts`: `WebviewFrames`: one sandboxed iframe per webview, kept in a layer over its placeholder and never moved (moving reloads it); messages queued until loaded; find in a frame
- `text-editor.ts`: `TextEditorView`: CodeMirror source editor as a collab client of the host's document, LaTeX, BibTeX and scripts highlighted following the system theme (`LANGUAGES`), selections and reveal, a Markdown note formatted or plain, a file that can only be read with the reason above it (`read-only.ts`); `uriKey`; `editor-keys.ts`: `editorKeys`, its keys; `source-history.ts`: `sourceHistory`, `changeBack`, undo and redo of the person's own changes on core's `EditHistory` (KF D133); `source-cursor.ts`: `cursorInFile` (the cursor as the host counts it), `visitOf` (the same while the person only types, KF D125) (no DOM, tested)
- `markdown-editor.ts`: `formattedMarkdown`: a note shown formatted while it is written (KF D75), as decorations over the file's own text: marks hidden until the cursor is in them, tables, pictures and boxes drawn; `markdown-structure.ts`: `markdownStructure` (where everything in a note is), `linkTarget` (no DOM, tested); `markdown-keys.ts`: its keys (⌘B, ⌘I, ⌘K, Enter, Tab)
- `side-panel.ts`: `SidePanel`: the right panel's tabs, those the person chose in their order (../shared/side-tabs.ts), one that is off coming up when something needs it until the window closes, the right click on them (`sideTabMenu`, `afterMenu`), the shown tab's buttons, its hide button, and the Review and Agent buttons the middle's header has while it is hidden (`titleButtonClick`, `titleButtonPressed`)
- `review-view.ts`: `ReviewView`: the Review tab, the Review & History webview view
- `agent-view.ts`: `AgentView`: the Agent tab (KF D60): the conversation, what waits, the message box with its models or why nothing can be sent (KF D106), what runs without asking above it (KF D104), the other sessions at work; its other pages `agent-sessions.ts` (`SessionsPage`: open and delete sessions; where Send to Agent goes, with the way to Settings, which decide it, KF D128), `agent-accounts.ts` (`AccountsPage`: models, sign-ins, keys), `agent-skills.ts` (`SkillsPage`: skills on or off, installed from a link, KF D82) and `agent-memory.ts` (`MemoryPage`: the person's three kinds of instructions, the paper's notes, notes from another paper; its end `agent-memory-file.ts`, `MemoryFilePart`: saving them to a file and choosing what to load from one, KF D68)
- `agent-ask.ts`: `AskCard`: what the agent asks before it runs a command or installs a skill, what comes with it, Always run… (KF D104), Stop (KF D81). `agent-passage.ts`: the words a message asks about (Ask on a selection), in the message box (`AgentView.attach`) and over the question once sent: `passageBlock`, the questions to pick (`passageQuestions`), where the words are (`passagePlace`)
- `agent-chat.ts`: how a conversation is laid out and its models named, `typedUpTo` (an answer typed out within a second, KF D114) (no DOM, tested); `markdown.ts`: an agent's words as elements, never as HTML (`parseMarkdown`, `renderMarkdown`; ids open what they name, of either history, KF D115, but those in no review, which are words, KF D113)
- `page-tab.ts`: `PageTab`: a tab showing an extension page, Threads (`THREADS_TAB`), History (`HISTORY_TAB`, D118) or To-dos (`TODOS_TAB`, always in the right panel), drawn in the right panel or moved to the center and back without reloading, where it was last put kept (`pagePlace`)
- `terminals.ts`: `Terminals`: the Terminal tab: xterm views of the host's terminals (opened lazily, fitted to the tab)
- `output.ts`: `OutputView`: the Output tab: the output channels
- `quick-input.ts`: `QuickInputWidget` for the host's quick picks and input boxes and the page's own, which can have a second box under the first; `filterItems`, `matchScore`, `stripIcons`. `new-files.ts`: New note and New file: what is asked (a note's folder too, KF D134), what it says will be made, where a note went (`newFiles`, `whereNoteIs`) (no DOM, tested)
- `notifications.ts`: `Notifications`: toasts with buttons, which can go by themselves (`brief`), progress with cancel
- `find.ts`: `FindBar` for webviews (CodeMirror has its own search panel)
- `welcome.ts`: `papersHome` (a window without a folder: the papers opened before, Open paper, and New paper's form: a title, the folder it makes, Create; KF D59), `paperStart` (a folder without a document)
- `index.html`: the page and its CSP (scripts from itself, frames only from `palimtex-webview:`)
- `workbench.css`: all styles, light and dark through CSS variables; the colours are repeated in ../webview/theme.css for the extension's pages

## Depends on / used by

Imports ../shared only (no Node). Bundled to dist/workbench/workbench.js by ../../scripts/build.mjs; nothing imports it.

## Build and test

Pure helpers (`filterItems`, keybindings via ../shared) and the right panel's tabs (`side-panel.ts`) are tested in ../../test/shared.test.ts; `labels.ts` and `viewName` in ../../test/paper.test.ts; `markdown.ts` in ../../test/markdown.test.ts; a formatted note in ../../test/markdown-notes.test.ts; the Agent tab with a passage attached in ../../test/ask.test.ts; `folderTree` and `pictures.ts` in ../../test/notes.test.ts; where the left side's lists stay scrolled (`paper-panel.ts`, `files-panel.ts`, `left-side.ts`, `source-cursor.ts`), which button shows where (`title-actions.ts`), the one place (`views.ts`), the right panel's buttons and where Review Threads and History open in ../../test/known-failures.test.ts; the page itself only by starting the app (see ../../AGENTS.md).

## Rules when changing here

- Never move a webview's iframe in the DOM; change its position with `WebviewFrames.place`.
- New shortcuts go in ../shared/keybindings.ts's `APP_KEYBINDINGS`, never on a key the extension uses (⌘B is Document View's bold), with a `when` clause where a view owns the key.
- Every part a person can hide has a button in sight to bring it back (KF D54).
- One view of the paper at a time, never side by side; nothing opens below it, and anything beside it is a tab of the right panel (KF D55, D56). The left side opens on the paper's list; the folder's files are its other view (KF D76).
- Spacing is in steps of 4 px, colours and radii (6, 8, 12) are the variables of `workbench.css`; one primary button in the window (Send to Agent).
- A control shows in one place only; title actions the app shows elsewhere go in `SHOWN_ELSEWHERE`.
- Use `h` and CSS variables; no UI framework.
