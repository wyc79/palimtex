import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { DOMSerializer } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import { applyOps, invertOp } from '@palimtex/core';
import {
  buildSuggestionDecorations,
  diffProjectedBlocksToSourceOps,
  palimtexSchema,
  projectLatexToDoc,
} from '@palimtex/webview-doc';

const FIXTURES_DIR = fileURLToPath(new URL('../../../tests/fixtures', import.meta.url));

function collectTexFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTexFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.tex')) {
      out.push(full);
    }
  }
  return out;
}

const GRAMMAR_FRAGMENTS = [
  '\\documentclass{article}\n\\begin{document}\n',
  '\\end{document}\n',
  '\\section{Methods}\n',
  'Plain prose with \\textbf{bold} and \\emph{italic} and 50\\% gain.\n',
  'Text adjacent to \\method{} and $\\alpha + \\beta$ and \\cite{lamport1994latex}.\n',
  '\\begin{itemize}\n  \\item First item.\n  \\item Second item.\n\\end{itemize}\n',
  '\\begin{equation}\nE = mc^2\n\\end{equation}\n',
  '% comment line\n',
  '\\label{sec:test}\n',
  '\\newenvironment{panel}{%\n  \\begin{minipage}{0.9\\linewidth}%\n}{\\end{minipage}}\n',
  '\n',
];

