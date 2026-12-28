---
name: extension/src/settings
description: The Settings page, its host, messages and browser code, with its Reference PDFs section, and the page What Tidying Moved; look here for anything shown or set on either.
depends: @palimtex/core (host side), vscode (host side); the browser code imports only types and small functions of core's browser entry
---

## Owns / does not own

Owns what the Settings page shows and sends, and the page after tidying.
Does not own the settings themselves (the project config is packages/core's, a person's own are VS Code's), the name one writes under (`../author-name.ts`, and `changeDisplayName` of core), Clean Up Now's questions (`../archive-settings.ts`), putting back what a cleanup removed (`../held-versions.ts`), checkpoints (`../checkpoints.ts`) or tidying (`../layout-tidy.ts`).

## What is where

- `panel.ts`: Settings page host: project settings to the project config (Text Versions: checkpoints renamed, kept and deleted through core; submission profiles saved through core, Export… running the command; in the desktop app the folder for new notes, D134), personal settings to VS Code, the Agent section among them (D128), and in the desktop app the warning that TeX is missing with its download page (asks `palimtex.app.texMissing`, KF D119) and the Layout section, the right side's tabs (asks and sets the app's own `palimtex.app.sideTabs`), and the Saving section, saving by itself (`palimtex.app.saving`); when the folders were last tidied (D129); stored PDFs counted only when the person asks, without blocking the host, and again only when the numbers may have changed and the page is in sight (KF D124) (`openSettingsPanel`, which can bring a section into view, `refreshSettingsPanel`, `recountSettingsPanel` (stored PDFs or versions changed), `SettingsPanelDeps`)
- `protocol.ts`: Settings page state and message types (`SettingsState`, `SettingsArchiveCounts`, `SettingsCheckpointRow`, `SettingsHostToWebviewMessage`, `SettingsWebviewToHostMessage`); `styles.css`: its styles
- `dictation.ts`: the Dictation section's host (`DictationSection`; the desktop app's alone, experimental): all of it is asked of the app's own commands; `dictation-view.ts`: that section as drawn: the system's or PalimTeX's own, a row for each speech model with Download, Cancel and Delete, the language, the paper's words, one's own; drawn once, then changed in place (`redrawDictation`), as a download tells how far it is four times a second and a press must not lose its button
- `references.ts`: the Reference PDFs section's host (`ReferencesSection`): the shared folders (core's, for this computer), those of Zotero and Mendeley offered where core finds them, bib_pdfs/ made and shown, and in the desktop app which reference has a PDF, looked for by the app's `palimtex.app.references`, never here; `references-view.ts`: that section as drawn, with why it is not sure where the person is asked, how each PDF was found, and This is not the paper with its Take back
- `webview.ts`: browser code that renders the Settings page, its submission profile editor too (`mountSettingsWebview`); `dom.ts`: `el`, its element builder; `agent-decisions.ts`: Agents’ Decisions in words, why it is off when nobody chose that, or when the settings and the last choice in the history differ (D146), and why settings cannot be read (`agentDecisions`, `whyNotRead`). What Tidying Moved, the page after tidying, in the same bundle (KF D129): `tidied-page.ts` its host, one page per project, from core's `TidyReport` (`openTidiedPage`), `tidied-webview.ts` what it shows (`mountTidiedPage`)

## Depends on / used by

`panel.ts`, `references.ts` and `tidied-page.ts` run in the host (opened by `../extension.ts`); `webview.ts` and the files it imports are bundled for the browser. Tests: ../../test/settings.test.ts, known-failures.test.ts; browser scenarios `settings` and `settings-tidied`.

## Build and test

`npx vitest run packages/extension/test/settings.test.ts`; `npm run build`, then `npm run test:webview -- settings`.

## Rules when changing here

- The page and its host talk only through `protocol.ts`.
- What a person reads names things by words and plain numbers (`PDF 1`), never by a code or a whole number: what is refused goes through `asShown` of `../shown.ts`.
- What can take long (counting stored PDFs) is done when the person asks, never on opening the page (KF D124).
