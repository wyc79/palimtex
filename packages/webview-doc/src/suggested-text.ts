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
  type Writer,
  applyTextChanges,
  changesAfter,
  editsAfter,
  isChangingRevision,
  isProposedRevision,
  isSameWriter,
  madeFrom,
  makeOp,
  opsAfter,
  placeAfter,
  rebaseOp,
  recordWriters,
  sha256Pure,
  textChanges,
  typedChange,
  validateOp,
  writersOf,
  writtenEdits,
} from '@palimtex/core/browser';
import type { Node as PMNode } from 'prosemirror-model';
import {
  type ProjectedBlockEntry,
  type ProjectionResult,
  liveBlocks,
  projectLatexToDoc,
  sameWords,
  withBlocksOf,
} from './projection.js';
import type { SuggestSyncAction } from './protocol.js';
import {
  type ExtractedTrackedRun,
  type SettledHow,
  type SuggestedEdit,
  apartFrom,
  awayFrom,
  endingFormats,
  extractTrackedRuns,
  hydrateInlineRevisionsIntoDoc,
  isBeside,
  isHydratableInlineRevision,
  isInCommand,
  isNextTo,
  isSameEdit,
  leavesHalf,
  movedAsOne,
  planSuggestingSync,
  untouchedOn,
  withEditedBlocks,
  withPairs,
  withoutFormats,
  withoutSuggestions,
} from './track-changes.js';
import type { WrittenRun } from './who-wrote.js';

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

const PARAGRAPH_ENDS = /\n[ \t]*\r?\n/;
const WORDS = /[\p{L}\p{N}]+/gu;

/** Whether two edits of one text are made on the same words, or one inside the other's. */
const clash = (a: SuggestedEdit, b: SuggestedEdit): boolean => {
  if (a.from === a.to) return b.from < a.from && a.from < b.to;
  if (b.from === b.to) return a.from < b.from && b.from < a.to;
  return Math.max(a.from, b.from) < Math.min(a.to, b.to);
};

const keyOf = ({ from, to, replacement }: SuggestedEdit): string => `${from} ${to} ${replacement}`;

/** Whether the words `struck` takes out are those `put` puts in elsewhere. */
function isMovedTo(struck: SourceOp, put: SourceOp): boolean {
  const words = (latex: string) => withoutFormats(latex).replace(/\\item\b|\s+/g, '');
  return put.replacement !== '' && words(put.replacement) === words(struck.expectedOriginal);
}

/** Whether the words an edit adds to the paper's are still among `words`: more than by chance. */
function hasWordsOf(words: string, { expectedOriginal, replacement }: SourceOp): boolean {
  const all = new Set(words.match(WORDS));
  const added = textChanges(expectedOriginal, replacement).flatMap(
    ({ inserted }) => inserted.match(WORDS) ?? [],
  );
  const left = added.filter((word) => all.has(word)).length;
  return left > 0 && (left === added.length || (left > 1 && left * 3 >= added.length));
}

/** The text from `from` to `to` with `edits` made in it; undefined when one is over another. */
function redoneIn(
  source: string,
  from: number,
  to: number,
  edits: readonly SuggestedEdit[],
): string | undefined {
  let text = '';
  let at = from;
  for (const op of [...edits].sort((a, b) => a.from - b.from || a.to - b.to)) {
    if (op.from < at) return undefined;
    text += source.slice(at, op.from) + op.replacement;
    at = op.to;
  }
  return text + source.slice(at, to);
}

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
  /** Suggestions stored for what was typed in this text, and which of those sent were not. */
  created?: ReadonlySet<string>;
  refused?: readonly number[];
  /** Whether an edit was suggested here beside the text (a citation picked): for ⌘Z too. */
  isOwn?: (op: SourceOp) => boolean;
}

/** A change read from the page, and the edits it is, as they are suggested. */
interface ReadRun {
  run: ExtractedTrackedRun;
  ops: readonly SourceOp[];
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
  /** Suggestions this view had stored: only these does ⌘Z take back (KF D133). */
  private readonly own = new Set<string>();
  /** What each action of the sync under way suggests, one by one, in the text shown. */
  private sent: (readonly SourceOp[])[][] = [];
  /** The words of suggestions with a picture of their own, which goes when they are taken back. */
  private readonly withPicture = new Set<string>();
  /** The newest change could not be read as suggestions: it is on the page alone. */
  private unread = false;
  /** Something typed is not stored: it leaves half of a pair without the other (KF D144). */
  isHeld = false;
  /** Who types here: what is suggested and not stored yet is theirs (KF D132). */
  me: Writer = { kind: 'human', name: '' };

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

  /** Of two on the same words, the person's own is the one that counts. */
  private openOwnFirst(): Revision[] {
    const isOwn = (rev: Revision) => Number(this.own.has(rev.revisionId));
    return this.open().sort((a, b) => isOwn(b) - isOwn(a));
  }

  private isIn(rev: Revision, edits: readonly SuggestedEdit[]): boolean {
    return this.opsOf(rev).every((op) => edits.some((edit) => isSameEdit(edit, op)));
  }

