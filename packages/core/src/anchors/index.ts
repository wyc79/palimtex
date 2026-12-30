import {
  type SourceOp,
  type ToldApart,
  findAllOccurrences,
  isOtherCopy,
  isToldOtherwise,
  locateTextAnchor,
  mapThroughOps,
  toldApart,
} from '../source/ops.js';
import { wordChanges } from '../source/edit-history.js';
import { type CompareWork, LongEdit, type Replaced } from '../source/long-edits.js';
import { partition } from '../source/partition.js';
import { BYTE_ORDER_MARK, comparableLetters, withoutMark } from '../util/encoding.js';
import { sha256 } from '../util/hash.js';
import { anchorSpan } from './span.js';

export { anchorSpan, type AnchorSpan } from './span.js';

export type AnchorKind = 'source_range' | 'source_block' | 'pdf_region' | 'pdf_only';

export type AnchorStatus = 'valid' | 'rebased' | 'ambiguous' | 'orphaned' | 'deleted' | 'pdf_only';

export interface PdfRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AnchorHistoricalPdf {
  page: number;
  rects: PdfRect[];
  pdfBuildHash?: string;
  buildId?: string;
  sourceSnapshotId?: string;
  buildPublishedAt?: string;
  createdAt?: string;
  /** Confidence of the PDF → source mapping (0 when nothing in the source was matched). */
  mappingConfidence?: number;
  /**
   * How the PDF relates to a recorded PalimTeX build: `exact` (viewer knew the build),
   * `hash_unique` (matched one build by hash), `untracked` (no build has this PDF, e.g. a
   * PDF rendered elsewhere), or `legacy_unknown` (older records, or several matches).
   */
  buildAssociation?: 'exact' | 'hash_unique' | 'untracked' | 'legacy_unknown';
  /** The PDF the comment was made on: project-relative, or absolute outside the project. */
  pdfRelPath?: string;
  /** The document the PDF is of: its root `.tex`, project-relative (main text or supplement). */
  document?: string;
  selectedText?: string;
  /** Text near a point or inside an empty region (e.g. a figure's legend or caption). */
  nearbyText?: string;
  point?: { x: number; y: number };
  isPoint?: boolean;
  /** A drawn box rather than a text selection. */
  isRegion?: boolean;
}

export interface AnchorCurrentPdf {
  page: number;
  rects: PdfRect[];
  pdfBuildHash?: string;
  pdfRelPath?: string;
  /** The document the PDF is of (recorded, or inferred later for older comments). */
  document?: string;
  point?: { x: number; y: number };
  isPoint?: boolean;
}

export interface AnchorHistorical extends ToldApart {
  relPath?: string;
  fileId?: string;
  baseSha256?: string;
  from?: number;
  to?: number;
  quote?: string;
  prefix?: string;
  suffix?: string;
  sectionId?: string;
  astPath?: string;
  pdf?: AnchorHistoricalPdf;
}

export interface AnchorCurrent extends ToldApart {
  relPath?: string;
  from?: number;
  to?: number;
  status: AnchorStatus;
  confidence: number;
  candidateCount?: number;
  baseSha256?: string;
  quote?: string;
  prefix?: string;
  suffix?: string;
  pdf?: AnchorCurrentPdf;
}

export interface Anchor {
  anchorId: string;
  kind: AnchorKind;
  historical: AnchorHistorical;
  current: AnchorCurrent;
}

/** How much of the text on each side of its words an anchor keeps. */
const CONTEXT = 40;
/** How much of it must still be there for the words to be taken as in place. */
const NEAR = 16;
/** The confidence of words found again with the same text around them. */
const FOUND = 0.95;

/**
 * Find the nearest enclosing section heading/label preceding `offset` in a `.tex` file.
 */
export function findEnclosingSectionId(text: string, offset: number): string | undefined {
  const blocks = partition(text);
  let lastSection: string | undefined;
  for (const b of blocks) {
    if (b.from > offset) break;
    if (b.kind === 'heading') {
      const m = b.raw.match(/\{([^{}]+)\}/);
      if (m?.[1]) {
        lastSection = m[1].trim();
      }
    } else if (b.kind === 'command' && b.meta.latexCmd === 'label') {
      const m = b.raw.match(/\\label\s*\{([^}]+)\}/);
      if (m?.[1] && m[1].startsWith('sec:')) {
        lastSection = m[1].trim();
      }
    }
  }
  return lastSection;
}

