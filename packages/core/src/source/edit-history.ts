/**
 * Undo and redo of a text that others change too (KF D133): Document View's Editing mode, Source
 * and notes. A change is kept as what it did to the text, place by place. What someone else
 * changes (an agent's accepted suggestion, a co-author's edit loaded from the folder) moves the
 * person's changes along; a change is forgotten only when its own words were changed, and nothing
 * another wrote is ever taken back.
 */
import { diffWordsWithSpace } from 'diff';
import { makeOp, type SourceOp } from './ops.js';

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

/**
 * `before` as the words that differ in `after`, and how many do, spaces counted too; undefined when
 * more than `most` do, as the time that takes grows with their square.
 */
export function wordChanges(
  before: string,
  after: string,
  most: number,
): { changes: TextChange[]; differ: number } | undefined {
  const parts = diffWordsWithSpace(before, after, { maxEditLength: most });
  if (!parts) return undefined;
  const differ = parts.reduce((n, part) => (part.added || part.removed ? n + part.count : n), 0);
  return { changes: changesOf(parts), differ };
}

function changesOf(parts: ReturnType<typeof diffWordsWithSpace>): TextChange[] {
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

/** What `parts` finds that is once in each of two texts, in the order both have it. */
function sharedParts(
  before: string,
  after: string,
  parts: RegExp,
): Array<[from: number, to: number, length: number]> {
  const places = (text: string) => {
    const at = new Map<string, number>();
    for (const { 0: part, index } of text.matchAll(parts)) at.set(part, at.has(part) ? -1 : index);
    return at;
  };
  const [there, here] = [places(before), places(after)];
  return heaviestRun(
    [...there]
      .filter(([part, from]) => from >= 0 && (here.get(part) ?? -1) >= 0)
      .map(([part, from]): [number, number, number] => [from, here.get(part)!, part.length])
      .sort((a, b) => a[0] - b[0]),
  );
}

/** Of things at `from` in one text and `to` in another, the run in order in both that weighs most. */
export function heaviestRun(
  pairs: ReadonlyArray<[from: number, to: number, weight: number]>,
): Array<[from: number, to: number, weight: number]> {
  const ends: Array<{ i: number; weight: number }> = [];
  const previous = new Map<number, number>();
  pairs.forEach(([, to, own], i) => {
    let [low, high] = [0, ends.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pairs[ends[middle]!.i]![1] < to) low = middle + 1;
      else high = middle;
    }
    const before = ends[low - 1];
    if (before) previous.set(i, before.i);
    const weight = (before?.weight ?? 0) + own;
    let end = low;
    while (end < ends.length && ends[end]!.weight <= weight) end += 1;
    ends.splice(low, end - low, { i, weight });
  });
  const run: Array<[number, number, number]> = [];
  for (let i = ends.at(-1)?.i; i !== undefined; i = previous.get(i)) run.push(pairs[i]!);
  return run.reverse();
}

/** More words than this are compared around the words both texts have once. */
const FEW_WORDS = 400;
const WORDS = /[\p{L}\p{N}]+/gu;
const LINES = /[^\r\n]+/g;

/**
 * The places that differ between two texts: around the lines both have once, which no chance word
 * in prose written anew outweighs, then around such words.
 */
function placesThatDiffer(before: string, after: string, at = 0): TextChange[] {
  if (before === after) return [];
  if (!before || !after) return [{ from: at, removed: before, inserted: after }];
  const isLong = (before.length + after.length) / 6 > FEW_WORDS;
  let shared = sharedParts(before, after, LINES);
  if (isLong && shared.length === 0) shared = sharedParts(before, after, WORDS);
  if (shared.length === 0) {
    // Long texts without a line in common, nor a word but for repeated ones: other text altogether.
    const parts = isLong
      ? diffWordsWithSpace(before, after, { maxEditLength: 4 * FEW_WORDS })
      : diffWordsWithSpace(before, after);
    if (!parts) return [{ from: at, removed: before, inserted: after }];
    return changesOf(parts).map((change) => ({ ...change, from: at + change.from }));
  }
  const changes: TextChange[] = [];
  let [from, to] = [0, 0];
  for (const [there, here, length] of [...shared, [before.length, after.length, 0]] as const) {
    changes.push(...placesThatDiffer(before.slice(from, there), after.slice(to, here), at + from));
    [from, to] = [there + length, here + length];
  }
  return changes;
}

