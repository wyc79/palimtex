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
  loneDollar,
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
import type { EditorState, Transaction } from 'prosemirror-state';
import { WORDS, hasMoved, hasWords, isSameSaid, onlyWords } from './change-words.js';
import { dollarSign } from './editing.js';
import {
  type ProjectedBlockEntry,
  type ProjectionResult,
  liveBlocks,
  projectLatexToDoc,
  sameWords,
  withBlocksOf,
} from './projection.js';
import type { SuggestSyncAction } from './protocol.js';
import { type SourceEditSpan, editsCollide, formatDroppedTyping } from './redrawn.js';
import {
  type ExtractedTrackedRun,
  type HalfAlone,
  type HeldEdit,
  type SettledHow,
  type SuggestedEdit,
  type SuggestingSyncPlan,
  apartFrom,
  asMarked,
  awayFrom,
  besideMade,
  besideStored,
  endingFormats,
  extractTrackedRuns,
  halfAlone,
  hydrateInlineRevisionsIntoDoc,
  isBeside,
  isHydratableInlineRevision,
  isInCommand,
  isNextTo,
  isSameEdit,
  leavesHalf,
  marksIn,
  movedAsOne,
  planSuggestingSync,
  redoneIn,
  trackChangesMetaKey,
  untouchedOn,
  withEditedBlocks,
  withPutInAt,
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

/** Whether two edits of one text are made on the same words, or one inside the other's. */
const clash = (a: SuggestedEdit, b: SuggestedEdit): boolean => {
  if (a.from === a.to) return b.from < a.from && a.from < b.to;
  if (b.from === b.to) return a.from < b.from && b.from < a.to;
  return Math.max(a.from, b.from) < Math.min(a.to, b.to);
};

const keyOf = ({ from, to, replacement }: SuggestedEdit): string => `${from} ${to} ${replacement}`;

/** Whether the words `struck` takes out are those `put` puts in elsewhere. */
const isMovedTo = (struck: SourceOp, put: SourceOp): boolean =>
  put.replacement !== '' && onlyWords(put.replacement) === onlyWords(struck.expectedOriginal);

/** The words `put` has beyond those of the paper it takes the place of. */
function addedWords(put: string, original: string): string[] {
  const there: string[] = original.match(WORDS) ?? [];
  return (put.match(WORDS) ?? []).filter((word) => {
    const i = there.indexOf(word);
    if (i >= 0) there.splice(i, 1);
    return i < 0;
  });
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
  /** `document.load`'s: the same as with the text before, what differs in it is the person's doing. */
  changesByOthers?: number;
  /** Suggestions stored for what was typed in this text, and which of those sent were not. */
  created?: ReadonlySet<string>;
  refused?: readonly number[];
  /** Whether an edit was suggested here beside the text (a citation picked): for ⌘Z too. */
  isOwn?: (op: SourceOp) => boolean;
  /** What was typed in this file and waited when it was shown last. */
  held?: HeldText;
}

/**
 * What is typed in a file and not yet stored on the host: debounced typing, an in-flight
 * `suggest.sync`, or text waiting for the other half of a pair (KF D144, D187). Kept while the
 * file is not shown, as drafts of comments are.
 */
export interface HeldText {
  relPath: string;
  /** The text of the file it was typed in. */
  source: string;
  edits: SuggestedEdit[];
  /** The stored suggestions it goes on from, where they are there; `isOwn`: made here. */
  goesOnFrom: { revisionId: string; edits: SuggestedEdit[]; isOwn: boolean; isUndone?: boolean }[];
  /** What of it is moved. */
  moves?: MovedWords[];
  /** Edits sent in a `suggest.sync` that was still in flight when this was saved. */
  inFlight?: SuggestedEdit[];
  /** Newest revision on the host when `inFlight` was sent; anything it created is newer. */
  afterRevisionId?: string;
}

type Place = Pick<SuggestedEdit, 'from' | 'to'>;

/** Words moved here (KF D202): where the file has them, struck, and where they were put in. */
export interface MovedWords {
  words: string;
  struck: Place[];
  put: Place[];
}

/** What was moved in a file, and cut from it last, by places in its text `source`. */
interface MovedIn {
  source: string;
  moves: MovedWords[];
  /** `letters`: how many the strike took out, to know it by while it is there. */
  cut?: Omit<MovedWords, 'put'> & { letters: number };
}

/**
 * The words of the file an edit takes out, each stretch by itself: an edit of a list can change a
 * letter in another item too. Not those it puts back, or only gives a format.
 */
function takenOut(were: string, now: string): string[] {
  const taken: string[] = [];
  let end = 0;
  for (const { from, removed, inserted } of textChanges(were, now)) {
    if (!removed || hasMoved(inserted, removed)) continue;
    // Word by word, with a space between them that the text before or after has too.
    const space = were.slice(end, from);
    taken.push(taken.length > 0 && !space.trim() ? taken.pop()! + space + removed : removed);
    end = from + removed.length;
  }
  return taken;
}

/** Whether an edit takes words of the file out that `put` has. */
function takesOut(were: string, now: string, put: string): boolean {
  const taken = takenOut(were, now);
  if (taken.some((words) => isSameSaid(words, put))) return true;
  const longest = taken.reduce((a, b) => (b.length > a.length ? b : a), '');
  if (hasMoved(put, longest) || hasMoved(longest, put)) return true;
  // Of an edit that takes some words out and puts as many others in, what is there no more.
  const lost = addedWords(were, now);
  return lost.length > 2 && hasWords(put, lost);
}

/** Whether some of a suggestion's changes only strike words that others of them put in (KF D202). */
const isMove = (ops: readonly SourceOp[]): boolean =>
  ops.some(
    ({ expectedOriginal, replacement }) =>
      replacement === '' && ops.some((other) => takesOut(expectedOriginal, '', other.replacement)),
  );

/**
 * Whether `text` has what was cut in it, one word after another: pasted, an item can bring its list
 * along. The first and the last word can be cut short, as in `isSameSaid`; one or two words alone
 * can be there by chance.
 */
function hasAllOf(text: string, cut: string): boolean {
  const words = cut.match(WORDS) ?? [];
  const sure = (words.length > 3 ? words.slice(1, -1) : words).join(' ');
  return words.length > 2 && ` ${(text.match(WORDS) ?? []).join(' ')} `.includes(` ${sure} `);
}

const asEdit = ({ from, to }: Place): SuggestedEdit => ({ from, to, replacement: '' });

/** Whether an edit puts in the words of a move where that put them, or what is left of them. */
const isPutBy = ({ words, put }: MovedWords, { replacement, ...edit }: SuggestedEdit): boolean =>
  replacement !== '' &&
  put.some((place) => isBeside(asEdit(place), asEdit(edit))) &&
  (hasMoved(replacement, words) || hasMoved(words, replacement));

const isStruckAt = (edit: SuggestedEdit, { struck }: Pick<MovedWords, 'struck'>): boolean =>
  edit.from < edit.to && struck.some((place) => clash(edit, asEdit(place)));

/** The edits that strike the words of a move and those that put them in; none without both. */
function bothOf<T extends SuggestedEdit>(move: MovedWords, edits: readonly T[]): T[] {
  const come = edits.filter((edit) => isPutBy(move, edit));
  const gone = edits.filter((edit) => !come.includes(edit) && isStruckAt(edit, move));
  return gone.length > 0 && come.length > 0 ? [...gone, ...come] : [];
}

/** What was kept as held text, without what is none. */
export const parseHeldTexts = (kept: unknown): HeldText[] =>
  (Array.isArray(kept) ? kept : []).filter((one: Partial<HeldText> | null): one is HeldText => {
    const isEdit = ({ from, to, replacement }: Partial<SuggestedEdit>) =>
      Number.isInteger(from) && Number.isInteger(to) && typeof replacement === 'string';
    const isPlaces = (places: unknown) =>
      Array.isArray(places) &&
      places.every(({ from, to }: Place) => Number.isInteger(from) && Number.isInteger(to));
    const isMove = ({ words, struck, put }: MovedWords) =>
      typeof words === 'string' && isPlaces(struck) && isPlaces(put);
    return (
      typeof one?.relPath === 'string' &&
      typeof one.source === 'string' &&
      Array.isArray(one.goesOnFrom) &&
      (one.moves === undefined || (Array.isArray(one.moves) && one.moves.every(isMove))) &&
      (one.inFlight === undefined || (Array.isArray(one.inFlight) && one.inFlight.every(isEdit))) &&
      (one.afterRevisionId === undefined || typeof one.afterRevisionId === 'string') &&
      [one, ...one.goesOnFrom].every(({ edits }) => Array.isArray(edits) && edits.every(isEdit))
    );
  });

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
  /** The suggestions it rejects: nothing on the page was of them any more (KF D205). */
  private givenUp: ReadonlySet<string> = new Set();
  /** The words of suggestions with a picture of their own, which goes when they are taken back. */
  private readonly withPicture = new Set<string>();
  /** The newest change could not be read as suggestions: it is on the page alone. */
  private unread = false;
  /** What is typed and not stored: it leaves half of a pair without the other (KF D144). */
  private held: readonly HeldEdit[] = [];
  /** Dropped colliding unstored typing from the last `read` (Proposal C, KF-D192). */
  private collisionDropped: string | null = null;
  /** `changesByOthers` of the text read last, and every suggestion the host had then. */
  private changesByOthers: number | undefined;
  private listed: ReadonlySet<string> = new Set();
  /** Who types here: what is suggested and not stored yet is theirs (KF D132). */
  me: Writer = { kind: 'human', name: '' };
  /** What was moved in each file here. */
  private readonly movedIn = new Map<string, MovedIn>();

  /** Returns and clears the dropped words if the last external update collided with unstored typing. */
  consumeCollision(): string | null {
    const dropped = this.collisionDropped;
    this.collisionDropped = null;
    return dropped;
  }

  get isHeld(): boolean {
    return this.held.length > 0;
  }

  /** The half that is alone in what is not stored; undefined when no one half is. */
  get halfAlone(): HalfAlone | undefined {
    return halfAlone(
      this.source,
      this.held.map(({ op }) => op),
    );
  }

  private opsOf(rev: Revision): SourceOp[] {
    return rev.sourceOps.filter((op) => op.relPath === this.relPath);
  }

  /** A suggestion with its edits of this file alone. */
  private readonly inFile = (rev: Revision): Revision => ({ ...rev, sourceOps: this.opsOf(rev) });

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

  /** The same of several edits that only together say what the suggested ones do. */
  private suggestedTogether: { given: readonly string[]; as: readonly SourceOp[] }[] = [];

  /** Edits as the page gives them, run by run, with those `suggestedTogether` as suggested. */
  private asTogether(ofRuns: readonly (readonly SourceOp[])[]): SourceOp[][] {
    return this.suggestedTogether.reduce<SourceOp[][]>(
      (runs, { given, as }) => {
        const isGiven = (op: SourceOp) => given.includes(keyOf(op));
        if (runs.flat().filter(isGiven).length !== given.length) return runs;
        const first = runs.flat().find(isGiven);
        return runs.map((ops) =>
          ops.flatMap((op) => (op === first ? as : isGiven(op) ? [] : [op])),
        );
      },
      ofRuns.map((ops) => [...ops]),
    );
  }

  /** Changes of whole blocks, by those they are apart from the suggestions there. */
  private readonly apart = new Map<string, readonly SourceOp[] | undefined>();

  /**
   * The changes on the page and the edits each is, with the suggestions in it told apart. `inDoc`:
   * the stored ones the page shows itself.
   */
  private runsIn(doc: PMNode, inDoc: ReadonlySet<string> = this.inText): ReadRun[] {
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
        this.apart.set(key, this.tellApart(doc, ops, alone, inDoc));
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
    const all = this.asTogether(runs.map(({ ops }) => ops.flatMap(this.asSuggested)));
    return runs.map(({ run }, i) => ({ run, ops: all[i]! }));
  }

  /**
   * A change with the words of a paragraph someone else suggested beside it: the two were joined.
   * It goes on in that suggestion, over the paragraph's end between them, or the full stop both
   * sentences end with, so its words stay theirs (KF D143), with what else was changed there. By where that was suggested first, or the change
   * would be read in another way once it is stored, and ⌘Z lose its step.
   */
  private joinWithGone(runs: readonly ReadRun[]): void {
    for (const { op: own, words } of this.goneFrom(runs.flatMap(({ ops }) => ops))) {
      const ops = runs.flatMap((run) => run.ops);
      const isBeside = (op: SourceOp) => {
        const [first, second] = op.from < own.from ? [op, own] : [own, op];
        const between = this.source.slice(first.to, Math.max(first.to, second.from));
        return between !== '' && between.split(PARAGRAPH_ENDS).length <= 2;
      };
      const joined = ops.find((op) => isBeside(op) && hasWords(op.replacement, words));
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

  /**
   * Paragraphs and sentences others suggested that no change on the page is, also before they were
   * stored anew, with their words. Of fewer, the same can stand beside them by chance.
   */
  private goneFrom(ops: readonly SourceOp[]): { op: SourceOp; words: string[] }[] {
    const old = this.stored();
    if (old.every((rev) => this.isIn(rev, ops))) return [];
    return [...old, ...this.earlierThan(old)]
      .flatMap((rev) => writtenEdits(rev))
      .filter(
        ({ op }) => op.relPath === this.relPath && !ops.some((other) => isSameEdit(other, op)),
      )
      .flatMap(({ op, put }) => {
        const theirs = put
          .filter(({ by, takenOutBy }) => !takenOutBy && !isSameWriter(by, this.me))
          .map(({ text }) => text)
          .join('');
        const words = addedWords(theirs, op.expectedOriginal);
        return words.length > 3 || PARAGRAPH_ENDS.test(theirs) ? [{ op, words }] : [];
      });
  }

  private editsIn(doc: PMNode, inDoc?: ReadonlySet<string>): SourceOp[] {
    return this.runsIn(doc, inDoc).flatMap(({ ops }) => ops);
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
    inDoc: ReadonlySet<string>,
  ): readonly SourceOp[] | undefined {
    const isStored = (op: SourceOp) =>
      this.stored().some((rev) => this.opsOf(rev).some((one) => isSameEdit(one, op)));
    if (ops.every(isStored)) return undefined;
    const isThere = this.isInBlocksOf({ from: ops[0]!.from, to: ops.at(-1)!.to });
    const beside = this.besideJoined(doc, ops, alone, inDoc, isThere);
    if (beside && this.sayTheSame(ops, beside)) return beside;
    // Of words moved, those struck and those put in are told apart one without the other (KF D202).
    const parts = this.open().flatMap((rev) => {
      const ops = this.opsOf(rev);
      const both = isMove(ops)
        ? [ops.filter((op) => !op.replacement), ops.filter((op) => op.replacement)]
        : [ops];
      return both
        .filter((some) => some.some(isThere))
        .map((some) => ({ ...rev, sourceOps: some.filter(isThere), all: some }));
    });
    const there: Revision[] = parts;
    const inText = there.filter((rev) => inDoc.has(rev.revisionId));
    // As they were drawn, also in other blocks: their words are marked there too.
    const isAsDrawn = untouchedOn(
      this.proj,
      this.relPath,
      doc,
      parts
        .filter((rev) => inDoc.has(rev.revisionId))
        .map(({ all, ...rev }) => {
          const whole = { ...rev, sourceOps: all };
          return isHydratableInlineRevision(whole, this.relPath, this.proj) ? whole : rev;
        }),
    );
    // Paragraphs or items joined: only the blocks change by it, no words are taken out.
    const ofBlocks = inText.filter(
      (rev) =>
        !isHydratableInlineRevision(rev, this.relPath, this.proj) &&
        rev.sourceOps.every((op) => onlyWords(op.expectedOriginal) === ''),
    );
    // Not where another's came in there since: what is typed at the join then is beside it (KF D133).
    const at = (one: Revision) =>
      this.revisions.findIndex((rev) => rev.revisionId === one.revisionId);
    const isLast = (rev: Revision) =>
      !there.some(
        (other) =>
          !this.own.has(other.revisionId) &&
          at(other) > at(rev) &&
          rev.sourceOps.some((op) => other.sourceOps.some(this.isInBlocksOf(op))),
      );
    let untouched = there
      .map((here) => ({ here, isOver: !inText.includes(here) }))
      .filter(({ here, isOver }) => isOver || isAsDrawn(here));
    while (untouched.length > 0) {
      const opsOf = (some: typeof untouched) => some.flatMap(({ here }) => here.sourceOps);
      const inIt = untouched.filter(({ isOver }) => !isOver);
      const idsOf = (isOfIt: (op: SourceOp) => boolean) =>
        new Set(inIt.flatMap(({ here }) => (here.sourceOps.some(isOfIt) ? [here.revisionId] : [])));
      const without = withoutSuggestions(
        doc,
        idsOf(({ replacement }) => replacement !== ''),
        idsOf(({ from, to }) => from < to),
      );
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
      const { sides: found, touched: changed } = each.some((one) => one.touched.length > 0)
        ? apartFrom(this.source, rest, others)
        : { sides: each.flatMap((one) => one.sides), touched: [] };
      // A join stays as it is too, with what is typed right at it.
      const split = ofBlocks
        .flatMap((rev) => rev.sourceOps)
        .reduce((some, one) => some.flatMap((side) => besideStored(this.source, side, one)), found);
      const sides = withPutInAt(
        this.source,
        split,
        ofBlocks.filter(isLast).flatMap((rev) => rev.sourceOps),
      );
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

  /**
   * `ops` as the page has them where it was drawn with words joined to another block (an item taken
   * out of its list, a paragraph joined to its heading): it shows the paper as the join makes it, and
   * is read so. Undefined where there is no such join. Right after the join itself was made the page
   * does not have the words struck, and is read against the file, as any page.
   */
  private besideJoined(
    doc: PMNode,
    ops: readonly SourceOp[],
    alone: readonly SourceOp[],
    inDoc: ReadonlySet<string>,
    isThere: (op: SourceOp) => boolean,
  ): SourceOp[] | undefined {
    const shown = this.open().filter((rev) => inDoc.has(rev.revisionId));
    const marks = marksIn(doc);
    const struck = marks.struck.join('');
    const isJoined = (rev: Revision) => {
      const its = this.opsOf(rev);
      const isDrawn = ({ expectedOriginal, replacement }: SourceOp) =>
        replacement === '' && hasMoved(struck, expectedOriginal);
      return (
        isMove(its) &&
        !isHydratableInlineRevision(this.inFile(rev), this.relPath, this.proj) &&
        its.some((op) => isThere(op) && isDrawn(op))
      );
    };
    if (struck === '' || !shown.some(isJoined)) return undefined;
    const isIn = (some: readonly SourceOp[], op: SourceOp) =>
      some.some((one) => isSameEdit(one, op));
    // What is read from the words by itself is there both before and after.
    const others = alone.filter(isThere);
    const stored = shown
      .flatMap((rev) => this.opsOf(rev))
      .filter(
        (op) => isThere(op) && (isIn(others, op) || !others.some((one) => isBeside(one, op))),
      );
    const made = [...stored, ...others.filter((op) => !isIn(stored, op))];
    return besideMade(this.source, [...ops, ...others], made)
      ?.filter((op) => !isIn(others, op))
      .map((op) => {
        const as = isIn(made, op) ? op : asMarked(this.source, op, marks);
        return made.some((one) => isBeside(one, as)) ? op : as;
      });
  }

  /** Whether an edit is in one of the file's blocks that another is in. */
  private isInBlocksOf(op: Pick<SuggestedEdit, 'from' | 'to'>): (other: SourceOp) => boolean {
    const [first, last] = this.blocksOf(op);
    return (other) => {
      const [from, to] = this.blocksOf(other);
      return from <= last && first <= to;
    };
  }

  /**
   * The edits of `doc`, drawn for the suggestions `inDoc`: each of theirs the page gives in other
   * LaTeX as it is.
   */
  private editsOfDrawn(doc: PMNode, inDoc: readonly Revision[]): SourceOp[] {
    const wanted = inDoc.flatMap((rev) => this.opsOf(rev));
    const isWanted = (key: string) => wanted.some((op) => keyOf(op) === key);
    for (const op of wanted) this.suggestedAs.delete(keyOf(op));
    this.suggestedTogether = this.suggestedTogether.filter(({ given }) => !given.some(isWanted));
    const given = this.editsIn(doc, new Set(inDoc.map((rev) => rev.revisionId)));
    const without = (some: readonly SourceOp[], others: readonly SourceOp[]) =>
      some.filter((op) => !others.some((other) => isSameEdit(op, other)));
    const missing = without(wanted, given);
    for (const op of missing.length > 0 ? without(given, wanted) : []) {
      const those = missing.filter(this.isInBlocksOf(op));
      if (those.length > 0 && this.sayTheSame([op], those)) this.suggestedAs.set(keyOf(op), those);
    }
    const read = given.flatMap(this.asSuggested);
    // What no one of them says alone, some in the same blocks can say together.
    let others = without(read, wanted);
    while (others.length > 1) {
      const some = [others[0]!];
      let those: SourceOp[] = [];
      for (let size = 0; size !== some.length + those.length;) {
        size = some.length + those.length;
        const isNear = (op: SourceOp) =>
          [...some, ...those].some((one) => this.isInBlocksOf(one)(op));
        those = without(wanted, read).filter(isNear);
        some.push(...without(others, some).filter(isNear));
      }
      if (some.length > 1 && those.length > 0 && this.sayTheSame(some, those))
        this.suggestedTogether.push({ given: some.map(keyOf), as: those });
      others = without(others, some);
    }
    return this.asTogether([read]).flat();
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

  /** What was moved in this file and cut from it last, in its text as it is now. */
  private get movesHere(): MovedIn {
    const { relPath, source } = this;
    let now = this.movedIn.get(relPath) ?? { source, moves: [] };
    if (now.source !== source) {
      const theirs = textChanges(now.source, source);
      const inNow = (places: readonly Place[]) =>
        places.map(({ from, to }) => ({
          from: placeAfter(from, theirs),
          to: placeAfter(to, theirs),
        }));
      const { moves, cut } = now;
      now = {
        source,
        moves: moves.map((move) => ({
          words: move.words,
          struck: inNow(move.struck),
          put: inNow(move.put),
        })),
        ...(cut ? { cut: { ...cut, struck: inNow(cut.struck) } } : {}),
      };
    }
    this.movedIn.set(relPath, now);
    return now;
  }

  /**
   * Of `edits`, those that strike words moved here and those that put them in (KF D202), together
   * for each move that has both still. A stored move is one too: its words stay one suggestion.
   */
  private movesIn<T extends SuggestedEdit>(edits: readonly T[]): T[][] {
    const bothIn = (some: readonly T[]) => (move: MovedWords) => {
      const both = bothOf(move, some);
      return both.length > 0 ? [both] : [];
    };
    // Those typed in, or taken back, since they were stored.
    const changed = this.goneInto().filter(
      (rev) =>
        this.opsOf(rev).length > 1 && (this.dropped.has(rev.revisionId) || !this.isIn(rev, edits)),
    );
    const stored = changed.flatMap((rev) => {
      const ops = this.opsOf(rev);
      return ops.flatMap((op): MovedWords[] => {
        const { replacement: words } = op;
        const struck = ops.filter(
          (one) => one !== op && takesOut(one.expectedOriginal, one.replacement, words),
        );
        return struck.length > 0 ? [{ words, struck, put: [op] }] : [];
      });
    });
    const { moves } = this.movesHere;
    if (moves.length === 0) return stored.flatMap(bothIn(edits));
    // What somebody else suggests stays theirs.
    const others = this.stored()
      .filter(({ revisionId }) => !this.own.has(revisionId) && !this.dropped.has(revisionId))
      .flatMap((rev) => this.opsOf(rev));
    const mine = edits.filter((edit) => !others.some((op) => isSameEdit(op, edit)));
    // One suggestion has all of it already.
    const isStored = (some: readonly T[]) =>
      this.open().some((rev) =>
        some.every((edit) => this.opsOf(rev).some((op) => isSameEdit(op, edit))),
      );
    return [...moves.flatMap(bothIn(mine)), ...stored.flatMap(bothIn(edits))].filter(
      (some) => !isStored(some),
    );
  }

  /**
   * The person changed the redline `was` into `now`: whether that moved words, in one act (dragged,
   * an item taken out of its list), or as what was cut before is pasted.
   */
  private noteMoved(was: string, now: string, typing: boolean): void {
    const [before, after] = [readRedline(was)!.edits, readRedline(now)!.edits];
    const notIn = (some: readonly SuggestedEdit[], others: readonly SuggestedEdit[]) => {
      const there = new Set(others.map(keyOf));
      return some.filter((edit) => !there.has(keyOf(edit)));
    };
    const [made, gone] = [notIn(after, before), notIn(before, after)];
    /** The words an edit strikes that were not struck before, beside others that were. */
    const newIn = ({ from, to }: SuggestedEdit) =>
      before.reduce(
        (words, one) =>
          one.from < to && from < one.to
            ? words.replace(this.source.slice(Math.max(from, one.from), Math.min(to, one.to)), '')
            : words,
        this.source.slice(from, to),
      );
    /** The most letters of the file struck in one stretch where a cut struck some. */
    const lettersOf = (some: readonly SuggestedEdit[], struck: Place[]) =>
      some
        .filter((edit) => isStruckAt(edit, { struck }))
        .flatMap(({ from, to, replacement }) => takenOut(this.source.slice(from, to), replacement))
        .reduce((most, words) => Math.max(most, onlyWords(words).length), 0);
    this.forgetMoves(before, after, made, lettersOf);
    const { moves, cut } = this.movesHere;
    /** Moved before, and what puts them in is another edit now, or none. */
    const again = moves.filter((move) => gone.some((edit) => isPutBy(move, edit)));
    for (const move of again) {
      const next = made.filter(
        (edit) => !isPutBy(move, edit) && hasMoved(edit.replacement, move.words),
      );
      move.put = [...move.put, ...next];
    }
    for (const edit of made) {
      const words = edit.replacement;
      const struck = made.filter((one) => {
        if (one === edit) return false;
        const { from, to, replacement } = one;
        const fresh = newIn(one);
        // A letter alone is typed or struck by a key, beside whatever else changes.
        const isKey = typing && fresh.trim().length < 2;
        return (
          takesOut(this.source.slice(from, to), replacement, words) ||
          (!isKey && hasMoved(words, fresh) && !hasMoved(replacement, fresh))
        );
      });
      if (struck.length === 0) continue;
      moves.push({ words, struck, put: [edit] });
      return;
    }
    // What is pasted on a chosen card comes as if it was typed.
    if (typing && !(cut && made.some((edit) => hasMoved(edit.replacement, cut.words)))) return;
    const text = (edits: SuggestedEdit[]) => redoneIn(this.source, 0, this.source.length, edits);
    const [change] = typedChange(text(before) ?? '', text(after) ?? '');
    if (!change) return;
    const { removed, inserted } = change;
    // Where a format ends in what is cut, its end is put in again.
    if (onlyWords(removed) && !onlyWords(inserted)) {
      if (typing) return;
      const struck = [...made, ...again.flatMap((move) => move.struck)];
      this.movesHere.cut = { words: removed, struck, letters: lettersOf(after, struck) };
      return;
    }
    // A letter alone can be typed that was cut before.
    if (!cut || (typing && inserted.length < 2)) return;
    const put = made.filter(({ replacement }) => replacement !== '');
    // A few words can bring their list along.
    const alone = textChanges(text(before) ?? '', text(after) ?? '')
      .map((one) => one.inserted)
      .join('')
      .replace(/\\(?:begin|end)\{[^{}]*\}/g, '');
    const pasted = [inserted, alone, ...put.map(({ replacement }) => replacement)];
    if (!pasted.some((words) => isSameSaid(words, cut.words) || hasAllOf(words, cut.words))) return;
    // Pasted once more, it is a copy.
    const isThere = moves.some(
      (move) =>
        isSameSaid(move.words, cut.words) &&
        move.struck.some((place) => cut.struck.some((one) => clash(asEdit(one), asEdit(place)))) &&
        before.some((edit) => isPutBy(move, edit)),
    );
    if (!isThere) moves.push({ words: cut.words, struck: cut.struck, put });
  }

  /**
   * A move that was accepted, rejected or taken back is over, and so is a cut taken back: what is
   * changed in those places later is no part of it. ⌘Z and ⌘⇧Z can bring one back, a new change
   * cannot, so it is forgotten once one would.
   */
  private forgetMoves(
    before: readonly SuggestedEdit[],
    after: readonly SuggestedEdit[],
    made: readonly SuggestedEdit[],
    lettersOf: (edits: readonly SuggestedEdit[], struck: Place[]) => number,
  ): void {
    const here = this.movesHere;
    const isThere = (move: MovedWords, edits: readonly SuggestedEdit[]) =>
      bothOf(move, edits).length > 0 ||
      // Or as one edit, with what else is changed between the two places.
      edits.some((edit) => isPutBy(move, edit) && isStruckAt(edit, move));
    here.moves = here.moves.filter(
      (move) =>
        !made.some((edit) => isPutBy(move, edit) || isStruckAt(edit, move)) ||
        isThere(move, before) ||
        !isThere(move, after),
    );
    const { cut } = here;
    if (cut && (cut.letters === 0 || lettersOf(before, cut.struck) * 2 < cut.letters))
      delete here.cut;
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
        // A paragraph put in at a block's end can be drawn with the block after it.
        const isAfter =
          edit.to === entries[last]?.contentTo && PARAGRAPH_ENDS.test(edit.replacement);
        mark(first - 1, isAfter ? last + 1 : last);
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
      this.suggestedTogether = [];
      this.apart.clear();
    }
    const anewOnly = shown ? this.changedBlocks(shown, edits) : new Set();
    /** Whether a suggestion is in blocks that stay as they are shown, and so is in them already. */
    const isAsShown = (rev: Revision) =>
      shown !== undefined &&
      this.opsOf(rev).every((op) => {
        const [first, last] = this.blocksOf(op);
        return !this.proj.entries.slice(first, last + 1).some((entry) => anewOnly.has(entry));
      });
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
      const inIt = [...kept, ...drafts].filter(
        (rev) =>
          !this.over.has(rev.revisionId) &&
          (hydratedRevisionIds.has(rev.revisionId) || isAsShown(rev)),
      );
      let given = this.editsOfDrawn(doc, inIt);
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
        !replacement && onlyWords(expectedOriginal) !== '';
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
        const ops = this.opsOf(rev);
        // Words only taken out are struck.
        if (this.isIn(rev, given) || ops.every(isStruck)) continue;
        // All of its changes or none: one alone would be there twice, in the text and over it. With
        // what is in the text already: a block has every change made in it (KF D143).
        const there = [...kept, ...drafts].filter((one) => this.isIn(one, given));
        const made = withEditedBlocks(
          this.source,
          this.proj,
          doc,
          this.inFile(rev),
          there.map(this.inFile),
          hydratedRevisionIds,
        );
        const now = made ? this.editsOfDrawn(made, [...there, rev]) : [];
        const wanted = [...ops, ...given];
        // Every one of them, and nothing else: that would be stored as the person's.
        const isOf = (some: readonly SourceOp[]) => (edit: SourceOp) =>
          some.some((other) => isSameEdit(edit, other));
        if (!made || !wanted.every(isOf(now)) || !now.every(isOf(wanted))) continue;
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
    let inFlightMatched: ReadonlySet<string> | undefined;
    if (now.relPath !== this.relPath || (!doc && now.held)) {
      this.relPath = now.relPath;
      this.history = new EditHistory();
      this.dropped.clear();
      this.revisions = [];
      this.drafts = [];
      this.source = now.held?.source ?? now.source;
      this.shown = now.source;
      this.changesByOthers = undefined;
      doc = undefined;
      const opKind = ({ from, to, replacement }: SuggestedEdit) =>
        from === to ? 'insert' : replacement ? 'replace' : 'delete';
      const knownIds = new Set<string>();
      for (const { revisionId, edits, isOwn, isUndone } of now.held?.goesOnFrom ?? []) {
        const rev = now.revisions.find((one) => one.revisionId === revisionId);
        if (!rev) continue;
        knownIds.add(revisionId);
        const sourceOps = edits.map((edit) =>
          makeOp(this.source, this.relPath, edit.from, edit.to, edit.replacement, opKind(edit)),
        );
        this.revisions = [...this.revisions, { ...rev, sourceOps, status: 'pending' }];
        this.dropped.set(revisionId, isUndone ? 'undone' : 'edited');
        if (isOwn) this.own.add(revisionId);
      }
      if (now.held?.moves) this.movesHere.moves = now.held.moves;
      if (now.held?.inFlight?.length) {
        inFlightMatched = this.matchInFlight(now, now.held, knownIds, opKind);
      }
    }
    if (!doc) this.inText.clear();
    // What was typed here and is not stored, and stored suggestions the text was changed from.
    let inDoc = doc ? together(this.withBeside(doc, this.drafts)) : (now.held?.edits ?? []);
    let onPage = doc ? this.editsIn(doc) : [];
    // Rejected or replaced as the view asked: the same words, brought back or typed again since,
    // are not stored any more (KF D205).
    const isSettledHere = ({ revisionId }: Revision) => {
      const rev = now.revisions.find((one) => one.revisionId === revisionId);
      if (rev?.status === 'superseded')
        return rev.decision?.supersededBy?.every((id) => now.created?.has(id)) ?? true;
      return this.givenUp.has(revisionId) && (!rev || rev.status === 'rejected');
    };
    for (const rev of this.open())
      if (isSettledHere(rev) || (this.inText.has(rev.revisionId) && !this.isIn(rev, inDoc)))
        this.dropped.set(rev.revisionId, 'edited');
    // Of one with several changes, those as they were are not stored any more either.
    const known = this.open().flatMap((rev) => this.opsOf(rev));
    let unstored = inDoc.filter((edit) => !known.some((op) => isSameEdit(edit, op)));
    const wasShown = this.source;
    const isNewText = wasShown !== now.source;
    for (const [id] of [...this.dropped]) {
      const goesOn = this.afterDecision(id, now, inFlightMatched);
      if (goesOn)
        [unstored, inDoc, onPage] = [unstored, inDoc, onPage].map(goesOn) as [
          SuggestedEdit[],
          SuggestedEdit[],
          SourceOp[],
        ];
    }

    const wasSource = this.source;
    const unstoredMoves = this.movesIn(unstored);
    const theirs = textChanges(wasSource, now.source);
    // The person's own doing (an accept, words typed in Source) is followed, and never told of as
    // others' (KF D195).
    const isOwnText =
      now.changesByOthers !== undefined && now.changesByOthers === this.changesByOthers;
    this.changesByOthers = now.changesByOthers;
    const listed = this.listed;
    this.listed = new Set(now.revisions.map((rev) => rev.revisionId));
    const wasProj = doc && wasSource === wasShown ? this.proj : projectLatexToDoc(wasSource);
    const prePlacedOps = new Map(this.stored().map((rev) => [rev.revisionId, this.opsOf(rev)]));
    const before = new Set(this.revisions.map((rev) => rev.revisionId));
    const wasInText = new Set(this.inText);
    const renewed: SuggestedEdit[] = [];
    const inNewText = (edits: SuggestedEdit[], again: SuggestedEdit[]) =>
      isNewText ? edits.flatMap((edit) => this.moved(edit, theirs, now.source, again)) : edits;
    const followed = isOwnText && unstored.map((edit) => inNewText([edit], renewed));
    const typed = inNewText(inDoc, []);
    const stillOnPage = inNewText(onPage, []);
    this.source = wasShown;
    if (now.refused) this.sent = this.sent.filter((_ops, i) => !now.refused!.includes(i));
    if (isNewText)
      this.sent = this.sent.map((suggested) =>
        suggested.map((ops) => opsAfter(ops, this.source, now.source) ?? []),
      );
    const placed = this.placed(now, textChanges(wasShown, now.source));
    if (now.created) [this.sent, this.givenUp] = [[], new Set()];
    for (const id of now.created ?? []) this.own.add(id);
    this.source = now.source;
    this.revisions = placed;
    this.apart.clear();

    // Mark own beside edits and superseded own revisions before classifying incoming external ones.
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
    const sentOps = this.sent.flat().flat();
    if (sentOps.length > 0) {
      for (const rev of this.open()) {
        if (before.has(rev.revisionId) || this.own.has(rev.revisionId) || !this.isOwnWriter(rev))
          continue;
        if (this.opsOf(rev).some((op) => sentOps.some((s) => SuggestedText.sameSourceOp(op, s)))) {
          this.own.add(rev.revisionId);
        }
      }
    }
    for (const { revisionId, status, decision } of this.revisions) {
      if (status !== 'superseded' || !this.own.has(revisionId)) continue;
      for (const id of decision?.supersededBy ?? []) {
        const next = this.open().find((rev) => rev.revisionId === id);
        const was = this.revisions.find((rev) => rev.revisionId === revisionId)!;
        if (next && this.isIn(next, this.opsOf(was))) this.own.add(id);
      }
    }

    const incoming = doc
      ? this.open().filter(
          (rev) =>
            !before.has(rev.revisionId) &&
            !now.created?.has(rev.revisionId) &&
            !this.own.has(rev.revisionId) &&
            !this.isByMe(rev) &&
            // One that had no place in the text until the person's own accept gave it one.
            !(isNewText && isOwnText && listed.has(rev.revisionId)),
        )
      : [];
    const hasExternalChange = (isNewText && !isOwnText) || incoming.length > 0;
    const nowProj = isNewText || !doc ? projectLatexToDoc(now.source) : wasProj;
    const incomingSpans: SourceEditSpan[] = incoming.flatMap((rev) =>
      this.opsOf(rev).map((op) => ({
        from: op.from,
        to: op.to,
        inserted: op.replacement,
      })),
    );

    const droppedFromUnstored: SuggestedEdit[] = [];
    let mine: SuggestedEdit[] = [];
    const goesOnAs = new Map<SuggestedEdit, SuggestedEdit[]>();
    const goOn = (edit: SuggestedEdit, as: SuggestedEdit[]) => {
      goesOnAs.set(edit, as);
      mine.push(...as);
    };
    const ownNewlyPlaced = this.open().filter(
      (rev) =>
        this.own.has(rev.revisionId) &&
        (!before.has(rev.revisionId) || !wasInText.has(rev.revisionId)),
    );
    const theirPairs = (() => {
      let shift = 0;
      return theirs.map((t) => {
        const wasSpan: SourceEditSpan = {
          from: t.from,
          to: t.from + t.removed.length,
          inserted: t.inserted,
        };
        const nowSpan: SourceEditSpan = {
          from: t.from + shift,
          to: t.from + shift + t.inserted.length,
          inserted: t.removed,
        };
        shift += t.inserted.length - t.removed.length;
        return { wasSpan, nowSpan };
      });
    })();
    const isAtIncoming = ({ from, to, replacement }: SuggestedEdit) =>
      incomingSpans.some((inc) => editsCollide(nowProj, { from, to, inserted: replacement }, inc));
    for (const [i, edit] of unstored.entries()) {
      if (followed) {
        if (followed[i]!.some(isAtIncoming)) droppedFromUnstored.push(edit);
        else goOn(edit, followed[i]!);
        continue;
      }
      const span: SourceEditSpan = { from: edit.from, to: edit.to, inserted: edit.replacement };
      const hitTheirs = theirPairs.filter(({ wasSpan }) => editsCollide(wasProj, span, wasSpan));
      if (hitTheirs.length > 0) {
        const storedInOwn =
          edit.replacement !== '' &&
          ownNewlyPlaced.some((rev) =>
            this.opsOf(rev).some(
              (op) =>
                op.replacement.includes(edit.replacement) &&
                hitTheirs.some(({ nowSpan }) =>
                  editsCollide(
                    nowProj,
                    { from: op.from, to: op.to, inserted: op.replacement },
                    nowSpan,
                  ),
                ),
            ),
          );
        if (!storedInOwn) droppedFromUnstored.push(edit);
        continue;
      }
      let mapped = edit;
      if (isNewText) {
        const [after] =
          changesAfter(
            [
              {
                from: edit.from,
                removed: wasSource.slice(edit.from, edit.to),
                inserted: edit.replacement,
              },
            ],
            theirs,
          ) ?? [];
        if (!after) {
          droppedFromUnstored.push(edit);
          continue;
        }
        mapped = {
          from: after.from,
          to: after.from + after.removed.length,
          replacement: after.inserted,
        };
      }
      if (isAtIncoming(mapped)) {
        droppedFromUnstored.push(edit);
        continue;
      }
      goOn(edit, [mapped]);
    }
    // Words moved go back whole: put in without being struck, they would be there twice (KF D202).
    const isDropped = (edit: SuggestedEdit) => droppedFromUnstored.includes(edit);
    for (const edit of unstoredMoves.filter((some) => some.some(isDropped)).flat()) {
      if (isDropped(edit) || !goesOnAs.has(edit)) continue;
      droppedFromUnstored.push(edit);
      mine = mine.filter((one) => !goesOnAs.get(edit)!.includes(one));
    }

    const stored = this.stored();
    const isStored = (id: string) => stored.some((rev) => rev.revisionId === id);
    // One accepted stays until its words are in the text: then what was typed since is told apart.
    const isToCome = (id: string) =>
      !isNewText &&
      this.revisions.some((rev) => rev.revisionId === id && rev.status === 'accepted');
    for (const id of [...this.dropped.keys()])
      if (!isStored(id) && !isToCome(id)) this.dropped.delete(id);
    for (const id of [...this.inText]) if (!isStored(id)) this.inText.delete(id);
    // Stored from the words of the text, it is in them.
    for (const rev of stored)
      if (now.created?.has(rev.revisionId) && this.isIn(rev, stillOnPage))
        this.inText.add(rev.revisionId);
    // Typed on, or taken out, while it was being stored.
    for (const rev of stored)
      if (now.created?.has(rev.revisionId) && !this.isIn(rev, typed))
        this.dropped.set(rev.revisionId, this.undoneSince ? 'undone' : 'edited');

    if (droppedFromUnstored.length > 0) {
      for (const rev of stored) {
        const how = this.dropped.get(rev.revisionId);
        if (!how || how === 'undone') continue;
        const wasOps = prePlacedOps.get(rev.revisionId) ?? [];
        const collides = wasOps.some((op) =>
          droppedFromUnstored.some((d) =>
            editsCollide(
              wasProj,
              { from: op.from, to: op.to, inserted: op.replacement },
              { from: d.from, to: d.to, inserted: d.replacement },
            ),
          ),
        );
        if (collides) this.dropped.delete(rev.revisionId);
      }
      this.drafts = this.drafts.filter((rev) =>
        this.opsOf(rev).every((op) => mine.some((kept) => isSameEdit(kept, op))),
      );
      this.held = this.held.filter(({ op }) =>
        mine.some((kept) =>
          editsCollide(
            nowProj,
            { from: op.from, to: op.to, inserted: op.replacement },
            { from: kept.from, to: kept.to, inserted: kept.replacement },
          ),
        ),
      );
      this.collisionDropped = formatDroppedTyping(
        droppedFromUnstored.map((d) => ({
          removed: wasSource.slice(d.from, d.to),
          inserted: d.replacement,
        })),
      );
    } else {
      this.collisionDropped = null;
    }
    if (hasExternalChange) this.unread = false;

    // One's own stays in the text when another's on the same words comes in, or it is stored.
    const edits = together([...mine, ...this.editsOf(this.openOwnFirst())]);
    const same = isNewText ? undefined : doc;
    const drawn = this.shows(edits, same) ? undefined : this.draw(edits, same);
    const redline = this.redline(drawn ?? doc!);
    const own = [...this.editsOf(beside), ...renewed];
    if (hasExternalChange) {
      // Proposal C (KF-D192): ⌘Z stops at external changes (.source or incoming suggestions).
      this.history = new EditHistory();
      if (own.length > 0) {
        const all = readRedline(redline)!.edits;
        const others = all.filter((edit) => !own.some((op) => isSameEdit(op, edit)));
        this.shown = redlineOf(this.source, others);
        this.history = this.history.record(textChanges(this.shown, redline), {
          typing: false,
          at: Date.now(),
        });
      }
      this.shown = redline;
    } else if (own.length > 0) {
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

  private static sameSourceOp(a: SourceOp, b: SourceOp): boolean {
    return (
      a.from === b.from &&
      a.to === b.to &&
      a.replacement === b.replacement &&
      a.expectedOriginal === b.expectedOriginal
    );
  }

  /**
   * Whether the person here made a suggestion beside the text: other words for one in the review
   * list's Edit box, whoever's it was, or one of their own (Revert in History, Replace in PDF View).
   */
  private isByMe(rev: Revision): boolean {
    const { me } = this;
    const isMe = (writer: Writer) =>
      writer.kind === 'human' &&
      (me.fromComputer ? writer.fromComputer === me.fromComputer : isSameWriter(writer, me));
    const was = this.revisions.find(({ decision }) =>
      decision?.supersededBy?.includes(rev.revisionId),
    );
    return was?.decision ? isMe(was.decision.actor) : writersOf(rev).every(isMe);
  }

  private isOwnWriter(rev: Revision): boolean {
    const writers = writersOf(rev);
    return this.me.name
      ? writers.some((w) => isSameWriter(w, this.me))
      : writers.every((w) => w.kind !== 'agent');
  }

  /**
   * Match revisions on the host that an in-flight `suggest.sync` already recorded before the view
   * closed (KF-D187): keep them as ours and avoid duplicating or re-proposing them, while
   * preserving any further typing or ⌘Z done while the sync was in flight.
   */
  private matchInFlight(
    now: HostText,
    held: HeldText,
    knownIds: Set<string>,
    opKind: (edit: SuggestedEdit) => 'insert' | 'delete' | 'replace',
  ): Set<string> {
    const matchedIds = new Set<string>();
    const afterIdx = held.afterRevisionId
      ? now.revisions.findIndex((r) => r.revisionId === held.afterRevisionId)
      : -1;
    const candidates = (afterIdx >= 0 ? now.revisions.slice(afterIdx + 1) : now.revisions).filter(
      (rev) => !knownIds.has(rev.revisionId) && (afterIdx >= 0 || isChangingRevision(rev)),
    );
    const pool = (held.inFlight ?? []).map((edit) => {
      const op = makeOp(
        this.source,
        this.relPath,
        edit.from,
        edit.to,
        edit.replacement,
        opKind(edit),
      );
      const moved = this.source === now.source ? op : opsAfter([op], this.source, now.source)?.[0];
      return { edit, op, moved, used: false };
    });
    const matchesOp = (op: SourceOp, entry: (typeof pool)[number]): boolean => {
      if (entry.used) return false;
      return (
        SuggestedText.sameSourceOp(op, entry.op) ||
        (entry.moved !== undefined && SuggestedText.sameSourceOp(op, entry.moved))
      );
    };
    for (const rev of [...candidates].reverse()) {
      const ops = rev.sourceOps.filter((op) => op.relPath === this.relPath);
      if (ops.length === 0 || !this.isOwnWriter(rev)) continue;
      const matched: (typeof pool)[number][] = [];
      for (const op of ops) {
        const hit = pool.find((entry) => !matched.includes(entry) && matchesOp(op, entry));
        if (!hit) break;
        matched.push(hit);
      }
      if (matched.length !== ops.length) continue;
      for (const entry of matched) entry.used = true;
      matchedIds.add(rev.revisionId);
      this.own.add(rev.revisionId);
      const allSameInHeld = matched.every((entry) =>
        held.edits.some((edit) => isSameEdit(edit, entry.edit)),
      );
      if (rev.status === 'pending' && allSameInHeld) continue;
      const sourceOps = matched.map((entry) => entry.op);
      const touches = (a: SuggestedEdit, b: SuggestedEdit) => a.from <= b.to && b.from <= a.to;
      const touched = matched.some((entry) => held.edits.some((edit) => touches(edit, entry.edit)));
      this.revisions = [...this.revisions, { ...rev, sourceOps, status: 'pending' }];
      this.dropped.set(rev.revisionId, allSameInHeld || touched ? 'edited' : 'undone');
    }
    return matchedIds;
  }

  /**
   * More was typed in the words of a suggestion, and it was decided since, or changed in the review
   * list: how to go on with what was typed. Accepted, it is a change of the paper's words now;
   * rejected, or with other words, those go and what was typed in them stays.
   */
  private afterDecision(
    id: string,
    now: HostText,
    inFlightMatched?: ReadonlySet<string>,
  ): ((edits: SuggestedEdit[]) => SuggestedEdit[]) | undefined {
    const decided = now.revisions.find((rev) => rev.revisionId === id);
    if (!decided || isChangingRevision(decided)) return undefined;
    const was = this.revisions.find((rev) => rev.revisionId === id) ?? decided;
    const ops = this.opsOf(was).flatMap(
      (op) => (validateOp(this.source, op).ok ? op : rebaseOp(this.source, op).op) ?? [],
    );
    if (ops.length === 0 || ops.length < this.opsOf(was).length) return undefined;
    const isIn = (op: SourceOp, edit: SuggestedEdit) => edit.from <= op.from && op.to <= edit.to;
    /** The words an edit is made of, with others in the place of the suggestion's. */
    const words = (op: SourceOp, { from, to }: SuggestedEdit, by: string) =>
      this.source.slice(from, op.from) + by + this.source.slice(op.to, to);
    /** What becomes of the edits by one change of the suggestion after another, the last one first. */
    const byEach =
      (steps: ((edit: SuggestedEdit) => SuggestedEdit[])[]) =>
      (edits: SuggestedEdit[]): SuggestedEdit[] =>
        steps.reduce((all, step) => all.flatMap(step), edits);
    const lastFirst = [...ops].sort((a, b) => b.from - a.from || b.to - a.to);
    if (decided.status === 'accepted') {
      if (this.source === now.source) return undefined;
      return byEach(
        lastFirst.map((op) => {
          const change = { from: op.from, removed: op.expectedOriginal, inserted: op.replacement };
          const before = this.source;
          this.source = applyTextChanges(before, [change]);
          return (edit) => {
            const { from, to, replacement } = edit;
            const removed = before.slice(from, to);
            const typed = isIn(op, edit)
              ? textChanges(
                  before.slice(from, op.from) + op.replacement + before.slice(op.to, to),
                  replacement,
                ).map((one) => ({ ...one, from: from + one.from }))
              : (changesAfter([{ from, removed, inserted: replacement }], [change]) ?? []);
            return typed.map((one) => ({
              from: one.from,
              to: one.from + one.removed.length,
              replacement: one.inserted,
            }));
          };
        }),
      );
    }
    // Taken back with ⌘Z, or deleted here: what is there now is none of its words (KF D205).
    const isGone = this.dropped.get(id) === 'undone' || this.givenUp.has(id);
    if (decided.status === 'rejected' && isGone) return undefined;
    if (decided.status === 'rejected')
      return byEach(
        lastFirst.map((op) => (edit) => {
          if (!isIn(op, edit)) return [edit];
          const typed = textChanges(words(op, edit, op.replacement), edit.replacement);
          const put = typed.map(({ inserted }) => inserted).join('');
          // Paragraphs of their own, where those rejected were.
          const [before] = /^(?:[ \t]*\r?\n)*/.exec(op.replacement)!;
          const [after] = /(?:\r?\n[ \t]*)*$/.exec(op.replacement)!;
          const replacement = before || after ? before + put.trim() + after : put;
          return put.trim() ? [{ from: op.to, to: op.to, replacement }] : [];
        }),
      );
    if (decided.status === 'already_applied') {
      return (edits) => edits.filter((edit) => !ops.some((op) => isSameEdit(edit, op)));
    }
    if (decided.status !== 'superseded') return undefined;
    const next = now.revisions.filter(
      (rev) =>
        decided.decision?.supersededBy?.includes(rev.revisionId) &&
        isChangingRevision(rev) &&
        !now.created?.has(rev.revisionId),
    );
    const changed = next.flatMap((rev) => this.opsOf(rev));
    if (
      changed.length !== ops.length ||
      changed.some((op, i) => op.expectedOriginal !== ops[i]!.expectedOriginal)
    )
      return undefined;
    const howDropped = this.dropped.get(id)!;
    this.dropped.set(next[0]!.revisionId, howDropped);
    if (this.own.has(id)) this.own.add(next[0]!.revisionId);
    if (howDropped === 'undone') return (edits) => edits;
    const isThere = (edits: readonly SuggestedEdit[]) =>
      changed.every((op) => edits.some((edit) => isSameEdit(edit, op)));
    const typedOn = byEach(
      ops.map((op, i) => (edit) => {
        if (!isIn(op, edit) || isSameEdit(edit, changed[i]!)) return [edit];
        if (inFlightMatched?.has(next[0]!.revisionId)) return [edit];
        const [stored, given] = [op, changed[i]!].map((one) => words(op, edit, one.replacement));
        const typed = changesAfter(
          textChanges(stored!, edit.replacement),
          textChanges(stored!, given!),
        );
        return [typed ? { ...edit, replacement: applyTextChanges(given!, typed) } : edit];
      }),
    );
    return (edits) => {
      if (isThere(edits)) this.dropped.delete(next[0]!.revisionId);
      return typedOn(edits);
    };
  }

  /** Whether `doc` shows `edits` already, as they would be drawn. */
  private shows(edits: readonly SuggestedEdit[], doc: PMNode | undefined): boolean {
    if (!doc) return false;
    const inDoc = this.editsIn(doc);
    const isWanted = (edit: SuggestedEdit) => edits.some((other) => isSameEdit(edit, other));
    if (!inDoc.every(isWanted)) return false;
    // One change of a suggestion in the text and another drawn over it: each would be there twice.
    const isPartly = (rev: Revision) => {
      const its = this.opsOf(rev).filter((op) => inDoc.some((edit) => isSameEdit(edit, op)));
      return its.length > 0 && its.length < this.opsOf(rev).length;
    };
    if (this.open().some((rev) => this.own.has(rev.revisionId) && isPartly(rev))) return false;
    for (const rev of this.open()) if (this.isIn(rev, inDoc)) this.inText.add(rev.revisionId);
    // Two drafts can be stored as one suggestion.
    this.drafts = this.drafts.filter(
      (rev) => !this.open().some((stored) => this.isIn(rev, this.opsOf(stored))),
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

  /** A `$` in `doc` was made the sign for the person: ⌘Z takes it back with what they typed. */
  signed(doc: PMNode, at: number): void {
    const now = this.redline(doc);
    const changes = textChanges(this.shown, now);
    const [{ from, removed, inserted } = { from: 0, removed: '', inserted: '' }, ...others] =
      changes;
    const isSign = others.length === 0 && removed + inserted === '\\';
    this.history = isSign
      ? this.history.into({ from, removed: '$', inserted: '\\$' })
      : this.history.record(changes, { typing: false, composing: true, at });
    this.shown = now;
  }

  /** The person changed the text. Throws when the change cannot be read: ⌘Z then takes it off. */
  edited(doc: PMNode, how: { typing: boolean; at: number }): void {
    this.unread = true;
    const now = this.redline(doc);
    this.unread = false;
    // What a key does is one change, also when it strikes a word and begins another.
    const changes = how.typing ? typedChange(this.shown, now) : textChanges(this.shown, now);
    this.history = this.history.record(changes, { ...how, before: this.shown });
    this.noteMoved(this.shown, now, how.typing);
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
      const added = addedWords(words, op.expectedOriginal);
      const [first, last] = this.blocksOf(op);
      const isHere = ([from, to]: [number, number]) => from <= last && first <= to;
      const has = (edit: SuggestedEdit) =>
        (edit.replacement.includes(words) || hasWords(edit.replacement, added)) &&
        isHere(this.blocksOf(edit));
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
      const isGoneOnFrom = ({ revisionId }: Revision) =>
        this.own.has(revisionId) && this.dropped.get(revisionId) === 'edited';
      const isAt = (rev: Revision) => (edit: SuggestedEdit) =>
        this.opsOf(rev).some((op) => edit.from <= op.to && op.from <= edit.to);
      for (const rev of this.stored()) {
        if (this.isIn(rev, to.edits)) this.dropped.delete(rev.revisionId);
        else if (!this.isIn(rev, from)) {
          // Typed on since it was stored: what is left of that takes its place.
          if (this.inText.has(rev.revisionId))
            this.dropped.set(rev.revisionId, this.own.has(rev.revisionId) ? 'edited' : 'taken');
          // It was stored without what waits, and with that all of it is taken back.
          else if (step === 'undo' && isGoneOnFrom(rev) && !to.edits.some(isAt(rev)))
            this.dropped.set(rev.revisionId, 'undone');
        } else if (this.isTaken(rev, to.edits)) this.dropped.set(rev.revisionId, 'taken');
        else if (step === 'redo') this.dropped.set(rev.revisionId, 'edited');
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

  private planned(doc: PMNode): SuggestingSyncPlan {
    const runs = this.runsIn(doc).flatMap(({ run, ops }) => ops.map((op) => ({ ...run, op })));
    const suggested = this.drafts
      .flatMap((rev) => this.opsOf(rev))
      .filter((op) => !runs.some((run) => isSameEdit(run.op, op)));
    // Half of a move can be stored, and drawn over the text: a list in a list, cut from in its box.
    const over = this.open()
      .filter(({ revisionId }) => this.own.has(revisionId) && !this.inText.has(revisionId))
      .flatMap((rev) => this.opsOf(rev))
      .filter(
        (op) => ![...runs.map((run) => run.op), ...suggested].some((one) => isSameEdit(one, op)),
      );
    const moved = this.movesIn([...runs.map(({ op }) => op), ...suggested, ...over]);
    suggested.push(...over.filter((op) => moved.flat().includes(op)));
    return planSuggestingSync(
      this.source,
      this.relPath,
      this.proj,
      doc,
      this.stored(),
      this.inText,
      undefined,
      {
        runs,
        suggested,
        dropped: this.dropped,
        earlier: new Map(
          this.stored()
            .filter((rev) => this.dropped.has(rev.revisionId))
            .map((rev) => [rev.revisionId, this.earlierThan([rev]).map((was) => this.opsOf(was))]),
        ),
        own: this.own,
        moved,
      },
    );
  }

  /**
   * What is typed and not yet stored on the host (debounced, in-flight, or waiting for the other
   * half of a pair), to be kept while the file is not shown or the window closes (KF D144, D187).
   */
  heldIn(doc: PMNode): HeldText | undefined {
    const { syncOps, held } = this.planned(doc);
    const inFlight = this.sent.flat(2);
    if (syncOps.length === 0 && held.length === 0 && inFlight.length === 0) return undefined;
    const only = ({
      from,
      to,
      replacement,
    }: Pick<SuggestedEdit, 'from' | 'to' | 'replacement'>) => ({
      from,
      to,
      replacement,
    });
    const changedIds = new Set<string>([
      ...held.flatMap((one) => one.goesOnFrom),
      ...syncOps.flatMap((item) =>
        item.action === 'supersede'
          ? item.oldRevisionIds
          : item.action === 'reject'
            ? [item.revisionId]
            : [],
      ),
    ]);
    const undoneIds = new Set([
      ...syncOps.flatMap((item) => (item.action === 'reject' ? [item.revisionId] : [])),
      ...this.givenUp,
      ...[...this.dropped].flatMap(([id, how]) => (how === 'undone' ? [id] : [])),
    ]);
    const unchangedOps = this.stored()
      .filter((rev) => !changedIds.has(rev.revisionId) && !this.dropped.has(rev.revisionId))
      .flatMap((rev) => this.opsOf(rev));
    const edits = together(this.withBeside(doc, this.drafts))
      .filter((edit) => !unchangedOps.some((op) => isSameEdit(edit, op)))
      .map(only);
    const goesOnFrom = this.stored()
      .filter((rev) => changedIds.has(rev.revisionId))
      .map((rev) => ({
        revisionId: rev.revisionId,
        edits: this.opsOf(rev).map(only),
        isOwn: this.own.has(rev.revisionId),
        ...(undoneIds.has(rev.revisionId) ? { isUndone: true as const } : {}),
      }));
    const afterRevisionId = this.revisions.at(-1)?.revisionId;
    const placeOf = ({ from, to }: Place): Place => ({ from, to });
    const moves = this.movesHere.moves.map(({ words, struck, put }) => ({
      ...{ words, struck: struck.map(placeOf) },
      put: put.map(placeOf),
    }));
    return {
      relPath: this.relPath,
      source: this.source,
      edits,
      goesOnFrom,
      ...(moves.length > 0 ? { moves } : {}),
      ...(inFlight.length > 0
        ? {
            inFlight: inFlight.map(only),
            ...(afterRevisionId ? { afterRevisionId } : {}),
          }
        : {}),
    };
  }

  /** `dollarSign` in Suggesting: one another program suggests is left as it is. */
  dollarSign(state: EditorState, hasLeft = false): Transaction | undefined {
    const isAsStored = (id: string) => {
      const ops = this.stored().find((rev) => rev.revisionId === id)?.sourceOps ?? [];
      return ops.some(({ replacement }) => loneDollar(replacement) !== undefined);
    };
    const isTyped = (_at: number, { marks }: PMNode) => {
      const put = marks.find(({ type }) => type.name === 'pending_insert');
      return put !== undefined && !isAsStored(String(put.attrs.revisionId ?? ''));
    };
    return dollarSign(state, hasLeft, isTyped)?.setMeta(trackChangesMetaKey, true);
  }

  /** What the host is to store for the text as it is now. */
  plan(doc: PMNode): SuggestSyncAction[] {
    const { syncOps, held } = this.planned(doc);
    // Another's whose words are in no edit to be stored is there still.
    const replaced = syncOps.flatMap((item) =>
      item.action === 'supersede' ? item.oldRevisionIds : [],
    );
    for (const [id, how] of [...this.dropped])
      if (how === 'taken' && !replaced.includes(id)) this.dropped.delete(id);
    this.undoneSince = false;
    this.held = held;
    this.givenUp = new Set(
      syncOps.flatMap((item) => (item.action === 'reject' ? [item.revisionId] : [])),
    );
    this.sent = syncOps.map((item) =>
      item.action === 'reject'
        ? []
        : item.revisions.map((rev) => (rev.sourceOps ?? []) as SourceOp[]),
    );
    return syncOps;
  }
}
