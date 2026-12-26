/**
 * The paper as the window's left side lists it (`host/paper.ts`), on copies of the fixtures,
 * and the small rules beside it: names and dates, the papers remembered between runs, and that
 * the app's stylesheet for the extension's pages names controls those pages have.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  acceptRevisions,
  addCheckpoint,
  connectTexFile,
  createComment,
  initProject,
  keepFileText,
  makeOp,
  proposeRevisions,
  resolveComment,
  setProjectRoots,
} from '@palimtex/core';
import { PaperReader, paperContents } from '../src/host/paper.js';
import { projectDocuments } from '../src/host/setup.js';
import { AppStateStore } from '../src/main/app-state.js';
import { baseName, count, dayLabel } from '../src/workbench/labels.js';
import { listedVersions } from '../src/workbench/paper-panel.js';
import { viewName } from '../src/workbench/views.js';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-app-paper-'));
const HUMAN = { kind: 'human', name: 'tester' } as const;

afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

function fixture(name: string, as: string): string {
  const folder = path.join(temp, as);
  fs.cpSync(path.join(REPO, 'tests', 'fixtures', name), folder, { recursive: true });
  return folder;
}

async function read(folder: string) {
  const reader = new PaperReader(folder);
  return reader.read(await projectDocuments(folder, reader.files));
}

/** Where `text` is in a file, as an anchor. */
function at(folder: string, relPath: string, text: string) {
  const from = fs.readFileSync(path.join(folder, ...relPath.split('/')), 'utf8').indexOf(text);
  expect(from).toBeGreaterThanOrEqual(0);
  return { relPath, from, to: from + text.length };
}

describe('the paper on the left side', () => {
  it('lists each document with its title, contents, figures and references; a project not set up too', async () => {
    const paper = await read(fixture('two-doc-paper', 'course'));
    expect(paper.setUp).toBe(false);
    expect(paper.documents.map((d) => [d.path, d.role, d.title])).toEqual([
      ['src/article.tex', 'main', 'Timing of Widget Assembly Stations'],
      ['src/supplement.tex', 'supplement', undefined],
    ]);
    const [article, supplement] = paper.documents;
    expect(article!.contents.map((place) => [place.title, place.file])).toEqual([
      ['', 'src/article.tex'],
      ['Introduction', 'src/sections/introduction.tex'],
      ['Approach', 'src/sections/approach.tex'],
      ['Findings', 'src/sections/findings.tex'],
    ]);
    expect(article!.figures.map((figure) => figure.image)).toEqual([
      'src/figures/main/diagram.png',
    ]);
    expect(supplement!.figures.map((figure) => figure.name)).toEqual([
      'curve_a.png',
      'curve_b.png',
    ]);
    expect(article!.bibliographies).toEqual([{ path: 'src/refs.bib', entries: 2 }]);
    expect(article!.versions).toEqual([]);
    expect(article!.pdf).toBeUndefined();
  });

  it('marks the sections where something waits: open comments and undecided suggestions', async () => {
    const folder = fixture('basic-paper', 'basic');
    initProject(folder, { rootTex: 'main.tex' });
    setProjectRoots(folder, [{ path: 'main.tex', role: 'main' }]);
    const methods = 'sections/methods.tex';
    createComment(folder, HUMAN, {
      body: 'Invented note.',
      anchor: at(folder, methods, 'Our formulation'),
    });
    const done = createComment(folder, HUMAN, {
      body: 'Dealt with.',
      anchor: at(folder, 'sections/results.tex', '\\section'),
    });
    resolveComment(folder, HUMAN, done.commentId);
    // A to-do about the paper as a whole is in none of its sections.
    createComment(folder, HUMAN, {
      body: 'Ask for the raw timings.',
      annotationKind: 'todo',
      anchor: { kind: 'document', relPath: 'main.tex' },
    });
    const source = fs.readFileSync(path.join(folder, 'sections', 'introduction.tex'), 'utf8');
    const word = source.indexOf('Collaborative');
    proposeRevisions(folder, HUMAN, {
      batchName: 'Words',
      origin: 'manual_suggesting',
      revisions: [
        {
          sourceOps: [
            makeOp(source, 'sections/introduction.tex', word, word + 13, 'Shared', 'replace'),
          ],
          explanation: 'Shorter',
        },
      ],
    });
    addCheckpoint(folder, HUMAN, { name: 'First draft' });
    const paper = await read(folder);
    expect(paper.setUp).toBe(true);
    const [main] = paper.documents;
    expect(main!.title).toBe('Lossless Dual-Surface Manuscript Authoring with PalimNet');
    expect(
      main!.contents
        .filter((place) => place.suggestions + place.comments > 0)
        .map((place) => [place.title, place.suggestions, place.comments]),
    ).toEqual([
      ['Introduction', 1, 0],
      ['Methodology', 0, 1],
    ]);
    expect(main!.versions.map((version) => [version.kind, version.name])).toEqual([
      ['checkpoint', 'First draft'],
    ]);
  });

  it('lists at once two texts kept as another program changed a file, and leaves room for the rest', async () => {
    const folder = fixture('two-doc-paper', 'kept');
    initProject(folder, { rootTex: 'src/article.tex' });
    addCheckpoint(folder, HUMAN, { name: 'First draft', now: new Date(2026, 10, 1) });
    for (const day of [2, 3, 4, 5])
      await keepFileText(folder, HUMAN, {
        file: path.join(folder, 'src', 'article.tex'),
        data: Buffer.from(`Invented, day ${day}.`),
        name: `Kept ${day}`,
        now: new Date(2026, 10, day),
      });
    const { versions } = (await read(folder)).documents[0]!;
    const names = (some: typeof versions) => some.map(({ name }) => name);
    expect(names(versions)).toEqual(['Kept 5', 'Kept 4', 'Kept 3', 'Kept 2', 'First draft']);
    expect(names(listedVersions(versions))).toEqual(['Kept 5', 'Kept 4', 'First draft']);
    const own = versions.at(-1)!;
    expect(names(listedVersions([own, own, own, own, own]))).toHaveLength(4);
  });

  it("counts a mark in the entry it falls in, also at a file's very end; levels start at the outermost", () => {
    const entry = (title: string, level: number, from: number, to: number) => ({
      kind: 'heading' as const,
      title,
      level,
      relPath: 'main.tex',
      from,
      to: from + 5,
      covers: [{ relPath: 'main.tex', from, to }],
    });
    const places = paperContents(
      [entry('One', 2, 0, 50), entry('Inside', 3, 50, 80), entry('Two', 2, 80, 100)],
      new Map([
        [
          'main.tex',
          [
            { kind: 'comment', at: 49 },
            { kind: 'comment', at: 50 },
            { kind: 'suggestion', at: 100 },
          ],
        ],
        ['elsewhere.tex', [{ kind: 'comment', at: 0 }]],
      ]),
      (relPath) => `src/${relPath}`,
    );
    expect(places.map((p) => [p.title, p.level, p.suggestions, p.comments, p.file])).toEqual([
      ['One', 0, 0, 1, 'src/main.tex'],
      ['Inside', 1, 0, 1, 'src/main.tex'],
      ['Two', 0, 1, 0, 'src/main.tex'],
    ]);
  });
});

