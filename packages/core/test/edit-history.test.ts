import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  EditHistory,
  applyOps,
  applyTextChanges,
  changesAfter,
  joinInsertions,
  makeOp,
  placeAfter,
  textChanges,
  typedChange,
} from '@palimtex/core/browser';
import { LongEdit } from '../src/source/long-edits.js';

/** A paper's text edited as Editing mode and Source do: every change recorded, undone, redone. */
class Paper {
  history = new EditHistory();
  now = 0;
  constructor(public text: string) {}

  change(next: string, how: { typing?: boolean; pause?: number } = {}): void {
    this.now += how.pause ?? 50;
    const changes = textChanges(this.text, next);
    if (changes.length > 0)
      this.history = this.history.record(changes, { typing: how.typing ?? false, at: this.now });
    this.text = next;
  }

  /** Type at the end, letter by letter. */
  type(words: string, pause?: number): void {
    for (const [i, letter] of [...words].entries())
      this.change(this.text + letter, { typing: true, pause: i === 0 ? pause : undefined });
  }

  undo(): boolean {
    return this.step('undo');
  }
  redo(): boolean {
    return this.step('redo');
  }
  /** The text changed elsewhere (another program, an accepted suggestion). */
  elsewhere(next: string): void {
    this.history = this.history.follow(textChanges(this.text, next));
    this.text = next;
  }
  private step(way: 'undo' | 'redo'): boolean {
    const step = this.history[way]();
    if (!step) return false;
    this.text = applyTextChanges(this.text, step.changes);
    this.history = step.history;
    return true;
  }
}

describe('textChanges', () => {
  it('finds the one stretch that differs', () => {
    expect(textChanges('the slow kettle', 'the quick kettle')).toEqual([
      { from: 4, removed: 'slow', inserted: 'quick' },
    ]);
    expect(textChanges('same', 'same')).toEqual([]);
  });

  it('never cuts an emoji or a Windows line ending in two', () => {
    expect(textChanges('a 😀 b', 'a 😃 b')).toEqual([{ from: 2, removed: '😀', inserted: '😃' }]);
    expect(textChanges('a\rb', 'a\r\nb')[0]?.from).toBe(1);
  });

  it('keeps apart what differs in two places of a text', () => {
    const before = 'One slow kettle.\n\nTwo stations.\n\nThree people.\n';
    const after = 'One old kettle.\n\nTwo stations.\n\nThree tired people.\n';
    const changes = textChanges(before, after);
    expect(changes).toHaveLength(2);
    expect(applyTextChanges(before, changes)).toBe(after);
  });

  it('puts a line under a paragraph where it is, with whatever changed after it', () => {
    for (const eol of ['\n', '\r\n']) {
      for (const line of ['Both agreed.', '% check this', '\\item Half.']) {
        const before = ['It was timed.', '', 'The cup was cold.', ''].join(eol);
        const after = ['It was timed.', line, '', 'The cup was hot.', ''].join(eol);
        expect(textChanges(before, after)).toEqual([
          { from: 'It was timed.'.length, removed: '', inserted: `${eol}${line}` },
          { from: before.indexOf('cold'), removed: 'cold', inserted: 'hot' },
        ]);
      }
    }
  });

  /** The changes in their order, no two at one place, and what they make of the text. */
  const giveOther = (before: string, after: string) => {
    const changes = textChanges(before, after);
    expect(applyTextChanges(before, changes)).toBe(after);
    for (const [i, { from, removed }] of changes.entries())
      expect(from + removed.length).toBeLessThan(changes[i + 1]?.from ?? before.length + 1);
  };

  it('gives a paper with lines put in, taken out and changed (property)', () => {
    const word = fc.constantFrom('the', 'kettle', 'cup', 'was', 'cold', 'timed', 'twice');
    const line = fc
      .tuple(
        fc.constantFrom('', '', '% ', '\\item '),
        fc.array(word, { minLength: 1, maxLength: 5 }),
      )
      .map(([command, words]) => `${command}${words.join(' ')}.`);
    const paragraph = fc.array(line, { minLength: 1, maxLength: 3 });
    const edit = fc.record({
      at: fc.nat(30),
      how: fc.constantFrom('put in', 'taken out', 'changed'),
      line: fc.oneof(line, fc.constant('')),
    });
    fc.assert(
      fc.property(
        fc.array(paragraph, { minLength: 2, maxLength: 6 }),
        fc.array(edit, { minLength: 1, maxLength: 5 }),
        fc.constantFrom('\n', '\r\n'),
        (paragraphs, edits, eol) => {
          const before = paragraphs.flatMap((lines) => [...lines, '']);
          const after = [...before];
          for (const { at, how, line: words } of edits)
            after.splice(
              at % after.length,
              how === 'put in' ? 0 : 1,
              ...(how === 'taken out' ? [] : [words]),
            );
          giveOther(before.join(eol), after.join(eol));
        },
      ),
      { numRuns: 2000 },
    );
  });

  it('gives the other text, whatever the two are (property)', () => {
    const words = fc
      .array(fc.constantFrom('a', 'b', 'kettle', ' ', '\n', '\r\n', '😀', '书', '.'), {
        maxLength: 30,
      })
      .map((parts) => parts.join(''));
    fc.assert(
      fc.property(words, words, (before, after) => giveOther(before, after)),
      { numRuns: 5000 },
    );
  });
});

