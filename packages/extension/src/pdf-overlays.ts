import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type Comment,
  type PdfPlace,
  type PdfRect,
  type ProjectedState,
  type ProposedChanges,
  type ResolvedPdfTarget,
  type Revision,
  ShownNames,
  anchorSpan,
  commentedPdfFile,
  isChangingRevision,
  isClosedComment,
  isDoneTodo,
  isHighlightComment,
  isPersonHere,
  isTodoComment,
  offsetToOneBasedLineCol,
  picturesNamedIn,
  picturesOnPdfPage,
  placeOnSamePicture,
  readPaperText,
  resolveSourceOffsetsToPdfBoxesAsync,
  suggestedTodoTypeOf,
  todoTypeLabel,
  typedWords,
  wordsWithPictures,
} from '@palimtex/core';
import type { LitPlace } from '@palimtex/webview-doc';
import type { PdfChangeMark, PdfOverlayPin } from '@palimtex/webview-pdf';
import { decidedTogether } from './sidebar/model.js';
import { changesOf } from './sidebar/writers.js';

/** Someone's words, and that pictures go with them: the note beside a mark has no room for those. */
function wordsAndPictures({
  body,
  checkedQuote,
  pictures = [],
}: Pick<Comment, 'body' | 'checkedQuote' | 'pictures'>): string {
  const many = wordsWithPictures('', pictures.length);
  const words = typedWords(body, checkedQuote);
  return !many || words === many ? words : `${words}\n${many}`;
}

/** What was said on a comment, and which of it is by `me` (KF D98). */
export function pinWords(
  comment: Pick<Comment, 'author' | 'replies' | 'externalPdfProvenance'>,
  me?: string,
  state?: Pick<ProjectedState, 'computers' | 'here'>,
  names?: ShownNames,
): Pick<PdfOverlayPin, 'mine' | 'replies'> {
  const mine = (actor: EventActor) =>
    me !== undefined && isPersonHere(state, actor, me) ? { mine: true as const } : {};
  const replies = comment.replies.map((reply) => ({
    author: names?.who(reply.actor) ?? reply.actor.name,
    text: wordsAndPictures(reply),
    ...mine(reply.actor),
  }));
  return {
    // One imported from another PDF is by whoever that PDF names.
    ...(comment.externalPdfProvenance?.externalAuthor ? {} : mine(comment.author)),
    ...(replies.length > 0 ? { replies } : {}),
  };
}

/** A pin's to-do marker (type label, done) or an agent's suggested to-do type. */
export function todoPinFields(
  comment: Pick<
    Comment,
    'annotationKind' | 'todoType' | 'suggestedTodoType' | 'status' | 'body' | 'author'
  >,
): Pick<PdfOverlayPin, 'todo' | 'suggestedTodoType'> {
  if (isTodoComment(comment)) {
    return { todo: { label: todoTypeLabel(comment.todoType), done: isDoneTodo(comment) } };
  }
  const suggested = suggestedTodoTypeOf(comment);
  return suggested ? { suggestedTodoType: suggested } : {};
}

export interface ResolveOverlaysOptions {
  projectRoot: string;
  compileRoot?: string;
  shadowDir?: string;
  pdfPath?: string;
  synctexPath?: string;
  pdfBuildHash?: string;
  isRedline?: boolean;
  state: ProjectedState;
  /** The name of whoever is looking. */
  me?: string;
  /** The comments to place (this PDF's document's); every comment in `state` when absent. */
  comments?: Iterable<Comment>;
  /**
   * What the cards open in the review sidebar are about (KF D127): one that is resolved or settled
   * gets a pin for its place, `unmarked`, where its card says its words are.
   */
  lit?: readonly LitPlace[];
  /** SyncTeX positions found before, by build and source position: only new ones are looked up. */
  cache?: Map<string, ResolvedPdfTarget | null>;
  /** A source file's text (VS Code reads it without blocking); default: read from disk. */
  sourceText?: (relPath: string) => Promise<string | undefined>;
  /** A PDF's bytes, likewise; none when it cannot be read. */
  pdfBytes?: (absFile: string) => Promise<Uint8Array | undefined>;
  /** The pictures on the pages looked at before, by PDF and page. */
  pictures?: Map<string, Promise<PdfRect[]>>;
  /** How long one SyncTeX lookup may take (core's default when absent). */
  synctexTimeoutMs?: number;
  /** SyncTeX of a build ran past the timeout: no more lookups on it this time (and named). */
  onSynctexStalled?: (build: string) => void;
  /** Builds whose SyncTeX stalled lately: none of their positions are looked up. */
  stalledBuilds?: ReadonlySet<string>;
  /**
   * The Proposed PDF on screen: each suggestion's change in the text it compiled (core's
   * `proposedChanges`), so its marks sit on the inserted text, or in the margin where text was
   * deleted (KF D22). Without it, suggestions are marked on the Original text they change.
   */
  proposed?: ProposedChanges;
  /**
   * Suggestions with no marks: those that change only how the paper is set, no word of it. Their
   * marks would be on every line with a citation, over the look they are to be judged by.
   */
  unmarked?: ReadonlySet<string>;
}

