/**
 * What is suggested in the text shown in Suggesting mode, and ⌘Z in it (KF D133; no DOM). The
 * file's text and its open suggestions are one text, the redline: what is struck and what is put
 * in between signs of their own. Core's `EditHistory` keeps that text's changes, so ⌘Z takes back
 * the person's own whatever others suggest, accept or change meanwhile, and however a suggestion
 * is drawn (in the text, or over it).
 */
import type { Revision, SourceOp } from '@palimtex/core';
import {
  EditHistory,
  type TextChange,
  applyTextChanges,
  changesAfter,
  isChangingRevision,
  isProposedRevision,
  makeOp,
  placeAfter,
  textChanges,
} from '@palimtex/core/browser';
import type { Node as PMNode } from 'prosemirror-model';
import {
  type ProjectedBlockEntry,
  type ProjectionResult,
  projectLatexToDoc,
  withBlocksOf,
} from './projection.js';
import type { SuggestSyncAction } from './protocol.js';
import {
  type SettledHow,
  type SuggestedEdit,
  extractTrackedRuns,
  hydrateInlineRevisionsIntoDoc,
  isHydratableInlineRevision,
  isSameEdit,
  planSuggestingSync,
  withEditedBlocks,
} from './track-changes.js';

// Unicode keeps these for a program's own use: no text has them.
const STRUCK = '\ufdd0';
const PUT_IN = '\ufdd1';
const END = '\ufdd2';
/** After words struck by one edit, before words another puts in there. */
const ANOTHER = '\ufdd3';

/** `source` with `edits` (in order, none over another) marked in it. */
export function redlineOf(source: string, edits: readonly SuggestedEdit[]): string {
  let out = '';
  let at = 0;
  let struckLast = false;
  for (const { from, to, replacement } of edits) {
    if (struckLast && from === at && from === to) out += ANOTHER;
    out += source.slice(at, from);
    if (to > from) out += STRUCK + source.slice(from, to) + END;
    if (replacement) out += PUT_IN + replacement + END;
    struckLast = to > from && !replacement;
    at = to;
  }
  return out + source.slice(at);
}

const REDLINE = new RegExp(
  `${STRUCK}([^${STRUCK}-${ANOTHER}]*)${END}(?:${PUT_IN}([^${STRUCK}-${ANOTHER}]*)${END})?|${PUT_IN}([^${STRUCK}-${ANOTHER}]*)${END}|${ANOTHER}`,
  'g',
);

/** The text and the edits a redline is of; undefined when it is not one. */
export function readRedline(
  redline: string,
): { source: string; edits: SuggestedEdit[] } | undefined {
  const edits: SuggestedEdit[] = [];
  let source = '';
  let at = 0;
  for (const match of redline.matchAll(REDLINE)) {
    source += redline.slice(at, match.index);
    at = match.index + match[0].length;
    if (match[0] === ANOTHER) continue;
    const from = source.length;
    source += match[1] ?? '';
    edits.push({ from, to: source.length, replacement: match[2] ?? match[3] ?? '' });
  }
  source += redline.slice(at);
  return new RegExp(`[${STRUCK}-${ANOTHER}]`).test(source) ? undefined : { source, edits };
}

/** Whether two edits of one text are made on the same words, or one inside the other's. */
const clash = (a: SuggestedEdit, b: SuggestedEdit): boolean => {
  if (a.from === a.to) return b.from < a.from && a.from < b.to;
  if (b.from === b.to) return a.from < b.from && b.from < a.to;
  return Math.max(a.from, b.from) < Math.min(a.to, b.to);
};

/** Those that can stand together, the first ones first, in the text's order. */
function together(edits: readonly SuggestedEdit[]): SuggestedEdit[] {
  const kept: SuggestedEdit[] = [];
  for (const edit of edits)
    if (!kept.some((other) => clash(edit, other) || isSameEdit(edit, other))) kept.push(edit);
  const isPutIn = ({ from, to }: SuggestedEdit) => Number(from === to);
  return kept.sort((a, b) => a.from - b.from || isPutIn(b) - isPutIn(a));
}

/** What the host has: a file's text and every suggestion. */
export interface HostText {
  relPath: string;
  source: string;
  revisions: readonly Revision[];
  /** Suggestions stored for what was typed in this text. */
  created?: ReadonlySet<string>;
  /** Whether an edit was suggested here beside the text (a citation picked): for ⌘Z too. */
  isOwn?: (op: SourceOp) => boolean;
}

