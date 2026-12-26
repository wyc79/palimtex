---
name: fixtures
description: Invented LaTeX projects that the tests read or copy, and which test files use each; check here before adding a fixture or modelling a new project shape.
depends: none
---

## Owns / does not own

Owns small, invented LaTeX projects, one folder per project shape.
Does not own test code (each package's test folder), the PDFs tests use (stand-ins or generated at test time, for example by scripts/webview-scenarios) or the known-failure list (docs/known-failures.md).

## What is where

- `basic-paper/`: a compiling two-column, multi-file article; a main file inputs six section files, with images found through graphicspath, a bibliography, a custom macro and environment, line numbers, equations, lists, two figures, a table, cites/refs/labels and one duplicated paragraph for ambiguous-anchor cases. Used by core (project, project-roots, source, transactions, revisions, sessions, history-verify, redline-changes, render-cloud-placeholders, pdf-synctex, pdf-annotations, submission, submission-export), cli (cli, m4-skill), extension (host, sidebar, figures, pdf-overlays) and webview-doc (projection, editing, suggesting, popover, preview) tests.
- `cjk-paper/`: one xeCJK document with Chinese text and an emoji beside inline math, plus a list with bold and emphasis, for UTF-16 offsets and IME input. Used by webview-doc editing.test.ts.
- `design-brief/`: an invented game's design brief in one file: a title page, sections in two columns (`multicols`), images of different proportions outside any `figure` (alone and in a row), lists with labels and their own spacing, centred text, page breaks, a script that draws one of the figures and Markdown notes beside the paper (KF D70, D72 to D76). Used by core source.test.ts and pdf-pictures.test.ts, extension pdf-overlays.test.ts, webview-doc lists.test.ts, app main-helpers.test.ts and the document-view-layout page of scripts/webview-scenarios.
- `floats/`: one file of figures, tables, an algorithm, a listing, equations and lists as papers have them: captions with a comment in them or none, sub-figures, a picture in a table, tables in the preamble and after the end, labels and commands of their own. For what Document View lights and where it marks comments (KF D127, D138); not meant to compile (its pictures and inputs are not there). Used by webview-doc lit.test.ts and the document-view-lit and document-view-comment-marks scenario pages.
- `malformed/`: one document with an unbalanced brace, an unclosed list, a stray math delimiter and an orphan end tag; partitioning and projection must stay lossless and verify must report it. Used by core source.test.ts, history-verify.test.ts and submission-export.test.ts (an Original PDF built with errors), and webview-doc projection.test.ts.
- `resume-set/`: three resumes for one fictional person in one folder; two canonical documents (one per direction of application, each with its own PDF history) and a one-off tailored copy that keeps only its latest PDF (#8 resumes; see its README). Used by core project-roots.test.ts, cli known-failures.test.ts and extension root-documents.test.ts.
- `xelatex-preamble/`: an article whose root file has the `\documentclass` and `\input`s a preamble file (no class of its own) that loads fontspec with a TeX Gyre font TeX Live ships, and one section with accented text; it builds only with XeLaTeX or LuaLaTeX (KF D15, D16). Used by core and cli known-failures.test.ts (engine resolver, every build mode; cli also builds of some suggestions and dry-run renders) and extension known-failures.test.ts (a LaTeX Workshop `-pdf` recipe).
- `two-doc-paper/`: a main text and a separate supplement in a src folder that compile on their own with a local class, per-document figure subfolders, typed (not ref) mentions of the supplement, a backup folder with an old document that must never be a root (also stands in for cloud-only placeholders), and an unconnected bibliography (see its README). Used by the core, cli and extension known-failures.test.ts suites, core pdf-locate.test.ts, pdf-comment-records.test.ts, sessions.test.ts, redline-against.test.ts and submission-export.test.ts, cli cli.test.ts (Redline against an earlier version), and extension settings.test.ts.

## Depends on / used by

Nothing here imports code. Tests reach a fixture by a path relative to their own file (three levels up, then tests/fixtures). The document-view-layout, document-view-lit and document-view-comment-marks scenario pages load theirs from the runner (/fixtures/). The settings scenario page in scripts/webview-scenarios reuses the two-doc-paper name and shape in its own invented state, not its files.

## Build and test

Fixtures are not built and have no tests of their own. Tests that write (init, sessions, accept, render) copy a fixture to a temporary directory first; read-only tests read it in place.
To compile one, copy it to a temporary directory and run latexmk there (for example `latexmk -pdf -synctex=1 -interaction=nonstopmode main.tex`); two-doc-paper compiles inside its src folder because of the local class.

## Rules when changing here

- Invented content only: never real manuscript text, file names, paths, names or personal details. Model the shape of a reported failure, not its content.
- Compile only in a temporary copy; never leave TeX build output (aux, log, pdf, synctex) in the repo.
- Check this catalogue before adding a fixture, and extend an existing one when it already models the case (for example add a file to two-doc-paper for a new multi-document case).
- Changing a fixture changes every test listed for it: run `npm run check` before committing.
- A new fixture folder needs an entry here (the catalogue check fails without one) naming what it models and the tests that use it.
