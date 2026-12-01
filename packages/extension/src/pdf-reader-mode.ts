import type { Comment, NativePdfNote } from '@palimtex/core';
import type { PdfOverlayPin } from '@palimtex/webview-pdf';

/**
 * Reader mode (#11): a PDF PalimTeX does not build keeps its comments in the PDF itself.
 * These helpers present those notes to PDF View the same way project comments are shown.
 */
export function notesToComments(notes: readonly NativePdfNote[]): Comment[] {
  return notes.map((note) => {
    const at = note.modifiedAt ?? '';
    return {
      commentId: note.id,
      ...(note.kind === 'highlight' && !note.contents
        ? { annotationKind: 'highlight' as const }
        : {}),
      anchor: {
        anchorId: `PDF-${note.id}`,
        kind: 'pdf_only',
        historical: {
          pdf: {
            page: note.page,
            rects: note.rects,
            ...(note.quote ? { selectedText: note.quote } : {}),
            ...(note.kind === 'note' ? { isPoint: true } : {}),
          },
        },
        current: {
          status: 'pdf_only',
          confidence: 0,
          pdf: {
            page: note.page,
            rects: note.rects,
            ...(note.kind === 'note' ? { isPoint: true } : {}),
          },
        },
      },
      body: note.contents,
      author: { kind: 'human', name: note.author ?? 'unknown' },
      status: note.resolved ? 'resolved' : 'open',
      replies: note.replies.map((reply) => ({
        replyId: reply.id,
        actor: { kind: 'human' as const, name: reply.author ?? 'unknown' },
        body: reply.contents,
        at: reply.modifiedAt ?? '',
      })),
      linkedRevisionIds: [],
      conflictsWithCommentIds: [],
      createdAt: at,
      updatedAt: at,
    };
  });
}

export function notesToOverlays(notes: readonly NativePdfNote[]): PdfOverlayPin[] {
  return notes
    .filter((note) => note.rects.length > 0)
    .map((note) => ({
      id: note.id,
      kind:
        note.kind === 'highlight' && !note.contents ? ('highlight' as const) : ('comment' as const),
      page: note.page,
      rects: note.rects,
      status: note.resolved ? 'resolved' : 'open',
      anchorStatus: 'pdf_only' as const,
      label: note.contents,
      ...(note.author ? { author: note.author } : {}),
      ...(note.kind === 'note'
        ? {
            isPoint: true,
            point: {
              x: note.rects[0]!.x + note.rects[0]!.w / 2,
              y: note.rects[0]!.y + note.rects[0]!.h / 2,
            },
          }
        : {}),
    }));
}
