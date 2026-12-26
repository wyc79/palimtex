import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import type { Node as PMNode } from 'prosemirror-model';
import { describe, expect, it } from 'vitest';
import type { Comment, Revision } from '@palimtex/core';
import { blankCommentsInText, makeOp } from '@palimtex/core/browser';
import {
  type ProjectionResult,
  buildSuggestionDecorations,
  litDecorations,
  projectLatexToDoc,
  resolveSelectionToSourceRange,
} from '@palimtex/webview-doc';
import { cellsDrawnIn } from '../src/lit.js';
import { inlineRuns, serIdxToOrigOffset } from '../src/projection.js';

const FIXTURES = fileURLToPath(new URL('../../../tests/fixtures', import.meta.url));

interface DrawnBlock {
  node: PMNode;
  pos: number;
  /** Its source, a caption's with its command. */
  from: number;
  to: number;
  /** The cells it draws, by the view's own word on it (`tableInBlock`). */
  cells: Array<{ from: number; to: number }>;
}

interface Paper {
  name: string;
  source: string;
  proj: ProjectionResult;
  blocks: DrawnBlock[];
  /** The block that draws each character: none for a space, or a comment or label in code. */
  drawnBy: Array<DrawnBlock | undefined>;
}

function readPaper(file: string): Paper {
  const source = fs.readFileSync(file, 'utf8');
  const proj = projectLatexToDoc(source);
  const blocks: DrawnBlock[] = [];
  const drawnBy: Paper['drawnBy'] = Array.from({ length: source.length });
  proj.doc.forEach((node, pos) => {
    const entry = proj.entryById.get(String(node.attrs.blockId))!;
    const { from, to } = entry.command ?? { from: entry.contentFrom, to: entry.contentTo };
    const cells = cellsDrawnIn(node).map((cell) => ({
      from: from + cell.from,
      to: from + cell.to,
    }));
    const block = { node, pos, from, to, cells };
    blocks.push(block);
    const code = source.slice(from, to);
    const isCode = inlineRuns(node).length === 0 && node.attrs.blockKind !== 'comment';
    const drawn = isCode
      ? blankCommentsInText(code).replace(/\\label\{[^}]*\}/g, (label) => ' '.repeat(label.length))
      : code;
    // A caption comes after its figure or table, and takes its command from it.
    for (const { index } of drawn.matchAll(/\S/g)) drawnBy[from + index] = block;
  });
  return { name: path.relative(FIXTURES, file), source, proj, blocks, drawnBy };
}

const texFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return texFiles(file);
    return entry.name.endsWith('.tex') ? [file] : [];
  });
const PAPERS = texFiles(FIXTURES).map(readPaper);

/** Each run of words and where it is: a paragraph, a heading, a caption, a paragraph of an item. */
const RUNS = PAPERS.flatMap((paper) =>
  paper.blocks.flatMap(({ node, pos }) => {
    const entry = paper.proj.entryById.get(String(node.attrs.blockId))!;
    return inlineRuns(node).flatMap((run) => {
      const from = serIdxToOrigOffset(entry, run.serFrom);
      const to = serIdxToOrigOffset(entry, run.serTo);
      const start = pos + run.at;
      return to > from ? [{ paper, from, to, start, end: start + run.node.content.size }] : [];
    });
  }),
);

interface Lit {
  from: number;
  to: number;
  inline: boolean;
}
const litOn = ({ proj }: Paper, from: number, to: number) =>
  litDecorations(proj.doc, proj, [{ from, to }]) as unknown as Lit[];

/** Whether a light shows: there are words or formulas in it, or it is a whole block. */
function shows({ proj }: Paper, light: Lit): boolean {
  let some = !light.inline;
  proj.doc.nodesBetween(light.from, light.to, (node) => {
    some ||= node.isInline;
  });
  return some;
}

/** Short spans as often as long ones. */
const lengthArb = fc.oneof(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 400 }));

const say = (paper: Paper, from: number, to: number) =>
  `${paper.name}: ${JSON.stringify(paper.source.slice(from, to))}`;

