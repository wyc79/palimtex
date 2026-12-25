import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  ProjectError,
  acceptRevisions,
  anchorPdfSelectionToSource,
  buildTexGraph,
  connectTexFile,
  discoverRootTex,
  findRootTexForFile,
  initProject,
  listProjectRoots,
  readCurrentState,
  rejectRevision,
  scanRootCandidates,
  setProjectRoots,
  texFileSuggestion,
  verifyProject,
} from '@palimtex/core';
import { SAVE_DRAFT_PREFIX, listShadowTreeSync } from '../src/verify/shadow-tree.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function write(root: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

const doc = (body: string, preamble = '') =>
  `\\documentclass{article}\n${preamble}\\begin{document}\n${body}\n\\end{document}\n`;

/** A main manuscript and a separate supplement, neither included by the other. */
function makeTwoDocProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-roots-'));
  tempDirs.push(root);
  write(
    root,
    'src/article.tex',
    doc('Main text.\n\\input{sections/findings}\nSee Supplementary Figure S2 and Table S3.'),
  );
  write(root, 'src/sections/findings.tex', 'Findings here.\\label{sec:findings}\n');
  write(
    root,
    'src/supplement.tex',
    doc(
      [
        '\\begin{figure}\\caption{Time per station.}\\label{fig:s1}\\end{figure}',
        '\\begin{figure}\\caption{Error rate.}\\label{fig:s2}\\end{figure}',
        '\\begin{table}\\caption{Settings.}\\label{tab:s1}\\end{table}',
      ].join('\n'),
    ),
  );
  write(root, 'src/backup_old/article_old.tex', doc('Old copy.'));
  write(root, 'notes/standalone.tex', doc('A note.'));
  return root;
}

describe('main and supplementary documents (M1, #9, P5)', () => {
  it('finds every document with \\documentclass in subfolders and suggests a role', () => {
    const root = makeTwoDocProject();
    const candidates = scanRootCandidates(root);
    expect(candidates.map((c) => [c.path, c.suggestedRole])).toEqual([
      ['notes/standalone.tex', 'ignore'],
      ['src/article.tex', 'main'],
      ['src/backup_old/article_old.tex', 'ignore'],
      ['src/supplement.tex', 'supplement'],
    ]);
  });

  it('records the chosen roots, keeps rootTex as the main one, and lists them back', () => {
    const root = makeTwoDocProject();
    initProject(root, { rootTex: 'src/article.tex' });
    expect(listProjectRoots(root)).toEqual([{ path: 'src/article.tex', role: 'main' }]);
    setProjectRoots(root, [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ]);
    expect(listProjectRoots(root).map((r) => [r.path, r.role])).toEqual([
      ['src/article.tex', 'main'],
      ['src/supplement.tex', 'supplement'],
    ]);
    expect(discoverRootTex(root).rootTex).toBe('src/article.tex');
  });

  it('refuses roots that do not exist or a list without a main document', () => {
    const root = makeTwoDocProject();
    initProject(root, { rootTex: 'src/article.tex' });
    expect(() => setProjectRoots(root, [{ path: 'missing.tex', role: 'main' }])).toThrow(
      /missing\.tex/,
    );
    expect(() =>
      setProjectRoots(root, [{ path: 'src/supplement.tex', role: 'supplement' }]),
    ).toThrow(/at least one main/);
  });

  it('never offers an exported submission copy as a document, and builds leave it out', () => {
    const root = makeTwoDocProject();
    write(root, 'submission/journal-2026-12-01/article.tex', doc('Flattened copy.'));
    write(root, 'submission/journal-2026-12-01/supplement.tex', doc('Flattened supplement.'));
    write(root, 'submissions/Conference-2026-11-02/supplement.tex', doc('An older copy.'));
    const byPath = new Map(scanRootCandidates(root).map((c) => [c.path, c]));
    for (const copy of [
      'submission/journal-2026-12-01/article.tex',
      'submission/journal-2026-12-01/supplement.tex',
      'submissions/Conference-2026-11-02/supplement.tex',
    ]) {
      expect(byPath.get(copy)).toMatchObject({
        suggestedRole: 'ignore',
        reason: 'submission copy',
      });
    }
    expect(byPath.get('src/article.tex')?.suggestedRole).toBe('main');
    expect(byPath.get('src/supplement.tex')?.suggestedRole).toBe('supplement');
    expect(listShadowTreeSync(root).skippedDirs).toEqual(
      expect.arrayContaining(['submission', 'submissions']),
    );
  });

  it('builds leave out a file the desktop app is just saving, which is gone before it is copied', () => {
    const root = makeTwoDocProject();
    write(root, `src/${SAVE_DRAFT_PREFIX}1a2b3c4d.tmp`, doc('Half a text'));
    const { files } = listShadowTreeSync(root);
    expect(files).toContain(path.join('src', 'article.tex'));
    expect(files.filter((file) => file.includes(SAVE_DRAFT_PREFIX))).toEqual([]);
  });

  it('does not set a project up on a root file that does not exist (P5)', () => {
    const root = makeTwoDocProject();
    expect(() => initProject(root, { rootTex: 'main.tex' })).toThrow(ProjectError);
    expect(fs.existsSync(path.join(root, 'palimtex'))).toBe(false);
  });
});

