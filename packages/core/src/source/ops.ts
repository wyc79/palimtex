import { randomUUID } from 'node:crypto';
import { EXIT_CODES, type ExitCode } from '../index.js';
import { sha256 } from '../util/hash.js';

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
  readonly exitCode: ExitCode = EXIT_CODES.VALIDATION;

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
    opId: `OP-${randomUUID().slice(0, 8)}`,
    relPath,
    baseSha256: sha256(text),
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
  return { ok: true, stale: sha256(text) !== op.baseSha256 };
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

export function rebaseOp(liveText: string, op: SourceOp): RebaseResult {
  if (
    op.from >= 0 &&
    op.to >= op.from &&
    op.to <= liveText.length &&
    liveText.slice(op.from, op.to) === op.expectedOriginal
  ) {
    return { status: 'valid', op, confidence: 1.0 };
  }

  const hasContext = op.contextPrefix.length > 0 || op.contextSuffix.length > 0;
  const fullNeedle = op.contextPrefix + op.expectedOriginal + op.contextSuffix;
  if (hasContext && fullNeedle.length > 0) {
    const contextMatches = findAllOccurrences(liveText, fullNeedle);
    if (contextMatches.length === 1) {
      const newFrom = contextMatches[0]! + op.contextPrefix.length;
      const newTo = newFrom + op.expectedOriginal.length;
      return {
        status: 'rebased',
        op: {
          ...op,
          from: newFrom,
          to: newTo,
          baseSha256: sha256(liveText),
        },
        confidence: 0.95,
      };
    }
    if (contextMatches.length > 1) {
      return { status: 'ambiguous', confidence: 0 };
    }
  }

  if (op.expectedOriginal.length >= 8) {
    const exactMatches = findAllOccurrences(liveText, op.expectedOriginal);
    if (exactMatches.length === 1) {
      const newFrom = exactMatches[0]!;
      const newTo = newFrom + op.expectedOriginal.length;
      return {
        status: 'rebased',
        op: {
          ...op,
          from: newFrom,
          to: newTo,
          baseSha256: sha256(liveText),
        },
        confidence: 0.7,
      };
    }
    if (exactMatches.length > 1) {
      return { status: 'ambiguous', confidence: 0 };
    }
  }

  return { status: 'conflict', confidence: 0 };
}