describe('KF-D127 v29: what is lit for any span of a paper', () => {
  // The only source that lights nothing is space. A comment, a label or a command that is not
  // drawn lights what it belongs to, when the span is on nothing else.
  it('every block that draws some of the span is lit, or its cells are, and no other block', () => {
    fc.assert(
      fc.property(fc.nat(PAPERS.length - 1), fc.nat(), lengthArb, (which, start, length) => {
        const paper = PAPERS[which]!;
        const from = start % paper.source.length;
        const to = Math.min(paper.source.length, from + length);
        fc.pre(paper.source.slice(from, to).trim() !== '');
        const lights = litOn(paper, from, to);
        const isLit = ({ pos, node }: DrawnBlock) =>
          lights.some((l) => l.from >= pos && l.to <= pos + node.nodeSize && shows(paper, l));
        const drawing = new Set(paper.drawnBy.slice(from, to).filter((block) => block));
        const touched = paper.blocks.filter((block) => block.to > from && block.from < to);
        if (drawing.size === 0) {
          expect(touched.some(isLit), `nothing is lit for ${say(paper, from, to)}`).toBe(true);
        }
        for (const block of paper.blocks) {
          if (drawing.size === 0 && touched.includes(block)) continue;
          // The view lights a table's cells: the table has a ring only when all of it is meant.
          const onCells = block.cells.some((cell) => cell.to > from && cell.from < to);
          const all = from <= block.from + 1 && to >= block.to - 2;
          const expected = drawing.has(block) && (all || !onCells);
          expect(
            isLit(block),
            `a ${block.node.type.name} is ${expected ? 'not ' : ''}lit for ${say(paper, from, to)}`,
          ).toBe(expected);
        }
      }),
      { numRuns: 6000 },
    );
  });

  it('a span inside one run of words lights only words, in that run', () => {
    fc.assert(
      fc.property(fc.nat(RUNS.length - 1), fc.nat(), lengthArb, (which, start, length) => {
        const { paper, ...run } = RUNS[which]!;
        const from = run.from + (start % (run.to - run.from));
        const to = Math.min(run.to, from + length);
        const lights = litOn(paper, from, to);
        expect(lights.length, say(paper, from, to)).toBe(1);
        const [light] = lights;
        expect(light!.inline, `a block is lit for ${say(paper, from, to)}`).toBe(true);
        expect(shows(paper, light!), `no words are lit for ${say(paper, from, to)}`).toBe(true);
        expect(
          light!.from >= run.start && light!.to <= run.end,
          `other words are lit for ${say(paper, from, to)}`,
        ).toBe(true);
      }),
      { numRuns: 6000 },
    );
  });

  it('words chosen in the text, as for a comment on them, are lit exactly', () => {
    fc.assert(
      fc.property(fc.nat(RUNS.length - 1), fc.nat(), lengthArb, (which, start, length) => {
        const { paper, ...run } = RUNS[which]!;
        const from = run.start + (start % (run.end - run.start));
        const to = Math.min(run.end, from + length);
        const { proj, source, name } = paper;
        const on = resolveSelectionToSourceRange(proj, source, name, from, to, proj.doc)!;
        const lights = litOn(paper, on.from, on.to).map((light) => [light.from, light.to]);
        const words = JSON.stringify(proj.doc.textBetween(from, to, '', '*'));
        expect(lights, `${name}: ${words}`).toEqual([[from, to]]);
      }),
      { numRuns: 6000 },
    );
  });
});

/** What is drawn on the page for something on a span, each with whose it is. */
const marksOf = (paper: Paper, revisions: Revision[], comments: Comment[]) =>
  buildSuggestionDecorations(
    paper.proj.doc,
    revisions,
    'redline',
    paper.proj,
    paper.name,
    comments,
  ).decorationSet.find() as unknown as Array<{ from: number; to: number; inline: boolean }>;

const spanArb = fc
  .tuple(fc.nat(PAPERS.length - 1), fc.nat(), lengthArb)
  .map(([which, start, length]) => {
    const paper = PAPERS[which]!;
    const from = start % paper.source.length;
    return { paper, from, to: Math.min(paper.source.length, from + length) };
  })
  .filter(({ paper, from, to }) => paper.source.slice(from, to).trim() !== '');
const isMath = ({ node }: DrawnBlock) => node.attrs.previewKind === 'math';

describe('KF-D138 v10: an open comment, or a suggestion, on any span of a paper', () => {
  it('a comment has a mark in every block that draws some of its words, and in no other', () => {
    fc.assert(
      fc.property(spanArb, ({ paper, from, to }) => {
        const at = { relPath: paper.name, from, to };
        const comment = {
          commentId: 'C001',
          anchor: {
            anchorId: 'A1',
            kind: 'source_range',
            historical: at,
            current: { ...at, status: 'valid', confidence: 1 },
          },
          body: 'Why?',
          author: { kind: 'human', name: 'reviewer' },
          status: 'open',
        } as unknown as Comment;
        const marks = marksOf(paper, [], [comment]);
        const drawing = new Set(paper.drawnBy.slice(from, to).filter((block) => block));
        let some = false;
        for (const block of paper.blocks) {
          const marked = marks.some(
            (m) => m.from < block.pos + block.node.nodeSize && m.to > block.pos,
          );
          // The view marks equations, and the cells of a table, itself.
          const onCells = block.cells.some((cell) => cell.to > from && cell.from < to);
          const byView = isMath(block) || onCells;
          const touched = block.to > from && block.from < to;
          some ||= marked || (byView && touched);
          // A block of which nothing is drawn (a label on its own line) may have one too.
          if (byView || (touched && !drawing.has(block))) continue;
          expect(marked, `a ${block.node.type.name} for ${say(paper, from, to)}`).toBe(
            drawing.has(block),
          );
        }
        expect(some, `nothing is marked for ${say(paper, from, to)}`).toBe(true);
      }),
      { numRuns: 4000 },
    );
  });

  it('words chosen in one run of words are marked exactly', () => {
    fc.assert(
      fc.property(fc.nat(RUNS.length - 1), fc.nat(), lengthArb, (which, start, length) => {
        const { paper, ...run } = RUNS[which]!;
        const from = run.start + (start % (run.end - run.start));
        const to = Math.min(run.end, from + length);
        const { proj, source, name } = paper;
        const on = resolveSelectionToSourceRange(proj, source, name, from, to, proj.doc)!;
        const at = { relPath: name, from: on.from, to: on.to };
        const comment = {
          commentId: 'C001',
          anchor: { kind: 'source_range', historical: at, current: { ...at, status: 'valid' } },
          body: 'Why?',
          author: { kind: 'human', name: 'reviewer' },
          status: 'open',
        } as unknown as Comment;
        expect(marksOf(paper, [], [comment]).map((m) => [m.from, m.to])).toEqual([[from, to]]);
      }),
      { numRuns: 2000 },
    );
  });

  it('a suggestion always has a mark, on its words or on the block it is in', () => {
    fc.assert(
      fc.property(spanArb, ({ paper, from, to }) => {
        const op = makeOp(paper.source, paper.name, from, to, 'other words', 'replace');
        const revision = {
          revisionId: 'REV-001',
          sourceOps: [op],
          status: 'pending',
          explanation: '',
        } as unknown as Revision;
        expect(marksOf(paper, [revision], []).length, say(paper, from, to)).toBeGreaterThan(0);
      }),
      { numRuns: 2000 },
    );
  });
});

