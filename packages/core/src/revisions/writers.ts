/**
 * Who wrote which words of a suggestion (KF D132). A suggestion is its author's, which its batch
 * says; one that somebody changed while it waited records whose each part is (`writtenBy`), so the
 * agent's words and the person's are told apart while it waits and in History. Browser-safe
 * (re-exported by `@palimtex/core/browser`): no `node:` imports.
 */
import type { EventActor } from '../events/index.js';
import { type TextChange, textChanges } from '../source/edit-history.js';
import { tokenizeInline } from '../source/inline.js';
import type { SourceOp } from '../source/ops.js';
import type { Revision, RevisionBatch, RevisionWriters, WordsBy } from './types.js';

/**
 * Whose words are: a person or an agent, and which computer they are of, as the history is read
 * (`EventActor.fromComputer`): two people can have one name, and two people's agents often do.
 */
export type Writer = Pick<EventActor, 'kind' | 'name' | 'fromComputer'>;

/** Words of an edit and whose they are; `takenOutBy`: put in by one and taken out by another. */
export interface WrittenWords {
  text: string;
  by: Writer;
  takenOutBy?: Writer;
}

/** One edit of a suggestion: the paper's words by who struck them, the new ones by who put them in. */
export interface WrittenEdit {
  op: SourceOp;
  struck: WrittenWords[];
  /** In order; what one put in and another took out again is among them, and not in the edit. */
  put: WrittenWords[];
}

/**
 * What a version before 0.2 wrote does not say of which computer an agent is: one of the same name
 * is taken for it, as it was then. A person's name says it where that is known (`readAsNamedNow`).
 */
export const isSameWriter = (a: Writer, b: Writer): boolean =>
  a.kind === b.kind &&
  a.name === b.name &&
  (a.fromComputer === b.fromComputer ||
    (a.kind === 'agent' && !(a.fromComputer && b.fromComputer)));

/** Who a batch's suggestions are from: an agent's own, or a person's (also one they reworded). */
export function batchWriter(batch: Pick<RevisionBatch, 'provenance'> | undefined): Writer {
  const { author = '', agentName, fromComputer } = batch?.provenance ?? {};
  return {
    kind: agentName !== undefined && agentName === author ? 'agent' : 'human',
    name: author,
    ...(fromComputer ? { fromComputer } : {}),
  };
}

const allBy = (op: SourceOp, by: Writer): WrittenEdit => ({
  op,
  struck: op.expectedOriginal ? [{ text: op.expectedOriginal, by }] : [],
  put: op.replacement ? [{ text: op.replacement, by }] : [],
});

/** Recorded words as they read in `text`; undefined when they are not that text's. */
function readWords(
  words: readonly WordsBy[],
  text: string,
  writers: readonly Writer[],
): WrittenWords[] | undefined {
  let at = 0;
  const read: WrittenWords[] = [];
  for (const { by, length, words: taken, takenOutBy } of words) {
    const writer = writers[by];
    if (!writer) return undefined;
    if (taken !== undefined) {
      const by = writers[takenOutBy ?? -1];
      if (!by) return undefined;
      read.push({ text: taken, by: writer, takenOutBy: by });
      continue;
    }
    if (!length || at + length > text.length) return undefined;
    read.push({ text: text.slice(at, at + length), by: writer });
    at += length;
  }
  return at === text.length ? read : undefined;
}

/**
 * Whose the words of a suggestion are, edit by edit: as it records them, else all its batch's
 * author's (every suggestion nobody else changed, and those of before 0.2).
 */
export function writtenEdits(
  revision: Pick<Revision, 'sourceOps' | 'writtenBy'>,
  batch?: Pick<RevisionBatch, 'provenance'>,
): WrittenEdit[] {
  const { writers = [], edits = [] } = revision.writtenBy ?? {};
  return revision.sourceOps.map((op, i) => {
    const recorded = edits[i];
    const struck = recorded && readWords(recorded.struck, op.expectedOriginal, writers);
    const put = recorded && readWords(recorded.put, op.replacement, writers);
    return struck && put ? { op, struck, put } : allBy(op, batchWriter(batch));
  });
}

/** `writers` whose words stand in these edits; not one who only had words taken out again. */
export const writersIn = (edits: readonly WrittenEdit[], writers: readonly Writer[]): Writer[] =>
  writers.filter((writer) =>
    edits.some(({ struck, put }) =>
      [...struck, ...put].some(({ by, takenOutBy }) => !takenOutBy && isSameWriter(by, writer)),
    ),
  );

