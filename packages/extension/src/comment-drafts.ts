import type * as vscode from 'vscode';

/**
 * Comment drafts kept by the host (KF D21): what was typed in a comment box (PDF View, Document
 * View) or the review sidebar's reply and edit boxes and not sent yet, per scope (a PDF file, a
 * document, a project's sidebar). Kept in VS Code's workspace storage, never in the event log,
 * so a view closed, reopened or reloaded gets its drafts back. The views own the drafts' shape;
 * here they are only stored.
 *
 * The host decides when a draft was saved: a view marks the draft it sends with its save's
 * request ID (`saving`), and once the host has recorded that comment it forgets the draft
 * (`recorded`), also when the view closes before it hears back. A failed save is not recorded,
 * so its draft stays.
 */

/** At most this many drafts per scope are kept (the newest). */
const MAX_DRAFTS = 200;
/** At most this many recorded saves are remembered (the newest). */
const MAX_SAVED = 200;

const keyOf = (scope: string) => `palimtex.commentDrafts:${scope}`;
const SAVED_KEY = 'palimtex.commentDraftsSaved';

/** The request ID a draft was sent with, if any. */
const savingOf = (draft: unknown): string | undefined => {
  const saving = (draft as { saving?: unknown } | null)?.saving;
  return typeof saving === 'string' ? saving : undefined;
};

export class CommentDraftStore {
  /** Used when VS Code gives no workspace storage (tests, a window with no folder). */
  private readonly inMemory = new Map<string, unknown[]>();
  private inMemorySaved: string[] = [];

  constructor(private readonly memento?: vscode.Memento) {}

  get(scope: string): unknown[] {
    const stored = this.memento
      ? this.memento.get<unknown>(keyOf(scope))
      : this.inMemory.get(scope);
    return Array.isArray(stored) ? stored : [];
  }

  /**
   * Keep `drafts` for `scope`; an empty list removes the scope's entry. A draft sent with a save
   * the host has recorded is left out (the view sent it before it heard back).
   */
  set(scope: string, drafts: unknown): void {
    const recorded = new Set(this.saved());
    const list = Array.isArray(drafts)
      ? drafts.filter((draft) => !recorded.has(savingOf(draft) ?? '')).slice(-MAX_DRAFTS)
      : [];
    if (this.memento) {
      void this.memento.update(keyOf(scope), list.length > 0 ? list : undefined);
    } else if (list.length > 0) {
      this.inMemory.set(scope, list);
    } else {
      this.inMemory.delete(scope);
    }
  }

  /** The request IDs of the saves recorded lately, oldest first: views forget their drafts. */
  saved(): string[] {
    const stored = this.memento ? this.memento.get<unknown>(SAVED_KEY) : this.inMemorySaved;
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
  }

  /** The comment sent with `requestId` is recorded: the draft it was typed in goes from `scope`. */
  recorded(scope: string, requestId: string | undefined): void {
    if (!requestId) return;
    const saved = [...this.saved().filter((id) => id !== requestId), requestId].slice(-MAX_SAVED);
    if (this.memento) void this.memento.update(SAVED_KEY, saved);
    else this.inMemorySaved = saved;
    this.set(scope, this.get(scope));
  }
}
