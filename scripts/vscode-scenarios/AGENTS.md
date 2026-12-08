---
name: vscode-scenarios
description: Scenarios that run the built extension inside a real VS Code (Extension Host, custom editors, webviews, real latexmk) on temporary fixture copies; look here before adding a test that needs real VS Code behaviour rather than the faked vscode module.
depends: the built extension and core (npm run build), @vscode/test-electron (pinned VS Code download), Node built-ins; at run time VS Code's vscode module and its DevTools endpoint
---

## Owns / does not own

Owns the launcher, the in-host scenario kit and the scenario files.
Does not own the extension (packages/extension), host unit tests with a faked vscode module (packages/extension/test), browser-only webview scenarios (scripts/webview-scenarios) or the fixtures (tests/fixtures).

## What is where

- `run.mjs`: runner for `npm run test:vscode`; downloads the pinned VS Code into .vscode-test at the repo root (git-ignored) or uses `VSCODE_EXECUTABLE`; copies fixtures into a temp multi-root workspace (fresh-paper, basic-paper, two-doc-paper, away-paper); launches VS Code with a throwaway profile and user settings, other extensions disabled, PalimTeX as the development extension, a localhost DevTools port and `--disable-backgrounding-occluded-windows` (see the rule below); prints each result as it arrives; closes VS Code once the host reports done; optional name filter; `--covered` keeps a window of the test VS Code over its window, with the focus, from VS Code's main process over a localhost Node inspector (known failure D7)
- `devtools.mjs`: DevTools protocol calls used by the runner and the scenario kit: `callInTarget` (calls in order), `evaluateInTarget` (Runtime.evaluate)
- `host.mjs`: the module VS Code loads in its Extension Host (extensionTestsPath); imports the scenario files in run order, then runs them
- `scenario-kit.mjs`: in-host helpers: `scenario`, `check`, `waitFor`, `finish` (runs each with a timeout, then `resetWindow`; a scenario may resolve to a note, printed under its result), `setUpProject` (core init and roots), tab finders, `openTextEditor`, `editText`, `runDismissing` (commands that end with a message), `inWebview` and `waitForWebviewText` (read or click inside a webview over DevTools, through `devtools.mjs`), `inWorkbench` (read VS Code's own window, e.g. whether the side bar is shown), `palimtexLog` (what PalimTeX wrote to its output channel, from the profile's log folder the runner names); real mouse and key presses sent to VS Code's window, so they go through its keybindings and focus as a person's do: `inputInWindow` with `keyPress`, `typeKeys`, `mouseDrag`, and `webviewPointInWindow`, `clickInWebview` (a point inside a webview)
- `scenarios/activation.mjs`: no activation before a view or command is used; opening the review sidebar, editing and a no-op command in a project never set up create no palimtex folder; every manifest command is registered
- `scenarios/document-view.mjs`: Open in Document View opens the custom editor showing the file; Jump to Raw LaTeX Source with no argument opens that file's text editor; a live WorkspaceEdit over a pending suggestion marks it conflicting in the event log, one elsewhere leaves both pending
- `scenarios/render.mjs`: Render PDF on the supplement builds only the supplement (real latexmk), shows it and leaves no scratch folder; a build started in PDF View is recorded and leaves none either, filed by the computer's local day and time (its note reports the host's TZ and zones, KF D19); PDF View opens that build; a PDF PalimTeX did not build opens in reader mode without setup
- `scenarios/performance.mjs`: with the Proposed PDF on screen, a suggestion typed in Document View builds nothing (no "Compiling the Proposed PDF" in the PalimTeX log, KF D8); PDF View says the PDF is outdated and Recompile PDF builds it once (real latexmk)
- `scenarios/review.mjs`: Accept Batch clicked in the real sidebar saves the batch's unsaved file first and accepts every suggestion; Complete Active Review Round completes the round as the configured reviewer
- `scenarios/text-versions.mjs`: with PalimTeX active, saving a changed document gives it today's text version and a save that changes nothing gives none, with no event written
- `scenarios/checkpoints.mjs`: back after days away (back-dated text versions in away-paper, set up only here), opening Document View takes the automatic checkpoint of the text as left, shows its notice (text changed meanwhile) and builds its PDF in the background with real latexmk; right-click Add Checkpoint… in Document View saves into that view's project (name and note typed into VS Code's input boxes) and builds its PDFs
- `scenarios/redline-against.mjs`: Redline Against Earlier Version… given a file of the supplement and an earlier copy marks the changes since it (real latexdiff), records the Redline with what it compared with, writes `supplement_redline_vs_<label>.pdf`, shows it in PDF View named in its banner, leaves no scratch folder
- `scenarios/export.mjs`: Export Submission Copy… given basic-paper's main file and the default profile writes `submission/default-<date>/` with one flattened .tex and the two figures renamed (real latexmk, BibTeX and pdftotext), records the Original build, changes no project file and leaves no scratch folder
- `scenarios/todos.mjs`: Add To-do: Verify from the palette opens Document View's comment box (saved as the reviewer's to-do); Make To-do and the checkbox in the real sidebar; clicking a sidebar card opens Document View with the comment active, or PDF View at the page; PalimTeX Settings… from PDF View's right-click menu and Document View's command; Show To-dos
- `scenarios/sidebar.mjs`: the sidebar as the single list: clicking a comment pin in PDF View, or a comment highlight and then a suggestion in Document View, opens the closed sidebar and highlights its card (the view stays the active tab); a reader-mode PDF's notes are their own group, a pin reveals its card and Resolve there saves into the PDF; a resolved comment is not drawn in Document View, and its card in the folded Resolved group outlines where it was for a moment (D10)
- `scenarios/comment-box.mjs`: the comment boxes with real Cmd keys (D20 original, v1–v6): undo, redo, copy, paste and cut in PDF View's box (from the Explorer, the Render PDF panel, Open PDF View), Cmd+C right after selecting PDF words, Document View's box, the sidebar's reply and edit boxes with a view in front; half-typed text kept (D21 original, v1–v5) after focus leaves and a click back on the page, another tab shown, PDF View closed and reopened, Reload Webviews (PDF View, Document View, the sidebar's reply)
- `scenarios/setup.mjs`: PalimTeX: Settings opens the Settings page for the active file's project with its documents; Initialize Current Project sets up a single-document project