describe('KF-D83 "the text you can … have the agent to link to the current main paper"', () => {
  it('v6: a new .tex file no document reads is said to be one, until it is in the paper', async () => {
    const folder = fixture('basic-paper', 'unused');
    expect((await read(folder)).unused).toEqual([]);
    fs.writeFileSync(path.join(folder, 'sections', 'limits.tex'), '');
    // A drawing of its own is no section somebody forgot.
    fs.writeFileSync(
      path.join(folder, 'figures', 'sketch.tex'),
      '\\documentclass{standalone}\\begin{document}x\\end{document}',
    );
    const limits = 'sections/limits.tex';
    expect((await read(folder)).unused).toEqual([{ file: limits }]);
    initProject(folder, { rootTex: 'main.tex' });
    const { revision } = connectTexFile(folder, HUMAN, { rootTex: 'main.tex', texFile: limits });
    expect((await read(folder)).unused).toEqual([{ file: limits, suggested: revision.revisionId }]);
    acceptRevisions(folder, HUMAN, [revision.revisionId]);
    const paper = await read(folder);
    expect(paper.unused).toEqual([]);
    expect(paper.documents[0]!.files).toContain(limits);
  });

  it('v7: a paper in a folder of a repository counts its files from the opened folder', async () => {
    const folder = path.join(temp, 'repository');
    fs.mkdirSync(folder);
    fixture('two-doc-paper', 'repository/paper');
    fs.writeFileSync(path.join(folder, 'paper', 'src', 'limits.tex'), '');
    expect((await read(folder)).unused).toEqual([{ file: 'paper/src/limits.tex' }]);
  });
});

