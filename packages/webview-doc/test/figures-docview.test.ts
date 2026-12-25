import { describe, expect, it } from 'vitest';
import { type Comment, type Revision, makeOp } from '@palimtex/core';
import {
  buildSuggestionDecorations,
  litDecorations,
  projectLatexToDoc,
} from '@palimtex/webview-doc';

const SOURCE = [
  '\\section{Findings}\\label{sec:findings}',
  'The second layout shortened the slowest station.',
  '',
  '\\begin{figure}[t]',
  '\\includegraphics[width=0.5\\linewidth]{figures/main/diagram}',
  '\\caption{Timing setup.}\\label{fig:diagram}',
  '\\end{figure}',
  '',
].join('\n');

const FIGURE =
  '\n\\begin{figure}[h]\n\\includegraphics{figures/supp/new_plot}\n\\caption{A new plot.}\n\\end{figure}\n';

function revision(id: string, from: number, to: number, replacement: string): Revision {
  return {
    revisionId: id,
    batchId: 'BATCH-001',
    commentIds: [],
    dependsOnRevisionIds: [],
    sourceOps: [
      makeOp(SOURCE, 'main.tex', from, to, replacement, from === to ? 'insert' : 'replace'),
    ],
    assetOps: [],
    status: 'pending',
    explanation: 'Add a plot',
    citedHistoryIds: [],
    verificationFindings: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

type Found = {
  from: number;
  to: number;
  spec: { key?: string };
  type: { attrs?: Record<string, string> };
};
const all = (set: { find: () => unknown[] }) => set.find() as Found[];

function blockOf(doc: ReturnType<typeof projectLatexToDoc>['doc'], typeName: string) {
  let found: { pos: number; end: number } | undefined;
  doc.forEach((node, offset) => {
    if (!found && node.type.name === typeName) found = { pos: offset, end: offset + node.nodeSize };
  });
  return found!;
}

describe('pending figure insertions in Document View (P2)', () => {
  it.each([
    [
      'at the end of a section heading (the original case)',
      SOURCE.indexOf('\\label{sec:findings}') + '\\label{sec:findings}'.length,
    ],
    ['in the middle of a paragraph', SOURCE.indexOf(' the slowest')],
  ])(
    'an inserted figure %s renders as a figure card between blocks, not inline text',
    (_label, at) => {
      const proj = projectLatexToDoc(SOURCE);
      for (const mode of ['redline', 'clean_proposed'] as const) {
        const { decorationSet } = buildSuggestionDecorations(
          proj.doc,
          [revision('REV-001', at, at, FIGURE)],
          mode,
          proj,
          'main.tex',
        );
        const decos = all(decorationSet);
        const card = decos.find((d) => d.spec.key?.startsWith('figure-ins-REV-001'));
        expect(card, mode).toBeDefined();
        expect(
          decos.some((d) => /^(redline|clean)-ins-REV-001/.test(d.spec.key ?? '')),
          mode,
        ).toBe(false);
        // The card sits on a block boundary (after the block that holds the insertion point).
        let boundary = false;
        proj.doc.forEach((node, offset) => {
          if (offset + node.nodeSize === card!.from) boundary = true;
        });
        expect(boundary, mode).toBe(true);
      }
    },
  );

  it('replacing a whole figure with another also shows a figure card', () => {
    const from = SOURCE.indexOf('\\begin{figure}');
    const to = SOURCE.indexOf('\\end{figure}') + '\\end{figure}'.length;
    const proj = projectLatexToDoc(SOURCE);
    const { decorationSet } = buildSuggestionDecorations(
      proj.doc,
      [revision('REV-002', from, to, FIGURE.trim())],
      'redline',
      proj,
      'main.tex',
    );
    expect(all(decorationSet).some((d) => d.spec.key?.startsWith('figure-ins-REV-002'))).toBe(true);
  });
});

describe('comments on a figure (#1)', () => {
  it('a comment covering a figure block outlines the figure card', () => {
    const proj = projectLatexToDoc(SOURCE);
    const figure = blockOf(proj.doc, 'figure_block');
    const from = SOURCE.indexOf('\\begin{figure}');
    const to = SOURCE.indexOf('\\end{figure}') + '\\end{figure}'.length;
    const comment: Comment = {
      commentId: 'C001',
      anchor: {
        anchorId: 'A1',
        kind: 'source_range',
        historical: { relPath: 'main.tex', from, to },
        current: { relPath: 'main.tex', from, to, status: 'valid', confidence: 1 },
      },
      body: 'Labels are too small.',
      author: { kind: 'human', name: 'reviewer' },
      status: 'open',
      replies: [],
      linkedRevisionIds: [],
      conflictsWithCommentIds: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const { decorationSet } = buildSuggestionDecorations(
      proj.doc,
      [],
      'redline',
      proj,
      'main.tex',
      [comment],
    );
    const node = all(decorationSet).find((d) => d.from === figure.pos && d.to === figure.end);
    expect(node?.type.attrs).toMatchObject({ 'data-comment-id': 'C001' });
    expect(node?.type.attrs?.class).toContain('palimtex-comment-highlight');
    expect(node?.type.attrs?.class).toContain('palimtex-block-commented');
  });
});

describe('KF-D127 what an open card is about, lit in the text', () => {
  const source = SOURCE.replace(
    '\\begin{figure}',
    '\\begin{tabular}{ll}\nPress & Forty \\\\\n\\end{tabular}\n\nNight shifts were calm.\n\n\\begin{table}\n  \\caption[Short]{Minutes per station.}\n\\begin{tabular}{ll}\nPaint & Sixty \\\\\n\\end{tabular}\n\\end{table}\n\n\\begin{figure}',
  );
  const proj = projectLatexToDoc(source);
  /** What is lit for the source from the start of `first` to the end of `last`. */
  const litFrom = (first: string, last = first) => {
    const span = { from: source.indexOf(first), to: source.indexOf(last) + last.length };
    return (litDecorations(proj.doc, proj, [span]) as unknown as Found[]).map(({ from, to }) => {
      const block = proj.doc.resolve(from).nodeAfter;
      return block?.isBlock && from + block.nodeSize === to
        ? block.type.name
        : proj.doc.textBetween(from, to, ' ', ' ').trim();
    });
  };

  it('v21: its words, over two paragraphs too, and a figure as a whole', () => {
    expect(litFrom('second layout')).toEqual(['second layout']);
    expect(litFrom('\\begin{figure}', '\\end{figure}')).toContain('figure_block');
    expect(litFrom('Night shifts', 'Timing setup')).toEqual(
      expect.arrayContaining([expect.stringContaining('Night shifts'), 'figure_block']),
    );
  });

  it('v22: one cell does not light its whole table; the whole table does', () => {
    expect(litFrom('Press')).not.toContain('raw_latex_block');
    expect(litFrom('\\begin{tabular}', '\\end{tabular}')).toContain('raw_latex_block');
  });

  it('v23: words in a caption are lit alone, not the figure they belong to', () => {
    expect(litFrom('Timing setup')).toEqual(['Timing setup']);
    expect(litFrom('Timing setup.')).toEqual(['Timing setup.']);
    expect(litFrom('\\includegraphics[width=0.5\\linewidth]')).toEqual(['figure_block']);
  });

  // Its command, as an agent's rewrite has it, or its whole line, as a comment on a line does.
  it.each([
    ['a figure', '\\caption{Timing setup.}', ['caption_block']],
    [
      'a figure, its label after it',
      '\\caption{Timing setup.}\\label{fig:diagram}\n',
      ['caption_block'],
    ],
    ['a figure, only its first word', '\\caption{Timing', ['Timing']],
    ['a table', '\\caption[Short]{Minutes per station.}', ['caption_block']],
    ['a table, the whole line', '  \\caption[Short]{Minutes per station.}\n', ['caption_block']],
  ])('v23: the caption command of %s lights the caption alone', (_where, span, lit) => {
    expect(litFrom(span)).toEqual(lit);
  });

  it.each([
    [
      'the picture and the caption',
      '{figures/main/diagram}',
      '\\caption{Timing setup.}',
      'figure_block',
    ],
    ['a whole figure', '\\begin{figure}', '\\end{figure}', 'figure_block'],
    ['a whole table', '\\begin{table}', '\\end{table}\n', 'raw_latex_block'],
  ])('v23: %s: both are lit', (_what, first, last, block) => {
    expect(litFrom(first, last)).toEqual(expect.arrayContaining([block, 'caption_block']));
  });
});
