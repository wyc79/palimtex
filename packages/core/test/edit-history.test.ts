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
} from '@palimtex/core/browser';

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

  it('gives the other text, whatever the two are (property)', () => {
    const words = fc
      .array(fc.constantFrom('a', 'b', 'kettle', ' ', '\n', '\r\n', '😀', '书', '.'), {
        maxLength: 30,
      })
      .map((parts) => parts.join(''));
    fc.assert(
      fc.property(words, words, (before, after) => {
        const changes = textChanges(before, after);
        expect(applyTextChanges(before, changes)).toBe(after);
        for (const [i, { from, removed }] of changes.entries())
          expect(from + removed.length).toBeLessThanOrEqual(changes[i + 1]?.from ?? before.length);
      }),
    );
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
      selection: { anchor: 4, head: 8 },
    });
    history = history.follow([{ from: 0, removed: '', inserted: 'So ' }]);
    expect(history.undo()).toMatchObject({
      changes: [{ from: 7, removed: 'old', inserted: 'slow' }],
      selection: { anchor: 7, head: 11 },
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
