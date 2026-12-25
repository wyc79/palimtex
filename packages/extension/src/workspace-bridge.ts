import {
  OpError,
  type SourceOp,
  applyTextChanges,
  changesAfter,
  checkRevisionsAgainstDisk,
  makeOp,
  offsetToLineCol,
  sha256,
  textChanges,
  validateOp,
} from '@palimtex/core';

export interface LineColEdit {
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
  newText: string;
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

/** As many as can be on their way at once: each text sent and each edit made adds one. */
const TEXTS_KEPT = 20;

/**
 * The texts a view had lately. An edit says which one it was made on; others may have changed the
 * file since (a suggestion accepted, a pull), and it is placed around what they did (KF D133).
 */
export class ViewTexts {
  private readonly byHash = new Map<string, string>();

  add(text: string): void {
    this.byHash.set(sha256(text), text);
    if (this.byHash.size > TEXTS_KEPT) this.byHash.delete(this.byHash.keys().next().value!);
  }

  /** `ops` in the text as it is now. */
  placed(ops: SourceOp[], live: string): SourceOp[] {
    const made = this.byHash.get(ops[0]?.baseSha256 ?? '');
    if (made === undefined) return ops;
    const mine = ops
      .map((op) => ({ from: op.from, removed: op.expectedOriginal, inserted: op.replacement }))
      .sort((a, b) => a.from - b.from);
    this.add(applyTextChanges(made, mine));
    if (made === live) return ops;
    const now = changesAfter(mine, textChanges(made, live));
    if (!now) {
      const words = 'The words this changes were edited meanwhile. Nothing was changed.';
      throw new OpError('expected_mismatch', words);
    }
    return now.map(({ from, removed, inserted }) =>
      makeOp(live, ops[0]!.relPath, from, from + removed.length, inserted, 'replace'),
    );
  }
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