export function createSourceAnchor(
  anchorId: string,
  relPath: string,
  text: string,
  from: number,
  to: number,
  opts: { sectionId?: string; kind?: 'source_range' | 'source_block'; fileId?: string } = {},
): Anchor {
  const clampedFrom = Math.max(0, Math.min(from, text.length));
  const clampedTo = Math.max(clampedFrom, Math.min(to, text.length));
  const quote = text.slice(clampedFrom, clampedTo);
  const prefix = text.slice(Math.max(0, clampedFrom - CONTEXT), clampedFrom);
  const suffix = text.slice(clampedTo, Math.min(text.length, clampedTo + CONTEXT));
  const told = toldApart(text, clampedFrom, [prefix, quote, suffix]);
  const sectionId = opts.sectionId ?? findEnclosingSectionId(text, clampedFrom);

  return {
    anchorId,
    kind: opts.kind ?? 'source_range',
    historical: {
      relPath,
      fileId: opts.fileId,
      baseSha256: sha256(text),
      from: clampedFrom,
      to: clampedTo,
      quote,
      prefix,
      suffix,
      ...told,
      sectionId,
    },
    current: {
      relPath,
      from: clampedFrom,
      to: clampedTo,
      status: 'valid',
      confidence: 1.0,
      candidateCount: 1,
      baseSha256: sha256(text),
      quote,
      prefix,
      suffix,
      ...told,
    },
  };
}

/** An anchor on a document as a whole: on no words of it, so there are none to follow or lose. */
export function createDocumentAnchor(anchorId: string, relPath: string): Anchor {
  return {
    anchorId,
    kind: 'source_block',
    historical: { relPath },
    current: { relPath, status: 'valid', confidence: 1 },
  };
}

/** Whether an anchor is on a document as a whole ({@link createDocumentAnchor}). */
export function isOnWholeDocument(anchor: Anchor): boolean {
  const { from, quote } = lastPlace(anchor);
  return from === undefined && quote === undefined && anchor.current.status === 'valid';
}

/**
 * Build a source anchor from 1-based line numbers (useful for CLI/terminal workflows).
 */
export function anchorFromLineRange(
  anchorId: string,
  relPath: string,
  text: string,
  startLine: number,
  endLine = startLine,
): Anchor {
  const lines = text.split(/(?<=\n)/);
  const s = Math.max(1, startLine);
  const e = Math.max(s, Math.min(endLine, Math.max(1, lines.length)));

  let offset = 0;
  let from = 0;
  let to = text.length;
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const len = lines[i]!.length;
    if (lineNo === s) from = offset;
    if (lineNo === e) {
      to = offset + len;
      break;
    }
    offset += len;
  }
  // Trim trailing newline from quote so inline edits/rebasing don't depend on trailing EOL.
  while (to > from && (text[to - 1] === '\n' || text[to - 1] === '\r')) {
    to -= 1;
  }
  return createSourceAnchor(anchorId, relPath, text, from, to, { kind: 'source_block' });
}

export function createPdfOnlyAnchor(
  anchorId: string,
  pdf: AnchorHistoricalPdf,
  opts: { sectionId?: string } = {},
): Anchor {
  const base = createPdfAnchor(anchorId, 'pdf_only', pdf);
  if (opts.sectionId) {
    base.historical.sectionId = opts.sectionId;
  }
  return base;
}

function currentPdfOf(pdf: AnchorHistoricalPdf): AnchorCurrentPdf {
  return {
    page: pdf.page,
    rects: pdf.rects,
    pdfBuildHash: pdf.pdfBuildHash,
    ...(pdf.pdfRelPath ? { pdfRelPath: pdf.pdfRelPath } : {}),
    ...(pdf.document ? { document: pdf.document } : {}),
    ...(pdf.point ? { point: pdf.point } : {}),
    ...(pdf.isPoint ? { isPoint: true } : {}),
  };
}

/**
 * Record which document's PDF a PDF anchor is on (and the PDF file, when it was not known)
 * in `anchor.current`; `anchor.historical` stays as it was made.
 */
