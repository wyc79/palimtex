import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import type { Node as PMNode } from 'prosemirror-model';
import { describe, expect, it } from 'vitest';
import { litDecorations, parseLatexTable, projectLatexToDoc } from '@palimtex/webview-doc';
import { inlineRuns, serIdxToOrigOffset } from '../src/projection.js';

const FIXTURES = fileURLToPath(new URL('../../../tests/fixtures', import.meta.url));

/** Floats and what else a paper has that is not plain words, each with its caption's neighbours. */
const FLOATS = String.raw`\documentclass{article}
% A note on its own line.
\usepackage{graphicx}
\begin{document}
\section{Timing \emph{the} layouts}\label{sec:timing}

The second layout \textbf{shortened \emph{the slowest} station} by $t^2$, see~\cite{alpha} and
Figure~\ref{fig:one}. % checked twice
It needed fewer walks.

Night shifts saw \emph{the fewest} stops.

\begin{figure}[t]
  \centering
  \includegraphics[width=0.5\linewidth]{figures/one}
  \caption{Timing \emph{setup} with $n$ stations.} % shorten
  \label{fig:one}
\end{figure}

\begin{figure}
  \includegraphics{figures/two}
  \caption{Two lines of words, % the second is new
    with a note between them.}
\end{figure}

\begin{figure}
  \includegraphics{figures/empty}
  \caption{}
\end{figure}

\begin{figure*}
  \begin{subfigure}{0.4\linewidth}\includegraphics{figures/a}\caption{Left part.}\end{subfigure}
  \begin{subfigure}{0.4\linewidth}\includegraphics{figures/b}\caption{Right part.}\end{subfigure}
  \caption{Both parts together.}\label{fig:both}
\end{figure*}

\begin{sidewaysfigure}
  \includegraphics{figures/wide}
  \caption{A wide plan of the floor.}
\end{sidewaysfigure}

\begin{table}
  \caption[Minutes]{Minutes per station.}\label{tab:minutes}
  \begin{tabular}{ll}
    \hline
    Station & Minutes \\ % both shifts
    \hline
    Press & Forty \\
    \multicolumn{2}{c}{Paint and dry} \\
  \end{tabular}
\end{table}

\begin{table}
  \input{tables/errors}
  \caption{Errors per shift, % by day
    from another file.}
\end{table}

\begin{algorithm}
  \caption{Balance the line}\label{alg:balance}
  \begin{algorithmic}
    \State Move one task to the next station.
  \end{algorithmic}
\end{algorithm}

\begin{lstlisting}[caption={A listing of steps}]
move(task, next) % not a comment
\end{lstlisting}

\begin{equation}\label{eq:sum}
  t = a + b % seconds
\end{equation}

\[ x = y \]

\begin{itemize}
  \item Walks were \emph{shorter}.
  \item[Two] Stops were rarer,

    and so were faults.
\end{itemize}

\clearpage
\input{sections/more}
\bibliography{refs}
\end{document}
`;

const texFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return texFiles(file);
    return entry.name.endsWith('.tex') ? [file] : [];
  });
const PAPERS = [
  { name: 'floats', source: FLOATS },
  ...texFiles(FIXTURES).map((file) => ({
    name: path.relative(FIXTURES, file),
    source: fs.readFileSync(file, 'utf8'),
  })),
].map((paper) => ({ ...paper, proj: projectLatexToDoc(paper.source) }));

type Lit = { from: number; to: number; inline: boolean };
type Paper = (typeof PAPERS)[number];
const litOn = ({ proj }: Paper, from: number, to: number) =>
  litDecorations(proj.doc, proj, [{ from, to }]) as unknown as Lit[];

/** What a light shows: the words and formulas in it, or its whole block. */
function shows({ proj }: Paper, light: Lit): boolean {
  let some = !light.inline;
  proj.doc.nodesBetween(light.from, light.to, (node) => {
    some ||= node.isInline;
  });
  return some;
}

/** Where each block's source is, a caption's with its command. */
const blocksOf = ({ proj }: Paper) => {
  const blocks: Array<{ node: PMNode; pos: number; from: number; to: number }> = [];
  proj.doc.forEach((node, pos) => {
    const entry = proj.entryById.get(String(node.attrs.blockId))!;
    const { from, to } = entry.command ?? { from: entry.contentFrom, to: entry.contentTo };
    blocks.push({ node, pos, from, to });
  });
  return blocks;
};

