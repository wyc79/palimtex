import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  OpError,
  type SourceOp,
  applyOps,
  buildDiffSourceOps,
  createSourceAnchor,
  followAnchor,
  invertOp,
  locateTextAnchor,
  makeOp,
  offsetToLineCol,
  offsetToOneBasedLineCol,
  partition,
  rebaseAnchor,
  rebaseOp,
  tokenizeInline,
  withDollarSigns,
  transformOp,
  validateOp,
} from '@palimtex/core';
import { applyPatch } from 'diff';
import { readingAt } from '../src/source/inline.js';
import { changedMiddle, linePatch } from '../src/source/line-diff.js';
import { opFits, replacementRangesOverlap, transformThrough } from '../src/source/ops.js';
import { holdsWords } from '../src/source/partition.js';
import { MARKS, PARA, PASTED } from './support/pasted-copies.js';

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

function assertPartitionInvariants(source: string) {
  const blocks = partition(source);
  if (source.length === 0) {
    expect(blocks).toEqual([]);
    return blocks;
  }
  expect(blocks[0]?.from).toBe(0);
  expect(blocks[blocks.length - 1]?.to).toBe(source.length);
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    expect(b.raw).toBe(source.slice(b.from, b.to));
    if (i > 0) {
      expect(b.from).toBe(blocks[i - 1]!.to);
    }
  }
  expect(blocks.map((b) => b.raw).join('')).toBe(source);
  return blocks;
}

function assertTokenInvariants(text: string, baseOffset = 0) {
  const tokens = tokenizeInline(text, baseOffset);
  if (text.length === 0) {
    expect(tokens).toEqual([]);
    return tokens;
  }
  expect(tokens[0]?.from).toBe(baseOffset);
  expect(tokens[tokens.length - 1]?.to).toBe(baseOffset + text.length);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    expect(t.raw).toBe(text.slice(t.from - baseOffset, t.to - baseOffset));
    if (i > 0) {
      expect(t.from).toBe(tokens[i - 1]!.to);
    }
  }
  expect(tokens.map((t) => t.raw).join('')).toBe(text);
  return tokens;
}

const LATEX_FRAGMENTS = [
  '\\documentclass{article}\n\\begin{document}\n',
  '\\end{document}\n',
  '\\section{Intro}\n',
  '\\subsection*{Multi\nline title}\n',
  'Plain prose with \\textbf{bold} and \\emph{italic} and 99\\% accuracy.\n',
  'CJK 中文测试 🧪 with $\\alpha + \\beta$ and \\cite[p.~1]{a,b} and \\ref{sec:1}.\n',
  '\\begin{itemize}\n  \\item One\n  \\item Two\n\\end{itemize}\n',
  '\\begin{equation}\nE = mc^2\n\\end{equation}\n',
  '\\begin{verbatim}\n% not a comment \\begin{verbatim}\n\\end{verbatim}\n',
  '\\begin{itemize}\n  \\item unclosed list\n',
  '$$\nx = y\n$$\n',
  '\\[\na = b\n',
  '% comment line\n',
  '\\input{sections/methods}\n',
  // TeX's own \input form: the name runs to a space or the end of the line (Q44).
  '\\input sections/methods\n',
  '\\input sections/methods.tex % a comment after it\n',
  '\\inputencoding{utf8}\n',
  'Unbalanced { brace line.\n',
  '\\begin{multicols}{2}\n\\section{Left}\nWords.\n\\end{multicols}\n',
  '\\begin{minipage}{4cm}\n',
  // Definitions whose bodies open and close environments (KF-D26).
  '\\newenvironment{panel}{\\begin{minipage}{0.9\\linewidth}}{\\end{minipage}}\n',
  '\\newcommand{\\cardstart}[1]{% opens {\n  \\begin{minipage}{#1\\linewidth}%\n}\n',
  '\\def\\pair#1#2{%\n  #1 and #2}\n',
  '\\newcommand{\\broken}{unclosed\n',
  '\n',
  '\r\n',
];

