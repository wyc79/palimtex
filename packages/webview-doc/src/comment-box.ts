/**
 * Shared pieces of PalimTeX's comment boxes (Document View's and PDF View's comment box, the
 * review sidebar's reply and edit boxes): unsent text kept as a draft per anchor (KF D21), undo
 * and redo kept inside the box (KF D20), and the prompt asked before typed text is thrown away.
 * Pure list helpers, plus two small browser helpers; no host messages of their own.
 */
import { type TextChange, mapThroughOps } from '@palimtex/core/browser';

import { type CommentPicture, picturesIn, plural } from '@palimtex/core/browser';

/** Text typed into a comment box and not sent yet, for one anchor. */
export interface CommentDraft<A> {
  anchor: A;
  body: string;
  /** The To-do switch was on, with this type. */
  todo?: { type?: string };
  /** Pictures added to it; the host keeps their files (`picture.add`). */
  pictures?: readonly CommentPicture[];
  /** When it was last typed in (ms since 1970). */
  updatedAt: number;
  /** Its box was open: it opens again after the view reloads. */
  open?: boolean;
  /**
   * The request ID of the save sent with exactly this text. The host forgets the draft once it
   * has recorded that save, whether or not the view hears back (it may close first).
   */
  saving?: string;
}

/** Whether two anchors are the same place (each view decides what that means). */
export type SameAnchor<A> = (a: A, b: A) => boolean;

/** Typed words: an empty box, or a To-do switch alone, is not kept as a draft. */
export const hasDraftText = (body: string): boolean => body.trim().length > 0;

/** Typed words, or a picture added. */
export const hasDraftContent = (draft: {
  body: string;
  pictures?: readonly CommentPicture[];
}): boolean => hasDraftText(draft.body) || (draft.pictures?.length ?? 0) > 0;

const picturesOf = ({ pictures = [] }: { pictures?: readonly CommentPicture[] }): string =>
  pictures.map(({ sha256 }) => sha256).join();

export function findDraft<A>(
  drafts: readonly CommentDraft<A>[],
  anchor: A,
  same: SameAnchor<A>,
): CommentDraft<A> | undefined {
  return drafts.find((draft) => same(draft.anchor, anchor));
}

type DraftContent = Pick<CommentDraft<unknown>, 'body' | 'todo' | 'pictures'>;

const sameText = (a: DraftContent, b: DraftContent): boolean =>
  a.body === b.body &&
  Boolean(a.todo) === Boolean(b.todo) &&
  a.todo?.type === b.todo?.type &&
  picturesOf(a) === picturesOf(b);

/**
 * `drafts` with `draft` in place of any at its anchor; one without words is dropped. While its
 * text stays the same it keeps the mark of a save sent with that text.
 */
export function putDraft<A>(
  drafts: readonly CommentDraft<A>[],
  draft: CommentDraft<A>,
  same: SameAnchor<A>,
): CommentDraft<A>[] {
  const before = findDraft(drafts, draft.anchor, same);
  const others = drafts.filter((other) => !same(other.anchor, draft.anchor));
  if (!hasDraftContent(draft)) return others;
  const kept =
    draft.saving === undefined && before?.saving !== undefined && sameText(before, draft)
      ? { ...draft, saving: before.saving }
      : draft;
  return [...others, kept];
}

/**
 * The draft at `anchor` marked as sent with the save `requestId`. One that has more than was `sent`
 * is not that one: it stays when the save is answered (KF D174).
 */
export function markSaving<A>(
  drafts: readonly CommentDraft<A>[],
  anchor: A,
  same: SameAnchor<A>,
  requestId: string,
  sent?: DraftContent,
): CommentDraft<A>[] {
  const isSent = (draft: CommentDraft<A>) =>
    same(draft.anchor, anchor) && (!sent || sameText(draft, sent));
  return drafts.map((draft) => (isSent(draft) ? { ...draft, saving: requestId } : draft));
}

/**
 * The host answered the save `requestId`: recorded, its draft goes; failed, the draft stays as
 * typed, no longer marked. The same list back when no draft was sent with it.
 */
export function settleSaving<A>(
  drafts: readonly CommentDraft<A>[],
  requestId: string,
  recorded: boolean,
): readonly CommentDraft<A>[] {
  if (!drafts.some((draft) => draft.saving === requestId)) return drafts;
  if (recorded) return drafts.filter((draft) => draft.saving !== requestId);
  return drafts.map((draft) => {
    if (draft.saving !== requestId) return draft;
    const next = { ...draft };
    delete next.saving;
    return next;
  });
}

/** Without the drafts whose saves the host has recorded (`saved`: their request IDs). */
export function forgetSaved<A>(
  drafts: readonly CommentDraft<A>[],
  saved: readonly string[] | undefined,
): CommentDraft<A>[] {
  if (!saved || saved.length === 0) return [...drafts];
  const recorded = new Set(saved);
  return drafts.filter((draft) => draft.saving === undefined || !recorded.has(draft.saving));
}

