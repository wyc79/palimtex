/**
 * New paper (KF D59): the folder and files Create makes, for titles as people type them, what it
 * refuses, and that the paper compiles and opens as a set-up project.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  documentTitle,
  readProjectConfig,
  renderPdfAsync,
  scanRootCandidates,
} from '@palimtex/core';
import { PaperReader } from '../src/host/paper.js';
import { projectDocuments } from '../src/host/setup.js';
import { AppStateStore } from '../src/main/app-state.js';
import { createPaper, historyModeSetting, titleSource } from '../src/main/new-paper.js';
import { paperFolderName } from '../src/shared/new-paper.js';
import { shortPath } from '../src/workbench/labels.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-new-paper-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

function place(name: string): string {
  const parent = path.join(temp, name);
  fs.mkdirSync(parent);
  return parent;
}

/** Render PDF, as the app builds it. */
async function compile(folder: string) {
  const { ok, engine, pageCount, latexErrors } = await renderPdfAsync(folder, {});
  return { ok, engine, pageCount, latexErrors: latexErrors ?? [] };
}

const COMPILED = { ok: true, pageCount: 1, latexErrors: [] };

describe('KF-D59 "in this view there should be a button to create paper"', () => {
  it('original: a title makes a folder with a paper set up for review, and it compiles', async () => {
    const parent = place('original');
    const folder = createPaper({ parent, title: 'Timing of Widget Assembly Stations' });
    expect(folder).toBe(path.join(parent, 'timing-of-widget-assembly-stations'));
    expect(fs.readdirSync(folder).sort()).toEqual(['main.tex', 'palimtex', 'references.bib']);
    // Set up with its document, so opening it asks nothing.
    expect(readProjectConfig(folder)?.rootTex).toBe('main.tex');
    const reader = new PaperReader(folder);
    const paper = await reader.read(await projectDocuments(folder, reader.files));
    expect(paper.setUp).toBe(true);
    expect(paper.documents.map((document) => [document.path, document.title])).toEqual([
      ['main.tex', 'Timing of Widget Assembly Stations'],
    ]);
    expect(paper.documents[0]!.contents.map((entry) => entry.title)).toEqual(['', 'Introduction']);
    expect(await compile(folder)).toEqual({ ...COMPILED, engine: 'pdflatex' });
  });

  it('v1: a title with characters LaTeX gives a meaning to is shown as typed, and compiles', async () => {
    const title = 'Costs & Gains: 50% of_Widgets at $5 (#1)';
    const folder = createPaper({ parent: place('v1'), title });
    expect(path.basename(folder)).toBe('costs-gains-50-of-widgets-at-5-1');
    const source = fs.readFileSync(path.join(folder, 'main.tex'), 'utf8');
    expect(source).toContain('\\title{Costs \\& Gains: 50\\% of\\_Widgets at \\$5 (\\#1)}');
    expect(documentTitle([source])).toBe(title);
    expect(await compile(folder)).toEqual({ ...COMPILED, engine: 'pdflatex' });
  });

  it('v2: math and commands typed on purpose stay LaTeX', () => {
    expect(titleSource('Faster $k$-means_2 in \\LaTeX{}')).toBe(
      'Faster $k$-means\\_2 in \\LaTeX{}',
    );
    expect(titleSource('Between $5 and $6')).toBe('Between \\$5 and \\$6');
    expect(titleSource('An $O(n^2)$ bound & more')).toBe('An $O(n^2)$ bound \\& more');
    expect(titleSource('Already 50\\% done')).toBe('Already 50\\% done');
    expect(titleSource('A } B {')).toBe('A \\} B \\{');
    expect(titleSource('x^2 ~ y')).toBe('x\\textasciicircum{}2 \\textasciitilde{} y');
    expect(titleSource('ends with \\')).toBe('ends with \\textbackslash{}');
    expect(titleSource('  two\n lines ')).toBe('two lines');
  });

  it('v3: a title in Chinese names the folder and compiles', async () => {
    const folder = createPaper({ parent: place('v3'), title: '部件装配工位的计时' });
    expect(path.basename(folder)).toBe('部件装配工位的计时');
    expect(await compile(folder)).toEqual({ ...COMPILED, engine: 'xelatex' });
  });

  it('v4: a folder of that name is never written into', () => {
    const parent = place('v4');
    const taken = path.join(parent, 'widget-notes');
    fs.mkdirSync(taken);
    fs.writeFileSync(path.join(taken, 'main.tex'), 'kept');
    expect(() => createPaper({ parent, title: 'Widget Notes' })).toThrow(
      'There is already a folder named “widget-notes” in “v4”. Change the title or the folder.',
    );
    expect(fs.readdirSync(taken)).toEqual(['main.tex']);
    expect(fs.readFileSync(path.join(taken, 'main.tex'), 'utf8')).toBe('kept');
  });

  it('v5: a place that is gone, or a title without words, says so and leaves nothing', () => {
    const parent = place('v5');
    expect(() => createPaper({ parent: path.join(parent, 'gone'), title: 'A' })).toThrow(
      'The folder “gone” is not there any more. Choose another one.',
    );
    expect(() => createPaper({ parent, title: '   ' })).toThrow('Give the paper a title.');
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'v6: a place PalimTeX may not write in says so',
    () => {
      const parent = place('v6');
      fs.chmodSync(parent, 0o500);
      try {
        expect(() => createPaper({ parent, title: 'A' })).toThrow(
          'PalimTeX may not make a folder in “v6”. Choose another one.',
        );
      } finally {
        fs.chmodSync(parent, 0o700);
      }
    },
  );

  it('v7: folder names are short, and good on Windows too', () => {
    expect(paperFolderName('  On “Widgets”/Gadgets: A Study?  ')).toBe(
      'on-widgets-gadgets-a-study',
    );
    expect(paperFolderName('Étude des pièces')).toBe('étude-des-pièces');
    expect(paperFolderName('Faster $k$-means in \\LaTeX{}')).toBe('faster-k-means-in-latex');
    expect(paperFolderName('Con')).toBe('con-paper');
    expect(paperFolderName('???')).toBe('paper');
    expect(paperFolderName('')).toBe('');
    const long = paperFolderName('A Very Long Title about Widget Assembly '.repeat(4));
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long).toBe('a-very-long-title-about-widget-assembly-a-very-long-title');
  });

  it('v8: the history setting is followed, and the last place is offered again', () => {
    const settings = path.join(temp, 'settings.json');
    expect(historyModeSetting(settings)).toBe('per-user');
    fs.writeFileSync(settings, '{ // own\n "palimtex.historyMode": "single", }');
    expect(historyModeSetting(settings)).toBe('single');
    const folder = createPaper({ parent: place('v8'), title: 'A', historyMode: 'single' });
    expect(readProjectConfig(folder)?.historyMode).toBe('single');

    const file = path.join(temp, 'state', 'app-state.json');
    const store = new AppStateStore(file);
    expect(store.newPapersIn).toBeUndefined();
    store.setNewPapersIn(path.join(temp, 'v8'));
    expect(new AppStateStore(file).newPapersIn).toBe(path.join(temp, 'v8'));
    store.setNewPapersIn(path.join(temp, 'no-such-folder'));
    expect(new AppStateStore(file).newPapersIn).toBeUndefined();
  });

  it('v9: a made paper has one document to find, and its place is shown from the home folder', () => {
    const folder = createPaper({ parent: place('v9'), title: 'A Study' });
    expect(scanRootCandidates(folder).map((candidate) => candidate.path)).toEqual(['main.tex']);
    expect(shortPath('/Users/jane/Documents/a-study', '/Users/jane')).toBe('~/Documents/a-study');
    expect(shortPath('/Users/janet/a-study', '/Users/jane')).toBe('/Users/janet/a-study');
    expect(shortPath('C:\\Users\\jane\\a-study', 'C:\\Users\\jane')).toBe(
      'C:\\Users\\jane\\a-study',
    );
  });
});
