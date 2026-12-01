import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ProjectError,
  discoverRootTex,
  initProject,
  listProjectRoots,
  scanRootCandidates,
  setProjectRoots,
  verifyProject,
} from '@palimtex/core';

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
    'latex_source/main_revised.tex',
    doc('Main text.\n\\input{sections/results}\nSee Supplementary Figure S2 and Table S3.'),
  );
  write(root, 'latex_source/sections/results.tex', 'Results here.\\label{sec:results}\n');
  write(
    root,
    'latex_source/supp_revised.tex',
    doc(
      [
        '\\begin{figure}\\caption{Deferral curves.}\\label{fig:s1}\\end{figure}',
        '\\begin{figure}\\caption{Calibration.}\\label{fig:s2}\\end{figure}',
        '\\begin{table}\\caption{Hyperparameters.}\\label{tab:s1}\\end{table}',
      ].join('\n'),
    ),
  );
  write(root, 'latex_source/backup_v20/main_old.tex', doc('Old copy.'));
  write(root, 'notes/standalone.tex', doc('A note.'));
  return root;
}

describe('main and supplementary documents (M1, #9, P5)', () => {
  it('finds every document with \\documentclass in subfolders and suggests a role', () => {
    const root = makeTwoDocProject();
    const candidates = scanRootCandidates(root);
    expect(candidates.map((c) => [c.path, c.suggestedRole])).toEqual([
      ['latex_source/backup_v20/main_old.tex', 'ignore'],
      ['latex_source/main_revised.tex', 'main'],
      ['latex_source/supp_revised.tex', 'supplement'],
      ['notes/standalone.tex', 'ignore'],
    ]);
  });

  it('records the chosen roots, keeps rootTex as the main one, and lists them back', () => {
    const root = makeTwoDocProject();
    initProject(root, { rootTex: 'latex_source/main_revised.tex' });
    expect(listProjectRoots(root)).toEqual([
      { path: 'latex_source/main_revised.tex', role: 'main' },
    ]);
    setProjectRoots(root, [
      { path: 'latex_source/main_revised.tex', role: 'main' },
      { path: 'latex_source/supp_revised.tex', role: 'supplement' },
    ]);
    expect(listProjectRoots(root).map((r) => [r.path, r.role])).toEqual([
      ['latex_source/main_revised.tex', 'main'],
      ['latex_source/supp_revised.tex', 'supplement'],
    ]);
    expect(discoverRootTex(root).rootTex).toBe('latex_source/main_revised.tex');
  });

  it('refuses roots that do not exist or a list without exactly one main document', () => {
    const root = makeTwoDocProject();
    initProject(root, { rootTex: 'latex_source/main_revised.tex' });
    expect(() => setProjectRoots(root, [{ path: 'missing.tex', role: 'main' }])).toThrow(
      /missing\.tex/,
    );
    expect(() =>
      setProjectRoots(root, [{ path: 'latex_source/supp_revised.tex', role: 'supplement' }]),
    ).toThrow(/exactly one main/);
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
    initProject(root, { rootTex: 'latex_source/main_revised.tex' });
    setProjectRoots(root, [
      { path: 'latex_source/main_revised.tex', role: 'main' },
      { path: 'latex_source/supp_revised.tex', role: 'supplement' },
    ]);
    return root;
  }

  it('checks every document and tags findings with the document they came from', () => {
    const root = setUp();
    write(root, 'latex_source/supp_revised.tex', doc('Broken \\ref{fig:nowhere}.'));
    const report = verifyProject(root);
    const broken = report.findings.filter((f) => f.code === 'BROKEN_REF');
    expect(broken).toHaveLength(1);
    expect(broken[0]!.details).toMatchObject({ rootTex: 'latex_source/supp_revised.tex' });
    expect(report.summary.documents?.map((d) => d.rootTex)).toEqual([
      'latex_source/main_revised.tex',
      'latex_source/supp_revised.tex',
    ]);
  });

  it('flags typed supplement references beyond what the supplement contains', () => {
    const root = setUp();
    const report = verifyProject(root);
    const out = report.findings.filter((f) => f.code === 'SUPPLEMENT_REF_OUT_OF_RANGE');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      severity: 'warning',
      relPath: 'latex_source/main_revised.tex',
      details: { kind: 'table', number: 3, available: 1 },
    });
    expect(out[0]!.message).toContain('Table S3');
  });

  it('accepts \\ref into the supplement only with \\externaldocument', () => {
    const root = setUp();
    write(
      root,
      'latex_source/main_revised.tex',
      doc('See Figure~\\ref{fig:s2}.\n\\input{sections/results}'),
    );
    const without = verifyProject(root).findings.filter((f) => f.code === 'BROKEN_REF');
    expect(without).toHaveLength(1);
    expect(without[0]!.message).toContain('\\externaldocument');

    write(
      root,
      'latex_source/main_revised.tex',
      doc(
        'See Figure~\\ref{fig:s2}.\n\\input{sections/results}',
        '\\externaldocument{supp_revised}\n',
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
    const latest = path.join(dir, 'palimtex', 'rendered', 'main.pdf');
    expect(second.pdfPath).toBe(latest);
    expect(fs.existsSync(latest)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'palimtex', 'rendered', 'archive'))).toBe(false);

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
