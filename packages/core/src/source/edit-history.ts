/**
 * Undo and redo of a text that others change too (KF D133): Document View's Editing mode, Source
 * and notes. A change is kept as what it did to the text, place by place. What someone else
 * changes (an agent's accepted suggestion, a co-author's edit loaded from the folder) moves the
 * person's changes along; a change is forgotten only when its own words were changed, and nothing
 * another wrote is ever taken back.
 */
import { diffWordsWithSpace } from 'diff';
import type { SourceOp } from './ops.js';

/** One stretch of a text replaced by another. Several of one change: all in the text before it. */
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

/** Words told apart in two texts that differ more than this are taken as one stretch. */
const MOST_WORDS_DIFFERENT = 2000;

/** `before` as the words that differ in `after`; one stretch when hardly any are the same. */
export function wordChanges(before: string, after: string): TextChange[] {
  const parts = diffWordsWithSpace(before, after, { maxEditLength: MOST_WORDS_DIFFERENT });
  if (!parts) return [{ from: 0, removed: before, inserted: after }];
  const changes: TextChange[] = [];
  let at = 0;
  let open = false;
  for (const { added, removed, value } of parts) {
    if (!added && !removed) {
      at += value.length;
      open = false;
      continue;
    }
    if (!open) changes.push({ from: at, removed: '', inserted: '' });
    open = true;
    const change = changes.at(-1)!;
    if (removed) {
      change.removed += value;
      at += value.length;
    } else change.inserted += value;
  }
  return changes;
}

/** What makes `before` into `after`, in order: each place that differs on its own. */
export function textChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];
  const shorter = Math.min(before.length, after.length);
  let from = 0;
  while (from < shorter && before[from] === after[from]) from += 1;
  while (splitsPair(before, from) || splitsPair(after, from)) from -= 1;
  let same = 0;
  const cut = (text: string) => text.length - same;
  while (same < shorter - from && before[cut(before) - 1] === after[cut(after) - 1]) same += 1;
  while (splitsPair(before, cut(before)) || splitsPair(after, cut(after))) same -= 1;
  const removed = before.slice(from, cut(before));
  const inserted = after.slice(from, cut(after));
  if (!removed || !inserted) return [{ from, removed, inserted }];
  return wordChanges(removed, inserted).map((change) => ({ ...change, from: from + change.from }));
}

export function applyTextChanges(text: string, changes: readonly TextChange[]): string {
  let out = '';
  let at = 0;
  for (const { from, removed, inserted } of changes) {
    out += text.slice(at, from) + inserted;
    at = from + removed.length;
  }
  return out + text.slice(at);
}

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

const grown = ({ removed, inserted }: TextChange): number => inserted.length - removed.length;

/** What takes `changes` back, in the text they made. */
function inverse(changes: readonly TextChange[]): TextChange[] {
  let shift = 0;
  return changes.map((change) => {
    const back = { from: change.from + shift, removed: change.inserted, inserted: change.removed };
    shift += grown(change);
    return back;
  });
}

const endOf = ({ from, removed }: TextChange): number => from + removed.length;

/** Whether two stretches of one text share some of it, or one is put in inside the other. */
function clash(a: TextChange, b: TextChange): boolean {
  const [aTo, bTo] = [endOf(a), endOf(b)];
  if (a.from === aTo) return b.from < a.from && a.from < bTo;
  if (b.from === bTo) return a.from < b.from && b.from < aTo;
  return Math.max(a.from, b.from) < Math.min(aTo, bTo);
}

/** `changes`, each moved by what the `others` left of it (told by their places) add or take. */
function movedBy(
  changes: readonly TextChange[],
  others: readonly TextChange[],
  isLeft: (other: number, change: number) => boolean,
): TextChange[] {
  return changes.map((change, i) => ({
    ...change,
    from: others.reduce((at, other, j) => (isLeft(j, i) ? at + grown(other) : at), change.from),
  }));
}

/**
 * `first` and `then`, made after it, in the other order: `then` as if `first` had not been made,
 * and `first` made after that. Undefined when `then` changed words of `first`.
 */
function otherOrder(
  first: readonly TextChange[],
  then: readonly TextChange[],
): { then: TextChange[]; first: TextChange[] } | undefined {
  // What `first` left in the text `then` was made in, as what would take it back there.
  const left = inverse(first);
  if (left.some((mine) => then.some((theirs) => clash(mine, theirs)))) return undefined;
  const firstIsLeft = (f: number, t: number) => endOf(left[f]!) <= then[t]!.from;
  const back = movedBy(then, left, firstIsLeft);
  return { then: back, first: movedBy(first, back, (t, f) => !firstIsLeft(f, t)) };
}

/** Two changes of the same text, each as it is after the other; undefined when they clash. */
function bothMade(
  mine: readonly TextChange[],
  theirs: readonly TextChange[],
): { mine: TextChange[]; theirs: TextChange[] } | undefined {
  if (mine.some((a) => theirs.some((b) => clash(a, b)))) return undefined;
  const theirsIsLeft = (t: number, m: number) => endOf(theirs[t]!) <= mine[m]!.from;
  return {
    mine: movedBy(mine, theirs, theirsIsLeft),
    theirs: movedBy(theirs, mine, (m, t) => !theirsIsLeft(t, m)),
  };
}

