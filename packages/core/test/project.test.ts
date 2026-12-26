import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ProjectError,
  blankCommentsInText,
  buildTexGraph,
  consolidateNestedPalimtex,
  createComment,
  discoverRootTex,
  ensureProjectIdentity,
  findNestedPalimtexDirs,
  findProjectRoot,
  initProject,
  readCurrentState,
  readProjectConfig,
  sha256,
  stripComments,
  stripCommentsFromText,
  updateNotesDir,
} from '@palimtex/core';
import { findTexIncludes } from '../src/project/index.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));

const tempDirs: string[] = [];

function makeTempDir(prefix = 'palimtex-proj-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('the folder for new notes (KF D134)', () => {
  function project(): string {
    const dir = makeTempDir('palimtex-notes-dir-');
    fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}');
    initProject(dir);
    return dir;
  }
  const kept = (dir: string) => readProjectConfig(dir)?.notesDir;

  it('is kept as a path inside the paper, whether it is there yet or not; empty for none', () => {
    const dir = project();
    expect(kept(dir)).toBeUndefined();
    for (const [typed, folder] of [
      ['notes', 'notes'],
      [' ./writing\\ideas/ ', 'writing/ideas'],
      [path.join(dir, 'Notes', 'new'), 'Notes/new'],
      ['.', '.'],
    ] as const) {
      expect(updateNotesDir(dir, typed)).toBe(folder);
      expect(kept(dir)).toBe(folder);
    }
    expect(updateNotesDir(dir, '  ')).toBeUndefined();
    expect(readProjectConfig(dir)).not.toHaveProperty('notesDir');
  });

  it('refuses a place outside the paper, also through a link, and PalimTeX’s own records', () => {
    const dir = project();
    updateNotesDir(dir, 'notes');
    const outside = makeTempDir('palimtex-elsewhere-');
    fs.symlinkSync(outside, path.join(dir, 'linked'));
    for (const typed of ['../notes', outside, 'linked/notes']) {
      expect(() => updateNotesDir(dir, typed)).toThrow(
        'Choose a folder inside the paper for new notes, such as notes.',
      );
    }
    expect(() => updateNotesDir(dir, 'palimtex/notes')).toThrow(
      'The palimtex folder holds PalimTeX’s records. Choose another folder for new notes.',
    );
    expect(kept(dir)).toBe('notes');
  });
});

