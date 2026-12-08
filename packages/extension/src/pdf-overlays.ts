import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type Comment,
  type ProjectedState,
  type ResolvedPdfTarget,
  anchorSpan,
  isChangingRevision,
  isClosedComment,
  isDoneTodo,
  isHighlightComment,
  isTodoComment,
  resolveSourceOffsetsToPdfBoxesAsync,
  suggestedTodoTypeOf,
  todoTypeLabel,
} from '@palimtex/core';
import type { PdfOverlayPin } from '@palimtex/webview-pdf';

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
  /** The comments to place (this PDF's document's); every comment in `state` when absent. */
  comments?: Iterable<Comment>;
  /** SyncTeX positions found before, by build and source position: only new ones are looked up. */
  cache?: Map<string, ResolvedPdfTarget | null>;
  /** A source file's text (VS Code reads it without blocking); default: read from disk. */
  sourceText?: (relPath: string) => Promise<string | undefined>;
  /** How long one SyncTeX lookup may take (core's default when absent). */
  synctexTimeoutMs?: number;
  /** SyncTeX of a build ran past the timeout: no more lookups on it this time (and named). */
  onSynctexStalled?: (build: string) => void;
  /** Builds whose SyncTeX stalled lately: none of their positions are looked up. */
  stalledBuilds?: ReadonlySet<string>;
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
  const hasPdf = Boolean(opts.pdfPath && fs.existsSync(opts.pdfPath));
  const boxCache = opts.cache ?? new Map<string, ResolvedPdfTarget | null>();
  const build = opts.pdfBuildHash ?? opts.pdfPath ?? '';
  const keyOf = (relPath: string, offset: number) => `${build}::${relPath}::${offset}`;
  const canLookUp = hasPdf && !opts.isRedline && Boolean(opts.pdfPath);

  const comments = [...(opts.comments ?? opts.state.comments.values())].filter(
    (comment) => comment.status !== 'deleted' && !isClosedComment(comment),
  );
  // Not one already in the file (KF D25): nothing left to mark.
  const revisions = [...opts.state.revisions.values()].filter(isChangingRevision);

  // The source positions to look up: those not found before on this build.
  const wanted = new Map<string, { relPath: string; offset: number }>();
  const want = (relPath: string, from: number, to: number | undefined) => {
    for (const offset of to === undefined || to <= from ? [from] : [from, Math.max(from, to - 1)]) {
      const key = keyOf(relPath, offset);
      if (!boxCache.has(key)) wanted.set(key, { relPath, offset });
    }
  };
  if (canLookUp && !opts.stalledBuilds?.has(build)) {
    for (const comment of comments) {
      const { relPath, from, to } = anchorSpan(comment.anchor);
      if (relPath && from !== undefined && needsLookup(comment, opts.pdfBuildHash)) {
        want(relPath, from, to);
      }
    }
    for (const rev of revisions) {
      const op = rev.sourceOps[0];
      if (op) want(op.relPath, op.from, op.to);
    }
  }
  await lookUp([...wanted], opts, boxCache, build);

  const lookupSourceBox = (relPath: string, offset: number): ResolvedPdfTarget | null =>
    canLookUp ? (boxCache.get(keyOf(relPath, offset)) ?? null) : null;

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
    const { relPath, from, to, quote } = anchorSpan(comment.anchor);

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

    const isPoint = Boolean(storedPdf?.isPoint);
    const point = storedPdf?.point;

    pins.push({
      id: comment.commentId,
      kind: isHighlightComment(comment) ? 'highlight' : 'comment',
      page,
      rects,
      status: comment.status,
      anchorStatus: comment.anchor.current.status,
      confidence: comment.anchor.current.confidence,
      candidateCount: comment.anchor.current.candidateCount,
      label: comment.body,
      author: comment.externalPdfProvenance?.externalAuthor ?? comment.author.name,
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
    });
  }

  for (const rev of revisions) {
    const op = rev.sourceOps[0];
    if (!op) continue;
    const box = lookupSourceSpan(op.relPath, op.from, op.to);
    if (!box) continue;

    pins.push({
      id: rev.revisionId,
      kind: 'revision',
      page: box.page,
      rects: box.rects,
      status: rev.status,
      label: rev.explanation || op.replacement || rev.revisionId,
      relPath: op.relPath,
      from: op.from,
      to: op.to,
      batchId: rev.batchId,
      oversized: box.oversized,
      approximate: true,
      ...(op.expectedOriginal.trim() ? { quote: op.expectedOriginal } : {}),
    });
  }

  return pins;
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
  wanted: Array<[string, { relPath: string; offset: number }]>,
  opts: ResolveOverlaysOptions,
  cache: Map<string, ResolvedPdfTarget | null>,
  build: string,
): Promise<void> {
  const texts = new Map<string, Promise<string | undefined>>();
  const textOf = (relPath: string) => {
    let text = texts.get(relPath);
    if (!text) {
      text = opts.sourceText
        ? opts.sourceText(relPath)
        : Promise.resolve(readSource(opts.projectRoot, relPath));
      texts.set(relPath, text);
    }
    return text;
  };
  let stalled = false;
  const queue = [...wanted];
  const worker = async () => {
    for (let item = queue.shift(); item && !stalled; item = queue.shift()) {
      const [key, { relPath, offset }] = item;
      const sourceText = await textOf(relPath);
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

function readSource(projectRoot: string, relPath: string): string | undefined {
  const abs = path.resolve(projectRoot, relPath);
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return undefined;
  }
}