export function dropDraft<A>(
  drafts: readonly CommentDraft<A>[],
  anchor: A,
  same: SameAnchor<A>,
): CommentDraft<A>[] {
  return drafts.filter((draft) => !same(draft.anchor, anchor));
}

/** One list from two copies (the view's own and the stored one): per anchor, the newer. */
export function mergeDrafts<A>(
  mine: readonly CommentDraft<A>[],
  stored: readonly CommentDraft<A>[],
  same: SameAnchor<A>,
): CommentDraft<A>[] {
  let merged = [...mine];
  for (const draft of stored) {
    const kept = findDraft(merged, draft.anchor, same);
    if (!kept || kept.updatedAt < draft.updatedAt) merged = putDraft(merged, draft, same);
  }
  return merged;
}

/** At most one draft has its box open: the one opened last. */
export function markOpenDraft<A>(
  drafts: readonly CommentDraft<A>[],
  anchor: A | null,
  same: SameAnchor<A>,
): CommentDraft<A>[] {
  return drafts.map((draft) => {
    const open = anchor !== null && same(draft.anchor, anchor);
    if (Boolean(draft.open) === open) return draft;
    const next = { ...draft };
    if (open) next.open = true;
    else delete next.open;
    return next;
  });
}

/** Drafts read back from stored state: well-formed ones with words or pictures only. */
export function parseDrafts<A>(
  value: unknown,
  parseAnchor: (raw: unknown) => A | undefined,
): CommentDraft<A>[] {
  if (!Array.isArray(value)) return [];
  const drafts: CommentDraft<A>[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const anchor = parseAnchor(entry.anchor);
    if (anchor === undefined || typeof entry.body !== 'string') continue;
    const pictures = picturesIn(entry.pictures);
    if (!hasDraftContent({ body: entry.body, pictures })) continue;
    const todo = entry.todo;
    drafts.push({
      anchor,
      body: entry.body,
      updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
      ...(todo && typeof todo === 'object'
        ? {
            todo:
              typeof (todo as { type?: unknown }).type === 'string'
                ? { type: (todo as { type: string }).type }
                : {},
          }
        : {}),
      ...(pictures ? { pictures } : {}),
      ...(entry.open === true ? { open: true } : {}),
      ...(typeof entry.saving === 'string' && entry.saving ? { saving: entry.saving } : {}),
    });
  }
  return drafts;
}