/** Whoever had a part in a suggestion: who began it first, then whoever changed it. */
export const writersOf = (
  revision: Pick<Revision, 'writtenBy'>,
  batch?: Pick<RevisionBatch, 'provenance'>,
): Writer[] => revision.writtenBy?.writers ?? [batchWriter(batch)];

/** Whether one had a part in these edits, or in taking something out of them. */
const hasPart = (edits: readonly WrittenEdit[], writer: Writer): boolean =>
  edits.some(({ struck, put }) =>
    [...struck, ...put].some(
      ({ by, takenOutBy }) =>
        isSameWriter(by, writer) || (takenOutBy !== undefined && isSameWriter(takenOutBy, writer)),
    ),
  );

const eachOnce = (writers: readonly Writer[]): Writer[] =>
  writers.filter((writer, i) => writers.findIndex((other) => isSameWriter(other, writer)) === i);

/** How a suggestion records these edits by `writers`: first of these who has words in them. */
export function recordWriters(
  edits: readonly WrittenEdit[],
  writers: readonly Writer[],
): RevisionWriters {
  const all = eachOnce([
    ...writersIn(edits, writers),
    ...writers.filter((writer) => hasPart(edits, writer)),
  ]);
  const numberOf = (writer: Writer) => all.findIndex((other) => isSameWriter(other, writer));
  const record = (words: readonly WrittenWords[]): WordsBy[] =>
    words.map(({ text, by, takenOutBy }) =>
      takenOutBy
        ? { by: numberOf(by), words: text, takenOutBy: numberOf(takenOutBy) }
        : { by: numberOf(by), length: text.length },
    );
  return {
    writers: all.map(({ kind, name, fromComputer }) => ({
      ...{ kind, name },
      ...(fromComputer ? { fromComputer } : {}),
    })),
    edits: edits.map(({ struck, put }) => ({ struck: record(struck), put: record(put) })),
  };
}

/** A suggestion that says itself whose its words are, for a view that has no batches. */
export const withWriters = (
  revision: Revision,
  batch: Pick<RevisionBatch, 'provenance'> | undefined,
): Revision =>
  revision.writtenBy
    ? revision
    : {
        ...revision,
        writtenBy: recordWriters(writtenEdits(revision, batch), [batchWriter(batch)]),
      };

/** Whether nobody but `writer` has a word in these edits. */
export const isAllBy = (edits: readonly WrittenEdit[], writer: Writer): boolean =>
  edits.every(({ struck, put }) =>
    [...struck, ...put].every(({ by, takenOutBy }) => !takenOutBy && isSameWriter(by, writer)),
  );

/** Next to each other and whose they are the same: one. */
function joined(words: readonly WrittenWords[]): WrittenWords[] {
  const out: WrittenWords[] = [];
  for (const word of words) {
    if (!word.text) continue;
    const last = out.at(-1);
    const isSame =
      last &&
      isSameWriter(last.by, word.by) &&
      (last.takenOutBy && word.takenOutBy
        ? isSameWriter(last.takenOutBy, word.takenOutBy)
        : last.takenOutBy === word.takenOutBy);
    if (isSame) out[out.length - 1] = { ...last, text: last.text + word.text };
    else out.push(word);
  }
  return out;
}

/** Stretches of LaTeX that are one thing: a formula, a citation, a command with its brace. */
function wholes(text: string, at = 0): Array<[number, number]> {
  return tokenizeInline(text, at).flatMap(({ kind, from, to, meta }): Array<[number, number]> => {
    if (kind === 'text') return [];
    const { innerFrom, innerTo } = meta ?? {};
    if (kind !== 'format' || innerFrom === undefined || innerTo === undefined) return [[from, to]];
    const inner = text.slice(innerFrom - at, innerTo - at);
    return [[from, innerFrom], ...wholes(inner, innerFrom), [innerTo, to]];
  });
}

const WORD = /[\p{L}\p{N}]/u;

/** Where a text was changed: from `from` to `to` in it, and what stands there now. */
interface Place {
  from: number;
  to: number;
  nowFrom: number;
  nowTo: number;
}

/**
 * The places where `after` differs from `before`, as a person changes them: a word typed over
 * another is both words, not the letters they do not share, and a formula or a command is changed
 * whole. A letter added to a word, or taken off it, is that letter.
 */