describe('LaTeX block partitioner, inline tokenizer, and SourceOp', () => {
  it('partitions every .tex fixture losslessly and contiguously', () => {
    const files = collectTexFiles(FIXTURES_DIR);
    expect(files.length).toBeGreaterThanOrEqual(9);
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const blocks = assertPartitionInvariants(content);
      for (const b of blocks) {
        assertTokenInvariants(b.raw, b.from);
      }
    }
  });

  it('extracts expected block kinds from basic-paper methods.tex and results.tex', () => {
    const methods = fs.readFileSync(
      path.join(FIXTURES_DIR, 'basic-paper', 'sections', 'methods.tex'),
      'utf8',
    );
    const methodBlocks = assertPartitionInvariants(methods);
    const kinds = methodBlocks.map((b) => b.kind);
    expect(kinds).toContain('heading');
    expect(kinds).toContain('command');
    expect(kinds).toContain('paragraph');
    expect(kinds).toContain('list');
    expect(kinds).toContain('raw');

    const rawEnvs = methodBlocks.filter((b) => b.kind === 'raw').map((b) => b.meta.envName);
    expect(rawEnvs).toEqual(['equation', 'align', 'proofsketch']);

    const results = fs.readFileSync(
      path.join(FIXTURES_DIR, 'basic-paper', 'sections', 'results.tex'),
      'utf8',
    );
    const resultBlocks = assertPartitionInvariants(results);
    expect(resultBlocks.some((b) => b.kind === 'figure' && b.meta.envName === 'figure')).toBe(true);
    expect(resultBlocks.some((b) => b.kind === 'raw' && b.meta.envName === 'table')).toBe(true);
  });

  it('flags malformed blocks without throwing on malformed fixture', () => {
    const malformed = fs.readFileSync(path.join(FIXTURES_DIR, 'malformed', 'main.tex'), 'utf8');
    const blocks = assertPartitionInvariants(malformed);
    const flagged = blocks.filter((b) => b.meta.malformed);
    expect(flagged.length).toBeGreaterThanOrEqual(2);
    expect(flagged.some((b) => b.kind === 'paragraph')).toBe(true);
    expect(flagged.some((b) => b.kind === 'raw' && b.meta.envName === 'itemize')).toBe(true);
  });

  it('tokenizes inline math, citations, refs, labels, formatting, escapes, comments, and macros', () => {
    const line =
      'See \\cite[Ch.~1]{lamport1994,knuth1984} and \\eqref{eq:1} \\label{l1} \\textbf{bold} 50\\% $x+y$ \\(a\\) \\method{} % end';
    const tokens = assertTokenInvariants(line, 100);
    const byKind = new Map(tokens.map((t) => [t.kind, t]));
    expect(byKind.get('cite')?.meta?.keys).toEqual(['lamport1994', 'knuth1984']);
    expect(byKind.get('ref')?.meta?.target).toBe('eq:1');
    expect(byKind.get('label')?.meta?.target).toBe('l1');
    const fmt = byKind.get('format');
    expect(fmt?.meta?.command).toBe('textbf');
    expect(line.slice(fmt!.meta!.innerFrom! - 100, fmt!.meta!.innerTo! - 100)).toBe('bold');
    expect(byKind.get('escape')?.raw).toBe('\\%');
    expect(byKind.get('macro')?.raw).toBe('\\method{}');
    expect(byKind.get('comment')?.raw).toBe('% end');
    expect(tokens.filter((t) => t.kind === 'math').map((t) => t.raw)).toEqual(['$x+y$', '\\(a\\)']);
  });

  it('an image takes one target: a group after it is the words that follow (KF-D72)', () => {
    const text = '\\includegraphics[width=2cm]{cup-1} {\\footnotesize Four cups.}';
    expect(assertTokenInvariants(text)[0]).toMatchObject({
      kind: 'macro',
      raw: '\\includegraphics[width=2cm]{cup-1}',
    });
  });

  it('handles CRLF strings losslessly', () => {
    const crlf = '\\section{Title}\r\n\r\nFirst line.\r\nSecond line.\r\n';
    const blocks = assertPartitionInvariants(crlf);
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'blank', 'paragraph']);
  });

  it('unwraps prose container environments like abstract into inner blocks losslessly', () => {
    const absTex = [
      '\\begin{abstract}',
      '\\section{}',
      '',
      'Bayesian neural networks give a predictive distribution.',
      '',
      '\\begin{itemize}',
      '  \\item Timing improves.',
      '\\end{itemize}',
      '\\end{abstract}',
      '',
    ].join('\n');
    const blocks = assertPartitionInvariants(absTex);
    const nonBlank = blocks.filter((b) => b.kind !== 'blank');
    expect(nonBlank.map((b) => b.kind)).toEqual([
      'command',
      'heading',
      'paragraph',
      'list',
      'command',
    ]);
    expect(nonBlank[0]?.meta).toEqual({ latexCmd: 'begin', envName: 'abstract' });
    expect(nonBlank[4]?.meta).toEqual({ latexCmd: 'end', envName: 'abstract' });
  });

  it('opens layout environments that take arguments, as multi-column sections (KF-D72)', () => {
    const tex = fs.readFileSync(path.join(FIXTURES_DIR, 'design-brief', 'main.tex'), 'utf8');
    const blocks = assertPartitionInvariants(tex);
    const headings = blocks.filter((b) => b.kind === 'heading').map((b) => b.raw.trim());
    expect(headings).toEqual([
      '\\section{Overview}',
      '\\subsection{What the Kettle Is About}',
      '\\subsection{How the Kettle Is Used}',
      '\\subsection{Design Pillars}',
      '\\section{Details}',
      '\\subsection{How the Stages Work}',
      '\\subsubsection{A dial, not a keypad}',
      '\\subsubsection{Every stage can pause}',
    ]);
    expect(blocks.some((b) => b.kind === 'raw' && b.meta.envName === 'multicols')).toBe(false);
    expect(blocks.filter((b) => b.kind === 'list').map((b) => b.meta.envName)).toEqual([
      'description',
    ]);

    // Each layout environment, with the arguments it takes; a comment may end its first line.
    for (const begin of [
      '\\begin{multicols}{2}',
      '\\begin{multicols*}{3}[Two words] % wide',
      '\\begin{minipage}[t]{0.48\\linewidth}',
      '\\begin{adjustwidth}{1cm}{}',
      '\\begin{spacing}{1.2}',
      '\\begin{landscape}',
      '\\begin{sloppypar}',
      '\\begin{titlepage}',
    ]) {
      const env = /\{([^}]+)\}/.exec(begin)![1]!;
      const source = `${begin}\nWords inside.\n\\end{${env}}\n`;
      expect([begin, assertPartitionInvariants(source).map((b) => b.kind)]).toEqual([
        begin,
        ['command', 'paragraph', 'command'],
      ]);
    }
  });

  it('keeps a layout environment whole when its words share a line with it (KF-D72)', () => {
    for (const source of [
      '\\begin{minipage}{4cm}Words here.\nMore.\n\\end{minipage}\n',
      '\\begin{minipage}{4cm}\nWords here.\n\\end{minipage}\\hfill\n',
      // Arguments stay unread in environments that take none: they may hold the writer's words.
      '\\begin{quote}{Loud}\nWords here.\n\\end{quote}\n',
    ]) {
      expect(assertPartitionInvariants(source)[0]!.kind).toBe('raw');
    }
  });

  it('satisfies fast-check lossless and contiguity properties on random full-unicode strings', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (s) => {
        assertPartitionInvariants(s);
        assertTokenInvariants(s, 7);
      }),
      { numRuns: 500 },
    );
  });

  it('satisfies fast-check lossless and contiguity properties on grammar-built LaTeX documents', () => {
    const docArb = fc
      .array(fc.constantFrom(...LATEX_FRAGMENTS), { minLength: 0, maxLength: 25 })
      .map((parts) => parts.join(''));

    fc.assert(
      fc.property(docArb, (doc) => {
        const blocks = assertPartitionInvariants(doc);
        for (const b of blocks) {
          assertTokenInvariants(b.raw, b.from);
        }
      }),
      { numRuns: 500 },
    );
  });

  it('satisfies fast-check invertibility and rebase properties on SourceOp', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 120 }),
        fc.string({ minLength: 0, maxLength: 40 }),
        fc.string({ minLength: 1, maxLength: 40 }),
        (base, replacement, prefixInsert) => {
          const a = Math.floor(base.length / 4);
          const b = Math.max(a, Math.floor((base.length * 3) / 4));
          const op = makeOp(base, 'sections/a.tex', a, b, replacement, 'replace');
          expect(validateOp(base, op)).toEqual({ ok: true, stale: false });

          const after = applyOps(base, [op]);
          const inv = invertOp(base, op);
          expect(applyOps(after, [inv])).toBe(base);

          // Unique prefix avoids accidental duplicate matches in short random strings.
          const marker = `<<UNIQUE-${prefixInsert}>>`;
          const shifted = marker + base;
          const rebased = rebaseOp(shifted, op);
          if (op.contextPrefix.length + op.expectedOriginal.length + op.contextSuffix.length > 0) {
            if (rebased.status === 'rebased') {
              expect(shifted.slice(rebased.op!.from, rebased.op!.to)).toBe(op.expectedOriginal);
            } else {
              expect(['valid', 'ambiguous']).toContain(rebased.status);
            }
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  it('turns an offset into one line and character, 0-based for editors and 1-based for SyncTeX', () => {
    const text = 'ab\ncd\n\nx';
    expect([0, 2, 3, 5, 6, 7, 8, 99, -4].map((o) => offsetToLineCol(text, o))).toEqual([
      { line: 0, character: 0 },
      { line: 0, character: 2 },
      { line: 1, character: 0 },
      { line: 1, character: 2 },
      { line: 2, character: 0 },
      { line: 3, character: 0 },
      { line: 3, character: 1 },
      { line: 3, character: 1 },
      { line: 0, character: 0 },
    ]);
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), fc.integer({ min: -5, max: 90 }), (t, offset) => {
        const { line, character } = offsetToLineCol(t, offset);
        const clamped = Math.max(0, Math.min(offset, t.length));
        const lines = t.split('\n');
        expect(lines.slice(0, line).join('\n').length + (line > 0 ? 1 : 0) + character).toBe(
          clamped,
        );
        expect(character).toBeLessThanOrEqual(lines[line]!.length);
        expect(offsetToOneBasedLineCol(t, offset)).toEqual({ line: line + 1, col: character + 1 });
      }),
      { numRuns: 300 },
    );
  });

  it('validates, detects overlaps/stale hashes, and rebases SourceOps deterministically', () => {
    const text =
      'Introductory sentence with unique anchor phrase for testing. Second sentence follows here.';
    const idx = text.indexOf('unique anchor phrase');
    const op = makeOp(
      text,
      'sections/intro.tex',
      idx,
      idx + 'unique anchor phrase'.length,
      'revised phrase',
      'replace',
    );

    // Non-overlapping edit at the end keeps exact range valid with stale=true
    const appended = `${text} Extra tail.`;
    expect(validateOp(appended, op)).toEqual({ ok: true, stale: true });
    expect(rebaseOp(appended, op)).toMatchObject({ status: 'valid', confidence: 1.0 });

    // Inserting before shifts range -> rebased with 0.95 confidence
    const prepended = `New leading paragraph.\n\n${text}`;
    const r = rebaseOp(prepended, op);
    expect(r.status).toBe('rebased');
    expect(r.confidence).toBe(0.95);
    expect(prepended.slice(r.op!.from, r.op!.to)).toBe('unique anchor phrase');

    // Removing context while keeping >=8 char target unique -> 0.7 confidence
    const strippedCtx =
      'Completely different prefix. unique anchor phrase. Completely different suffix.';
    const r2 = rebaseOp(strippedCtx, op);
    expect(r2.status).toBe('rebased');
    expect(r2.confidence).toBe(0.7);

    // Duplicate target -> ambiguous
    const dup = `${prepended} ${text}`;
    expect(rebaseOp(dup, op).status).toBe('ambiguous');

    // Missing target -> conflict
    expect(rebaseOp('unrelated content', op).status).toBe('conflict');

    // Overlapping ops throw OpError('overlap')
    const op2 = makeOp(text, 'sections/intro.tex', idx + 2, idx + 8, 'x', 'replace');
    expect(() => applyOps(text, [op, op2])).toThrowError(OpError);
  });

  it('partitions ~250 KB manuscript in under 50 ms median of 5 warm runs', () => {
    const sectionFiles = [
      'introduction.tex',
      'related.tex',
      'methods.tex',
      'results.tex',
      'discussion.tex',
      'conclusion.tex',
    ];
    const combined = sectionFiles
      .map((f) => fs.readFileSync(path.join(FIXTURES_DIR, 'basic-paper', 'sections', f), 'utf8'))
      .join('\n');
    const targetBytes = 250 * 1024;
    const repeats = Math.ceil(targetBytes / Buffer.byteLength(combined, 'utf8'));
    const largeDoc = Array.from({ length: repeats }, () => combined).join('\n');
    expect(Buffer.byteLength(largeDoc, 'utf8')).toBeGreaterThanOrEqual(targetBytes);

    // Warm up JIT
    assertPartitionInvariants(largeDoc);

    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const blocks = partition(largeDoc);
      const dt = performance.now() - t0;
      expect(blocks.length).toBeGreaterThan(100);
      times.push(dt);
    }
    times.sort((a, b) => a - b);
    const median = times[2]!;
    console.info(
      `[perf] partition ~250KB median=${median.toFixed(2)}ms (runs=${times.map((t) => t.toFixed(2)).join(', ')})`,
    );
    expect(median).toBeLessThan(50);
  });
});

