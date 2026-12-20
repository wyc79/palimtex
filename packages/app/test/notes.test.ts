/**
 * KF-D76: notes added by hand, and the folder's own view on the left. Making a note and copying
 * Markdown files in (nothing is ever written over, nothing goes outside the paper), the names
 * notes get, the folder as a tree, and what a file of it opens as.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findFiles } from '../src/host/files.js';
import { addNotes, createFile, createNote, notesFolder } from '../src/host/notes.js';
import { projectDocuments } from '../src/host/setup.js';
import { DocumentRegistry, languageIdFor } from '../src/host/vscode/documents.js';
import { Uri } from '../src/host/vscode/types.js';
import {
  isPicture,
  newFileHint,
  newFilePath,
  noteFileName,
  noteName,
} from '../src/shared/open-with.js';
import { fileKind } from '../src/shared/project-files.js';
import { folderTree, type Folder } from '../src/workbench/files-panel.js';
import { PictureCache } from '../src/workbench/pictures.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-notes-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));
let count = 0;
let paper: string;
const write = (relPath: string, text = 'x') => {
  const file = path.join(paper, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const read = (relPath: string) => fs.readFileSync(path.join(paper, relPath), 'utf8');

beforeEach(() => {
  paper = path.join(temp, `paper-${++count}`);
  write('main.tex', '\\documentclass{article}\\begin{document}x\\end{document}');
});

describe('KF-D76 "add a functionality to like add a MD file on user’s own, like manually"', () => {
  it('original: a name makes a note with that heading, where the paper’s notes are', async () => {
    expect(await notesFolder(paper)).toBe('');
    expect(await createNote(paper, 'Reading list', await notesFolder(paper))).toBe(
      'Reading list.md',
    );
    expect(read('Reading list.md')).toBe('# Reading list\n\n');
    write('Notes/first.md');
    expect(await notesFolder(paper)).toBe('Notes');
    expect(await createNote(paper, 'Plan.md', 'Notes')).toBe('Notes/Plan.md');
    expect(read('Notes/Plan.md')).toBe('# Plan\n\n');
    const found = await projectDocuments(paper);
    expect(found.notesFolder).toBe('Notes');
    expect([...found.notes].sort()).toEqual(['Notes/Plan.md', 'Notes/first.md', 'Reading list.md']);
  });

  it('v1: a note that is there is never written over, and the person is told', async () => {
    write('plan.md', 'mine');
    await expect(createNote(paper, 'plan', '')).rejects.toThrow(
      'There is already a “plan.md” in the paper’s folder. Choose another name.',
    );
    expect(read('plan.md')).toBe('mine');
    await expect(createNote(paper, ' . ', '')).rejects.toThrow('Give the note a name.');
  });

  it('v2: any words make a name every system takes', () => {
    expect(noteFileName('What: a/b "c"?')).toBe('What a b c.md');
    expect(noteFileName('  ../../etc/passwd ')).toBe('etc passwd.md');
    expect(noteFileName('con')).toBe('con note.md');
    expect(noteFileName('读书笔记')).toBe('读书笔记.md');
    expect(noteFileName('notes.markdown')).toBe('notes.md');
    expect(noteFileName('v1.2 plan')).toBe('v1.2 plan.md');
    expect(noteFileName('...')).toBe('');
    expect(noteName('x'.repeat(200))).toHaveLength(80);
  });

  it('v3: files from elsewhere are copied in beside the notes, under a free name', async () => {
    const elsewhere = path.join(temp, `elsewhere-${count}`);
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'plan.md'), 'theirs');
    write('notes/plan.md', 'mine');
    const inside = write('notes/inside.md', 'inside');
    const sources = [path.join(elsewhere, 'plan.md'), path.join(elsewhere, 'plan.md'), inside];
    expect(await addNotes(paper, sources, 'notes')).toEqual([
      'notes/plan 2.md',
      'notes/plan 3.md',
      'notes/inside.md',
    ]);
    expect(read('notes/plan.md')).toBe('mine');
    expect(read('notes/plan 2.md')).toBe('theirs');
    expect(fs.readdirSync(path.join(paper, 'notes')).sort()).toEqual([
      'inside.md',
      'plan 2.md',
      'plan 3.md',
      'plan.md',
    ]);
    // The one copied stays where it was.
    expect(fs.readFileSync(path.join(elsewhere, 'plan.md'), 'utf8')).toBe('theirs');
  });

  it('v4: only Markdown comes in, and nothing is made outside the paper', async () => {
    const other = path.join(temp, 'other.sh');
    fs.writeFileSync(other, 'x');
    await expect(addNotes(paper, [other], '')).rejects.toThrow(
      '“other.sh” is not a Markdown file.',
    );
    await expect(createNote(paper, 'x', '../elsewhere')).rejects.toThrow('not in this paper');
    await expect(createNote(paper, 'x', 'gone')).rejects.toThrow('could not be made in “gone”');
  });
});

describe('KF-D83 "ability to create new files … name it whatever and whatever format"', () => {
  it('original: the name typed is the file made, empty, and it is in the list at once', async () => {
    for (const name of ['plot.py', 'limits.tex', 'to do.txt', 'Makefile', 'run.config.yaml']) {
      expect(await createFile(paper, name, '')).toBe(name);
      expect(read(name)).toBe('');
    }
    expect((await findFiles(paper)).files).toEqual(
      expect.arrayContaining(['plot.py', 'limits.tex', 'to do.txt', 'Makefile']),
    );
  });

  it('v1: a slash makes the folders in between; a folder’s own menu makes it there', async () => {
    expect(await createFile(paper, 'scripts/plots/rise.py', '')).toBe('scripts/plots/rise.py');
    expect(await createFile(paper, 'raw\\day 1.csv', 'data')).toBe('data/raw/day 1.csv');
    expect(read('data/raw/day 1.csv')).toBe('');
  });

  it('v2: nothing is written over, and the person is told', async () => {
    write('sections/limits.tex', 'mine');
    await expect(createFile(paper, 'limits.tex', 'sections')).rejects.toThrow(
      'There is already a “limits.tex” in “sections”. Choose another name.',
    );
    await expect(createFile(paper, 'sections', '')).rejects.toThrow(
      'There is already a “sections” in the paper’s folder. Choose another name.',
    );
    expect(read('sections/limits.tex')).toBe('mine');
    await expect(createFile(paper, 'main.tex/inside.tex', '')).rejects.toThrow('could not be made');
  });

  it('v3: a name is kept as typed but for what no system takes; it never leaves the paper', async () => {
    expect(newFilePath(' my plot.v2.py ')).toBe('my plot.v2.py');
    expect(newFilePath('图表/图1.py')).toBe('图表/图1.py');
    expect(newFilePath('a: b?.py')).toBe('a b .py');
    expect(newFilePath('.latexmkrc')).toBe('.latexmkrc');
    expect(newFilePath('notes. ')).toBe('notes');
    expect(newFilePath('con.py')).toBe('con_.py');
    expect(newFilePath('../../etc/passwd')).toBe('etc/passwd');
    expect(newFilePath('/tmp/x.py')).toBe('tmp/x.py');
    // Not named yet.
    for (const typed of ['', '  ', '...', 'scripts/', '..']) expect(newFilePath(typed)).toBe('');
    await expect(createFile(paper, 'scripts/', '')).rejects.toThrow('Give the file a name.');
    await expect(createFile(paper, 'x.py', '../elsewhere')).rejects.toThrow('not in this paper');
  });

  it('v10: while it is typed, a name with no ending or one no list shows says so', () => {
    expect(newFileHint('scripts/plot.py')).toBe('');
    expect(newFileHint('v1.2/plan')).toBe('An ending says what it is: .md, .tex, .py');
    expect(newFileHint('.latexmkrc')).toBe('Names that start with a dot are not listed here');
  });

  it('v11: scripts have their colours, by the names VS Code has for them', () => {
    expect(['a.py', 'b.R', 'c.sh', 'd.yml', 'e.tex', 'f.txt', 'g'].map(languageIdFor)).toEqual([
      'python',
      'r',
      'shellscript',
      'yaml',
      'latex',
      'plaintext',
      'plaintext',
    ]);
  });

  it('v4: an empty picture or PDF would be a broken one, and PalimTeX’s records are its own', async () => {
    for (const name of ['figure.png', 'paper.pdf']) {
      await expect(createFile(paper, name, '')).rejects.toThrow(
        `“${name}” cannot start empty: make it in an app that draws, then put it in this folder.`,
      );
    }
    write('palimtex/config.json', '{}');
    await expect(createFile(paper, 'palimtex/state/x.txt', '')).rejects.toThrow(
      'The “palimtex” folder holds PalimTeX’s records. Choose another folder.',
    );
    await expect(createFile(paper, 'x.txt', 'palimtex')).rejects.toThrow('PalimTeX’s records');
    expect(fs.existsSync(path.join(paper, 'palimtex/state'))).toBe(false);
  });

  it('v5: text of any kind is there for the agent: scripts as scripts, the rest as data', () => {
    const kinds = (files: string[]) => files.map(fileKind);
    expect(kinds(['a.tex', 'b.md'])).toEqual(['paper', 'paper']);
    expect(kinds(['a.py', 'b.js', 'c.ts', 'd.cpp', 'e.h', 'f.lua', 'Makefile'])).toEqual(
      Array(7).fill('script'),
    );
    expect(kinds(['a.txt', 'b.toml', 'c.rst', 'd.xml', 'plan', 'data/README'])).toEqual(
      Array(6).fill('data'),
    );
    expect(kinds(['a.png', 'b.pdf', 'c.zip', 'd.docx'])).toEqual(Array(4).fill(undefined));
  });
});

describe('KF-D76 "a folder structure view that is separate on the left"', () => {
  /** The tree as lines, two spaces a level. */
  const outline = (folder: Folder, level = 0): string[] => [
    ...folder.folders.flatMap((inner) => [
      `${'  '.repeat(level)}${inner.name}/`,
      ...outline(inner, level + 1),
    ]),
    ...folder.files.map((file) => `${'  '.repeat(level)}${file.split('/').at(-1)}`),
  ];

  it('original: folders first, in the order people count, PalimTeX’s own last', () => {
    const files = [
      ...['main.tex', 'refs.bib', 'palimtex/state/events.jsonl', 'figures/fig10.png'],
      ...['figures/fig2.png', 'figures/raw/a.csv', 'notes/plan.md', 'rendered_pdfs/main.pdf'],
      'sections/one/intro.tex',
    ];
    const lines = [
      'figures/',
      '  raw/',
      '    a.csv',
      '  fig2.png',
      '  fig10.png',
      'notes/',
      '  plan.md',
      'sections/',
      '  one/',
      '    intro.tex',
      'palimtex/',
      '  state/',
      '    events.jsonl',
      'rendered_pdfs/',
      '  main.pdf',
      'main.tex',
      'refs.bib',
    ];
    expect(outline(folderTree(files))).toEqual(lines);
    // As Windows writes the paths.
    expect(outline(folderTree(files.map((file) => file.replaceAll('/', '\\'))))).toEqual(lines);
    expect(outline(folderTree([]))).toEqual([]);
  });

  it('v1: pictures are shown, and a file that is no text says so instead of opening as one', async () => {
    expect(['a.png', 'b.JPG', 'c.svg', 'd.heic'].every(isPicture)).toBe(true);
    expect(['a.pdf', 'b.tex', 'png', 'c.png.md'].some(isPicture)).toBe(false);
    const registry = new DocumentRegistry();
    const report = write('report.docx', 'PK\u0003\u0004\u0000\u0000');
    await expect(registry.open(Uri.file(report))).rejects.toThrow(
      'report.docx is not a text file.',
    );
    expect(registry.all).toEqual([]);
    const doc = await registry.open(Uri.file(write('data.csv', 'a,b\n1,2\n')));
    expect(doc.getText()).toBe('a,b\n1,2\n');
    registry.dispose();
  });

  it('v2: a picture is read once, and again after a file changed beside it', async () => {
    const load = vi.fn(async (relPath: string) =>
      relPath === 'gone.png' ? Promise.reject(new Error('gone')) : `data:${relPath}`,
    );
    const pictures = new PictureCache(load, (relPath) => path.join('/paper', relPath), 2);
    expect(await pictures.get('figures/a.png')).toBe('data:figures/a.png');
    expect(await pictures.get('figures/a.png')).toBe('data:figures/a.png');
    expect(load).toHaveBeenCalledTimes(1);
    expect(pictures.forget([path.join('/paper', 'notes')])).toBe(false);
    expect(pictures.forget([path.join('/paper', 'figures')])).toBe(true);
    await pictures.get('figures/a.png');
    expect(load).toHaveBeenCalledTimes(2);
    expect(await pictures.get('gone.png')).toBeUndefined();
    // Only so many are kept: the one read first goes.
    await pictures.get('b.png');
    await pictures.get('figures/a.png');
    expect(load).toHaveBeenCalledTimes(5);
  });
});

