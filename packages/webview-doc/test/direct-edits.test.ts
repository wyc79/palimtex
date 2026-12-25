import { applyOps, makeOp } from '@palimtex/core/browser';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  EditHistory,
  applyChange,
  changeBetween,
  joinInsertions,
  type TextChange,
} from '../src/direct-edits.js';

/** A paper's text edited as Editing mode does: every change recorded, undone or redone. */
class Paper {
  readonly history = new EditHistory();
  now = 0;
  constructor(public text: string) {}

  /** Replace the first `find` (or insert at `at`), `pause` ms after the change before. */
  change(next: string, how: { typing?: boolean; pause?: number } = {}): void {
    this.now += how.pause ?? 50;
    const change = changeBetween(this.text, next);
    if (change) this.history.record(change, { typing: how.typing ?? false, at: this.now });
    this.text = next;
  }

  /** Type at the end, letter by letter. */
  type(words: string, pause?: number): void {
    for (const [i, letter] of [...words].entries())
      this.change(this.text + letter, { typing: true, pause: i === 0 ? pause : undefined });
  }

  undo(): boolean {
    return this.apply(this.history.undo());
  }
  redo(): boolean {
    return this.apply(this.history.redo());
  }
  /** The text changed elsewhere (Source, an accepted suggestion). */
  elsewhere(next: string): void {
    this.history.follow(changeBetween(this.text, next)!);
    this.text = next;
  }
  private apply(change: TextChange | undefined): boolean {
    if (change) this.text = applyChange(this.text, change);
    return change !== undefined;
  }
}

describe('changeBetween', () => {
  it('finds the one stretch that differs', () => {
    expect(changeBetween('the slow kettle', 'the quick kettle')).toEqual({
      from: 4,
      removed: 'slow',
      inserted: 'quick',
    });
    expect(changeBetween('same', 'same')).toBeUndefined();
  });

  it('never cuts an emoji or a Windows line ending in two', () => {
    expect(changeBetween('a 😀 b', 'a 😃 b')).toEqual({ from: 2, removed: '😀', inserted: '😃' });
    expect(changeBetween('a\rb', 'a\r\nb')?.from).toBe(1);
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

  it('leaves alone what was changed elsewhere, before or after it', () => {
    const paper = new Paper('one two three');
    paper.change('one TWO three');
    paper.elsewhere('ONE! TWO three');
    paper.elsewhere('ONE! TWO three, four');
    paper.undo();
    expect(paper.text).toBe('ONE! two three, four');
  });

  it('forgets a change in the middle of several made elsewhere at once', () => {
    const paper = new Paper('one two three');
    paper.change('one TWO three');
    paper.elsewhere('ONE! TWO three, four');
    expect(paper.undo()).toBe(false);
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
});