/** `mine` in the text that `theirs` made; undefined when both changed the same words. */
export function changesAfter(
  mine: readonly TextChange[],
  theirs: readonly TextChange[],
): TextChange[] | undefined {
  return bothMade(mine, theirs)?.mine;
}

/** What is selected in a text, from its anchor to where the cursor is. */
export interface TextSelectionRange {
  anchor: number;
  head: number;
}

/** Where a place in a text is once `changes` are made in it. */
export function placeAfter(at: number, changes: readonly TextChange[]): number {
  return changes.reduce((now, change) => {
    if (endOf(change) <= at) return now + grown(change);
    return change.from < at ? now + (change.from - at) + change.inserted.length : now;
  }, at);
}

const movedSelection = (
  { anchor, head }: TextSelectionRange,
  changes: readonly TextChange[],
): TextSelectionRange => ({
  anchor: placeAfter(anchor, changes),
  head: placeAfter(head, changes),
});

/** Typing goes on as one change until a pause this long, as the editors' own histories do. */
const PAUSE_MS = 500;

interface Step {
  /** In the text before it. */
  changes: readonly TextChange[];
  /** What was selected then. */
  selection?: TextSelectionRange;
  typing: boolean;
  at: number;
}

/** `first` and then `next`, right at its words, as one change. */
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

/** The changes a person made in a text, newest last, and those taken back. Never changed itself. */
export class EditHistory {
  constructor(
    private readonly done: readonly Step[] = [],
    private readonly undone: readonly Step[] = [],
  ) {}

  /** A change made here; `typing` goes on with the typing just before it. */
  record(
    changes: readonly TextChange[],
    how: { typing: boolean; at: number; selection?: TextSelectionRange },
  ): EditHistory {
    if (changes.length === 0) return this;
    const last = this.done.at(-1);
    const [was, now] = [last?.changes[0], changes[0]!];
    const goesOn =
      how.typing &&
      last?.typing === true &&
      how.at - last.at < PAUSE_MS &&
      changes.length === 1 &&
      last.changes.length === 1 &&
      now.from + now.removed.length >= was!.from &&
      now.from <= was!.from + was!.inserted.length;
    return new EditHistory(
      goesOn
        ? [...this.done.slice(0, -1), { ...last, changes: [joined(was!, now)], at: how.at }]
        : [...this.done, { changes, ...how }],
    );
  }

  /** What takes the newest change back, what was selected before it, and the history after. */
  undo():
    | { changes: readonly TextChange[]; selection?: TextSelectionRange; history: EditHistory }
    | undefined {
    const step = this.done.at(-1);
    if (!step) return undefined;
    return {
      changes: inverse(step.changes),
      ...(step.selection ? { selection: step.selection } : {}),
      history: new EditHistory(this.done.slice(0, -1), [...this.undone, step]),
    };
  }

  /** What brings back what was taken back last, and the history after. */
  redo(): { changes: readonly TextChange[]; history: EditHistory } | undefined {
    const step = this.undone.at(-1);
    if (!step) return undefined;
    return {
      changes: step.changes,
      // Typing after it is a change of its own.
      history: new EditHistory(
        [...this.done, { ...step, typing: false }],
        this.undone.slice(0, -1),
      ),
    };
  }

  /** The change `step` would be made of stays as it is: it cannot be taken (or brought) back. */
  forget(step: 'undo' | 'redo'): EditHistory {
    const last = this.done.at(-1);
    if (step === 'redo' || !last) return new EditHistory(this.done);
    const { done } = new EditHistory(this.done.slice(0, -1)).follow(last.changes);
    return new EditHistory(done, this.undone);
  }

  /**
   * Someone else changed the text: the person's changes move along with their words, and one
   * whose words were changed is forgotten.
   */
  follow(changes: readonly TextChange[]): EditHistory {
    const done: Step[] = [];
    // What changed since a step that is not the person's to take back, one after the other: what
    // others did, and the person's own changes that were forgotten.
    let since: (readonly TextChange[])[] = [changes];
    for (const step of [...this.done].reverse()) {
      let mine = step.changes;
      let selection = step.selection;
      const before: (readonly TextChange[])[] = [];
      const kept = since.every((others) => {
        const swapped = otherOrder(mine, others);
        if (!swapped) return false;
        mine = swapped.first;
        selection &&= movedSelection(selection, swapped.then);
        before.push(swapped.then);
        return true;
      });
      if (kept) {
        done.unshift({
          ...step,
          changes: mine,
          typing: false,
          ...(selection ? { selection } : {}),
        });
        since = before;
      } else since = [step.changes, ...since];
    }
    const undone: Step[] = [];
    let theirs = changes;
    for (const step of [...this.undone].reverse()) {
      const both = bothMade(step.changes, theirs);
      // What was undone before it was made after it, in a text there will not be again.
      if (!both) break;
      undone.unshift({ ...step, changes: both.mine });
      theirs = both.theirs;
    }
    return new EditHistory(done, undone);
  }
}