function changedPlaces(before: string, after: string): Place[] {
  let shift = 0;
  let places = textChanges(before, after).map(({ from, removed, inserted }: TextChange): Place => {
    const nowFrom = from + shift;
    shift += inserted.length - removed.length;
    return { from, to: from + removed.length, nowFrom, nowTo: nowFrom + inserted.length };
  });
  if (places.length === 0) return places;
  const wholeBefore = wholes(before);
  const wholeAfter = wholes(after);
  /** How far it is from `at` out of the whole it cuts, towards its start or its end. */
  const outOf = (all: ReadonlyArray<[number, number]>, at: number, side: 0 | 1) => {
    const cut = all.find(([from, to]) => from < at && at < to);
    return cut ? Math.abs(cut[side] - at) : 0;
  };
  const isInWord = (text: string, at: number) =>
    WORD.test(text[at - 1] ?? '') && WORD.test(text[at] ?? '');
  for (let grown = true; grown;) {
    grown = false;
    for (const [i, place] of places.entries()) {
      const isTypedOver = place.to > place.from && place.nowTo > place.nowFrom;
      const further = (was: number, now: number, side: 0 | 1) =>
        Math.max(
          outOf(wholeBefore, was, side),
          outOf(wholeAfter, now, side),
          isTypedOver && (isInWord(before, was) || isInWord(after, now)) ? 1 : 0,
        );
      // Up to the change beside it at most: the two are one then.
      const left = Math.min(
        further(place.from, place.nowFrom, 0),
        place.from - (places[i - 1]?.to ?? 0),
      );
      const right = Math.min(
        further(place.to, place.nowTo, 1),
        (places[i + 1]?.from ?? before.length) - place.to,
      );
      if (left <= 0 && right <= 0) continue;
      grown = true;
      place.from -= left;
      place.nowFrom -= left;
      place.to += right;
      place.nowTo += right;
    }
    const apart: Place[] = [];
    for (const place of places) {
      const last = apart.at(-1);
      if (last && last.to >= place.from) Object.assign(last, { to: place.to, nowTo: place.nowTo });
      else apart.push(place);
    }
    places = apart;
  }
  return places;
}

/** Words that stood in a text: the paper's own have no writer. */
type Stood = Omit<WrittenWords, 'by'> & { by?: Writer };

/** What stood from `from` to `to`; `isIn` says whether what was taken out at a place is with it. */
function between(
  stood: readonly Stood[],
  from: number,
  to: number,
  isIn: (at: number) => boolean,
): Stood[] {
  let at = 0;
  return stood.flatMap((word): Stood[] => {
    if (word.takenOutBy) return isIn(at) ? [word] : [];
    const start = at;
    at += word.text.length;
    const text = word.text.slice(Math.max(0, from - start), Math.max(0, to - start));
    return text ? [{ ...word, text }] : [];
  });
}

/** `text` typed by `writer` where `gone` was taken out: the same words again are whose they were. */
function putBack(gone: readonly WrittenWords[], text: string, writer: Writer): WrittenWords[] {
  const stood = gone.map(({ text: words, by }): Stood => ({ text: words, by }));
  const places = changedPlaces(gone.map((word) => word.text).join(''), text);
  const nobody = () => false;
  /** Still taken out, by whom it was. */
  const still = (from: number, to: number) => {
    let at = 0;
    return gone.flatMap((word) => {
      const part = word.text.slice(Math.max(0, from - at), Math.max(0, to - at));
      at += word.text.length;
      return part ? [{ ...word, text: part }] : [];
    });
  };
  const again = (from: number, to: number) => {
    const words = between(stood, from, to, nobody);
    // Not for a space or a comma they have in common.
    return words.some((word) => WORD.test(word.text))
      ? words.map(({ text: part, by }) => ({ text: part, by: by! }))
      : [...still(from, to), { text: words.map((word) => word.text).join(''), by: writer }];
  };
  const out: WrittenWords[] = [];
  let at = 0;
  for (const { from, to, nowFrom, nowTo } of places) {
    out.push(...again(at, from), ...still(from, to));
    out.push({ text: text.slice(nowFrom, nowTo), by: writer });
    at = to;
  }
  return [...out, ...again(at, Infinity)];
}

