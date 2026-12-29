import type {
  AssetOp,
  Comment,
  CommentPicture,
  LatexProjectIndex,
  OutlineFile,
  OutlineHeading,
  ProposeRevisionItemInput,
  Revision,
  SourceOp,
  Writer,
} from '@palimtex/core';
import type { CommentDraft, SourceDraftAnchor } from './comment-box.js';
import type { PictureAddMessage, PictureAnswer, PictureOpenMessage } from './pictures.js';
import type { HeldText } from './suggested-text.js';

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
      /** Taken back with undo: as if it had never been made (KF D133). */
      takenBack?: boolean;
    };

/** What the host did with one `suggest.sync` (its `suggest.synced` reply, D9). */
export interface SuggestSyncReply {
  syncId: string;
  /** The suggestions it created, as stored. */
  created: Revision[];
  /** The suggestions it superseded or rejected. */
  settled: Array<{ revisionId: string; status: 'superseded' | 'rejected' }>;
  /** Which of its ops were not stored: the words they change are not in the saved file as it is. */
  refused?: number[];
  /** They were not because PalimTeX's records could not be written. */
  isFailed?: boolean;
  /** Why letters in one of them cannot be stored in this file, and what the person can do. */
  why?: string;
}

export type { OutlineFile, OutlineHeading };

/**
 * A place that is lit while its card is open in the review sidebar (KF D127), in Document View and
 * PDF View alike. A mark drawn for `id` is what is lit; where a view draws none (resolved, settled),
 * the words themselves are, `from` to `to` in `relPath`.
 */
export interface LitPlace {
  kind: 'comment' | 'revision';
  id: string;
  relPath?: string;
  from?: number;
  to?: number;
  /** A note stored in the reader-mode PDF, not in the review log. */
  pdfNote?: true;
}

