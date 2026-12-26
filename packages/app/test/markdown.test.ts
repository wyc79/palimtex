/** What an agent writes, as the chat reads it (no DOM: the parsed form). */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown, type Inline } from '../src/workbench/markdown.js';

/** Inline parts in a short form: `*strong*`, `/em/`, `code`, <link>, [id]. */
const shortOf = (parts: Inline[]): string =>
  parts
    .map((part) => {
      switch (part.kind) {
        case 'text':
          return part.text;
        case 'code':
          return `\`${part.text}\``;
        case 'strong':
          return `*${shortOf(part.children)}*`;
        case 'em':
          return `/${shortOf(part.children)}/`;
        case 'link':
          return `<${part.href}|${shortOf(part.children)}>`;
        case 'item':
          return `[${part.id}]`;
      }
    })
    .join('');
const inline = (text: string, notReal?: ReadonlySet<string>) => shortOf(parseInline(text, notReal));

describe('an agent’s words', () => {
  it('names comments and suggestions as things to open, and nothing that only looks like one', () => {
    expect(inline('I answered C004 with REV-012 (see C010).')).toBe(
      'I answered [C004] with [REV-012] (see [C010]).',
    );
    expect(inline('SEND-001, BATCH-002, C4, XC004, REV-0123a and `palimtex get C004`')).toBe(
      'SEND-001, BATCH-002, C4, XC004, REV-0123a and `palimtex get C004`',
    );
    // Alone in backticks, as models write it, it is one too.
    expect(inline('`C004` and ` REV-k7qm-013 `, not `C4`')).toBe(
      '[C004] and [REV-k7qm-013], not `C4`',
    );
    expect(inline('**REV-001**: shorter')).toBe('*[REV-001]*: shorter');
  });

  it('KF-D113 v5: names what is not in the review as plain words', () => {
    expect(inline('REV-001 and REV-051, see C099.', new Set(['REV-051', 'C099']))).toBe(
      '[REV-001] and REV-051, see C099.',
    );
    expect(inline('**REV-051**', new Set(['REV-051']))).toBe('*REV-051*');
  });

  it('KF-D115 v2: names comments and suggestions of a paper kept per person as things to open', () => {
    expect(inline('C-ana-004 has REV-ana-012; C-ana and REV-ana-12x do not.')).toBe(
      '[C-ana-004] has [REV-ana-012]; C-ana and REV-ana-12x do not.',
    );
  });

  it('leaves LaTeX as it is written', () => {
    for (const text of [
      '\\citep{smith_2020} and \\label{fig_a_b}',
      '$x_i * y_i * z_i$ with \\textbf{words}',
      'table_one, table_two',
      'a ** b ** c',
    ]) {
      expect(inline(text)).toBe(text);
    }
  });

  it('reads emphasis, code and links; only web links are links', () => {
    expect(inline('**Two** things: *one* and _the other_')).toBe(
      '*Two* things: /one/ and /the other/',
    );
    expect(inline('``a `b` c``')).toBe('`a `b` c`');
    expect(inline('[the guide](https://example.org/a_b) or https://example.org/x.')).toBe(
      '<https://example.org/a_b|the guide> or <https://example.org/x|https://example.org/x>.',
    );
    expect(inline('[run](javascript:alert(1)) [file](file:///etc/passwd)')).toBe(
      '[run](javascript:alert(1)) [file](file:///etc/passwd)',
    );
  });

  it('reads lists with what is under their items, headings, code and tables', () => {
    const blocks = parseMarkdown(
      [
        '## What changed',
        'Three things:',
        '1. The abstract',
        '   - shorter',
        '   - plainer',
        '2. The table',
        '',
        'Then:',
        '```latex',
        '\\begin{table} % - not a list',
        '```',
        '| Row | Before |',
        '|---|---|',
        '| One | C004 |',
        '---',
        '> quoted',
      ].join('\n'),
    );
    expect(blocks.map((block) => block.kind)).toEqual([
      'heading',
      'paragraph',
      'list',
      'paragraph',
      'code',
      'table',
      'quote',
    ]);
    const list = blocks[2] as Extract<(typeof blocks)[number], { kind: 'list' }>;
    // Three backticks around words of one line are words in code, not a block to the end.
    expect(parseMarkdown('```a b``` is it\n\nnext').map((block) => block.kind)).toEqual([
      'paragraph',
      'paragraph',
    ]);
    expect(list.start).toBe(1);
    expect(list.items.map((item) => item.map((inner) => inner.kind))).toEqual([
      ['paragraph', 'list'],
      ['paragraph'],
    ]);
    expect(blocks[4]).toEqual({ kind: 'code', text: '\\begin{table} % - not a list' });
    const table = blocks[5] as Extract<(typeof blocks)[number], { kind: 'table' }>;
    expect(table.rows.map((row) => row.map(shortOf))).toEqual([
      ['Row', 'Before'],
      ['One', '[C004]'],
    ]);
  });

  it('does not take a year that starts a line for a list', () => {
    expect(parseMarkdown('It was first seen in\n1998. Later work agrees.')).toHaveLength(1);
  });

  it('never fails or loses words, also while they are still coming', () => {
    const piece = fc.constantFrom(
      '**',
      '*',
      '_',
      '`a',
      '```\n',
      '- ',
      '1. ',
      '| ',
      '|--|',
      '\n',
      '> ',
      '# ',
      ' ',
      'word',
      'C004',
      'REV-012',
      '[a](https://e.org)',
      '\\cite{a_b}',
    );
    const wordsOf = (value: unknown): string =>
      Array.isArray(value)
        ? value.map(wordsOf).join('')
        : value && typeof value === 'object'
          ? Object.entries(value)
              .map(([key, inner]) => (key === 'kind' || key === 'href' ? '' : wordsOf(inner)))
              .join('')
          : typeof value === 'string'
            ? value
            : '';
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 40 }), (pieces) => {
        const text = pieces.join('');
        const count = (within: string) => within.split('word').length;
        expect(count(wordsOf(parseMarkdown(text)))).toBe(count(text));
      }),
      { numRuns: 2000 },
    );
  });
});
