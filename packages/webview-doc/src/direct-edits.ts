/**
 * Undo and redo in Editing mode (KF D133). There the text is projected anew after every change,
 * which leaves ProseMirror's history nothing to go back to, and some changes (a citation from the
 * picker, an equation's LaTeX) never pass through it. So a change is kept as what it did to the
 * file's text, and taking it back puts exactly that text back.
 */

import type { SourceOp } from '@palimtex/core';

/**
 * Edits of one text with insertions at the same place made one, in the order given: several
 * paragraphs pasted between two others come as one insertion each, which would overlap.
 */
export function joinInsertions(ops: readonly SourceOp[]): SourceOp[] {
  const out: SourceOp[] = [];
  for (const op of ops) {
    const last = out.at(-1);
    if (last && [last.from, last.to, op.to].every((at) => at === op.from))
      out[out.length - 1] = { ...last, replacement: last.replacement + op.replacement };
    else out.push(op);
  }
  return out;
}

/** One stretch of a text replaced by another. */
export interface TextChange {
  from: number;
  removed: string;
  inserted: string;
}

/** Whether a cut at `at` would split an emoji's two halves or a Windows line ending. */
const splitsPair = (text: string, at: number): boolean => {
  if (at <= 0 || at >= text.length) return false;
  if (text[at - 1] === '\r' && text[at] === '\n') return true;
  return /[\uD800-\uDBFF]/.test(text[at - 1]!) && /[\uDC00-\uDFFF]/.test(text[at]!);
};

/** What makes `before` into `after`, as one replaced stretch; undefined when they are the same. */
export function changeBetween(before: string, after: string): TextChange | undefined {
  if (before === after) return undefined;
  const shorter = Math.min(before.length, after.length);
  let from = 0;
  while (from < shorter && before[from] === after[from]) from += 1;
  while (splitsPair(before, from) || splitsPair(after, from)) from -= 1;
  let same = 0;
  const cut = (text: string) => text.length - same;
  while (same < shorter - from && before[cut(before) - 1] === after[cut(after) - 1]) same += 1;
  while (splitsPair(before, cut(before)) || splitsPair(after, cut(after))) same -= 1;
  return {
    from,
    removed: before.slice(from, cut(before)),
    inserted: after.slice(from, cut(after)),
  };
}

export function applyChange(text: string, { from, removed, inserted }: TextChange): string {
  return text.slice(0, from) + inserted + text.slice(from + removed.length);
}

const invert = ({ from, removed, inserted }: TextChange): TextChange => ({
  from,
  removed: inserted,
  inserted: removed,
});

/** `first` and then `next` as one change. */
function joined(first: TextChange, next: TextChange): TextChange {
  const end = first.from + first.inserted.length;
  const nextEnd = next.from + next.removed.length;
  const kept = first.inserted;
  return {
    from: Math.min(first.from, next.from),
    // What `next` took from outside `first`'s words was there before both.
    removed:
      next.removed.slice(0, Math.max(0, first.from - next.from)) +
      first.removed +
      next.removed.slice(next.removed.length - Math.max(0, nextEnd - end)),
    inserted:
      kept.slice(0, Math.max(0, next.from - first.from)) +
      next.inserted +
      kept.slice(kept.length - Math.max(0, end - nextEnd)),
  };
}

/** Typing goes on as one change until a pause this long, as in Suggesting (ProseMirror's). */
const PAUSE_MS = 500;

interface Step extends TextChange {
  typing: boolean;
  at: number;
}

/** The changes made in this view, newest last, and those taken back. */
export class EditHistory {
  private done: Step[] = [];
  private undone: Step[] = [];

  /** A change made here; `typing` goes on with the typing just before it. */
  record(change: TextChange, { typing, at }: { typing: boolean; at: number }): void {
    this.undone = [];
    const last = this.done.at(-1);
    const goesOn =
      last?.typing === true &&
      typing &&
      at - last.at < PAUSE_MS &&
      change.from + change.removed.length >= last.from &&
      change.from <= last.from + last.inserted.length;
    if (goesOn) this.done.pop();
    this.done.push({ ...(goesOn ? joined(last, change) : change), typing, at });
  }

  /** The change that takes the newest one back; undefined when there is none. */
  undo(): TextChange | undefined {
    const step = this.move(this.done, this.undone);
    return step && invert(step);
  }

  /** The change that brings back what was taken back last. */
  redo(): TextChange | undefined {
    return this.move(this.undone, this.done);
  }

  private move(from: Step[], to: Step[]): Step | undefined {
    const step = from.pop();
    // Typing after an undo or a redo is a change of its own.
    if (step) to.push({ ...step, typing: false });
    return step;
  }

  /**
   * The text changed elsewhere: the changes made here move with their words, and one whose words
   * were changed, or lie between places changed at once, is forgotten. Nothing written
   * elsewhere is ever taken back.
   */
  follow(change: TextChange): void {
    this.undone = [];
    const kept: Step[] = [];
    // `other` is what changed elsewhere, seen from before each step in turn.
    let other = change;
    for (const step of this.done.reverse()) {
      const end = step.from + step.inserted.length;
      const grown = other.inserted.length - other.removed.length;
      if (other.from + other.removed.length <= step.from) {
        kept.push({ ...step, from: step.from + grown, typing: false });
      } else if (other.from >= end) {
        kept.push({ ...step, typing: false });
        other = { ...other, from: other.from + step.removed.length - step.inserted.length };
      } else other = joined(step, other);
    }
    this.done = kept.reverse();
  }

  clear(): void {
    this.done = [];
    this.undone = [];
  }
}