describe('KF-D127 v23: what is lit in a paper of floats', () => {
  const floats = PAPERS.find((paper) => paper.name === path.join('floats', 'main.tex'))!;
  /** What is lit from the start of `first` to the end of `last`; `after`: found after that. */
  const litFor = (first: string, { last = first, after = '' } = {}) => {
    const from = floats.source.indexOf(after + first) + after.length;
    const to = floats.source.indexOf(last, from) + last.length;
    return litOn(floats, from, to).map((light) =>
      light.inline
        ? floats.proj.doc.textBetween(light.from, light.to)
        : floats.proj.doc.resolve(light.from).nodeAfter!.type.name,
    );
  };

  it.each([
    ['the caption of an algorithm', '\\caption{Balance the line}', 'raw_latex_block'],
    ['words of an algorithm’s caption', 'Balance', 'raw_latex_block'],
    ['the caption of a sideways figure', '\\caption{A wide plan of the floor.}', 'raw_latex_block'],
    ['a caption with a comment in it', '\\caption{Two lines of words, % the', 'figure_block'],
    ['words of a caption with a comment in it', 'Two lines', 'figure_block'],
    ['a table caption with a comment in it', 'Errors per shift', 'raw_latex_block'],
    ['a comment after a caption', '% shorten', 'figure_block'],
    ['a label', '\\label{tab:minutes}', 'raw_latex_block'],
    [
      'a macro that makes a table',
      '\\newcommand{\\stack}[1]{\\begin{tabular}{@{}l@{}}#1\\end{tabular}}',
      'raw_latex_block',
    ],
    ['a cell after the end of the paper', 'for later', 'raw_latex_block'],
    ['a figure’s one picture, in a table', '\\includegraphics{figures/plan}', 'figure_block'],
    ['the words beside that picture', 'Plan of the floor', 'figure_block'],
  ])('%s: its block', (_what, span, lit) => {
    expect(litFor(span)).toEqual([lit]);
  });

  it('a cell of an author table in the folded preamble: the preamble', () => {
    const source =
      '\\author{\\begin{tabular}{c}Crew one \\\\ Crew two\\end{tabular}}\n\\begin{document}\nWords.\n';
    const proj = projectLatexToDoc(source);
    const from = source.indexOf('Crew two');
    const lights = litDecorations(proj.doc, proj, [{ from, to: from + 'Crew two'.length }]);
    expect(lights.map((light) => proj.doc.resolve(light.from).nodeAfter?.attrs.blockKind)).toEqual([
      'preamble',
    ]);
  });

  it('a caption with a comment after it, the whole line: the caption alone', () => {
    expect(litFor('  \\caption{Timing \\emph{setup}', { last: '% shorten\n' })).toEqual([
      'caption_block',
    ]);
  });

  it('a command that opens words lights them, and so does the brace that closes them', () => {
    expect(litFor('\\section{')).toEqual(['Timing ']);
    expect(litFor('\\emph{', { after: 'Night shifts saw ' })).toEqual(['the fewest']);
    expect(litFor('}', { after: 'the fewest' })).toEqual(['the fewest']);
    expect(litFor('}', { after: 'slowest} station' })).toEqual([' station']);
  });

  it('a cell of a table is the view’s to light; on into the next paragraph, its words are lit', () => {
    expect(litFor('Forty')).toEqual([]);
    expect(litFor('Paint and dry', { last: 'Shelves were' })).toEqual(['Shelves were']);
  });
});
