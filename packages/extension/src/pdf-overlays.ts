import * as fs from 'node:fs';
import {
  type Comment,
  type ProjectedState,
  type ResolvedPdfTarget,
  anchorSpan,
  isActiveRevision,
  isClosedComment,
  isDoneTodo,
  isHighlightComment,
  isTodoComment,
  resolveSourceOffsetsToPdfBoxes,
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
  cache?: Map<string, ResolvedPdfTarget | null>;
}

/**
 * Resolve all active comments and pending revisions into page-level `PdfOverlayPin` entries
 * using SyncTeX forward lookup (with per-build caching) and stored PDF coordinates. Resolved
 * comments (done to-dos too) and settled suggestions are not drawn: the sidebar's Resolved
 * group lists them and shows each where it was for a moment when clicked (KF D10).
 */
export function resolvePdfOverlaysForState(opts: ResolveOverlaysOptions): PdfOverlayPin[] {
  const pins: PdfOverlayPin[] = [];
  const hasPdf = Boolean(opts.pdfPath && fs.existsSync(opts.pdfPath));
  const boxCache = opts.cache ?? new Map<string, ResolvedPdfTarget | null>();

  const lookupSourceBox = (relPath: string, offset: number): ResolvedPdfTarget | null => {
    if (!hasPdf || opts.isRedline || !opts.pdfPath) return null;
    const key = `${opts.pdfBuildHash ?? opts.pdfPath}::${relPath}::${offset}`;
    if (boxCache.has(key)) {
      return boxCache.get(key) ?? null;
    }
    const resolved = resolveSourceOffsetsToPdfBoxes({
      projectRoot: opts.projectRoot,
      compileRoot: opts.compileRoot,
      shadowDir: opts.shadowDir,
      pdfPath: opts.pdfPath,
      synctexPath: opts.synctexPath,
      relPath,
      offset,
    });
    boxCache.set(key, resolved);
    return resolved;
  };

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

  for (const comment of opts.comments ?? opts.state.comments.values()) {
    if (comment.status === 'deleted' || isClosedComment(comment)) continue;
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

  for (const rev of opts.state.revisions.values()) {
    if (!isActiveRevision(rev)) continue;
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