export class SuggestedText {
  private relPath = '';
  private source = '';
  proj: ProjectionResult = projectLatexToDoc('');
  private revisions: readonly Revision[] = [];
  /** The stored suggestions the editable text shows itself; any other is drawn over it. */
  readonly inText = new Set<string>();
  /** Of the others, those that touch one in it: both in the text would become one. */
  private over = new Set<string>();
  /** Stored suggestions not wanted any more: the next sync settles them. */
  private readonly dropped = new Map<string, SettledHow>();
  /** Suggested, not stored yet, and drawn over the text. */
  private drafts: Revision[] = [];
  private draftCount = 0;
  private history = new EditHistory();
  /** The redline as shown. */
  private shown = '';
  /** ⌘Z was pressed since the last sync was planned: what that stores may be gone already. */
  private undoneSince = false;

  private opsOf(rev: Revision): SourceOp[] {
    return rev.sourceOps.filter((op) => op.relPath === this.relPath);
  }

  /** The open suggestions on this file, also those not wanted any more. */
  private stored(): Revision[] {
    return this.revisions.filter((rev) => isChangingRevision(rev) && this.opsOf(rev).length > 0);
  }

  private open(): Revision[] {
    return this.stored().filter((rev) => !this.dropped.has(rev.revisionId));
  }

  private isIn(rev: Revision, edits: readonly SuggestedEdit[]): boolean {
    return this.opsOf(rev).every((op) => edits.some((edit) => isSameEdit(edit, op)));
  }

  /** The suggestions to draw; those `inText` are in the text already. */
  toDraw(): Revision[] {
    return [...this.revisions.filter((rev) => !this.dropped.has(rev.revisionId)), ...this.drafts];
  }

  private editsIn(doc: PMNode): SourceOp[] {
    return extractTrackedRuns(this.source, this.relPath, this.proj, doc).map((run) => run.op);
  }

  private editsOf(revisions: readonly Revision[]): SourceOp[] {
    return revisions
      .flatMap((rev) => this.opsOf(rev))
      .filter((op) => this.source.slice(op.from, op.to) === op.expectedOriginal);
  }

  /** The redline of `doc` with what is drawn over it. */
  private redline(doc: PMNode): string {
    const over = this.open().filter((rev) => !this.inText.has(rev.revisionId));
    const edits = [...this.editsIn(doc), ...this.editsOf([...this.drafts, ...over])];
    return redlineOf(this.source, together(edits));
  }

  /**
   * The text with `edits`: the stored suggestions among them as they are, the rest as drafts.
   * Blocks of `shown` (of the same file text) with the same edits as before stay as they are.
   */
  private draw(edits: readonly SuggestedEdit[], shown?: PMNode): PMNode {
    if (!shown) this.proj = projectLatexToDoc(this.source);
    const isWanted = (edit: SuggestedEdit) => edits.some((other) => isSameEdit(edit, other));
    const before = shown ? this.editsIn(shown) : [];
    const isAsShown = ({ contentFrom, contentTo }: ProjectedBlockEntry) => {
      const isHere = ({ from, to }: SuggestedEdit) => from <= contentTo && contentFrom <= to;
      const there = before.filter(isHere);
      return there.every(isWanted) && there.length === edits.filter(isHere).length;
    };
    const kept = this.open().filter((rev) => this.isIn(rev, edits));
    const keptOps = kept.flatMap((rev) => this.opsOf(rev));
    const drafts = edits
      .filter((edit) => !keptOps.some((op) => isSameEdit(edit, op)))
      .map((edit) => this.draft(edit));
    // One the text would not give back as it is stored stays over it, or the next sync would
    // replace it.
    this.over = new Set();
    for (;;) {
      const { doc: anew, hydratedRevisionIds } = hydrateInlineRevisionsIntoDoc(
        this.source,
        this.relPath,
        this.proj,
        [...drafts, ...kept.filter((rev) => !this.over.has(rev.revisionId))],
      );
      let doc = shown ? withBlocksOf(shown, anew, this.proj, isAsShown) : anew;
      let given = this.editsIn(doc);
      const changed = kept
        .filter((rev) => hydratedRevisionIds.has(rev.revisionId) && !this.isIn(rev, given))
        .at(-1);
      if (changed) {
        this.over.add(changed.revisionId);
        continue;
      }
      // Typed in the text, and more than words: its blocks are drawn as it makes them.
      const typed = [...drafts, ...kept.filter((rev) => this.inText.has(rev.revisionId))];
      for (const rev of typed) {
        const [op] = this.opsOf(rev);
        if (!op || !isProposedRevision(rev) || this.isIn(rev, given)) continue;
        if (isHydratableInlineRevision(rev, this.relPath, this.proj)) continue;
        // Words only taken out are struck.
        if (!op.replacement && op.expectedOriginal.trim()) continue;
        const made = withEditedBlocks(this.source, this.proj, doc, op, rev.revisionId);
        const now = made ? this.editsIn(made) : [];
        if (!made || ![op, ...given].every((edit) => now.some((other) => isSameEdit(edit, other))))
          continue;
        doc = made;
        given = now;
      }
      this.inText.clear();
      for (const rev of kept) if (this.isIn(rev, given)) this.inText.add(rev.revisionId);
      this.drafts = drafts.filter((rev) => !this.isIn(rev, given));
      return doc;
    }
  }

