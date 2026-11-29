import {
  OpError,
  type SourceOp,
  type SourceOpKind,
  makeOp,
  readCurrentState,
  transact,
  validateOp,
} from '@palimtex/core';
import { reconcileEditingOverPending } from '@palimtex/webview-doc';

export interface LineCol {
  line: number;
  character: number;
}

export interface LineColEdit {
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
  newText: string;
}

/**
 * Convert a UTF-16 string offset into 0-based `{ line, character }` coordinates for VS Code.
 */
export function offsetToLineCol(text: string, offset: number): LineCol {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lastLineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (text[i] === '\n') {
      line += 1;
      lastLineStart = i + 1;
    }
  }
  return {
    line,
    character: clamped - lastLineStart,
  };
}

/**
 * Validate `SourceOp`s against `text` and map them to descending VS Code line/character edits.
 */
export function sourceOpsToLineColEdits(text: string, ops: SourceOp[]): LineColEdit[] {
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
        throw new OpError('overlap', `Overlapping ops ${prev.opId} and ${curr.opId}`);
      }
    }
  }

  const descending = [...ops].sort((a, b) => b.from - a.from || b.to - a.to);
  return descending.map((op) => {
    const start = offsetToLineCol(text, op.from);
    const end = offsetToLineCol(text, op.to);
    return {
      startLine: start.line,
      startChar: start.character,
      endLine: end.line,
      endChar: end.character,
      newText: op.replacement,
    };
  });
}

export interface TextContentChange {
  rangeOffset: number;
  rangeLength: number;
  text: string;
}

function buildDirectOpsFromChange(
  relPath: string,
  prevText: string,
  nextText: string,
  changes: readonly TextContentChange[],
): SourceOp[] {
  if (changes.length > 0) {
    const ops: SourceOp[] = [];
    for (const ch of changes) {
      const from = Math.max(0, Math.min(ch.rangeOffset, prevText.length));
      const to = Math.max(from, Math.min(from + ch.rangeLength, prevText.length));
      const kind: SourceOpKind =
        from === to ? 'insert' : ch.text.length === 0 ? 'delete' : 'replace';
      ops.push(makeOp(prevText, relPath, from, to, ch.text, kind));
    }
    return ops;
  }

  let prefix = 0;
  while (
    prefix < prevText.length &&
    prefix < nextText.length &&
    prevText[prefix] === nextText[prefix]
  ) {
    prefix += 1;
  }
  let prevEnd = prevText.length;
  let nextEnd = nextText.length;
  while (prevEnd > prefix && nextEnd > prefix && prevText[prevEnd - 1] === nextText[nextEnd - 1]) {
    prevEnd -= 1;
    nextEnd -= 1;
  }
  const rep = nextText.slice(prefix, nextEnd);
  const kind: SourceOpKind =
    prefix === prevEnd ? 'insert' : rep.length === 0 ? 'delete' : 'replace';
  return [makeOp(prevText, relPath, prefix, prevEnd, rep, kind)];
}

/**
 * Reconcile an external or raw-editor change against pending revisions targeting `relPath`,
 * emitting `revision.conflicted` events for any pending revision whose target span overlaps
 * or can no longer be cleanly rebased onto `nextText`.
 */
export function reconcileExternalTextChange(
  projectRoot: string,
  relPath: string,
  prevText: string,
  nextText: string,
  changes: readonly TextContentChange[] = [],
): { conflictingRevisionIds: string[] } {
  if (prevText === nextText) {
    return { conflictingRevisionIds: [] };
  }

  const state = readCurrentState(projectRoot);
  const pendingForFile = [...state.revisions.values()].filter(
    (rev) =>
      (rev.status === 'pending' || rev.status === 'draft') &&
      rev.sourceOps.some((op) => op.relPath === relPath),
  );
  if (pendingForFile.length === 0) {
    return { conflictingRevisionIds: [] };
  }

  const directOps = buildDirectOpsFromChange(relPath, prevText, nextText, changes);
  const { conflictingRevisionIds } = reconcileEditingOverPending(
    nextText,
    directOps,
    pendingForFile,
  );

  if (conflictingRevisionIds.length > 0) {
    transact(projectRoot, { kind: 'system', name: 'vscode-extension' }, (curState) => {
      const drafts: Array<{
        type: 'revision.conflicted';
        payload: Record<string, unknown>;
      }> = [];
      for (const revisionId of conflictingRevisionIds) {
        const rev = curState.revisions.get(revisionId);
        if (rev && (rev.status === 'pending' || rev.status === 'draft')) {
          drafts.push({
            type: 'revision.conflicted',
            payload: {
              revisionId,
              relPath,
              reason: 'External or raw .tex edit overlapped pending suggestion.',
            },
          });
        }
      }
      return drafts;
    });
  }

  return { conflictingRevisionIds };
}
