import { withoutMark } from '../util/encoding.js';
import { sha256Pure } from '../util/sha256-pure.js';

const OP_EXIT_VALIDATION = 2 as const;

// Making or checking many ops for one file hashes the same text again and again; keep the last one.
let lastHashed: { text: string; hash: string } | undefined;
function textHash(text: string): string {
  if (lastHashed?.text !== text) lastHashed = { text, hash: sha256Pure(text) };
  return lastHashed.hash;
}

export type SourceOpKind =
  | 'insert'
  | 'delete'
  | 'replace'
  | 'paragraph_split'
  | 'paragraph_merge'
  | 'format'
  | 'figure_insert';

export interface SourceOpOccurrence {
  index: number;
  total: number;
}

/**
 * Another copy of the words and of text around them, by what stands where it ends: right before it
 * when it is above the words, right after it when it is below. `from` is counted from where the
 * words begin. Around the words themselves other text stands there.
 */
export interface OtherCopy {
  from: number;
  words: string;
}

export interface SourceOp {
  opId: string;
  relPath: string;
  baseSha256: string;
  from: number;
  to: number;
  expectedOriginal: string;
  replacement: string;
  contextPrefix: string;
  contextSuffix: string;
  kind: SourceOpKind;
  /** Recorded when `contextPrefix + expectedOriginal + contextSuffix` appears more than once (`total > 1`). */
  occurrence?: SourceOpOccurrence;
  /** Recorded when only a part of that appears again: a copy the words begin or end, or are whole. */
  otherCopies?: OtherCopy[];
}

/** How words are told from the same words elsewhere in their text. */
export type ToldApart = Pick<SourceOp, 'occurrence' | 'otherCopies'>;

export type OpErrorCode = 'out_of_range' | 'expected_mismatch' | 'context_mismatch' | 'overlap';

/**
 * How much of the stored context must still sit right next to an op for it to apply in place.
 * An insertion has no text of its own, so this is the only way to know it is still in the right
 * spot; for a replacement it stops a short word that a shift happened to move under the old
 * offset from being taken for the word the suggestion meant.
 */
const NEAR_CONTEXT = 16;

/** So many letters in a row, the words among them, that stand twice are a copy: fewer any text has. */
const COPIED = 20;
/** Of more copies than this, the nearest are recorded. */
const MOST_COPIES = 8;

export class OpError extends Error {
  readonly code: OpErrorCode;
  readonly exitCode = OP_EXIT_VALIDATION;

  constructor(code: OpErrorCode, message: string) {
    super(message);
    this.name = 'OpError';
    this.code = code;
  }
}

export type ValidateOpResult =
  | { ok: true; stale: boolean }
  | { ok: false; code: 'out_of_range' | 'expected_mismatch' | 'context_mismatch' };

export type RebaseStatus = 'valid' | 'rebased' | 'ambiguous' | 'conflict';

export interface RebaseResult {
  status: RebaseStatus;
  op?: SourceOp;
  confidence: number;
}

/**
 * Which occurrence of `prefix + words + suffix` stands at `from` when it appears more than once
 * in `text`; omitted (`undefined`) when unique (`total <= 1`).
 */
export function occurrenceOf(
  text: string,
  from: number,
  prefix: string,
  words: string,
  suffix: string,
): SourceOpOccurrence | undefined {
  const needle = prefix + words + suffix;
  if (needle.length === 0) return undefined;
  const matches = findAllOccurrences(text, needle);
  if (matches.length <= 1) return undefined;
  const index = matches.indexOf(from - prefix.length);
  return index >= 0 ? { index, total: matches.length } : undefined;
}