  private draft({ from, to, replacement }: SuggestedEdit): Revision {
    this.draftCount += 1;
    const kind = from === to ? 'insert' : replacement ? 'replace' : 'delete';
    return {
      revisionId: `DRAFT-${this.draftCount}`,
      batchId: '',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [makeOp(this.source, this.relPath, from, to, replacement, kind)],
      assetOps: [],
      status: 'draft',
      explanation: '',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: '',
      updatedAt: '',
    };
  }

  /** An edit in the text `theirs` makes; in words others changed, only what it puts in is left. */
  private moved(edit: SuggestedEdit, theirs: readonly TextChange[]): SuggestedEdit[] {
    const { from, to, replacement } = edit;
    const change = { from, removed: this.source.slice(from, to), inserted: replacement };
    const [after] = changesAfter([change], theirs) ?? [];
    if (after) return [{ from: after.from, to: after.from + after.removed.length, replacement }];
    const at = placeAfter(to, theirs);
    return replacement ? [{ from: at, to: at, replacement }] : [];
  }

  /**
   * What the host has now. `doc` is the text as it is shown, none after another file or mode was.
   * Gives the text drawn anew; undefined when what is shown is right.
   */
  read(now: HostText, doc?: PMNode): PMNode | undefined {
    if (now.relPath !== this.relPath) {
      this.relPath = now.relPath;
      this.history = new EditHistory();
      this.dropped.clear();
      this.revisions = [];
      this.drafts = [];
      this.source = now.source;
      this.shown = now.source;
      doc = undefined;
    }
    if (!doc) this.inText.clear();
    // What was typed here and is not stored, and stored suggestions the text was changed from.
    const inDoc = doc ? together([...this.editsIn(doc), ...this.editsOf(this.drafts)]) : [];
    const known = this.open();
    const isKnown = (edit: SuggestedEdit) =>
      known.some((rev) => this.opsOf(rev).some((op) => isSameEdit(edit, op)));
    const unstored = inDoc.filter((edit) => !isKnown(edit));
    for (const rev of known)
      if (this.inText.has(rev.revisionId) && !this.isIn(rev, inDoc))
        this.dropped.set(rev.revisionId, 'edited');

    const theirs = textChanges(this.source, now.source);
    const isNewText = theirs.length > 0;
    const before = new Set(this.revisions.map((rev) => rev.revisionId));
    const inNewText = (edits: SuggestedEdit[]) =>
      isNewText ? edits.flatMap((edit) => this.moved(edit, theirs)) : edits;
    const mine = inNewText(unstored);
    const typed = inNewText(inDoc);
    this.source = now.source;
    this.revisions = now.revisions;
    const stored = this.stored();
    const isStored = (id: string) => stored.some((rev) => rev.revisionId === id);
    for (const id of [...this.dropped.keys()]) if (!isStored(id)) this.dropped.delete(id);
    for (const id of [...this.inText]) if (!isStored(id)) this.inText.delete(id);
    // Typed on, or taken out, while it was being stored.
    for (const rev of stored)
      if (now.created?.has(rev.revisionId) && !this.isIn(rev, typed))
        this.dropped.set(rev.revisionId, this.undoneSince ? 'undone' : 'edited');

    const edits = together([...mine, ...this.editsOf(this.open())]);
    const same = isNewText ? undefined : doc;
    const drawn = this.shows(edits, same) ? undefined : this.draw(edits, same);
    const redline = this.redline(drawn ?? doc!);
    // Others' first: what was suggested here beside the text is the newest change.
    const own = this.editsOf(
      this.open().filter(
        (rev) =>
          !before.has(rev.revisionId) &&
          now.isOwn !== undefined &&
          this.opsOf(rev).every((op) => now.isOwn!(op)),
      ),
    );
    if (own.length > 0) {
      const all = readRedline(redline)!.edits;
      const others = all.filter((edit) => !own.some((op) => isSameEdit(op, edit)));
      this.follow(redlineOf(this.source, others));
      this.history = this.history.record(textChanges(this.shown, redline), {
        typing: false,
        at: Date.now(),
      });
      this.shown = redline;
    } else this.follow(redline);
    return drawn;
  }

