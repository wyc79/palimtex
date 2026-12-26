import type { Comment, NativePdfNote } from '@palimtex/core';
import type { PdfOverlayPin, PdfWebviewToHostMessage } from '@palimtex/webview-pdf';
import { pinWords, todoPinFields } from './pdf-overlays.js';
import type { SidebarPdfNoteMessage } from './sidebar/protocol.js';

/**
 * Reader mode (#11): a PDF PalimTeX does not build keeps its comments in the PDF itself.
 * These helpers present those notes to PDF View the same way project comments are shown.
 */
export function notesToComments(notes: readonly NativePdfNote[]): Comment[] {
  return notes.map((note) => {
    const at = note.modifiedAt ?? '';
    return {
      commentId: note.id,
      ...(note.todo
        ? {
            annotationKind: 'todo' as const,
            ...(note.todo.type ? { todoType: note.todo.type } : {}),
          }
        : note.kind === 'highlight' && !note.contents
          ? { annotationKind: 'highlight' as const }
          : {}),
      ...(note.suggestedTodoType ? { suggestedTodoType: note.suggestedTodoType } : {}),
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

export function notesToOverlays(notes: readonly NativePdfNote[], me?: string): PdfOverlayPin[] {
  const comments = new Map(notesToComments(notes).map((c) => [c.commentId, c]));
  // A resolved note is listed in the sidebar, not drawn (KF D10).
  return notes
    .filter((note) => note.rects.length > 0 && !note.resolved)
    .map((note) => ({
      id: note.id,
      // The PDF's own number for it means nothing to anybody.
      shown: note.author ?? 'Note',
      kind:
        note.kind === 'highlight' && !note.contents && !note.todo
          ? ('highlight' as const)
          : ('comment' as const),
      ...todoPinFields(comments.get(note.id)!),
      page: note.page,
      rects: note.rects,
      status: note.resolved ? 'resolved' : 'open',
      anchorStatus: 'pdf_only' as const,
      label: note.contents,
      ...(note.author ? { author: note.author } : {}),
      ...pinWords(comments.get(note.id)!, me),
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

/**
 * A sidebar action on a reader-mode PDF's note, as the PDF View message that saves it into the
 * PDF (the same path the view's own comment box takes).
 */
export function readerMessageFor(
  msg: Exclude<SidebarPdfNoteMessage, { type: 'comment.locate' }>,
): PdfWebviewToHostMessage {
  switch (msg.type) {
    case 'comment.reply':
      return { type: 'pdf.commentReply', commentId: msg.commentId, body: msg.body };
    case 'comment.edit':
      return { type: 'pdf.commentEdit', commentId: msg.commentId, body: msg.body };
    case 'comment.promote':
      return { type: 'pdf.promoteHighlight', commentId: msg.commentId, body: msg.body };
    case 'comment.resolve':
      return { type: 'pdf.commentResolve', commentId: msg.commentId };
    case 'comment.reopen':
      return { type: 'pdf.commentReopen', commentId: msg.commentId };
    case 'comment.delete':
      return { type: 'pdf.commentDelete', commentId: msg.commentId };
    case 'comment.makeTodo':
      return {
        type: 'pdf.makeTodo',
        commentId: msg.commentId,
        ...(msg.todoType ? { todoType: msg.todoType } : {}),
      };
    case 'bulk':
      return { type: 'pdf.bulk', action: msg.action, ids: msg.ids };
  }
}