/** What makes `before` into `after`, as the one stretch between what they begin and end with. */
function stretchThatDiffers(before: string, after: string): TextChange {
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

/** `change` of `before`, over the whole of the lines it begins and ends in. */
function wholeLines(before: string, { from, removed, inserted }: TextChange): TextChange {
  const to = from + removed.length;
  const start = before.slice(before.slice(0, from).lastIndexOf('\n') + 1, from);
  const end = /^[^\n]*/.exec(before.slice(to))![0];
  return {
    from: from - start.length,
    removed: start + removed + end,
    inserted: start + inserted + end,
  };
}

/** What makes `before` into `after`, in order: each place that differs on its own. */
export function textChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];
  const stretch = stretchThatDiffers(before, after);
  if (!stretch.removed || !stretch.inserted) return [atLineEnd(before, stretch)];
  const isInLine = !/\n/.test(stretch.removed + stretch.inserted);
  const { from, removed, inserted } = isInLine ? stretch : wholeLines(before, stretch);
  const changes: TextChange[] = [];
  for (const place of placesThatDiffer(removed, inserted, from)) {
    const last = () => changes.at(-1);
    let change = atLineEnd(before, place, last());
    // Now right after the one before it: the two are one.
    while (last() && endOf(last()!) === change.from) {
      const { from: at, ...first } = changes.pop()!;
      const both = {
        from: at,
        removed: first.removed + change.removed,
        inserted: first.inserted + change.inserted,
      };
      change = atLineEnd(before, both, last());
    }
    changes.push(change);
  }
  return changes;
}

/**
 * Lines only put in or only taken out, with the line break before them and not the one after: so
 * they are beside the lines around them, and not inside (one's own new paragraph and another's).
 * Never past the end of the change before it.
 */
function atLineEnd(before: string, change: TextChange, last?: TextChange): TextChange {
  if (change.removed && change.inserted) return change;
  const first = last ? endOf(last) : 0;
  let { from } = change;
  let lines = change.removed || change.inserted;
  const slide = (length: number) => {
    lines = lines.slice(lines.length - length) + lines.slice(0, lines.length - length);
    from -= length;
  };
  // From inside a line that begins as the one before it, to where that line ends.
  const line = before.slice(Math.max(0, before.lastIndexOf('\n', from - 1)), from);
  if (from - line.length >= first && line.startsWith('\n') && lines.endsWith(line))
    slide(line.length);
  while (from > first && /[\r\n]/.test(before[from - 1]!) && lines.endsWith(before[from - 1]!))
    slide(1);
  if (splitsPair(before, from)) return change;
  return { from, removed: change.removed && lines, inserted: change.inserted && lines };
}

/**
 * The one change by which `typed` made `before` into `after`. A letter typed over words that end
 * in it is no difference between the two, and yet it was typed.
 */