describe('verify across main and supplementary documents (M2)', () => {
  function setUp(): string {
    const root = makeTwoDocProject();
    initProject(root, { rootTex: 'src/article.tex' });
    setProjectRoots(root, [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ]);
    return root;
  }

  it('checks every document and tags findings with the document they came from', () => {
    const root = setUp();
    write(root, 'src/supplement.tex', doc('Broken \\ref{fig:nowhere}.'));
    const report = verifyProject(root);
    const broken = report.findings.filter((f) => f.code === 'BROKEN_REF');
    expect(broken).toHaveLength(1);
    expect(broken[0]!.details).toMatchObject({ rootTex: 'src/supplement.tex' });
    expect(report.summary.documents?.map((d) => d.rootTex)).toEqual([
      'src/article.tex',
      'src/supplement.tex',
    ]);
  });

  it('flags typed supplement references beyond what the supplement contains', () => {
    const root = setUp();
    const report = verifyProject(root);
    const out = report.findings.filter((f) => f.code === 'SUPPLEMENT_REF_OUT_OF_RANGE');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      severity: 'warning',
      relPath: 'src/article.tex',
      details: { kind: 'table', number: 3, available: 1 },
    });
    expect(out[0]!.message).toContain('Table S3');
  });

  it('accepts \\ref into the supplement only with \\externaldocument', () => {
    const root = setUp();
    write(root, 'src/article.tex', doc('See Figure~\\ref{fig:s2}.\n\\input{sections/findings}'));
    const without = verifyProject(root).findings.filter((f) => f.code === 'BROKEN_REF');
    expect(without).toHaveLength(1);
    expect(without[0]!.message).toContain('\\externaldocument');

    write(
      root,
      'src/article.tex',
      doc(
        'See Figure~\\ref{fig:s2}.\n\\input{sections/findings}',
        '\\externaldocument{supplement}\n',
      ),
    );
    expect(verifyProject(root).findings.filter((f) => f.code === 'BROKEN_REF')).toEqual([]);
  });
});

describe('a document that keeps only its latest PDF (#8)', () => {
  it('renders into the render folder without archiving versions', async () => {
    const { fileURLToPath } = await import('node:url');
    const { listPdfBuilds, renderPdf, updateProjectRoot } = await import('@palimtex/core');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-latest-only-'));
    tempDirs.push(dir);
    fs.cpSync(fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url)), dir, {
      recursive: true,
    });
    initProject(dir, { rootTex: 'main.tex' });
    updateProjectRoot(dir, 'main.tex', { history: 'latest-only' });
    expect(listProjectRoots(dir)).toEqual([
      { path: 'main.tex', role: 'main', history: 'latest-only' },
    ]);

    const first = renderPdf(dir, { mode: 'canonical' });
    const second = renderPdf(dir, { mode: 'canonical' });
    expect([first.ok, second.ok]).toEqual([true, true]);
    expect(second.buildId).toBeUndefined();
    expect(listPdfBuilds(dir)).toEqual([]);
    const latest = path.join(dir, 'rendered_pdfs', 'main.pdf');
    expect(second.pdfPath).toBe(latest);
    expect(fs.existsSync(latest)).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'rendered_pdfs'))).toEqual(['main.pdf']);
    expect(fs.existsSync(path.join(dir, 'palimtex', 'build', 'archive'))).toBe(false);

    updateProjectRoot(dir, 'main.tex', { history: 'archive' });
    expect(listProjectRoots(dir)).toEqual([{ path: 'main.tex', role: 'main' }]);
    expect(renderPdf(dir, { mode: 'canonical' }).buildId).toBeDefined();
  }, 120000);
});