describe('a dollar sign written in a field (KF-D144)', () => {
  it.each<[string, string, string, string]>([
    ['alone', '', 'It costs $5 per unit.', 'It costs \\$5 per unit.'],
    ['two of them, a formula', '', 'It costs $x$ per unit.', 'It costs $x$ per unit.'],
    ['beside a formula that was there', 'It is $x$.', 'It is $5, or $x$.', 'It is \\$5, or $x$.'],
    ['before a formula typed with it', '', 'So $5, or $x$.', 'So \\$5, or $x$.'],
    ['a formula whose end is taken out', 'It is $x$.', 'It is $x.', 'It is $x.'],
    ['as LaTeX has it already', '', 'It costs \\$5.', 'It costs \\$5.'],
    ['one that was there', 'It costs $5.', 'It cost $5.', 'It cost $5.'],
    ['one in each of two paragraphs', '', 'So $5.\n\nOr $6.', 'So \\$5.\n\nOr \\$6.'],
    ['in a note or \\verb', '', '\\verb|$| here % $', '\\verb|$| here % $'],
    ['at the end of a formula in an environment', '', '\\[ x \\] $', '\\[ x \\] \\$'],
  ])('v8: %s', (_name, was, typed, written) => {
    expect(withDollarSigns(typed, was)).toBe(written);
  });
});