export type HostToWebviewMessage =
  | PictureAnswer
  | {
      type: 'document.load';
      relPath: string;
      text: string;
      /**
       * The last of this view's `edit.applyOps` the text was made after (applied or refused): a
       * text from before a later one is on its way back, and is not shown over it (KF D133).
       */
      editId?: number;
      /**
       * How often anybody but the person at this window has changed the file since the view was
       * opened. The same as with the text before: what differs is the person's own doing (a
       * suggestion they accepted, words typed in Source), and no change from outside (KF D195).
       * Without it, every difference is taken for one.
       */
      changesByOthers?: number;
      baseSha256: string;
      /**
       * The file can be read and commented on and not changed (it is not UTF-8): why, and what the
       * person can do, in words. Reviewing is then the only mode, whatever `mode` says.
       */
      readOnly?: string;
      mode: EditorMode;
      viewMode: ViewMode;
      outline: OutlineFile[];
      comments: Comment[];
      /** Each says whose its words are (`writtenBy`, KF D132). */
      revisions: Revision[];
      /** What each of them is called on screen, by its number (core's `ShownNames`). */
      shown: Record<string, string>;
      /**
       * Whoever is looking, as what they wrote is read: what they type is theirs. Absent where
       * nothing here is, whoever has the same name.
       */
      me?: Writer;
      /**
       * The person's own words under the agent's corrections of their changes (KF D118):
       * correction id → op id → words, struck before the agent's.
       */
      corrections?: Record<string, Record<string, string>>;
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
      /** Each says whose its words are (`writtenBy`, KF D132). */
      revisions: Revision[];
      /** What each of them is called on screen, by its number (core's `ShownNames`). */
      shown: Record<string, string>;
      /**
       * Whoever is looking, as what they wrote is read: what they type is theirs. Absent where
       * nothing here is, whoever has the same name.
       */
      me?: Writer;
      /**
       * The person's own words under the agent's corrections of their changes (KF D118):
       * correction id → op id → words, struck before the agent's.
       */
      corrections?: Record<string, Record<string, string>>;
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
  /** The host stored one `suggest.sync`: Document View may plan its next one (D9). */
  | ({ type: 'suggest.synced' } & SuggestSyncReply)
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
  /** Every place of the cards open in the review sidebar, in place of those before (KF D127). */
  | { type: 'review.lit'; places: LitPlace[] }
  /**
   * Add To-do (right-click menu or command palette): open the comment box on the selection, or
   * at the spot last right-clicked, with the To-do switch on and this type (`custom` for own words).
   */
  | { type: 'todo.compose'; todoType?: string }
  /** The comment box's save is recorded (or failed, with `error`): the box closes or says why. */
  | { type: 'comment.saved'; requestId?: string; error?: string }
  | DocDraftsToWebviewMessage;

export type WebviewToHostMessage =
  | { type: 'ready' }
  | DocDraftsToHostMessage
  | PictureAddMessage
  | PictureOpenMessage
  | HeldTextToHostMessage
  | { type: 'mode.changed'; mode: EditorMode }
  | { type: 'viewMode.changed'; viewMode: ViewMode }
  /** Edits of the file itself (Editing), each made on the text as the one before left it. */
  | { type: 'edit.applyOps'; ops: SourceOp[]; editId?: number }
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
      /** Answered by `suggest.synced` with the same id; the next sync waits for it (D9). */
      syncId: string;
      ops: SuggestSyncAction[];
    }
  | {
      type: 'comment.create';
      relPath: string;
      from: number;
      to: number;
      /** The text of the file they are places in, as it was shown: what is typed may not be saved. */
      baseSha256?: string;
      body: string;
      /** Saved as a to-do (the comment box's To-do switch). */
      todo?: { type?: string };
      /**
       * Made by the webview for this save: the host records an ID once, so Save sent again while
       * the host was busy adds no second comment (KF D8).
       */
      requestId?: string;
      /** The box's pictures, which the host keeps with the drafts (`picture.add`). */
      pictures?: readonly CommentPicture[];
    }
  /**
   * Ask, which only the desktop app's view offers: its Agent tab opens with these words attached.
   * `quote` is the text from `from` on, `words` the same as the view shows them, which is not what
   * the text says where they are `suggested`; `question` is what was typed in the comment box.
   */
  | {
      type: 'agent.ask';
      relPath: string;
      from: number;
      baseSha256?: string;
      quote: string;
      words: string;
      suggested?: boolean;
      question?: string;
      /** Those added in the box go along with the question. */
      pictures?: readonly CommentPicture[];
    }
  | { type: 'comment.reanchor'; commentId: string; relPath: string; from: number; to: number }
  /** Dictation into the comment box; `at`: where in the source the words it is on begin. */
  | { type: 'comment.dictate'; at?: number }
  /**
   * A highlight or suggestion clicked in the text: show its card in the review sidebar, the one
   * list of comments and suggestions (opening its Edit box for a suggestion with `edit`).
   */
  | { type: 'sidebar.revealCard'; kind: 'comment' | 'revision'; id: string; edit?: boolean }
  /** A citation or reference inside a pending suggestion, changed with the picker. */
  | {
      type: 'revision.amend';
      revisionId: string;
      sourceOps: SourceOp[];
      explanation?: string;
      reason?: string;
    }
  | { type: 'latex.requestIndex' }
  | { type: 'images.list' }
  | { type: 'figure.pickExisting'; requestId: string }
  | { type: 'figure.importLocal'; requestId: string; targetRelPath?: string }
  /** `opId`: the number its edit is to have, by which the view knows it as made there (⌘Z). */
  | {
      type: 'figure.insertExisting';
      opId?: string;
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
      opId?: string;
      relPath: string;
      insertOffset: number;
      fileName: string;
      dataBase64: string;
      caption: string;
      label?: string;
      width?: string;
      placement?: string;
    }
  /** Asked of the host where the view makes no change itself: a file that can only be read. */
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

// Comment drafts (KF D21): text typed in the comment box and not sent yet, kept per selection.
// The host stores the list for this view's document and gives it back when the view starts; it
// never reads the drafts.

/** The drafts the host kept for this view's document. */
export interface DocDraftsToWebviewMessage {
  type: 'drafts.load';
  drafts: CommentDraft<SourceDraftAnchor>[];
  /** Saves the host has recorded (request IDs): drafts sent with them go from the view too. */
  saved?: string[];
  /** What was typed in Suggesting and waits for the other half of a pair (KF D144). */
  held?: HeldText[];
}

/** The view's drafts changed (the whole list). */
export interface DocDraftsToHostMessage {
  type: 'drafts.changed';
  drafts: CommentDraft<SourceDraftAnchor>[];
}

/** What waits in Suggesting for the other half of a pair changed: all of it, kept as drafts are. */
export interface HeldTextToHostMessage {
  type: 'held.changed';
  held: HeldText[];
}