export function withPdfDocument(
  anchor: Anchor,
  found: { document: string; pdfRelPath?: string },
): Anchor {
  const pdf = anchor.current.pdf ?? (anchor.historical.pdf && currentPdfOf(anchor.historical.pdf));
  if (!pdf) return anchor;
  const pdfRelPath = pdf.pdfRelPath ?? anchor.historical.pdf?.pdfRelPath ?? found.pdfRelPath;
  return {
    ...anchor,
    current: {
      ...anchor.current,
      pdf: { ...pdf, ...(pdfRelPath ? { pdfRelPath } : {}), document: found.document },
    },
  };
}

export function createPdfAnchor(
  anchorId: string,
  kind: 'pdf_region' | 'pdf_only',
  pdf: AnchorHistoricalPdf,
  sourceInfo?: { relPath: string; text: string; from: number; to: number; sectionId?: string },
): Anchor {
  if (kind === 'pdf_only' || !sourceInfo) {
    const historicalPdf = { ...pdf, mappingConfidence: pdf.mappingConfidence ?? 0 };
    return {
      anchorId,
      kind: 'pdf_only',
      historical: { pdf: historicalPdf },
      current: {
        status: 'pdf_only',
        // Same meaning as mappingConfidence: nothing in the source is matched.
        confidence: historicalPdf.mappingConfidence,
        pdf: currentPdfOf(pdf),
      },
    };
  }
  const base = createSourceAnchor(
    anchorId,
    sourceInfo.relPath,
    sourceInfo.text,
    sourceInfo.from,
    sourceInfo.to,
    { sectionId: sourceInfo.sectionId },
  );
  return {
    anchorId,
    kind: 'pdf_region',
    historical: {
      ...base.historical,
      pdf: { ...pdf, mappingConfidence: pdf.mappingConfidence ?? 1 },
    },
    current: {
      ...base.current,
      pdf: currentPdfOf(pdf),
    },
  };
}

/**
 * Rebase `anchor.current` against `liveText` without ever mutating `anchor.historical`: from the
 * words it was last placed on (followed through an accepted change, or moved by hand), else those
 * it was made on.
 */
export function rebaseAnchor(anchor: Anchor, liveText: string | null): Anchor {
  if (anchor.kind === 'pdf_only') {
    return {
      ...anchor,
      current: { ...anchor.current, status: 'pdf_only' },
    };
  }

  if (liveText === null) {
    return {
      ...anchor,
      current: {
        ...anchor.current,
        status: 'deleted',
        confidence: 0,
        candidateCount: 0,
      },
    };
  }

  if (isOnWholeDocument(anchor)) return anchor;
  const { from, to, quote, prefix, suffix, relPath, occurrence, otherCopies } = lastPlace(anchor);
  if (from === undefined || to === undefined || quote === undefined) {
    return {
      ...anchor,
      current: {
        ...anchor.current,
        status: 'orphaned',
        confidence: 0,
        candidateCount: 0,
      },
    };
  }

  const located = locateTextAnchor(
    liveText,
    from,
    to,
    quote,
    prefix ?? '',
    suffix ?? '',
    occurrence,
    otherCopies,
  );
  if (located.status === 'valid' || located.status === 'rebased') {
    return {
      ...anchor,
      current: {
        ...anchor.current,
        relPath,
        from: located.from,
        to: located.to,
        status: located.status,
        confidence: located.confidence,
        candidateCount: located.candidateCount,
      },
    };
  }
  if (located.status === 'ambiguous') {
    return {
      ...anchor,
      current: {
        ...anchor.current,
        relPath,
        from: undefined,
        to: undefined,
        status: 'ambiguous',
        confidence: 0,
        candidateCount: located.candidateCount,
      },
    };
  }
  return {
    ...anchor,
    current: {
      ...anchor.current,
      relPath,
      from: undefined,
      to: undefined,
      status: 'orphaned',
      confidence: 0,
      candidateCount: 0,
    },
  };
}

/**
 * The words an anchor was last placed on, with those around them; else those it was made on. 0.1
 * counted a file's byte-order mark as text: without it, the words are found where they are.
 */
function lastPlace(anchor: Anchor): Omit<AnchorHistorical, 'pdf'> {
  const place = recordedPlace(anchor);
  const { quote, prefix } = place;
  return quote?.startsWith(BYTE_ORDER_MARK) || prefix?.startsWith(BYTE_ORDER_MARK)
    ? { ...place, quote: withoutMark(quote ?? ''), prefix: withoutMark(prefix ?? '') }
    : place;
}