describe('LongEdit (KF-D159)', () => {
  it('gives all of the new text, whatever is asked, or nothing (property)', () => {
    const word = fc.constantFrom(
      'one',
      'two',
      'three',
      'four',
      'fünf',
      '六',
      '七',
      '8',
      '\\cite{a}',
      '',
    );
    const text = fc
      .array(fc.tuple(word, fc.constantFrom(' ', ' ', '\n', '\r\n\r\n', ', ')), { maxLength: 80 })
      .map((words) => words.flat().join(''));
    const rare = fc.nat(400).map((n) => `w${n} `);
    const mixed = fc.array(fc.oneof(text, rare), { maxLength: 12 }).map((parts) => parts.join(''));
    let told = 0;
    fc.assert(
      fc.property(mixed, mixed, mixed, fc.nat(), fc.nat(), (same, was, is, at, length) => {
        const [before, after] = [`${same}${was}${same}`, `${same}${is}${same}`];
        const from = at % (before.length + 1);
        const to = Math.min(before.length, from + (length % 90));
        const work = { left: 1_000_000 };
        const changes = new LongEdit(before, after).around(from, to, work);
        expect(work.left).toBeGreaterThanOrEqual(0);
        if (!changes) return;
        told += 1;
        const parts = changes.map(({ from: first, to: last, replacement }) => ({
          from: first,
          removed: before.slice(first, last),
          inserted: replacement,
        }));
        parts.reduce(
          (end, { from: first }) => (expect(first).toBeGreaterThanOrEqual(end), first),
          0,
        );
        expect(applyTextChanges(before, parts)).toBe(after);
      }),
      { numRuns: 500 },
    );
    expect(told).toBeGreaterThan(100);
  });
});

describe('an edit and a place in a text that others changed', () => {
  const before = 'The slow kettle boiled over at noon.';
  const theirs = textChanges(before, 'One very slow kettle sang at noon.');

  it('stay with their words', () => {
    const mine = textChanges(before, 'The slow pan boiled over at dusk.');
    const after = changesAfter(mine, theirs)!;
    expect(applyTextChanges('One very slow kettle sang at noon.', after)).toBe(
      'One very slow pan sang at dusk.',
    );
    const kettle = placeAfter(before.indexOf('kettle'), theirs);
    expect('One very slow kettle sang at noon.'.slice(kettle)).toBe('kettle sang at noon.');
  });

  it('are not made on words that are gone', () => {
    const mine = textChanges(before, before.replace('boiled over', 'boiled'));
    expect(changesAfter(mine, theirs)).toBeUndefined();
  });
});