/** Where else the words at `from`, with text around them, stand in `text`, the nearest first. */
function otherCopiesOf(text: string, from: number, words: string): OtherCopy[] {
  const to = from + words.length;
  // With so many letters in all, half of those around the words are on one side of them.
  const half = Math.max(0, Math.ceil((COPIED - words.length) / 2));
  const places = new Set<number>();
  if (from >= half) {
    for (const at of findAllOccurrences(text, text.slice(from - half, to))) places.add(at + half);
  }
  if (half > 0 && to + half <= text.length) {
    for (const at of findAllOccurrences(text, text.slice(from, to + half))) places.add(at);
  }
  places.delete(from);
  return [...places]
    .sort((a, b) => Math.abs(a - from) - Math.abs(b - from) || a - b)
    .slice(0, MOST_COPIES)
    .flatMap((at): OtherCopy[] => {
      const end = at + words.length;
      let left = 0;
      while (left < Math.min(at, from) && text[at - 1 - left] === text[from - 1 - left]) left += 1;
      let right = 0;
      const most = text.length - Math.max(end, to);
      while (right < most && text[end + right] === text[to + right]) right += 1;
      if (left + words.length + right < COPIED) return [];
      const [start, stop] =
        at < from
          ? [Math.max(0, at - left - NEAR_CONTEXT), at - left]
          : [end + right, end + right + NEAR_CONTEXT];
      return [{ from: start - at, words: text.slice(start, stop) }];
    });
}

/**
 * How the words at `from` are told from the same words elsewhere in `text`, to be recorded with
 * them: nothing when they stand there once. `was`: what was recorded of them before; words that
 * stood once when they were marked are looked for as such, also with a copy made of them since.
 */
export function toldApart(
  text: string,
  from: number,
  [prefix, words, suffix]: readonly [string, string, string],
  was?: ToldApart,
): ToldApart {
  const occurrence = occurrenceOf(text, from, prefix, words, suffix);
  if (occurrence) return { occurrence };
  if (was && !was.occurrence && !was.otherCopies) return {};
  const otherCopies = otherCopiesOf(text, from, words);
  return otherCopies.length > 0 ? { otherCopies } : {};
}

const isSameEnd = (a: OtherCopy, b: OtherCopy) => a.from === b.from && a.words === b.words;

/** Whether words that begin at `at` in `text` stand in a copy that ends as `copy` did. */
function endsAs(text: string, at: number, copy: OtherCopy): boolean {
  const start = at + copy.from;
  const end = start + copy.words.length;
  // Less text than that: the file began or ended there.
  const isAll = copy.words.length === NEAR_CONTEXT || start === 0 || end === text.length;
  return start >= 0 && isAll && text.startsWith(copy.words, start);
}

/**
 * Whether `words` at `at` in `text` are those of one of the `copies` that stood beside the words
 * looked for: they end where it did, and no more places do than there were such copies. The words
 * looked for ended elsewhere, and still do however the text around them is changed; only with all
 * that was between the two gone can nobody tell which of them is left.
 */
export function isOtherCopy(
  text: string,
  at: number,
  words: string,
  copies: readonly OtherCopy[] = [],
): boolean {
  return copies.some((copy) => {
    if (!endsAs(text, at, copy)) return false;
    const places = findAllOccurrences(text, copy.words)
      .map((end) => end - copy.from)
      .filter((place) => place >= 0 && place <= text.length && text.startsWith(words, place))
      .filter((place) => endsAs(text, place, copy));
    return places.length <= copies.filter((other) => isSameEnd(other, copy)).length;
  });
}

/**
 * Whether the other copies recorded of words (`then`) are other ones by now: one ends elsewhere
 * since, or is gone, and what was recorded would no longer tell it.
 */
export function isToldOtherwise(then: ToldApart, now: ToldApart): boolean {
  const { otherCopies: were } = then;
  const { otherCopies: are = [] } = now;
  if (!were) return false;
  return were.length !== are.length || !were.every((copy, i) => isSameEnd(copy, are[i]!));
}

export function makeOp(
  text: string,
  relPath: string,
  from: number,
  to: number,
  replacement: string,
  kind: SourceOpKind,
): SourceOp {
  if (from < 0 || to < from || to > text.length) {
    throw new OpError('out_of_range', `Range [${from}, ${to}] out of bounds [0, ${text.length}]`);
  }
  const expectedOriginal = text.slice(from, to);
  const contextPrefix = text.slice(Math.max(0, from - 40), from);
  const contextSuffix = text.slice(to, Math.min(text.length, to + 40));
  return {
    opId: `OP-${globalThis.crypto.randomUUID().slice(0, 8)}`,
    relPath,
    baseSha256: textHash(text),
    from,
    to,
    expectedOriginal,
    replacement,
    contextPrefix,
    contextSuffix,
    kind,
    ...toldApart(text, from, [contextPrefix, expectedOriginal, contextSuffix]),
  };
}