  /** The suggestions to draw; those `inText` are in the text already. */
  toDraw(): Revision[] {
    return [...this.revisions.filter((rev) => !this.dropped.has(rev.revisionId)), ...this.drafts];
  }

  /** Those the words of the text are: one drawn over it has none there, whatever is typed at it. */
  marked(): Revision[] {
    return this.toDraw().filter((rev) => this.inText.has(rev.revisionId));
  }

  /** The stored suggestions the text shows, or was made from. */
  private goneInto(): Revision[] {
    return this.stored().filter(
      ({ revisionId }) => this.inText.has(revisionId) || this.dropped.has(revisionId),
    );
  }

  /** The suggestions that stored ones took the place of. */
  private earlierThan(revisions: readonly Revision[]): Revision[] {
    const ids = revisions.map((rev) => rev.revisionId);
    return madeFrom(this.revisions, ids);
  }

  /** Whose the words of each change in `doc` are (KF D132), as storing them would record it. */
  written(doc: PMNode): WrittenRun[] {
    const inFile = (revisions: readonly Revision[]) =>
      revisions
        .flatMap((rev) => writtenEdits(rev))
        .filter((edit) => edit.op.relPath === this.relPath);
    const old = this.goneInto();
    const runs = this.runsIn(doc);
    const edits = editsAfter(
      inFile(old),
      runs.flatMap(({ ops }) => ops),
      this.me,
      inFile(this.earlierThan(old)),
    );
    let next = 0;
    return runs.map(({ run, ops }) => ({ run, edits: edits.slice(next, (next += ops.length)) }));
  }

  /**
   * Edits as the page gives them, by those suggested that say the same in other LaTeX (which side
   * of a brace a word stands on, a word cut or whole, two edits of a block as one): the page is of
   * the suggested ones.
   */
  private readonly suggestedAs = new Map<string, readonly SourceOp[]>();

  private readonly asSuggested = (op: SourceOp): readonly SourceOp[] =>
    this.suggestedAs.get(keyOf(op)) ?? [op];

  /** Changes of whole blocks, by those they are apart from the suggestions there. */
  private readonly apart = new Map<string, readonly SourceOp[] | undefined>();

  /** The changes on the page and the edits each is, with the suggestions in it told apart. */
  private runsIn(doc: PMNode): ReadRun[] {
    const runs = extractTrackedRuns(this.source, this.relPath, this.proj, doc).map(
      (run): ReadRun => ({ run, ops: this.asSuggested(run.op) }),
    );
    // Those with no words between them are read together: a list cut in two is one change.
    let group: ReadRun[] = [];
    const read = () => {
      const ops = group.map(({ run }) => run.op);
      const key = ops.map(keyOf).join('\n');
      if (ops.length > 0 && !this.apart.has(key)) {
        const alone = runs.filter((one) => !group.includes(one)).map(({ run }) => run.op);
        this.apart.set(key, this.tellApart(doc, ops, alone));
      }
      const all = this.apart.get(key);
      if (all) group.forEach((one, i) => (one.ops = i === 0 ? all : []));
      group = [];
    };
    for (const one of runs) {
      if (!one.run.isOfBlocks || this.suggestedAs.has(keyOf(one.run.op))) continue;
      const last = group.at(-1)?.run.op;
      if (last && !isNextTo(this.source, last, one.run.op)) read();
      group.push(one);
    }
    read();
    for (const one of runs) one.ops = one.ops.flatMap(this.asSuggested);
    this.joinWithGone(runs);
    for (const one of runs) one.ops = one.ops.flatMap(this.asSuggested);
    return runs;
  }

  /**
   * A change with the words of a paragraph someone else suggested beside it: the two were joined.
   * It goes on in that suggestion, over the paragraph's end between them, so its words stay theirs
   * (KF D143), with what else was changed there. By where that was suggested first, or the change
   * would be read in another way once it is stored, and ⌘Z lose its step.
   */
  private joinWithGone(runs: readonly ReadRun[]): void {
    for (const own of this.goneFrom(runs.flatMap(({ ops }) => ops))) {
      const ops = runs.flatMap((run) => run.ops);
      const isBeside = (op: SourceOp) => {
        const [first, second] = op.from < own.from ? [op, own] : [own, op];
        return (
          this.source.slice(first.to, Math.max(first.to, second.from)).split(PARAGRAPH_ENDS)
            .length === 2
        );
      };
      const joined = ops.find((op) => isBeside(op) && hasWordsOf(op.replacement, own));
      if (!joined) continue;
      let [from, to] = [Math.min(own.from, joined.from), Math.max(own.to, joined.to)];
      const within = ops.filter((op) => from <= op.to && op.from <= to);
      from = Math.min(from, ...within.map((op) => op.from));
      to = Math.max(to, ...within.map((op) => op.to));
      const all = redoneIn(this.source, from, to, within);
      if (all === undefined) continue;
      const both = makeOp(this.source, this.relPath, from, to, all, 'replace');
      for (const run of runs)
        run.ops = run.ops.flatMap((op) =>
          op === joined ? [both] : within.includes(op) ? [] : [op],
        );
    }
  }