function recordedPlace(anchor: Anchor): Omit<AnchorHistorical, 'pdf'> {
  const { current, historical } = anchor;
  const { from, to, relPath = historical.relPath } = current;
  if (from === undefined || to === undefined) return historical;
  if (current.quote !== undefined) return { ...current, from, to, relPath };
  // Early versions kept the words once: they are the ones here when they are as long.
  return historical.quote?.length === to - from && relPath === historical.relPath
    ? { ...historical, from, to }
    : historical;
}

/** The words at `from..to` of `text`, between the text on each side of them that an anchor keeps. */
const wordsAt = (text: string, from: number, to: number): [string, string, string] => [
  text.slice(Math.max(0, from - CONTEXT), from),
  text.slice(from, to),
  text.slice(to, to + CONTEXT),
];

/** `anchor` on `from..to` of `text`: only its current place changes. */
function placedOn(
  anchor: Anchor,
  text: string,
  from: number,
  to: number,
  how: Pick<AnchorCurrent, 'status' | 'confidence'>,
): Anchor {
  const [prefix, quote, suffix] = wordsAt(text, from, to);
  const told = toldApart(text, from, [prefix, quote, suffix], anchor.current);
  const current: AnchorCurrent = {
    ...anchor.current,
    from,
    to,
    status: how.status,
    confidence: how.confidence,
    candidateCount: 1,
    baseSha256: sha256(text),
    quote,
    prefix,
    suffix,
  };
  delete current.occurrence;
  delete current.otherCopies;
  return {
    ...anchor,
    current: Object.assign(current, told),
  };
}

/**
 * `anchor` when its words are gone from `text`: nothing is marked (an empty range), `at` says
 * about where they were, and the words themselves are kept, to be found if they come back.
 */
function lostAt(anchor: Anchor, at: number): Anchor {
  const { quote, prefix, suffix, occurrence, otherCopies } = lastPlace(anchor);
  return {
    ...anchor,
    current: {
      ...anchor.current,
      from: at,
      to: at,
      quote,
      prefix,
      suffix,
      ...(occurrence ? { occurrence } : {}),
      ...(otherCopies ? { otherCopies } : {}),
      status: 'orphaned',
      confidence: 0,
      candidateCount: 0,
    },
  };
}

/** Whether an anchor has words of its own in the source to follow (not a PDF-only one). */
function hasPlace(anchor: Anchor): boolean {
  const { kind, current } = anchor;
  if (kind === 'pdf_only' || current.status === 'pdf_only' || current.from === undefined) {
    return false;
  }
  const { from, to, quote } = lastPlace(anchor);
  return Boolean(quote) && from === current.from && to === current.to;
}

/**
 * Where an anchor's words are in its file's text as it is now, however it was changed: the same
 * anchor when they are where it says, moved with them when they moved, on what is now between the
 * text that was around them when they were rewritten, else lost (`orphaned`, an empty range). One
 * with no place in the source yet stays as it is: a person chooses, or accepting places it.
 */