describe('joinInsertions', () => {
  it('makes several paragraphs pasted at one place one insertion, in their order', () => {
    const text = 'Above.\n\nBelow.\n';
    const at = (from: number, to: number, put: string) =>
      makeOp(text, 'a.tex', from, to, put, 'insert');
    const ops = joinInsertions([at(0, 5, 'Over'), at(8, 8, 'One.\n\n'), at(8, 8, 'Two.\n\n')]);
    expect(applyOps(text, ops)).toBe('Over.\n\nOne.\n\nTwo.\n\nBelow.\n');
  });
});

describe('EditHistory (KF D133)', () => {
  it('takes back one change at a time and brings them back in order', () => {
    const paper = new Paper('One.');
    paper.change('One. Two.');
    paper.change('\\textbf{One}. Two.');
    expect(paper.undo()).toBe(true);
    expect(paper.text).toBe('One. Two.');
    paper.undo();
    expect(paper.text).toBe('One.');
    expect(paper.undo()).toBe(false);
    paper.redo();
    paper.redo();
    expect(paper.text).toBe('\\textbf{One}. Two.');
    expect(paper.redo()).toBe(false);
  });

  it('takes words typed without a pause as one change, and after a pause as another', () => {
    const paper = new Paper('');
    paper.type('first');
    paper.type(' second', 900);
    paper.undo();
    expect(paper.text).toBe('first');
    paper.undo();
    expect(paper.text).toBe('');
  });

  it('takes a change made for the person back with the words they typed it in (KF D144)', () => {
    const paper = new Paper('It sang. So.');
    paper.change('It sang. It cost $5. So.');
    paper.change('It sang. It cost $5.\n\n So.');
    paper.change('It really sang. It cost $5.\n\n So.');
    paper.undo();
    const from = paper.text.indexOf('$');
    const sign = { from, removed: '$', inserted: '\\$' };
    paper.history = paper.history.into(sign);
    paper.text = applyTextChanges(paper.text, [sign]);
    paper.redo();
    expect(paper.text).toBe('It really sang. It cost \\$5.\n\n So.');
    paper.undo();
    paper.undo();
    expect(paper.text).toBe('It sang. It cost \\$5. So.');
    paper.undo();
    expect(paper.text).toBe('It sang. So.');
    expect(paper.undo()).toBe(false);
    paper.redo();
    expect(paper.text).toBe('It sang. It cost \\$5. So.');
    // In words nobody typed here it is nobody's to take back.
    paper.history = paper.history.into({ from: 0, removed: 'I', inserted: 'i' });
    paper.text = `i${paper.text.slice(1)}`;
    paper.undo();
    expect(paper.text).toBe('it sang. So.');
  });

  it('does not join typing to a paste, or to typing in another place', () => {
    const paper = new Paper('ab');
    paper.change('abPASTED');
    paper.change('abPASTEDx', { typing: true });
    paper.change('yabPASTEDx', { typing: true });
    paper.undo();
    expect(paper.text).toBe('abPASTEDx');
    paper.undo();
    expect(paper.text).toBe('abPASTED');
    paper.undo();
    expect(paper.text).toBe('ab');
  });

  it('takes one change in several places back whole', () => {
    const paper = new Paper('kettle, then kettle, then kettle');
    paper.change('pan, then pan, then pan');
    paper.undo();
    expect(paper.text).toBe('kettle, then kettle, then kettle');
    paper.redo();
    expect(paper.text).toBe('pan, then pan, then pan');
  });

  it('has nothing to bring back after a new change', () => {
    const paper = new Paper('a');
    paper.change('ab');
    paper.undo();
    paper.change('ac');
    expect(paper.redo()).toBe(false);
    paper.undo();
    expect(paper.text).toBe('a');
  });

  it('does not join typing to a change just brought back', () => {
    const paper = new Paper('');
    paper.type('ab');
    paper.undo();
    paper.redo();
    paper.type('c');
    paper.undo();
    expect(paper.text).toBe('ab');
  });

  it('gives back what was selected, wherever it is by then', () => {
    let history = new EditHistory();
    history = history.record([{ from: 4, removed: 'slow', inserted: 'old' }], {
      typing: false,
      at: 0,
      selection: [{ anchor: 4, head: 8 }],
    });
    history = history.follow([{ from: 0, removed: '', inserted: 'So ' }]);
    expect(history.undo()).toMatchObject({
      changes: [{ from: 7, removed: 'old', inserted: 'slow' }],
      selection: [{ anchor: 7, head: 11 }],
    });
  });

  it('leaves alone what was changed elsewhere, before or after it', () => {
    const paper = new Paper('one two three');
    paper.change('one TWO three');
    paper.elsewhere('ONE! TWO three');
    paper.elsewhere('ONE! TWO three, four');
    paper.undo();
    expect(paper.text).toBe('ONE! two three, four');
  });

  it('keeps a change between several made elsewhere at once', () => {
    const paper = new Paper('one two three');
    paper.change('one TWO three');
    paper.elsewhere('ONE! TWO three, four');
    paper.undo();
    expect(paper.text).toBe('ONE! two three, four');
    paper.redo();
    expect(paper.text).toBe('ONE! TWO three, four');
  });

  it('puts words taken out back in their place, not at the end of what came instead', () => {
    const before = 'The slow kettle boiled.\n\nIt was noon.\n\nThe end.\n';
    const paper = new Paper(before);
    paper.change(before.replace('slow ', ''));
    paper.elsewhere('A kettle boiled.\n\nIt was midnight.\n\nThe very end.\n');
    paper.undo();
    expect(paper.text).toBe('A slow kettle boiled.\n\nIt was midnight.\n\nThe very end.\n');
  });

  it('forgets a change whose words were changed elsewhere, and keeps the ones before it', () => {
    const paper = new Paper('one two three');
    paper.change('one two THREE');
    paper.change('one TWO THREE');
    paper.elsewhere('one 2 THREE');
    paper.undo();
    expect(paper.text).toBe('one 2 three');
    expect(paper.undo()).toBe(false);
  });

  it('gives back what was selected where it is after ⌘Z, a change made elsewhere and ⌘Y', () => {
    const before = 'A first paragraph, rather long.\n\nThe last cup was cold.';
    const cold = { anchor: before.indexOf('cold'), head: before.length - 1 };
    const paper = new Paper(before);
    const after = before.replace('cold', 'hot');
    paper.history = paper.history.record(textChanges(before, after), {
      typing: false,
      at: 0,
      selection: [cold],
    });
    paper.text = after;
    paper.undo();
    paper.elsewhere(before.replace('A first paragraph, rather long.', 'Short.'));
    paper.redo();
    const [{ anchor, head }] = paper.history.undo()!.selection as [typeof cold];
    paper.undo();
    expect(paper.text.slice(anchor, head)).toBe('cold');
  });

  it('keeps one’s own between two changes made elsewhere of up to 3,000 words', () => {
    const words = (word: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${word}${i % 7 ? '' : ','} \\emph{${i}}`).join(' ');
    for (const count of [900, 1100, 3000]) {
      const paper = new Paper(`A tpyo here.\n\nThe cup was cold.\n\n${words('old', count)}`);
      paper.change(paper.text.replace('cold', 'hot'));
      const added = `\n\n\\section{New}\n${words('added', count)}\n`;
      paper.elsewhere(`${paper.text.replace('tpyo', 'typo')}${added}`);
      expect(paper.undo()).toBe(true);
      expect(paper.text).toContain('A typo here.\n\nThe cup was cold.');
      expect(paper.text.endsWith(added)).toBe(true);
      // The paragraph after it written anew, and one before it.
      const again = new Paper(`One line.\n\nThe cup was cold.\n\n${words('old', count)}\n\nEnd.`);
      again.change(again.text.replace('cold', 'hot'));
      again.elsewhere(
        again.text.replace(words('old', count), words('new', count)).replace('One line', 'Two'),
      );
      expect(again.undo()).toBe(true);
      expect(again.text).toBe(`Two.\n\nThe cup was cold.\n\n${words('new', count)}\n\nEnd.`);
    }
  });

  it('keeps one’s own in a paragraph between prose written anew, 100 to 1,000 words on each side', () => {
    const vocabulary = (
      'the of and to in a is it that was for as with on at by from this which but not we they ' +
      'when first then however while after before because each every most some other two three ' +
      'time table result rate cup kettle station steam water morning shift week person measure ' +
      'change small large early late slow quick again further second last next model error value ' +
      'line count record report room wall light sound paper note reason answer question part half'
    ).split(' ');
    let seed = 7;
    const random = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    // Common words come often, as in any prose, and each stretch has a few that are there once.
    const sentence = () => {
      const words = Array.from(
        { length: 8 + Math.floor(random() * 14) },
        () => vocabulary[Math.floor(random() ** 1.5 * vocabulary.length)]!,
      );
      return `${words.join(' ')}.`;
    };
    const prose = (count: number) => {
      const paragraphs: string[] = [];
      for (let words = 0; words < count;) {
        const paragraph = Array.from({ length: 3 + Math.floor(random() * 4) }, sentence).join(' ');
        paragraphs.push(paragraph);
        words += paragraph.split(' ').length;
      }
      return paragraphs.join('\n\n');
    };
    for (const count of [100, 200, 300, 500, 1000]) {
      for (let i = 0; i < 25; i++) {
        const own = prose(60);
        const paper = new Paper([prose(count), own, prose(count)].join('\n\n'));
        const place = paper.text.indexOf(own) + own.indexOf(' ', own.length / 2);
        paper.change(`${paper.text.slice(0, place)} rather${paper.text.slice(place)}`);
        const mine = paper.text
          .slice(paper.text.indexOf(own.slice(0, 40)))
          .slice(0, own.length + 7);
        const [before, after] = [prose(count), prose(count)];
        paper.elsewhere([before, mine, after].join('\n\n'));
        expect([count, i, paper.undo()]).toEqual([count, i, true]);
        expect(paper.text).toBe([before, own, after].join('\n\n'));
      }
    }
  });

  it('takes back one’s own word after a block was moved past its paragraph', () => {
    const OWN = 'The slow kettle boiled over at noon, and nobody in the station had seen it do so.';
    const blocks = [
      '\\begin{equation}\n  y = a x + b\n\\end{equation}',
      '\\begin{figure}\n  \\centering\n  \\caption{The kettle.}\n\\end{figure}',
      '\\begin{itemize}\n  \\item One pot\n  \\item Two pans\n\\end{itemize}',
    ];
    const paper = (...parts: string[]) => ['We timed every cup.', ...parts, 'That is all.', ''];
    for (const block of blocks) {
      for (const [next, then] of [
        ['Nobody drank it.', 'The first cup was cold.'],
        ['Nobody drank it.', 'Nobody drank it.'],
      ] as const) {
        for (const isDown of [true, false]) {
          const at = (own: string, isMoved: boolean, last: string) =>
            paper(...(isMoved === isDown ? [own, block] : [block, own]), last).join('\n\n');
          const view = new Paper(at(OWN, false, next));
          view.change(view.text.replace('every cup', 'each cup'));
          view.change(view.text.replace('slow', 'first'));
          const pulled = at(OWN.replace('slow', 'first'), true, then);
          view.elsewhere(pulled.replace('every cup', 'each cup'));
          expect(view.undo()).toBe(true);
          expect(view.text).toBe(at(OWN, true, then).replace('every cup', 'each cup'));
          expect(view.undo()).toBe(true);
          expect(view.text).toBe(at(OWN, true, then));
        }
      }
    }
  });

  it('drops a step that came to nothing: a letter typed and struck, a word typed over itself', () => {
    const paper = new Paper('One slow kettle.');
    paper.change('One old kettle.');
    paper.change('One old kettle. x', { typing: true, pause: 900 });
    paper.change('One old kettle.', { typing: true });
    expect(paper.undo()).toBe(true);
    expect(paper.text).toBe('One slow kettle.');
    expect(paper.undo()).toBe(false);
    paper.redo();
    expect(paper.text).toBe('One old kettle.');
    expect(paper.redo()).toBe(false);
  });

  it('does not join what one cursor deletes to words typed with another', () => {
    const before = 'One cup, two cups.';
    let history = new EditHistory().record(
      [
        { from: 4, removed: 'cup', inserted: 'pot' },
        { from: 13, removed: 'cups', inserted: 'pots' },
      ],
      { typing: true, at: 0 },
    );
    const typed = 'One pot, two pots.';
    const next = [
      { from: 4, removed: 'pot, two po', inserted: '' },
      { from: 15, removed: '', inserted: 'x' },
    ];
    history = history.record(next, { typing: true, at: 100 });
    const undone = history.undo()!;
    expect(applyTextChanges(applyTextChanges(typed, next), undone.changes)).toBe(typed);
    expect(applyTextChanges(typed, undone.history.undo()!.changes)).toBe(before);
  });

  it('keeps one’s own between long changes also where every word is there more than once', () => {
    const words = (word: string) =>
      Array.from({ length: 1500 }, (_, i) => `${word}${i % 50}`).join(' ');
    const made = (a: string, b: string) => `${words(a)}\n\nold1 one new1\n\n${words(b)}`;
    const paper = new Paper(made('old', 'was'));
    paper.change(paper.text.replace('one', 'old2'));
    paper.elsewhere(made('new', 'is').replace('one', 'old2'));
    expect(paper.undo()).toBe(true);
    expect(paper.text).toBe(made('new', 'is'));
  });

  it('takes back a paragraph of one’s own with another’s new one right before or after it', () => {
    for (const [first, second] of [
      ['Mine.', 'Theirs.'],
      ['Theirs.', 'Mine.'],
    ] as const) {
      for (const end of ['\n\nLast.\n', '\n']) {
        const paper = new Paper(`First.${end}`);
        paper.change(`First.\n\nMine.${end}`);
        paper.elsewhere(`First.\n\n${first}\n\n${second}${end}`);
        expect(paper.undo()).toBe(true);
        expect(paper.text).toBe(`First.\n\nTheirs.${end}`);
        expect(paper.redo()).toBe(true);
        expect(paper.text).toContain('Mine.');
      }
    }
  });

  it('does not bring back a format around words that are gone', () => {
    const paper = new Paper('At noon it sang.');
    paper.change('At \\emph{noon} it sang.');
    paper.undo();
    paper.elsewhere('At it sang.');
    paper.redo();
    expect(paper.text).toBe('At it sang.');
  });

  it('takes a word typed over another as one change, whatever letters they share', () => {
    for (const [words, by] of [
      ['slow', 'wide'],
      ['kettle', 'eel'],
      ['is a test', 'a trial'],
      ['aaa', 'aa'],
      ['slow', 'slower'],
    ] as const) {
      const before = `The ${words} one.`;
      let [history, text] = [new EditHistory(), before];
      [...by].forEach((letter, i) => {
        const next = `The ${by.slice(0, i)}${letter} one.`;
        history = history.record(typedChange(text, next, letter), {
          typing: true,
          at: i * 50,
          before: text,
        });
        text = next;
      });
      const undone = history.undo()!;
      expect([by, applyTextChanges(text, undone.changes)]).toEqual([by, before]);
      expect(undone.history.undo()).toBeUndefined();
    }
  });

  it('leaves for good a change that cannot be taken back any more, and goes on to the one before', () => {
    const paper = new Paper('One kettle.');
    paper.change('One slow kettle.');
    paper.change('One very slow kettle, or two.');
    paper.change('One very slow kettle, or two pans.');
    paper.undo();
    paper.history = paper.history.forget('undo');
    expect(paper.undo()).toBe(true);
    expect(paper.text).toBe('One very kettle, or two.');
    paper.redo();
    paper.redo();
    expect(paper.text).toBe('One very slow kettle, or two pans.');
    paper.undo();
    paper.history = paper.history.forget('redo');
    expect(paper.redo()).toBe(false);
    expect(paper.undo()).toBe(true);
  });

  it('still brings back what was taken back, after a change made elsewhere', () => {
    const paper = new Paper('one two three');
    paper.change('one TWO three');
    paper.change('one TWO THREE');
    paper.undo();
    paper.undo();
    paper.elsewhere('zero, one two three');
    paper.redo();
    expect(paper.text).toBe('zero, one TWO three');
    paper.redo();
    expect(paper.text).toBe('zero, one TWO THREE');
  });

  it('brings back two changes around one made elsewhere behind both', () => {
    const paper = new Paper('one two three');
    paper.change('one, as long as the rest, two three');
    paper.change('one, as long as the rest, 2 three');
    paper.undo();
    paper.undo();
    paper.elsewhere('one two three or four');
    paper.redo();
    paper.redo();
    expect(paper.text).toBe('one, as long as the rest, 2 three or four');
  });

  const text = fc.string({ maxLength: 12 });
  const edit = fc.record({ at: fc.nat(40), cut: fc.nat(6), put: text, typing: fc.boolean() });
  const edited = (was: string, { at, cut, put }: { at: number; cut: number; put: string }) => {
    const from = Math.min(at, was.length);
    return was.slice(0, from) + put + was.slice(from + cut);
  };

  it('always goes back to the text as it was, and forward to it again (property)', () => {
    fc.assert(
      fc.property(text, fc.array(edit, { maxLength: 12 }), (start, edits) => {
        const paper = new Paper(start);
        for (const e of edits) paper.change(edited(paper.text, e), { typing: e.typing });
        const end = paper.text;
        while (paper.undo());
        expect(paper.text).toBe(start);
        while (paper.redo());
        expect(paper.text).toBe(end);
      }),
    );
  });

  it('never touches what was written elsewhere (property)', () => {
    const letters = fc.stringMatching(/^[a-z ]{0,8}$/);
    fc.assert(
      fc.property(
        letters,
        fc.array(fc.tuple(edit, fc.boolean()), { maxLength: 10 }),
        (start, edits) => {
          const paper = new Paper(start);
          let marks = 0;
          for (const [e, elsewhere] of edits) {
            if (elsewhere) {
              const at = Math.min(e.at, paper.text.length);
              paper.elsewhere(`${paper.text.slice(0, at)}#${paper.text.slice(at)}`);
              marks += 1;
            } else {
              const put = e.put.replace(/#/g, '');
              const next = edited(paper.text, { ...e, put });
              const kept = next.split('#').length - 1;
              if (kept === marks) paper.change(next, { typing: e.typing });
            }
          }
          while (paper.undo());
          expect(paper.text.split('#').length - 1).toBe(marks);
        },
      ),
    );
  });

  it('is right after every step, ⌘Y too, whatever others change meanwhile (property)', () => {
    const words = fc
      .array(fc.constantFrom('kettle', 'a pan of slow soup', 'slow', 'x', ' '), { maxLength: 4 })
      .map((parts) => parts.join(''));
    const place = fc.record({ line: fc.nat(2), at: fc.nat(12), cut: fc.nat(5), put: words });
    const times = fc.integer({ min: 1, max: 3 });
    const turn = fc.oneof(
      fc.record({ who: fc.constant('mine' as const), some: fc.tuple(place) }),
      fc.record({
        who: fc.constant('theirs' as const),
        some: fc.array(place, { minLength: 1, maxLength: 3 }),
      }),
      fc.record({ who: fc.constant('undo' as const), times }),
      fc.record({ who: fc.constant('redo' as const), times }),
    );
    fc.assert(
      fc.property(fc.array(turn, { maxLength: 20 }), (turns) => {
        // Every second paragraph is the person's, the others another's; each is kept by itself.
        let [mine, theirs] = [
          ['alpha one', 'gamma three', 'epsilon five'],
          ['beta two', 'delta four', 'zeta six'],
        ];
        const text = () => mine.flatMap((line, i) => [line, theirs[i]!]).join('\n\n');
        const put = (
          lines: string[],
          places: { line: number; at: number; cut: number; put: string }[],
        ) => {
          const next = [...lines];
          for (const { line, at, cut, put: by } of places) {
            const from = Math.min(at, next[line]!.length);
            next[line] = next[line]!.slice(0, from) + by + next[line]!.slice(from + cut);
          }
          return next;
        };
        const paper = new Paper(text());
        const [done, undone]: [string[][], string[][]] = [[], []];
        for (const t of turns) {
          if (t.who === 'mine') {
            const next = put(mine, t.some);
            if (next.join() === mine.join()) continue;
            done.push(mine);
            undone.length = 0;
            mine = next;
            paper.change(text());
          } else if (t.who === 'theirs') {
            theirs = put(theirs, t.some);
            if (text() !== paper.text) paper.elsewhere(text());
          } else {
            const [from, to] = t.who === 'undo' ? [done, undone] : [undone, done];
            for (let i = 0; i < t.times; i += 1) {
              const next = from.pop();
              expect(paper[t.who]()).toBe(next !== undefined);
              if (!next) break;
              to.push(mine);
              mine = next;
              expect(paper.text).toBe(text());
            }
          }
          expect(paper.text).toBe(text());
        }
      }),
      { numRuns: 6000 },
    );
  });

  it('takes back all of one’s own work and none of another’s in other paragraphs (property)', () => {
    // Paragraph 0, 2, 4 are the person's; 1, 3, 5 the co-author's, several changed at once.
    const LINES = [
      'alpha one',
      'beta two',
      'gamma three',
      'delta four',
      'epsilon five',
      'zeta six',
    ];
    const words = fc
      .array(fc.constantFrom('kettle', 'pan', 'slow', 'x', ' '), { maxLength: 4 })
      .map((parts) => parts.join(''));
    const line = fc.record({ line: fc.nat(2), at: fc.nat(12), cut: fc.nat(5), put: words });
    const turn = fc.oneof(
      fc.record({ who: fc.constant('mine' as const), one: line, typing: fc.boolean() }),
      fc.record({
        who: fc.constant('theirs' as const),
        some: fc.array(line, { minLength: 1, maxLength: 3 }),
      }),
      fc.record({ who: fc.constant('undo' as const) }),
      fc.record({ who: fc.constant('redo' as const) }),
    );
    fc.assert(
      fc.property(fc.array(turn, { maxLength: 16 }), (turns) => {
        const paper = new Paper(LINES.join('\n\n'));
        const put = (
          edits: { line: number; at: number; cut: number; put: string }[],
          mine: 0 | 1,
        ) => {
          const lines = paper.text.split('\n\n');
          for (const e of edits) lines[e.line * 2 + mine] = edited(lines[e.line * 2 + mine]!, e);
          return lines.join('\n\n');
        };
        for (const t of turns) {
          if (t.who === 'mine') paper.change(put([t.one], 0), { typing: t.typing });
          else if (t.who === 'theirs') {
            const next = put(t.some, 1);
            if (next !== paper.text) paper.elsewhere(next);
          } else paper[t.who]();
        }
        const theirs = paper.text.split('\n\n').filter((_, i) => i % 2 === 1);
        while (paper.undo());
        const now = paper.text.split('\n\n');
        expect(now.filter((_, i) => i % 2 === 0)).toEqual(LINES.filter((_, i) => i % 2 === 0));
        expect(now.filter((_, i) => i % 2 === 1)).toEqual(theirs);
      }),
      { numRuns: 300 },
    );
  });
});
