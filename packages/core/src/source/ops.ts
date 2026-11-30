import { sha256Pure } from '../util/sha256-pure.js';

const OP_EXIT_VALIDATION = 2 as const;

export type SourceOpKind =
  | 'insert'
  | 'delete'
  | 'replace'
  | 'paragraph_split'
  | 'paragraph_merge'
  | 'format'
  | 'figure_insert';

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
}

export type OpErrorCode = 'out_of_range' | 'expected_mismatch' | 'overlap';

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
  { ok: true; stale: boolean } | { ok: false; code: 'out_of_range' | 'expected_mismatch' };

export type RebaseStatus = 'valid' | 'rebased' | 'ambiguous' | 'conflict';

export interface RebaseResult {
  status: RebaseStatus;
  op?: SourceOp;
  confidence: number;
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
  return {
    opId: `OP-${globalThis.crypto.randomUUID().slice(0, 8)}`,
    relPath,
    baseSha256: sha256Pure(text),
    from,
    to,
    expectedOriginal: text.slice(from, to),
    replacement,
    contextPrefix: text.slice(Math.max(0, from - 40), from),
    contextSuffix: text.slice(to, Math.min(text.length, to + 40)),
    kind,
  };
}

export function validateOp(text: string, op: SourceOp): ValidateOpResult {
  if (op.from < 0 || op.to < op.from || op.to > text.length) {
    return { ok: false, code: 'out_of_range' };
  }
  if (text.slice(op.from, op.to) !== op.expectedOriginal) {
    return { ok: false, code: 'expected_mismatch' };
  }
  return { ok: true, stale: sha256Pure(text) !== op.baseSha256 };
}

export function applyOps(text: string, ops: SourceOp[]): string {
  if (ops.length === 0) return text;

  const sortedAsc = [...ops].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 0; i < sortedAsc.length; i++) {
    const curr = sortedAsc[i]!;
    const check = validateOp(text, curr);
    if (!check.ok) {
      throw new OpError(check.code, `Op ${curr.opId} failed validation: ${check.code}`);
    }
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

function findAllOccurrences(haystack: string, needle: string): number[] {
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

export function rangesOverlap(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  if (aFrom === aTo && bFrom === bTo) {
    return aFrom === bFrom;
  }
  return Math.max(aFrom, bFrom) < Math.min(aTo, bTo);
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
): LocatedTextAnchor {
  if (from >= 0 && to >= from && to <= liveText.length && liveText.slice(from, to) === quote) {
    return { status: 'valid', from, to, confidence: 1.0, candidateCount: 1 };
  }

  const hasContext = contextPrefix.length > 0 || contextSuffix.length > 0;
  const fullNeedle = contextPrefix + quote + contextSuffix;
  if (hasContext && fullNeedle.length > 0) {
    const contextMatches = findAllOccurrences(liveText, fullNeedle);
    if (contextMatches.length === 1) {
      const newFrom = contextMatches[0]! + contextPrefix.length;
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
    if (exactMatches.length === 1) {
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

export function rebaseOp(liveText: string, op: SourceOp): RebaseResult {
  const located = locateTextAnchor(
    liveText,
    op.from,
    op.to,
    op.expectedOriginal,
    op.contextPrefix,
    op.contextSuffix,
  );
  if (located.status === 'valid') {
    return { status: 'valid', op, confidence: 1.0 };
  }
  if (located.status === 'rebased' && located.from !== undefined && located.to !== undefined) {
    return {
      status: 'rebased',
      op: {
        ...op,
        from: located.from,
        to: located.to,
        baseSha256: sha256Pure(liveText),
      },
      confidence: located.confidence,
    };
  }
  if (located.status === 'ambiguous') {
    return { status: 'ambiguous', confidence: 0 };
  }
  return { status: 'conflict', confidence: 0 };
}
