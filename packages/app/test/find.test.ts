/**
 * ⌘F (0.2 plan, "The basic keys"): which places of a text are the words looked for, what the box
 * says, and that Source leaves the box's keys to the window. The box in every part of the window,
 * with real clicks and keys: scripts/webview-scenarios/pages/app-find-*.html.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EditorState } from '@codemirror/state';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BREAK,
  foundWords,
  hasWords,
  MOST_FOUND,
  placesOf,
  wordsPattern,
  wordsToFind,
  type Piece,
} from '../src/shared/find-words.js';
import { editorKeys } from '../src/workbench/editor-keys.js';
import { sourceQuery, type SourceFindOptions } from '../src/workbench/find-in-source.js';

const REPO = path.resolve(import.meta.dirname, '../../..');
const has = (text: string, words: string, brokenLines = false) =>
  hasWords(text, wordsPattern(words, brokenLines)!);
/** The words found, as they are read. */
const read = (pieces: Piece[], words: string) =>
  placesOf(pieces, wordsPattern(words)!).map((spans) =>
    spans.map(({ piece, from, to }) => pieces[piece]!.text.slice(from, to)).join(''),
  );

describe('the words looked for', () => {
  it('are found however they are written: capitals, accents, quotation marks and dashes', () => {
    expect(has('The Second Layout', 'second layout')).toBe(true);
    expect(has('a café in Zürich', 'cafe')).toBe(true);
    expect(has('a cafe\u0301 in Zürich', 'cafe')).toBe(true);
    expect(has('ZÜRICH', 'zurich')).toBe(true);
    // An accent that is typed is meant.
    expect(has('a cafe', 'café')).toBe(false);
    expect(has('the owner’s “clock”', 'owner\'s "clock"')).toBe(true);
    expect(has("the owner's clock", 'owner’s')).toBe(true);
    expect(has('1990–2000', '1990-2000')).toBe(true);
  });

  it('are found over a line’s end, on a page also in a word broken there', () => {
    expect(has('the second\n  layout', 'second layout')).toBe(true);
    expect(has('the second\u00a0layout', 'second layout')).toBe(true);
    expect(has('the sec-\nond layout', 'second layout', true)).toBe(true);
    expect(has('a round-\ntrip rate', 'round-trip', true)).toBe(true);
    expect(has('the sec-\nond layout', 'second layout')).toBe(false);
  });

  it('are words, whatever signs they have', () => {
    for (const words of ['O(n)', '99.4%', 'a|b', '\\cite{x}', '[1]', '$x^2$', 'a/b', '*', '面積'])
      expect([words, has(`some ${words} here`, words), has('some others', words)]).toEqual([
        words,
        true,
        false,
      ]);
    expect(wordsPattern('')).toBeUndefined();
    expect(wordsPattern('  \n')).toBeUndefined();
  });

  it('are found around a change both as it was and as it would be, each place once', () => {
    const pieces: Piece[] = [
      { text: 'and the ' },
      { text: 'quick', change: 'out' },
      { text: 'second', change: 'in' },
      { text: ' layout, the end' },
    ];
    expect(read(pieces, 'the quick layout')).toEqual(['the quick layout']);
    expect(read(pieces, 'the second layout')).toEqual(['the second layout']);
    expect(read(pieces, 'quicksecond')).toEqual([]);
    expect(read(pieces, 'the')).toEqual(['the', 'the']);
    expect(read(pieces, 'layout')).toEqual(['layout']);
    // Letters put into a word that stays.
    expect(read([{ text: 'colo' }, { text: 'u', change: 'in' }, { text: 'r' }], 'colour')).toEqual([
      'colour',
    ]);
  });

  it('are found around what one put in and another took out again, and in it', () => {
    const pieces: Piece[] = [
      { text: 'the ' },
      { text: 'quick', change: 'out' },
      { text: 'second ', change: 'in' },
      { text: 'brisk ', change: 'gone' },
      { text: 'calm', change: 'in' },
      { text: ' layout' },
    ];
    for (const words of [
      ...['the quick layout', 'the second calm layout', 'brisk', 'second brisk calm'],
      ...['quick', 'calm layout', 'the'],
    ]) {
      expect(read(pieces, words), words).toEqual([words]);
    }
    expect(read(pieces, 'quick brisk')).toEqual([]);
  });

  it('are not found from one paragraph into the next', () => {
    expect(read([{ text: 'the end' }, BREAK, { text: 'of it' }], 'end of')).toEqual([]);
    expect(read([{ text: 'the end ' }, { text: 'of it' }], 'end of')).toEqual(['end of']);
  });

  it('property: a text in any pieces has them where the whole text has them', () => {
    const letters = fc.string({ unit: fc.constantFrom('a', 'b', ' '), maxLength: 12 });
    fc.assert(
      fc.property(fc.array(letters, { maxLength: 8 }), letters, (texts, words) => {
        const pattern = wordsPattern(words);
        fc.pre(pattern !== undefined);
        const whole = texts.join('');
        const expected = [...whole.matchAll(pattern!)].map((match) => [match.index, match[0]]);
        const starts = texts.map((_, i) => texts.slice(0, i).join('').length);
        const pieces = texts.map((text) => ({ text }));
        const found = placesOf(pieces, pattern!).map((spans) => [
          starts[spans[0]!.piece]! + spans[0]!.from,
          spans.map(({ piece, from, to }) => texts[piece]!.slice(from, to)).join(''),
        ]);
        expect(found).toEqual(expected);
      }),
    );
  });

  it('are counted up to a number that still says something', () => {
    const pieces = [{ text: 'a '.repeat(MOST_FOUND + 5) }];
    expect(placesOf(pieces, wordsPattern('a')!)).toHaveLength(MOST_FOUND);
  });
});

