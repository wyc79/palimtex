import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  initProject,
  makeOp,
  proposeRevisions,
  renderPdf,
  stageAsset,
  verifyProject,
} from '@palimtex/core';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// A 1×1 PNG, enough for pdflatex to include.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
);

/** A project whose LaTeX lives in a subfolder, with its class file and figures next to it. */
function makeSubfolderProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-verify-subdir-'));
  tempDirs.push(root);
  const src = path.join(root, 'src');
  fs.mkdirSync(path.join(src, 'figures'), { recursive: true });
  fs.writeFileSync(path.join(src, 'figures', 'plot.png'), PNG);
  fs.writeFileSync(
    path.join(src, 'localclass.cls'),
    '\\NeedsTeXFormat{LaTeX2e}\n\\ProvidesClass{localclass}\n\\LoadClass{article}\n',
  );
  fs.writeFileSync(
    path.join(src, 'main.tex'),
    [
      '\\documentclass{localclass}',
      '\\usepackage{graphicx}',
      '\\begin{document}',
      'See Figure~\\ref{fig:plot}.',
      '\\begin{figure}',
      '\\includegraphics[width=1cm]{figures/plot}',
      '\\caption{Plot.}\\label{fig:plot}',
      '\\end{figure}',
      '\\end{document}',
      '',
    ].join('\n'),
  );
  initProject(root, { rootTex: 'src/main.tex' });
  return root;
}

describe('verify resolves paths from the root .tex folder (P7, P8)', () => {
  it('finds \\includegraphics targets relative to the root .tex folder', () => {
    const root = makeSubfolderProject();
    const report = verifyProject(root);
    expect(report.findings.filter((f) => f.code === 'MISSING_ASSET')).toEqual([]);

    fs.rmSync(path.join(root, 'src', 'figures', 'plot.png'));
    const missing = verifyProject(root).findings.filter((f) => f.code === 'MISSING_ASSET');
    expect(missing).toHaveLength(1);
    expect(missing[0]!.message).toContain('figures/plot');
  });

  it('compiles from the root .tex folder so a class file next to it is found', () => {
    const root = makeSubfolderProject();
    const report = verifyProject(root, { shadowCompile: true });
    expect(report.summary.shadowCompile).toMatchObject({ ran: true, ok: true });
    expect(report.findings.filter((f) => f.code === 'SHADOW_COMPILE_FAILED')).toEqual([]);
  }, 60000);

  it('renders from the root .tex folder too, with or without an explicit --root', () => {
    const root = makeSubfolderProject();
    expect(renderPdf(root, { mode: 'canonical' })).toMatchObject({ ok: true });
    expect(renderPdf(root, { mode: 'canonical', rootTex: 'src/main.tex' })).toMatchObject({
      ok: true,
      rootTex: 'main.tex',
    });
  }, 120000);

  it('puts a suggested new figure next to the root .tex in the Proposed render', () => {
    const root = makeSubfolderProject();
    const png = path.join(root, '..', `${path.basename(root)}-added.png`);
    fs.writeFileSync(png, PNG);
    tempDirs.push(png);
    const staged = stageAsset(root, png, 'src/figures/added.png', 'import_new');
    const mainRel = 'src/main.tex';
    const text = fs.readFileSync(path.join(root, mainRel), 'utf8');
    const at = text.indexOf('\\end{document}');
    const op = makeOp(
      text,
      mainRel,
      at,
      at,
      '\\begin{figure}\n\\includegraphics[width=1cm]{figures/added}\n\\caption{Added.}\n\\end{figure}\n',
      'figure_insert',
    );
    proposeRevisions(
      root,
      { kind: 'agent', name: 'helper' },
      {
        batchName: 'Add a figure',
        revisions: [{ sourceOps: [op], assetOps: [staged], explanation: 'Add a figure' }],
      },
    );

    // Checked as TeX starts: the build's folder is removed once the PDF is kept.
    let figureInBuild = false;
    const result = renderPdf(root, {
      mode: 'proposed',
      onProgress: (progress) => {
        if (progress.step === 'compiling') {
          figureInBuild = fs.existsSync(path.join(progress.workDir, 'figures', 'added.png'));
        }
      },
    });
    expect(figureInBuild).toBe(true);
    expect(result.logTail).not.toMatch(/figures\/added' not found/);
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    // Canonical files are untouched: the figure is only staged.
    expect(fs.existsSync(path.join(root, 'src', 'figures', 'added.png'))).toBe(false);
  }, 120000);
});