## Depends on / used by

Scenarios import `@palimtex/core` from its built dist to set projects up, propose suggestions and read state and events, and the vscode module VS Code provides. The extension under test is the bundled one in packages/extension/dist.
Used by `npm run test:vscode`. Not part of `npm run check` (needs a display, a VS Code download and latexmk).

## Build and test

Run `npm run build` first; the runner names any missing build output. Then `npm run test:vscode`, or `npm run test:vscode -- render` for scenarios whose name contains "render", or `npm run test:vscode -- --covered` to run with the window covered and unfocused (with or without a filter). Set `VSCODE_EXECUTABLE` to an installed VS Code to skip the download. Needs Node 22 or later (required by @vscode/test-electron) and latexmk on PATH.
A VS Code window opens while it runs; it uses its own profile, so a VS Code you have open is not touched. A failed run keeps its temp folder (projects, results and VS Code output) and prints where.

## Rules when changing here

- The window must draw while covered: Chromium treats a covered window as hidden, which stops animation frames, so PDF View draws no pages, Document View shows no comment box and VS Code adds no notification toast; 8 of 27 scenarios then timed out (known failure D7). Keep `--disable-backgrounding-occluded-windows`, and check a launch change with `--covered` too. Chromium still counts a minimized window as hidden (not measured: the window could not be minimized from a sandboxed session), so leave it unminimized.
- Wait for an outcome with `waitFor` (a tab, a file, an event, webview text), never a fixed sleep; a scenario that fails and then passes on re-run is a failure to fix.
- Each scenario checks an outcome (state, events, files, tabs, webview content), not just that a command returned. Name it "<area>: <what happens>" so the filter can pick an area.
- No test-only branches or hooks in the extension. Commands that always show a modal, quick pick, input box or file dialog are not driven: say so in the report instead.
- Work only in the temp fixture copies, set projects up through `setUpProject`, use invented content only; leave nothing unsaved at the end of a scenario (`resetWindow` reverts and closes everything after each one).
- A new scenario file is imported in host.mjs; scenarios in one file may build on earlier ones (render does), fresh-paper stays unset-up until the last setup scenario, and away-paper is set up only by the checkpoint scenario (its first use in the session).