export function validateOp(text: string, op: SourceOp): ValidateOpResult {
  const problem = placementProblem(text, op);
  if (problem) return { ok: false, code: problem };
  return { ok: true, stale: textHash(text) !== op.baseSha256 };
}

/** Whether an op applies to a text as it stands: {@link validateOp}'s `ok`, without a hash of the text. */
export const opFits = (text: string, op: SourceOp): boolean =>
  placementProblem(text, op) === undefined;

function placementProblem(
  text: string,
  op: SourceOp,
): 'out_of_range' | 'expected_mismatch' | 'context_mismatch' | undefined {
  if (op.from < 0 || op.to < op.from || op.to > text.length) return 'out_of_range';
  if (text.slice(op.from, op.to) !== op.expectedOriginal) return 'expected_mismatch';
  if (!nearContextMatches(text, op.from, op.to, op.contextPrefix, op.contextSuffix)) {
    return 'context_mismatch';
  }
  if (op.occurrence && op.occurrence.total > 1) {
    const matches = findAllOccurrences(
      text,
      op.contextPrefix + op.expectedOriginal + op.contextSuffix,
    );
    if (
      matches.length < op.occurrence.total ||
      matches[op.occurrence.index] !== op.from - op.contextPrefix.length
    ) {
      return 'context_mismatch';
    }
  }
  if (isOtherCopy(text, op.from, op.expectedOriginal, op.otherCopies)) return 'context_mismatch';
  return undefined;
}

function nearContextMatches(
  text: string,
  from: number,
  to: number,
  contextPrefix: string,
  contextSuffix: string,
): boolean {
  const prefix = contextPrefix.slice(-NEAR_CONTEXT);
  const suffix = contextSuffix.slice(0, NEAR_CONTEXT);
  return (
    text.slice(Math.max(0, from - prefix.length), from) === prefix &&
    text.slice(to, to + suffix.length) === suffix
  );
}

/**
 * Whether words stand at `from` in `text` between the text recorded around them, and nowhere else
 * with what is right beside them: then whoever looks for them finds this place, wherever they were
 * last seen (`rebaseOp`; `followAnchor` in `../anchors/index.ts`).
 */
export function standsAlone(
  text: string,
  from: number,
  [before, words, after]: readonly [string, string, string],
): boolean {
  if (!text.startsWith(before + words + after, from - before.length)) return false;
  const near = before.slice(-NEAR_CONTEXT) + words + after.slice(0, NEAR_CONTEXT);
  return near !== '' && text.indexOf(near) === text.lastIndexOf(near);
}

/**
 * An op recorded by 0.1 on a file with a byte-order mark, which counted the mark as text: its words
 * without it. Its place is one too far along, which `rebaseOp` finds.
 */
export function withoutMarkInOp(op: SourceOp): SourceOp {
  const contextPrefix = withoutMark(op.contextPrefix);
  const expectedOriginal = withoutMark(op.expectedOriginal);
  const counted = op.expectedOriginal.length - expectedOriginal.length;
  // At the start of a file that is there, its own mark comes first: a second one would be text.
  const atStart = op.from === 0 && (op.to > 0 || contextPrefix + op.contextSuffix !== '');
  const replacement = counted > 0 || atStart ? withoutMark(op.replacement) : op.replacement;
  return contextPrefix === op.contextPrefix && counted === 0 && replacement === op.replacement
    ? op
    : { ...op, contextPrefix, expectedOriginal, replacement, to: op.to - counted };
}

/** The op moved to [from, to) of `text`, with its context, base hash and copies taken from there. */
function relocate(text: string, op: SourceOp, from: number, to: number, isHashed = true): SourceOp {
  const contextPrefix = text.slice(Math.max(0, from - 40), from);
  const contextSuffix = text.slice(to, Math.min(text.length, to + 40));
  const words = [contextPrefix, op.expectedOriginal, contextSuffix] as const;
  const told = toldApart(text, from, words, op);
  const next: SourceOp = {
    ...op,
    from,
    to,
    baseSha256: isHashed ? textHash(text) : op.baseSha256,
    contextPrefix,
    contextSuffix,
  };
  delete next.occurrence;
  delete next.otherCopies;
  return Object.assign(next, told);
}