describe('what LaTeX is in the middle of where a text ends (KF-D196)', () => {
  const WORDS = { isInUnit: false, environments: [] };

  it.each([
    'One pot',
    '\\verb|a_b|',
    '\\verb*+$+ on',
    '\\lstinline[language=C]|{a_b| on',
    '\\mintinline{c}|a_b| on',
    '\\includegraphics[width=0.5\\textwidth]{fig_one.png}',
    '\\cite[p.~5]{a_b} [see',
    '\\emph{hot} [see',
    '\\newcommand{\\x}[1]{#1}',
    '\\def\\y#1{#1} on',
    '$x_i$ and \\(y_i\\) and $$z_i$$',
    '\\[ a_b \\]',
    '\\begin{align} a &= b \\end{align}',
    '\\$5 for',
    '\\href{a_b}{the site',
    '\\textcolor{red}{hot',
    '\\foo{a}\\\\[2pt] on',
    'It was $5.\n\nThe next',
    'Half of \\foo{a.\n\nThe next',
    '% $ \\foo{ \\begin{align}\nThe next',
    '\\begin{verbatim}\n\\begin{align}\n\n$ \\foo{\n\\end{verbatim}\n\nThe next',
  ])('reads words after %j', (before) => {
    expect(readingAt(before)).toEqual(WORDS);
  });

  it.each([
    '\\verb',
    '\\verb|a',
    '\\verb*|a',
    '\\lstinline',
    '\\lstinline[language=C',
    '\\lstinline[language=C]',
    '\\lstinline[language=C]|a',
    '\\lstinline{a',
    '\\mintinline{c}|a',
    '\\includegraphics[width=0.5\\textwidth]{fig',
    '\\cite[p.~5]{a',
    '\\href{a',
    '\\foo[a]{b}{c',
    '\\foo{\\bar{a} b',
    '\\newcommand{\\x}[1]{',
    '\\def\\y',
    '\\def\\y#1{',
    '$x',
    '$$x',
    '\\(x',
    'It was $x$ and $y',
    'One.\n\n\\label{sec:',
  ])('reads a unit not at its end in %j', (before) => {
    expect(readingAt(before).isInUnit).toBe(true);
  });

  it('names the environments still open, also from another paragraph, the outermost first', () => {
    const open = (before: string) => readingAt(before).environments;
    expect(open('\\begin{align} a ')).toEqual(['align']);
    expect(open('\\[ a ')).toEqual(['displaymath']);
    expect(open('\\begin{quote} \\begin{tabular}{ll} a & b \\\\ ')).toEqual(['quote', 'tabular']);
    expect(open('\\begin{tabular}{ll}\n\na & b\n\n')).toEqual(['tabular']);
    expect(open('\\begin{align}\n\na\n\n\\end{align}\n\nb')).toEqual([]);
    expect(open('\\begin{quote} \\begin{align} a \\end{quote} b')).toEqual([]);
    expect(readingAt('\\begin{tabular}{l').isInUnit).toBe(true);
    expect(['itemize', 'quote', 'minipage', 'figure', 'align', 'claim'].map(holdsWords)).toEqual([
      ...[true, true, true, true],
      ...[false, false],
    ]);
  });
});

describe('definitions read as one block, never searched for structure (KF-D26)', () => {
  const kinds = (source: string) =>
    assertPartitionInvariants(source)
      .filter((b) => b.kind !== 'blank')
      .map((b) => [b.kind, b.meta.latexCmd ?? b.meta.envName ?? '', Boolean(b.meta.malformed)]);

  it('a definition whose begin code opens an environment and end code closes it is one block', () => {
    const source = [
      '\\newenvironment{factsheet}[1][Facts]{%',
      '  % opened here {',
      '  \\begin{tabularx}{\\linewidth}{lX}',
      '  \\section*{#1}',
      '}{%',
      '  \\end{tabularx}% closed here }',
      '}',
      '\\renewenvironment{quote}',
      '  {\\begin{center}\\itshape}',
      '',
      '  {\\end{center}}',
      'Text after.',
      '',
    ].join('\n');
    expect(kinds(source)).toEqual([
      ['command', 'newenvironment', false],
      ['paragraph', '', false],
    ]);
  });

  it('reads \\def parameter text, prefixes, starred and xparse forms, and same-line chains', () => {
    const source = [
      '\\long\\gdef\\pair(#1,#2){\\begin{center}#1}',
      '\\def~{\\nobreakspace{}}\\edef\\b{%',
      '  \\end{center}}',
      '\\newcommand*\\card[2][x]{\\begin{minipage}{#1}#2}',
      '\\NewDocumentCommand{\\note}{O{a}m}{\\end{minipage}}',
      '',
      '\\definecolor{sea}{rgb}{0,0,1}',
      '',
    ].join('\n');
    expect(kinds(source)).toEqual([
      ['command', 'gdef', false],
      ['paragraph', '', false],
    ]);
  });

  it('a paragraph ends before a definition, unless the definition is inside a group it opened', () => {
    expect(kinds('Some text.\n\\newcommand{\\a}{x}\n')).toEqual([
      ['paragraph', '', false],
      ['command', 'newcommand', false],
    ]);
    expect(kinds('\\AtBeginDocument{%\n  \\renewcommand{\\a}{x}%\n}\n')).toEqual([
      ['paragraph', '', false],
    ]);
  });

  it('an unclosed definition is malformed up to the next blank line', () => {
    expect(kinds('\\newcommand{\\broken}{\\textbf{x}\nmore\n\nAfter.\n')).toEqual([
      ['command', 'newcommand', true],
      ['paragraph', '', false],
    ]);
  });

  it('braces another block balances are marked as such; a brace nothing balances is not', () => {
    const blocks = assertPartitionInvariants(
      [
        '\\resizebox{\\linewidth}{!}{%',
        '\\begin{tabular}{ll}',
        'A & B',
        '\\end{tabular}%',
        '}',
        '',
        'A stray { brace.',
        '',
        '\\begin{verbatim}',
        '}',
        '\\end{verbatim}',
        '',
      ].join('\n'),
    );
    expect(
      blocks
        .filter((b) => b.meta.malformed)
        .map((b) => [b.raw.trim(), Boolean(b.meta.groupSpansBlocks)]),
    ).toEqual([
      ['\\resizebox{\\linewidth}{!}{%', true],
      ['}', true],
      ['A stray { brace.', false],
    ]);
  });
});

