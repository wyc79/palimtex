import type {
  AssetOp,
  BatchConflict,
  Comment,
  LatexProjectIndex,
  ProposeRevisionItemInput,
  Revision,
  RevisionBatch,
  SourceOp,
} from '@palimtex/core';

export type EditorMode = 'editing' | 'suggesting' | 'reviewing';
export type ViewMode = 'redline' | 'clean_proposed';
export type EditorCommandName = 'toggleBold' | 'toggleItalic' | 'toggleUnderline' | 'undo' | 'redo';

export type SuggestSyncAction =
  | {
      action: 'propose';
      batchName: string;
      revisions: ProposeRevisionItemInput[];
    }
  | {
      action: 'supersede';
      oldRevisionIds: string[];
      batchName: string;
      revisions: ProposeRevisionItemInput[];
      reason?: string;
    }
  | {
      action: 'reject';
      revisionId: string;
      reason?: string;
    };

export interface OutlineHeading {
  level: number;
  title: string;
  from: number;
  to: number;
}

export interface OutlineFile {
  relPath: string;
  headings: OutlineHeading[];
}

export type HostToWebviewMessage =
  | {
      type: 'document.load';
      relPath: string;
      text: string;
      baseSha256: string;
      mode: EditorMode;
      viewMode: ViewMode;
      outline: OutlineFile[];
      comments: Comment[];
      revisions: Revision[];
      batches: RevisionBatch[];
      conflicts: BatchConflict[];
      imageUris?: Record<string, string>;
      /** Proposed images that pending suggestions add or replace, by include target. */
      pendingImageUris?: Record<string, string>;
      inputContents?: Record<string, { relPath: string; text: string }>;
      renderOutputDir?: string;
      latexIndex?: LatexProjectIndex;
    }
  | {
      type: 'state.update';
      comments: Comment[];
      revisions: Revision[];
      batches: RevisionBatch[];
      conflicts: BatchConflict[];
      imageUris?: Record<string, string>;
      /** Proposed images that pending suggestions add or replace, by include target. */
      pendingImageUris?: Record<string, string>;
      inputContents?: Record<string, { relPath: string; text: string }>;
      renderOutputDir?: string;
      latexIndex?: LatexProjectIndex;
    }
  | {
      type: 'latex.index';
      index: LatexProjectIndex;
    }
  | {
      type: 'mode.set';
      mode: EditorMode;
    }
  | {
      type: 'viewMode.set';
      viewMode: ViewMode;
    }
  | {
      type: 'external.conflict';
      relPath: string;
      message: string;
      conflictingRevisionIds: string[];
    }
  | {
      type: 'asset.picked';
      requestId: string;
      assetOp: AssetOp;
    }
  | {
      type: 'images.listed';
      images: string[];
    }
  | {
      type: 'pdf.rendered';
      ok: boolean;
      hasWarnings?: boolean;
      pdfPath?: string;
      outputDir?: string;
      mode: 'canonical' | 'proposed';
      durationMs: number;
      message: string;
    }
  | {
      type: 'pdf.outputDir';
      outputDir: string;
    }
  | {
      type: 'editor.command';
      command: EditorCommandName;
    }
  | {
      type: 'reveal.range';
      relPath: string;
      from?: number;
      to?: number;
      commentId?: string;
      revisionId?: string;
    }
  /**
   * Add To-do (right-click menu or command palette): open the comment box on the selection, or
   * at the spot last right-clicked, with the To-do switch on and this type (`custom` for own words).
   */
  | { type: 'todo.compose'; todoType?: string };

export type WebviewToHostMessage =
  | { type: 'ready' }
  | { type: 'mode.changed'; mode: EditorMode }
  | { type: 'viewMode.changed'; viewMode: ViewMode }
  | { type: 'edit.applyOps'; ops: SourceOp[] }
  | {
      type: 'suggest.propose';
      batchName: string;
      revisions: ProposeRevisionItemInput[];
    }
  | {
      type: 'suggest.supersede';
      oldRevisionId: string;
      batchName: string;
      revisions: ProposeRevisionItemInput[];
    }
  | {
      type: 'suggest.sync';
      ops: SuggestSyncAction[];
    }
  | {
      type: 'comment.create';
      relPath: string;
      from: number;
      to: number;
      body: string;
      /** Saved as a to-do (the comment box's To-do switch). */
      todo?: { type?: string };
    }
  | { type: 'comment.makeTodo'; commentId: string; todoType?: string }
  /** A to-do's checkbox: done (resolved) or open again. */
  | { type: 'comment.resolve'; commentId: string }
  | { type: 'comment.reopen'; commentId: string }
  | { type: 'comment.edit'; commentId: string; body: string }
  | { type: 'comment.delete'; commentId: string }
  | { type: 'comment.reanchor'; commentId: string; relPath: string; from: number; to: number }
  | { type: 'comment.dictate' }
  | {
      type: 'review.bulk';
      action: 'resolveComments' | 'deleteComments' | 'acceptSuggestions' | 'rejectSuggestions';
      ids: string[];
    }
  | { type: 'revision.accept'; revisionIds: string[]; reason?: string }
  | { type: 'revision.reject'; revisionId: string; reason?: string }
  | {
      type: 'revision.amend';
      revisionId: string;
      sourceOps: SourceOp[];
      explanation?: string;
      reason?: string;
    }
  | { type: 'batch.accept'; batchId: string; reason?: string }
  | { type: 'latex.requestIndex' }
  | { type: 'images.list' }
  | { type: 'figure.pickExisting'; requestId: string }
  | { type: 'figure.importLocal'; requestId: string; targetRelPath?: string }
  | {
      type: 'figure.insertExisting';
      relPath: string;
      insertOffset: number;
      existingRelPath: string;
      caption: string;
      label?: string;
      width?: string;
      placement?: string;
    }
  | {
      type: 'figure.dropImage';
      requestId: string;
      relPath: string;
      insertOffset: number;
      fileName: string;
      dataBase64: string;
      caption: string;
      label?: string;
      width?: string;
      placement?: string;
    }
  | {
      type: 'figure.updateCard';
      relPath: string;
      blockFrom: number;
      blockTo: number;
      spec: {
        imageRelPath: string;
        width?: string;
        placement?: string;
        caption: string;
        label?: string;
      };
    }
  | { type: 'source.jumpToOffset'; relPath: string; offset: number }
  | { type: 'outline.openFile'; relPath: string; offset?: number }
  | { type: 'pdf.render'; mode?: 'canonical' | 'proposed' }
  | { type: 'pdf.chooseOutputDir' }
  | {
      type: 'pdf.showAtOffset';
      relPath: string;
      offset: number;
      commentId?: string;
      revisionId?: string;
    }
  | { type: 'undo.request' }
  | { type: 'redo.request' };