/**
 * Carry `op` past changes already applied to the same file (`applied`, positions in the text
 * `op` was made against) into `textAfter`. Returns `undefined` when an applied change touched
 * the op's own text or insertion point: the op no longer has a clear place.
 */
export function transformOp(
  op: SourceOp,
  applied: readonly SourceOp[],
  textAfter: string,
): SourceOp | undefined {
  return transformThrough(op, [{ ops: applied, textAfter }]);
}

/**
 * {@link transformOp} through steps made one after another, each on the text after the one before:
 * the same op, but the text is hashed once, at the end. A hash of a paper's text takes longer than
 * all the rest, and with many suggestions there were as many as pairs of them. `isHashed: false`:
 * not even once, for one who only asks whether it has a place; `baseSha256` stays as it was.
 */
export function transformThrough(
  op: SourceOp,
  steps: ReadonlyArray<{ ops: readonly SourceOp[]; textAfter: string }>,
  { isHashed = true }: { isHashed?: boolean } = {},
): SourceOp | undefined {
  let { from, to } = op;
  for (const { ops, textAfter } of steps) {
    let delta = 0;
    for (const change of ops) {
      if (change.relPath !== op.relPath) continue;
      if (replacementRangesOverlap(change.from, change.to, from, to)) return undefined;
      if (change.to <= from) delta += change.replacement.length - (change.to - change.from);
    }
    from += delta;
    to += delta;
    if (textAfter.slice(from, to) !== op.expectedOriginal) return undefined;
  }
  const last = steps.at(-1);
  return last ? relocate(last.textAfter, op, from, to, isHashed) : op;
}

/**
 * A position in a text mapped through ops applied to it together (sorted, in its coordinates):
 * text inserted at the position goes before it (`side: 'after'`) or after it (`'before'`).
 */
export function mapThroughOps(
  position: number,
  ops: ReadonlyArray<Pick<SourceOp, 'from' | 'to' | 'replacement'>>,
  side: 'before' | 'after',
): number {
  let shift = 0;
  for (const op of ops) {
    const before =
      op.to < position || (op.to === position && (side === 'after' || op.from < op.to));
    if (before) {
      shift += op.replacement.length - (op.to - op.from);
    } else if (op.from < position) {
      // Inside a later change: its edge on the same side.
      return op.from + shift + (side === 'after' ? op.replacement.length : 0);
    } else {
      break;
    }
  }
  return position + shift;
}

export function applyOps(text: string, ops: SourceOp[]): string {
  if (ops.length === 0) return text;

  const sortedAsc = [...ops].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 0; i < sortedAsc.length; i++) {
    const curr = sortedAsc[i]!;
    const problem = placementProblem(text, curr);
    if (problem) throw new OpError(problem, `Op ${curr.opId} failed validation: ${problem}`);
    if (i > 0) {
      const prev = sortedAsc[i - 1]!;
      if (prev.to > curr.from || (prev.from === curr.from && prev.to === curr.to)) {
        throw new OpError(
          'overlap',
          `Overlapping ops ${prev.opId} [${prev.from},${prev.to}] and ${curr.opId} [${curr.from},${curr.to}]`,
        );
      }
    }
  }

  let result = text;
  const sortedDesc = [...ops].sort((a, b) => b.from - a.from || b.to - a.to);
  for (const op of sortedDesc) {
    result = result.slice(0, op.from) + op.replacement + result.slice(op.to);
  }
  return result;
}

export function invertOp(textBefore: string, op: SourceOp): SourceOp {
  const textAfter = applyOps(textBefore, [op]);
  const inverseKind: SourceOpKind =
    op.kind === 'insert' ? 'delete' : op.kind === 'delete' ? 'insert' : op.kind;
  return makeOp(
    textAfter,
    op.relPath,
    op.from,
    op.from + op.replacement.length,
    op.expectedOriginal,
    inverseKind,
  );
}

/** Every start index of `needle` in `haystack`, overlapping matches included. */
export function findAllOccurrences(haystack: string, needle: string): number[] {
  if (needle.length === 0) return [];
  const indices: number[] = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    indices.push(idx);
    pos = idx + 1;
  }
  return indices;
}