export function followAnchor(anchor: Anchor, live: string): Anchor {
  if (!hasPlace(anchor)) return anchor;
  const place = lastPlace(anchor) as AnchorHistorical & { from: number; to: number; quote: string };
  const { from, to, occurrence, otherCopies = [] } = place;
  const lost = anchor.current.status === 'orphaned';
  if (
    !occurrence &&
    live.slice(from, to) === place.quote &&
    isBetween(live, place) &&
    !isOtherCopy(live, from, place.quote, otherCopies)
  ) {
    if (otherCopies.length === 0) return anchor;
    const isAsTold = !isToldOtherwise(place, toldApart(live, from, wordsAt(live, from, to), place));
    return isAsTold ? anchor : placedOn(anchor, live, from, to, anchor.current);
  }

  const letters = comparableLetters(
    live,
    `${place.prefix ?? ''}${place.quote}${place.suffix ?? ''}`,
  );
  const text = letters(live);
  const quote = letters(place.quote);
  const prefix = letters(place.prefix ?? '');
  const suffix = letters(place.suffix ?? '');
  const { confidence } = anchor.current;

  if (occurrence && occurrence.total > 1) {
    const needleMatches = findAllOccurrences(text, prefix + quote + suffix);
    if (needleMatches.length < occurrence.total) {
      return lost ? anchor : lostAt(anchor, Math.min(from, text.length));
    }
    const matchAt = needleMatches[occurrence.index];
    if (
      !lost &&
      matchAt !== undefined &&
      matchAt + prefix.length === from &&
      live.slice(from, to) === place.quote &&
      isBetween(live, place)
    ) {
      return anchor;
    }
    if (needleMatches.length === occurrence.total && matchAt !== undefined) {
      const at = matchAt + prefix.length;
      const bestConfidence = prefix.length + suffix.length >= NEAR ? FOUND : 0.7;
      const how =
        !lost && (at === from || bestConfidence === FOUND)
          ? { status: anchor.current.status, confidence }
          : {
              status: 'rebased' as const,
              confidence: lost ? bestConfidence : Math.min(confidence, bestConfidence),
            };
      return placedOn(anchor, live, at, at + quote.length, how);
    }
  }

  const hits = findAllOccurrences(text, quote);
  const closest = (places: readonly number[]) =>
    closestInContext(text, places, quote.length, prefix, suffix, from);
  let best = closest(hits);
  // Another copy's words (KF D200): these are where as much around them is the same, or gone.
  const others = otherCopies.map((copy) => ({ ...copy, words: letters(copy.words) }));
  const isOther = (at: number) => isOtherCopy(text, at, quote, others);
  if (best && isOther(best.at)) {
    best = closest(hits.filter((at) => !isOther(at)));
    if (best?.confidence !== FOUND) best = undefined;
  }
  if (best) {
    const { at } = best;
    // Found with its surroundings, it is as sure of its words as it was; else it says less sure.
    const how =
      !lost && (at === from || best.confidence === FOUND)
        ? { status: anchor.current.status, confidence }
        : {
            status: 'rebased' as const,
            confidence: lost ? best.confidence : Math.min(confidence, best.confidence),
          };
    return placedOn(anchor, live, at, at + quote.length, how);
  }
  if (lost) return anchor;
  const before = onlyPlaceOf(text, prefix);
  const after = onlyPlaceOf(text, suffix);
  if (hits.length === 0 && before !== undefined && after !== undefined) {
    const start = before + prefix.length;
    const [first, last] = trimmed(text, start, after);
    if (first < last && last - first <= 2 * quote.length + 200) {
      return placedOn(anchor, live, first, last, { status: 'rebased', confidence: 0.5 });
    }
  }
  return lostAt(
    anchor,
    before !== undefined ? before + prefix.length : (after ?? Math.min(from, text.length)),
  );
}

/** Whether the text right around an anchor's place is what it was. */
function isBetween(
  text: string,
  place: { from: number; to: number; prefix?: string; suffix?: string },
): boolean {
  const { from, to, prefix = '', suffix = '' } = place;
  return (
    text.slice(Math.max(0, from - NEAR), from).endsWith(prefix.slice(-NEAR)) &&
    text.slice(to, to + NEAR).startsWith(suffix.slice(0, NEAR))
  );
}

/**
 * An anchor on `from..to` of `shown`, a file's text as an editor holds it, not all of it `saved`
 * (KF D135): on the same words in the saved file, for whoever reads that, when those lead back to
 * these; else as they are shown, where they are found once the file has them.
 */
export function createUnsavedAnchor(
  anchorId: string,
  relPath: string,
  { shown, saved }: { shown: string; saved: string },
  from: number,
  to: number,
  opts: Parameters<typeof createSourceAnchor>[5] = {},
): Anchor {
  const anchor = createSourceAnchor(anchorId, relPath, shown, from, to, opts);
  const { from: start, to: end } = followAnchor(anchor, saved).current;
  if (start === undefined || end === undefined || start === end) return anchor;
  const inFile = createSourceAnchor(anchorId, relPath, saved, start, end, opts);
  const { current } = followAnchor(inFile, shown);
  const isBack = current.from === anchor.current.from && current.to === anchor.current.to;
  return isBack && inFile.current.quote === anchor.current.quote ? inFile : anchor;
}

/** One step of a change to a file: ops made on its text together, and the text after them. */
export interface TextStep {
  ops: readonly SourceOp[];
  textAfter: string;
}

