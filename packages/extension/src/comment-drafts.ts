import type * as vscode from 'vscode';

/**
 * Comment drafts kept by the host (KF D21): what was typed in a comment box (PDF View, Document
 * View) or the review sidebar's reply and edit boxes and not sent yet, per scope (a PDF file, a
 * document, a project's sidebar). Kept in VS Code's workspace storage, never in the event log,
 * so a view closed, reopened or reloaded gets its drafts back. The views own the drafts' shape;
 * here they are only stored.
 */

/** At most this many drafts per scope are kept (the newest). */
const MAX_DRAFTS = 200;

const keyOf = (scope: string) => `palimtex.commentDrafts:${scope}`;

export class CommentDraftStore {
  /** Used when VS Code gives no workspace storage (tests, a window with no folder). */
  private readonly inMemory = new Map<string, unknown[]>();

  constructor(private readonly memento?: vscode.Memento) {}

  get(scope: string): unknown[] {
    const stored = this.memento
      ? this.memento.get<unknown>(keyOf(scope))
      : this.inMemory.get(scope);
    return Array.isArray(stored) ? stored : [];
  }

  /** Keep `drafts` for `scope`; an empty list removes the scope's entry. */
  set(scope: string, drafts: unknown): void {
    const list = Array.isArray(drafts) ? drafts.slice(-MAX_DRAFTS) : [];
    if (this.memento) {
      void this.memento.update(keyOf(scope), list.length > 0 ? list : undefined);
    } else if (list.length > 0) {
      this.inMemory.set(scope, list);
    } else {
      this.inMemory.delete(scope);
    }
  }
}
