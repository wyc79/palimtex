---
name: app/src/speech
description: Speech recognition that runs on this computer (0.2, experimental): the models' files, the process a model runs in, silence and long recordings, and putting the paper's words right; look here for anything between a recording and the words it gives.
depends: transcribe-cpp (./worker.ts only), Node built-ins (./models.ts), ../shared
---

## Owns / does not own

Owns what turns a recording into words, without a window. The list of models, the person's choice and what the parts tell each other are in ../shared/dictation.ts; the microphone and the boxes in ../workbench (its dictation and microphone files) and `../webview/dictation-in-view.ts`; what is asked before the first words, and Settings, in ../host/dictation.ts; the one instance every window shares in ../main/speech.ts. The paper's words themselves are gathered by core (`paperWords`).

## What is where

- `recogniser.ts`: `Recogniser` (prepare, write, release): all the app knows of whatever writes speech down, so that another can take its place; `RecogniserProcess`: the one there is, in a process of its own (`WorkerMethods`), started when needed, ended after five minutes of quiet, a crash failing only that recording (`RecogniserStopped`)
- `worker.ts`: that process: transcribe.cpp through `transcribe-cpp`, the model kept ready, one recording at a time, in parts; never the network. Bundled by ../../scripts/speech-bundle.mjs
- `pauses.ts`: `speechParts`: silence left out (a model writes words into it) and long speech cut at pauses into parts of 28 s; `SOUND_RATE`
- `models.ts`: `ModelStore`: each model in a folder of its own: downloaded on the person's word from a fixed revision into a `.part` file that a later try goes on with, used only once its SHA-256 is the one in the app, deleted whole; why not, in words (`DownloadError`)
- `put-right.ts`: `putWordsRight`: near-misses of the paper's terms in what was written, by spelling and sound; in any doubt nothing; the paper's people only letter for letter (accents, capitals), as one letter more or less is somebody else; a name the person listed only for a word no dictionary knows; `closeWritten`: words the paper writes itself that would be taken for one; `withoutList`: the words a model was given, when it writes them into the text
- `ordinary-words.ts`: `OrdinaryWords`: whether a word is an ordinary one, by an English list and the system's spelling, which knows too many

## Depends on / used by

../main starts the process and keeps the models; ../host puts the words right. Nothing here knows Electron, VS Code or the DOM.

## Build and test

../../test/speech-models.test.ts (a server of the test's own, a stand-in process), ../../test/speech-words.test.ts, ../../test/dictation.test.ts. No test downloads a model or needs one: the real ones are tried by hand with sound files.

## Rules when changing here

- A model is added in `SPEECH_MODELS` with its revision, size and SHA-256 from the source's own page, after it has written test sentences here; nothing else names a model.
- Raise `transcribe-cpp` only with the same sentences tried again: it is young and changes.
- What was said is never logged, kept or sent.
- A word is changed only when it is close to one of the paper's and is no ordinary word; add a case to the tests before loosening that. A right name must never become another (0.2, review of speech): any change to names is measured on many surnames, related ones among them.