describe('connecting .bib files to a document (#7)', () => {
  async function setUp(bibliographyLine: string) {
    const core = await import('@palimtex/core');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-bib-'));
    tempDirs.push(root);
    write(root, 'tex/main.tex', doc(`Text \\cite{a2020}.\n${bibliographyLine}`));
    write(root, 'tex/refs.bib', '@article{a2020, title={A}, year={2020}}\n');
    write(root, 'tex/extra/more.bib', '@article{b2021, title={B}, year={2021}}\n');
    initProject(root, { rootTex: 'tex/main.tex' });
    return { root, core };
  }

  it('suggests adding the file to \\bibliography and treats it as connected', async () => {
    const { root, core } = await setUp('\\bibliography{refs}');
    expect(core.discoverProjectBibliography(root).unregisteredBibFiles).toEqual([
      'tex/extra/more.bib',
    ]);
    const proposed = core.connectBibliographyFiles(
      root,
      { kind: 'human', name: 'me' },
      {
        rootTex: 'tex/main.tex',
        bibFiles: ['tex/extra/more.bib'],
      },
    );
    const op = proposed.revisions[0]!.sourceOps[0]!;
    expect(op.relPath).toBe('tex/main.tex');
    expect(op.replacement).toBe('\\bibliography{refs,extra/more}');
    expect(core.getProjectRootConfig(root, 'tex/main.tex')?.bib).toEqual(['tex/extra/more.bib']);
    const bib = core.discoverProjectBibliography(root);
    expect(bib.unregisteredBibFiles).toEqual([]);
    expect(bib.registeredBibFiles).toContain('tex/extra/more.bib');
  });

  it('adds an \\addbibresource line for biblatex documents', async () => {
    const { root, core } = await setUp('\\addbibresource{refs.bib}');
    const proposed = core.connectBibliographyFiles(
      root,
      { kind: 'human', name: 'me' },
      {
        rootTex: 'tex/main.tex',
        bibFiles: ['tex/extra/more.bib'],
      },
    );
    expect(proposed.revisions[0]!.sourceOps[0]!.replacement).toBe(
      '\\addbibresource{refs.bib}\n\\addbibresource{extra/more.bib}',
    );
  });

  it('keeps Windows line endings when adding an \\addbibresource line', async () => {
    const { root, core } = await setUp('\\addbibresource{refs.bib}');
    const file = path.join(root, 'tex', 'main.tex');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
    const proposed = core.connectBibliographyFiles(
      root,
      { kind: 'human', name: 'me' },
      { rootTex: 'tex/main.tex', bibFiles: ['tex/extra/more.bib'] },
    );
    expect(proposed.revisions[0]!.sourceOps[0]!.replacement).toBe(
      '\\addbibresource{refs.bib}\r\n\\addbibresource{extra/more.bib}',
    );
  });

  it('explains when the document has no bibliography command to extend', async () => {
    const { root, core } = await setUp('');
    expect(() =>
      core.connectBibliographyFiles(
        root,
        { kind: 'human', name: 'me' },
        {
          rootTex: 'tex/main.tex',
          bibFiles: ['tex/extra/more.bib'],
        },
      ),
    ).toThrow(/no \\bibliography or \\addbibresource/i);
  });
});

