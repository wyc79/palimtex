---
name: core/src/submission
description: Venues' submission profiles and Export Submission Copy (`@palimtex/core`): the profiles in the project config, flattening a document into a copy, the bibliography as the venue asks, figure checks, and the proof against the Original PDF; look here before writing anything that packages a document for a venue.
depends: Node built-ins and sibling core modules (events, project, latex, pdf for the comparison, snapshots, verify for the Original render and its build steps, util)
---

## Owns / does not own

Owns the `submission.profiles` part of palimtex/config.json and everything `palimtex export` (and its `--check`) does: the copy in `submission/<profile>-<YYYY-MM-DD>/` (a `<document>/` folder in it per document when the project has several; or a given folder outside the project or in submission/), its report, and the checks of a copy.
Compiling is `../verify/` (the Original render, latexmk runs, the Redline against an earlier version); comparing two PDFs is `../pdf/compare.ts`; the include and bibliography parsers are `../project/` and `../latex/`. The CLI command, the VS Code command and the Settings page only call these. Converting figures is nobody's job here: the profile records, the export checks and reports, the agent fixes figures natively (the palimtex-review skill).

## What is where

- `index.ts`: re-exports this folder for the core entry
- `profiles.ts`: the profile type (one .tex, bibliography `bbl`/`bib`/`keep`, figure types, minimum dpi, colour mode, naming with `{n}` and `{name}`, placement `in-tex` or `separate`: the venue's files apart in the copy's upload folder), the default profile, reading, checking and saving profiles, names from the scheme, what cannot work as asked (TIFF in the .tex); `SubmissionProfile`, `DEFAULT_SUBMISSION_PROFILE`, `UPLOAD_FOLDER`, `submissionProfileWarnings`, `submissionProfiles`, `newSubmissionProfile`, `checkSubmissionProfiles`, `setSubmissionProfiles` (under the build-publish lock), `findSubmissionProfile`, `normalizeFigureType`, `figureStem`, `SubmissionError`
- `figures.ts`: a figure's type (WebP too), pixel size, stored dpi and colour mode from its own bytes (PNG, JPEG with JFIF and Exif, TIFF, GIF, BMP; PDF, EPS and SVG are vector) and the check against a profile (`unknown` when the file does not state a value); `readFigureInfo`, `checkFigure`, `FigureInfo`, `FigureCheck`
- `tex.ts`: a document's .tex files as a copy writes them: `\input` (braced or not), `\include`, `\subfile` and `\import` put in place the way TeX reads them (or each file kept), figures and bibliography commands offered in document order; a paper that is not all UTF-8 held one character per byte, so every byte comes out as it went in (`CopyLetters`); `transformTexTree`
- `bibliography.ts`: cited keys from .aux (BibTeX) or .bcf (biblatex), one .bib of the cited entries as written (with `@string`, `@preamble` and cross-referenced entries); `citedKeysFromAux`, `citedKeysFromBcf`, `citedBibliography`
- `export.ts`: the pipeline: the Original PDF built (`renderPdfAsync`; built with errors, the warning names its first LaTeX errors), the document's folder copied to a build scratch folder with a draft TeX pass and BibTeX there, the copy written in a new folder (only the figures the build read, renamed, and placed apart also into the upload folder; the classes and other files it read), its figures checked (placed apart: the upload folder's file named like each one the .tex includes), the copy compiled in the scratch folder and compared with the Original PDF, the Redline against an earlier version copied in; `exportSubmission`, `checkSubmissionCopy` (the same checks on a copy as it is), `SubmissionReport`, `SubmissionProgress`

## Depends on / used by

Imports `../verify/` (renders, build steps, `bibliographyPasses`, `resolveRedlineAgainst`), `../pdf/compare.ts`, `../project/` (include graph, roots, scratch folders), `../latex/`, `../snapshots/` (`LOCAL_SUPPORT_EXTENSIONS`), `../util/format.ts` (`localDateKey`), `../events/` (build records: what a build read). `../project/index.ts` imports only the profile type. Used by the CLI (`export`), the extension (Export Submission Copy…, the Settings page) and the skill's eval grader (through the CLI).

## Build and test

Built with the core. Tests: `../../test/submission.test.ts` (profiles, reading and checking figures, flattening, the cited .bib, the PDF comparison) and `../../test/submission-export.test.ts` (real latexmk, BibTeX, biber and pdftotext on basic-paper and two-doc-paper copies, figures made at test time by `../../test/support/images.ts`); `../../test/project-roots.test.ts` checks that copies are never documents.

## Rules when changing here

- Never write outside the copy's folder and the build scratch folder; never write a project file; refuse an `--out` inside the project but outside submission/ (its .tex would become a document). An existing folder is never reused (next free name); an export that fails or is cancelled removes its folder.
- Never convert or resample a figure. A value a file does not state is `unknown`, never a pass; never claim a match the proof did not measure (`pages-only` without `pdftotext`).
- The proof compares words per page read in content stream order (`pdftotext -raw`): reading order changes with layout.
- `pdftotext` is optional and found on PATH (with TeX's PATH); `pdf-lib` stays in `../pdf/`.
- Read project files only through the scratch copy (cloud placeholders stall there with a timeout, never in VS Code's thread).