describe('names and dates in the window', () => {
  it('writes file names, days and counts', () => {
    expect(baseName('/papers/widgets/')).toBe('widgets');
    expect(baseName('C:\\papers\\widgets')).toBe('widgets');
    const now = new Date(2026, 11, 19, 0, 30);
    expect(dayLabel(new Date(2026, 11, 19, 0, 1), now)).toBe('Today');
    expect(dayLabel(new Date(2026, 11, 18, 23, 59), now)).toBe('Yesterday');
    expect(dayLabel(new Date(2026, 11, 1), now)).toBe('1 Dec');
    expect(dayLabel(new Date(2025, 11, 1), now)).toBe('1 Dec 2025');
    expect([count(1, 'comment'), count(3, 'comment'), count(2, 'entry', 'entries')]).toEqual([
      '1 comment',
      '3 comments',
      '2 entries',
    ]);
    expect(viewName('PalimTeX: Review Threads')).toBe('Review Threads');
    expect(viewName('PalimTeX Settings (widgets)')).toBe('Settings (widgets)');
  });

  it('KF-D91 v6: names the PDF of a stored build without its record number', () => {
    expect(viewName('PDF: main · BLD-000001')).toBe('main');
    expect(viewName('PDF: manuscript.pdf')).toBe('manuscript.pdf');
    // A file's own name is its own.
    expect(viewName('BLD-000001 notes.md')).toBe('BLD-000001 notes.md');
  });
});

describe('the papers opened before', () => {
  it("keeps the folders an earlier version saved, then each paper's title and last opening", () => {
    const [first, second] = ['widgets', 'gadgets'].map((name) => {
      const folder = path.join(temp, name);
      fs.mkdirSync(folder);
      return folder;
    }) as [string, string];
    const file = path.join(temp, 'state.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ recent: [first, path.join(temp, 'gone'), 7, second], openFolders: [first] }),
    );
    const store = new AppStateStore(file);
    expect(store.recent).toEqual([{ folder: first }, { folder: second }]);
    store.addRecent(second, new Date('2026-12-18T10:00:00Z'));
    expect(store.setTitle(second, 'Timing of Gadgets')).toBe(true);
    expect(store.setTitle(second, 'Timing of Gadgets')).toBe(false);
    expect(store.setTitle(path.join(temp, 'never opened'), 'X')).toBe(false);
    // Opened again: first in the list, its title kept; the same after a restart.
    store.addRecent(second, new Date('2026-12-19T10:00:00Z'));
    expect(new AppStateStore(file).recent).toEqual([
      { folder: second, title: 'Timing of Gadgets', openedAt: '2026-12-19T10:00:00.000Z' },
      { folder: first },
    ]);
  });
});

describe("the app's stylesheet for the extension's pages", () => {
  it('names only controls the pages have', () => {
    const text = (...file: string[]) =>
      fs.readFileSync(path.join(REPO, 'packages', ...file), 'utf8');
    const pages = [
      text('webview-doc', 'src', 'webview.ts'),
      text('webview-pdf', 'src', 'webview.ts'),
      text('extension', 'src', 'sidebar', 'webview.ts'),
      text('extension', 'src', 'sidebar', 'calm-view.ts'),
    ].join('\n');
    const theme = text('app', 'src', 'webview', 'theme.css');
    const names = new Set(
      [...theme.matchAll(/\[data-(action|group|info)='([a-z-]+)'\]/g)].map(
        (m) => `${m[1]}=${m[2]}`,
      ),
    );
    expect(names.size).toBeGreaterThan(20);
    // PDF View's right-click menu names its items as it adds them; the review cards' actions
    // (`CardAction`) carry theirs, which `actionButton` gives the button.
    const named = new Set(
      [...pages.matchAll(/(?:addContextMenuItem\(\s*|\bname: )'([a-z-]+)'/g)].map((m) => m[1]),
    );
    const missing = [...names].filter((name) => {
      const [kind, value] = name.split('=') as [string, string];
      return !pages.includes(`dataset.${kind} = '${value}'`) && !named.has(value);
    });
    expect(missing).toEqual([]);
    expect(pages).toContain('button.dataset.action = action.name');
    // PDF View reads this one itself.
    expect(theme).toContain('--ptx-pdf-open-zoom: fit-width');
    expect(pages).toContain("'--ptx-pdf-open-zoom'");
    // PDF View and the review list read this one (`hasCalmLook`).
    expect(theme).toContain('--ptx-look: calm');
    expect(text('webview-doc', 'src', 'look.ts')).toContain("'--ptx-look'");
    expect(pages.split('hasCalmLook()').length).toBeGreaterThanOrEqual(3);
  });
});