describe('suggestions checked against the text around them (KF-D1)', () => {
  const text = 'Alpha beta gamma. Delta epsilon zeta. Eta theta iota.\n';
  const at = text.indexOf(' Delta');
  const insertion = makeOp(text, 'a.tex', at, at, ' New sentence.', 'insert');

  it('an insertion is valid only where the text around it is unchanged', () => {
    expect(validateOp(text, insertion)).toEqual({ ok: true, stale: false });
    expect(validateOp(`Prefix words. ${text}`, insertion)).toEqual({
      ok: false,
      code: 'context_mismatch',
    });
  });

  it('an insertion follows its surrounding text when that text moved', () => {
    const moved = `Prefix words. ${text}`;
    const r = rebaseOp(moved, insertion);
    expect(r.status).toBe('rebased');
    expect(applyOps(moved, [r.op!])).toBe(
      'Prefix words. Alpha beta gamma. New sentence. Delta epsilon zeta. Eta theta iota.\n',
    );
    expect(validateOp(moved, r.op!).ok).toBe(true);
  });

  it('an insertion whose neighbouring words changed is a conflict, never pasted at the old offset', () => {
    const reworded = text.replace('beta gamma.', 'beta, then gamma.');
    expect(rebaseOp(reworded, insertion).status).toBe('conflict');
    expect(() => applyOps(reworded, [insertion])).toThrow(OpError);
  });

  it('a short word found at its old offset after a shift is not taken for the word it targeted', () => {
    const base = 'ab is cd is ef.';
    const op = makeOp(base, 'a.tex', 9, 11, 'was', 'replace');
    const shifted = `XXXXX ${base}`;
    expect(shifted.slice(9, 11)).toBe('is');
    expect(validateOp(shifted, op)).toEqual({ ok: false, code: 'context_mismatch' });
    const r = rebaseOp(shifted, op);
    expect(r.status).toBe('rebased');
    expect(applyOps(shifted, [r.op!])).toBe('XXXXX ab is cd was ef.');
  });

  it('transformOp moves a suggestion past an accepted change and keeps it valid', () => {
    const accepted = makeOp(text, 'a.tex', 0, 5, 'Alphabet', 'replace');
    const zeta = text.indexOf('zeta');
    const later = makeOp(text, 'a.tex', zeta, zeta + 4, 'eta', 'replace');
    const after = applyOps(text, [accepted]);
    const moved = transformOp(later, [accepted], after)!;
    expect(after.slice(moved.from, moved.to)).toBe('zeta');
    expect(validateOp(after, moved)).toEqual({ ok: true, stale: false });
  });

  it('transformThrough gives what transformOp gives step by step, and that what it always gave', () => {
    /** As it was written before the hash was taken once: a hash of the text at every step. */
    const stepByStep = (
      op: SourceOp,
      steps: ReadonlyArray<{ ops: SourceOp[]; textAfter: string }>,
    ): SourceOp | undefined => {
      let at: SourceOp | undefined = op;
      for (const { ops, textAfter } of steps) {
        if (!at) return undefined;
        const was: SourceOp = at;
        const others = ops.filter((one) => one.relPath === was.relPath);
        if (others.some((o) => replacementRangesOverlap(o.from, o.to, was.from, was.to))) {
          return undefined;
        }
        const delta = others
          .filter((one) => one.to <= was.from)
          .reduce((sum, one) => sum + one.replacement.length - (one.to - one.from), 0);
        const [from, to] = [was.from + delta, was.to + delta];
        if (textAfter.slice(from, to) !== was.expectedOriginal) return undefined;
        at = {
          ...makeOp(textAfter, was.relPath, from, to, was.replacement, was.kind),
          opId: was.opId,
        };
      }
      return at;
    };
    const word = fc.constantFrom('a', 'bb ', 'é', '\n', 'the same ', '');
    const place = fc.record({ at: fc.nat(), length: fc.nat({ max: 6 }), words: word });
    fc.assert(
      fc.property(
        fc.array(word, { minLength: 1, maxLength: 40 }).map((words) => `x${words.join('')}`),
        place,
        fc.array(fc.tuple(fc.array(place, { minLength: 1, maxLength: 3 }), fc.boolean()), {
          maxLength: 8,
        }),
        (text, given, changes) => {
          const opOn = (base: string, { at, length, words }: typeof given, relPath = 'a.tex') => {
            const from = at % (base.length + 1);
            return makeOp(
              base,
              relPath,
              from,
              Math.min(base.length, from + length),
              words,
              'replace',
            );
          };
          const op = opOn(text, given);
          let current = text;
          const steps: Array<{ ops: SourceOp[]; textAfter: string }> = [];
          for (const [places, isHere] of changes) {
            const ops = places.map((one) => opOn(current, one));
            try {
              const textAfter = applyOps(current, ops);
              // An edit of another file in the same step moves nothing here.
              steps.push({
                ops: isHere ? ops : [...ops, opOn(current, places[0]!, 'b.tex')],
                textAfter,
              });
              current = textAfter;
            } catch {
              // Two over each other: no step.
            }
          }
          const expected = stepByStep(op, steps);
          expect(transformThrough(op, steps)).toEqual(expected);
          let one: SourceOp | undefined = op;
          for (const step of steps) one = one && transformOp(one, step.ops, step.textAfter);
          expect(one).toEqual(expected);
          expect(transformThrough(op, steps, { isHashed: false })).toEqual(
            expected && { ...expected, baseSha256: op.baseSha256 },
          );
          for (const { textAfter } of steps) {
            expect(opFits(textAfter, op)).toBe(validateOp(textAfter, op).ok);
          }
        },
      ),
      { numRuns: 1000 },
    );
  });

  it('transformOp keeps a suggestion a few words away valid, and refuses one on the same words', () => {
    const b = text.indexOf('beta');
    const accepted = makeOp(text, 'a.tex', b, b + 4, 'BETA', 'replace');
    const nearby = makeOp(text, 'a.tex', at, at, ' Next.', 'insert');
    const same = makeOp(text, 'a.tex', b, b + 10, 'b g', 'replace');
    const after = applyOps(text, [accepted]);
    expect(validateOp(after, nearby).ok).toBe(false);
    const moved = transformOp(nearby, [accepted], after)!;
    expect(applyOps(after, [moved])).toBe(
      'Alpha BETA gamma. Next. Delta epsilon zeta. Eta theta iota.\n',
    );
    expect(transformOp(same, [accepted], after)).toBeUndefined();
  });
});