/**
 * The 0-based line and character (UTF-16 units) of `offset` in `text`, clamped to the text.
 * Editors use it as is; SyncTeX adds 1 to both (`offsetToOneBasedLineCol`).
 */
export function offsetToLineCol(text: string, offset: number): { line: number; character: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (text[i] === '\n') {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

export function rangesOverlap(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  if (aFrom === aTo && bFrom === bTo) {
    return aFrom === bFrom;
  }
  return Math.max(aFrom, bFrom) < Math.min(aTo, bTo);
}

/**
 * Whether two edits are made on the same words: over each other, one put in inside what the other
 * changes, or both put in at one point. Edits right beside each other are not.
 */
export function isOnSameWords(
  a: Pick<SourceOp, 'from' | 'to'>,
  b: Pick<SourceOp, 'from' | 'to'>,
): boolean {
  if (a.from === a.to && b.from < a.from && a.from < b.to) return true;
  if (b.from === b.to && a.from < b.from && b.from < a.to) return true;
  return rangesOverlap(a.from, a.to, b.from, b.to);
}

/** Replacement-safety overlap, including insertion points inside either range. */
export function replacementRangesOverlap(
  aFrom: number,
  aTo: number,
  bFrom: number,
  bTo: number,
): boolean {
  if (rangesOverlap(aFrom, aTo, bFrom, bTo)) return true;
  if (aFrom === aTo) return aFrom >= bFrom && aFrom <= bTo;
  if (bFrom === bTo) return bFrom >= aFrom && bFrom <= aTo;
  return false;
}

export interface LocatedTextAnchor {
  status: 'valid' | 'rebased' | 'ambiguous' | 'not_found';
  from?: number;
  to?: number;
  confidence: number;
  candidateCount?: number;
}

export function locateTextAnchor(
  liveText: string,
  from: number,
  to: number,
  quote: string,
  contextPrefix = '',
  contextSuffix = '',
  occurrence?: SourceOpOccurrence,
  otherCopies?: readonly OtherCopy[],
): LocatedTextAnchor {
  if (occurrence && occurrence.total > 1) {
    const matches = findAllOccurrences(liveText, contextPrefix + quote + contextSuffix);
    if (matches.length < occurrence.total) {
      return { status: 'not_found', confidence: 0, candidateCount: 0 };
    }
    const matchAt = matches[occurrence.index];
    if (matches.length === occurrence.total && matchAt !== undefined) {
      const newFrom = matchAt + contextPrefix.length;
      const newTo = newFrom + quote.length;
      return newFrom === from && newTo === to
        ? { status: 'valid', from: newFrom, to: newTo, confidence: 1.0, candidateCount: 1 }
        : { status: 'rebased', from: newFrom, to: newTo, confidence: 0.95, candidateCount: 1 };
    }
    if (
      from >= 0 &&
      to >= from &&
      to <= liveText.length &&
      liveText.slice(from, to) === quote &&
      matchAt === from - contextPrefix.length
    ) {
      return { status: 'valid', from, to, confidence: 1.0, candidateCount: 1 };
    }
    return { status: 'ambiguous', confidence: 0, candidateCount: matches.length };
  }

  const isOther = (at: number) => isOtherCopy(liveText, at, quote, otherCopies);
  if (
    from >= 0 &&
    to >= from &&
    to <= liveText.length &&
    liveText.slice(from, to) === quote &&
    !isOther(from)
  ) {
    return { status: 'valid', from, to, confidence: 1.0, candidateCount: 1 };
  }

  const hasContext = contextPrefix.length > 0 || contextSuffix.length > 0;
  const fullNeedle = contextPrefix + quote + contextSuffix;
  if (hasContext && fullNeedle.length > 0) {
    const contextMatches = findAllOccurrences(liveText, fullNeedle);
    if (contextMatches.length === 1) {
      const newFrom = contextMatches[0]! + contextPrefix.length;
      if (isOther(newFrom)) return { status: 'not_found', confidence: 0, candidateCount: 0 };
      return {
        status: 'rebased',
        from: newFrom,
        to: newFrom + quote.length,
        confidence: 0.95,
        candidateCount: 1,
      };
    }
    if (contextMatches.length > 1) {
      return { status: 'ambiguous', confidence: 0, candidateCount: contextMatches.length };
    }
  }

  if (quote.length >= 8) {
    const exactMatches = findAllOccurrences(liveText, quote);
    if (exactMatches.length === 1 && !isOther(exactMatches[0]!)) {
      const newFrom = exactMatches[0]!;
      return {
        status: 'rebased',
        from: newFrom,
        to: newFrom + quote.length,
        confidence: 0.7,
        candidateCount: 1,
      };
    }
    if (exactMatches.length > 1) {
      return { status: 'ambiguous', confidence: 0, candidateCount: exactMatches.length };
    }
  }

  return { status: 'not_found', confidence: 0, candidateCount: 0 };
}

/**
 * Find where `op` belongs in `liveText`: in place when its text and the text right around it
 * are unchanged; otherwise where its text with its context (full, then nearby) occurs exactly
 * once, or, for a replacement of 8+ characters, where that text alone occurs once. An insertion
 * whose surroundings are gone is a conflict: it has nothing else to go by. So is one that is found
 * where another copy of its words stood when it was made (KF D200).
 */
export function rebaseOp(liveText: string, op: SourceOp): RebaseResult {
  if (op.occurrence && op.occurrence.total > 1) {
    const needle = op.contextPrefix + op.expectedOriginal + op.contextSuffix;
    const matches = findAllOccurrences(liveText, needle);
    if (matches.length < op.occurrence.total) {
      return { status: 'conflict', confidence: 0 };
    }
    const matchAt = matches[op.occurrence.index];
    if (matches.length === op.occurrence.total && matchAt !== undefined) {
      const from = matchAt + op.contextPrefix.length;
      const to = from + op.expectedOriginal.length;
      if (from === op.from && to === op.to && !placementProblem(liveText, op)) {
        return { status: 'valid', op, confidence: 1.0 };
      }
      return {
        status: 'rebased',
        op: relocate(liveText, op, from, to),
        confidence: 0.95,
      };
    }
    if (!placementProblem(liveText, op)) {
      return { status: 'valid', op, confidence: 1.0 };
    }
    return { status: 'ambiguous', confidence: 0 };
  }

  if (!placementProblem(liveText, op)) {
    if (!op.otherCopies) return { status: 'valid', op, confidence: 1.0 };
    const now = relocate(liveText, op, op.from, op.to);
    return isToldOtherwise(op, now)
      ? { status: 'rebased', op: now, confidence: 1.0 }
      : { status: 'valid', op, confidence: 1.0 };
  }
  const isOther = (at: number) => isOtherCopy(liveText, at, op.expectedOriginal, op.otherCopies);
  const near: [string, string] = [
    op.contextPrefix.slice(-NEAR_CONTEXT),
    op.contextSuffix.slice(0, NEAR_CONTEXT),
  ];
  const attempts: Array<[string, string, number]> = [[op.contextPrefix, op.contextSuffix, 0.95]];
  if (near[0] !== op.contextPrefix || near[1] !== op.contextSuffix) {
    attempts.push([near[0], near[1], 0.9]);
  }
  for (const [prefix, suffix, confidence] of attempts) {
    if (prefix.length + suffix.length === 0) continue;
    const hits = findAllOccurrences(liveText, prefix + op.expectedOriginal + suffix);
    if (hits.length > 1) return { status: 'ambiguous', confidence: 0 };
    if (hits.length === 1) {
      const from = hits[0]! + prefix.length;
      if (isOther(from)) return { status: 'conflict', confidence: 0 };
      return {
        status: 'rebased',
        op: relocate(liveText, op, from, from + op.expectedOriginal.length),
        confidence,
      };
    }
  }
  if (op.expectedOriginal.length >= 8) {
    const hits = findAllOccurrences(liveText, op.expectedOriginal);
    if (hits.length > 1) return { status: 'ambiguous', confidence: 0 };
    if (hits.length === 1 && !isOther(hits[0]!)) {
      const from = hits[0]!;
      return {
        status: 'rebased',
        op: relocate(liveText, op, from, from + op.expectedOriginal.length),
        confidence: 0.7,
      };
    }
  }
  return { status: 'conflict', confidence: 0 };
}
