import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  documentContents,
  documentTitle,
  groupByContents,
  scanRootCandidates,
} from '@palimtex/core';

const FIXTURES = fileURLToPath(new URL('../../../tests/fixtures', import.meta.url));
const tempDirs: string[] = [];

/** A project of these files, by path. */
function project(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-outline-'));
  tempDirs.push(dir);
  for (const [relPath, text] of Object.entries(files)) {
    const file = path.join(dir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return dir;
}

const main = (body: string, preamble = '') =>
  `\\documentclass{article}\n${preamble}\\begin{document}\n${body}\n\\end{document}\n`;

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("a document's title and table of contents", () => {
  it('reads the title as its words: breaks, notes, commands and short form', () => {
    expect(documentTitle([main('', '\\title{Invented \\emph{Widgets}}\n')])).toBe(
      'Invented Widgets',
    );
    expect(
      documentTitle([
        main('', '% \\title{Old}\n\\title[Short]{Two lines\\\\of it\\thanks{A note.} \\& more}\n'),
      ]),
    ).toBe('Two lines of it & more');
    expect(documentTitle([main('Text.')])).toBeUndefined();
    expect(documentTitle([main('', '\\title{}\n')])).toBeUndefined();
  });

  it("puts the document's own word macros into words, wherever they are defined", () => {
    const root = main('\\maketitle', '\\input{names}\n\\title{Timing with \\method{} on \\data}\n');
    const names =
      '\\newcommand{\\method}{\\textsc{Wid}\\kind}\n\\def\\kind{Net}\n\\newcommand{\\data}{Bench-2}\n' +
      '\\newcommand{\\twice}[1]{#1#1}\n\\newcommand{\\loop}{\\loop}\n';
    expect(documentTitle([root, names])).toBe('Timing with WidNet on Bench-2');
    // One defined by itself ends, and one the document does not define is left out as before.
    expect(documentTitle([main('', '\\title{A \\loop B \\other C}\n'), names])).toBe('A B C');
  });

  it('finds a title written in an included file', () => {
    expect(documentTitle([main('\\input{front}'), '\\title{From the front file}\n'])).toBe(
      'From the front file',
    );
  });

  it('lists headings in reading order, those of an included file where it is included', () => {
    const dir = project({
      'main.tex': main(
        '\\section{First}\nText.\n\\input{sections/middle}\n\\section[Last]{The \\emph{Last} One}\\label{sec:last}\nText.',
      ),
      'sections/middle.tex': '\\section{Middle}\n\\subsection{Inside}\nText.\n',
    });
    const contents = documentContents(dir, 'main.tex');
    expect(contents.map((entry) => [entry.kind, entry.title, entry.level, entry.relPath])).toEqual([
      ['front', '', 0, 'main.tex'],
      ['heading', 'First', 1, 'main.tex'],
      ['heading', 'Middle', 1, 'sections/middle.tex'],
      ['heading', 'Inside', 2, 'sections/middle.tex'],
      ['heading', 'The Last One', 1, 'main.tex'],
    ]);
    const text = fs.readFileSync(path.join(dir, 'main.tex'), 'utf8');
    expect(text.slice(contents[1]!.from, contents[1]!.to)).toContain('\\section{First}');
  });

  it('groups places by the entry they are in, in reading order, across included files', () => {
    const dir = project({
      'main.tex': main(
        '\\section{First}\nBefore the file.\n\\input{sections/middle}\nAfter the file.\n\\section{Last}\nText.',
      ),
      'sections/middle.tex': '\\begin{tabular}{c}\na cell\n\\end{tabular}\n',
    });
    const text = fs.readFileSync(path.join(dir, 'main.tex'), 'utf8');
    const at = (words: string) => ({ words, relPath: 'main.tex', at: text.indexOf(words) });
    const contents = documentContents(dir, 'main.tex');
    const groups = groupByContents(contents, [
      at('Text.'),
      { words: 'in the bibliography', relPath: 'references.bib', at: 3 },
      at('After the file.'),
      { words: 'a cell of the included file', relPath: 'sections/middle.tex', at: 18 },
      at('Before the file.'),
    ]);
    const listed = contents.flatMap((entry, index) =>
      groups[index]!.map((place) => [entry.title, place.words]),
    );
    expect(listed).toEqual([
      ['First', 'Before the file.'],
      ['First', 'a cell of the included file'],
      ['First', 'After the file.'],
      ['Last', 'Text.'],
    ]);
  });

  it('a section that is only an included file opens that file; other text files are entries under theirs', () => {
    const dir = project({
      'main.tex': main(
        '\\section{Methods}\n\\label{sec:methods}\n\\input{methods}\n\\section{Results}\nOur results.\n\\input{more}',
      ),
      'methods.tex': 'The whole section, without a heading.\n',
      'more.tex': 'More results, without a heading.\n',
    });
    const places = documentContents(dir, 'main.tex').map((entry) => [
      entry.kind,
      entry.title,
      entry.level,
      entry.relPath,
    ]);
    expect(places).toEqual([
      ['front', '', 0, 'main.tex'],
      ['heading', 'Methods', 1, 'methods.tex'],
      ['heading', 'Results', 1, 'main.tex'],
      ['file', 'more', 2, 'more.tex'],
    ]);
  });

  it('macro, table and preamble files have no entry, but their text counts under the one they are in', () => {
    const dir = project({
      'main.tex': main('\\section{Data}\nText.\n\\input{table}', '\\input{macros}\n'),
      'macros.tex': '\\newcommand{\\x}{X}\n',
      'table.tex': '\\begin{table}\n\\begin{tabular}{l}\na\n\\end{tabular}\n\\end{table}\n',
    });
    const contents = documentContents(dir, 'main.tex');
    expect(contents.map((entry) => entry.title)).toEqual(['', 'Data']);
    expect(contents[0]!.covers.map((cover) => cover.relPath)).toContain('macros.tex');
    expect(contents[1]!.covers.map((cover) => cover.relPath)).toContain('table.tex');
  });

  it('covers every byte of every file once', () => {
    for (const [folder, rootTex] of [
      ['basic-paper', 'main.tex'],
      ['two-doc-paper', 'src/article.tex'],
      ['two-doc-paper', 'src/supplement.tex'],
    ] as const) {
      const dir = path.join(FIXTURES, folder);
      const covers = documentContents(dir, rootTex).flatMap((entry) => entry.covers);
      const files = new Set(covers.map((cover) => cover.relPath));
      expect(files.has(rootTex)).toBe(true);
      for (const relPath of files) {
        const inFile = covers
          .filter((cover) => cover.relPath === relPath)
          .sort((a, b) => a.from - b.from);
        expect(inFile[0]!.from).toBe(0);
        inFile.slice(1).forEach((cover, index) => expect(cover.from).toBe(inFile[index]!.to));
        const text = fs.readFileSync(path.join(dir, ...relPath.split('/')), 'utf8');
        expect(inFile.at(-1)!.to).toBe(text.length);
      }
    }
  });

  it('reads the files through the reader it is given', () => {
    const dir = project({ 'main.tex': main('\\section{On disk}'), 'notes.tex': 'Notes.\n' });
    const read: string[] = [];
    const reader = (file: string) => {
      read.push(path.basename(file));
      return fs.readFileSync(file, 'utf8').replace('On disk', 'In memory');
    };
    expect(documentContents(dir, 'main.tex', reader).at(-1)?.title).toBe('In memory');
    read.length = 0;
    expect(scanRootCandidates(dir, reader).map((candidate) => candidate.path)).toContain(
      'main.tex',
    );
    expect(read).toContain('main.tex');
  });
});