/** The new words of `op` by whose they are: `writer` made it of the edits `old`, which it replaces. */
function putAfter(old: readonly WrittenEdit[], op: SourceOp, writer: Writer): WrittenWords[] {
  const stood: Stood[] = [];
  let reached = op.from;
  const paperUpTo = (to: number) => {
    if (to <= reached) return;
    stood.push({ text: op.expectedOriginal.slice(reached - op.from, to - op.from) });
    reached = to;
  };
  for (const edit of old) {
    paperUpTo(Math.min(edit.op.from, op.to));
    stood.push(...edit.put);
    reached = Math.max(reached, Math.min(edit.op.to, op.to));
  }
  paperUpTo(op.to);

  const before = stood.map((word) => (word.takenOutBy ? '' : word.text)).join('');
  const places = changedPlaces(before, op.replacement);
  const placeAt = (at: number) => places.findIndex(({ from, to }) => from <= at && at <= to);
  const out: WrittenWords[] = [];
  /** What nobody changed. */
  const kept = (from: number, to: number) => {
    const isKept = (at: number) => from <= at && at <= to && placeAt(at) < 0;
    for (const word of between(stood, from, to, isKept)) {
      out.push({ ...word, by: word.by ?? writer });
    }
  };
  let at = 0;
  places.forEach(({ from, to, nowFrom, nowTo }, i) => {
    kept(at, from);
    const gone = between(stood, from, to, (offset) => placeAt(offset) === i).flatMap(
      ({ text, by, takenOutBy }): WrittenWords[] => {
        if (!by || (!takenOutBy && isSameWriter(by, writer))) return [];
        return [{ text, by, takenOutBy: takenOutBy ?? writer }];
      },
    );
    const typed = op.replacement.slice(nowFrom, nowTo);
    out.push(...(typed ? putBack(gone, typed, writer) : gone));
    at = to;
  });
  kept(at, Infinity);
  const words = joined(out);
  const now = words.map((word) => (word.takenOutBy ? '' : word.text)).join('');
  return now === op.replacement ? words : allBy(op, writer).put;
}

/** The struck words of `op` by who struck them first. */
function struckAfter(old: readonly WrittenEdit[], op: SourceOp, writer: Writer): WrittenWords[] {
  const struck: WrittenWords[] = [];
  let at = op.from;
  const upTo = (to: number, by: Writer) => {
    const end = Math.min(to, op.to);
    if (end <= at) return;
    struck.push({ text: op.expectedOriginal.slice(at - op.from, end - op.from), by });
    at = end;
  };
  for (const edit of old) {
    upTo(edit.op.from, writer);
    let place = edit.op.from;
    for (const { text, by } of edit.struck) {
      place += text.length;
      upTo(place, by);
    }
  }
  upTo(op.to, writer);
  return joined(struck);
}

/** The suggestions those with these ids took the place of, and the ones these did. */
export function madeFrom(revisions: Iterable<Revision>, ids: readonly string[]): Revision[] {
  const before = new Map<string, Revision[]>();
  for (const rev of revisions)
    for (const id of rev.decision?.supersededBy ?? [])
      before.set(id, [...(before.get(id) ?? []), rev]);
  const found = new Set<Revision>();
  const next = [...ids];
  for (let id = next.pop(); id !== undefined; id = next.pop())
    for (const rev of before.get(id) ?? []) {
      if (found.has(rev)) continue;
      found.add(rev);
      next.push(rev.revisionId);
    }
  return [...found];
}

/**
 * The edits `ops` that `writer` makes in the place of the edits `old` (in the same texts), by whose
 * each part is: words that were there stay whose they were, what `writer` typed is theirs, and what
 * they took out of another's is kept as that. Each old edit goes on in the one new edit it is most
 * a part of. `earlier`: what the old ones were made of; one of these again, as after an undo, is
 * whose it was (KF D143).
 */
export function editsAfter(
  old: readonly WrittenEdit[],
  ops: readonly SourceOp[],
  writer: Writer,
  earlier: readonly WrittenEdit[] = [],
): WrittenEdit[] {
  const keyOf = (op: SourceOp) => `${op.from} ${op.to} ${op.relPath} ${op.replacement}`;
  const made = new Map(ops.map((op) => [keyOf(op), op]));
  /** The edits that are as they were. */
  const same = new Map<SourceOp, WrittenEdit>();
  const changed = old.filter((edit) => {
    const stays = made.get(keyOf(edit.op));
    if (stays) same.set(stays, edit);
    return !stays;
  });
  for (const edit of earlier) {
    const again = made.get(keyOf(edit.op));
    if (again && !same.has(again)) same.set(again, edit);
  }
  const fresh = ops.filter((op) => !same.has(op));
  const goesOn = new Map<SourceOp, WrittenEdit[]>();
  for (const edit of changed) {
    const shared = (op: SourceOp) =>
      op.relPath === edit.op.relPath
        ? Math.min(op.to, edit.op.to) - Math.max(op.from, edit.op.from)
        : -1;
    const [into] = fresh.filter((op) => shared(op) >= 0).sort((a, b) => shared(b) - shared(a));
    if (into) goesOn.set(into, [...(goesOn.get(into) ?? []), edit]);
  }
  return ops.map((op) => {
    const stays = same.get(op);
    if (stays) return { ...stays, op };
    const before = (goesOn.get(op) ?? []).sort(
      (a, b) => a.op.from - b.op.from || a.op.to - b.op.to,
    );
    if (before.length === 0) return allBy(op, writer);
    return { op, struck: struckAfter(before, op, writer), put: putAfter(before, op, writer) };
  });
}
