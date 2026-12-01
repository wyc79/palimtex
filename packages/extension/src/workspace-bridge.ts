import { OpError, type SourceOp, checkRevisionsAgainstDisk, validateOp } from '@palimtex/core';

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

/**
 * Check the suggestions on `relPath` against its editor text after an edit (typed, raw or
 * external), through the same core check as on opening: one that no longer fits is marked
 * conflicting, one built on another pending suggestion is left for later, and one whose text only
 * moved follows it once the text is the saved file.
 */
export function reconcileExternalTextChange(
  projectRoot: string,
  relPath: string,
  nextText: string,
): { conflictingRevisionIds: string[] } {
  const { conflicted } = checkRevisionsAgainstDisk(projectRoot, {
    relPaths: [relPath],
    unsavedTexts: { [relPath]: nextText },
    actor: { kind: 'system', name: 'vscode-extension' },
  });
  return { conflictingRevisionIds: conflicted.map((item) => item.revisionId) };
}