/**
 * `anchor` carried through changes made to its file's text (`steps`, as `applyRevisionOps` made
 * them, on `textBefore`): moved by what changed before it, and on the new words where its own
 * changed. Exact where `followAnchor`, which only sees the text after, has to look for words. In an
 * edit too long for that (KF D159) it is where the words beside it went, else where its own words
 * are found, else lost. `work`: what that may cost, shared by all that are carried together.
 */
export function carryAnchor(
  anchor: Anchor,
  textBefore: string,
  steps: readonly TextStep[],
  work = placingWork(),
): Anchor {
  const start = followAnchor(anchor, textBefore);
  const textAfter = steps.at(-1)?.textAfter;
  if (!hasPlace(start) || start.current.status === 'orphaned' || textAfter === undefined) {
    return textAfter === undefined ? start : followAnchor(start, textAfter);
  }
  let { from, to } = start.current as { from: number; to: number };
  let isLost = false;
  for (const step of steps) {
    const ops = [...step.ops]
      .sort((a, b) => a.from - b.from || a.to - b.to)
      .flatMap((op): readonly Replaced[] => {
        if (isLost || op.from >= to || op.to <= from) return [op];
        const words = changedWords(op, { from, to }, work);
        if ('changes' in words) return words.changes;
        isLost = true;
        return words.aboutThere;
      });
    // A change over its edge takes the edge with it; one beside it, or put in there, does not.
    const cut = (at: number) => ops.some((op) => op.from < at && at < op.to);
    const [nextFrom, nextTo] = [
      mapThroughOps(from, ops, cut(from) ? 'before' : 'after'),
      mapThroughOps(to, ops, cut(to) ? 'after' : 'before'),
    ];
    [from, to] = [nextFrom, Math.max(nextFrom, nextTo)];
  }
  if (isLost) return followAnchor(lostAt(start, from), textAfter);
  const { status, confidence } = start.current;
  if (textAfter.slice(from, to) !== lastPlace(start).quote)
    [from, to] = trimmed(textAfter, from, to);
  return from < to
    ? placedOn(start, textAfter, from, to, { status, confidence })
    : lostAt(start, from);
}

/** Each edit is compared once, however many comments are in it (KF D159). */
const comparedOps = new WeakMap<SourceOp, readonly Replaced[] | LongEdit>();
/** So many words may differ in one edit to be compared one by one: up to about a second. */
const MOST_COMPARED = 4000;
/** Past that, what placing the comments of one accept may cost: as much again, for all of them. */
export const placingWork = (): CompareWork => ({ left: MOST_COMPARED ** 2 });

/**
 * A replacement as the words that differ, so what stays the same in it keeps its place; of one too
 * long for that, those around `at`. Where nobody can tell where that went, about where it was.
 */
function changedWords(
  op: SourceOp,
  at: { from: number; to: number },
  work: CompareWork,
): { changes: readonly Replaced[] } | { aboutThere: readonly Replaced[] } {
  const { from: start, to: end, expectedOriginal: before, replacement: after } = op;
  if (!before || !after) return { changes: [op] };
  const inText = (changes: readonly Replaced[]) =>
    changes.map(({ from, to, replacement }) => ({
      from: start + from,
      to: start + to,
      replacement,
    }));
  let compared = comparedOps.get(op);
  if (!compared) {
    const all = wordChanges(before, after, MOST_COMPARED)?.changes.map(
      ({ from, removed, inserted }) => ({
        from,
        to: from + removed.length,
        replacement: inserted,
      }),
    );
    compared = all ? inText(all) : new LongEdit(before, after);
    comparedOps.set(op, compared);
  }
  if (!(compared instanceof LongEdit)) return { changes: compared };
  const changes = compared.around(at.from - start, at.to - start, work);
  if (changes) return { changes: inText(changes) };
  const place = Math.max(at.from - start, 0);
  const there = compared.near(place);
  return {
    aboutThere: [
      { from: start, to: start + place, replacement: after.slice(0, there) },
      { from: start + place, to: end, replacement: after.slice(there) },
    ],
  };
}

/** `from..to` without the white space at its ends. */
function trimmed(text: string, from: number, to: number): [number, number] {
  let [first, last] = [from, to];
  while (first < last && /\s/.test(text[first]!)) first += 1;
  while (last > first && /\s/.test(text[last - 1]!)) last -= 1;
  return [first, last];
}

