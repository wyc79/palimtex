import {
  OpError,
  type RevisionDiskCheckOptions,
  type SourceOp,
  applyOps,
  checkRevisionsAgainstDisk,
  comparableLetters,
  historyReader,
  makeOp,
  offsetToLineCol,
  opsAfter,
  sha256,
  stateAsFilesAre,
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

/** Words a view shows: `from` to `to` in the text of a file as it had it, told by its hash. */
export interface ShownWords {
  relPath: string;
  from: number;
  to: number;
  baseSha256?: string;
}

/**
 * The texts a view had lately. An edit says which one it was made on; others may have changed the
 * file since (a suggestion accepted, a pull), and it is placed around what they did (KF D133).
 */
export class ViewTexts {
  private readonly byHash = new Map<string, string>();
  /** The other files it shows a table of, as it was last sent them. */
  private others: readonly string[] = [];

  add(text: string): void {
    const hash = sha256(text);
    this.byHash.delete(hash); // The newest again, not the next to go.
    this.byHash.set(hash, text);
    if (this.byHash.size > TEXTS_KEPT) this.byHash.delete(this.byHash.keys().next().value!);
  }

  showsAlso(texts: readonly string[]): void {
    this.others = texts;
  }

  /** `ops` in the text as it is now; undefined when the words they change were edited meanwhile. */
  placed(ops: SourceOp[], live: string): SourceOp[] | undefined {
    const made = this.byHash.get(ops[0]?.baseSha256 ?? '') ?? live;
    return opsAfter(ops, made, live);
  }

  /** `words` in the text of their file as it is now; undefined when they were edited meanwhile. */
  wordsIn({ relPath, from, to, baseSha256 = '' }: ShownWords, live: string) {
    const made =
      this.byHash.get(baseSha256) ??
      this.others.find((text) => sha256(text) === baseSha256) ??
      live;
    if (to > made.length) return undefined;
    // An editor may read the accented letters of a file that is not UTF-8, and core does not.
    const letters = comparableLetters(live, made);
    const shown = letters(made);
    const kept = makeOp(shown, relPath, from, to, shown.slice(from, to), 'replace');
    const [now] = opsAfter([kept], shown, letters(live)) ?? [];
    return now && { relPath, from: now.from, to: now.to };
  }

  /** The view has made `ops`: its next edits are on what they leave. */
  edited(ops: SourceOp[]): void {
    const made = this.byHash.get(ops[0]?.baseSha256 ?? '');
    if (made !== undefined) this.add(applyOps(made, ops));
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
  const { conflicted } = checkRevisionsAgainstDisk(projectRoot, editorCheck(relPath, nextText));
  return { conflictingRevisionIds: conflicted.map((item) => item.revisionId) };
}

const editorCheck = (relPath: string, nextText: string): RevisionDiskCheckOptions => ({
  relPaths: [relPath],
  unsavedTexts: { [relPath]: nextText },
  actor: { kind: 'system', name: 'vscode-extension' },
});

/** The same with nothing recorded: a look at the files brought the text (KF D130). */
export function conflictingWith(
  projectRoot: string,
  relPath: string,
  nextText: string,
): { conflictingRevisionIds: string[] } {
  try {
    const log = historyReader(projectRoot).now();
    const { result } = stateAsFilesAre(projectRoot, log, editorCheck(relPath, nextText));
    return { conflictingRevisionIds: result.conflicted.map((item) => item.revisionId) };
  } catch {
    return { conflictingRevisionIds: [] }; // It cannot be read now: the view says no more.
  }
}
