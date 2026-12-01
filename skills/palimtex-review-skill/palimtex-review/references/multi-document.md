# Main and Supplementary Documents

Some manuscripts are several documents that compile separately, such as a main text and a supplement. Neither `\input`s the other. Each has its own labels, figure numbers and bibliography.

## Know the documents

- Run `palimtex roots list`. It returns `roots` and `candidates`.
  - `roots`: one or more `main` documents and any number of `supplement` entries, each with optional `history` and `bib` settings. Several `main` entries are independent documents, such as two canonical resumes.
  - `candidates`: every `.tex` file that starts a document, with a suggested role, and `suggestedHistory: latest-only` for one-off copies.
- `palimtex status` also returns `roots`.
- If the user names a document that is not listed, ask before changing the set. The change itself is `palimtex roots set --main <tex> [--main <tex>] --supplement <tex>`.
- A document with `history: latest-only` (e.g. a resume tailored to one posting) keeps only its latest PDF. Regenerating it for another posting overwrites that one copy. Edit the tailored file itself; never copy tailored wording back into a canonical document unless asked.

## Verify every document

- `palimtex verify` checks each document on its own.
  - Every finding carries `details.rootTex`.
  - `summary.documents` gives errors and warnings per document.
- `palimtex verify --root <tex>` checks one document.
- Codes that only appear with several documents:
  - `BROKEN_REF` with `details.definedIn`: a `\ref` points to a label in another document. LaTeX resolves it only if the referencing document has `\externaldocument{<other>}` (xr / xr-hyper). Otherwise write the reference out as text ("Supplementary Figure S3").
  - `SUPPLEMENT_REF_OUT_OF_RANGE`: typed text like "Supplementary Table S3" or "Figure S5" names a number beyond the supplement's figures or tables. These mentions are plain text, so nothing else checks them.

## Move content between documents

When the user asks to move a passage, figure or table to the supplement, or back to the main text:

1. **Find what moves.** Read the passage and every `\label` inside it. Search both documents for references to those labels: `\ref`, `\autoref`, `\cref` and typed mentions ("Figure S4", "Supplementary Table 2").
2. **Propose one batch with both sides.**
   - One revision deletes the passage from the source document's file.
   - One revision inserts it at the right place in the target document's file.
   - Give both the same `groupId`, and set `dependsOnRevisionIds` so neither can be accepted alone.
   - Say in each `explanation` which document it changes.
3. **Fix references in the same batch.**
   - Inside the target document, `\ref` keeps working.
   - From the other document, use typed text, or `\ref` only if that document already uses `\externaldocument`.
   - Renumber typed S-numbers that shift when a float enters or leaves the supplement.
4. **Check figure paths.** `\includegraphics` paths resolve from each document's own folder and `\graphicspath`. Adjust them if the two documents live in different folders.
5. **Check citations.** The target document needs the moved citation keys in its own bibliography. If a needed `.bib` file is not connected, run `palimtex bib connect <file.bib> --root <target.tex>`. That proposes the `\bibliography` change as a revision.
6. **Verify.** Run `palimtex verify` for both documents, and add `--compile` when asked. Resolve `BROKEN_REF` and `SUPPLEMENT_REF_OUT_OF_RANGE` before handing back.

## PDF comments and outputs

- A PDF comment's `location.pdf.relPath` names the PDF it was made on, and `location.pdf.document` the document (root `.tex`) that PDF is of. Use `document` to tell which document the comment is about.
- `palimtex roots history <tex> latest-only` makes a document keep only its latest PDF, for example a one-off copy tailored for one recipient. Do not change this unless the user asks.