describe('project discovery and .tex graph', () => {
  it('atomically migrates schema-1 config while preserving existing settings', () => {
    const dir = makeTempDir('palimtex-config-migration-');
    fs.mkdirSync(path.join(dir, 'palimtex'));
    const configPath = path.join(dir, 'palimtex', 'config.json');
    const legacyConfig = {
      schemaVersion: 1,
      rootTex: 'paper.tex',
      gitPolicy: 'ignore-all',
      compileMode: 'pdflatex',
      historyMode: 'per-user',
      futureField: { preserve: true },
    };
    fs.writeFileSync(configPath, `${JSON.stringify(legacyConfig, null, 2)}\n`, 'utf8');

    const migrated = ensureProjectIdentity(dir);
    expect(migrated.projectId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(migrated).toMatchObject({
      ...legacyConfig,
      schemaVersion: 2,
      retention: { recentBuilds: 10, dailyCanonicalDays: 30 },
      search: { enabled: true, maxResults: 50 },
      context: { maxEstimatedTokens: 12_000, tasksPerBatch: 20, maxTraversalDepth: 2 },
    });
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual(migrated);
    expect(
      fs.readdirSync(path.dirname(configPath)).filter((name) => name.includes('.tmp-')),
    ).toEqual([]);

    const firstBytes = fs.readFileSync(configPath, 'utf8');
    const second = ensureProjectIdentity(dir);
    expect(second.projectId).toBe(migrated.projectId);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(firstBytes);
  });

  it('strips comments while preserving escaped percent signs', () => {
    expect(stripComments('hello % world')).toBe('hello ');
    expect(stripComments('99.4\\% accuracy % real comment')).toBe('99.4\\% accuracy ');
    // 2 literal backslashes (`\\`) followed by unescaped `%`:
    expect(stripComments('\\\\% comment after escaped backslash')).toBe('\\\\');
    // 3 literal backslashes (`\\` + `\%`):
    expect(stripComments('\\\\\\% kept')).toBe('\\\\\\% kept');
    expect(stripComments('no comment')).toBe('no comment');
    expect(stripComments('100\\%')).toBe('100\\%');
  });

  it('strips every line of a whole file, not just the text before its first comment', () => {
    const text = '% header line\n\\usepackage{fontspec} % font\r\n100\\% done\n';
    expect(stripCommentsFromText(text)).toBe('\n\\usepackage{fontspec} \r\n100\\% done\n');
    // Blanking keeps every offset, so positions found in the result point into the source.
    const blanked = blankCommentsInText(text);
    expect(blanked).toBe(
      `${' '.repeat(13)}\n\\usepackage{fontspec} ${' '.repeat(6)}\r\n100\\% done\n`,
    );
    expect(blanked.indexOf('fontspec')).toBe(text.indexOf('fontspec'));
  });

  it('discovers basic-paper root and builds full 6-section graph', () => {
    const discovered = discoverRootTex(BASIC_PAPER);
    expect(discovered).toEqual({ rootTex: 'main.tex', via: 'documentclass' });

    const graph = buildTexGraph(BASIC_PAPER, discovered.rootTex);
    expect(graph.missing).toEqual([]);
    expect(graph.cycles).toEqual([]);
    expect(graph.bibFiles).toEqual(['references.bib']);
    expect(graph.graphicsPaths).toEqual(['figures/']);

    const sectionPaths = graph.files.map((f) => f.relPath);
    expect(sectionPaths).toEqual([
      'main.tex',
      'sections/introduction.tex',
      'sections/related.tex',
      'sections/methods.tex',
      'sections/results.tex',
      'sections/discussion.tex',
      'sections/conclusion.tex',
    ]);
    expect(graph.files[0]?.sha256).toBe(
      sha256(fs.readFileSync(path.join(BASIC_PAPER, 'main.tex'), 'utf8')),
    );
  });

  it('discovers root via !TEX root magic comment', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'chapter1.tex'), '% !TEX root = thesis.tex\n\\section{One}\n');
    fs.writeFileSync(
      path.join(dir, 'thesis.tex'),
      '\\documentclass{book}\n\\begin{document}\n\\end{document}\n',
    );
    fs.writeFileSync(
      path.join(dir, 'other.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\end{document}\n',
    );

    expect(discoverRootTex(dir)).toEqual({ rootTex: 'thesis.tex', via: 'magic-comment' });
  });

  it('throws ambiguous_root when multiple documentclass files exist without main.tex', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'paper_a.tex'), '\\documentclass{article}\n');
    fs.writeFileSync(path.join(dir, 'paper_b.tex'), '\\documentclass{article}\n');

    expect(() => discoverRootTex(dir)).toThrowError(ProjectError);
    try {
      discoverRootTex(dir);
    } catch (err) {
      expect(err).toBeInstanceOf(ProjectError);
      const pe = err as ProjectError;
      expect(pe.code).toBe('ambiguous_root');
      expect(pe.candidates).toEqual(['paper_a.tex', 'paper_b.tex']);
    }
  });

  it('reports missing inputs, detects cycles without infinite recursion, and ignores commented inputs', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'sec'));
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      [
        '\\documentclass{article}',
        '\\begin{document}',
        '% \\input{sec/ignored}',
        '\\input{sec/a}',
        '\\input{sec/missing}',
        '\\end{document}',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(dir, 'sec', 'a.tex'), '\\input{sec/b}\n');
    fs.writeFileSync(path.join(dir, 'sec', 'b.tex'), '\\input{sec/a}\n');

    const graph = buildTexGraph(dir, 'main.tex');
    expect(graph.files.map((f) => f.relPath)).toEqual(['main.tex', 'sec/a.tex', 'sec/b.tex']);
    expect(graph.missing).toEqual(['sec/missing.tex']);
    expect(graph.cycles).toEqual([['sec/a.tex', 'sec/b.tex', 'sec/a.tex']]);
  });

  it('follows \\input without braces as TeX reads it: the name runs to a space or the end of the line (Q44)', () => {
    const text = [
      '\\input sections/intro',
      '\\input  sections/methods.tex % the methods',
      '\\input sections/results% no space before the comment',
      'Text \\input tables/main and more text.',
      '\\input macros.def',
      '% \\input sections/commented',
      '\\inputencoding{utf8}',
      '\\inputencoding utf8',
      '\\include sections/unbraced-include',
      '\\newcommand{\\part}[1]{\\input #1}',
      '\\input{sections/braced}',
      '\\input',
      '',
    ].join('\n');
    const includes = findTexIncludes(text);
    expect(includes.map((include) => include.target)).toEqual([
      'sections/intro.tex',
      'sections/methods.tex',
      'sections/results.tex',
      'tables/main.tex',
      'macros.def',
      'sections/braced.tex',
    ]);
    expect(includes.map((include) => text.slice(include.from, include.to))).toEqual([
      '\\input sections/intro',
      '\\input  sections/methods.tex',
      '\\input sections/results',
      '\\input tables/main',
      '\\input macros.def',
      '\\input{sections/braced}',
    ]);
    expect(includes.every((include) => include.command === 'input')).toBe(true);

    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'sections'));
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\input sections/intro\n\\end{document}\n',
    );
    fs.writeFileSync(path.join(dir, 'sections', 'intro.tex'), '\\input sections/inner % nested\n');
    fs.writeFileSync(path.join(dir, 'sections', 'inner.tex'), 'Inner text.\n');
    const graph = buildTexGraph(dir, 'main.tex');
    expect(graph.files.map((file) => file.relPath)).toEqual([
      'main.tex',
      'sections/intro.tex',
      'sections/inner.tex',
    ]);
    expect(graph.missing).toEqual([]);
  });

  it('finds each include of a generated text once, in order, its spans splitting the text losslessly (Q44)', () => {
    const name = fc
      .tuple(
        fc.stringMatching(/^[a-z][a-z0-9_-]{0,7}$/),
        fc.option(fc.stringMatching(/^[a-z][a-z0-9_-]{0,7}$/), { nil: undefined }),
        fc.boolean(),
      )
      .map(([dir, file, ext]) => `${file ? `${dir}/${file}` : dir}${ext ? '.tex' : ''}`);
    const asTarget = (value: string) => (value.endsWith('.tex') ? value : `${value}.tex`);
    const fragment = fc.oneof(
      name.map((n) => ({ text: `\\input ${n}\n`, targets: [asTarget(n)] })),
      name.map((n) => ({ text: `\\input ${n} % note\n`, targets: [asTarget(n)] })),
      name.map((n) => ({ text: `\\input ${n}% note\n`, targets: [asTarget(n)] })),
      name.map((n) => ({ text: `Words \\input ${n} words.\n`, targets: [asTarget(n)] })),
      name.map((n) => ({ text: `\\input{${n}}\n`, targets: [asTarget(n)] })),
      name.map((n) => ({ text: `% \\input ${n}\n`, targets: [] as string[] })),
      name.map((n) => ({ text: `\\include ${n}\n`, targets: [] as string[] })),
      fc.constantFrom(
        { text: '\\inputencoding{utf8}\n', targets: [] as string[] },
        { text: '\\inputencoding utf8\n', targets: [] as string[] },
        { text: '\\newcommand{\\part}[1]{\\input #1}\n', targets: [] as string[] },
        { text: 'Prose with 99\\% and {braces}.\n', targets: [] as string[] },
        { text: '\n', targets: [] as string[] },
      ),
    );
    fc.assert(
      fc.property(fc.array(fragment, { maxLength: 12 }), (parts) => {
        const text = parts.map((part) => part.text).join('');
        const includes = findTexIncludes(text);
        expect(includes.map((include) => include.target)).toEqual(
          parts.flatMap((part) => part.targets),
        );
        // Ordered, disjoint spans: the gaps and the commands give back the text.
        let at = 0;
        const pieces: string[] = [];
        for (const include of includes) {
          expect(include.from).toBeGreaterThanOrEqual(at);
          expect(include.to).toBeGreaterThan(include.from);
          expect(text.slice(include.from, include.to)).toMatch(/^\\input/);
          pieces.push(text.slice(at, include.from), text.slice(include.from, include.to));
          at = include.to;
        }
        pieces.push(text.slice(at));
        expect(pieces.join('')).toBe(text);
      }),
      { numRuns: 300 },
    );
  });

  it('initializes palimtex directory without overwriting existing config and finds project root from subdirs', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'sections'));
    fs.writeFileSync(path.join(dir, 'paper.tex'), '\\documentclass{article}\n');

    const first = initProject(dir);
    expect(first.createdConfig).toBe(true);
    expect(first.config.rootTex).toBe('paper.tex');
    expect(fs.readFileSync(path.join(dir, 'palimtex', '.gitignore'), 'utf8')).toBe(
      'staging/\nstate/\nbuild/\nsnapshots/\n',
    );
    expect(fs.existsSync(path.join(dir, 'palimtex', 'history'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'palimtex', 'state'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'palimtex', 'staging', 'assets'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'palimtex', 'staging', 'sessions'))).toBe(true);

    expect(findProjectRoot(path.join(dir, 'sections'))).toBe(dir);
    expect(discoverRootTex(dir)).toEqual({ rootTex: 'paper.tex', via: 'config' });

    const second = initProject(dir, { rootTex: 'override.tex' });
    expect(second.createdConfig).toBe(false);
    expect(second.config.rootTex).toBe('paper.tex');
  });

  it('prefers outermost overarching palimtex/ root and consolidates nested palimtex/ folders', () => {
    const ws = makeTempDir('palimtex-consolidate-');
    const nested = path.join(ws, 'src');
    const secDir = path.join(nested, 'sections');
    fs.mkdirSync(secDir, { recursive: true });
    fs.writeFileSync(
      path.join(nested, 'article.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(secDir, 'intro.tex'),
      '\\section{Intro}\nSample introductory claim.\n',
      'utf8',
    );

    // Create both an overarching root store and a stray nested store
    initProject(ws, { rootTex: 'src/article.tex', historyMode: 'per-user' });
    initProject(nested, { rootTex: 'article.tex' });
    createComment(
      nested,
      { kind: 'human', name: 'tester' },
      {
        body: 'Tighten intro wording.',
        anchor: { relPath: 'sections/intro.tex', from: 16, to: 28 },
      },
    );

    // findProjectRoot must return the outermost workspace root even when nested palimtex/ exists
    expect(findProjectRoot(secDir, ws)).toBe(ws);
    expect(findNestedPalimtexDirs(ws)).toEqual([nested]);

    const res = consolidateNestedPalimtex(ws);
    expect(res.consolidatedDirs).toEqual(['src']);
    expect(res.importedEvents).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(path.join(nested, 'palimtex'))).toBe(false);
    expect(findNestedPalimtexDirs(ws)).toEqual([]);

    const state = readCurrentState(ws);
    const comments = [...state.comments.values()];
    expect(comments).toHaveLength(1);
    expect(comments[0]?.anchor.current.relPath).toBe('src/sections/intro.tex');
  });

  it('resolves nested rootTex \\input/\\include/\\import/bib/figures paths relative to the manuscript directory', () => {
    const ws = makeTempDir('palimtex-nested-graph-');
    const nested = path.join(ws, 'src');
    fs.mkdirSync(path.join(nested, 'sections', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(nested, 'figures'), { recursive: true });

    fs.writeFileSync(
      path.join(nested, 'article.tex'),
      [
        '\\documentclass{article}',
        '\\begin{document}',
        '\\input{00_abstract}',
        '\\include{sections/03_methods}',
        '\\import{sections/sub/}{04_extra}',
        '\\bibliography{refs}',
        '\\end{document}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(nested, '00_abstract.tex'), '\\section{Abstract}\nSummary.\n');
    fs.writeFileSync(
      path.join(nested, 'sections', '03_methods.tex'),
      '\\section{Methods}\n\\input{detail}\n',
    );
    fs.writeFileSync(path.join(nested, 'sections', 'detail.tex'), 'Detailed derivation.\n');
    fs.writeFileSync(
      path.join(nested, 'sections', 'sub', '04_extra.tex'),
      '\\subsection{Extra}\nAdditional results.\n',
    );
    fs.writeFileSync(path.join(nested, 'refs.bib'), '@article{k2025, title={X}}\n');

    const graph = buildTexGraph(ws, 'src/article.tex');
    expect(graph.missing).toEqual([]);
    expect(graph.cycles).toEqual([]);
    expect(graph.files.map((f) => f.relPath)).toEqual([
      'src/article.tex',
      'src/00_abstract.tex',
      'src/sections/03_methods.tex',
      'src/sections/detail.tex',
      'src/sections/sub/04_extra.tex',
    ]);
    expect(graph.bibFiles).toEqual(['src/refs.bib']);
    expect(graph.graphicsPaths).toEqual(['src/figures/']);
  });
});