describe('KF-D83 "have the agent to link to the current main paper": a new .tex file added to a document', () => {
  const me = { kind: 'human', name: 'me' } as const;
  /** A project whose main document is `text`, with an empty file nothing reads yet. */
  function withNewFile(text: string, texFile = 'tex/sections/limits.tex') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-connect-'));
    tempDirs.push(root);
    write(root, 'tex/main.tex', text);
    write(root, 'tex/sections/one.tex', 'One.\n');
    write(root, texFile, '');
    initProject(root, { rootTex: 'tex/main.tex' });
    const connect = (actor: EventActor = me) =>
      connectTexFile(root, actor, { rootTex: 'tex/main.tex', texFile });
    /** The main document once the suggestion is accepted. */
    const accepted = () => {
      const { revision } = connect();
      acceptRevisions(root, me, [revision.revisionId]);
      return fs.readFileSync(path.join(root, 'tex/main.tex'), 'utf8');
    };
    return { root, connect, accepted };
  }

  it('original: it is suggested after the last section the document reads, before its references', () => {
    const text = doc('\\input{sections/one} % the first\n\n\\bibliography{refs}');
    const { root, connect, accepted } = withNewFile(text);
    const { revision, suggestedBefore } = connect();
    expect(suggestedBefore).toBe(false);
    expect(revision.status).toBe('pending');
    expect(fs.readFileSync(path.join(root, 'tex/main.tex'), 'utf8')).toBe(text);
    expect(accepted()).toBe(
      doc('\\input{sections/one} % the first\n\\input{sections/limits}\n\n\\bibliography{refs}'),
    );
    expect(buildTexGraph(root, 'tex/main.tex').files.map((file) => file.relPath)).toContain(
      'tex/sections/limits.tex',
    );
  });

  it('v1: asked twice, it is the same suggestion, also when the agent made the first', () => {
    const { root, connect } = withNewFile(doc('\\input{sections/one}'));
    const first = connect({ kind: 'agent', name: 'agent' });
    const again = connect();
    expect(again.revision.revisionId).toBe(first.revision.revisionId);
    expect(again.suggestedBefore).toBe(true);
    const waiting = (texFile: string) =>
      texFileSuggestion(readCurrentState(root), 'tex/main.tex', texFile);
    expect(waiting('tex/sections/limits.tex')).toBe(first.revision.revisionId);
    expect(waiting('tex/sections/one.tex')).toBeUndefined();
    rejectRevision(root, me, first.revision.revisionId, 'Not here.');
    expect(waiting('tex/sections/limits.tex')).toBeUndefined();
    expect(connect().suggestedBefore).toBe(false);
  });

  it('v2: it is read as the sections beside it are, with the file’s line endings', () => {
    const chapters = doc('  \\include{sections/one}\n\\appendix\n\\input{sections/one}');
    expect(withNewFile(chapters.replace(/\n/g, '\r\n')).accepted()).toBe(
      doc(
        '  \\include{sections/one}\n  \\include{sections/limits}\n\\appendix\n\\input{sections/one}',
      ).replace(/\n/g, '\r\n'),
    );
  });

  it('v3: a document that reads no section gets it after its text', () => {
    expect(withNewFile(doc('Text.\n\n\\printbibliography')).accepted()).toBe(
      doc('Text.\n\n\\input{sections/limits}\n\n\\printbibliography'),
    );
    expect(withNewFile(doc('Text.')).accepted()).toBe(doc('Text.\n\n\\input{sections/limits}'));
    expect(
      withNewFile('\\documentclass{article}\\begin{document}x\\end{document}').accepted(),
    ).toBe(
      '\\documentclass{article}\\begin{document}x\n\n\\input{sections/limits}\n\\end{document}',
    );
  });

  it('v4: what a table, the preamble or a comment reads is no place for a section', () => {
    const text = doc(
      '\\input{sections/one}\n\\begin{table}\n\\input{tables/a}\n\\end{table}\n% \\input{sections/old}',
      '\\input{macros}\n',
    );
    expect(withNewFile(text).accepted()).toBe(
      text.replace('{sections/one}\n', '{sections/one}\n\\input{sections/limits}\n'),
    );
  });

  it('v5: a file the document reads already, or a document with no body, is refused in words', () => {
    const { root } = withNewFile(doc('\\input{sections/one}'));
    expect(() =>
      connectTexFile(root, me, { rootTex: 'tex/main.tex', texFile: 'tex/sections/one.tex' }),
    ).toThrow('tex/main.tex reads tex/sections/one.tex already.');
    expect(() => withNewFile('Only text.').connect()).toThrow(
      'tex/main.tex has no \\begin{document} to add it after.',
    );
  });
});