/** A source position to look up: in a file's own text, or in a given text (the Proposed one). */
interface Lookup {
  relPath: string;
  offset: number;
  text?: string;
}

/** SyncTeX lookups run this many at a time. */
const LOOKUPS_AT_ONCE = 4;

/**
 * Resolve all active comments and pending revisions into page-level `PdfOverlayPin` entries
 * using SyncTeX forward lookup and stored PDF coordinates. Positions already in `cache` are
 * reused; only new or moved items are looked up, without blocking the host (KF D8). Resolved
 * comments (done to-dos too) and settled suggestions are not drawn: the sidebar's Resolved
 * group lists them and shows each where it was for a moment when clicked (KF D10).
 */
export async function resolvePdfOverlaysForState(
  opts: ResolveOverlaysOptions,
): Promise<PdfOverlayPin[]> {
  const pins: PdfOverlayPin[] = [];
  const names = new ShownNames(opts.state);
  const hasPdf = Boolean(opts.pdfPath && fs.existsSync(opts.pdfPath));
  const boxCache = opts.cache ?? new Map<string, ResolvedPdfTarget | null>();
  const build = opts.pdfBuildHash ?? opts.pdfPath ?? '';
  const keyOf = (relPath: string, offset: number, text?: string) => {
    if (text === undefined) return `${build}::${relPath}::${offset}`;
    const { line, col } = offsetToOneBasedLineCol(text, offset);
    return `${build}::proposed::${relPath}::${line}:${col}`;
  };
  const canLookUp = hasPdf && !opts.isRedline && Boolean(opts.pdfPath);

  const litAt = new Map((opts.lit ?? []).map((place) => [place.id, place]));
  const comments = [...(opts.comments ?? opts.state.comments.values())].filter(
    (comment) =>
      comment.status !== 'deleted' && (!isClosedComment(comment) || litAt.has(comment.commentId)),
  );
  /** Where a comment's words are; a resolved one's are where its card says (KF D120). */
  const spanOf = (comment: Comment): ReturnType<typeof anchorSpan> => {
    const span = anchorSpan(comment.anchor);
    const place = isClosedComment(comment) ? litAt.get(comment.commentId) : undefined;
    return place ? { ...span, relPath: place.relPath, from: place.from, to: place.to } : span;
  };
  // Not one already in the file (KF D25): nothing left to mark.
  const revisions = [...opts.state.revisions.values()].filter(
    (revision) => isChangingRevision(revision) && !opts.unmarked?.has(revision.revisionId),
  );

  // The source positions to look up: those not found before on this build.
  const wanted = new Map<string, Lookup>();
  const wantAt = (at: Lookup) => {
    const key = keyOf(at.relPath, at.offset, at.text);
    if (!boxCache.has(key)) wanted.set(key, at);
  };
  const want = (relPath: string, from: number, to: number | undefined) => {
    for (const offset of to === undefined || to <= from ? [from] : [from, Math.max(from, to - 1)]) {
      wantAt({ relPath, offset });
    }
  };
  const changes = canLookUp ? await suggestionChanges(revisions, opts) : [];
  const settled = (opts.lit ?? []).flatMap(({ kind, id, relPath, from, to }) => {
    const revision = kind === 'revision' ? opts.state.revisions.get(id) : undefined;
    if (!revision || isChangingRevision(revision) || !relPath) return [];
    return from === undefined || to === undefined || to <= from
      ? []
      : [{ revision, relPath, from, to }];
  });
  const lookingUp = canLookUp && !opts.stalledBuilds?.has(build);
  if (lookingUp) {
    for (const comment of comments) {
      const { relPath, from, to } = spanOf(comment);
      if (relPath && from !== undefined && needsLookup(comment, opts.pdfBuildHash)) {
        want(relPath, from, to);
      }
    }
    for (const change of changes) for (const at of change.first()) wantAt(at);
    for (const { relPath, from, to } of settled) want(relPath, from, to);
  }
  await lookUp([...wanted], opts, boxCache, build);
  if (lookingUp) {
    // Changes SyncTeX did not place, and those running over pages: their nearby lines.
    wanted.clear();
    const found = (at: Lookup) => boxCache.get(keyOf(at.relPath, at.offset, at.text)) ?? null;
    for (const change of changes) for (const at of change.then(found)) wantAt(at);
    await lookUp([...wanted], opts, boxCache, build);
  }

  const lookupSourceBox = (relPath: string, offset: number): ResolvedPdfTarget | null =>
    canLookUp ? (boxCache.get(keyOf(relPath, offset)) ?? null) : null;
  const boxAt = (at: Lookup): ResolvedPdfTarget | null =>
    canLookUp ? (boxCache.get(keyOf(at.relPath, at.offset, at.text)) ?? null) : null;

  /** Line boxes from the start line through the end line (same page), for multi-line spans. */
  const lookupSourceSpan = (
    relPath: string,
    from: number,
    to: number | undefined,
  ): ResolvedPdfTarget | null => {
    const start = lookupSourceBox(relPath, from);
    if (!start || to === undefined || to <= from) return start;
    const end = lookupSourceBox(relPath, Math.max(from, to - 1));
    if (!end || end.page !== start.page) return start;
    const seen = new Set(start.rects.map((r) => `${r.x}:${r.y}`));
    return {
      ...start,
      rects: [...start.rects, ...end.rects.filter((r) => !seen.has(`${r.x}:${r.y}`))],
      oversized: start.oversized || end.oversized,
    };
  };

  for (const comment of comments) {
    const { relPath, from, to, quote } = spanOf(comment);

    const storedPdf = comment.anchor.current.pdf ?? comment.anchor.historical.pdf;
    const hashMatches =
      Boolean(storedPdf) &&
      (!opts.pdfBuildHash ||
        !storedPdf?.pdfBuildHash ||
        storedPdf.pdfBuildHash === opts.pdfBuildHash);

    let page = storedPdf?.page;
    let rects = hashMatches && storedPdf ? storedPdf.rects : undefined;
    let oversized = false;
    let approximate = false;
    let point = storedPdf?.point;

    if ((!rects || rects.length === 0 || !hashMatches) && relPath && from !== undefined) {
      const box = lookupSourceSpan(relPath, from, to);
      if (box) {
        page = box.page;
        rects = box.rects;
        oversized = box.oversized;
        approximate = true;
      }
    }

    if ((!rects || rects.length === 0) && storedPdf) {
      page = storedPdf.page;
      rects = storedPdf.rects;
    }

    if (!page || !rects || rects.length === 0) continue;

    // SyncTeX has a picture's line, but not its size or place: the page itself does (KF D105).
    if (canLookUp && !hashMatches && isOnPicture(comment, oversized)) {
      const place = await placeOnPicture(comment, page, rects, opts);
      if (place) {
        ({ rects } = place);
        if (place.point) ({ point } = place);
        oversized = false;
      }
    }

    const isPoint = Boolean(storedPdf?.isPoint);

    pins.push({
      id: comment.commentId,
      shown: names.of(comment.commentId),
      kind: isHighlightComment(comment) ? 'highlight' : 'comment',
      page,
      rects,
      status: comment.status,
      anchorStatus: comment.anchor.current.status,
      confidence: comment.anchor.current.confidence,
      candidateCount: comment.anchor.current.candidateCount,
      label: wordsAndPictures(comment),
      ...(comment.checkedQuote ? { checkedQuote: comment.checkedQuote } : {}),
      author: comment.externalPdfProvenance?.externalAuthor ?? names.who(comment.author),
      ...pinWords(comment, opts.me, opts.state, names),
      ...(relPath ? { relPath } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      oversized,
      ...(approximate ? { approximate: true } : {}),
      ...(approximate && quote ? { quote } : {}),
      ...(isPoint ? { isPoint: true } : {}),
      ...(point ? { point } : {}),
      ...(comment.externalPdfProvenance
        ? {
            externalSource: `${comment.externalPdfProvenance.sourcePdfFileName} (${comment.externalPdfProvenance.subtype})`,
          }
        : {}),
      ...todoPinFields(comment),
      ...(isClosedComment(comment) ? { unmarked: true } : {}),
    });
  }

  for (const change of changes) {
    const { revision: rev, op, mark } = change;
    for (const placed of change.place(boxAt)) {
      pins.push({
        id: rev.revisionId,
        shown: names.of(rev.revisionId),
        kind: 'revision',
        page: placed.page,
        rects: placed.rects,
        status: rev.status,
        label: names.explanation(rev) || op.replacement || names.of(rev.revisionId),
        relPath: op.relPath,
        from: op.from,
        to: op.to,
        batchId: rev.batchId,
        oversized: placed.oversized,
        approximate: true,
        ...(!placed.margin && change.shownText.trim() ? { quote: change.shownText } : {}),
        change: mark,
      });
    }
  }

  for (const { revision, relPath, from, to } of settled) {
    const box = lookupSourceSpan(relPath, from, to);
    if (!box) continue;
    const text = await sourceTextOf(opts, relPath);
    pins.push({
      id: revision.revisionId,
      shown: names.of(revision.revisionId),
      kind: 'revision',
      page: box.page,
      rects: box.rects,
      status: revision.status,
      label: revision.explanation,
      approximate: true,
      ...(text === undefined ? {} : { quote: text.slice(from, to) }),
      unmarked: true,
    });
  }

  return pins;
}

/** Lines tried around a change SyncTeX has no box for (TikZ, a line it never set), each way. */
const NEARBY_LINES = 6;
/** At most this many lines between a change's first and last page are looked up for its pages. */
const PAGE_SAMPLES = 10;

/** Where one suggestion's change is drawn on a page: its text's line boxes, or a margin mark. */
interface PlacedChange {
  page: number;
  rects: PdfRect[];
  oversized: boolean;
  margin: boolean;
}

/** One change of a suggestion and how to find it on the PDF on screen. */
interface SuggestionChange {
  revision: Revision;
  /** The suggestion's own op (where Document View shows it). */
  op: Revision['sourceOps'][number];
  mark: PdfChangeMark;
  /** The text the PDF shows for it: the inserted text (Proposed), the changed text (Original). */
  shownText: string;
  /** Positions looked up first: the start and end of the text shown, or the place of a gap. */
  first(): Lookup[];
  /** After those: nearby lines when the start has no box, lines between when pages differ. */
  then(found: (at: Lookup) => ResolvedPdfTarget | null): Lookup[];
  place(found: (at: Lookup) => ResolvedPdfTarget | null): PlacedChange[];
}

/**
 * Line starts in `text` near `offset`: its own line's (when `offset` is inside it), the lines
 * before it, nearest first, then the lines after; blank lines left out.
 */
function nearbyLineStarts(text: string, offset: number): number[] {
  const before: number[] = [];
  const own = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
  if (own < offset) before.push(own);
  let at = own - 1;
  while (at > 0 && before.length < NEARBY_LINES) {
    const start = text.lastIndexOf('\n', at - 1) + 1;
    if (text.slice(start, at).trim()) before.push(start);
    at = start - 1;
  }
  const after: number[] = [];
  at = text.indexOf('\n', offset);
  while (at !== -1 && at + 1 < text.length && after.length < NEARBY_LINES) {
    const start = at + 1;
    const end = text.indexOf('\n', start);
    if (text.slice(start, end === -1 ? undefined : end).trim()) after.push(start);
    at = end;
  }
  return [...before, ...after];
}

/**
 * Where a preamble change shows: `\maketitle` (the title, author and date are set there), else the
 * first line of the document body. Undefined when `offset` is in the body.
 */
function preambleShownAt(text: string, offset: number): number | undefined {
  const body = text.indexOf('\\begin{document}');
  if (body === -1 || offset >= body) return undefined;
  const title = text.indexOf('\\maketitle', body);
  if (title !== -1) return title;
  const next = text.indexOf('\n', body);
  return next === -1 ? undefined : next + 1;
}

/** Line starts evenly spread between two offsets, for the pages a long change runs over. */
function linesBetween(text: string, from: number, to: number): number[] {
  const starts: number[] = [];
  for (
    let at = text.indexOf('\n', from);
    at !== -1 && at + 1 < to;
    at = text.indexOf('\n', at + 1)
  ) {
    starts.push(at + 1);
  }
  if (starts.length <= PAGE_SAMPLES) return starts;
  const step = starts.length / PAGE_SAMPLES;
  return Array.from({ length: PAGE_SAMPLES }, (_, i) => starts[Math.floor(i * step)]!);
}

/** Line boxes without the 1-point specks SyncTeX gives for vertical material (all, if only those). */
function withoutSpecks(rects: PdfRect[]): PdfRect[] {
  const real = rects.filter((rect) => rect.w > 1 && rect.h > 1);
  return real.length > 0 ? real : rects;
}

/** A margin mark beside a line's boxes, where text was deleted (or will be inserted). */
function marginMark(rects: readonly PdfRect[]): PdfRect[] {
  const left = rects.reduce((best, rect) => (rect.x < best.x ? rect : best), rects[0]!);
  return [{ x: Math.max(2, left.x - 14), y: left.y, w: 6, h: Math.max(8, left.h) }];
}

/**
 * Each pending suggestion's changes on the PDF on screen (KF D22): on a Proposed PDF, the inserted
 * text in the text it compiled (a margin mark where text was deleted); on any other, the Original
 * text it changes (a margin mark where text is to be inserted). Each carries what it changes and
 * the comments it answers.
 */
async function suggestionChanges(
  revisions: readonly Revision[],
  opts: ResolveOverlaysOptions,
): Promise<SuggestionChange[]> {
  const names = new ShownNames(opts.state);
  const answers = (revision: Revision) =>
    revision.commentIds
      .map((id) => opts.state.comments.get(id))
      .filter(
        (comment): comment is Comment => comment !== undefined && comment.status !== 'deleted',
      )
      .map((comment) => ({
        commentId: comment.commentId,
        shown: names.of(comment.commentId),
        body: typedWords(comment.body, comment.checkedQuote),
      }));
  const together = decidedTogether(opts.state);
  const kindOf = (inserted: string, deleted: string): PdfChangeMark['kind'] =>
    !inserted ? 'delete' : !deleted ? 'insert' : 'replace';
  const byId = new Map(revisions.map((revision) => [revision.revisionId, revision]));
  const out: SuggestionChange[] = [];
  /** Whose the words of one of its edits are, so the mark has their colours. */
  const writersAt = (
    revision: Revision,
    isEdit: (op: Revision['sourceOps'][number]) => boolean,
  ) => {
    const changes = changesOf(revision, opts.state.batches.get(revision.batchId), names);
    const { writers } = changes[revision.sourceOps.findIndex(isEdit)] ?? {};
    return writers ? { writers } : {};
  };
  if (opts.proposed) {
    for (const span of opts.proposed.spans) {
      const revision = byId.get(span.revisionId);
      const text = opts.proposed.proposedText.get(span.relPath);
      const op =
        revision?.sourceOps.find((candidate) => candidate.relPath === span.relPath) ??
        revision?.sourceOps[0];
      if (!revision || !op || text === undefined) continue;
      const mark: PdfChangeMark = {
        kind: span.kind,
        ...(span.inserted ? { inserted: span.inserted } : {}),
        ...(span.deleted ? { deleted: span.deleted } : {}),
        ...writersAt(
          revision,
          (edit) =>
            edit.relPath === span.relPath &&
            edit.replacement === span.inserted &&
            edit.expectedOriginal === span.deleted,
        ),
        answers: answers(revision),
        ...(together.has(revision.revisionId) ? { alsoOthers: true } : {}),
      };
      out.push(
        changeOn(revision, op, mark, { relPath: span.relPath, from: span.from, to: span.to, text }),
      );
    }
    return out;
  }
  const texts = new Map<string, Promise<string | undefined>>();
  for (const revision of revisions) {
    for (const op of revision.sourceOps) {
      if (!texts.has(op.relPath)) {
        texts.set(op.relPath, sourceTextOf(opts, op.relPath));
      }
      const text = await texts.get(op.relPath)!;
      if (text === undefined) continue;
      const mark: PdfChangeMark = {
        kind: kindOf(op.replacement, op.expectedOriginal),
        ...(op.replacement ? { inserted: op.replacement } : {}),
        ...(op.expectedOriginal ? { deleted: op.expectedOriginal } : {}),
        ...writersAt(revision, (edit) => edit === op),
        answers: answers(revision),
        ...(together.has(revision.revisionId) ? { alsoOthers: true } : {}),
      };
      out.push(
        changeOn(revision, op, mark, {
          relPath: op.relPath,
          from: op.from,
          to: op.to,
          text,
          own: true,
        }),
      );
    }
  }
  return out;
}

/** A change shown at `[from, to)` of `text` (its own file's text when `own`, else given). */
function changeOn(
  revision: Revision,
  op: Revision['sourceOps'][number],
  mark: PdfChangeMark,
  at: { relPath: string; from: number; to: number; text: string; own?: boolean },
): SuggestionChange {
  const { relPath, from, to, text } = at;
  const lookup = (offset: number): Lookup =>
    at.own ? { relPath, offset } : { relPath, offset, text };
  const gap = to <= from;
  // A change over several lines: its lines between too (some up to PAGE_SAMPLES), for its pages.
  const between = gap ? [] : linesBetween(text, from, to);
  const start = lookup(from);
  const end = lookup(Math.max(from, to - 1));
  const fallbacks = () => {
    const shown = preambleShownAt(text, from);
    return (shown !== undefined ? [shown] : nearbyLineStarts(text, from)).map(lookup);
  };
  const startBox = (found: (at: Lookup) => ResolvedPdfTarget | null) =>
    found(start) ??
    fallbacks()
      .map(found)
      .find((box): box is ResolvedPdfTarget => box !== null) ??
    null;
  return {
    revision,
    op,
    mark,
    shownText: gap ? '' : text.slice(from, to),
    first: () => (gap ? [start] : [start, end]),
    then: (found) => [...(found(start) ? [] : fallbacks()), ...between.map(lookup)],
    place: (found) => {
      const first = startBox(found);
      if (!first) return [];
      if (gap) {
        return [
          { page: first.page, rects: marginMark(first.rects), oversized: false, margin: true },
        ];
      }
      // Each page the changed text is on (its start, its lines between, its end), its lines' boxes.
      const byPage = new Map<number, { rects: PdfRect[]; oversized: boolean }>();
      for (const box of [first, ...between.map((offset) => found(lookup(offset))), found(end)]) {
        if (!box) continue;
        const page = byPage.get(box.page) ?? { rects: [], oversized: false };
        const seen = new Set(page.rects.map((r) => `${r.x}:${r.y}:${r.w}`));
        page.rects.push(...box.rects.filter((r) => !seen.has(`${r.x}:${r.y}:${r.w}`)));
        page.oversized ||= box.oversized;
        byPage.set(box.page, page);
      }
      return [...byPage]
        .sort(([a], [b]) => a - b)
        .map(([page, { rects, oversized }]) => ({
          page,
          rects: withoutSpecks(rects),
          oversized,
          margin: false,
        }));
    },
  };
}

/** Whether a comment is on a picture, not on words: `oversized` is how SyncTeX sees a picture. */
function isOnPicture(comment: Comment, oversized: boolean): boolean {
  const spot = comment.anchor.historical.pdf;
  if (spot) return Boolean(spot.isPoint || spot.isRegion || !spot.selectedText);
  return oversized && picturesNamedIn(anchorSpan(comment.anchor).quote ?? '').length > 0;
}

/**
 * Where a comment on a picture is on this PDF's `page`: the same part of it as on the PDF it was
 * made on. With that PDF gone, the place it had when a picture is still there, else the whole
 * picture nearest to `found`. Undefined when the comment is on no picture.
 */
async function placeOnPicture(
  comment: Comment,
  page: number,
  found: readonly PdfRect[],
  opts: ResolveOverlaysOptions,
): Promise<PdfPlace | undefined> {
  const now = await picturesOn(opts.pdfPath!, opts.pdfBuildHash, page, opts);
  if (now.length === 0) return undefined;
  const spot = comment.anchor.historical.pdf;
  const place = spot && { rects: spot.rects, ...(spot.point ? { point: spot.point } : {}) };
  const file = spot && commentedPdfFile(opts.projectRoot, spot, opts.state);
  const before = file ? await picturesOn(file, spot.pdfBuildHash, spot.page, opts) : [];
  if (place && before.length > 0) return placeOnSamePicture(place, before, now);
  if (picturesNamedIn(anchorSpan(comment.anchor).quote ?? '').length === 0) return undefined;
  if (place && spot.page === page && placeOnSamePicture(place, now, now)) return place;
  const at = found[0]!;
  const away = (rect: PdfRect) => Math.abs(rect.x - at.x) + Math.abs(rect.y - at.y);
  const nearest = [...now].sort((a, b) => away(a) - away(b))[0]!;
  return {
    rects: [nearest],
    ...(spot?.point
      ? { point: { x: nearest.x + nearest.w / 2, y: nearest.y + nearest.h / 2 } }
      : {}),
  };
}

/** The pictures on a page of a PDF, read once; none when it cannot be read. */
function picturesOn(
  file: string,
  hash: string | undefined,
  page: number,
  opts: ResolveOverlaysOptions,
): Promise<PdfRect[]> {
  const key = `${hash ?? file}::${page}`;
  const known = opts.pictures?.get(key);
  if (known) return known;
  const read = (async () => {
    try {
      const bytes = await (opts.pdfBytes?.(file) ?? fs.promises.readFile(file));
      return bytes ? await picturesOnPdfPage(bytes, page) : [];
    } catch {
      return [];
    }
  })();
  opts.pictures?.set(key, read);
  return read;
}

/** Whether a comment's pin needs a SyncTeX position: no stored box on this PDF. */
function needsLookup(comment: Comment, pdfBuildHash: string | undefined): boolean {
  const storedPdf = comment.anchor.current.pdf ?? comment.anchor.historical.pdf;
  const hashMatches =
    Boolean(storedPdf) &&
    (!pdfBuildHash || !storedPdf?.pdfBuildHash || storedPdf.pdfBuildHash === pdfBuildHash);
  return !storedPdf?.rects?.length || !hashMatches;
}

/** Look positions up with SyncTeX, a few at a time; a build whose SyncTeX stalls is left. */
async function lookUp(
  wanted: Array<[string, Lookup]>,
  opts: ResolveOverlaysOptions,
  cache: Map<string, ResolvedPdfTarget | null>,
  build: string,
): Promise<void> {
  const texts = new Map<string, Promise<string | undefined>>();
  const textOf = (relPath: string) => {
    let text = texts.get(relPath);
    if (!text) {
      text = sourceTextOf(opts, relPath);
      texts.set(relPath, text);
    }
    return text;
  };
  let stalled = false;
  const queue = [...wanted];
  const worker = async () => {
    for (let item = queue.shift(); item && !stalled; item = queue.shift()) {
      const [key, { relPath, offset, text }] = item;
      const sourceText = text ?? (await textOf(relPath));
      if (sourceText === undefined) {
        cache.set(key, null);
        continue;
      }
      let timedOut = false;
      const resolved = await resolveSourceOffsetsToPdfBoxesAsync({
        projectRoot: opts.projectRoot,
        compileRoot: opts.compileRoot,
        shadowDir: opts.shadowDir,
        pdfPath: opts.pdfPath!,
        synctexPath: opts.synctexPath,
        relPath,
        offset,
        sourceText,
        ...(opts.synctexTimeoutMs ? { timeoutMs: opts.synctexTimeoutMs } : {}),
        onTimeout: () => {
          timedOut = true;
        },
      });
      if (timedOut) {
        if (!stalled) opts.onSynctexStalled?.(build);
        stalled = true;
        return;
      }
      cache.set(key, resolved);
    }
  };
  await Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, worker));
}

/** A source file's text, read as the caller reads files. */
const sourceTextOf = (opts: ResolveOverlaysOptions, relPath: string): Promise<string | undefined> =>
  opts.sourceText?.(relPath) ?? Promise.resolve(readSource(opts.projectRoot, relPath));

function readSource(projectRoot: string, relPath: string): string | undefined {
  const abs = path.resolve(projectRoot, relPath);
  try {
    return readPaperText(abs);
  } catch {
    return undefined;
  }
}