  /** Paragraphs others suggested that no change on the page is, also before they were stored anew. */
  private goneFrom(ops: readonly SourceOp[]): SourceOp[] {
    const old = this.stored();
    if (old.every((rev) => this.isIn(rev, ops))) return [];
    return [...old, ...this.earlierThan(old)]
      .flatMap((rev) => writtenEdits(rev))
      .filter(
        ({ op, put }) =>
          op.relPath === this.relPath &&
          PARAGRAPH_ENDS.test(op.replacement) &&
          put.some(({ by, takenOutBy }) => !takenOutBy && !isSameWriter(by, this.me)) &&
          !ops.some((other) => isSameEdit(other, op)),
      )
      .map(({ op }) => op);
  }

  private editsIn(doc: PMNode): SourceOp[] {
    return this.runsIn(doc).flatMap(({ ops }) => ops);
  }

  /**
   * A change of whole blocks has every suggestion there in it. One whose words nobody touched stays
   * as it is, whose it is (KF D143): the change is read from the page without it, and each side of
   * it by itself. Undefined when there is none. `alone`: the other changes, each by itself already.
   */
  private tellApart(
    doc: PMNode,
    ops: readonly SourceOp[],
    alone: readonly SourceOp[],
  ): readonly SourceOp[] | undefined {
    const isStored = (op: SourceOp) =>
      this.stored().some((rev) => this.opsOf(rev).some((one) => isSameEdit(one, op)));
    if (ops.every(isStored)) return undefined;
    const isThere = this.isInBlocksOf({ from: ops[0]!.from, to: ops.at(-1)!.to });
    const there = this.open()
      .map((rev) => ({ ...rev, sourceOps: this.opsOf(rev).filter(isThere) }))
      .filter((rev) => rev.sourceOps.length > 0);
    const inText = there.filter((rev) => this.inText.has(rev.revisionId));
    const asDrawn = untouchedOn(this.proj, this.relPath, doc, inText);
    let untouched = there
      .map((here) => ({ here, isOver: !inText.includes(here) }))
      .filter(({ here, isOver }) => isOver || asDrawn.has(here.revisionId));
    while (untouched.length > 0) {
      const opsOf = (some: typeof untouched) => some.flatMap(({ here }) => here.sourceOps);
      const inIt = untouched.filter(({ isOver }) => !isOver);
      const without = withoutSuggestions(doc, new Set(inIt.map(({ here }) => here.revisionId)));
      const others = opsOf(untouched);
      const read = extractTrackedRuns(this.source, this.relPath, this.proj, without);
      const opsIn = (ofBlocks: boolean) =>
        read.filter((run) => (run.isOfBlocks ?? false) === ofBlocks).map((run) => run.op);
      const rest = [...opsIn(false), ...movedAsOne(this.source, opsIn(true))]
        .sort((a, b) => a.from - b.from || a.to - b.to)
        .filter(isThere)
        .map((one) => awayFrom(this.source, one, others));
      const isAlone = (one: SourceOp) => !others.some((other) => isBeside(one, other));
      const each = rest.map((one) =>
        isAlone(one) ? { sides: [one], touched: [] } : apartFrom(this.source, [one], others),
      );
      const { sides, touched: changed } = each.some((one) => one.touched.length > 0)
        ? apartFrom(this.source, rest, others)
        : { sides: each.flatMap((one) => one.sides), touched: [] };
      // What is put around some words (a list, a heading) is one change with them.
      const halves = sides.filter((one) => leavesHalf(this.source, [one]));
      const [start = Infinity, end = 0] = [halves[0]?.from, halves.at(-1)?.to];
      const touched = untouched.filter(({ here }) =>
        here.sourceOps.some((one) => changed.includes(one) || (start <= one.from && one.to <= end)),
      );
      if (touched.length > 0) {
        untouched = untouched.filter((one) => !touched.includes(one));
        continue;
      }
      const all = [...sides, ...opsOf(inIt)]
        .filter((one) => !alone.some((other) => isSameEdit(one, other)))
        .sort((a, b) => a.from - b.from || a.to - b.to);
      return this.sayTheSame(ops, all) ? all : undefined;
    }
    return undefined;
  }

  /** Whether an edit is in one of the file's blocks that another is in. */
  private isInBlocksOf(op: Pick<SuggestedEdit, 'from' | 'to'>): (other: SourceOp) => boolean {
    const [first, last] = this.blocksOf(op);
    return (other) => {
      const [from, to] = this.blocksOf(other);
      return from <= last && first <= to;
    };
  }