  /** Whether `doc` shows `edits` already, as they would be drawn. */
  private shows(edits: readonly SuggestedEdit[], doc: PMNode | undefined): boolean {
    if (!doc) return false;
    const inDoc = this.editsIn(doc);
    const isWanted = (edit: SuggestedEdit) => edits.some((other) => isSameEdit(edit, other));
    if (!inDoc.every(isWanted)) return false;
    for (const rev of this.open()) if (this.isIn(rev, inDoc)) this.inText.add(rev.revisionId);
    this.drafts = this.drafts.filter(
      (rev) => !this.open().some((stored) => this.isIn(stored, this.opsOf(rev))),
    );
    // One that came in belongs in the text, unless it cannot stand beside those there.
    const taken = inDoc.map(({ from, to }) => ({ from, to }));
    return !this.open().some(
      (rev) =>
        !this.inText.has(rev.revisionId) &&
        !this.over.has(rev.revisionId) &&
        isHydratableInlineRevision(rev, this.relPath, this.proj, taken),
    );
  }

  private follow(redline: string): void {
    const changes = textChanges(this.shown, redline);
    if (changes.length > 0) this.history = this.history.follow(changes);
    this.shown = redline;
  }

  /** The person changed the text. */
  edited(doc: PMNode, how: { typing: boolean; at: number }): void {
    const now = this.redline(doc);
    const changes = textChanges(this.shown, now);
    // What a key does is one change, also when it strikes a word and begins another.
    this.history = this.history.record(how.typing ? asOne(this.shown, changes) : changes, how);
    this.shown = now;
  }

  /** ⌘Z or ⌘Y in `shown`: the text with the person's newest change taken back, or brought back. */
  changeBack(step: 'undo' | 'redo', shown: PMNode): PMNode | undefined {
    for (let done = this.history[step](); done; done = this.history[step]()) {
      const redline = applyTextChanges(this.shown, done.changes);
      const to = readRedline(redline);
      if (to?.source !== this.source) {
        // Accepted, it is the file's text now: ⌘Z in Suggesting never changes that.
        this.history = this.history.forget(step);
        continue;
      }
      const from = readRedline(this.shown)!.edits;
      for (const rev of this.stored()) {
        if (this.isIn(rev, to.edits)) this.dropped.delete(rev.revisionId);
        else if (this.isIn(rev, from))
          this.dropped.set(rev.revisionId, step === 'undo' ? 'undone' : 'edited');
      }
      this.undoneSince = step === 'undo';
      this.history = done.history;
      this.shown = redline;
      const doc = this.draw(to.edits, shown);
      this.follow(this.redline(doc));
      return doc;
    }
    return undefined;
  }

  /** What the host is to store for the text as it is now. */
  plan(doc: PMNode): SuggestSyncAction[] {
    this.undoneSince = false;
    return planSuggestingSync(
      this.source,
      this.relPath,
      this.proj,
      doc,
      this.stored(),
      this.inText,
      undefined,
      { suggested: this.drafts.flatMap((rev) => this.opsOf(rev)), dropped: this.dropped },
    ).syncOps;
  }
}

/** `changes` of `text` as one stretch, from the first to the last. */
function asOne(text: string, changes: readonly TextChange[]): TextChange[] {
  const [first, last] = [changes[0], changes.at(-1)];
  if (!first || !last) return [];
  const to = last.from + last.removed.length;
  const inside = changes.map((change) => ({ ...change, from: change.from - first.from }));
  const removed = text.slice(first.from, to);
  return [{ from: first.from, removed, inserted: applyTextChanges(removed, inside) }];
}
