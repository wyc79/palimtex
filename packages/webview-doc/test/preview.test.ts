import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  extractBalancedCommandArg,
  extractIncludeGraphicsPaths,
  parseLatexTable,
  prepareKatexLatex,
  projectLatexToDoc,
} from '../src/index.js';

const RESULTS_TEX_PATH = fileURLToPath(
  new URL('../../../tests/fixtures/basic-paper/sections/results.tex', import.meta.url),
);

describe('math, figure, and table preview helpers', () => {
  it('strips \\label{...} and extracts labels cleanly for KaTeX equations', () => {
    const eq = [
      '\\begin{equation}',
      '\\label{eqn:objective}',
      '\\mathcal{L} = (1 - \\lambda)\\,\\mathrm{NLL} + \\lambda\\,\\frac{1}{n}\\,\\mathrm{KL}(q(\\theta) \\parallel \\pi(\\theta)). % comment',
      '\\end{equation}',
    ].join('\n');

    const prepared = prepareKatexLatex(eq, true);
    expect(prepared.labels).toEqual(['eqn:objective']);
    expect(prepared.latex).not.toContain('\\label');
    expect(prepared.latex).not.toContain('% comment');
    expect(prepared.latex).toContain('\\begin{equation}');
    expect(prepared.latex).toContain('\\mathcal{L}');

    const multline = prepareKatexLatex(
      '\\begin{multline}\na + b \\\\\n= c\\nonumber\n\\end{multline}',
      true,
    );
    expect(multline.latex).toContain('\\begin{gathered}');
    expect(multline.latex).toContain('\\end{gathered}');
    expect(multline.latex).not.toContain('\\nonumber');
  });

  it('extracts nested-brace captions and all includegraphics paths cleanly', () => {
    const tex = [
      '\\begin{figure*}[t]',
      '  \\subfigure{\\includegraphics[width=0.45\\linewidth]{figures/panel_a.png}}',
      '  \\subfigure{\\includegraphics[width=0.45\\linewidth]{figures/panel_b.png}}',
      '  \\caption{A chest X-ray with \\textbf{CLAHE} and $p < 0.05$.}',
      '  \\label{fig:clahe}',
      '\\end{figure*}',
    ].join('\n');

    expect(extractIncludeGraphicsPaths(tex)).toEqual([
      'figures/panel_a.png',
      'figures/panel_b.png',
    ]);
    expect(extractBalancedCommandArg(tex, 'caption')).toBe(
      'A chest X-ray with \\textbf{CLAHE} and $p < 0.05$.',
    );
    expect(extractBalancedCommandArg(tex, 'label')).toBe('fig:clahe');
  });

  it('parses booktabs, \\multicolumn, and fixture results.tex tables cleanly', () => {
    const resultsTex = fs.readFileSync(RESULTS_TEX_PATH, 'utf8');
    const resultsProj = projectLatexToDoc(resultsTex);
    let rawTableLatex = '';
    resultsProj.doc.forEach((node) => {
      if (node.type.name === 'raw_latex_block' && node.attrs.previewKind === 'table') {
        rawTableLatex = String(node.attrs.rawLatex);
      }
    });
    expect(rawTableLatex.length).toBeGreaterThan(0);

    const parsedFixture = parseLatexTable(rawTableLatex);
    expect(parsedFixture).not.toBeNull();
    expect(parsedFixture!.headerRows).toHaveLength(1);
    expect(parsedFixture!.bodyRows.length).toBeGreaterThanOrEqual(2);

    const booktabs = [
      '\\begin{table}[t]',
      '\\centering',
      '\\caption{Calibration comparison across \\textbf{ResNet-50} variants.}',
      '\\label{tab:cal}',
      '\\begin{tabularx}{\\linewidth}{lccc}',
      '\\toprule',
      '\\multicolumn{2}{c}{Model Config} & \\textbf{AUROC} & ECE ($\\downarrow$) \\\\',
      '\\midrule',
      'Deterministic & Baseline & $0.912$ & $0.084$ \\\\',
      'Bayesian Head & Laplace & $0.915$ & $0.021$ \\\\',
      '\\bottomrule',
      '\\end{tabularx}',
      '\\end{table}',
    ].join('\n');

    const parsed = parseLatexTable(booktabs);
    expect(parsed).not.toBeNull();
    expect(parsed!.caption).toBe('Calibration comparison across \\textbf{ResNet-50} variants.');
    expect(parsed!.labels).toEqual(['tab:cal']);
    expect(parsed!.colAligns).toEqual(['left', 'center', 'center', 'center']);
    expect(parsed!.headerRows).toHaveLength(1);
    expect(parsed!.headerRows[0]![0]!.colSpan).toBe(2);
    expect(parsed!.headerRows[0]![0]!.text).toBe('Model Config');
    expect(parsed!.bodyRows).toHaveLength(2);
    expect(parsed!.bodyRows[1]![1]!.text).toBe('Laplace');
  });
});