  /** The edits of `doc`, drawn for `wanted`: each of those the page gives in other LaTeX as it is. */
  private editsOfDrawn(doc: PMNode, wanted: readonly SourceOp[]): SourceOp[] {
    const given = this.editsIn(doc);
    const without = (some: readonly SourceOp[], others: readonly SourceOp[]) =>
      some.filter((op) => !others.some((other) => isSameEdit(op, other)));
    const missing = without(wanted, given);
    for (const op of missing.length > 0 ? without(given, wanted) : []) {
      const those = missing.filter(this.isInBlocksOf(op));
      if (those.length > 0 && this.sayTheSame([op], those)) this.suggestedAs.set(keyOf(op), those);
    }
    return given.flatMap(this.asSuggested);
  }

  /** Whether some edits leave the same words and formats in the blocks they are in as others. */
  private sayTheSame(some: readonly SourceOp[], others: readonly SourceOp[]): boolean {
    const all = [...some, ...others];
    const from = Math.min(...all.map((op) => op.from));
    const to = Math.max(...all.map((op) => op.to));
    const [first, last] = this.blocksOf({ from, to }).map((i) => this.proj.entries[i]);
    if (!first || !last) return false;
    const [start, end] = [Math.min(from, first.contentFrom), Math.max(to, last.contentTo)];
    const [one, other] = [some, others].map((ops) => redoneIn(this.source, start, end, ops));
    return one !== undefined && other !== undefined && sameWords(one, other);
  }

  private editsOf(revisions: readonly Revision[]): SourceOp[] {
    return revisions
      .flatMap((rev) => this.opsOf(rev))
      .filter((op) => this.source.slice(op.from, op.to) === op.expectedOriginal);
  }

  /**
   * The edits of `doc` and those drawn over it, the ones that count first: a figure's card is
   * changed whole, also over what another suggests in its caption.
   */
  private withBeside(doc: PMNode, beside: readonly Revision[]): SourceOp[] {
    const cards = beside.filter((rev) => this.isOwnCard(rev));
    const others = beside.filter((rev) => !cards.includes(rev));
    return [...this.editsOf(cards), ...this.editsIn(doc), ...this.editsOf(others)];
  }

  private isOwnCard(rev: Revision): boolean {
    const isMine = this.own.has(rev.revisionId) || this.drafts.includes(rev);
    return isMine && this.opsOf(rev).some((op) => this.isOfCard(op));
  }

  /** The redline of `doc` with what is drawn over it. */
  private redline(doc: PMNode): string {
    const over = this.openOwnFirst().filter((rev) => !this.inText.has(rev.revisionId));
    return redlineOf(this.source, together(this.withBeside(doc, [...this.drafts, ...over])));
  }

  /** The first and the last of the file's blocks an edit is in, or right after. */
  private blocksOf({ from, to }: Pick<SuggestedEdit, 'from' | 'to'>): [number, number] {
    const { entries } = this.proj;
    const at = (place: number) => {
      let [low, high] = [0, entries.length];
      while (low < high) {
        const middle = (low + high) >> 1;
        if (entries[middle]!.contentFrom <= place) low = middle + 1;
        else high = middle;
      }
      return Math.max(0, low - 1);
    };
    const first = at(from);
    // A caption is a block of its own, inside its figure.
    return [entries[first]?.command ? first - 1 : first, at(to)];
  }

  /**
   * The file's blocks that `edits` make others than they are in `shown`, and with each what the
   * page has together with it: the block before it (what is put in between them is drawn with that
   * one), all blocks one edit goes over, and one whose words are in the block before it (two
   * paragraphs joined, also when the same words are cut in two again).
   */
  private changedBlocks(
    shown: PMNode,
    edits: readonly SuggestedEdit[],
  ): ReadonlySet<ProjectedBlockEntry> {
    const { entries } = this.proj;
    const before = this.editsIn(shown);
    const changed = new Set<number>();
    const mark = (first: number, last: number) => {
      for (let i = Math.max(0, first); i <= last; i++) changed.add(i);
    };
    for (const [some, others] of [
      [before, edits],
      [edits, before],
    ] as const) {
      const same = new Set(others.map(keyOf));
      for (const edit of some) {
        if (same.has(keyOf(edit))) continue;
        const [first, last] = this.blocksOf(edit);
        mark(first - 1, last);
      }
    }
    const over = [...before, ...edits]
      .map((edit): [number, number] => {
        const [first, last] = this.blocksOf(edit);
        // Paragraphs it puts in before its block are drawn with the one before.
        const isBefore = edit.from === entries[first]?.contentFrom;
        return [isBefore && edit.replacement.includes('\n\n') ? first - 1 : first, last];
      })
      .filter(([first, last]) => first < last);
    const there = new Set(liveBlocks(this.proj, shown).map(({ entry }) => entry));
    entries.forEach((entry, i) => {
      if (i > 0 && !there.has(entry)) over.push([i - 1, i]);
    });
    for (let size = -1; size !== changed.size;) {
      size = changed.size;
      for (const [first, last] of over) {
        let i = Math.max(0, first);
        while (i <= last && !changed.has(i)) i += 1;
        if (i <= last) mark(first, last);
      }
    }
    return new Set([...changed].flatMap((i) => entries[i] ?? []));
  }