describe('independent documents in one folder: two canonical resumes and a tailored copy', () => {
  const RESUMES = fileURLToPath(new URL('../../../tests/fixtures/resume-set', import.meta.url));
  const A = 'fictional_resume.tex';
  const B = 'fictional_project_management_canonical.tex';
  const T = 'fictional_resume_tailored.tex';

  function resumeFolder(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-resumes-'));
    tempDirs.push(dir);
    fs.cpSync(RESUMES, dir, { recursive: true });
    return dir;
  }

  it('suggests every resume as its own document and the tailored one as latest-only', () => {
    const dir = resumeFolder();
    expect(
      scanRootCandidates(dir).map((c) => [c.path, c.suggestedRole, c.suggestedHistory]),
    ).toEqual([
      [B, 'main', undefined],
      [T, 'main', 'latest-only'],
      [A, 'main', undefined],
    ]);
  });

  it('records several main documents; rootTex follows the first', () => {
    const dir = resumeFolder();
    initProject(dir, { rootTex: A });
    setProjectRoots(dir, [
      { path: A, role: 'main' },
      { path: B, role: 'main' },
      { path: T, role: 'main', history: 'latest-only' },
    ]);
    expect(listProjectRoots(dir)).toEqual([
      { path: A, role: 'main' },
      { path: B, role: 'main' },
      { path: T, role: 'main', history: 'latest-only' },
    ]);
    expect(discoverRootTex(dir).rootTex).toBe(A);
    const report = verifyProject(dir);
    expect(report.summary.documents?.map((d) => d.rootTex)).toEqual([A, B, T]);
    expect(report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  });
});

describe("one resolver for a file's root document", () => {
  function tempProject(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-file-root-'));
    tempDirs.push(root);
    return root;
  }

  it('finds the supplement for a file only it includes, even when both documents open with a comment', () => {
    const root = tempProject();
    write(root, 'main.tex', `% Main manuscript\n${doc('\\input{intro}')}`);
    write(root, 'supp.tex', `% Supplementary material\n${doc('\\input{extra}')}`);
    write(root, 'intro.tex', 'Intro.\n');
    write(root, 'extra.tex', 'Extra.\n');
    expect(findRootTexForFile(root, path.join(root, 'extra.tex'))).toEqual({
      compileRoot: root,
      rootTex: 'supp.tex',
      relPath: 'supp.tex',
    });
    expect(findRootTexForFile(root, path.join(root, 'intro.tex'))?.relPath).toBe('main.tex');
  });

  it('prefers a configured document whose inputs include the file over the nearest document', () => {
    const root = tempProject();
    write(root, 'main.tex', doc('\\input{sections/intro}'));
    write(root, 'sections/intro.tex', 'Intro.\n');
    write(root, 'sections/extra.tex', 'Extra.\n');
    write(root, 'supp/supplement.tex', doc('\\input{../sections/extra}'));
    initProject(root, { rootTex: 'main.tex' });
    setProjectRoots(root, [
      { path: 'main.tex', role: 'main' },
      { path: 'supp/supplement.tex', role: 'supplement' },
    ]);
    expect(findRootTexForFile(root, path.join(root, 'sections', 'extra.tex'))).toEqual({
      compileRoot: path.join(root, 'supp'),
      rootTex: 'supplement.tex',
      relPath: 'supp/supplement.tex',
    });
    expect(findRootTexForFile(root, path.join(root, 'sections', 'intro.tex'))?.relPath).toBe(
      'main.tex',
    );
  });

  it('follows a % !TEX root comment when no configured document includes the file', () => {
    const root = tempProject();
    write(root, 'main.tex', doc('Body.'));
    write(root, 'thesis.tex', doc('Thesis.'));
    write(root, 'drafts/chapter.tex', '% !TEX root = ../thesis.tex\n\\section{One}\n');
    initProject(root, { rootTex: 'main.tex' });
    expect(findRootTexForFile(root, path.join(root, 'drafts', 'chapter.tex'))?.relPath).toBe(
      'thesis.tex',
    );
  });

  it('finds a sentence from the supplement when a PDF selection has no SyncTeX to follow', () => {
    const root = makeTwoDocProject();
    write(root, 'src/supplement.tex', doc('\\input{supp/details}'));
    write(root, 'src/supp/details.tex', 'Calibration drift stayed under two percent all season.\n');
    initProject(root, { rootTex: 'src/article.tex' });
    setProjectRoots(root, [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ]);
    const { anchor, matchedRelPath } = anchorPdfSelectionToSource({
      projectRoot: root,
      page: 2,
      rects: [{ x: 72, y: 300, w: 200, h: 12 }],
      selectedText: 'Calibration drift stayed under two percent all season.',
    });
    expect(matchedRelPath).toBe('src/supp/details.tex');
    expect(anchor.current.relPath).toBe('src/supp/details.tex');
  });
});
