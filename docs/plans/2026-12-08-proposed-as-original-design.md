# Make the Proposed PDF the Original: design

Status: agreed with the owner on 2026-12-08, built on branch `m5/proposed-as-original`.

## The request

"There should be also an option to save the proposed or changed PDF as the newest original."

The Original PDF is what the document's files compile to, and Redline, checkpoints and the submission proof compare against it. So the Original changes only when the files do. The owner chose this reading: saving the Proposed PDF as the Original accepts its changes, the files change to match it, and that same PDF becomes the newest Original.

## What the person sees

- PDF View, showing a document's Proposed PDF, has a **Make Original…** button. The palette has **PalimTeX: Make the Proposed PDF the Original**, which acts on the PDF View in front.
- The button is disabled when the Proposed PDF on screen no longer matches the files and suggestions (it would not show what is accepted; its hover says to recompile it first), when it has no suggestion in it, and when its file is gone.
- A click asks first: "Accept the N suggestions in this Proposed PDF of main.tex? Your .tex files change to match it, and this PDF becomes the newest Original. Comments stay as they are." The detail lists each suggestion and its file.
- It accepts every pending suggestion that PDF was built from in the files that document read, as one acceptance recorded as the person. Suggestions in files the document does not read (another document's) stay pending. Comments, to-dos and highlights are not touched; a comment a suggestion answered becomes Addressed, as any acceptance does, with Resolve on its thread (D35).
- PDF View then shows the new Original. The render folder's latest copy of the document is that PDF.

## How it works

One core function, `makeProposedPdfOriginal(root, actor, buildId)` in `packages/core/src/verify/make-original.ts`, used by PDF View:

1. The build must be a recorded Proposed build whose PDF is kept, and must match the current files and suggestions (`getPdfBuildStatus`), read through a given reader (PDF View passes its kept reader).
2. The suggestions in it (`proposedPdfSuggestions`): the pending ones with an edit in a file the build read (its recorded inputs). None: refused.
3. `acceptRevisions` accepts them (a person, or an agent on a person's quoted words, as for any acceptance).
4. The files the build read are hashed again from disk. Equal to the build's recorded source state: a new Original build is published with the same PDF and SyncTeX, snapshot, inputs, engine and page count, and `fromProposed: { buildId }`; it is copied to the top of the render folder, and automatic archive cleanup runs as after a render. The result has the shape of a render's result, so PDF View shows it the way it shows a compile.
5. Not equal (a file changed after the check, for example outside VS Code while the kept reader still had the old text): nothing is published, the result names the files that differ, and PDF View compiles the Original as Recompile does and says why.

## Rejected

- Accept, then always compile: slower each time, and the Original would be a new PDF, not the one looked at.
- Relabel the Proposed build: build records are history and are never edited.
- Replace the Original without changing the files: the Original would show text the files do not have.

## Not in this round

No CLI command (the agent skill is unchanged); a document set to keep only its latest PDF records no Proposed builds, so it has no button.

## Tests

Core: the reuse (same PDF bytes, render folder copy, other document's suggestion and comments untouched, an agent refused), refusals (not a Proposed build, no suggestions in it, out of date), a file changed after the check (compile needed, files named). Extension host: the message accepts and shows the new Original; the palette command. Browser: the button only on a Proposed PDF, disabled when out of date or empty, the message it sends. Real VS Code: on basic-paper, the render folder's latest copy equals the Proposed PDF.

## As built

- The check before accepting is its own core function, `checkMakeOriginal`: PDF View runs it before the dialog, so an out-of-date Proposed PDF is refused without asking, and `makeProposedPdfOriginal` runs it again.
- The real VS Code scenario does not click the button: the harness does not drive modal dialogs (its rules). It checks, on two-doc-paper's supplement with PDF View the only view open, that the button names the one suggestion and is disabled, saying to recompile first, once a suggestion is made after the build. The render folder copy is checked in the core test, and the whole click (cancelled, then accepted) in the extension host test.
- That scenario, run on its own, found that PDF View opened alone did not follow the project's event log: the suggestion made through core never reached it (nothing changed in 20 s). PDF View now starts following the log when it shows a project's PDF (status Q82).
- Reported the same day (KF D36): a PDF View opened from the Explorer has no History, and the button was shown only alongside History, so it never appeared there. Such a view now gets the shown build's status, and the button depends on that status (status Q83).
