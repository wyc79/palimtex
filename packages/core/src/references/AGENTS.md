---
name: core/src/references
description: The PDFs of the references a paper cites (`@palimtex/core`): the places they come from (bib_pdfs/, shared folders), which reference has which PDF and in which of six states, what is remembered on this computer, a PDF's text by page, and the check of quoted words; look here before writing anything about a cited paper's PDF.
depends: Node built-ins and sibling core modules (latex, pdf for reading PDFs, project, revisions for a comment that quotes, events for the lock, util, verify for reading a file with a time limit)
---

## Owns / does not own

Owns finding, remembering and reading references' PDFs. It reads and never writes, moves or renames a PDF, and downloads and looks up nothing.
.bib files are read by `../latex/` (entries with their `file` field, DOI and arXiv number; the numbers' forms in its identifiers.ts); a PDF's text by `../pdf/page-text.ts`; the folder's name is in `../project/layout.ts` and every project walk leaves it out (`PROJECT_SKIP_DIRS`). The CLI's `references` commands, the built-in agent's tools and the Settings page only call this.

## What is where

- `index.ts`: `lookForReferences` (every .bib entry the paper's documents read, with its state, as kept unless a .bib file, a folder or an answer changed; may end unfinished when the time is up, and the next look goes on), `referencesAsLastSeen` (what is kept, looking at no folder), `confirmReference` (a person's answer about one that is Not sure, or that a PDF is not the paper, and that taken back; a No holds against what is worked out from a page, a number it only names among it, never against a PDF the person names by path, key or its own number: `canBeRefused` in states.ts), `readReferencePages`, `searchReference`, `checkCitedQuote`, `createCommentQuoting` (a comment with a cited paper's words, saved only when they are on that page, and the one place that records them as checked: `../revisions/checked-quote.ts`, KF D186; its place is asked for after the PDF was read, under the history's locks; words that run on to the next page name both), `checkEarlierQuotes` (comments of versions that recorded no check: their words are looked for again and, where found, that is recorded, `comment.quote_checked`; `commentsWithTypedQuote`: which they can be), `makeBibPdfsFolder` (with its own .gitignore), `bibPdfsFolders` (the paper's own, and those of PalimTeX folders merged into it), `timeToRead` (a command's time for reading, counted anew once the folders are listed), `ReferencePdfError`; which place wins: the first with a sure PDF that can be read, then the one PDF of all places together that agrees in title, author and year, then a sure one without text, then the possible ones; reading opens only the PDF the state was given for (its `stamp`), else looks again; a quote is checked against one that agrees in title, author and year only while no other PDF does, so the folders are looked at then
- `states.ts`: browser-safe: the six states in the words a person sees (`REFERENCE_STATES`), what of a PDF agrees with a reference (`ReferenceSigns`), what else it was found by (`FOUND_BY`) and what a list of references is (`ReferenceList`, `ReferenceRow`, `ReferenceFolder`)
- `places.ts`: `ReferencePlace`, the one interface a place is behind: which references have a PDF there, and a PDF's text by page. A reference manager reached over MCP would be another class behind it, giving the state `reference_manager`, which nothing gives yet
- `folder-place.ts`: `FolderPlace`: a folder of PDFs with its subfolders; each PDF read once for as long as its size and time stay the same; links out of the paper's folder are not followed; a file that cannot be read costs only itself, and one a cloud drive does not send a limited time; level by level and no more than 200,000 files and folders, which is then said, and at least one PDF read at each look, so that looks come to an end (KF D166); `wholeFolder`: a home folder or a whole drive, which the Settings page asks about first; a PDF known again by what it holds, or by a copy of the same paper (`contentOf`, `withContent`)
- `match.ts`: `PdfMatcher`: sure by the path in the entry's `file` field (`pathsIn`), by a DOI or arXiv number that is the PDF's own (it gives it as its own, or, `onlyNamed`, names it under the entry's title and nothing says that the page is an erratum's, a reply's or a supplement's: KF D162), by the key as the file's name, or, for an entry without such a number, by the title, the first author and the year when one PDF agrees in all three (owner, 2026-12-26); not sure when the PDF's own number is another, by the title or the `file` field's name alone, by a number that is only named; copies of one paper (the same number of pages and the same first page, or the same bytes) count once, as the newest (`newestFirst`); the DOI that only the entry's `url` has comes last (`byAddress`): it finds a PDF nothing else finds, says nothing against one that is sure otherwise, and never outdoes a No
- `signs.ts`: `signsOf`: which of the title (on lines of its own at the top of the page, above its abstract or in its first 15 lines; not a supplement's, also where that is said below the authors and no abstract follows, an erratum's or a reply's, `isUnderItsTitle`), the first author's surname and the year of an entry agree with one PDF, and where not, in words for the person who is asked; `numbersOf`, `titleOf`, `isInLines`
- `pdf-facts.ts`: `readPdfFacts`: what is read of a PDF to match it: its own numbers (its description, arXiv's stamp), those its first page names, the start of that page, its years, the PDF's own date; `wordsOf`, `wordsOfName`, `lettersOf`, `lettersOfLatex` (names and titles as compared), `yearsIn`, `beforeReferences` (what of a page is above its list of references, however that is headed)
- `kept.ts`: what is kept in this computer's folder (references/ there): the shared folders (`sharedReferenceFolders`, `setSharedReferenceFolders`), what was read in each PDF, each paper's answers with the PDFs they were given for, what a person confirmed (of a PDF's content, not its path)
- `program-folders.ts`: where Zotero and Mendeley Reference Manager keep their PDFs on this computer (`zoteroFolder`, `mendeleyFolder`), and which of the two to offer as a shared folder (`programFoldersToOffer`); the programs' own settings and databases are never read
- `page-break.ts`: `PageBreaks`: whether words run on from one page to the next (`have`), with nothing between but a page number, alone on its line, apart from the text and counting on from the same place on the page before or after; no line with a word in it is ever left out, a running head neither, and `areOn` says where a refused quote begins; `linesOf`
- `quote.ts`: `findWords` (are these whole words on this page, allowing for line ends, parted words, joined letters, kinds of quotation marks and dashes, and no other word), `passagesWith` (search)

## Depends on / used by

Used by the CLI, the extension's Settings page and the desktop app, through `@palimtex/core`. Never imported by another core module.

## Build and test

Built with the core. Tests: `../../test/references.test.ts` (invented papers and PDFs made by `../../test/support/invented-pdfs.ts`), the CLI's in the CLI's own tests, the PDF reader as shipped in the app's.

## Rules when changing here

- `lookForReferences` reads PDFs and can take minutes the first time: only a process of its own (the CLI) calls it, never VS Code's or the app's host. `referencesAsLastSeen` and the shared folders are for those.
- What a co-author's paper brings must not lead to a file outside it: the `file` field only picks among PDFs of the places, and links out of bib_pdfs/ are not followed.
- Nothing is kept in the paper's folder: a co-author has other shared folders.
- A refusal says what to do instead: the agent reads it.
- Raise `READ_VERSION` in `kept.ts` when what is read of a PDF or a rule of matching changes, `SAID_VERSION` only when what a person said or chose changes its form: they are asked again.
- A wrong PDF given as sure is worse than a question a person answers once.