/** Whether a span is on a cell of a drawn table: the view lights those itself (`webview.ts`). */
const isOnCell = (paper: Paper, from: number, to: number) =>
  blocksOf(paper).some(({ node, from: at }) => {
    if (node.type.name !== 'raw_latex_block' || node.attrs.previewKind === 'math') return false;
    const table = parseLatexTable(String(node.attrs.rawLatex));
    return [...(table?.headerRows ?? []), ...(table?.bodyRows ?? [])].flat().some((cell) => {
      const words = cell.contentTo > cell.contentFrom;
      const [start, end] = words ? [cell.contentFrom, cell.contentTo] : [cell.rawFrom, cell.rawTo];
      return to > at + start && from < at + end;
    });
  });

/** Each run of words and where it is: a paragraph, a heading, a caption, a paragraph of an item. */
const RUNS = PAPERS.flatMap((paper) =>
  blocksOf(paper).flatMap(({ node, pos }) => {
    const entry = paper.proj.entryById.get(String(node.attrs.blockId))!;
    return inlineRuns(node).flatMap((run) => {
      const from = serIdxToOrigOffset(entry, run.serFrom);
      const to = serIdxToOrigOffset(entry, run.serTo);
      const start = pos + run.at;
      return to > from ? [{ paper, from, to, start, end: start + run.node.content.size }] : [];
    });
  }),
);

/** Short spans as often as long ones. */
const lengthArb = fc.oneof(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 400 }));

const say = (paper: Paper, from: number, to: number) =>
  `${paper.name}: ${JSON.stringify(paper.source.slice(from, to))}`;

describe('KF-D127 v29: what is lit for any span of a paper', () => {
  // The only source that shows nowhere is the space between things: a comment, a label or a
  // command not drawn itself lights what it belongs to.
  it('something is lit for every span that is not only space, and nothing away from it', () => {
    fc.assert(
      fc.property(fc.nat(PAPERS.length - 1), fc.nat(), lengthArb, (which, start, length) => {
        const paper = PAPERS[which]!;
        const from = start % paper.source.length;
        const to = Math.min(paper.source.length, from + length);
        fc.pre(paper.source.slice(from, to).trim() !== '');
        const lights = litOn(paper, from, to);
        const lit = lights.some((light) => shows(paper, light)) || isOnCell(paper, from, to);
        expect(lit, `nothing is lit for ${say(paper, from, to)}`).toBe(true);
        const touched = blocksOf(paper).filter((block) => block.to > from && block.from < to);
        for (const light of lights) {
          const at = touched.some(
            ({ pos, node }) => light.from >= pos && light.to <= pos + node.nodeSize,
          );
          expect(at, `lit elsewhere for ${say(paper, from, to)}`).toBe(true);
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
});

describe('KF-D127 v23: captions whose words are drawn in their block, or have code after them', () => {
  const [floats] = PAPERS as [Paper];
  const litFor = (words: string) => {
    const from = FLOATS.indexOf(words);
    return litOn(floats, from, from + words.length).map((light) =>
      light.inline
        ? floats.proj.doc.textBetween(light.from, light.to)
        : floats.proj.doc.resolve(light.from).nodeAfter!.type.name,
    );
  };

  it.each([
    ['the caption of an algorithm', '\\caption{Balance the line}', ['raw_latex_block']],
    ['words of an algorithm’s caption', 'Balance', ['raw_latex_block']],
    [
      'the caption of a sideways figure',
      '\\caption{A wide plan of the floor.}',
      ['raw_latex_block'],
    ],
    ['a caption with a comment in it', '\\caption{Two lines of words, % the', ['figure_block']],
    ['words of a caption with a comment in it', 'Two lines', ['figure_block']],
    ['a table caption with a comment in it', 'Errors per shift', ['raw_latex_block']],
    [
      'a caption with a comment after it, the whole line',
      '  \\caption{Timing \\emph{setup} with $n$ stations.} % shorten\n',
      ['caption_block'],
    ],
    ['the comment alone', '% shorten', ['figure_block']],
    ['a label alone', '\\label{tab:minutes}', ['raw_latex_block']],
    ['a command that opens words', '\\section{', ['Timing ']],
  ])('%s', (_what, words, lit) => {
    expect(litFor(words)).toEqual(lit);
  });
});