describe('ProseMirror schema and lossless LaTeX projection (T2.2)', () => {
  it('projects every .tex fixture without throwing and emits 0 SourceOps on zero-edit diff', () => {
    const files = collectTexFiles(FIXTURES_DIR);
    expect(files.length).toBeGreaterThanOrEqual(9);
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      const proj = projectLatexToDoc(source);
      const ops = diffProjectedBlocksToSourceOps(source, file, proj, proj.doc);
      expect(ops).toEqual([]);
    }
  });

  it('projects methods.tex, results.tex, and malformed fixture with expected node types', () => {
    const methods = fs.readFileSync(
      path.join(FIXTURES_DIR, 'basic-paper', 'sections', 'methods.tex'),
      'utf8',
    );
    const methodsProj = projectLatexToDoc(methods);
    const methodNodeTypes: string[] = [];
    methodsProj.doc.forEach((n) => methodNodeTypes.push(n.type.name));
    expect(methodNodeTypes).toContain('heading');
    expect(methodNodeTypes).toContain('paragraph');
    expect(methodNodeTypes).toContain('bullet_list');
    expect(methodNodeTypes).toContain('ordered_list');
    expect(methodNodeTypes).toContain('raw_latex_block');

    const results = fs.readFileSync(
      path.join(FIXTURES_DIR, 'basic-paper', 'sections', 'results.tex'),
      'utf8',
    );
    const resultsProj = projectLatexToDoc(results);
    let figNode: { attrs: Record<string, unknown> } | undefined;
    resultsProj.doc.forEach((n) => {
      if (n.type.name === 'figure_block') figNode = n;
    });
    expect(figNode).toBeDefined();
    expect(figNode?.attrs.imageRelPath).toBe('results');
    expect(figNode?.attrs.label).toBe('fig:results');
    expect(String(figNode?.attrs.caption)).toContain('Latency scaling');

    const malformed = fs.readFileSync(path.join(FIXTURES_DIR, 'malformed', 'main.tex'), 'utf8');
    const badProj = projectLatexToDoc(malformed);
    let malformedCount = 0;
    badProj.doc.forEach((n) => {
      if (n.type.name === 'raw_latex_block' && n.attrs.malformed === true) {
        malformedCount += 1;
      }
    });
    expect(malformedCount).toBeGreaterThanOrEqual(2);
  });

  it('shows an \\input preamble of definitions as raw LaTeX blocks, none malformed (KF-D26)', () => {
    const source = [
      '% Layout helpers',
      '\\usepackage{tabularx}',
      '',
      '\\newenvironment{factsheet}[1][Facts]{%',
      '  % opened here {',
      '  \\begin{tabularx}{\\linewidth}{lX}',
      '}{%',
      '  \\end{tabularx}%',
      '}',
      '\\newcommand{\\cardstart}[1]{%',
      '  \\begin{minipage}[t]{#1\\linewidth}%',
      '}',
      '\\def\\twocell#1#2{%',
      '  \\begin{tabular}{ll}#1 & #2\\end{tabular}}',
      '',
    ].join('\n');
    const proj = projectLatexToDoc(source);
    expect(diffProjectedBlocksToSourceOps(source, 'preamble.tex', proj, proj.doc)).toEqual([]);
    const nodes: Array<[string, unknown, unknown]> = [];
    proj.doc.forEach((n) => nodes.push([n.type.name, n.attrs.latexCmd, n.attrs.malformed]));
    expect(nodes).toEqual([
      ['raw_latex_block', null, false],
      ['paragraph', undefined, undefined],
      ['raw_latex_block', 'newenvironment', false],
    ]);
  });

  it('shows a figure card only for the one image a figure really includes', () => {
    const figureNode = (body: string) => {
      const source = `\\begin{figure}[t]\n\\centering\n${body}\n\\caption{Gauge.}\n\\end{figure}\n`;
      const proj = projectLatexToDoc(source);
      expect(diffProjectedBlocksToSourceOps(source, 'f.tex', proj, proj.doc)).toEqual([]);
      return proj.doc.firstChild!;
    };
    // A commented-out image is not the figure's image.
    expect(figureNode('% \\includegraphics{gauge}').type.name).toBe('raw_latex_block');
    const card = figureNode('% \\includegraphics{old}\n\\includegraphics[width=3cm] {gauge}');
    expect(card.type.name).toBe('figure_block');
    expect(card.attrs).toMatchObject({ imageRelPath: 'gauge', width: '3cm' });
    // A starred image cannot be rewritten by the card, so it stays raw LaTeX.
    expect(figureNode('\\includegraphics*{gauge}').type.name).toBe('raw_latex_block');
  });

  it('edits prose adjacent to \\method{} cleanly and restores canonical source via invertOp', () => {
    const methodsPath = path.join(FIXTURES_DIR, 'basic-paper', 'sections', 'methods.tex');
    const source = fs.readFileSync(methodsPath, 'utf8');
    const proj = projectLatexToDoc(source);

    let state = EditorState.create({ schema: palimtexSchema, doc: proj.doc });
    let replaceFrom = -1;
    state.doc.descendants((node, pos) => {
      if (node.isText && node.text?.includes('edits prose adjacent')) {
        const idx = node.text.indexOf('edits prose adjacent');
        replaceFrom = pos + idx;
        return false;
      }
      return true;
    });
    expect(replaceFrom).toBeGreaterThan(0);

    const tr = state.tr.insertText('carefully ', replaceFrom);
    state = state.apply(tr);

    const ops = diffProjectedBlocksToSourceOps(source, 'sections/methods.tex', proj, state.doc);
    expect(ops).toHaveLength(1);
    expect(ops[0]?.replacement).toBe('carefully ');

    const nextSource = applyOps(source, ops);
    expect(nextSource).toContain('carefully edits prose adjacent to \\method{}');
    expect(nextSource).toContain('\\begin{proofsketch}');
    expect(nextSource).toContain('\\begin{equation}');

    const inv = invertOp(source, ops[0]!);
    expect(applyOps(nextSource, [inv])).toBe(source);
  });

  it('produces paragraph_split and paragraph_merge ops and builds structural suggestion decorations', () => {
    const source = 'First sentence. Second sentence.\n';
    const proj = projectLatexToDoc(source);
    let state = EditorState.create({ schema: palimtexSchema, doc: proj.doc });

    const splitPos = 1 + 'First sentence.'.length;
    state = state.apply(state.tr.split(splitPos));

    const splitOps = diffProjectedBlocksToSourceOps(source, 'a.tex', proj, state.doc);
    expect(splitOps).toHaveLength(1);
    expect(splitOps[0]?.kind).toBe('paragraph_split');
    const splitText = applyOps(source, splitOps);
    expect(splitText).toBe('First sentence.\n\n Second sentence.\n');

    // Now test merge back from splitText
    const proj2 = projectLatexToDoc(splitText);
    let state2 = EditorState.create({ schema: palimtexSchema, doc: proj2.doc });
    const secondBlockStart = 1 + proj2.doc.child(0)!.nodeSize;
    state2 = state2.apply(state2.tr.join(secondBlockStart - 1));
    const mergeOps = diffProjectedBlocksToSourceOps(splitText, 'a.tex', proj2, state2.doc);
    expect(mergeOps).toHaveLength(1);
    expect(mergeOps[0]?.kind).toBe('paragraph_merge');
    expect(applyOps(splitText, mergeOps)).toBe(source);

    // Structural suggestion decoration prototype (Q2)
    const deco = buildSuggestionDecorations(proj.doc, [
      {
        revisionId: 'REV-001',
        batchId: 'BATCH-001',
        commentIds: [],
        dependsOnRevisionIds: [],
        sourceOps: splitOps,
        assetOps: [],
        status: 'pending',
        explanation: 'Split paragraph for readability',
        citedHistoryIds: [],
        verificationFindings: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]);
    expect(deco.structuralBadges).toHaveLength(1);
    expect(deco.structuralBadges[0]?.label).toBe('Split ¶');
  });

  it('satisfies fast-check zero-throw and zero-edit zero-op property across 200 grammar docs', () => {
    const docArb = fc
      .array(fc.constantFrom(...GRAMMAR_FRAGMENTS), { minLength: 0, maxLength: 18 })
      .map((parts) => parts.join(''));

    fc.assert(
      fc.property(docArb, (doc) => {
        const proj = projectLatexToDoc(doc);
        const ops = diffProjectedBlocksToSourceOps(doc, 'prop.tex', proj, proj.doc);
        expect(ops).toEqual([]);
      }),
      { numRuns: 200 },
    );
  });

  it('projects methods.tex (< 50 KB) in under 15 ms', () => {
    const methods = fs.readFileSync(
      path.join(FIXTURES_DIR, 'basic-paper', 'sections', 'methods.tex'),
      'utf8',
    );
    // Warmup
    projectLatexToDoc(methods);
    const t0 = performance.now();
    projectLatexToDoc(methods);
    const dt = performance.now() - t0;
    console.info(`[perf] projectLatexToDoc methods.tex=${dt.toFixed(2)}ms`);
    expect(dt).toBeLessThan(15);
  });

  it('defines toDOM specs for every non-text node and mark in palimtexSchema', () => {
    const serializer = DOMSerializer.fromSchema(palimtexSchema);
    expect(serializer).toBeDefined();

    for (const [name, nodeType] of Object.entries(palimtexSchema.nodes)) {
      if (name === 'doc' || name === 'text') continue;
      expect(typeof nodeType.spec.toDOM, `Node ${name} missing toDOM`).toBe('function');
    }
    for (const [name, markType] of Object.entries(palimtexSchema.marks)) {
      expect(typeof markType.spec.toDOM, `Mark ${name} missing toDOM`).toBe('function');
    }

    const methods = fs.readFileSync(
      path.join(FIXTURES_DIR, 'basic-paper', 'sections', 'methods.tex'),
      'utf8',
    );
    const proj = projectLatexToDoc(methods);
    proj.doc.descendants((node) => {
      if (node.isText) return;
      const spec = node.type.spec.toDOM?.(node);
      expect(spec).toBeDefined();
    });
  });

  it('KF-D57: a heading with its label on the same line shows its words and keeps the label', () => {
    for (const [line, words, tail] of [
      ['\\section{Introduction}\\label{sec:intro}', 'Introduction', '\\label{sec:intro}'],
      ['\\subsection*{\\emph{Two} kinds} \\label{sec:two}', 'Two kinds', ' \\label{sec:two}'],
      ['\\section{Plain}', 'Plain', ''],
    ] as const) {
      const source = `${line}\nInvented text.\n`;
      const proj = projectLatexToDoc(source);
      const heading = proj.doc.child(0);
      expect(heading.type.name).toBe('heading');
      expect(heading.textContent).toBe(words);
      expect(diffProjectedBlocksToSourceOps(source, 'a.tex', proj, proj.doc)).toEqual([]);

      // Words added at the end of the title go inside its braces.
      const state = EditorState.create({ doc: proj.doc });
      const added = state.tr.insertText(' again', 1 + heading.content.size).doc;
      const ops = diffProjectedBlocksToSourceOps(source, 'a.tex', proj, added);
      expect(applyOps(source, ops)).toBe(
        source.replace(`}${tail}\nInvented`, ` again}${tail}\nInvented`),
      );

      // Split in two, the label stays with the first heading and is not defined twice.
      const split = state.tr.split(3).doc;
      const splitOps = diffProjectedBlocksToSourceOps(source, 'a.tex', proj, split);
      expect(applyOps(source, splitOps).split('\\label').length).toBe(tail ? 2 : 1);
    }
  });

  it('projects abstract body as editable ProseMirror paragraphs and marks atom blocks non-draggable', () => {
    const abstractSample = [
      '\\begin{abstract}',
      '\\section{}',
      '',
      'Bayesian neural networks give a predictive distribution with \\textbf{calibrated uncertainty}.',
      '\\end{abstract}',
      '',
    ].join('\n');

    const proj = projectLatexToDoc(abstractSample);
    expect(
      diffProjectedBlocksToSourceOps(abstractSample, 'sections/00_abstract.tex', proj, proj.doc),
    ).toEqual([]);

    const paragraphs: string[] = [];
    proj.doc.forEach((node) => {
      if (node.type.name === 'paragraph') {
        paragraphs.push(node.textContent);
      }
    });
    expect(paragraphs).toEqual([
      'Bayesian neural networks give a predictive distribution with calibrated uncertainty.',
    ]);
    expect(palimtexSchema.nodes.raw_latex_block.spec.draggable).toBe(false);
    expect(palimtexSchema.nodes.figure_block.spec.draggable).toBe(false);
  });

  it('projects figure and table captions into caption_block with inline math/refs and surgical caption diffs', () => {
    const source = [
      '\\begin{figure}[t]',
      '\\includegraphics{figures/arch.png}',
      '\\caption{Selected weights with $\\lambda_\\mathrm{eff}$ in Equation~\\ref{eqn:a}.}',
      '\\label{fig:arch}',
      '\\end{figure}',
      '',
      '\\begin{table}[t]',
      '\\caption{Hyperparameters for \\textbf{ResNet}.}',
      '\\begin{tabular}{lc}',
      'A & 1 \\\\',
      '\\end{tabular}',
      '\\end{table}',
      '',
    ].join('\n');

    const proj = projectLatexToDoc(source);
    expect(diffProjectedBlocksToSourceOps(source, 'sec/results.tex', proj, proj.doc)).toEqual([]);

    const captions: Array<{ kind: string; inlineTypes: string[] }> = [];
    proj.doc.forEach((node) => {
      if (node.type.name === 'caption_block') {
        const inlineTypes: string[] = [];
        node.forEach((child) => inlineTypes.push(child.isText ? 'text' : child.type.name));
        captions.push({ kind: String(node.attrs.parentKind), inlineTypes });
      }
    });
    expect(captions).toHaveLength(2);
    expect(captions[0]!.kind).toBe('figure');
    expect(captions[0]!.inlineTypes).toContain('inline_math');
    expect(captions[0]!.inlineTypes).toContain('ref_chip');
    expect(captions[1]!.kind).toBe('table');

    // Edit text directly inside the figure caption_block -> emits surgical op inside \caption{...}
    let state = EditorState.create({ schema: palimtexSchema, doc: proj.doc });
    let replaceFrom = -1;
    state.doc.descendants((node, pos) => {
      if (node.isText && node.text?.includes('Selected weights')) {
        replaceFrom = pos;
        return false;
      }
      return true;
    });
    expect(replaceFrom).toBeGreaterThan(0);
    state = state.apply(state.tr.insertText('Carefully ', replaceFrom));

    const ops = diffProjectedBlocksToSourceOps(source, 'sec/results.tex', proj, state.doc);
    expect(ops).toHaveLength(1);
    expect(ops[0]!.replacement).toBe('Carefully ');
    expect(applyOps(source, ops)).toContain(
      '\\caption{Carefully Selected weights with $\\lambda_\\mathrm{eff}$ in Equation~\\ref{eqn:a}.}',
    );
  });
});

