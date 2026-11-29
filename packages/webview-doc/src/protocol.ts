import type {
  AssetOp,
  BatchConflict,
  Comment,
  ProposeRevisionItemInput,
  Revision,
  RevisionBatch,
  SourceOp,
} from '@palimtex/core';

export type EditorMode = 'editing' | 'suggesting' | 'reviewing';
export type ViewMode = 'redline' | 'clean_proposed';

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
    }
  | {
      type: 'state.update';
      comments: Comment[];
      revisions: Revision[];
      batches: RevisionBatch[];
      conflicts: BatchConflict[];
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
    };

export type WebviewToHostMessage =
  | { type: 'ready' }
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
      type: 'comment.create';
      relPath: string;
      from: number;
      to: number;
      body: string;
    }
  | { type: 'revision.accept'; revisionIds: string[]; reason?: string }
  | { type: 'revision.reject'; revisionId: string; reason?: string }
  | { type: 'batch.accept'; batchId: string; reason?: string }
  | { type: 'figure.pickExisting'; requestId: string }
  | { type: 'figure.importLocal'; requestId: string; targetRelPath?: string }
  | { type: 'source.jumpToOffset'; relPath: string; offset: number }
  | { type: 'outline.openFile'; relPath: string; offset?: number }
  | { type: 'undo.request' }
  | { type: 'redo.request' };