describe('KF-D80 "a large overarching repo… and this paper is only part of the folder"', () => {
  beforeEach(() => {
    fs.rmSync(path.join(paper, 'main.tex'));
    write('paper/main.tex', '\\documentclass{article}\\begin{document}x\\end{document}');
    write('paper/figures/crumb.png');
    write('scripts/plot_crumb.py');
    for (let i = 0; i < 60; i++) write(`data/a/t${i}.csv`);
    for (let i = 0; i < 40; i++) write(`data/b/t${i}.csv`);
    write('data/b/readme.md');
  });
  const slashes = (files: string[]) => files.map((file) => file.split(path.sep).join('/'));

  it('original: data never crowds out the paper, its pictures and the scripts', async () => {
    const { files, left } = await findFiles(paper, 50);
    expect(slashes(files)).toEqual(
      expect.arrayContaining([
        'data/b/readme.md',
        'paper/figures/crumb.png',
        'paper/main.tex',
        'scripts/plot_crumb.py',
      ]),
    );
    expect(files.length).toBeLessThanOrEqual(51);
    // Nothing is left out without a word.
    expect(Object.keys(left)).toEqual(['data/a', 'data/b']);
    expect(files.length + left['data/a']! + left['data/b']!).toBe(104);
    const tree = folderTree(files, left);
    expect(tree.folders[0]!.folders.map(({ path, left }) => [path, left])).toEqual(
      Object.entries(left),
    );
    expect(tree.left).toBeUndefined();
  });

  it('v1: every file is listed when there is room, in the order of the folders', async () => {
    const { files, left } = await findFiles(paper);
    expect([files.length, left]).toEqual([104, {}]);
    expect(slashes(files).filter((file) => !file.startsWith('data/'))).toEqual([
      'paper/figures/crumb.png',
      'paper/main.tex',
      'scripts/plot_crumb.py',
    ]);
  });

  it('v2: new notes go beside the paper, or where the repository has its notes', async () => {
    const folderOfNotes = async () => (await projectDocuments(paper)).notesFolder;
    expect(await folderOfNotes()).toBe('paper');
    write('notes/meeting.md');
    expect(await folderOfNotes()).toBe('notes');
    write('paper/Notes/plan.md');
    expect(await folderOfNotes()).toBe('paper/Notes');
    expect(await createNote(paper, 'Rise', 'paper/Notes')).toBe('paper/Notes/Rise.md');
  });
});