/** A draft's first line, shortened, or how many pictures one without words has: a pin's tooltip. */
export function draftPreview(body: string, max = 80, pictures = 0): string {
  if (!hasDraftText(body)) return plural(pictures, 'picture');
  const line = body.trim().split('\n')[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Document View's anchor: a source range and the words it covered. */
export interface SourceDraftAnchor {
  relPath: string;
  from: number;
  to: number;
  exactText: string;
}

export const sameSourceAnchor: SameAnchor<SourceDraftAnchor> = (a, b) =>
  a.relPath === b.relPath &&
  a.from === b.from &&
  a.to === b.to &&
  // Their words taken out together, several can be at one place: the words tell them apart.
  (a.from < a.to || a.exactText === b.exactText);

export function parseSourceAnchor(raw: unknown): SourceDraftAnchor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { relPath, from, to, exactText } = raw as Record<string, unknown>;
  if (typeof relPath !== 'string' || typeof exactText !== 'string') return undefined;
  if (typeof from !== 'number' || typeof to !== 'number' || to < from) return undefined;
  return { relPath, from, to, exactText };
}

/**
 * Where a draft's words are in `source` now (the copy nearest its old place), or undefined when
 * they are gone: drafts follow their words through edits made meanwhile.
 */
export function relocateSourceAnchor(
  anchor: SourceDraftAnchor,
  source: string,
): SourceDraftAnchor | undefined {
  if (source.slice(anchor.from, anchor.to) === anchor.exactText) return anchor;
  if (!anchor.exactText) return undefined;
  let best = -1;
  for (let at = source.indexOf(anchor.exactText); at >= 0;) {
    if (best < 0 || Math.abs(at - anchor.from) < Math.abs(best - anchor.from)) best = at;
    at = source.indexOf(anchor.exactText, at + 1);
  }
  return best < 0 ? undefined : { ...anchor, from: best, to: best + anchor.exactText.length };
}

/**
 * A draft's place once `changes` made its text `next`: moved by what changed before its words,
 * exactly, also where the same words are there twice, and on the new words where they were
 * rewritten. Taken out, they mark nothing (an empty range where they were), are kept, and are
 * found again when they are put back there.
 */
export function carrySourceAnchor(
  anchor: SourceDraftAnchor,
  changes: readonly TextChange[],
  next: string,
): SourceDraftAnchor {
  const ops = changes.map(({ from, removed, inserted }) => ({
    from,
    to: from + removed.length,
    replacement: inserted,
  }));
  if (ops.length === 0) return anchor;
  if (anchor.from === anchor.to) {
    const from = mapThroughOps(anchor.from, ops, 'before');
    const putIn = next.slice(from, mapThroughOps(anchor.from, ops, 'after'));
    const at = anchor.exactText ? putIn.indexOf(anchor.exactText) : -1;
    if (at < 0) return { ...anchor, from, to: from };
    return { ...anchor, from: from + at, to: from + at + anchor.exactText.length };
  }
  // A change over an edge of the words takes the edge with it; one beside them does not.
  const cut = (at: number) => ops.some((op) => op.from < at && at < op.to);
  const from = mapThroughOps(anchor.from, ops, cut(anchor.from) ? 'before' : 'after');
  const to = Math.max(from, mapThroughOps(anchor.to, ops, cut(anchor.to) ? 'after' : 'before'));
  return { ...anchor, from, to, ...(from < to ? { exactText: next.slice(from, to) } : {}) };
}

/** The keys of a key press, as a KeyboardEvent has them. */
export interface KeyPressLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/**
 * Undo or redo, for a key press in a text field: Cmd+Z and Cmd+Shift+Z on macOS; Ctrl+Z, Ctrl+Y
 * and Ctrl+Shift+Z on Windows and Linux. Null for any other key.
 */
export function editHistoryCommand(ev: KeyPressLike, isMac: boolean): 'undo' | 'redo' | null {
  if (ev.altKey || (isMac ? !ev.metaKey || ev.ctrlKey : !ev.ctrlKey || ev.metaKey)) return null;
  const key = ev.key.toLowerCase();
  if (key === 'z') return ev.shiftKey ? 'redo' : 'undo';
  if (key === 'y' && !isMac && !ev.shiftKey) return 'redo';
  return null;
}

const isMacPlatform = (): boolean =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

function isTextField(el: Element): el is HTMLTextAreaElement | HTMLInputElement {
  if (el instanceof HTMLTextAreaElement) return true;
  return (
    el instanceof HTMLInputElement &&
    ['text', 'search', 'url', 'email', 'tel', 'password', 'number', ''].includes(el.type)
  );
}

/**
 * Undo and redo keys pressed in a text field under `root` undo and redo its typing there, and go
 * no further: VS Code's webview frame sends them to VS Code, whose undo then acts on the custom
 * editor in front (PDF View's PDF, Document View's document) instead of the field (KF D20).
 * Fields with their own editor (ProseMirror) handle the key themselves first.
 */
export function keepEditHistoryInTextFields(root: HTMLElement): void {
  root.addEventListener('keydown', (ev) => {
    const command = editHistoryCommand(ev, isMacPlatform());
    const target = ev.target instanceof Element ? ev.target : null;
    if (!command || !target) return;
    const field = isTextField(target);
    if (!field && !(target as HTMLElement).isContentEditable) return;
    ev.stopPropagation();
    if (!field || ev.defaultPrevented) return;
    ev.preventDefault();
    target.ownerDocument.execCommand(command);
  });
}

export interface DiscardPrompt {
  element: HTMLElement;
  /** Ask: Discard runs `onDiscard`; Keep as draft runs `onKeep`; Escape focuses `back`. */
  ask(onDiscard: () => void, onKeep: () => void, back?: HTMLElement): void;
  isOpen(): boolean;
  /** Hide it without choosing (back to typing). */
  close(): void;
}

/**
 * The question asked before a box with typed text closes (Cancel, Escape): Discard, or Keep as
 * draft. Escape on it goes back to typing.
 */
export function createDiscardPrompt(): DiscardPrompt {
  const element = document.createElement('div');
  element.className = 'palimtex-discard-prompt';
  element.setAttribute('role', 'alertdialog');
  Object.assign(element.style, {
    display: 'none',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    padding: '4px 6px',
    borderRadius: '3px',
    border: '1px solid var(--vscode-inputValidation-warningBorder, #b89500)',
    background: 'var(--vscode-inputValidation-warningBackground, rgba(184, 149, 0, 0.15))',
  });
  const question = document.createElement('span');
  question.textContent = 'Discard what you typed?';
  question.style.flex = '1 1 auto';
  const discard = document.createElement('button');
  discard.type = 'button';
  discard.textContent = 'Discard';
  const keep = document.createElement('button');
  keep.type = 'button';
  keep.textContent = 'Keep as draft';
  element.append(question, discard, keep);
  let choices: { onDiscard: () => void; onKeep: () => void } | null = null;
  let backTo: HTMLElement | undefined;
  const close = () => {
    choices = null;
    element.style.display = 'none';
  };
  const choose = (pick: 'onDiscard' | 'onKeep') => {
    const chosen = choices;
    close();
    chosen?.[pick]();
  };
  discard.addEventListener('click', () => choose('onDiscard'));
  keep.addEventListener('click', () => choose('onKeep'));
  element.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    ev.stopPropagation();
    close();
    backTo?.focus();
  });
  return {
    element,
    ask: (onDiscard, onKeep, back) => {
      choices = { onDiscard, onKeep };
      backTo = back;
      element.style.display = 'flex';
      keep.focus();
    },
    isOpen: () => choices !== null,
    close,
  };
}
