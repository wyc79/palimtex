# two-doc-paper fixture

A project shape that exercises multi-document handling. The content is invented.

- `src/` holds two documents that compile on their own: `article.tex` (main text) and `supplement.tex`. Neither `\input`s the other.
- A local class file (`localclass.cls`) sits next to them, so TeX must run inside `src/`.
- Figures live in `figures/main/` and `figures/supp/`, with paths relative to `src/`.
- The main text refers to the supplement only by typed text ("Supplementary Figure S2"), never by `\ref`.
- `backup_old/` holds older copies: `article_old.tex` has its own `\documentclass` and must never be offered as a root. Tests use these files to stand in for cloud-only placeholders.
- `extra.bib` is a bibliography file that no document uses yet.

Only use it in a temporary copy (see AGENTS.md).