describe('comparing texts line by line', () => {
  const lines = fc
    .array(fc.constantFrom('a', 'b', 'ab', '', 'é', '\\item', '\r'), { maxLength: 12 })
    .chain((list) => fc.constantFrom('', '\n').map((end) => list.join('\n') + end));
  /** A table of numbers: `every`th row different from the one another `seed` gives. */
  const table = (rows: number, seed: number, every = 1) =>
    Array.from(
      { length: rows },
      (_, i) => `${i};${(i * 7919 + (i % every ? 1 : seed) * 104729) % 1000003}\n`,
    ).join('');

  it('the changed middle is whole lines, and all else is the same', () => {
    fc.assert(
      fc.property(lines, lines, (before, after) => {
        const middle = changedMiddle(before, after);
        const head = before.slice(0, middle.from);
        const tail = before.slice(middle.from + middle.before.length);
        expect(head + middle.before + tail).toBe(before);
        expect(head + middle.after + tail).toBe(after);
        expect(head).toMatch(/^$|\n$/);
        if (tail) for (const part of [middle.before, middle.after]) expect(part).toMatch(/^$|\n$/);
      }),
    );
    expect(changedMiddle('a\nb\n', 'a\nx\nb\n')).toEqual({ from: 2, before: '', after: 'x\n' });
  });

  it('too many changed lines are one edit and one patch from the first to the last, both right', () => {
    const [head, tail] = ['x;y\n', 'end;1\n'];
    for (const [rows, every] of [
      [40, 2],
      [2000, 1],
      [6000, 3],
    ] as const) {
      const before = head + table(rows, 1, every) + tail;
      const after = head + table(rows, 2, every) + tail;
      const ops = buildDiffSourceOps(before, after, 'data.csv', { inTime: true });
      expect(ops).toHaveLength(rows === 40 ? 20 : 1);
      expect(applyOps(before, ops)).toBe(after);
      expect(ops[0]!.from).toBe(head.length);
      const patch = linePatch('data.csv', before, after, ['was', 'is']);
      expect(applyPatch(before, patch)).toBe(after);
      expect(patch).toMatch(/^Index: data\.csv\n=+\n--- data\.csv\twas\n\+\+\+ data\.csv\tis\n@@ /);
    }
    // Rows only added, and a text that does not end with a line end.
    const more = buildDiffSourceOps(head + tail, head + table(3000, 1) + tail, 'data.csv', {
      inTime: true,
    });
    expect(more).toMatchObject([{ kind: 'insert', from: head.length, expectedOriginal: '' }]);
    const open = [table(3000, 1).trimEnd(), table(3000, 2).trimEnd()] as const;
    expect(applyPatch(open[0], linePatch('data.csv', ...open, ['was', 'is']))).toBe(open[1]);
  });

  it('a long table does not hold anyone up, made anew or with many rows changed', () => {
    // They took 10 s and 9 s; about 0.1 s and 0.3 s now.
    for (const [rows, every, edits] of [
      [9000, 1, 1],
      [40_000, 82, 488],
    ] as const) {
      const [before, after] = [table(rows, 1, every), table(rows, 2, every)];
      const started = performance.now();
      const ops = buildDiffSourceOps(before, after, 'data.csv', { inTime: true });
      linePatch('data.csv', before, after, ['was', 'is']);
      expect(performance.now() - started, `${rows} rows`).toBeLessThan(3000);
      expect(ops).toHaveLength(edits);
    }
  });

  it('KF-D188: records occurrence only when words and context repeat, and conflicts when a copy vanishes', () => {
    const unique = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa.';
    const uFrom = unique.indexOf('delta');
    const uOp = makeOp(unique, 'a.tex', uFrom, uFrom + 5, 'DELTA', 'replace');
    expect('occurrence' in uOp).toBe(false);

    const para =
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.';
    const twoCopies = `Intro.\n\n${para}\n\n${para}\n\nOutro.\n`;
    const firstFrom = twoCopies.indexOf('kappa');
    const secondFrom = twoCopies.lastIndexOf('kappa');
    const opFirst = makeOp(twoCopies, 'a.tex', firstFrom, firstFrom + 5, 'KAPPA', 'replace');
    const opSecond = makeOp(twoCopies, 'a.tex', secondFrom, secondFrom + 5, 'KAPPA', 'replace');
    expect((opFirst as unknown as Record<string, unknown>).occurrence).toEqual({
      index: 0,
      total: 2,
    });
    expect((opSecond as unknown as Record<string, unknown>).occurrence).toEqual({
      index: 1,
      total: 2,
    });

    // Shifted with both copies intact -> maps cleanly to matches[index]
    const shifted = `Preamble.\n\n${twoCopies}`;
    const rSecond = rebaseOp(shifted, opSecond);
    expect(rSecond.status).toBe('rebased');
    expect(rSecond.op!.from).toBe(shifted.lastIndexOf('kappa'));
    expect((rSecond.op as unknown as Record<string, unknown>).occurrence).toEqual({
      index: 1,
      total: 2,
    });

    // One copy deleted -> conflict (never jumps to remaining paragraph 1!)
    const oneCopy = `Intro.\n\n${para}\n\nOutro.\n`;
    expect(rebaseOp(oneCopy, opSecond)).toEqual({ status: 'conflict', confidence: 0 });
    expect(validateOp(oneCopy, opFirst)).toEqual({ ok: false, code: 'context_mismatch' });
    expect(rebaseOp(oneCopy, opFirst)).toEqual({ status: 'conflict', confidence: 0 });
    expect(() => applyOps(oneCopy, [opFirst])).toThrowError(OpError);

    // Older ops without occurrence behave identically to main
    const legacyOp: SourceOp = { ...opSecond };
    delete (legacyOp as unknown as Record<string, unknown>).occurrence;
    expect(rebaseOp(oneCopy, legacyOp)).toMatchObject({
      status: 'rebased',
      op: { from: oneCopy.indexOf('kappa') },
    });

    // locateTextAnchor with occurrence mirrors the same rule
    const locGone = locateTextAnchor(
      oneCopy,
      secondFrom,
      secondFrom + 5,
      'kappa',
      opSecond.contextPrefix,
      opSecond.contextSuffix,
      (opSecond as unknown as { occurrence?: { index: number; total: number } }).occurrence,
    );
    expect(locGone).toMatchObject({ status: 'not_found', confidence: 0, candidateCount: 0 });
  });
});

