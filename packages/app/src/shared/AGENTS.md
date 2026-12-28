---
name: app/src/shared
description: What several parts of the desktop app share, imported by the main process, the host, the window's page and the views' pages alike; look here for the messages between them, shortcuts, ⌘F, names and settings both sides read.
depends: vscode-uri; no Node, and no DOM but through what a function is given
---

## Owns / does not own

Owns what must be the same on both sides of a message or in every page of a window. What only one side does is in its own folder: ../AGENTS.md (main, host, views), ../workbench/AGENTS.md (the window's page).

## What is where

- `agent.ts`: the Agent tab's data and `AgentCalls`, the only calls the page may make (`AGENT_CALLS`); `AgentPassage` (words asked about and where they are), `PASSAGE_LIMIT`, `PASSAGE_QUESTIONS`; `listed` (names in a sentence); `REVIEW_IDS`, `wholeId`, `idsAmong` (the shapes of the review's ids, per person too, KF-D115)
- `dictation.ts`: PalimTeX's own dictation (0.2, experimental): `SPEECH_MODELS` (each with its fixed revision, size, SHA-256 and licence), the person's choice (`dictationChoice`, `DICTATION_SETTING`), what the parts tell each other, the words on the button, `spaced`; `dictation-box.ts`: what a box and its Dictate button do in every page (`putSaid`: typed as the model wrote it, then with the words put right, so that ⌘Z goes back by the same two steps; `dictateButtonOf`, `showOnButton`, `sayAloud`)
- `protocol.ts`: every message between host, workbench and main: DTOs and the method names (`HostMethods`, `WorkbenchMethods`, `MainMethods`, `IpcChannels`)
- `rpc.ts`: `RpcEndpoint` (request, notify, handle, on, close) over any ordered transport; `memoryTransportPair` for tests
- `text-edits.ts`: `offsetAfter`, `movePlace`: where a place of a file is after unsaved changes (KF D125), for the host and the page
- `contributions.ts`: `readContributions` (commands, menus, submenus, keybindings, setting defaults, custom editors, views), `appContributions` (less the commands the app does without, D90), `commandLabel`, `menuGroups`
- `when.ts`: VS Code `when` clauses: parse and evaluate (`whenHolds`)
- `keybindings.ts`: chords per platform (`normalizeChord`, `chordOf` by key position, `platformKeybindings`, `resolveKeybinding`: last match wins), `pressedLetter`, `chordLabel`, `chordAccelerator`; the app's own shortcuts (`APP_KEYBINDINGS`, `appKeybindings`: Contents is ⇧⌘E, ⌘B is left to Document View, ⌘/ shows a note as plain Markdown; `inMenu`: shown in the menu, which on macOS runs those a view leaves, D133); `edit-keys.ts`: ⌘Z, ⇧⌘Z and ⌘Y outside the text editors, in every page of the window (D133): one change of the text box the cursor is in, else nothing (`takeEditKey`, `editStep`)
- `find-words.ts`: ⌘F's words: `wordsPattern` (what of a text is them), `typedPattern` (just as typed, for Source, where they are replaced too), `placesOf` (where, in a text drawn in pieces, also around a waiting suggestion and what one of its writers took out of the other's), `foundWords` (`3 of 12`), `wordsToFind` (no DOM, tested); `find-in-page.ts`: `PageFind`: finds them in what a page shows, for the views and the window's own lists: marked over the page (CSS highlights `found` and `found-now`), its elements, selection and undo left alone, a folded `<details>` opened while it has them; looked through again when the page changes
- `side-tabs.ts`: the right side's tabs: which there are (`SIDE_TABS`), which the person wants and in which order, whatever was saved (`sideTabs`, `sideTabRows` for the Settings page), the setting they are kept in (`SIDE_TABS_SETTING`)
- `paper-views.ts`: `PAPER_VIEWS`: Document, PDF and Source with their names, keys (⌘1, ⌘2, ⌘3) and commands, for the switch, the menu and the shortcuts
- `webview-urls.ts`: webview origins, page URL, `webviewResourceUri` (`asWebviewUri`), `parseWebviewUrl`; no Node imports (the page bundles it)
- `new-paper.ts`: `paperFolderName`: the folder a title gets (also shown in the form)
- `open-with.ts`: `isMarkdown`, `isPicture`, names for notes, folders and new files (`noteName`, `noteFileName`, `folderPath`, `newFilePath`, `newFileHint`), `InstalledApp`, `OTHER_APP`
- `project-files.ts`: `fileKind` (paper, script, data), `textFilesInOrder`
- `saving.ts`: the person's choice of saving by itself (`savingChoice`, `SAVING_SETTING`)

## Depends on / used by

Imported by every part of ../, so it stays free of Node and of the DOM's globals (`find-in-page.ts` is given the window it looks through).

## Build and test

See ../../AGENTS.md; tested in ../../test.

## Rules when changing here

- A new message gets its name in `protocol.ts` and a handler on the other side in the same change; requests are answered, notifications are not.
