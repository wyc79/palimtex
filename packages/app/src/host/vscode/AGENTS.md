---
name: app/src/host/vscode
description: The desktop app's own `vscode` module: the part of the VS Code API the PalimTeX extension uses, implemented over the workbench and main process; look here when the extension calls an API the app lacks or behaves differently from VS Code.
depends: @codemirror/state and @codemirror/collab, vscode-uri, jsonc-parser, node-pty
---

## Owns / does not own

Owns what `require('vscode')` returns in the app's extension host. Drawing anything belongs to ../../workbench; windows and dialogs to ../../main; the host's start-up to ../setup.ts.

## What is where

- `index.ts`: `createVscodeApi` (the `window`, `workspace`, `commands`, `env`, `extensions`, `languages` and `Uri` namespaces and the classes and enums, as the extension imports them), `ApiServices`, `InFront` (`window.state`, told by the main process), `registerBuiltinCommands` (`vscode.open`, `vscode.openWith`, `setContext`, `revealFileInOS`, `workbench.action.openSettings`)
- `types.ts`: `Uri` (vscode-uri), `Disposable`, `EventEmitter`, `CancellationTokenSource`, `Position`, `Range`, `Selection`, `TextEdit`, `WorkspaceEdit`, tab inputs, the enums, `ThemeIcon`, `QuickInputButtons`; DTO converters (`uriToDto`, `rangeToDto` and others)
- `runtime.ts`: `setRuntime`/`runtime` (the connections, folder and ids the services share), `freshId`, `hostLog`
- `documents.ts`: `DocumentRegistry` and `TextDocumentImpl`: each open file as a CodeMirror text with VS Code's line endings (`detectEol`, CRLF counted as two), the `@codemirror/collab` authority for every source editor, `applyEdit` (overlaps refused), opening, saves, reverts and reloads one at a time for each file (`inTurn`; what is changed meanwhile stays unsaved), reload from disk when clean (once the file has stopped changing, `look`; only what differs is replaced, place by place), another program's change under unsaved text never written over unless the person says so (`write`, `whoseText`, told whether the other text is kept; `unasked` for a save nobody asked for, which asks nothing and leaves such a file, one that is gone, one a late write may come to, or one the person is asked whether to save, `setAskedToSave`, KF D203), a file that is not UTF-8 only read (`whyReadOnly`) and its text never written (`isLossy`), one that is gone unsaved, every open file looked at where no watcher told (`lookAtFiles`, KF D130), the last whole text once changes are given up (`savedFile`), where a place of the saved text is in the unsaved one (`offsetNow`, KF D125), `languageIdFor`, change and save events
- `text-file.ts`: one text file read and written whole, as bytes (the byte-order mark apart, `isExact`: it is UTF-8): `readTextFile`, `isStill` (nobody changed it since), `writeTextFile` (a new file takes its place, only while it is as it was seen, and what came in that moment is brought back; where that cannot be, in place without emptying it, the end of a longer old text cut off only when nobody else wrote there, D160), each with a limit of time for that file alone (`inTime`; a write in place that is late is finished once it is all in the file, else taken back, and nobody looks at the file before that: `isWrittenLate`), `clearOldDrafts` (beside the file a link leads to), its errors
- `configuration.ts`: `ConfigurationService`: defaults, the app's defaults, user settings and the folder's .vscode/settings.json (JSONC, written back with comments kept), `get`, `inspect`, `update`, change events with `affectsConfiguration`
- `webviews.ts`: `WebviewService` with `WebviewImpl` (html, options, `postMessage`, `asWebviewUri`), `WebviewPanelImpl` and `WebviewViewImpl`; custom editor and view providers registered and resolved; what a view sends and when the extension is done with it (`onDidSend`); `groupTargetOf`
- `editors.ts`: `EditorService`: custom editors, `showTextDocument` with `TextEditorImpl` (selections and reveal through the workbench), tab groups and `activeTextEditor`
- `quick-input.ts`: `showQuickPick`, `showInputBox`, `QuickPickImpl` and `InputBoxImpl` drawn by the workbench (`routeQuickInputEvent`)
- `notifications.ts`: `showMessage` (modal ones through the main process's message box), `withProgress` and `cancelProgress`, `OutputChannelImpl`
- `terminals.ts`: `TerminalService` and `TerminalImpl`: node-pty shells in the folder with the login shell's PATH, `sendText`, `show`, exit events
- `commands.ts`: `CommandRegistry` (register, execute, the workbench's own commands as a fallback), `encodeArg`/`decodeArg` for URIs and ranges sent across
- `memento.ts`: `FileMemento`: `globalState` and `workspaceState` kept as JSON files in the app's data folder; `finish` flushes pending writes on close (KF-D187)

## Depends on / used by

Used by ../setup.ts and, through `require('vscode')`, by the extension's bundle. Talks to the workbench and main process only through `runtime()`'s RPC endpoints and ../../shared/protocol.ts.

## Build and test

Tested headlessly in ../../../test (host-documents, extension-on-layer); see ../../../AGENTS.md.

## Rules when changing here

- Follow VS Code's documented behaviour, not what is easiest: the extension is also tested in real VS Code and must act the same in both.
- Add only what the extension uses; when the extension starts using a new API, add it here with a test that calls it the way the extension does.
- No Electron imports: the layer runs in a utility process and in vitest.