describe('LaTeX tie (~) in Document View (#3)', () => {
  const source = 'See Section~\\ref{sec:a} and Table~2.\n';

  it('shows each ~ as a non-breaking space instead of a literal tilde', () => {
    const proj = projectLatexToDoc(source);
    const texts: string[] = [];
    const ties: string[] = [];
    proj.doc.descendants((node) => {
      if (node.isText) texts.push(node.text ?? '');
      if (node.type.name === 'escape_char' && node.attrs.raw === '~') ties.push('~');
      return true;
    });
    expect(texts.join('')).not.toContain('~');
    expect(ties).toHaveLength(2);
    // The rendered tie is a plain non-breaking space, not a chip showing "~".
    let tieSpec: unknown;
    proj.doc.descendants((node) => {
      if (node.type.name === 'escape_char' && node.attrs.raw === '~') {
        tieSpec ??= node.type.spec.toDOM?.(node);
      }
      return true;
    });
    expect(tieSpec).toEqual(['span', { class: 'palimtex-tie', title: '~' }, '\u00a0']);
  });

  it('keeps ~ in the source: no ops for an unedited view, and edits elsewhere preserve it', () => {
    const proj = projectLatexToDoc(source);
    expect(diffProjectedBlocksToSourceOps(source, 'main.tex', proj, proj.doc)).toEqual([]);
    let state = EditorState.create({ schema: palimtexSchema, doc: proj.doc });
    let at = -1;
    state.doc.descendants((node, pos) => {
      if (at < 0 && node.isText && node.text?.startsWith('See')) at = pos;
      return at < 0;
    });
    state = state.apply(state.tr.insertText('Please ', at));
    const ops = diffProjectedBlocksToSourceOps(source, 'main.tex', proj, state.doc);
    expect(applyOps(source, ops)).toBe('Please See Section~\\ref{sec:a} and Table~2.\n');
  });
});