  /**
   * The text with `edits`: the stored suggestions among them as they are, the rest as drafts.
   * Blocks of `shown` (of the same file text) with the same edits as before stay as they are.
   */
  private draw(edits: readonly SuggestedEdit[], shown?: PMNode): PMNode {
    if (!shown) {
      this.proj = projectLatexToDoc(this.source);
      this.suggestedAs.clear();
      this.apart.clear();
    }
    const anewOnly = shown ? this.changedBlocks(shown, edits) : new Set();
    const kept = this.open().filter((rev) => this.isIn(rev, edits));
    // One of the changes of a suggestion whose others are not among them is no draft: it is that
    // suggestion's, which is drawn over the text (KF D143).
    const openOps = this.open().flatMap((rev) => this.opsOf(rev));
    const drafts = edits
      .filter((edit) => !openOps.some((op) => isSameEdit(edit, op)))
      .map((edit) => this.draft(edit));
    // One the text would not give back as it is stored stays over it, or the next sync would
    // replace it.
    this.over = new Set();
    /** What was put in of words moved, whose other half is only struck. */
    const apart = new Set<string>();
    for (;;) {
      const { doc: anew, hydratedRevisionIds } = hydrateInlineRevisionsIntoDoc(
        this.source,
        this.relPath,
        this.proj,
        [...drafts, ...kept].filter((rev) => !this.over.has(rev.revisionId)),
      );
      let doc = shown
        ? withBlocksOf(shown, anew, this.proj, (entry) => !anewOnly.has(entry))
        : anew;
      const inIt = [...kept, ...drafts].filter((rev) => hydratedRevisionIds.has(rev.revisionId));
      let given = this.editsOfDrawn(
        doc,
        inIt.flatMap((rev) => this.opsOf(rev)),
      );
      // What is only typed yet stays in the text rather than what is stored.
      const isChanged = (rev: Revision) =>
        hydratedRevisionIds.has(rev.revisionId) && !this.isIn(rev, given);
      const changed = kept.filter(isChanged).at(-1) ?? drafts.filter(isChanged).at(-1);
      if (changed) {
        this.over.add(changed.revisionId);
        continue;
      }
      // Typed in the text, and not to be read back from its words: drawn as the blocks it makes.
      const isTyped = ({ revisionId }: Revision) =>
        this.inText.has(revisionId) || this.own.has(revisionId);
      const typed = [...drafts, ...kept.filter(isTyped)].filter(
        (rev) =>
          isProposedRevision(rev) &&
          this.opsOf(rev).length > 0 &&
          !apart.has(rev.revisionId) &&
          !this.opsOf(rev).some((op) => this.isOfCard(op)),
      );
      const isStruck = ({ replacement, expectedOriginal }: SourceOp) =>
        !replacement && expectedOriginal.trim() !== '';
      // Moved (an item taken out of its list, a paragraph joined to a heading): words struck in one
      // place and put in in another. Struck words are drawn over the text, and so is the other half
      // then: in the text alone it would be there twice, and be stored so.
      const halves = typed.flatMap((rev) => {
        const [op] = this.opsOf(rev);
        if (!isStruck(op!) || this.isIn(rev, given)) return [];
        return typed.filter((other) => isMovedTo(op!, this.opsOf(other)[0]!));
      });
      if (halves.length > 0) {
        for (const { revisionId } of halves) apart.add(revisionId);
        for (const id of apart) this.over.add(id);
        continue;
      }
      for (const rev of typed) {
        const [op] = this.opsOf(rev);
        // Words only taken out are struck.
        if (this.isIn(rev, given) || isStruck(op!)) continue;
        const made = withEditedBlocks(this.source, this.proj, doc, op!, rev.revisionId);
        const now = made ? this.editsOfDrawn(made, [op!, ...given]) : [];
        if (!made || ![op!, ...given].every((edit) => now.some((other) => isSameEdit(edit, other))))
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
    const op = makeOp(this.source, this.relPath, from, to, replacement, kind);
    const before = this.goneInto().filter((rev) =>
      this.opsOf(rev).some((other) => other.from <= to && from <= other.to),
    );
    const earlier = this.earlierThan(before);
    const edits = editsAfter(
      before.flatMap((rev) => writtenEdits(rev)),
      [op],
      this.me,
      earlier.flatMap((rev) => writtenEdits(rev)),
    );
    return {
      revisionId: `DRAFT-${this.draftCount}`,
      batchId: '',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [op],
      writtenBy: recordWriters(edits, [
        ...[...before, ...earlier].flatMap((rev) => writersOf(rev)),
        this.me,
      ]),
      assetOps: [],
      status: 'draft',
      explanation: '',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: '',
      updatedAt: '',
    };
  }

  /**
   * The suggestions as the host has them, where they are in its text. Its places can be those of
   * the file after the text it sends with them (a suggestion was just accepted), and one core could
   * not follow (`conflicting`) keeps its old ones: then it is where it was in the text shown, and
   * goes on from there. One that is nowhere in the text is left out until it is.
   */
  private placed(now: HostText, theirs: readonly TextChange[]): Revision[] {
    const inFile = (rev: Revision) => rev.sourceOps.filter((op) => op.relPath === now.relPath);
    const isIn = (text: string, ops: readonly SourceOp[]) =>
      ops.every((op) => validateOp(text, op).ok);
    // Where those shown go: all in the one text first, which is read once then.
    const shown = new Map<string, SourceOp[]>();
    for (const rev of this.revisions) {
      const ops = now.created?.has(rev.revisionId) ? [] : inFile(rev);
      if (isChangingRevision(rev) && ops.length > 0 && isIn(this.source, ops))
        shown.set(rev.revisionId, ops);
    }
    const carried = (ops: readonly SourceOp[]): SourceOp[] | undefined => {
      if (theirs.length === 0) return [...ops];
      const moved = ops.map((op) => {
        const change = { from: op.from, removed: op.expectedOriginal, inserted: op.replacement };
        const [after] = changesAfter([change], theirs) ?? [];
        const to = after && after.from + after.removed.length;
        return after && makeOp(now.source, op.relPath, after.from, to!, op.replacement, op.kind);
      });
      return moved.every((op) => op !== undefined) ? moved : undefined;
    };
    const hash = theirs.length > 0 ? sha256Pure(now.source) : '';
    return now.revisions.flatMap((rev) => {
      const ops = inFile(rev);
      if (!isChangingRevision(rev) || ops.length === 0) return [rev];
      const isSame = (op: SourceOp, i: number) =>
        op.expectedOriginal === ops[i]!.expectedOriginal && op.replacement === ops[i]!.replacement;
      const sent = now.created?.has(rev.revisionId) ? this.takeSent(ops) : undefined;
      const was = shown.get(rev.revisionId);
      const isOfNow = hash !== '' && ops.every((op) => op.baseSha256 === hash);
      const known =
        sent ??
        (!isOfNow && was?.length === ops.length && was.every(isSame) ? carried(was) : undefined);
      const here =
        known ?? (isIn(now.source, ops) ? ops : ops.map((op) => rebaseOp(now.source, op).op));
      if (!here.every((op) => op !== undefined)) return rev.status === 'conflicting' ? [rev] : [];
      const places = [...here];
      const sourceOps = rev.sourceOps.map((op) =>
        op.relPath === now.relPath ? places.shift()! : op,
      );
      return [{ ...rev, sourceOps }];
    });
  }

  /** What was sent to be stored as `ops`, in the text the host has now. */
  private takeSent(ops: readonly SourceOp[]): readonly SourceOp[] | undefined {
    for (const suggested of this.sent) {
      const i = suggested.findIndex(
        (sent) =>
          sent.length === ops.length &&
          sent.every(
            ({ expectedOriginal, replacement }, k) =>
              expectedOriginal === ops[k]!.expectedOriginal && replacement === ops[k]!.replacement,
          ),
      );
      if (i >= 0) return suggested.splice(i, 1)[0];
    }
    return undefined;
  }

  /**
   * An edit in the text `next` that `theirs` makes; in words or formats others changed, only what
   * it puts in is left (`renewed`: a change of its own then, for ⌘Z too), without the half of a
   * format whose other half was theirs to change.
   */
  private moved(
    edit: SuggestedEdit,
    theirs: readonly TextChange[],
    next: string,
    renewed: SuggestedEdit[],
    isPart = false,
  ): SuggestedEdit[] {
    const { from, to, replacement } = edit;
    const change = { from, removed: this.source.slice(from, to), inserted: replacement };
    const [after] = changesAfter([change], theirs) ?? [];
    const end = after && after.from + after.removed.length;
    const at = end ?? placeAfter(to, theirs);
    // The ends of formats alone, of words that are not there any more.
    if (isPart && !withoutFormats(change.removed + replacement)) return [];
    // One that left half of a pair before is on the page alone, and stays as it was typed.
    const isHeld = !isPart && leavesHalf(this.source, [edit]);
    if (after || (isHeld && replacement)) {
      const put = isHeld ? replacement : endingFormats(next, after!.from, replacement);
      const kept = { from: after?.from ?? at, to: at, replacement: put };
      if (isHeld || !leavesHalf(next, [kept])) {
        if (put !== replacement) renewed.push(kept);
        return [kept];
      }
    }
    // Each place that differs by itself: what is between them was there before.
    const places = textChanges(change.removed, replacement);
    if (places.length > 1)
      return places.flatMap((place) => {
        const start = from + place.from;
        const part = { from: start, to: start + place.removed.length, replacement: place.inserted };
        return this.moved(part, theirs, next, renewed, true);
      });
    const words = withPairs(replacement);
    // Nothing was put in but other formats of the same words.
    if (withoutFormats(words) === withoutFormats(change.removed) || !words) return [];
    // A command's name is no words.
    if (isPart && isInCommand(this.source, from)) return [];
    renewed.push({ from: at, to: at, replacement: endingFormats(next, at, words) });
    return renewed.slice(-1);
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
    const inDoc = doc ? together(this.withBeside(doc, this.drafts)) : [];
    const onPage = doc ? this.editsIn(doc) : [];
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
    const renewed: SuggestedEdit[] = [];
    const inNewText = (edits: SuggestedEdit[], again: SuggestedEdit[]) =>
      isNewText ? edits.flatMap((edit) => this.moved(edit, theirs, now.source, again)) : edits;
    const mine = inNewText(unstored, renewed);
    const typed = inNewText(inDoc, []);
    const stillOnPage = inNewText(onPage, []);
    if (now.refused) this.sent = this.sent.filter((_ops, i) => !now.refused!.includes(i));
    if (isNewText)
      this.sent = this.sent.map((suggested) =>
        suggested.map((ops) => opsAfter(ops, this.source, now.source) ?? []),
      );
    const placed = this.placed(now, theirs);
    if (now.created) this.sent = [];
    for (const id of now.created ?? []) this.own.add(id);
    this.source = now.source;
    this.revisions = placed;
    this.apart.clear();
    const stored = this.stored();
    const isStored = (id: string) => stored.some((rev) => rev.revisionId === id);
    for (const id of [...this.dropped.keys()]) if (!isStored(id)) this.dropped.delete(id);
    for (const id of [...this.inText]) if (!isStored(id)) this.inText.delete(id);
    // Stored from the words of the text, it is in them.
    for (const rev of stored)
      if (now.created?.has(rev.revisionId) && this.isIn(rev, stillOnPage))
        this.inText.add(rev.revisionId);
    // Typed on, or taken out, while it was being stored.
    for (const rev of stored)
      if (now.created?.has(rev.revisionId) && !this.isIn(rev, typed))
        this.dropped.set(rev.revisionId, this.undoneSince ? 'undone' : 'edited');

    // One's own stays in the text when another's on the same words comes in, or it is stored.
    const edits = together([...mine, ...this.editsOf(this.openOwnFirst())]);
    const same = isNewText ? undefined : doc;
    const drawn = this.shows(edits, same) ? undefined : this.draw(edits, same);
    const redline = this.redline(drawn ?? doc!);
    // Others' first: what was suggested here beside the text is the newest change.
    const beside = this.open().filter(
      (rev) =>
        !before.has(rev.revisionId) &&
        now.isOwn !== undefined &&
        this.opsOf(rev).every((op) => now.isOwn!(op)),
    );
    for (const { revisionId, assetOps, sourceOps } of beside) {
      this.own.add(revisionId);
      if (assetOps.some((asset) => asset.stagedRelPath))
        this.withPicture.add(sourceOps[0]!.replacement);
    }
    // One's own under a new number: a note was put on it.
    for (const { revisionId, status, decision } of this.revisions) {
      if (status !== 'superseded' || !this.own.has(revisionId)) continue;
      for (const id of decision?.supersededBy ?? []) {
        const next = this.open().find((rev) => rev.revisionId === id);
        const was = this.revisions.find((rev) => rev.revisionId === revisionId)!;
        if (next && this.isIn(next, this.opsOf(was))) this.own.add(id);
      }
    }
    const own = [...this.editsOf(beside), ...renewed];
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

  /** The person changed the text. Throws when the change cannot be read: ⌘Z then takes it off. */
  edited(doc: PMNode, how: { typing: boolean; at: number }): void {
    this.unread = true;
    const now = this.redline(doc);
    this.unread = false;
    // What a key does is one change, also when it strikes a word and begins another.
    const changes = how.typing ? typedChange(this.shown, now) : textChanges(this.shown, now);
    this.history = this.history.record(changes, { ...how, before: this.shown });
    this.shown = now;
  }

  /**
   * The person changed something beside the text: an equation's LaTeX in its box, a figure's card.
   * It takes the place of what they had suggested there from here (KF D143).
   */
  changed({ from, to, replacement }: SuggestedEdit, doc: PMNode): void {
    const isIt = (rev: Revision) => {
      const [op, ...more] = this.opsOf(rev);
      return more.length === 0 && op?.from === from && op.to === to;
    };
    const isPut = this.source.slice(from, to) !== replacement;
    for (const rev of this.open())
      if (this.own.has(rev.revisionId) && isIt(rev))
        this.dropped.set(rev.revisionId, isPut ? 'edited' : 'undone');
    this.drafts = this.drafts.filter((rev) => !isIt(rev));
    if (isPut) this.drafts.push(this.draft({ from, to, replacement }));
    this.edited(doc, { typing: false, at: Date.now() });
  }

  /** The LaTeX the person has suggested from here for all that is from `from` to `to`. */
  suggestedFor(from: number, to: number): string | undefined {
    return [...this.drafts, ...this.open().filter((rev) => this.own.has(rev.revisionId))]
      .flatMap((rev) => this.opsOf(rev))
      .find((op) => op.from === from && op.to === to)?.replacement;
  }

  /** Whether an edit changes what the view draws as a card, which it stays: drawn over the text. */
  private isOfCard(op: SourceOp): boolean {
    if (op.kind === 'figure_insert') return true;
    const [index] = this.blocksOf(op);
    const [entry, block] = [this.proj.entries[index], this.proj.doc.maybeChild(index)];
    if (!entry || !block?.isAtom || op.from < entry.contentFrom || op.to > entry.contentTo)
      return false;
    const latex =
      this.source.slice(entry.contentFrom, op.from) +
      op.replacement +
      this.source.slice(op.to, entry.contentTo);
    const made = projectLatexToDoc(latex).doc.firstChild;
    return made?.type === block.type && made.attrs.previewKind === block.attrs.previewKind;
  }

  /** Whether the words another suggested are in one of the person's `edits` of the same blocks. */
  private isTaken(rev: Revision, edits: readonly SuggestedEdit[]): boolean {
    if (this.own.has(rev.revisionId)) return false;
    return this.opsOf(rev).every((op) => {
      const words = op.replacement.trim();
      const [first, last] = this.blocksOf(op);
      const isHere = ([from, to]: [number, number]) => from <= last && first <= to;
      const has = (edit: SuggestedEdit) =>
        edit.replacement.includes(words) && isHere(this.blocksOf(edit));
      return words !== '' && edits.some(has);
    });
  }

  /** ⌘Z or ⌘Y in `shown`: the text with the person's newest change taken back, or brought back. */
  changeBack(step: 'undo' | 'redo', shown: PMNode): PMNode | undefined {
    if (this.unread) {
      if (step === 'redo') return undefined;
      this.unread = false;
      return this.draw(readRedline(this.shown)!.edits);
    }
    for (let done = this.history[step](); done; done = this.history[step]()) {
      const redline = applyTextChanges(this.shown, done.changes);
      const to = readRedline(redline);
      if (to?.source !== this.source) {
        // Accepted, it is the file's text now: ⌘Z in Suggesting never changes that.
        this.history = this.history.forget(step);
        continue;
      }
      const from = readRedline(this.shown)!.edits;
      const isBack = (edit: SuggestedEdit) => !from.some((one) => isSameEdit(one, edit));
      if (to.edits.some((edit) => isBack(edit) && this.withPicture.has(edit.replacement))) {
        // Its picture is not kept any more: it is inserted again, not brought back without one.
        this.history = this.history.forget(step);
        return undefined;
      }
      const others: SourceOp[] = [];
      for (const rev of this.stored()) {
        if (this.isIn(rev, to.edits)) this.dropped.delete(rev.revisionId);
        else if (!this.isIn(rev, from)) {
          // Typed on since it was stored: what is left of that takes its place.
          if (this.inText.has(rev.revisionId))
            this.dropped.set(rev.revisionId, this.own.has(rev.revisionId) ? 'edited' : 'taken');
        } else if (step === 'redo')
          this.dropped.set(rev.revisionId, this.isTaken(rev, to.edits) ? 'taken' : 'edited');
        else if (this.own.has(rev.revisionId)) this.dropped.set(rev.revisionId, 'undone');
        // Another's suggestion of the same words stays.
        else if (!this.dropped.has(rev.revisionId)) others.push(...this.opsOf(rev));
      }
      this.undoneSince = step === 'undo';
      this.history = done.history;
      this.shown = redline;
      const doc = this.draw(together([...to.edits, ...others]), shown);
      this.follow(this.redline(doc));
      return doc;
    }
    return undefined;
  }

  /** What the host is to store for the text as it is now. */
  plan(doc: PMNode): SuggestSyncAction[] {
    const runs = this.runsIn(doc).flatMap(({ run, ops }) => ops.map((op) => ({ ...run, op })));
    const { syncOps, held } = planSuggestingSync(
      this.source,
      this.relPath,
      this.proj,
      doc,
      this.stored(),
      this.inText,
      undefined,
      {
        runs,
        suggested: this.drafts
          .flatMap((rev) => this.opsOf(rev))
          .filter((op) => !runs.some((run) => isSameEdit(run.op, op))),
        dropped: this.dropped,
        earlier: new Map(
          this.stored()
            .filter((rev) => this.dropped.has(rev.revisionId))
            .map((rev) => [
              rev.revisionId,
              this.earlierThan([rev]).flatMap((was) => this.opsOf(was)),
            ]),
        ),
        own: this.own,
      },
    );
    // Another's whose words are in no edit to be stored is there still.
    const replaced = syncOps.flatMap((item) =>
      item.action === 'supersede' ? item.oldRevisionIds : [],
    );
    for (const [id, how] of [...this.dropped])
      if (how === 'taken' && !replaced.includes(id)) this.dropped.delete(id);
    this.undoneSince = false;
    this.isHeld = held.length > 0;
    this.sent = syncOps.map((item) =>
      item.action === 'reject'
        ? []
        : item.revisions.map((rev) => (rev.sourceOps ?? []) as SourceOp[]),
    );
    return syncOps;
  }
}