/** Where `words` are in `text`, when that is one place and they are enough to tell. */
function onlyPlaceOf(text: string, words: string): number | undefined {
  if (words.trim().length < NEAR) return undefined;
  const hits = findAllOccurrences(text, words);
  return hits.length === 1 ? hits[0] : undefined;
}

/**
 * Of the places a quote is found, the one with the most of the same text around it, the nearest
 * to where it was among equals. A short quote needs some of that text: a word alone says little.
 */
function closestInContext(
  text: string,
  hits: readonly number[],
  length: number,
  prefix: string,
  suffix: string,
  was: number,
): { at: number; confidence: number } | undefined {
  let best: { at: number; same: number } | undefined;
  for (const at of hits) {
    let left = 0;
    while (left < prefix.length && text[at - 1 - left] === prefix.at(-1 - left)) left += 1;
    let right = 0;
    while (right < suffix.length && text[at + length + right] === suffix[right]) right += 1;
    const same = left + right;
    if (
      !best ||
      same > best.same ||
      (same === best.same && Math.abs(at - was) < Math.abs(best.at - was))
    ) {
      best = { at, same };
    }
  }
  if (!best || (length < NEAR && best.same < NEAR / 2)) return undefined;
  const confidence = best.same >= NEAR ? FOUND : hits.length === 1 ? 0.7 : 0.5;
  return { at: best.at, confidence };
}

/**
 * Older PDF-only records stored `current.confidence: 1` next to `mappingConfidence: 0`.
 * Read them with the single meaning used now (confidence of the source mapping).
 */
export function normalizeLegacyAnchor(anchor: Anchor): Anchor {
  if (anchor.kind !== 'pdf_only' || anchor.current.status !== 'pdf_only') return anchor;
  const confidence = anchor.historical.pdf?.mappingConfidence ?? 0;
  if (anchor.current.confidence === confidence) return anchor;
  return { ...anchor, current: { ...anchor.current, confidence } };
}

export type AnchorReliability =
  'exact' | 'mapped' | 'rebased' | 'ambiguous' | 'pdf_only' | 'orphaned' | 'deleted';

/** A compact answer to "where does this comment point?", for agents and lists. */
export interface AnchorLocation {
  reliability: AnchorReliability;
  confidence: number;
  source?: { relPath: string; from?: number; to?: number; quote?: string };
  pdf?: {
    relPath?: string;
    /** The root `.tex` of the document whose PDF it is. */
    document?: string;
    page: number;
    kind: 'text' | 'region' | 'point';
    quote?: string;
    nearbyText?: string;
    buildId?: string;
    buildAssociation?: AnchorHistoricalPdf['buildAssociation'];
    rects: PdfRect[];
  };
}

export function describeAnchorLocation(anchor: Anchor): AnchorLocation {
  const { current, historical } = anchor;
  const reliability: AnchorReliability =
    current.status === 'valid'
      ? current.confidence >= 0.999
        ? 'exact'
        : 'mapped'
      : current.status;
  const location: AnchorLocation = { reliability, confidence: current.confidence };
  const { relPath, from, to, quote } = anchorSpan(anchor);
  if (anchor.kind !== 'pdf_only' && relPath) {
    location.source = {
      relPath,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(quote ? { quote } : {}),
    };
  }
  const hp = historical.pdf;
  const pdf = current.pdf ?? hp;
  if (pdf) {
    const kind = pdf.isPoint ? 'point' : hp?.isRegion || !hp?.selectedText ? 'region' : 'text';
    const pdfRelPath = current.pdf?.pdfRelPath ?? hp?.pdfRelPath;
    const document = current.pdf?.document ?? hp?.document;
    location.pdf = {
      ...(pdfRelPath ? { relPath: pdfRelPath } : {}),
      ...(document ? { document } : {}),
      page: pdf.page,
      kind,
      ...(hp?.selectedText ? { quote: hp.selectedText } : {}),
      ...(hp?.nearbyText ? { nearbyText: hp.nearbyText } : {}),
      ...(hp?.buildId ? { buildId: hp.buildId } : {}),
      ...(hp?.buildAssociation ? { buildAssociation: hp.buildAssociation } : {}),
      rects: pdf.rects,
    };
  }
  return location;
}