describe('the box', () => {
  it('says how many there are, and which one is shown', () => {
    expect(foundWords('station', { count: 12, at: 3 })).toBe('3 of 12');
    expect(foundWords('station', { count: 0 })).toBe('No matches');
    expect(foundWords('station', { count: 1 })).toBe('1 match');
    expect(foundWords('station', { count: 2400 })).toBe('2,400 matches');
    expect(foundWords('e', { count: MOST_FOUND, at: 1 })).toBe('1 of 10,000 or more');
    expect(foundWords('', { count: 0 })).toBe('');
  });

  it('takes the words chosen in one line, but no whole passage', () => {
    expect(wordsToFind('  the second\n layout ')).toBe('the second layout');
    expect(wordsToFind('long '.repeat(60))).toBe('');
  });

  it('has its keys in Source and in a note: they are left to the window', () => {
    const keys = editorKeys(() => undefined).map(({ key, mac }) => mac ?? key);
    for (const key of ['Mod-f', 'Mod-g', 'F3']) expect(keys).not.toContain(key);
    expect(keys).toContain('Mod-d');
  });
});

describe('in Source', () => {
  const PLAIN: SourceFindOptions = {
    matchCase: false,
    regexp: false,
    wholeWords: false,
    replace: '',
  };
  const found = (
    text: string,
    words: string,
    options: Partial<SourceFindOptions> = {},
    isLatex = true,
  ) => {
    const state = EditorState.create({ doc: text });
    const cursor = sourceQuery(words, { ...PLAIN, ...options }, isLatex).getCursor(state);
    const all: string[] = [];
    for (let next = cursor.next(); !next.done; next = cursor.next())
      all.push(state.sliceDoc(next.value.from, next.value.to));
    return all;
  };

  it('words are as typed: LaTeX is no code to be read, and one sign is not another', () => {
    expect(found('\\textbf{a} \\newline $x^2$', '\\textbf')).toEqual(['\\textbf']);
    expect(found('\\textbf{a} \\newline $x^2$', '\\newline')).toEqual(['\\newline']);
    expect(found('a $x^2$ b', '$x^2$')).toEqual(['$x^2$']);
    expect(found("l’état, l'etat", "l'etat")).toEqual(["l'etat"]);
    expect(found('1990–2000, 1990-2000', '1990-2000')).toEqual(['1990-2000']);
  });

  it('in LaTeX a space between words is also a line’s end; other spaces are what they are', () => {
    expect(found('the second\n  layout', 'second layout')).toEqual(['second\n  layout']);
    expect(found('the second\n\nlayout', 'second layout')).toEqual([]);
    expect(found('one  two three', '  ')).toEqual(['  ']);
    // Not past a comment, nor where the end of a line is more than a space.
    expect(found('a % the second\nlayout', 'second layout')).toEqual([]);
    expect(found('50\\% second\nlayout', 'second layout')).toEqual(['second\nlayout']);
    expect(found('a \\\\% second\nlayout', 'second layout')).toEqual([]);
    expect(found('# The second\nlayout', 'second layout', {}, false)).toEqual([]);
  });

  it('match case, whole words and a regular expression do what they say', () => {
    const text = 'The other lathe, the rest';
    expect(found(text, 'the')).toHaveLength(4);
    expect(found(text, 'the', { matchCase: true })).toHaveLength(3);
    expect(found(text, 'the', { wholeWords: true })).toEqual(['The', 'the']);
    expect(found(text, 'l.t', { regexp: true })).toEqual(['lat']);
    expect(found(text, 'l.t')).toEqual([]);
    expect(sourceQuery('(', { ...PLAIN, regexp: true }).valid).toBe(false);
  });
});

describe('the views’ pages', () => {
  it('have what ⌘F looks through in them, and the review hears what is looked for', () => {
    const text = (...file: string[]) =>
      fs.readFileSync(path.join(REPO, 'packages', ...file), 'utf8');
    const pages = [
      ...[
        ...['webview.ts', 'schema.ts', 'structural-decorations.ts'],
        ...['who-wrote.ts', 'change-words.ts', 'pictures.ts'],
      ].map((file) => text('webview-doc', 'src', file)),
      text('webview-pdf', 'src', 'webview.ts'),
      ...['webview.ts', 'also-changes.ts'].map((file) => text('extension', 'src', 'sidebar', file)),
    ].join('\n');
    const inView = text('app', 'src', 'webview', 'find-in-view.ts');
    const inPage = text('app', 'src', 'shared', 'find-in-page.ts');
    const names = [...`${inView}${inPage}`.matchAll(/\.((?:palimtex|ptx)-[a-z-]+)/g)].map(
      (match) => match[1]!,
    );
    expect(new Set(names).size).toBeGreaterThan(7);
    expect(names.filter((name) => !pages.includes(name))).toEqual([]);
    expect(inView).toContain("'palimtex:looking'");
    expect(pages).toContain("'palimtex:looking'");
  });
});