export function typedChange(before: string, after: string, typed = ''): TextChange[] {
  if (before === after) return [];
  const { from, removed, inserted } = stretchThatDiffers(before, after);
  const same = typed.slice(inserted.length);
  if (!removed || !after.startsWith(same, from + inserted.length))
    return [{ from, removed, inserted }];
  return [{ from, removed: removed + same, inserted: inserted + same }];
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

/**
 * `ops` made on the text `made`, in the text `live` that others made of it since. Undefined when
 * their words are not in `made`, or were changed.
 */
export function opsAfter(
  ops: readonly SourceOp[],
  made: string,
  live: string,
): SourceOp[] | undefined {
  if (ops.some((op) => made.slice(op.from, op.to) !== op.expectedOriginal)) return undefined;
  if (made === live) return [...ops];
  const theirs = textChanges(made, live);
  const moved = ops.map((op) => {
    const change = { from: op.from, removed: op.expectedOriginal, inserted: op.replacement };
    const [after] = changesAfter([change], theirs) ?? [];
    if (!after) return undefined;
    const to = after.from + after.removed.length;
    return { ...makeOp(live, op.relPath, after.from, to, op.replacement, op.kind), opId: op.opId };
  });
  return moved.every((op) => op !== undefined) ? moved : undefined;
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

/** How a change was made. */
export interface InputKind {
  /** By keys, which goes on with the typing just before it. */
  typing: boolean;
  /** Part of a word an input method is still composing, however long that takes. */
  composing?: boolean;
  /** The text it was typed in: a letter typed beside the same letter is right at the last one. */
  before?: string;
}

interface Step {
  /** In the text before it. */
  changes: readonly TextChange[];
  /** What was selected then: the main cursor first. */
  selection?: readonly TextSelectionRange[];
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

/** The same in as many places (several cursors); undefined when one is not right at its words. */
function joinedAll(
  first: readonly TextChange[],
  next: readonly TextChange[],
  before = '',
): TextChange[] | undefined {
  if (first.length !== next.length) return undefined;
  const all: TextChange[] = [];
  let shift = 0;
  let free = 0;
  for (const [i, one] of first.entries()) {
    const was = { ...one, from: one.from + shift };
    const end = was.from + was.inserted.length;
    const others = first[i + 1] ? first[i + 1]!.from + shift + grown(one) : Infinity;
    let now = next[i]!;
    while (!now.removed && now.from > end && before[now.from - 1] === now.inserted.at(-1))
      now = {
        ...now,
        from: now.from - 1,
        inserted: now.inserted.at(-1)! + now.inserted.slice(0, -1),
      };
    if (endOf(now) < was.from || now.from > end) return undefined;
    // Not when it goes into what was typed with the cursor before or after it.
    if (now.from < free || endOf(now) > others) return undefined;
    free = end;
    const both = joined(was, now);
    all.push({ ...both, from: both.from - shift });
    shift += grown(one);
  }
  return all;
}

/** What was put in on both sides of words that are gone now: a format's command and its end. */
const isAroundNothing = (changes: readonly TextChange[]): boolean =>
  changes.some(({ from, removed }, i) => i > 0 && !removed && endOf(changes[i - 1]!) === from);

/** `steps` up to the last that changed something: a letter typed and struck at once did not. */
function withoutNothing(steps: readonly Step[]): readonly Step[] {
  const isNothing = ({ changes }: Step) =>
    changes.every(({ removed, inserted }) => removed === inserted);
  let { length } = steps;
  while (length > 0 && isNothing(steps[length - 1]!)) length -= 1;
  return length === steps.length ? steps : steps.slice(0, length);
}

const stepOf = (
  changes: readonly TextChange[],
  { typing, at, selection }: InputKind & Pick<Step, 'at' | 'selection'>,
): Step => ({ changes, typing, at, ...(selection ? { selection } : {}) });

/** The changes a person made in a text, newest last, and those taken back. Never changed itself. */
export class EditHistory {
  constructor(
    private readonly done: readonly Step[] = [],
    private readonly undone: readonly Step[] = [],
  ) {}

  /** A change made here; `typing` goes on with the typing just before it. */
  record(
    changes: readonly TextChange[],
    how: InputKind & { at: number; selection?: readonly TextSelectionRange[] },
  ): EditHistory {
    if (changes.length === 0) return this;
    const last = this.done.at(-1);
    const goesOn =
      last !== undefined &&
      (how.composing || (how.typing && last.typing && how.at - last.at < PAUSE_MS));
    const both = goesOn ? joinedAll(last.changes, changes, how.before) : undefined;
    return new EditHistory(
      last && both
        ? [...this.done.slice(0, -1), { ...last, changes: both, at: how.at }]
        : [...this.done, stepOf(changes, how)],
    );
  }

  /**
   * A change made for the person in words they typed (a `$` alone made the sign, KF D144): part of
   * the change that put those in, which ⌘Z takes back with it.
   */
  into(change: TextChange): EditHistory {
    const moved = this.follow([change]);
    const later: Step[] = [];
    let now = change;
    for (const [i, step] of [...this.done.entries()].reverse()) {
      const swapped = otherOrder(step.changes, [now]);
      if (swapped) {
        later.unshift({ ...step, changes: swapped.first });
        now = swapped.then[0]!;
        continue;
      }
      const at = inverse(step.changes).findIndex(
        (put) => put.from <= now.from && endOf(now) <= endOf(put),
      );
      if (at < 0) break;
      const start = now.from - inverse(step.changes)[at]!.from;
      const changes = step.changes.map((one, k) => {
        if (k !== at) return one;
        const [before, after] = [start, start + now.removed.length];
        const inserted = one.inserted.slice(0, before) + now.inserted + one.inserted.slice(after);
        return { ...one, inserted };
      });
      return new EditHistory(
        [...this.done.slice(0, i), { ...step, changes }, ...later],
        moved.undone,
      );
    }
    return moved;
  }

  /** What takes the newest change back, what was selected before it, and the history after. */
  undo():
    | {
        changes: readonly TextChange[];
        selection?: readonly TextSelectionRange[];
        history: EditHistory;
      }
    | undefined {
    const done = withoutNothing(this.done);
    const step = done.at(-1);
    if (!step) return undefined;
    return {
      changes: inverse(step.changes),
      ...(step.selection ? { selection: step.selection } : {}),
      history: new EditHistory(done.slice(0, -1), [...this.undone, step]),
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
    const steps = withoutNothing(this.done);
    const last = steps.at(-1);
    if (step === 'redo' || !last) return new EditHistory(this.done);
    const { done } = new EditHistory(steps.slice(0, -1)).follow(last.changes);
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
        selection &&= selection.map((range) => movedSelection(range, swapped.then));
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
      if (!both || isAroundNothing(both.mine)) break;
      const selection = step.selection?.map((range) => movedSelection(range, theirs));
      undone.unshift({ ...step, changes: both.mine, ...(selection ? { selection } : {}) });
      theirs = both.theirs;
    }
    return new EditHistory(done, undone);
  }
}