describe('KF-D200 words marked in a pasted copy, whole or where it begins or ends', () => {
  const papers = PASTED.flatMap((paper) =>
    Object.entries(MARKS).map(([what, [start, end]]) => {
      const [from, to] = [paper.at + start, paper.at + end];
      const op = makeOp(paper.text, 'a.tex', from, to, 'NEW', start === end ? 'insert' : 'replace');
      const anchor =
        start === end ? undefined : createSourceAnchor('ANC-1', 'a.tex', paper.text, from, to);
      return { ...paper, what: `${what}, ${paper.where}`, from, to, op, anchor };
    }),
  );
  const isFound = ({ status }: { status: string }) => status === 'valid' || status === 'rebased';

  it('are not found on another copy once their own is gone', () => {
    for (const { what, gone, op, anchor } of papers) {
      expect(isFound(rebaseOp(gone, op)), what).toBe(false);
      expect(validateOp(gone, op).ok, what).toBe(false);
      expect(() => applyOps(gone, [op]), what).toThrowError(OpError);
      if (!anchor) continue;
      expect(followAnchor(anchor, gone).current, what).toMatchObject({
        status: 'orphaned',
        confidence: 0,
      });
      expect(isFound(rebaseAnchor(anchor, gone).current), what).toBe(false);
    }
  });

  it('nor when the file ends with the words the other copy follows at its start', () => {
    const [above, below] = ['One.\n\n', 'Two.\n\nOne'];
    const text = `${above}${PARA}\n\n${PARA}\n\n${below}`;
    const at = text.lastIndexOf(PARA) + PARA.length;
    const op = makeOp(text, 'a.tex', at, at, ' More.', 'insert');
    expect(op.otherCopies).toEqual([{ from: -112, words: 'One' }]);
    expect(rebaseOp(`${above}${PARA}\n\n${below}`, op).status).toBe('conflict');
  });

  it('are found while it stands: moved, with other words beside it, and once it is back', () => {
    for (const { what, text, gone, from, op, anchor } of papers) {
      const at = (now: string, wanted: number) => {
        expect(rebaseOp(now, op).op?.from, what).toBe(wanted);
        if (!anchor) return;
        const { current } = followAnchor(anchor, now);
        expect(current, what).toMatchObject({ status: 'valid', confidence: 1, from: wanted });
      };
      at(text, from);
      at(`Typed above.\n\n${text}`, from + 14);
      at(`${text}Typed below.\n`, from);
      if (anchor)
        expect(followAnchor(followAnchor(anchor, gone), text).current, what).toMatchObject({
          from,
        });
    }
  });

  it('are recorded with what stands where the other copy ends; words that stand once are not', () => {
    const [{ text, at }] = PASTED as [(typeof PASTED)[number]];
    const mark = (from: number, to: number) => {
      const { occurrence, otherCopies } = makeOp(text, 'a.tex', from, to, '', 'delete');
      const { historical, current } = createSourceAnchor('ANC-1', 'a.tex', text, from, to);
      for (const kept of [historical, current])
        expect([kept.occurrence, kept.otherCopies]).toEqual([occurrence, otherCopies]);
      return { occurrence, otherCopies };
    };
    const [last, middle] = [text.lastIndexOf('tau'), text.lastIndexOf('kappa')];
    const above = { words: '\\section{Intro}' };
    expect(mark(at, at + 5)).toEqual({
      occurrence: undefined,
      otherCopies: [{ from: -17, ...above }],
    });
    expect(mark(last, last + 3).otherCopies).toEqual([{ from: -111, ...above }]);
    expect(mark(middle, middle + 5)).toEqual({
      occurrence: { index: 1, total: 2 },
      otherCopies: undefined,
    });
    // The first of the two is told by what follows the second.
    const first = text.indexOf('Alpha');
    expect(mark(first, first + 5).otherCopies).toEqual([
      { from: PARA.length + 2, words: '\\section{Outro}\n' },
    ]);
    const outro = text.indexOf('Outro');
    expect(Object.keys(makeOp(text, 'a.tex', outro, outro + 5, 'End', 'replace'))).not.toContain(
      'otherCopies',
    );
  });

  it('are told by the other copy as it is now, reworded since; one recorded without that, as before', () => {
    const [{ text, at }] = PASTED as [(typeof PASTED)[number]];
    const from = text.lastIndexOf('tau');
    const op = makeOp(text, 'a.tex', from, from + 12, 'NEW', 'replace');
    const anchor = createSourceAnchor('ANC-1', 'a.tex', text, from, from + 12);
    // The first one begins otherwise now: the copy is where it was, and that is noted.
    const reworded = text.replace('Alpha beta', 'Omega zeta');
    const now = rebaseOp(reworded, op);
    expect(now).toMatchObject({ status: 'rebased', confidence: 1, op: { from } });
    const followed = followAnchor(anchor, reworded);
    expect(followed.current).toMatchObject({ status: 'valid', confidence: 1, from });
    expect(followed.current.otherCopies).toEqual(now.op!.otherCopies);
    expect(rebaseOp(reworded, now.op!).status).toBe('valid');
    expect(followAnchor(followed, reworded)).toBe(followed);
    const gone = reworded.slice(0, at) + reworded.slice(at + PARA.length + 2);
    expect(rebaseOp(gone, now.op!).status).toBe('conflict');
    expect(followAnchor(followed, gone).current.status).toBe('orphaned');

    const { otherCopies, ...older } = op;
    expect(otherCopies).toHaveLength(1);
    expect(rebaseOp(PASTED[0]!.gone, older)).toMatchObject({
      status: 'rebased',
      op: { from: PASTED[0]!.gone.indexOf('tau') },
    });
  });

  it('are still theirs when both copies are made to read the same further on', () => {
    const figure = (file: string) =>
      `\\begin{figure}[ht]\n\\includegraphics[width=0.8\\textwidth]{${file}}\n\\caption{The kettle at noon, drawn from memory.}\n\\end{figure}\n\n`;
    const text = `One.\n\n${figure('lamp')}Two.\n\n${figure('dial')}Three.\n`;
    const from = text.lastIndexOf('ht');
    const op = makeOp(text, 'a.tex', from, from + 2, 't', 'replace');
    const anchor = createSourceAnchor('ANC-1', 'a.tex', text, from, from + 2);
    expect(op.otherCopies).toHaveLength(1);
    const same = text.replace('dial', 'lamp');
    expect(rebaseOp(same, op).op?.from).toBe(from);
    expect(followAnchor(anchor, same).current).toMatchObject({ status: 'valid', from });
  });

  it('are found as before the record was kept, whatever is typed, copied and taken out (property)', () => {
    const vocabulary =
      'the kettle timer lamp sings a yard before noon of red bell rope kept while rain shows under slow model'.split(
        ' ',
      );
    const words = (minLength: number, maxLength: number) =>
      fc.shuffledSubarray(vocabulary, { minLength, maxLength }).map((list) => `${list.join(' ')}.`);
    const blocks = fc.array(
      fc.oneof(
        words(6, 20),
        words(1, 3).map((title) => `\\section{${title}}`),
      ),
      { minLength: 2, maxLength: 6 },
    );
    const chosen = fc.record({
      blocks,
      copied: fc.nat(),
      to: fc.nat(),
      hasCopy: fc.boolean(),
      isFirst: fc.boolean(),
      cut: fc.tuple(fc.nat(), fc.nat(5)),
      side: fc.constantFrom('whole', 'start', 'end', 'inside'),
      what: fc.constantFrom('typed', 'struck', 'other gone', 'own gone'),
      where: fc.nat(),
    });
    const joined = (parts: readonly string[]) => `${parts.join('\n\n')}\n`;
    const startOf = (parts: readonly string[], n: number) =>
      parts.slice(0, n).reduce((at, part) => at + part.length + 2, 0);
    let [copies, same] = [0, 0];
    fc.assert(
      fc.property(chosen, (drawn) => {
        const { hasCopy, isFirst, side, what } = drawn;
        const parts = [...drawn.blocks];
        let own = drawn.copied % parts.length;
        const unit = parts[own]!;
        let other: number | undefined;
        if (hasCopy) {
          const put = drawn.to % (parts.length + 1);
          parts.splice(put, 0, unit);
          const both = [put, put <= own ? own + 1 : own].sort((a, b) => a - b);
          [own, other] = isFirst ? [both[0]!, both[1]!] : [both[1]!, both[0]!];
        }
        const places = [...unit.matchAll(/[a-z]+/g)].map((m) => [m.index, m.index + m[0].length]);
        const i = drawn.cut[0] % places.length;
        const j = Math.min(places.length - 1, i + drawn.cut[1]);
        const [start, end] = [
          side === 'whole' || side === 'start' ? 0 : places[i]![0]!,
          side === 'whole' || side === 'end' ? unit.length : places[j]![1]!,
        ];
        const text = joined(parts);
        const from = startOf(parts, own) + start;
        const to = startOf(parts, own) + end;
        const op = makeOp(text, 'a.tex', from, to, 'NEW', 'replace');
        const anchor = createSourceAnchor('ANC-1', 'a.tex', text, from, to);

        const without = (n: number) => joined(parts.filter((_, k) => k !== n));
        let now = text;
        let truth: number | undefined = from;
        if (what === 'own gone') [now, truth] = [without(own), undefined];
        else if (what === 'other gone' && other !== undefined) {
          now = without(other);
          if (other < own) truth = from - unit.length - 2;
        } else {
          const all = [...text.matchAll(/[a-z]+/g)].filter(
            (m) => m.index + m[0].length < from || m.index > to,
          );
          if (all.length === 0) return;
          const word = all[drawn.where % all.length]!;
          const [gone, put] = what === 'struck' ? [word[0].length, ''] : [0, 'warm '];
          now = text.slice(0, word.index) + put + text.slice(word.index + gone);
          if (word.index < from) truth = from + put.length - gone;
        }

        // As it was: the same mark without the record.
        const { otherCopies, ...olderOp } = op;
        const olderAnchor = structuredClone(anchor);
        delete olderAnchor.historical.otherCopies;
        delete olderAnchor.current.otherCopies;
        const [was, is] = [rebaseOp(now, olderOp), rebaseOp(now, op)];
        const wasOn = followAnchor(olderAnchor, now).current;
        const isOn = followAnchor(anchor, now).current;
        if (!otherCopies) {
          expect(is).toEqual(was);
          expect(isOn).toEqual(wasOn);
          return;
        }
        copies += 1;
        if (truth === undefined) {
          // One of fewer letters is no copy: any text repeats such.
          if (other === undefined || unit.length < 20) return;
          const onOther = startOf(parts, other) + start - (own < other ? unit.length + 2 : 0);
          expect(is.op?.from).not.toBe(onOther);
          if (isOn.from === onOther) expect(isOn.confidence).toBeLessThan(0.95);
          return;
        }
        // Letter for letter what is left when its own copy goes: nobody can tell.
        if (other !== undefined && now === without(own)) {
          same += 1;
          return;
        }
        if (was.op?.from === truth) expect(is.op?.from).toBe(truth);
        if (wasOn.status !== 'orphaned' && wasOn.from === truth)
          expect([isOn.from, isOn.confidence]).toEqual([truth, wasOn.confidence]);
      }),
      { numRuns: 3000 },
    );
    expect(copies).toBeGreaterThan(500);
    expect(same).toBeGreaterThan(20);
  });
});
