import 'katex/dist/katex.min.css';
import './styles.css';
import {
  type CommentDraft,
  type DocSnippetEditor,
  type LitPlace,
  type PicturePlace,
  PictureTray,
  type PictureView,
  WebviewPictureDesk,
  createDiscardPrompt,
  createDocSnippetEditor,
  drawChanges,
  drawCheckedQuote,
  drawSaid,
  followColors,
  halfPairMessage,
  hasCalmLook,
  hasDraftContent,
  hasDraftText,
  keepEditHistoryInTextFields,
  mergeDrafts,
  movedChange,
  parseDrafts,
  pictureRow,
} from '@palimtex/webview-doc';
import { checkedAgainst, partsSaid, withShownNames } from '@palimtex/core/browser';
import type { CommentPicture } from '@palimtex/core';
import { drawAlsoChanges } from './also-changes.js';
import {
  type CalmItem,
  type CalmPart,
  type CalmTurn,
  type ListFilter,
  calmFilters,
  calmParts,
  calmThread,
  clashWords,
  isAboutThePaper,
  openTodos,
  picturesLine,
  placeWords,
  quoteWords,
  reviewList,
  sendingWords,
  todosWords,
  turnOf,
} from './calm-list.js';
import {
  type CardAction,
  type CardNumber,
  WHOLE_FILE,
  WHOLE_FILE_KEPT,
  changedWords,
  actionButton,
  copiesNumber,
  drawCalmComment,
  drawCalmRevision,
  editedWords,
  moreButton,
  reasonOf,
} from './calm-view.js';
import type {
  BulkReviewAction,
  SendDestination,
  SidebarCardRef,
  SidebarChange,
  SidebarCommentItem,
  SidebarCommentSurface,
  SidebarDraftBox,
  SidebarFormatChange,
  SidebarGroupPlace,
  SidebarHostToWebviewMessage,
  SidebarRevisionItem,
  SidebarSnapshot,
  SidebarThreadEntry,
  SidebarWebviewToHostMessage,
} from './protocol.js';
import { drawFormatChange, drawSourceLines, pagesWords } from './format-card.js';
import { type SendPanelState, renderSendPanel } from './send-panel.js';
import { renderHistoryPage } from './history-page.js';
import { type SummaryFolds, renderChangeSummaries } from './summary-view.js';
import { type ThreadActions, renderThread } from './thread-view.js';
import {
  NO_THREAD_FILTERS,
  type ThreadFilters,
  groupThreads,
  roundName,
  threadFilterChoices,
} from './threads-page.js';
import { dictateButton } from './dictate-button.js';
import { NO_TODOS, createTodoField } from './todos-page.js';

interface VsCodeApiLike {
  postMessage(msg: SidebarWebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApiLike;

type SidebarTab = 'open' | 'verify' | 'history';

const SURFACE_LABELS: Record<SidebarCommentSurface, string> = {
  doc: 'Doc',
  pdf: 'PDF',
  pdf_only: 'PDF-only',
  external_pdf: 'External PDF',
};

/** A card listed among history (closed): offers Reopen rather than Resolve. */
const isClosedItem = (c: SidebarCommentItem) => c.canReopen || c.status === 'deleted';

const TRASH_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.2h11"/><path d="M6 4.2V2.7c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.5"/><path d="M3.8 4.2l.7 8.4c0 .5.4.9.9.9h5.2c.5 0 .9-.4.9-.9l.7-8.4"/><path d="M6.5 6.8v4.3"/><path d="M9.5 6.8v4.3"/></svg>`;

/** Where a card is: a project comment or highlight, a suggestion, or a reader-mode PDF's note. */
type CardKey = `comment:${string}` | `revision:${string}` | `note:${string}`;
const cardSelector = (key: CardKey): string => {
  const [kind, ...rest] = key.split(':');
  const id = CSS.escape(rest.join(':'));
  const attr = kind === 'note' ? 'note' : kind === 'revision' ? 'revision' : 'comment';
  return `.ptx-sb-card[data-${attr}-id="${id}"]`;
};

/** An open reply, edit or highlight-to-comment box on a card. */
interface OpenEditor {
  mode: SidebarDraftBox['mode'];
  card: CardKey;
  commentId: string;
  /** The reply being edited; none for the comment itself (KF D96). */
  replyId?: string;
  pdfNote: boolean;
}
/** What a refused request did not do, by the first part of its key (KF D122). */
const REFUSED_WORDS: Record<string, string> = {
  accept: 'Not accepted.',
  reject: 'Not rejected.',
  resolve: 'Not resolved.',
  delete: 'Not deleted.',
  restore: 'Not put back.',
  note: 'The note is not saved.',
  reply: 'The reply is not saved.',
};

/** Messages of someone reading or typing: why something was refused stays on screen. */
const LOOKING: ReadonlySet<SidebarWebviewToHostMessage['type']> = new Set([
  'sidebar.ready',
  'sidebar.refresh',
  'sidebar.draftsChanged',
  'comment.locate',
  'reveal.doc',
  'reveal.pdf',
  'jump.source',
  'pdf.showProposed',
  'dictate',
  'review.lit',
] as const);

const EDITOR_MODES: ReadonlySet<OpenEditor['mode']> = new Set([
  'reply',
  'instruct',
  'edit',
  'promote',
  'follow',
  'instead',
  'about',
]);
/** Boxes whose words become a comment or a reply, which take pictures. */
const PICTURE_MODES: ReadonlySet<OpenEditor['mode']> = new Set([
  'reply',
  'instruct',
  'follow',
  'instead',
]);
const editorKey = (e: Pick<OpenEditor, 'mode' | 'card' | 'replyId'>) =>
  [e.mode, e.card, ...(e.replyId ? [e.replyId] : [])].join(':');
const sameBox = (a: SidebarDraftBox, b: SidebarDraftBox) =>
  editorKey(a as OpenEditor) === editorKey(b as OpenEditor);

/** A stored draft's box read back, or undefined when malformed. */
function parseDraftBox(raw: unknown): OpenEditor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { mode, card, commentId, replyId, pdfNote } = raw as Record<string, unknown>;
  if (!EDITOR_MODES.has(mode as OpenEditor['mode'])) return undefined;
  if (typeof card !== 'string' || !/^(comment|revision|note):./.test(card)) return undefined;
  if (typeof commentId !== 'string') return undefined;
  return {
    mode: mode as OpenEditor['mode'],
    card: card as CardKey,
    commentId,
    ...(typeof replyId === 'string' ? { replyId } : {}),
    pdfNote: pdfNote === true,
  };
}

/**
 * The open Edit box on a suggestion card (Document View's rail had it): a rich editor of the text
 * the suggestion puts in, with Raw LaTeX, and its explanation. Kept across re-renders.
 */
interface AmendBox {
  revisionId: string;
  element: HTMLElement;
  editor: DocSnippetEditor;
}

export function mountSidebarWebview(mountEl: HTMLElement): void {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : undefined;
  followColors();
  /** PalimTeX: Review Threads, every thread on one page in the editor area (request 4). */
  const threadsPage = mountEl.dataset.mode === 'threads';
  /** History, the desktop app's tab (KF D118): what was accepted or rejected, to put back. */
  const historyPage = mountEl.dataset.mode === 'history';
  /** To-dos, the desktop app's tab: the open ones in the paper's order, and adding one. */
  const todosPage = mountEl.dataset.mode === 'todos';
  /** The calm list (the desktop app, KF D58): one quiet row, cards that open when clicked. */
  const calm = todosPage || (!threadsPage && !historyPage && hasCalmLook());
  let snapshot: SidebarSnapshot | null = null;
  /** Where its project's files are loaded from (a suggestion's pictures). */
  let projectUri: string | undefined;
  let activeTab: SidebarTab = 'open';
  let surfaceFilter: ListFilter = 'all';
  /** One document's comments only ('' lists every document's). */
  let documentFilter = '';
  let searchQuery = '';
  let searchDebounce: ReturnType<typeof setTimeout> | null = null;
  /** The card last revealed (a PDF pin) or clicked: outlined until another is. */
  let activeCard: CardKey | null = null;
  /** The open comment's card that the open suggestion's is in: both are open (KF D97). */
  let openAround: CardKey | null = null;
  /** What the open cards are about, as last said to the host (KF D127). */
  let toldPlaces = '[]';
  /** The open box: whether something was written in it, and what Cancel does, `then` after it. */
  let openBox: { changed: () => boolean; cancel: (then?: () => void) => void } | null = null;
  /** The person's own message the last click was on: a double click edits it (KF D96). */
  let clickedOn: OpenEditor | null = null;
  let openEditor: OpenEditor | null = null;
  /** Unsent reply and edit text, kept across re-renders (every state update rebuilds the list). */
  const drafts = new Map<string, string>();
  // Reply and edit drafts outlive the view too (KF D21): kept per project in the view's saved
  // state and by the host (`sidebar.draftsChanged`), with the box that was open opened again.
  /** The box each draft was typed in, and when. */
  const draftBoxes = new Map<string, { box: OpenEditor; updatedAt: number }>();
  /** The pictures added to each. */
  const draftPictures = new Map<string, readonly CommentPicture[]>();
  const pictureDesk = new WebviewPictureDesk((message) => vscode?.postMessage(message));
  /** The tray of each box that is open, kept while the list is drawn anew around it. */
  const trays = new Map<string, PictureTray>();
  /** The project the drafts are for (the list's project). */
  let draftsProject: string | null = null;
  const savedView = (vscode?.getState() ?? {}) as {
    sidebarDrafts?: { projectRoot?: unknown; drafts?: unknown };
  };
  /** The drafts the view was saved with: used once, for the first project shown. */
  let savedProject =
    typeof savedView.sidebarDrafts?.projectRoot === 'string'
      ? savedView.sidebarDrafts.projectRoot
      : null;
  const savedDrafts = parseDrafts(savedView.sidebarDrafts?.drafts, parseDraftBox);
  /** The editor to focus once it is on screen (just opened). */
  let focusEditorKey: string | null = null;
  /** A reveal that arrived before the first snapshot. */
  let pendingReveal: SidebarCardRef | null = null;
  let amendBox: AmendBox | null = null;
  /** Focus the Edit box once it is on screen (just opened). */
  let focusAmend = false;
  /** The Resolved group at the end of the list is unfolded (folded until asked, KF D10). */
  let resolvedOpen = false;
  /** The calm list's parts folded to their headings (KF D95). */
  const foldedParts = new Set<CalmTurn>();
  /** The calm list: the card whose to-do types are offered (Make it a to-do in its menu). */
  let choosingTodo: CardKey | null = null;
  /** The calm list: Check the paper was asked and has not answered yet. */
  let checking = false;
  /** Comments whose thread is unfolded (a card shows the newest entry until asked). */
  const openThreads = new Set<string>();
  /** The agent's change summaries folded or opened, kept through redraws (KF D52). */
  const summaryFolds: SummaryFolds = { open: new Map(), earlier: false };
  /** Send to Agent's list, while open (KF D31). */
  let sendPanel: SendPanelState | null = null;
  /** Review Threads' filters. */
  let threadFilters: ThreadFilters = { ...NO_THREAD_FILTERS };
  /** The host said Send failed: the list stays open with the note. */
  let sendFailed = false;
  /** Whether a text has the words looked for in the list, while some are (`palimtex:looking`). */
  let hasLookedFor: ((text: string) => boolean) | undefined;
  /**
   * The boxes whose words were sent and are not stored yet, by their request: an instruction sent
   * with a decision (KF D86, D110), a note, a reply with pictures; and whether it failed.
   */
  const following = new Map<string, { box: string; failed: boolean }>();

  const root = document.createElement('div');
  root.className = 'ptx-sb';
  // Undo and redo keys in a reply or edit box act there, not on VS Code's editor in front (KF D20).
  keepEditHistoryInTextFields(root);

  const header = document.createElement('div');
  header.className = 'ptx-sb-header';
  const roundRow = document.createElement('div');
  roundRow.className = 'ptx-sb-round-row';
  const roundLabel = document.createElement('strong');
  roundLabel.textContent = 'PalimTeX Review';
  const roundActionBtn = document.createElement('button');
  roundRow.append(roundLabel, roundActionBtn);

  const actionBar = document.createElement('div');
  actionBar.className = 'ptx-sb-actions';
  const pdfBtn = document.createElement('button');
  pdfBtn.dataset.action = 'pdf-view';
  pdfBtn.textContent = 'PDF View';
  pdfBtn.addEventListener('click', () => vscode?.postMessage({ type: 'pdf.open' }));

  const importPdfBtn = document.createElement('button');
  importPdfBtn.dataset.action = 'import-pdf';
  importPdfBtn.textContent = 'Import PDF';
  importPdfBtn.addEventListener('click', () =>
    vscode?.postMessage({ type: 'pdf.importAnnotations' }),
  );

  const verifyBtn = document.createElement('button');
  verifyBtn.dataset.action = 'verify';
  verifyBtn.textContent = 'Verify';
  verifyBtn.addEventListener('click', () => vscode?.postMessage({ type: 'verify.run' }));

  const refreshBtn = document.createElement('button');
  refreshBtn.dataset.action = 'refresh';
  refreshBtn.textContent = '↻';
  refreshBtn.title = 'Look for new comments and changed files';
  refreshBtn.addEventListener('click', () =>
    vscode?.postMessage({ type: 'sidebar.refresh', searchQuery }),
  );
  const sendBtn = document.createElement('button');
  sendBtn.className = 'ptx-sb-send-open';
  sendBtn.textContent = 'Send to Agent…';
  sendBtn.title = 'Send new comments and replies to the agent in one request';
  sendBtn.addEventListener('click', () => vscode?.postMessage({ type: 'agent.openSend' }));
  const threadsBtn = document.createElement('button');
  threadsBtn.className = 'ptx-sb-threads-open';
  threadsBtn.textContent = 'Threads';
  threadsBtn.title = 'PalimTeX: Review Threads: every comment thread on one page';
  threadsBtn.addEventListener('click', () => vscode?.postMessage({ type: 'threads.open' }));
  actionBar.append(pdfBtn, importPdfBtn, verifyBtn, sendBtn, threadsBtn, refreshBtn);
  header.append(roundRow, actionBar);

  const alertStrip = document.createElement('div');
  alertStrip.className = 'ptx-sb-alert';
  alertStrip.style.display = 'none';

  const tabsBar = document.createElement('div');
  tabsBar.className = 'ptx-sb-tabs';
  const tabOpenBtn = document.createElement('button');
  const tabVerifyBtn = document.createElement('button');
  const tabHistoryBtn = document.createElement('button');
  tabsBar.append(tabOpenBtn, tabVerifyBtn, tabHistoryBtn);

  const body = document.createElement('div');
  body.className = 'ptx-sb-body';

  root.append(header, alertStrip, tabsBar, body);
  if (threadsPage) {
    // The page lists threads only: its own title and filters replace the tabs and toolbar.
    root.classList.add('ptx-threads-page');
    header.style.display = 'none';
    tabsBar.style.display = 'none';
  }
  if (historyPage) {
    root.classList.add('ptx-history-page');
    header.style.display = 'none';
    tabsBar.style.display = 'none';
  }
  /** The calm list's one row over the cards: what is listed, and what else there is. */
  const top = document.createElement('div');
  top.className = 'ptx-sb-top';
  /** The To-dos page has the field a to-do is typed in there instead. */
  const todoField = todosPage
    ? createTodoField(
        pictureDesk,
        (text, pictures, button) =>
          requestOnce(
            'todo.add',
            (requestId) => ({
              type: 'todo.add',
              body: text,
              ...(pictures.length > 0 ? { pictures } : {}),
              requestId,
            }),
            button,
          ),
        () => post({ type: 'dictate' }),
      )
    : undefined;
  if (calm) {
    root.classList.add('ptx-sb-calm');
    header.remove();
    tabsBar.remove();
    root.prepend(todoField?.element ?? top);
    const close = () => {
      if (amendBox || !leaveBox()) return;
      if (activeCard) closeCard(openAround ?? activeCard);
    };
    body.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') close();
    });
    body.addEventListener('click', (ev) => {
      if (!(ev.target as HTMLElement).closest('.ptx-sb-card, button, select')) close();
    });
    // The first click of a double click can open the card and move its words from under the
    // pointer: what it was on is what is edited (KF D96).
    body.addEventListener('click', (ev) => ev.detail < 2 && (clickedOn = null), true);
    body.addEventListener('dblclick', () => {
      if (!clickedOn) return;
      // Something is written in another box: what to do with that is asked first.
      const box = clickedOn;
      if (!leaveBox()) return openBox?.cancel(() => startEditor(box));
      window.getSelection()?.removeAllRanges();
      startEditor(box);
    });
  } else if (!threadsPage && !historyPage) {
    // Cards do not fold here: a click beside them lets go of the one chosen (KF D127).
    body.addEventListener('click', (ev) => {
      const inCard = (ev.target as HTMLElement).closest(
        '.ptx-sb-card, button, input, select, label',
      );
      if (activeCard && !inCard) markActive(null);
    });
  }
  mountEl.innerHTML = '';
  mountEl.appendChild(root);

  /** Why the host refused the last thing asked of it, and what that was (KF D122). */
  let refused: { message: string; request?: string } | null = null;
  /** Said on the card whose button was pressed, else over the list; until something else is done. */
  const sayRefusal = () => {
    body.querySelector('.ptx-sb-refused')?.remove();
    if (!refused) return;
    const [action = '', ...rest] = refused.request?.split(':') ?? [];
    const id = CSS.escape(rest.at(-1) ?? '');
    const card =
      id && body.querySelector(`[data-revision-id="${id}"], .ptx-sb-card[data-comment-id="${id}"]`);
    if (!card) {
      alertStrip.textContent = refused.message;
      alertStrip.style.display = 'block';
      return;
    }
    const note = document.createElement('div');
    note.className = 'ptx-sb-refused';
    note.setAttribute('role', 'alert');
    const what = document.createElement('strong');
    what.textContent = REFUSED_WORDS[action] ?? 'Not done.';
    note.append(what, ` ${refused.message}`);
    card.append(note);
  };
  const post = (msg: SidebarWebviewToHostMessage) => {
    // Looking around or typing is not an answer to it: it stays.
    if (refused && !LOOKING.has(msg.type)) {
      refused = null;
      sayRefusal();
      if (snapshot) renderAlerts(snapshot);
    }
    vscode?.postMessage(msg);
  };
  /**
   * Clicks the host has not answered yet, by what they act on (`delete:C001`, `round.start`):
   * their buttons wait, and a click again meanwhile sends nothing (a repeated click made a second
   * item while the host was busy, KF D8). The host answers `sidebar.done` with the request ID.
   */
  const waiting = new Map<string, string>();
  const requestOnce = (
    key: string,
    send: (requestId: string) => SidebarWebviewToHostMessage,
    button?: HTMLButtonElement,
  ) => {
    if (waiting.has(key)) return;
    const requestId = requestIdFor(key);
    waiting.set(key, requestId);
    if (button) button.disabled = true;
    post(send(requestId));
  };
  /**
   * What was sent from a box that closed with it, until the host answers: if it refuses (the
   * person's name is taken here and they chose no other), the words are in their box again.
   */
  const sent = new Map<string, { about: string; putBack: () => void; isKept?: () => void }>();
  const requestIdFor = (what: string) =>
    `${what}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  /** Words sent from `box`, which closes. */
  const sendFrom = (
    box: OpenEditor,
    body: string,
    send: (requestId: string) => SidebarWebviewToHostMessage,
  ) => {
    const requestId = requestIdFor(box.mode);
    const key = editorKey(box);
    sent.set(requestId, {
      about: `${box.mode}:${box.commentId}`,
      putBack() {
        // Something else may have been written there meanwhile: both stay.
        const newer = drafts.get(key) ?? '';
        drafts.set(key, hasDraftText(newer) ? `${body}\n\n${newer}` : body);
        draftBoxes.set(key, { box, updatedAt: Date.now() });
        storeDrafts();
        if (openEditor) render();
        else startEditor(box);
      },
    });
    post(send(requestId));
  };
  /** Messages from a reader-mode note's card go to its PDF (`pdfNote`). */
  const noteScope = (pdfNote: boolean) => (pdfNote ? { pdfNote: true as const } : {});

  /**
   * Make To-do: a type picker (none, the three types, or the person's own words) and the
   * button. On an agent's tagged comment the button is highlighted and the type pre-filled.
   */
  function renderMakeTodo(c: SidebarCommentItem, pdfNote: boolean): HTMLElement {
    const row = document.createElement('div');
    row.className = `ptx-sb-make-todo${c.suggestedTodoType ? ' suggested' : ''}`;
    const select = document.createElement('select');
    select.className = 'ptx-sb-todo-type';
    select.title = 'To-do type';
    const options: Array<[string, string]> = [
      ['', 'No type'],
      ...(snapshot?.todoTypes ?? []).map((t): [string, string] => [t.id, t.label]),
      ['custom', 'Custom…'],
    ];
    for (const [value, label] of options) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    select.value = c.suggestedTodoType ?? '';
    const custom = document.createElement('input');
    custom.className = 'ptx-sb-todo-custom';
    custom.placeholder = 'Your own type';
    custom.style.display = 'none';
    select.addEventListener('change', () => {
      custom.style.display = select.value === 'custom' ? '' : 'none';
      if (select.value === 'custom') custom.focus();
    });
    const make = document.createElement('button');
    make.textContent = 'Make To-do';
    make.dataset.action = 'make-todo';
    if (c.suggestedTodoType) {
      make.className = 'primary';
      const label = snapshot?.todoTypes.find((t) => t.id === c.suggestedTodoType)?.label;
      make.title = `${c.author} suggests a to-do: ${label ?? c.suggestedTodoType}`;
    } else {
      make.title = 'Turn this comment into a to-do';
    }
    make.addEventListener('click', () => {
      const todoType = select.value === 'custom' ? custom.value.trim() : select.value;
      if (select.value === 'custom' && !todoType) {
        custom.focus();
        return;
      }
      post({
        type: 'comment.makeTodo',
        commentId: c.commentId,
        ...(todoType ? { todoType } : {}),
        ...noteScope(pdfNote),
      });
    });
    row.append(select, custom, make);
    return row;
  }

  /** The drafts with words or pictures, as stored (the open box's marked). */
  function draftList(): CommentDraft<OpenEditor>[] {
    const list: CommentDraft<OpenEditor>[] = [];
    for (const [key, body] of drafts) {
      const kept = draftBoxes.get(key);
      const pictures = draftPictures.get(key);
      if (!kept || !hasDraftContent({ body, pictures })) continue;
      const open = openEditor !== null && editorKey(openEditor) === key;
      list.push({
        anchor: kept.box,
        body,
        updatedAt: kept.updatedAt,
        ...(pictures ? { pictures } : {}),
        ...(open ? { open } : {}),
      });
    }
    return list;
  }

  function storeDrafts(): void {
    if (!draftsProject) return;
    const sidebarDrafts = { projectRoot: draftsProject, drafts: draftList() };
    vscode?.setState({ ...((vscode.getState() as object | undefined) ?? {}), sidebarDrafts });
    vscode?.postMessage({ type: 'sidebar.draftsChanged', ...sidebarDrafts });
  }

  /** `list` as the drafts, its open box opened (focused once on screen). */
  function useDrafts(list: readonly CommentDraft<OpenEditor>[]): void {
    for (const draft of list) {
      const key = editorKey(draft.anchor);
      drafts.set(key, draft.body);
      draftBoxes.set(key, { box: draft.anchor, updatedAt: draft.updatedAt });
      if (draft.pictures) draftPictures.set(key, draft.pictures);
      else draftPictures.delete(key);
      if (draft.open && !openEditor) {
        openEditor = draft.anchor;
        focusEditorKey = key;
      }
    }
  }

  /**
   * The host's drafts for the project whose list comes next: added to the view's own, or (for
   * another project) in their place, with those saved before a reload.
   */
  function takeHostDrafts(projectRoot: string, stored: unknown): void {
    const theirs = parseDrafts(stored, parseDraftBox);
    let mine = draftList();
    if (projectRoot !== draftsProject) {
      drafts.clear();
      draftBoxes.clear();
      draftPictures.clear();
      trays.clear();
      openEditor = null;
      mine = projectRoot === savedProject ? savedDrafts : [];
      // Later the host holds them: drafts thrown away since must not come back from here.
      savedProject = null;
      draftsProject = projectRoot;
    }
    useDrafts(mergeDrafts(mine, theirs, sameBox));
    storeDrafts();
    render();
  }

  /** A box gone with what is in it, whether it is open or not; the list not drawn yet. */
  function dropBox(key: string): void {
    for (const kept of [drafts, draftBoxes, draftPictures, trays]) kept.delete(key);
    if (openEditor && editorKey(openEditor) === key) openEditor = null;
    storeDrafts();
  }

  /** The open box gone with what is in it, the list not drawn yet. */
  function dropEditor(): void {
    if (openEditor) dropBox(editorKey(openEditor));
    else storeDrafts();
  }

  function closeEditor(): void {
    dropEditor();
    render();
  }

  /** Leaves the open box, if nothing was written in it: else it stays, and this is false. */
  function leaveBox(): boolean {
    if (openEditor && openBox?.changed()) return false;
    if (openEditor) dropEditor();
    return true;
  }

  /** Close the box; its text stays as a draft (the same box opened again shows it). */
  function parkEditor(): void {
    openEditor = null;
    storeDrafts();
    render();
  }

  function startEditor(editor: OpenEditor): void {
    openEditor = editor;
    if (calm) activate(editor.card);
    focusEditorKey = editorKey(editor);
    render();
  }

  /** The pictures of a box that is open or was: they are its draft's, as its words are. */
  function picturesOf(editor: OpenEditor): PicturePlace {
    const key = editorKey(editor);
    return {
      get: () => draftPictures.get(key) ?? [],
      set: (pictures) => {
        if (pictures.length > 0) draftPictures.set(key, pictures);
        else draftPictures.delete(key);
        drafts.set(key, drafts.get(key) ?? '');
        draftBoxes.set(key, { box: editor, updatedAt: Date.now() });
        storeDrafts();
      },
    };
  }

  /** The tray called `key`, in `box` as it is drawn now. */
  function trayIn(box: HTMLElement, key: string, place: PicturePlace): PictureTray {
    let tray = trays.get(key);
    if (!tray) {
      const field = `[data-editor-key="${CSS.escape(key)}"] textarea`;
      tray = new PictureTray(
        pictureDesk,
        () => place,
        () => body.querySelector<HTMLElement>(field),
      );
      trays.set(key, tray);
    }
    tray.takeFrom(box);
    tray.refresh();
    return tray;
  }

  /** The pictures of a comment or reply, small; one opens over the window. */
  const drawAttached = (attached: readonly PictureView[]) =>
    pictureRow(
      attached,
      ({ file }) => `${projectUri ?? ''}/${file}`,
      ({ picture, label }) => vscode?.postMessage({ type: 'picture.open', picture, label }),
    );

  /** The reply, edit or Add Comment box: Dictate, Cmd/Ctrl+Enter sends, Escape cancels. */
  function renderEditor(editor: OpenEditor, initial = ''): HTMLElement {
    const key = editorKey(editor);
    const labels = {
      // Nothing written here goes out by itself (KF D87).
      reply: { submit: calm ? 'Reply' : 'Send', placeholder: 'Reply…' },
      instruct: {
        submit: 'Add instruction',
        placeholder: calm
          ? 'What should the agent do?'
          : 'What should the agent do? It gets this with your next send.',
      },
      follow: { submit: 'Accept and instruct', placeholder: 'What should change next?' },
      instead: { submit: 'Reject and instruct', placeholder: 'What should it do instead?' },
      edit: { submit: 'Save', placeholder: 'Edit comment…' },
      promote: { submit: 'Convert', placeholder: 'Turn this highlight into a comment…' },
      about: { submit: 'Save note', placeholder: 'What is this change for?' },
    }[editor.mode];
    const box = document.createElement('div');
    box.className = 'ptx-sb-inline-editor';
    box.dataset.editorKey = key;
    const textarea = document.createElement('textarea');
    textarea.placeholder = labels.placeholder;
    textarea.value = drafts.get(key) ?? initial;
    textarea.addEventListener('input', () => {
      drafts.set(key, textarea.value);
      draftBoxes.set(key, { box: editor, updatedAt: Date.now() });
      storeDrafts();
    });
    // A note kept in a PDF has words only.
    const place = PICTURE_MODES.has(editor.mode) && !editor.pdfNote ? picturesOf(editor) : null;
    const tray = place && trayIn(box, key, place);
    const attached = () => place?.get() ?? [];
    // Escape or Cancel with typed words asks first (KF D21).
    const prompt = createDiscardPrompt();
    const changed = () =>
      attached().length > 0 ||
      ((hasDraftText(textarea.value) || editor.mode === 'about') && textarea.value !== initial);
    const cancel = (then?: () => void) => {
      const and = (close: () => void) => () => {
        close();
        then?.();
      };
      if (prompt.isOpen()) {
        prompt.close();
        textarea.focus();
      } else if (changed()) {
        prompt.ask(and(closeEditor), and(parkEditor), textarea);
      } else {
        and(closeEditor)();
      }
    };
    openBox = { changed, cancel };
    const submit = () => {
      const text = textarea.value.trim();
      if (editor.mode === 'about') {
        if (text === initial.trim()) return closeEditor();
        // The box stays until it is stored: refused, the words are still here.
        const revisionId = editor.card.slice('revision:'.length);
        const request = `note:${revisionId}`;
        following.set(request, { box: key, failed: false });
        requestOnce(
          request,
          (requestId) => ({ type: 'revision.note', revisionId, note: text, requestId }),
          submitBtn,
        );
        return;
      }
      const pictures = attached();
      const withPictures = pictures.length > 0 ? { pictures } : {};
      if (!text && pictures.length === 0) return;
      if (editor.mode === 'follow') {
        // The box stays until the change is in the paper: refused, the words are still here.
        const revisionId = editor.card.slice('revision:'.length);
        following.set(`accept:${revisionId}`, { box: key, failed: false });
        acceptSuggestion(revisionId, { resolve: true, instruct: text, ...withPictures }, submitBtn);
        return;
      }
      if (editor.mode === 'instead') {
        const revisionId = editor.card.slice('revision:'.length);
        const request = `reject:${revisionId}`;
        following.set(request, { box: key, failed: false });
        requestOnce(
          request,
          (requestId) => ({
            type: 'revision.rejectAndInstruct',
            revisionIds: groupOf(revisionId),
            instruct: text,
            ...withPictures,
            ...(editor.commentId ? { commentId: editor.commentId } : {}),
            requestId,
          }),
          submitBtn,
        );
        return;
      }
      if (pictures.length > 0) {
        // The box stays until they are stored with the paper: refused, all of it is still here.
        const request = `${editor.mode === 'instruct' ? 'answer' : 'reply'}:${editor.commentId}`;
        following.set(request, { box: key, failed: false });
        requestOnce(
          request,
          (requestId) => ({
            type: editor.mode === 'instruct' ? 'agent.answer' : 'comment.reply',
            commentId: editor.commentId,
            body: text,
            pictures,
            requestId,
          }),
          submitBtn,
        );
        return;
      }
      if (editor.mode === 'instruct') {
        const { commentId } = editor;
        // An answer still on its way: the words wait in the box.
        if (waiting.has(`answer:${commentId}`)) return;
        sendFrom(editor, text, (requestId) => {
          waiting.set(`answer:${commentId}`, requestId);
          return { type: 'agent.answer', commentId, body: text, requestId };
        });
        closeEditor();
        return;
      }
      const type =
        editor.mode === 'reply'
          ? 'comment.reply'
          : editor.mode === 'edit'
            ? 'comment.edit'
            : 'comment.promote';
      sendFrom(editor, text, (requestId) => ({
        type,
        commentId: editor.commentId,
        ...(editor.mode === 'edit' && editor.replyId ? { replyId: editor.replyId } : {}),
        body: text,
        ...noteScope(editor.pdfNote),
        requestId,
      }));
      closeEditor();
    };
    textarea.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
        ev.preventDefault();
        send();
      } else if (ev.key === 'Escape') {
        ev.stopPropagation();
        cancel();
      }
    });
    const send = () => (tray ? tray.whenReady(submit) : submit());
    const actions = document.createElement('div');
    actions.className = 'ptx-sb-actions';
    const submitBtn = document.createElement('button');
    submitBtn.className = 'primary';
    submitBtn.textContent = labels.submit;
    submitBtn.addEventListener('click', send);
    const { commentId } = editor;
    const dictateBtn = dictateButton(
      textarea,
      () => post({ type: 'dictate', ...(commentId ? { commentId } : {}) }),
      calm,
    );
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => cancel());
    actions.append(submitBtn, ...(calm ? [cancelBtn, dictateBtn] : [dictateBtn, cancelBtn]));
    box.append(textarea);
    if (tray) {
      // A line of its own: in the narrowest panel the others fill theirs.
      const more = document.createElement('div');
      more.className = 'ptx-sb-actions';
      more.append(tray.button);
      box.append(tray.element, more);
    }
    box.append(actions, prompt.element);
    return box;
  }

  function trashButton(action: CardAction): HTMLButtonElement {
    const btn = actionButton({ ...action, title: action.label, className: 'ptx-sb-trash-btn' });
    btn.innerHTML = TRASH_SVG;
    btn.setAttribute('aria-label', action.label);
    return btn;
  }

  /**
   * The passages an undecided comment's quote matches (KF D27): each with its file, line and
   * the words around it, and Choose, which anchors the comment there (sent once until the host
   * answers).
   */
  function renderAnchorCandidates(
    c: SidebarCommentItem,
    candidates: NonNullable<SidebarCommentItem['anchorCandidates']>,
  ): HTMLElement {
    const box = document.createElement('div');
    box.className = 'ptx-sb-candidates';
    const intro = document.createElement('div');
    intro.className = 'ptx-sb-candidates-intro';
    intro.textContent = `${candidates.length} places match its text. Choose the one it is on:`;
    box.appendChild(intro);
    const chooseKey = `anchor:${c.commentId}`;
    const buttons: HTMLButtonElement[] = [];
    for (const candidate of candidates) {
      const row = document.createElement('div');
      row.className = 'ptx-sb-candidate';
      const text = document.createElement('div');
      text.className = 'ptx-sb-candidate-text';
      const where = document.createElement('div');
      where.className = 'ptx-sb-candidate-where';
      where.textContent = `${candidate.relPath} · line ${candidate.line}`;
      const context = document.createElement('div');
      context.className = 'ptx-sb-candidate-context';
      context.textContent = candidate.context;
      text.append(where, context);
      const choose = document.createElement('button');
      choose.textContent = 'Choose';
      choose.title = `Anchor ${nameOf(c.commentId)} at ${candidate.relPath}, line ${candidate.line}`;
      choose.disabled = waiting.has(chooseKey);
      choose.addEventListener('click', () => {
        for (const button of buttons) button.disabled = true;
        requestOnce(chooseKey, (requestId) => ({
          type: 'comment.chooseAnchor',
          commentId: c.commentId,
          candidate: candidate.candidate,
          relPath: candidate.relPath,
          from: candidate.from,
          requestId,
        }));
      });
      buttons.push(choose);
      row.append(text, choose);
      box.appendChild(row);
    }
    return box;
  }

  /** Whether a comment has gone to an agent, as its card's meta line says it. */
  function sendStateText(c: SidebarCommentItem): string | undefined {
    switch (c.sendState) {
      case 'unsent':
        return `${c.unsentCount} not sent to the agent`;
      case 'waiting':
        return 'Sent · waiting for the agent';
      case 'answered':
        return 'The agent answered';
      default:
        return undefined;
    }
  }

  /** A to-do's checkbox: done resolves it, undone reopens it. */
  function todoCheck(c: SidebarCommentItem, pdfNote: boolean): HTMLInputElement {
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'ptx-sb-todo-check';
    check.checked = Boolean(c.done);
    check.title = c.done ? 'Done: uncheck to reopen' : 'Mark done';
    check.setAttribute('aria-label', check.title);
    check.addEventListener('change', () => {
      post({
        type: check.checked ? 'comment.resolve' : 'comment.reopen',
        commentId: c.commentId,
        ...noteScope(pdfNote),
      });
    });
    return check;
  }

  const cardKeyOf = (c: SidebarCommentItem, pdfNote: boolean): CardKey =>
    pdfNote ? `note:${c.commentId}` : `comment:${c.commentId}`;

  /** One Resolve request per card, from its button or its thread's accepted entry (D35). */
  const resolveOnce = (c: SidebarCommentItem, pdfNote: boolean, button: HTMLButtonElement) =>
    requestOnce(
      `resolve:${cardKeyOf(c, pdfNote)}`,
      (requestId) => ({
        type: 'comment.resolve',
        commentId: c.commentId,
        requestId,
        ...noteScope(pdfNote),
      }),
      button,
    );

  /** The person's answer to the agent on a comment (KF D71), for the next send (KF D87). */
  const answerAgent = (commentId: string, answer: { entryId?: string }) =>
    requestOnce(`answer:${commentId}`, (requestId) => ({
      type: 'agent.answer',
      commentId,
      ...answer,
      requestId,
    }));

  /** A reply of whoever is looking, which they can edit. */
  const isMine = (entry: SidebarThreadEntry) =>
    Boolean(entry.replyId) && !entry.byAgent && entry.name === snapshot?.me;

  const editBox = (c: SidebarCommentItem, pdfNote: boolean, replyId?: string): OpenEditor => ({
    mode: 'edit',
    card: cardKeyOf(c, pdfNote),
    commentId: c.commentId,
    ...(replyId ? { replyId } : {}),
    pdfNote,
  });

  /** A message of the person's own: a double click on it edits it where it stands (KF D96). */
  const editsOnDoubleClick = (message: HTMLElement, box: OpenEditor) => {
    message.title = 'Double-click to edit';
    message.addEventListener('click', (ev) => {
      if (ev.detail < 2 && !(ev.target as HTMLElement).closest('button, input')) clickedOn = box;
    });
  };

  /** What can be done on a comment's card, in the order its buttons stand; Delete is last. */
  function commentActions(
    c: SidebarCommentItem,
    isHistory: boolean,
    pdfNote: boolean,
  ): CardAction[] {
    const key = cardKeyOf(c, pdfNote);
    const actions: CardAction[] = [];
    const hasPlace = !pdfNote && !isAboutThePaper(c);
    if (hasPlace && c.relPath) {
      const relPath = c.relPath;
      actions.push(
        {
          name: 'doc',
          label: 'Doc',
          run: () =>
            post({
              type: 'reveal.doc',
              relPath,
              from: c.from,
              to: c.to,
              commentId: c.commentId,
            }),
        },
        {
          name: 'source',
          label: 'Source',
          run: () => post({ type: 'jump.source', relPath, offset: c.from }),
        },
      );
    }
    if (hasPlace && (c.page || c.relPath)) {
      actions.push({
        name: 'pdf',
        label: 'PDF',
        run: () =>
          post({
            type: 'reveal.pdf',
            relPath: c.relPath,
            offset: c.from,
            page: c.page,
            commentId: c.commentId,
          }),
      });
    }
    const editorFor = (mode: OpenEditor['mode']) => () =>
      startEditor({ mode, card: key, commentId: c.commentId, pdfNote });
    if (c.isHighlight) {
      actions.push({ name: 'add-comment', label: 'Add Comment', run: editorFor('promote') });
    } else {
      const said = isHistory ? undefined : c.agentSaid;
      const answering = waiting.has(`answer:${c.commentId}`);
      if (said?.kind === 'waits') {
        actions.push({
          name: 'approve',
          label: 'Approve',
          title: said.ifApproved
            ? `With your next send, tells the agent to go ahead: ${said.ifApproved}`
            : 'With your next send, tells the agent to go ahead with what it proposes',
          ...(said.ifApproved ? { className: 'primary' } : {}),
          disabled: answering,
          run: (button) => {
            button.disabled = true;
            answerAgent(c.commentId, { entryId: said.entryId });
          },
        });
      }
      if (said) {
        actions.push({
          name: 'instruct',
          label: 'Instruct…',
          title: 'Write what the agent should do here; it goes with your next send',
          disabled: answering,
          run: editorFor('instruct'),
        });
      }
      // After the agent's answer, Instruct… is the reply.
      if (!said) actions.push({ name: 'reply', label: 'Reply', run: editorFor('reply') });
      if (calm && !pdfNote && !isHistory && turnOf(c) === 'agent') {
        const takeBackKey = `takeBack:${c.commentId}`;
        actions.push({
          name: 'take-back',
          label: 'Take back',
          title: 'It goes with your next send again, instead of waiting for the agent',
          disabled: waiting.has(takeBackKey),
          run: (button) =>
            requestOnce(
              takeBackKey,
              (requestId) => ({ type: 'agent.takeBack', commentIds: [c.commentId], requestId }),
              button,
            ),
        });
      }
      const last = calm ? c.thread?.filter(isMine).at(-1) : undefined;
      if (last) {
        actions.push({
          name: 'edit-reply',
          label: 'Edit your last reply',
          run: () => startEditor(editBox(c, pdfNote, last.replyId)),
        });
      }
      actions.push({
        name: 'edit',
        label: last ? 'Edit the comment' : 'Edit',
        run: () => startEditor(editBox(c, pdfNote)),
      });
    }

    if (!isHistory) {
      // A to-do is marked done with its checkbox; a highlight has nothing to resolve.
      if (!c.isTodo && !c.isHighlight) {
        actions.push({
          name: 'resolve',
          label: 'Resolve',
          // All it asked for is in the paper: the one thing left to do (KF D35).
          ...(calm && c.thread?.some((entry) => entry.canResolve) ? { className: 'primary' } : {}),
          disabled: waiting.has(`resolve:${key}`),
          run: (button) => resolveOnce(c, pdfNote, button),
        });
      }
      // Send to Agent: its unsent comment and replies, else the comment itself (KF D31).
      if (!pdfNote && !c.isHighlight && c.thread) {
        const sendKey = `send:${c.commentId}`;
        actions.push({
          name: 'send-to-agent',
          label: c.unsentCount
            ? calm
              ? 'Send only this now'
              : `Send to Agent (${c.unsentCount})`
            : c.agentSaid?.kind === 'nothing'
              ? 'Send again'
              : 'Send to Agent',
          title: c.unsentCount
            ? 'Send what is new on this comment to the agent'
            : 'Send this comment to the agent again',
          className: 'ptx-sb-send-card',
          disabled: waiting.has(sendKey),
          run: (button) => {
            const unsent = (snapshot?.unsent ?? []).filter(
              (item) => item.commentId === c.commentId,
            );
            const items = unsent.length > 0 ? unsent : [{ commentId: c.commentId }];
            requestOnce(sendKey, (requestId) => sendMessage(items, requestId), button);
          },
        });
      }
    } else if (!c.isTodo) {
      if (c.canReopen) {
        actions.push({
          name: 'reopen',
          label: 'Reopen',
          run: () =>
            post({ type: 'comment.reopen', commentId: c.commentId, ...noteScope(pdfNote) }),
        });
      }
      if (c.canSupersede && !pdfNote) {
        actions.push({
          name: 'supersede',
          label: 'Supersede',
          run: () => post({ type: 'comment.supersede', commentId: c.commentId }),
        });
      }
    }
    if (c.status !== 'deleted') {
      const deleteKey = `delete:${key}`;
      actions.push({
        name: 'delete',
        label: c.isHighlight ? 'Delete highlight' : 'Delete comment',
        disabled: waiting.has(deleteKey),
        run: (button) =>
          requestOnce(
            deleteKey,
            (requestId) => ({
              type: 'comment.delete',
              commentId: c.commentId,
              requestId,
              ...noteScope(pdfNote),
            }),
            button,
          ),
      });
    }
    return actions;
  }

  /** What a thread's own buttons do: decide a suggestion, or resolve its comment. */
  const threadActions = (c: SidebarCommentItem, pdfNote: boolean): ThreadActions => ({
    accept: (revisionId) => post({ type: 'revision.accept', revisionIds: groupOf(revisionId) }),
    reject: rejectSuggestion,
    alsoChanges: (revisionId) =>
      alsoChanges(
        revisionId,
        calm && !isOpen(cardKeyOf(c, pdfNote)) && !isFoundInPlaces(revisionId),
      ),
    resolve: (button) => {
      resolveOnce(c, pdfNote, button);
      render(); // The card's own Resolve waits with it.
    },
    pictures: drawAttached,
    waiting: (waitKey) => waiting.has(waitKey),
  });

  const isOpen = (key: CardKey) =>
    activeCard === key || openAround === key || openEditor?.card === key;

  // What is looked for in the list (⌘F in the desktop app) is found folded away too.
  const isFound = (...texts: ReadonlyArray<string | undefined>) =>
    hasLookedFor !== undefined && texts.some((text) => text && hasLookedFor!(text));
  /** The words of changes, with those one put in and another took out again. */
  const wordsOfChanges = (
    changes: ReadonlyArray<Pick<SidebarGroupPlace, 'removed' | 'inserted' | 'writers'>> = [],
  ) =>
    changes.flatMap(({ removed, inserted, writers }) => [
      removed,
      inserted,
      writers?.put?.map(({ text }) => text).join(''),
    ]);
  /** The lines of LaTeX of a format change, shown from its menu. */
  const isFoundInLines = (rev: SidebarRevisionItem) =>
    isFound(...(rev.format?.sources ?? []).flatMap(({ relPath, diff }) => [relPath, diff]));
  /** The other places it changes: their words are shown once its card is open. */
  const isFoundInPlaces = (revisionId: string) =>
    hasLookedFor !== undefined && isFound(...wordsOfChanges(otherPlaces(revisionId)));
  const isFoundInChange = (rev: SidebarRevisionItem) =>
    isFound(
      ...[reasonOf(rev), rev.check?.note, ...(rev.format?.what ?? [])],
      ...pagesWords(rev.format?.pages ?? []),
      ...wordsOfChanges(rev.changes),
      ...wordsOfChanges(rev.check?.was),
    ) ||
    isFoundInLines(rev) ||
    isFoundInPlaces(rev.revisionId) ||
    (hasLookedFor !== undefined &&
      isFound(...otherPlaces(rev.revisionId).map(({ where }) => where)));
  const isFoundInThread = (c: SidebarCommentItem) =>
    (c.thread ?? []).some((e) => isFound(e.text, e.ifApproved, ...wordsOfChanges(e.changes)));
  const isFoundOn = (c: SidebarCommentItem) =>
    isFound(quoteWords(c), ...wordsOf(c)) || isFoundInThread(c);
  /** By what a card is called too (`Ann · 12`), which it shows however much is folded on it. */
  const isFoundByName = (id: string) => hasLookedFor !== undefined && isFound(nameOf(id));
  const isFoundComment = (c: SidebarCommentItem) => isFoundByName(c.commentId) || isFoundOn(c);
  const isFoundRevision = (rev: SidebarRevisionItem) =>
    isFoundByName(rev.revisionId) || isFoundInChange(rev);
  const isFoundIn = (item: CalmItem) =>
    'comment' in item
      ? isFoundComment(item.comment) || item.answers.some(isFoundRevision)
      : isFoundRevision(item.revision);

  /**
   * A click on a card (not its controls) opens it and shows it in the paper, and never closes it:
   * what is on it can be read, selected and double-clicked (KF D97). Its triangle, or Enter on
   * the card, opens and closes it; returned for the triangle.
   */
  function opensOnClick(card: HTMLElement, key: CardKey, show: () => void): () => void {
    const open = () => {
      markActive(key);
      show();
    };
    const toggle = () => {
      if (!isOpen(key)) return open();
      // Something is written on it: what to do with that is asked first.
      const fold = () => {
        closeCard(key);
        body.querySelector<HTMLElement>(cardSelector(key))?.focus({ preventScroll: true });
      };
      if (openEditor?.card === key && !leaveBox()) openBox?.cancel(fold);
      else fold();
    };
    card.addEventListener('click', (ev) => {
      const target = ev.target as HTMLElement;
      if (target.closest('button, input, select, textarea, label, .ptx-sb-amend')) return;
      // A suggestion's card on its comment's card: the click is its own.
      if (target.closest('.ptx-sb-card') !== card) return;
      // The rest of a double click, or words being selected to copy.
      if (ev.detail > 1 || !window.getSelection()?.isCollapsed) return;
      if (openEditor?.card === key) return;
      leaveBox();
      open();
    });
    card.tabIndex = 0;
    card.addEventListener('keydown', (ev) => {
      if (ev.target !== card || (ev.key !== 'Enter' && ev.key !== ' ')) return;
      ev.preventDefault();
      toggle();
    });
    return toggle;
  }

  /** The calm list's card of a comment, with the pending suggestions that answer it. */
  function renderCalmComment(
    c: SidebarCommentItem,
    answering: readonly SidebarRevisionItem[],
    pdfNote = false,
  ): HTMLElement {
    const key = cardKeyOf(c, pdfNote);
    const isHistory = isClosedItem(c);
    const editing = openEditor?.card === key ? openEditor : null;
    const open = isOpen(key);
    const card = document.createElement('div');
    card.className = `ptx-sb-card${c.isTodo ? ' ptx-sb-todo' : ''}${c.done ? ' done' : ''}${open ? ' active' : ''}`;
    card.classList.toggle('ptx-sb-has-found', isFoundOn(c));
    if (pdfNote) card.dataset.noteId = c.commentId;
    else card.dataset.commentId = c.commentId;
    const toggle = opensOnClick(card, key, () => {
      // About the paper as a whole: there is nowhere to go.
      if (isAboutThePaper(c)) return;
      post({ type: 'comment.locate', commentId: c.commentId, ...noteScope(pdfNote) });
    });

    const canBeTodo = !isHistory && !c.isTodo && !c.isHighlight;
    const actions = commentActions(c, isHistory, pdfNote);
    if (canBeTodo) {
      actions.push({
        name: 'make-todo',
        label: 'Make To-do',
        run: () => {
          choosingTodo = key;
          render();
        },
      });
    }
    const todoLabel = (id: string) => snapshot?.todoTypes.find((t) => t.id === id)?.label ?? id;
    const todo = !canBeTodo
      ? undefined
      : open && choosingTodo === key
        ? renderMakeTodo(c, pdfNote)
        : c.suggestedTodoType
          ? actionButton({
              name: 'make-todo',
              label: `Make it a to-do: ${todoLabel(c.suggestedTodoType)}`,
              title: `${c.author} suggests a to-do`,
              className: 'ptx-sb-suggested-todo',
              run: () =>
                post({
                  type: 'comment.makeTodo',
                  commentId: c.commentId,
                  todoType: c.suggestedTodoType,
                  ...noteScope(pdfNote),
                }),
            })
          : undefined;
    const { entries, more, sentAt } = calmThread(c, answering, open || isFoundInThread(c));
    const mine = !c.byAgent && c.author === snapshot?.me && !c.isHighlight;
    const clash = todosPage && snapshot ? clashWords(c, snapshot) : undefined;
    // Under no heading that says it, as Review's are.
    const sending = todosPage ? sendingWords(c) : undefined;
    const replyEdited = editing?.mode === 'edit' ? editing.replyId : undefined;
    drawCalmComment(card, c, {
      number: numberOf(c.commentId),
      open,
      toggle,
      said: drawWords(c, 'ptx-sb-words'),
      ...(mine
        ? { own: (message: HTMLElement) => editsOnDoubleClick(message, editBox(c, pdfNote)) }
        : {}),
      ...(snapshot?.me ? { me: snapshot.me } : {}),
      actions,
      ...(c.isTodo ? { check: todoCheck(c, pdfNote) } : {}),
      ...(editing?.mode === 'edit' && !replyEdited ? { edit: renderEditor(editing, c.body) } : {}),
      ...(editing && editing.mode !== 'edit' ? { reply: renderEditor(editing, '') } : {}),
      ...(clash ? { clash } : {}),
      ...(sending ? { sending } : {}),
      ...(!pdfNote && !isHistory && c.anchorCandidates?.length
        ? { candidates: renderAnchorCandidates(c, c.anchorCandidates) }
        : {}),
      ...(todo ? { todo } : {}),
      thread: renderThread(c.commentId, entries, {
        open: true,
        foldable: false,
        onToggle: render,
        actions: threadActions(c, pdfNote),
        calm: {
          me: snapshot?.me,
          own: (entry, message) => {
            if (isMine(entry)) editsOnDoubleClick(message, editBox(c, pdfNote, entry.replyId));
          },
          edit: (entry) =>
            editing && replyEdited && entry.replyId === replyEdited
              ? renderEditor(editing, entry.text ?? '')
              : undefined,
        },
      }),
      more,
      answers: answering.map((rev) => renderCalmRevision(rev, c.commentId)),
      answering,
      place: placeWords(c, (snapshot?.documents.length ?? 0) > 1),
      ...(sentAt ? { sentAt } : {}),
      ...(c.attached ? { attached: drawAttached(c.attached) } : {}),
    });
    return card;
  }

  /** The calm list's card of a suggestion, pending or settled, and the comment it is under. */
  function renderCalmRevision(rev: SidebarRevisionItem, commentId = ''): HTMLElement {
    const key: CardKey = `revision:${rev.revisionId}`;
    const editing = amendBox?.revisionId === rev.revisionId;
    const instructing = openEditor?.card === key ? openEditor : null;
    const open = isOpen(key) || editing;
    const batch = snapshot?.pendingBatches.find((b) => b.batchId === rev.batchId);
    const by = rev.suggestedBy;
    const conflicting = rev.status === 'conflicting' || Boolean(rev.conflictReasons?.length);
    const card = document.createElement('div');
    card.className = `ptx-sb-card${batch ? '' : ' ptx-sb-settled'}${conflicting ? ' conflict' : ''}${open ? ' active' : ''}`;
    card.dataset.revisionId = rev.revisionId;
    card.classList.toggle('ptx-sb-has-found', isFoundInChange(rev));
    const toggle = opensOnClick(card, key, () => {
      // How the paper is set is in no words of it to go to.
      if (!rev.relPath || rev.format) return;
      post({
        type: 'reveal.doc',
        relPath: rev.relPath,
        from: rev.from,
        to: rev.to,
        revisionId: rev.revisionId,
        inFront: true,
      });
    });
    drawCalmRevision(card, rev, {
      open,
      toggle,
      number: numberOf(rev.revisionId),
      who: by?.name ?? batch?.by ?? '',
      byAgent: by?.agent ?? batch?.origin.startsWith('agent_') ?? false,
      ...(snapshot?.me ? { me: snapshot.me } : {}),
      // The note is written on the card that is open.
      actions: batch
        ? revisionActions(rev, commentId).filter((action) => open || action.name !== 'note')
        : placeActions(rev),
      ...(editing ? { edit: amendBox!.element } : {}),
      ...(instructing && batch
        ? { instruct: renderEditor(instructing, instructing.mode === 'about' ? rev.note : '') }
        : {}),
      sources: (open && linesShown.has(rev.revisionId)) || isFoundInLines(rev),
      ...(batch
        ? { also: alsoChanges(rev.revisionId, !open && !isFoundInPlaces(rev.revisionId)) }
        : {}),
      ...(projectUri ? { projectUri } : {}),
      whole: isFoundInChange(rev),
      ...(batch ? { changed: changedWith(rev.revisionId) } : {}),
    });
    return card;
  }

  /** What a thing is called on screen; its number while the host has not said. */
  const nameOf = (id: string): string => snapshot?.shown[id] ?? id;
  const numberOf = (id: string): CardNumber => ({
    name: nameOf(id),
    copy: () => post({ type: 'number.copy', id }),
  });
  /** Words of a comment; an agent's with what it names as people read it. */
  const named = (c: SidebarCommentItem, words: string): string =>
    c.byAgent && snapshot ? withShownNames(words, snapshot.shown) : words;
  /** All a comment's card has of its text. */
  const wordsOf = (c: SidebarCommentItem): string[] =>
    partsSaid(c.body, c.checkedQuote).flatMap((part) =>
      typeof part === 'string' ? [named(c, part)] : [part.words, checkedAgainst(part)],
    );
  /** The same drawn: what was typed, and what it quotes where that was checked (KF D186). */
  const drawWords = (c: SidebarCommentItem, className = ''): HTMLElement[] =>
    drawSaid(c.body, c.checkedQuote, (words) => {
      const typed = document.createElement('div');
      typed.className = className;
      typed.textContent = named(c, words);
      return typed;
    });

  /**
   * A comment, to-do or highlight card. `pdfNote`: a note stored in the reader-mode PDF on
   * screen, whose actions go to that PDF and which has no source to show.
   */
  function renderCommentCard(
    c: SidebarCommentItem,
    isHistory: boolean,
    pdfNote = false,
  ): HTMLElement {
    if (calm) return renderCalmComment(c, [], pdfNote);
    const key = cardKeyOf(c, pdfNote);
    const card = document.createElement('div');
    card.className = `ptx-sb-card${c.isTodo ? ' ptx-sb-todo' : ''}${c.done ? ' done' : ''}${activeCard === key ? ' active' : ''}`;
    if (pdfNote) card.dataset.noteId = c.commentId;
    else card.dataset.commentId = c.commentId;
    card.title = 'Click to show it where it was made';
    // Clicking the card (not its controls) shows the comment where it was made.
    card.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('button, input, select, textarea, label')) return;
      markActive(key);
      post({ type: 'comment.locate', commentId: c.commentId, ...noteScope(pdfNote) });
    });

    const head = document.createElement('div');
    head.className = 'ptx-sb-card-head';
    const title = document.createElement('strong');
    const name = pdfNote ? c.author : nameOf(c.commentId);
    title.textContent = name;
    if (c.formerly) title.title = `Was ${c.formerly}`;
    if (!pdfNote) copiesNumber(title, numberOf(c.commentId));
    if (c.isTodo) {
      const check = todoCheck(c, pdfNote);
      const titleWrap = document.createElement('span');
      titleWrap.className = 'ptx-sb-todo-title';
      titleWrap.append(check, title);
      head.appendChild(titleWrap);
    } else {
      head.appendChild(title);
    }
    const pill = document.createElement('span');
    pill.className = `ptx-sb-pill${c.anchorStatus === 'ambiguous' || c.anchorStatus === 'orphaned' ? ' warn' : ''}`;
    pill.textContent = c.isHighlight
      ? 'Highlight'
      : c.isTodo
        ? `To-do · ${c.todoLabel ?? 'To-do'}${c.done ? ' · done' : ''}`
        : `${SURFACE_LABELS[c.surface]} · ${c.status}`;
    head.appendChild(pill);
    if (c.anchorLabel) {
      // How well it is anchored to its text (as PDF View's cards said).
      const anchor = document.createElement('span');
      anchor.className = `ptx-sb-anchor ${c.anchorStatus}`;
      anchor.textContent = c.anchorLabel;
      if (c.anchorDetail) anchor.title = c.anchorDetail;
      head.appendChild(anchor);
    }
    card.appendChild(head);

    const origin = document.createElement('div');
    origin.className = 'ptx-sb-origin';
    origin.textContent = c.origin;
    card.appendChild(origin);

    const pictures = picturesLine(c.pictures);
    if (pictures || c.quote || c.nearbyText) {
      const text = (c.quote ?? c.nearbyText)!;
      const q = document.createElement('div');
      q.className = 'ptx-sb-quote';
      q.textContent =
        pictures ??
        `${c.quote ? '' : 'near '}"${text.slice(0, 110)}${text.length > 110 ? '...' : ''}"`;
      card.appendChild(q);
    }
    if (!pdfNote && !isHistory && c.anchorCandidates && c.anchorCandidates.length > 0) {
      card.appendChild(renderAnchorCandidates(c, c.anchorCandidates));
    }

    const editing = openEditor?.card === key ? openEditor : null;
    if (editing?.mode === 'edit') {
      card.appendChild(renderEditor(editing, c.body));
    } else {
      card.append(...drawWords(c));
    }
    if (c.attached) card.appendChild(drawAttached(c.attached));

    const meta = document.createElement('div');
    meta.className = 'ptx-sb-meta';
    meta.textContent = [
      c.relPath,
      c.page ? `p.${c.page}` : undefined,
      c.externalSource,
      c.supersededBy ? `Superseded by ${c.supersededBy}` : undefined,
      // Replies are in the thread; a reader-mode PDF's notes have none, so they are counted.
      !c.thread && c.replies.length > 0
        ? `${c.replies.length} repl${c.replies.length === 1 ? 'y' : 'ies'}`
        : undefined,
      sendStateText(c),
    ]
      .filter(Boolean)
      .join(' · ');
    if (meta.textContent) card.appendChild(meta);

    // Its thread (KF D31, D35): the newest entry, the earlier ones folded (all on the page).
    const threadEl = renderThread(c.commentId, c.thread ?? [], {
      open: threadsPage || openThreads.has(c.commentId),
      foldable: !threadsPage,
      onToggle: () => {
        if (openThreads.has(c.commentId)) openThreads.delete(c.commentId);
        else openThreads.add(c.commentId);
        render();
      },
      actions: threadActions(c, pdfNote),
    });
    if (threadEl) card.appendChild(threadEl);

    const actions = document.createElement('div');
    actions.className = 'ptx-sb-actions';
    for (const action of commentActions(c, isHistory, pdfNote)) {
      actions.append(action.name === 'delete' ? trashButton(action) : actionButton(action));
    }

    card.appendChild(actions);
    if (editing && editing.mode !== 'edit') card.appendChild(renderEditor(editing, ''));
    if (!isHistory && !c.isTodo && !c.isHighlight) card.appendChild(renderMakeTodo(c, pdfNote));
    return card;
  }

  function closeAmend(): void {
    amendBox?.editor.destroy();
    amendBox = null;
    render();
  }

  /** Edit on a suggestion card: its text in a rich editor (or raw LaTeX) and its explanation. */
  function openAmend(rev: SidebarRevisionItem): void {
    amendBox?.editor.destroy();
    const element = document.createElement('div');
    element.className = 'ptx-sb-amend';
    const head = document.createElement('div');
    head.className = 'ptx-sb-card-head';
    const title = document.createElement('strong');
    title.textContent = `Amend ${nameOf(rev.revisionId)}`;
    const modeBtn = document.createElement('button');
    head.append(title, modeBtn);
    const editorHost = document.createElement('div');
    const explanation = document.createElement('input');
    explanation.className = 'ptx-sb-amend-explanation';
    explanation.placeholder = 'Amendment explanation...';
    explanation.value = rev.explanation;
    const warning = document.createElement('div');
    warning.className = 'ptx-sb-amend-warning';
    warning.setAttribute('role', 'alert');
    warning.hidden = true;
    const actions = document.createElement('div');
    actions.className = 'ptx-sb-actions';
    const save = document.createElement('button');
    save.className = 'primary';
    save.textContent = 'Save Amendment';
    save.disabled = true;
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    actions.append(save, cancel);
    element.append(head, editorHost, explanation, warning, actions);

    const changedExplanation = () => explanation.value.trim() !== rev.explanation.trim();
    const submit = () => {
      const { latex, changed } = editor.getValue();
      if (!changed && !changedExplanation()) return;
      const problem = halfPairMessage(rev.editableText ?? '', latex);
      if (problem) {
        warning.textContent = problem;
        warning.hidden = false;
        editor.focus();
        return;
      }
      const why = explanation.value.trim();
      const requestId = requestIdFor('amend');
      const box = amendBox!;
      sent.set(requestId, {
        about: `amend:${rev.revisionId}`,
        putBack() {
          // Another suggestion is edited by now: this one keeps its text for its own Edit.
          if (amendBox) return;
          amendBox = box;
          focusAmend = true;
          render();
        },
        isKept: () => box.editor.destroy(),
      });
      amendBox = null;
      render();
      post({
        type: 'revision.amend',
        revisionId: rev.revisionId,
        replacement: latex,
        // Left as it is, it stays as it was written: here it names things as people read them.
        ...(why && changedExplanation() ? { explanation: why } : {}),
        requestId,
      });
    };
    const editor = createDocSnippetEditor(editorHost, {
      onChange: (latex, changed) => {
        save.disabled = !changed && !changedExplanation();
        if (!warning.hidden) {
          const next = halfPairMessage(rev.editableText ?? '', latex);
          warning.textContent = next ?? '';
          warning.hidden = !next;
        }
      },
      onSubmit: submit,
    });
    const showMode = (state: { mode: 'doc' | 'raw'; canUseDoc: boolean }) => {
      modeBtn.style.display = state.canUseDoc ? '' : 'none';
      modeBtn.textContent = state.mode === 'doc' ? 'Raw LaTeX' : 'Doc View';
    };
    showMode(editor.load(rev.editableText ?? '', rev.relPath ?? ''));
    modeBtn.addEventListener('click', () => {
      showMode(editor.toggleMode());
      editor.focus();
    });
    explanation.addEventListener('input', () => {
      save.disabled = !editor.getValue().changed && !changedExplanation();
    });
    explanation.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
        ev.preventDefault();
        submit();
      }
    });
    save.addEventListener('click', submit);
    cancel.addEventListener('click', closeAmend);
    element.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        closeAmend();
      }
    });
    amendBox = { revisionId: rev.revisionId, element, editor };
    focusAmend = true;
  }

  /** Where a suggestion can be seen: Document View, its LaTeX source, the PDF. */
  function placeActions(rev: SidebarRevisionItem): CardAction[] {
    const { relPath, revisionId, from, to } = rev;
    if (rev.format) return formatActions(rev, rev.format);
    if (!relPath) return [];
    return [
      {
        name: 'doc',
        label: 'Doc',
        run: () => post({ type: 'reveal.doc', relPath, from, to, revisionId }),
      },
      {
        name: 'source',
        label: 'Source',
        run: () => post({ type: 'jump.source', relPath, offset: from }),
      },
      {
        name: 'pdf',
        label: 'PDF',
        run: () => post({ type: 'reveal.pdf', relPath, offset: from, revisionId }),
      },
    ];
  }

  /** The cards of a format change whose lines of LaTeX are shown. */
  const linesShown = new Set<string>();

  /** To judge another format of the paper: its Proposed PDF, and the lines of LaTeX. */
  function formatActions({ revisionId }: SidebarRevisionItem, format: SidebarFormatChange) {
    const several = format.pages.length > 1;
    return [
      ...format.pages.map(({ document, label }): CardAction => ({
        name: 'show-proposed',
        label: `Open the Proposed PDF${several ? ` of ${label}` : ''}`,
        title: 'Opens at the page you are reading; switch to the Original there to compare',
        run: () => post({ type: 'pdf.showProposed', document }),
      })),
      {
        name: 'source-lines',
        label: linesShown.has(revisionId) ? 'Hide the source lines' : 'Show the source lines',
        run: () => {
          if (!linesShown.delete(revisionId)) linesShown.add(revisionId);
          render();
        },
      },
    ];
  }

  /** A pending suggestion, first, and those it goes together with. */
  function groupOf(revisionId: string): string[] {
    const rev = snapshot?.pendingBatches
      .flatMap((batch) => batch.revisions)
      .find((r) => r.revisionId === revisionId);
    return [...new Set([revisionId, ...(rev?.group ?? [])])];
  }

  /** The places the others decided together with a suggestion change, as the paper is read. */
  function otherPlaces(revisionId: string): SidebarGroupPlace[] {
    const others = groupOf(revisionId).slice(1);
    return (snapshot?.groupPlaces ?? []).filter((place) => others.includes(place.revisionId));
  }

  /** Those places on its card, each going there when clicked (KF D126). */
  function alsoChanges(revisionId: string, brief = false): HTMLElement | undefined {
    const goTo = (place: SidebarGroupPlace) => {
      // Its card is the one chosen from now on, so that all of them are lit (KF D180).
      const key: CardKey = `revision:${revisionId}`;
      if (!isOpen(key) && body.querySelector(cardSelector(key))) markActive(key);
      post({
        type: 'reveal.doc',
        relPath: place.relPath!,
        from: place.from,
        to: place.to,
        revisionId: place.revisionId,
        ...(calm ? { inFront: true } : {}),
      });
    };
    return drawAlsoChanges(otherPlaces(revisionId), goTo, brief, snapshot?.me);
  }

  /** Reject a suggestion and those it goes together with. */
  function rejectSuggestion(revisionId: string): void {
    for (const id of groupOf(revisionId)) post({ type: 'revision.reject', revisionId: id });
  }

  /** Accept a suggestion (and those it goes together with) once, and what else goes with it. */
  function acceptSuggestion(
    revisionId: string,
    also: { resolve?: true; instruct?: string; pictures?: readonly CommentPicture[] } = {},
    button?: HTMLButtonElement,
  ): void {
    const revisionIds = groupOf(revisionId);
    requestOnce(
      `accept:${revisionId}`,
      (requestId) => ({
        type: 'revision.accept',
        revisionIds,
        ...also,
        ...anyway(revisionId),
        requestId,
      }),
      button,
    );
  }

  /** The files a suggestion would replace, with those it goes together with, that are newer. */
  function changedWith(revisionId: string): string[] {
    const group = new Set(groupOf(revisionId));
    const waiting = (snapshot?.pendingBatches ?? []).flatMap((batch) => batch.revisions);
    const changed = waiting.filter((rev) => group.has(rev.revisionId) && rev.changedFiles);
    return [...new Set(changed.flatMap((r) => r.changedFiles!.map(({ relPath }) => relPath)))];
  }

  /** Its card says that a file was changed since: Accept there is Accept anyway (KF D158). */
  const anyway = (revisionId: string): { replaceChanged?: true } =>
    changedWith(revisionId).length > 0 ? { replaceChanged: true } : {};

  /** Whether accepting these suggestions leaves nothing to decide on a comment they answer. */
  function settlesComment(revisionIds: readonly string[]): boolean {
    const pending = (snapshot?.pendingBatches ?? []).flatMap((batch) => batch.revisions);
    const answers = new Set(
      pending.filter((r) => revisionIds.includes(r.revisionId)).flatMap((r) => r.commentIds),
    );
    for (const other of pending) {
      if (!revisionIds.includes(other.revisionId)) {
        other.commentIds.forEach((id) => answers.delete(id));
      }
    }
    return snapshot?.openComments.some((c) => answers.has(c.commentId)) ?? false;
  }

  /**
   * Accept in the calm list (KF D86): with the comment it answers resolved, when that leaves
   * nothing to decide on it. Behind the arrow: with what to do next, rejected with what to do
   * instead (KF D110), or the comment left open.
   */
  function acceptActions(rev: SidebarRevisionItem, commentId: string): CardAction {
    const resolves = settlesComment(groupOf(rev.revisionId));
    const disabled = waiting.has(`accept:${rev.revisionId}`);
    const key: CardKey = `revision:${rev.revisionId}`;
    const accept = changedWith(rev.revisionId).length > 0 ? 'Accept anyway' : 'Accept';
    return {
      name: 'accept',
      label: resolves ? `${accept} and resolve` : accept,
      ...(resolves ? { title: 'Puts it in the paper and resolves the comment it answers' } : {}),
      className: 'primary',
      disabled,
      run: (button) => acceptSuggestion(rev.revisionId, resolves ? { resolve: true } : {}, button),
      others: {
        label: 'More ways to decide',
        actions: [
          {
            name: 'accept-instruct',
            label: 'Accept and instruct…',
            title: 'Puts it in the paper, with a new comment saying what to do next',
            run: () => startEditor({ mode: 'follow', card: key, commentId: '', pdfNote: false }),
          },
          {
            name: 'reject-instruct',
            label: 'Reject and instruct…',
            title:
              'Leaves the paper as it is, and tells the agent what to do instead with your next send',
            run: () => startEditor({ mode: 'instead', card: key, commentId, pdfNote: false }),
          },
          ...(resolves
            ? [
                {
                  name: 'accept-only',
                  label: 'Accept, leave the comment open',
                  run: () => acceptSuggestion(rev.revisionId),
                },
              ]
            : []),
        ],
      },
    };
  }

  /**
   * What can be done on a pending suggestion's card: Accept and Reject (with what its card lists
   * under Also changes), or Close for one already in the file; Edit; where to see it.
   */
  function revisionActions(rev: SidebarRevisionItem, commentId = ''): CardAction[] {
    const decide: CardAction[] =
      rev.status === 'already_applied'
        ? [
            {
              // Its change is already in the file (KF D25): one click closes it.
              name: 'close',
              label: 'Close',
              title: 'Its change is already in the file: close it, changing nothing',
              className: 'primary',
              run: () => post({ type: 'revision.close', revisionId: rev.revisionId }),
            },
          ]
        : [
            calm
              ? acceptActions(rev, commentId)
              : {
                  name: 'accept',
                  label: changedWith(rev.revisionId).length > 0 ? 'Accept anyway' : 'Accept',
                  className: 'primary',
                  run: () =>
                    post({
                      type: 'revision.accept',
                      revisionIds: groupOf(rev.revisionId),
                      ...anyway(rev.revisionId),
                    }),
                },
            { name: 'reject', label: 'Reject', run: () => rejectSuggestion(rev.revisionId) },
          ];
    const editing = amendBox?.revisionId === rev.revisionId;
    const edit: CardAction = {
      name: 'edit',
      label: editing ? 'Close Edit' : 'Edit',
      run: () => {
        if (amendBox?.revisionId === rev.revisionId) {
          closeAmend();
        } else {
          openAmend(rev);
          render();
        }
      },
    };
    return [
      ...decide,
      ...showFilesAction(rev),
      ...noteActions(rev),
      ...(rev.editableText !== undefined ? [edit] : []),
      ...placeActions(rev),
    ];
  }

  /** To look at both files where its card does not draw them: a PDF, a table, any in VS Code. */
  function showFilesAction(rev: SidebarRevisionItem): CardAction[] {
    const { revisionId, changedFiles = [], newPictures = [] } = rev;
    const isDrawn = (file: string) => calm && newPictures.some(({ relPath }) => relPath === file);
    if (changedFiles.every(({ relPath }) => isDrawn(relPath))) return [];
    return [
      {
        name: 'show-files',
        label: 'Show both files',
        title: 'Opens the file as it is in the paper now, and the suggested one',
        run: () => post({ type: 'revision.showFiles', revisionId }),
      },
    ];
  }

  /** What a change of the person's own is for, said on it; not while the agent is checking it. */
  function noteActions(rev: SidebarRevisionItem): CardAction[] {
    const by = rev.suggestedBy;
    const isOwn = by !== undefined && !by.agent && by.name === snapshot?.me;
    if (!isOwn || rev.status !== 'pending' || rev.check?.state === 'sent') return [];
    return [
      {
        name: 'note',
        label: rev.note === undefined ? 'Add a note' : 'Edit note',
        title: 'Say what this change is for, to a co-author or the agent',
        run: () =>
          startEditor({
            mode: 'about',
            card: `revision:${rev.revisionId}`,
            commentId: '',
            pdfNote: false,
          }),
      },
    ];
  }

  /**
   * A suggestion's change in VS Code's list: its lines as the file has them, in the colours of
   * whoever wrote it; one that several people changed, word by word, by whose each is (KF D132),
   * and one that moves words, those words once (KF D202).
   */
  function drawDiff(rev: SidebarRevisionItem): HTMLElement[] {
    const { changes = [], format } = rev;
    const isMove = !format && movedChange(changes) !== undefined;
    if (isMove || changes.some((change) => change.writers?.struck)) {
      const row = ({ relPath }: SidebarChange) => {
        const words = document.createElement('div');
        words.className = 'ptx-sb-change';
        words.title = relPath;
        return words;
      };
      return drawChanges(changes, row, undefined, snapshot?.me);
    }
    if (rev.format) return [drawFormatChange(rev.format, rev, linesShown.has(rev.revisionId))];
    if (!rev.diffPreview) return [];
    return [drawSourceLines(rev.diffPreview, rev.changes?.[0]?.writers?.by)];
  }

  /**
   * A pending suggestion's card: what it changes and why, the other places changed with it,
   * Accept and Reject for all of them, Edit, and where to see it.
   */
  function renderRevisionCard(rev: SidebarRevisionItem): HTMLElement {
    const revKey: CardKey = `revision:${rev.revisionId}`;
    const rBox = document.createElement('div');
    const conflicting = rev.status === 'conflicting' || Boolean(rev.conflictReasons?.length);
    rBox.className = `ptx-sb-card${conflicting ? ' conflict' : ''}${activeCard === revKey ? ' active' : ''}`;
    rBox.dataset.revisionId = rev.revisionId;
    if (rev.relPath && !rev.format) {
      // Clicking the card (not its controls) shows the suggestion in Document View.
      rBox.title = 'Click to show it in Document View';
      rBox.addEventListener('click', (ev) => {
        if ((ev.target as HTMLElement).closest('button, input, select, textarea, .ptx-sb-amend')) {
          return;
        }
        markActive(revKey);
        post({
          type: 'reveal.doc',
          relPath: rev.relPath!,
          from: rev.from,
          to: rev.to,
          revisionId: rev.revisionId,
        });
      });
    }
    const rHead = document.createElement('div');
    rHead.className = 'ptx-sb-card-head';
    const rId = document.createElement('strong');
    rId.textContent = nameOf(rev.revisionId);
    if (rev.formerly) rId.title = `Was ${rev.formerly}`;
    copiesNumber(rId, numberOf(rev.revisionId));
    const rTitle = document.createElement('span');
    rTitle.append(rId, ` (${rev.status})`);
    const rPill = document.createElement('span');
    rPill.className = `ptx-sb-pill${conflicting ? ' warn' : ''}`;
    rPill.textContent = rev.format ? 'format' : (rev.relPath ?? 'asset');
    rHead.append(rTitle, rPill);

    const rExp = document.createElement('div');
    rExp.textContent = rev.explanation || 'Pending revision';
    rBox.append(rHead, ...(rev.format ? [] : [rExp]));

    if (rev.conflictReasons?.length) {
      const warn = document.createElement('div');
      warn.className = 'ptx-sb-conflict';
      warn.textContent = `Conflict: ${rev.conflictReasons.join('; ')}`;
      rBox.appendChild(warn);
    }
    if (rev.cited.length > 0) {
      const cited = document.createElement('div');
      cited.className = 'ptx-sb-meta';
      cited.textContent = `Cited history: ${rev.cited.join(', ')}`;
      rBox.appendChild(cited);
    }
    const changed = changedWith(rev.revisionId);
    if (rev.assetFiles?.length) {
      const files = document.createElement('div');
      files.className = 'ptx-sb-meta';
      files.textContent = `Figure files: ${rev.assetFiles
        .map((file) => `${file.relPath} (${file.kind === 'import_new' ? 'new' : 'replaced'})`)
        .join(', ')}`;
      rBox.appendChild(files);
      const whole = changed.length === 0 && rev.assetFiles.find((file) => file.whole);
      if (whole) {
        const note = document.createElement('div');
        note.className = 'ptx-sb-meta';
        note.textContent = whole.keptFirst ? WHOLE_FILE_KEPT : WHOLE_FILE;
        rBox.appendChild(note);
      }
    }
    if (changed.length > 0) {
      const warn = document.createElement('div');
      warn.className = 'ptx-sb-conflict';
      warn.textContent = changedWords(changed);
      rBox.appendChild(warn);
    }
    const edited = editedWords(rev.editedBy, snapshot?.me);
    if (edited) {
      const by = document.createElement('div');
      by.className = 'ptx-sb-meta ptx-sb-edited';
      by.textContent = edited;
      rBox.appendChild(by);
    }
    for (const doubt of rev.doubts ?? []) {
      const warn = document.createElement('div');
      warn.className = 'ptx-sb-conflict';
      warn.textContent = doubt;
      rBox.appendChild(warn);
    }
    rBox.append(...drawDiff(rev));
    if (rev.status === 'already_applied') {
      const note = document.createElement('div');
      note.className = 'ptx-sb-meta';
      note.textContent = `Already in the file: ${rev.appliedReason ?? 'its change is there.'}`;
      rBox.insertBefore(note, rBox.querySelector('pre.ptx-sb-diff'));
    }
    const also = alsoChanges(rev.revisionId);
    if (also) rBox.appendChild(also);
    const rActs = document.createElement('div');
    rActs.className = 'ptx-sb-actions';
    rActs.append(...revisionActions(rev).map(actionButton));
    rBox.appendChild(rActs);
    if (openEditor?.card === revKey) rBox.appendChild(renderEditor(openEditor, rev.note));
    if (amendBox?.revisionId === rev.revisionId) rBox.appendChild(amendBox.element);
    return rBox;
  }

  /**
   * A settled suggestion's card in the Resolved group: what it changed and how it was settled.
   * Clicking it shows the change where it was in Document View, for a moment (KF D10).
   */
  function renderSettledRevisionCard(rev: SidebarRevisionItem): HTMLElement {
    if (calm) return renderCalmRevision(rev);
    const revKey: CardKey = `revision:${rev.revisionId}`;
    const card = document.createElement('div');
    card.className = `ptx-sb-card ptx-sb-settled${activeCard === revKey ? ' active' : ''}`;
    card.dataset.revisionId = rev.revisionId;
    const showInDoc = () =>
      post({
        type: 'reveal.doc',
        relPath: rev.relPath!,
        from: rev.from,
        to: rev.to,
        revisionId: rev.revisionId,
      });
    if (rev.relPath) {
      card.title = 'Click to show where it was in Document View';
      card.addEventListener('click', (ev) => {
        if ((ev.target as HTMLElement).closest('button')) return;
        markActive(revKey);
        showInDoc();
      });
    }
    const head = document.createElement('div');
    head.className = 'ptx-sb-card-head';
    const title = document.createElement('strong');
    title.textContent = nameOf(rev.revisionId);
    if (rev.formerly) title.title = `Was ${rev.formerly}`;
    copiesNumber(title, numberOf(rev.revisionId));
    const titled = document.createElement('span');
    titled.append(title, ` (${rev.status})`);
    const pill = document.createElement('span');
    pill.className = 'ptx-sb-pill';
    pill.textContent = rev.relPath ?? nameOf(rev.batchId);
    head.append(titled, pill);
    const explanation = document.createElement('div');
    explanation.textContent = rev.explanation;
    card.append(head, explanation);
    if (rev.decided) {
      // Who decided, an agent on a person's behalf too, and why (KF D24).
      const decided = document.createElement('div');
      decided.className = 'ptx-sb-meta ptx-sb-decided';
      decided.textContent = rev.decided.charAt(0).toUpperCase() + rev.decided.slice(1);
      card.appendChild(decided);
    } else if (rev.decisionReason) {
      const reason = document.createElement('div');
      reason.className = 'ptx-sb-meta';
      reason.textContent = `Reason: ${rev.decisionReason}`;
      card.appendChild(reason);
    }
    card.append(...drawDiff(rev));
    if (rev.relPath) {
      const actions = document.createElement('div');
      actions.className = 'ptx-sb-actions';
      const places = placeActions(rev).filter((action) => action.name !== 'source');
      actions.append(...places.map(actionButton));
      card.appendChild(actions);
    }
    return card;
  }

  /** The calm list: the card that is open, and the open comment's it is in, if it is in one. */
  function activate(key: CardKey): void {
    const around = body
      .querySelector<HTMLElement>(cardSelector(key))
      ?.parentElement?.closest<HTMLElement>('.ptx-sb-card.active');
    openAround = around ? `comment:${around.dataset.commentId}` : null;
    activeCard = key;
  }

  /** The calm list: open a card where it stands (the one open before closes) and go on from it. */
  function openCard(key: CardKey): void {
    const at = () => body.querySelector<HTMLElement>(cardSelector(key));
    if (activeCard !== key) {
      const before = at()?.getBoundingClientRect().top;
      activate(key);
      choosingTodo = null;
      render();
      const now = at()?.getBoundingClientRect().top;
      if (before !== undefined && now !== undefined) body.scrollTop += now - before;
    }
    at()?.focus({ preventScroll: true });
  }

  /** Closes a card where it stands, or just under the headings when it began above them. */
  function closeCard(key: CardKey): void {
    const top = () =>
      body.querySelector(cardSelector(key))?.getBoundingClientRect().top ?? underHeadings();
    const before = top();
    // A suggestion's card closes by itself; its comment's, with the suggestion's on it.
    activeCard = key === openAround ? null : openAround;
    openAround = null;
    choosingTodo = null;
    render();
    const now = top();
    body.scrollTop += now - Math.max(before, underHeadings());
  }

  /** How far a part's heading is held below its own place, as the list is scrolled past it. */
  function heldBelow(title: HTMLElement): number {
    const held = title.getBoundingClientRect().top;
    title.style.position = 'static';
    const own = title.getBoundingClientRect().top;
    title.style.position = '';
    return held - own;
  }

  /** Where the list can be seen from: under the headings held on top of it. */
  function underHeadings(): number {
    const held = [...body.querySelectorAll<HTMLElement>('.ptx-sb-part-title')].filter(
      (title) => heldBelow(title) > 0,
    );
    const bottoms = held.map((title) => title.getBoundingClientRect().bottom);
    return Math.max(body.getBoundingClientRect().top, ...bottoms);
  }

  /**
   * A part's heading (KF D95): its triangle folds the part, keeping the heading where it is; its
   * name goes back to the part from further down, and folds it when already there.
   */
  function partTitle(part: CalmPart): HTMLElement {
    const folded = isFolded(part);
    const title = document.createElement('h2');
    title.className = 'ptx-sb-part-title';
    const fold = () => {
      const before = title.getBoundingClientRect().top;
      if (!foldedParts.delete(part.turn)) foldedParts.add(part.turn);
      render();
      const now = body.querySelector<HTMLElement>(
        `[data-turn="${part.turn}"] > .ptx-sb-part-title`,
      )!;
      body.scrollTop += now.getBoundingClientRect().top - heldBelow(now) - before;
    };
    const triangle = document.createElement('button');
    triangle.className = 'ptx-sb-part-fold';
    triangle.setAttribute('aria-label', `${folded ? 'Show' : 'Fold'} ${part.title}`);
    triangle.setAttribute('aria-expanded', String(!folded));
    triangle.addEventListener('click', fold);
    const name = document.createElement('button');
    name.className = 'ptx-sb-part-name';
    name.textContent = `${part.title} (${part.count})`;
    name.addEventListener('click', () => {
      const past = heldBelow(title);
      if (past > 0.5 && !folded) body.scrollTop -= past;
      else fold();
    });
    title.append(triangle, name);
    if (part.turn === 'agent') title.append(takeAllBack(part));
    if (part.turn === 'mine') title.append(acceptAllMine(part));
    return title;
  }

  const isFolded = (part: CalmPart) => foldedParts.has(part.turn) && !part.items.some(isFoundIn);

  /** The person's own changes, all accepted in one press, asked first (KF D116). */
  function acceptAllMine(part: CalmPart): HTMLElement {
    const ids = part.items.flatMap((item) =>
      'revision' in item && item.revision.status === 'pending' ? [item.revision.revisionId] : [],
    );
    const button = document.createElement('button');
    button.className = 'ptx-sb-part-action';
    button.dataset.action = 'accept-mine';
    button.textContent = 'Accept all';
    button.title = 'Make these changes of yours part of the paper';
    button.disabled = ids.length === 0;
    button.addEventListener('click', bulk('acceptSuggestions', ids));
    return button;
  }

  /** For when nobody is at work on them (KF D108): all the part lists, in one press. */
  function takeAllBack(part: CalmPart): HTMLElement {
    const key = 'takeBack:all';
    const commentIds = part.items.flatMap((item) =>
      'comment' in item ? [item.comment.commentId] : [],
    );
    const revisionIds = part.items.flatMap((item) =>
      'revision' in item ? [item.revision.revisionId] : [],
    );
    const button = document.createElement('button');
    button.className = 'ptx-sb-part-action';
    button.textContent = 'Take all back';
    button.title = 'They go with your next send again, instead of waiting for the agent';
    button.disabled = waiting.has(key);
    button.addEventListener('click', () =>
      requestOnce(
        key,
        (requestId) => ({
          type: 'agent.takeBack',
          commentIds,
          ...(revisionIds.length > 0 ? { revisionIds } : {}),
          requestId,
        }),
        button,
      ),
    );
    return button;
  }

  /** Mark a card active in place (no re-render, so a click on it still lands), or none. */
  function markActive(key: CardKey | null): void {
    if (calm && key) {
      openCard(key);
      return;
    }
    activeCard = key;
    for (const el of body.querySelectorAll<HTMLElement>('.ptx-sb-card.active')) {
      el.classList.remove('active');
    }
    if (key) body.querySelector(cardSelector(key))?.classList.add('active');
    tellOpenPlaces();
  }

  /**
   * Every place an open card is about: a card on several places lights them all (KF D127), with
   * those decided together with it (KF D126).
   */
  function placesOf(card: HTMLElement, s: SidebarSnapshot): LitPlace[] {
    const { commentId, noteId, revisionId } = card.dataset;
    if (noteId) return [{ kind: 'comment', id: noteId, pdfNote: true }];
    if (revisionId) {
      const revisions = [...s.pendingBatches.flatMap((b) => b.revisions), ...s.historicalRevisions];
      const rev = revisions.find((r) => r.revisionId === revisionId);
      if (!rev || rev.format) return [];
      const { relPath, from, to, places = [{ relPath, from, to }] } = rev;
      const also = otherPlaces(revisionId).filter((place) => place.relPath);
      return [
        ...places.map((place): LitPlace => ({ kind: 'revision', id: revisionId, ...place })),
        ...also.map(({ revisionId: id, relPath, from, to }): LitPlace => {
          return { kind: 'revision', id, relPath, from, to };
        }),
      ];
    }
    const comments = [...s.openComments, ...s.highlights, ...s.historicalComments];
    const comment = comments.find((c) => c.commentId === commentId);
    if (!comment) return [];
    const { relPath, from, to } = comment;
    return [{ kind: 'comment', id: comment.commentId, relPath, from, to }];
  }

  /** Says what the cards open in the list are about, when that changed: both views light it. */
  function tellOpenPlaces(): void {
    const s = snapshot;
    if (threadsPage || historyPage || !s?.projectRoot) return;
    const { projectRoot } = s;
    const cards = [...body.querySelectorAll<HTMLElement>('.ptx-sb-card.active')];
    const places = cards.flatMap((card) => placesOf(card, s));
    const told = JSON.stringify(places.length > 0 ? [projectRoot, places] : []);
    if (told === toldPlaces) return;
    toldPlaces = told;
    post({ type: 'review.lit', projectRoot, places });
  }

  /** A section title with one-click actions over everything listed under it. */
  function sectionHead(
    label: string,
    actions: Array<{ label: string; title: string; run: () => void }>,
  ): HTMLElement {
    const head = document.createElement('div');
    head.className = 'ptx-sb-section-head';
    const title = document.createElement('div');
    title.className = 'ptx-sb-section-title';
    title.textContent = label;
    head.appendChild(title);
    for (const action of actions) {
      const btn = document.createElement('button');
      btn.textContent = action.label;
      btn.title = action.title;
      btn.addEventListener('click', action.run);
      head.appendChild(btn);
    }
    return head;
  }

  const bulk =
    (action: BulkReviewAction, ids: string[], pdfNote = false) =>
    () =>
      post({
        type: 'bulk',
        action,
        ids,
        // In the app, accepting everything finishes what it answers too (KF D93).
        ...(calm && action === 'acceptSuggestions' ? { resolve: true } : {}),
        ...noteScope(pdfNote),
      });

  /** Resolve all and Delete all over the comments a list shows (highlights: Delete all only). */
  function commentBulkActions(listed: SidebarCommentItem[], pdfNote = false, highlights = false) {
    if (listed.length === 0) return [];
    const ids = listed.map((c) => c.commentId);
    return [
      ...(highlights
        ? []
        : [
            {
              label: 'Resolve all',
              title: 'Resolve every open comment listed here',
              run: bulk('resolveComments', ids, pdfNote),
            },
          ]),
      {
        label: 'Delete all',
        title: `Delete every ${highlights ? 'highlight' : 'comment'} listed here (asks first)`,
        run: bulk('deleteComments', ids, pdfNote),
      },
    ];
  }

  /** The notes stored in the reader-mode PDF on screen: their own group, their own actions. */
  function renderPdfNotes(s: SidebarSnapshot): HTMLElement | null {
    if (!s.pdfNotes) return null;
    const group = document.createElement('div');
    group.className = 'ptx-sb-pdf-notes';
    const { fileName, notes } = s.pdfNotes;
    group.appendChild(
      sectionHead(
        `Notes in ${fileName} (${notes.length})`,
        calm ? [] : commentBulkActions(notes, true), // In the calm list's menu.
      ),
    );
    const note = document.createElement('div');
    note.className = 'ptx-sb-meta';
    note.textContent =
      'Saved in the PDF file itself (PalimTeX did not build it), not in the review log.';
    group.appendChild(note);
    for (const n of notes) group.appendChild(renderCommentCard(n, isClosedItem(n), true));
    return group;
  }

  const inDocument = (c: SidebarCommentItem) =>
    !documentFilter || c.documents.includes(documentFilter);

  /** The comments one filter lists: to-dos open and done, From another PDF, or highlights. */
  function filteredComments(
    s: SidebarSnapshot,
    filter: ListFilter = surfaceFilter,
  ): SidebarCommentItem[] {
    const listed =
      filter === 'all'
        ? s.openComments
        : filter === 'todos'
          ? [
              ...s.openComments.filter((c) => c.isTodo),
              ...s.historicalComments.filter((c) => c.isTodo),
            ]
          : filter === 'other_pdf'
            ? s.openComments.filter((c) => c.fromOtherPdf)
            : filter === 'highlights'
              ? s.highlights
              : s.openComments.filter((c) => c.surface === filter);
    return listed.filter(inDocument);
  }

  /**
   * The Resolved group (KF D10): resolved comments (done to-dos too) under the current filters
   * and settled suggestions of the chosen document, newest first. Done to-dos already listed
   * under To-dos are not repeated. On the To-dos page, the to-dos done.
   */
  function resolvedItems(
    s: SidebarSnapshot,
    filter: ListFilter = surfaceFilter,
  ): Array<{ comment: SidebarCommentItem } | { revision: SidebarRevisionItem }> {
    if (todosPage) {
      const done = s.historicalComments.filter((c) => c.isTodo);
      return done
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((comment) => ({ comment }));
    }
    const closed = s.historicalComments.filter((c) =>
      filter === 'all'
        ? true
        : filter === 'todos' || filter === 'highlights'
          ? false
          : filter === 'other_pdf'
            ? c.fromOtherPdf
            : c.surface === filter,
    );
    const items = [
      ...closed.filter(inDocument).map((comment) => ({ comment, at: comment.updatedAt })),
      // The calm list's filter is for all it shows; VS Code's is for the comments only.
      ...(calm && filter !== 'all' && filter !== 'suggestions' ? [] : s.historicalRevisions)
        .filter((r) => !documentFilter || (r.documents ?? []).includes(documentFilter))
        .map((revision) => ({ revision, at: revision.updatedAt })),
    ];
    return items
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      .map((item) => ('comment' in item ? { comment: item.comment } : { revision: item.revision }));
  }

  /** The folded group at the end of the open list: Resolved (N), of the to-dos: Done (N). */
  function renderResolvedGroup(s: SidebarSnapshot): HTMLElement {
    const items = resolvedItems(s);
    const isShown =
      resolvedOpen ||
      items.some((item) =>
        'comment' in item ? isFoundComment(item.comment) : isFoundRevision(item.revision),
      );
    const group = document.createElement('div');
    group.className = 'ptx-sb-resolved';
    const toggle = document.createElement('button');
    toggle.className = 'ptx-sb-resolved-toggle';
    // The calm list's triangle is its stylesheet's, as on the parts (KF D95).
    const name = todosPage ? 'Done' : 'Resolved';
    toggle.textContent = `${calm ? '' : isShown ? '▾ ' : '▸ '}${name} (${items.length})`;
    toggle.title = `${isShown ? 'Fold' : 'Show'} the ${
      todosPage ? 'to-dos that are done' : 'resolved comments and settled suggestions'
    }`;
    toggle.setAttribute('aria-expanded', String(isShown));
    toggle.addEventListener('click', () => {
      resolvedOpen = !isShown;
      render();
    });
    group.appendChild(toggle);
    if (!isShown) return group;
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ptx-sb-empty';
      empty.textContent = 'Nothing resolved in this filter.';
      group.appendChild(empty);
    }
    for (const item of items) {
      group.appendChild(
        'comment' in item
          ? renderCommentCard(item.comment, true)
          : renderSettledRevisionCard(item.revision),
      );
    }
    return group;
  }

  /**
   * A PDF pin was clicked: show its card, switching tab, filter or document filter when they
   * hide it, scroll to it and flash it (and open its editor on a double-click).
   */
  function reveal(ref: SidebarCardRef): void {
    if (!snapshot) {
      pendingReveal = ref;
      return;
    }
    const s = calm && !todosPage ? reviewList(snapshot) : snapshot;
    // Another format of the paper is one card: that of the first of its suggestions.
    const lead = s.pendingBatches
      .flatMap((b) => b.revisions)
      .find((r) => ref.kind === 'revision' && r.format?.revisionIds.includes(ref.id));
    if (lead) ref = { ...ref, id: lead.revisionId };
    let key: CardKey;
    if (ref.pdfNote) {
      if (!s.pdfNotes?.notes.some((n) => n.commentId === ref.id)) return;
      activeTab = 'open';
      key = `note:${ref.id}`;
    } else if (ref.kind === 'revision') {
      activeTab = 'open';
      key = `revision:${ref.id}`;
      const settled = s.historicalRevisions.find((r) => r.revisionId === ref.id);
      const rev =
        s.pendingBatches.flatMap((b) => b.revisions).find((r) => r.revisionId === ref.id) ??
        settled;
      if (documentFilter && rev && !(rev.documents ?? []).includes(documentFilter)) {
        documentFilter = '';
      }
      if (settled) resolvedOpen = true;
      if (calm && surfaceFilter !== 'suggestions') surfaceFilter = 'all';
    } else {
      const find = (list: SidebarCommentItem[]) => list.find((c) => c.commentId === ref.id);
      const highlight = find(s.highlights);
      const open = find(s.openComments);
      const closed = find(s.historicalComments);
      const item = highlight ?? open ?? closed;
      if (!item) return;
      if (!inDocument(item)) documentFilter = '';
      activeTab = 'open';
      if (highlight) {
        surfaceFilter = 'highlights';
      } else if (open || (closed?.isTodo && !calm)) {
        if (!filteredComments(s).includes(item)) surfaceFilter = open ? 'all' : 'todos';
      } else {
        // A resolved comment is in the Resolved group (KF D10), unfolded to show it.
        if (!resolvedItems(s).some((r) => 'comment' in r && r.comment === item)) {
          surfaceFilter = 'all';
        }
        resolvedOpen = true;
      }
      // The calm list is narrowed by kind or by document, in one choice.
      if (calm && surfaceFilter !== 'all') documentFilter = '';
      key = `comment:${ref.id}`;
    }
    activeCard = key;
    openAround = null;
    if (ref.edit && ref.kind === 'revision') {
      const rev = s.pendingBatches
        .flatMap((b) => b.revisions)
        .find((r) => r.revisionId === ref.id && r.editableText !== undefined);
      if (rev && amendBox?.revisionId !== rev.revisionId) openAmend(rev);
    } else if (ref.edit) {
      openEditor = { mode: 'edit', card: key, commentId: ref.id, pdfNote: Boolean(ref.pdfNote) };
      focusEditorKey = editorKey(openEditor);
    }
    render();
    if (foldedParts.size > 0 && !body.querySelector(cardSelector(key))) {
      foldedParts.clear();
      render();
    }
    const el = body.querySelector<HTMLElement>(cardSelector(key));
    if (!el) return;
    // In the middle; one too tall for that, from its start.
    const room =
      body.clientHeight - Number.parseFloat(getComputedStyle(body).scrollPaddingTop || '0');
    el.scrollIntoView({ block: el.offsetHeight > room ? 'start' : 'center' });
    el.classList.add('ptx-sb-flash');
    setTimeout(() => body.querySelector(cardSelector(key))?.classList.remove('ptx-sb-flash'), 1600);
  }

  /**
   * Keeps what is read in the calm list where it is through a redraw, though cards above it came
   * or went (KF D88): the first card in view that is still in its part stays. At the very top the
   * list stays at the top, so a card that moved up is seen there.
   */
  function listPlace(): () => void {
    const cardsNow = () =>
      [...body.querySelectorAll<HTMLElement>('.ptx-sb-part > .ptx-sb-card')].map((card) => ({
        id: `${card.parentElement!.dataset.turn}:${card.dataset.commentId ?? card.dataset.revisionId}`,
        top: card.getBoundingClientRect().top,
        bottom: card.getBoundingClientRect().bottom,
      }));
    if (body.scrollTop === 0) return () => undefined;
    const edge = body.getBoundingClientRect().top;
    const inView = cardsNow().filter((card) => card.bottom > edge);
    return () => {
      const after = new Map(cardsNow().map((card) => [card.id, card.top]));
      const kept = inView.find((card) => after.has(card.id));
      if (kept) body.scrollTop += after.get(kept.id)! - kept.top;
    };
  }

  function render(): void {
    renderAround(document.activeElement);
  }

  /** `cursorIn`: what has the cursor, or had it before the person went to look for words. */
  function renderAround(cursorIn: Element | null): void {
    if (!snapshot) {
      body.innerHTML = '<div class="ptx-sb-empty">Loading PalimTeX review state...</div>';
      return;
    }
    // A reply or edit being typed keeps its focus and cursor through the rebuild.
    const typing = cursorIn?.closest<HTMLElement>('.ptx-sb-inline-editor');
    const typingKey = typing?.dataset.editorKey;
    const typingArea = typing?.querySelector('textarea');
    const typingAt = typingArea
      ? [typingArea.selectionStart, typingArea.selectionEnd, body.scrollTop]
      : undefined;
    // The Edit box is moved into the rebuilt card, not rebuilt: its editor keeps its state.
    const amendFocus = amendBox?.element.contains(cursorIn) ? (cursorIn as HTMLElement) : null;
    const amendScroll = body.scrollTop;
    const keepPlace = calm ? listPlace() : undefined;
    // So does the search in the rounds, whose answer redraws the page.
    const searching = cursorIn?.classList.contains('ptx-sb-search')
      ? (cursorIn as HTMLInputElement).selectionStart
      : null;
    if (
      amendBox &&
      !snapshot.pendingBatches.some((b) =>
        b.revisions.some((r) => r.revisionId === amendBox!.revisionId),
      )
    ) {
      amendBox.editor.destroy();
      amendBox = null;
    }
    if (surfaceFilter === 'highlights' && snapshot.highlights.length === 0) surfaceFilter = 'all';
    if (documentFilter && !snapshot.documents.some((d) => d.path === documentFilter)) {
      documentFilter = '';
    }
    if (threadsPage) renderThreadsPage(snapshot);
    else if (historyPage) renderChangeHistory(snapshot);
    else if (todosPage) renderTodosPage(snapshot);
    else if (calm) renderCalmBody(snapshot);
    else renderBody(snapshot);
    sayRefusal();
    tellOpenPlaces();
    keepPlace?.();
    const focusKey = focusEditorKey ?? typingKey;
    focusEditorKey = null;
    const area = focusKey
      ? body.querySelector<HTMLTextAreaElement>(
          `.ptx-sb-inline-editor[data-editor-key="${CSS.escape(focusKey)}"] textarea`,
        )
      : null;
    if (area) {
      const goOn = typingAt && focusKey === typingKey;
      area.focus({ preventScroll: Boolean(goOn) });
      if (goOn) {
        area.setSelectionRange(typingAt[0]!, typingAt[1]!);
        if (!calm) body.scrollTop = typingAt[2]!;
      } else {
        area.setSelectionRange(area.value.length, area.value.length);
      }
    } else if (amendBox && (focusAmend || amendFocus)) {
      if (amendFocus?.classList.contains('ptx-sb-amend-explanation')) amendFocus.focus();
      else amendBox.editor.focus();
      if (!focusAmend) body.scrollTop = amendScroll;
    }
    focusAmend = false;
    if (searching !== null) {
      const search = body.querySelector<HTMLInputElement>('.ptx-sb-search');
      search?.focus();
      search?.setSelectionRange(searching, searching);
    }
  }

  /** Sends these to the agent; in the app, what is accepted on the way is finished (KF D93). */
  function sendMessage(
    items: ReadonlyArray<{ commentId: string; replyId?: string }>,
    requestId: string,
  ): Extract<SidebarWebviewToHostMessage, { type: 'agent.send' }> {
    return {
      type: 'agent.send',
      items: items.map(({ commentId, replyId }) => ({
        commentId,
        ...(replyId ? { replyId } : {}),
      })),
      ...(hasCalmLook() ? { resolve: true } : {}),
      requestId,
    };
  }

  /** Send to Agent's list at the top of the open list (KF D31). */
  function renderSendBox(s: SidebarSnapshot, panel: SendPanelState): HTMLElement {
    return renderSendPanel(s, panel, {
      changed: render,
      tray: (box, key) =>
        trayIn(box, key, {
          // The list as it is by then: it can have been opened anew.
          get: () => sendPanel?.pictures ?? [],
          set: (pictures) => {
            if (sendPanel) sendPanel.pictures = pictures;
          },
        }),
      // The desktop app's: VS Code has the system's own key for it.
      ...(calm ? { dictate: () => post({ type: 'dictate' }) } : {}),
      send: (items, checks, button) => {
        sendFailed = false;
        const note = panel.note.trim();
        requestOnce(
          'agent.send',
          (requestId) => ({
            ...sendMessage(items, requestId),
            ...(checks.length > 0 ? { checks } : {}),
            ...(note ? { note } : {}),
            ...(panel.pictures.length > 0 ? { pictures: panel.pictures } : {}),
            ...(panel.scope ? { document: panel.scope } : {}),
            // Where the list said it goes, though Settings may have changed since.
            ...(panel.to ? { to: panel.to } : {}),
            ...(panel.chat ? { chat: panel.chat } : {}),
          }),
          button,
        );
      },
      cancel: () => {
        sendPanel = null;
        render();
      },
      waiting: waiting.has('agent.send'),
    });
  }

  /** A filter on the Review Threads page: a labelled dropdown. */
  function threadFilterSelect(
    name: string,
    label: string,
    value: string,
    options: Array<[string, string]>,
    onChange: (value: string) => void,
  ): HTMLElement {
    const row = document.createElement('label');
    row.className = 'ptx-threads-filter';
    row.textContent = `${label} `;
    const select = document.createElement('select');
    select.dataset.filter = name;
    for (const [optionValue, optionLabel] of options) {
      const option = document.createElement('option');
      option.value = optionValue;
      option.textContent = optionLabel;
      select.appendChild(option);
    }
    select.value = value;
    select.addEventListener('change', () => {
      onChange(select.value);
      render();
    });
    row.appendChild(select);
    return row;
  }

  const changeSummaries = (s: SidebarSnapshot, preview = false) =>
    renderChangeSummaries(s.changeSummaries ?? [], summaryFolds, render, nameOf, preview, isFound);

  /** The History page (KF D118): Revert and Bring back, a click shows the change. */
  function renderChangeHistory(shown: SidebarSnapshot): void {
    renderHistoryPage(body, shown.history ?? [], shown.me, {
      restore: (item, button) =>
        requestOnce(
          `restore:${item.revisionId}`,
          (requestId) => ({ type: 'history.restore', revisionId: item.revisionId, requestId }),
          button,
        ),
      show: (item) => item.place && post({ type: 'reveal.doc', ...item.place }),
      waiting: (revisionId) => waiting.has(`restore:${revisionId}`),
      whole: hasLookedFor !== undefined,
    });
  }

  /** What Review says of the to-dos it leaves to their tab, with the way there (KF D181). */
  function renderTodosLine(words: string): HTMLElement {
    const line = document.createElement('div');
    line.className = 'ptx-sb-todos-line';
    const said = document.createElement('span');
    said.textContent = words;
    const show = document.createElement('button');
    show.textContent = 'Show To-dos';
    show.dataset.action = 'show-todos';
    show.addEventListener('click', () => post({ type: 'todos.open' }));
    line.append(said, show);
    return line;
  }

  /** The To-dos page: the open to-dos as the calm list draws them, then those done, folded. */
  function renderTodosPage(s: SidebarSnapshot): void {
    body.innerHTML = '';
    const list = document.createElement('section');
    list.className = 'ptx-sb-part';
    list.dataset.turn = 'todos';
    for (const { comment, answers } of openTodos(s)) {
      list.appendChild(renderCalmComment(comment, answers));
    }
    if (list.childElementCount > 0) {
      body.appendChild(list);
    } else {
      const empty = document.createElement('div');
      empty.className = 'ptx-sb-empty';
      empty.textContent = NO_TODOS;
      body.appendChild(empty);
    }
    if (resolvedItems(s).length > 0) body.appendChild(renderResolvedGroup(s));
  }

  /**
   * PalimTeX: Review Threads (request 4): every comment thread of the project in full, by
   * document and file in reading order, filtered by document, round, status, author and whether
   * it has gone to the agent; each card acts as in the sidebar.
   */
  function renderThreadsPage(s: SidebarSnapshot): void {
    body.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'ptx-threads-head';
    const title = document.createElement('h2');
    title.textContent = 'Review Threads';
    head.appendChild(title);
    const choices = threadFilterChoices(s);
    const filters = document.createElement('div');
    filters.className = 'ptx-threads-filters';
    if (s.documents.length > 1) {
      filters.appendChild(
        threadFilterSelect(
          'document',
          'Document',
          documentFilter,
          [['', 'All documents'], ...s.documents.map((d): [string, string] => [d.path, d.label])],
          (value) => (documentFilter = value),
        ),
      );
    }
    filters.append(
      threadFilterSelect(
        'round',
        'Round',
        threadFilters.round,
        [['', 'All rounds'], ...choices.rounds],
        (value) => (threadFilters = { ...threadFilters, round: value }),
      ),
      threadFilterSelect(
        'status',
        'Status',
        threadFilters.status,
        [
          ['', 'Any status'],
          ['open', 'Not resolved'],
          ...choices.statuses.map((status): [string, string] => [status, status]),
        ],
        (value) => (threadFilters = { ...threadFilters, status: value }),
      ),
      threadFilterSelect(
        'author',
        'Author',
        threadFilters.author,
        [['', 'Anyone'], ...choices.authors.map((name): [string, string] => [name, name])],
        (value) => (threadFilters = { ...threadFilters, author: value }),
      ),
      threadFilterSelect(
        'sent',
        'Agent',
        threadFilters.sent,
        [
          ['', 'Sent or not'],
          ['unsent', 'Not sent yet'],
          ['waiting', 'Sent, waiting'],
          ['answered', 'Answered'],
        ],
        (value) => (threadFilters = { ...threadFilters, sent: value as ThreadFilters['sent'] }),
      ),
    );
    head.appendChild(filters);
    body.appendChild(head);
    // The threads' answers say "summary at the top": here too (KF D52).
    const summaries = changeSummaries(s);
    if (summaries) body.appendChild(summaries);

    const groups = groupThreads(s, threadFilters, documentFilter);
    const count = groups.reduce(
      (n, group) => n + group.files.reduce((m, file) => m + file.comments.length, 0),
      0,
    );
    const summary = document.createElement('div');
    summary.className = 'ptx-sb-meta ptx-threads-count';
    summary.textContent = `${count} thread${count === 1 ? '' : 's'}`;
    body.appendChild(summary);
    if (count === 0) {
      const empty = document.createElement('div');
      empty.className = 'ptx-sb-empty';
      empty.textContent = 'No comment threads match these filters.';
      body.appendChild(empty);
      return;
    }
    for (const group of groups) {
      const docHead = document.createElement('h3');
      docHead.className = 'ptx-threads-document';
      docHead.textContent = group.document;
      body.appendChild(docHead);
      for (const file of group.files) {
        const fileHead = document.createElement('div');
        fileHead.className = 'ptx-sb-section-title ptx-threads-file';
        fileHead.textContent = file.file;
        body.appendChild(fileHead);
        for (const c of file.comments) body.appendChild(renderCommentCard(c, isClosedItem(c)));
      }
    }
  }

  /** What needs attention, over the list; the To-dos page leaves it to Review. */
  function renderAlerts(s: SidebarSnapshot): void {
    if (todosPage) {
      alertStrip.style.display = 'none';
      return;
    }
    const alerts: string[] = [];
    const count = (n: number, one: string, several = `${one}s`) =>
      `${n} ${n === 1 ? one : several}`;
    // In the app only those about what Review lists.
    const { conflicts } = calm ? reviewList(s) : s;
    // The same comment saved twice is a duplicate to tidy up, not a conflict (KF D13); an
    // agent's follow-up on a comment is related to it, not a conflict either (KF D28).
    const duplicates = conflicts.filter((c) => c.kind === 'duplicate_comments');
    const related = conflicts.filter((c) => c.kind === 'related_comments');
    const conflictCount = conflicts.length - duplicates.length - related.length;
    if (conflictCount > 0) {
      alerts.push(calm ? count(conflictCount, 'conflict') : `${conflictCount} conflict(s)`);
    }
    if (duplicates.length > 0) {
      const pairs = duplicates.map((c) => c.commentIds.map(nameOf).join(' and ')).join(', ');
      alerts.push(
        `${duplicates.length} duplicate comment${duplicates.length === 1 ? '' : 's'} (${pairs})`,
      );
    }
    // Nothing to act on, so not over the calm list.
    if (related.length > 0 && !calm) {
      const pairs = related.map((c) => c.commentIds.map(nameOf).join(' and ')).join(', ');
      alerts.push(`${related.length} related comment${related.length === 1 ? '' : 's'} (${pairs})`);
    }
    if (s.unsavedDirtyPaths.length > 0) {
      const unsaved = s.unsavedDirtyPaths.length;
      alerts.push(calm ? `${count(unsaved, 'file')} not saved` : `${unsaved} unsaved buffer(s)`);
    }
    if (s.notUtf8) {
      const { files } = s.notUtf8;
      const named = files.length <= 2 ? files.join(' and ') : `${files.length} files`;
      alerts.push(`${named} can be read and commented on, not changed: not saved as UTF-8`);
    }
    alertStrip.title = s.notUtf8?.why ?? '';
    const errCount = s.verifyReport?.summary.errors ?? 0;
    if (errCount > 0) {
      alerts.push(
        calm
          ? `The last check found ${count(errCount, 'error')}`
          : `${errCount} verification error(s)`,
      );
    }
    if (alerts.length > 0) {
      alertStrip.textContent = `${calm ? '' : 'Attention: '}${alerts.join(' · ')}`;
      alertStrip.style.display = 'block';
    } else {
      alertStrip.style.display = 'none';
    }
  }

  /** The pending batches with the suggestions of the chosen document only. */
  function listedBatches(s: SidebarSnapshot): SidebarSnapshot['pendingBatches'] {
    return s.pendingBatches
      .map((b) => ({
        ...b,
        revisions: b.revisions.filter(
          (r) => !documentFilter || (r.documents ?? []).includes(documentFilter),
        ),
      }))
      .filter((b) => b.revisions.length > 0);
  }

  /** The last verify report: how it went, then each finding with its file. */
  function renderVerify(s: SidebarSnapshot): void {
    const rep = s.verifyReport;
    const summary = document.createElement('div');
    summary.className = 'ptx-sb-card';
    summary.textContent = checking
      ? 'Checking the paper…'
      : rep
        ? calm && rep.ok && rep.findings.length === 0
          ? `No problems found in ${rep.summary.filesChecked} files.`
          : `${rep.ok ? 'PASS' : 'ISSUES FOUND'} · ${rep.summary.filesChecked} file(s), ${rep.summary.errors} error(s), ${rep.summary.warnings} warning(s)`
        : 'Verification has not run yet.';
    body.appendChild(summary);

    for (const f of rep?.findings ?? []) {
      const card = document.createElement('div');
      card.className = 'ptx-sb-card';
      const head = document.createElement('div');
      head.className = 'ptx-sb-card-head';
      const code = document.createElement('strong');
      code.textContent = f.code;
      const sev = document.createElement('span');
      sev.className = `ptx-sb-pill${f.severity === 'error' ? ' warn' : ''}`;
      sev.textContent = f.severity;
      head.append(code, sev);
      const msg = document.createElement('div');
      msg.textContent = f.message;
      card.append(head, msg);
      if (f.relPath) {
        const acts = document.createElement('div');
        acts.className = 'ptx-sb-actions';
        const srcB = document.createElement('button');
        srcB.textContent = f.relPath;
        srcB.dataset.action = 'open-file';
        srcB.addEventListener('click', () => {
          vscode?.postMessage({ type: 'jump.source', relPath: f.relPath!, offset: 0 });
        });
        acts.appendChild(srcB);
        card.appendChild(acts);
      }
      body.appendChild(card);
    }
  }

  /** Search over everything settled, and the rounds. */
  function renderHistory(s: SidebarSnapshot): void {
    const searchInput = document.createElement('input');
    searchInput.className = 'ptx-sb-search';
    searchInput.placeholder = 'Search rounds, comments, rejected revisions...';
    searchInput.value = searchQuery;
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      if (searchDebounce) clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => {
        vscode?.postMessage({ type: 'history.search', query: searchQuery });
      }, 180);
    });
    body.appendChild(searchInput);

    if (s.searchHits.length > 0) {
      const hTitle = document.createElement('div');
      hTitle.className = 'ptx-sb-section-title';
      hTitle.textContent = `Search Matches (${s.searchHits.length})`;
      body.appendChild(hTitle);
      for (const hit of s.searchHits) {
        const card = document.createElement('div');
        card.className = 'ptx-sb-card';
        const head = document.createElement('div');
        head.className = 'ptx-sb-card-head';
        const id = document.createElement('strong');
        id.textContent = `${nameOf(hit.id)} (${hit.kind})`;
        const st = document.createElement('span');
        st.className = 'ptx-sb-pill';
        st.textContent = hit.status;
        head.append(id, st);
        const snip = document.createElement('div');
        snip.textContent = hit.snippet;
        card.append(head, snip);
        if (hit.checkedQuote) card.append(drawCheckedQuote(hit.checkedQuote));
        body.appendChild(card);
      }
    }

    const rTitle = document.createElement('div');
    rTitle.className = 'ptx-sb-section-title';
    rTitle.textContent = `Rounds (${s.rounds.length})`;
    body.appendChild(rTitle);
    for (const rnd of [...s.rounds].reverse()) {
      const card = document.createElement('div');
      card.className = 'ptx-sb-card';
      card.textContent = `${roundName(s, rnd)} (${rnd.status})`;
      body.appendChild(card);
    }
  }

  /** Start a round, or complete the active one. */
  const changeRound = (s: SidebarSnapshot, button: HTMLButtonElement) => {
    if (s.activeRound) post({ type: 'round.complete', roundId: s.activeRound.roundId });
    else requestOnce('round.start', (requestId) => ({ type: 'round.start', requestId }), button);
  };

  /** The calm list's More: what acts on everything listed, and what is needed now and then. */
  function calmMenu(
    s: SidebarSnapshot,
    listed: SidebarCommentItem[],
    batches: SidebarSnapshot['pendingBatches'],
  ): CardAction[][] {
    const round = s.activeRound;
    const all = (n: number, what: string) =>
      `${n === 1 ? 'the' : `all ${n}`} ${what}${n === 1 ? '' : 's'}`;
    const bulkActions = (items: SidebarCommentItem[], what: string, pdfNote: boolean) => {
      const ids = items.map((c) => c.commentId);
      const open = items.filter((c) => !c.canReopen && !c.isHighlight).map((c) => c.commentId);
      return [
        ...(open.length > 0
          ? [
              {
                name: 'resolve-all',
                label: `Resolve ${all(open.length, what)}`,
                run: bulk('resolveComments', open, pdfNote),
              },
            ]
          : []),
        ...(ids.length > 0
          ? [
              {
                name: 'delete-all',
                label: `Delete ${all(ids.length, what)}…`,
                run: bulk('deleteComments', ids, pdfNote),
              },
            ]
          : []),
      ];
    };
    const suggestions = batches.flatMap((b) => b.revisions.map((rev) => rev.revisionId));
    const changes = all(suggestions.length, 'suggested change');
    const acceptWords = (ids: string[]) => (settlesComment(ids) ? 'Accept and resolve' : 'Accept');
    return [
      [
        {
          name: 'verify',
          label: 'Check the paper',
          run: () => {
            checking = true;
            activeTab = 'verify';
            post({ type: 'verify.run' });
            render();
          },
        },
        {
          name: 'import-pdf',
          label: 'Import comments from a PDF…',
          run: () => post({ type: 'pdf.importAnnotations' }),
        },
        {
          name: 'history',
          label: 'Search past rounds',
          run: () => {
            activeTab = 'history';
            render();
          },
        },
        {
          name: 'threads',
          label: 'All comment threads',
          run: () => post({ type: 'threads.open' }),
        },
        {
          name: 'round',
          label: round ? `Complete ${roundName(s, round)}` : 'Start a review round',
          disabled: !round && waiting.has('round.start'),
          run: (button) => changeRound(s, button),
        },
      ],
      suggestions.length === 0
        ? []
        : [
            {
              name: 'accept-all',
              label: `${acceptWords(suggestions)} ${changes}…`,
              run: bulk('acceptSuggestions', suggestions),
            },
            // One set of an agent's changes at a time, when there are several.
            ...(batches.length > 1 ? batches : []).map((batch) => ({
              name: 'accept-batch',
              label: `${acceptWords(batch.revisions.map((rev) => rev.revisionId))} “${batch.name}” (${batch.revisions.length})`,
              run: () => post({ type: 'batch.accept', batchId: batch.batchId, resolve: true }),
            })),
            {
              name: 'reject-all',
              label: `Reject ${changes}…`,
              run: bulk('rejectSuggestions', suggestions),
            },
          ],
      bulkActions(listed, surfaceFilter === 'highlights' ? 'highlight' : 'comment', false),
      bulkActions(s.pdfNotes?.notes ?? [], 'note in the PDF', true),
    ];
  }

  /** The calm list's top row: what is listed, in one choice, and More; or the way back to it. */
  function renderTop(s: SidebarSnapshot, menu: CardAction[][]): void {
    const choosing = top.contains(document.activeElement);
    if (activeTab !== 'open') {
      const back = actionButton({
        name: 'back',
        label: 'Back to comments',
        run: () => {
          activeTab = 'open';
          render();
        },
      });
      top.replaceChildren(back);
      if (choosing) back.focus();
      return;
    }
    const select = document.createElement('select');
    select.className = 'ptx-sb-pick';
    select.setAttribute('aria-label', 'What to list');
    const add = (to: HTMLElement, value: string, label: string, n: number) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = `${label} (${n})`;
      to.appendChild(option);
    };
    for (const { filter, label, count } of calmFilters(s, surfaceFilter)) {
      add(select, `is:${filter}`, label, count);
    }
    if (s.documents.length > 1) {
      const documents = document.createElement('optgroup');
      documents.label = 'In one document';
      const pending = s.pendingBatches.flatMap((b) => b.revisions);
      for (const { path, label } of s.documents) {
        const inIt = [...s.openComments, ...pending].filter((i) => i.documents?.includes(path));
        add(documents, `in:${path}`, label, inIt.length);
      }
      select.appendChild(documents);
    }
    select.value = documentFilter ? `in:${documentFilter}` : `is:${surfaceFilter}`;
    select.addEventListener('change', () => {
      const [kind, value] = [select.value.slice(0, 2), select.value.slice(3)];
      documentFilter = kind === 'in' ? value : '';
      surfaceFilter = kind === 'in' ? 'all' : (value as ListFilter);
      render();
      body.scrollTop = 0;
    });
    const pick = document.createElement('span');
    pick.className = 'ptx-sb-pick-wrap';
    pick.append(select);
    const more = moreButton(menu);
    top.replaceChildren(pick, more);
    if (choosing) select.focus();
  }

  /**
   * The calm list (KF D58): comments and suggestions together, what goes with the next send
   * first, then what waits for the person and what the agent has in the paper's order (KF D88);
   * what is empty is not drawn. `all`: the to-dos Review leaves out too, which a send takes.
   */
  function renderCalmBody(all: SidebarSnapshot): void {
    const s = reviewList(all);
    renderAlerts(all);
    const listed = filteredComments(s);
    const batches = listedBatches(s);
    const ids = new Set(listed.map((c) => c.commentId));
    // Narrowed to one kind of comment, only the suggestions that answer those.
    const revisions = batches
      .flatMap((b) => b.revisions)
      .filter(
        (rev) =>
          surfaceFilter === 'all' ||
          surfaceFilter === 'suggestions' ||
          rev.commentIds.some((id) => ids.has(id)),
      );
    renderTop(s, calmMenu(s, listed, batches));
    body.innerHTML = '';
    if (activeTab === 'verify') return renderVerify(s);
    if (activeTab === 'history') return renderHistory(s);

    if (sendPanel) body.appendChild(renderSendBox(all, sendPanel));
    const summaries = changeSummaries(s, true);
    if (summaries) body.appendChild(summaries);
    const notesGroup = renderPdfNotes(s);
    if (notesGroup) body.appendChild(notesGroup);
    const todos = surfaceFilter === 'all' && !documentFilter ? todosWords(all) : undefined;
    if (todos) body.appendChild(renderTodosLine(todos));

    const parts = calmParts(s.sections ?? [], listed, revisions);
    // Named only when there is something to tell apart.
    const named = parts.length > 1 || parts[0]?.turn !== 'person';
    // How many headings are held on top, over the whole list and (`--index`) at each part's own.
    body.style.setProperty('--headings', String(named ? parts.length : 0));
    body.style.setProperty('--index', String(named ? parts.length - 1 : -1));
    for (const [index, part] of parts.entries()) {
      const box = document.createElement('section');
      box.className = 'ptx-sb-part';
      box.dataset.turn = part.turn;
      if (named) box.style.setProperty('--index', String(index));
      if (named) box.appendChild(partTitle(part));
      for (const item of named && isFolded(part) ? [] : part.items) {
        box.appendChild(
          'comment' in item
            ? renderCalmComment(item.comment, item.answers)
            : renderCalmRevision(item.revision),
        );
      }
      body.appendChild(box);
    }
    if (parts.length === 0 && !s.pdfNotes?.notes.length) {
      const empty = document.createElement('div');
      empty.className = 'ptx-sb-empty';
      empty.textContent =
        surfaceFilter === 'all' && !documentFilter
          ? 'Nothing to review. Select words in the paper to comment on them.'
          : 'Nothing here to review.';
      body.appendChild(empty);
    }
    if (resolvedItems(s).length > 0) body.appendChild(renderResolvedGroup(s));
  }

  function renderBody(snapshot: SidebarSnapshot): void {
    roundLabel.textContent = snapshot.activeRound
      ? roundName(snapshot, snapshot.activeRound)
      : 'No Active Round';
    roundActionBtn.textContent = snapshot.activeRound ? 'Complete Round' : 'Start Round';
    roundActionBtn.className = snapshot.activeRound ? '' : 'primary';
    roundActionBtn.disabled = !snapshot.activeRound && waiting.has('round.start');
    roundActionBtn.onclick = () => changeRound(snapshot, roundActionBtn);

    renderAlerts(snapshot);

    const pendingRevCount = snapshot.pendingBatches.reduce((n, b) => n + b.revisions.length, 0);
    tabOpenBtn.textContent = `Open (${snapshot.openComments.length}/${pendingRevCount})`;
    tabVerifyBtn.textContent = `Verify (${snapshot.verifyReport?.findings.length ?? 0})`;
    tabHistoryBtn.textContent = `History (${snapshot.rounds.length})`;
    tabOpenBtn.className = activeTab === 'open' ? 'active' : '';
    tabVerifyBtn.className = activeTab === 'verify' ? 'active' : '';
    tabHistoryBtn.className = activeTab === 'history' ? 'active' : '';

    body.innerHTML = '';

    if (activeTab === 'open') {
      if (sendPanel) body.appendChild(renderSendBox(snapshot, sendPanel));
      // First in the list: what the agent said it changed, to read (KF D52).
      const summaries = changeSummaries(snapshot);
      if (summaries) body.appendChild(summaries);
      const notesGroup = renderPdfNotes(snapshot);
      if (notesGroup) body.appendChild(notesGroup);

      const filters = document.createElement('div');
      filters.className = 'ptx-sb-filters';
      const otherPdfCount = snapshot.openComments.filter((c) => c.fromOtherPdf).length;
      for (const [key, label] of [
        ['all', 'All'],
        ['todos', `To-dos (${snapshot.todoCounts.open} open · ${snapshot.todoCounts.done} done)`],
        ['doc', 'Doc'],
        ['pdf', 'PDF'],
        ['pdf_only', 'PDF-only'],
        ['external_pdf', 'External'],
        ['other_pdf', `From another PDF (${otherPdfCount})`],
        ...(snapshot.highlights.length > 0
          ? [['highlights', `Highlights (${snapshot.highlights.length})`]]
          : []),
      ] as Array<[ListFilter, string]>) {
        const b = document.createElement('button');
        b.textContent = label;
        b.dataset.filter = key;
        if (surfaceFilter === key) b.className = 'active';
        b.addEventListener('click', () => {
          surfaceFilter = key;
          render();
        });
        filters.appendChild(b);
      }
      body.appendChild(filters);

      // One document's comments only, as its PDF View used to list them.
      if (snapshot.documents.length > 1) {
        const row = document.createElement('label');
        row.className = 'ptx-sb-doc-row';
        row.textContent = 'Document ';
        const select = document.createElement('select');
        select.className = 'ptx-sb-doc-filter';
        for (const [value, label] of [
          ['', 'All documents'],
          ...snapshot.documents.map((d) => [d.path, d.label]),
        ]) {
          const option = document.createElement('option');
          option.value = value!;
          option.textContent = label!;
          select.appendChild(option);
        }
        select.value = documentFilter;
        select.addEventListener('change', () => {
          documentFilter = select.value;
          render();
        });
        row.appendChild(select);
        body.appendChild(row);
      }

      const listed = filteredComments(snapshot);
      const isHighlights = surfaceFilter === 'highlights';
      body.appendChild(
        sectionHead(
          surfaceFilter === 'todos'
            ? `To-dos (${listed.length})`
            : surfaceFilter === 'other_pdf'
              ? `From another PDF (${listed.length})`
              : isHighlights
                ? `Highlights (${listed.length})`
                : `Open Comments (${listed.length})`,
          commentBulkActions(listed, false, isHighlights),
        ),
      );
      if (surfaceFilter === 'other_pdf' && listed.length > 0) {
        const note = document.createElement('div');
        note.className = 'ptx-sb-meta';
        note.textContent =
          'PDF comments not known to be on any document’s PDF (older records); they are not drawn on a PDF.';
        body.appendChild(note);
      }

      if (listed.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'ptx-sb-empty';
        empty.textContent =
          surfaceFilter === 'todos'
            ? 'No to-dos yet.'
            : isHighlights
              ? 'No highlights in this filter.'
              : 'No open comments in this filter.';
        body.appendChild(empty);
      } else {
        for (const c of listed) {
          body.appendChild(renderCommentCard(c, isClosedItem(c)));
        }
      }

      // With a document chosen, its suggestions only (Accept all / Reject all cover those).
      const batches = listedBatches(snapshot);
      const revisionIds = batches.flatMap((b) => b.revisions.map((r) => r.revisionId));
      body.appendChild(
        sectionHead(
          `Pending Revision Batches (${batches.length})`,
          revisionIds.length === 0
            ? []
            : [
                {
                  label: 'Accept all',
                  title: 'Accept every pending suggestion listed here (asks first)',
                  run: bulk('acceptSuggestions', revisionIds),
                },
                {
                  label: 'Reject all',
                  title: 'Reject every pending suggestion listed here (asks first)',
                  run: bulk('rejectSuggestions', revisionIds),
                },
              ],
        ),
      );

      if (batches.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'ptx-sb-empty';
        empty.textContent = 'No pending revision batches.';
        body.appendChild(empty);
      } else {
        for (const batch of batches) {
          const bCard = document.createElement('div');
          bCard.className = 'ptx-sb-card';
          const bHead = document.createElement('div');
          bHead.className = 'ptx-sb-card-head';
          const bTitleEl = document.createElement('strong');
          bTitleEl.textContent = nameOf(batch.batchId);
          const acceptBatchBtn = document.createElement('button');
          acceptBatchBtn.className = 'primary';
          acceptBatchBtn.textContent = 'Accept Batch';
          acceptBatchBtn.dataset.action = 'accept-batch';
          acceptBatchBtn.addEventListener('click', () => {
            post({ type: 'batch.accept', batchId: batch.batchId });
          });
          bHead.append(bTitleEl, acceptBatchBtn);

          const bMeta = document.createElement('div');
          bMeta.className = 'ptx-sb-meta';
          bMeta.textContent = `${batch.origin} · ${batch.by}${batch.sessionId ? ` · ${nameOf(batch.sessionId)}` : ''}`;
          bCard.append(bHead, bMeta);

          for (const rev of batch.revisions) bCard.appendChild(renderRevisionCard(rev));
          body.appendChild(bCard);
        }
      }

      // Resolved comments and settled suggestions: one folded group, last (KF D10).
      body.appendChild(renderResolvedGroup(snapshot));
    } else if (activeTab === 'verify') {
      renderVerify(snapshot);
    } else {
      renderHistory(snapshot);
      // Resolved comments and settled suggestions are the open list's Resolved group (KF D10).
    }
  }

  tabOpenBtn.addEventListener('click', () => {
    activeTab = 'open';
    render();
  });
  tabVerifyBtn.addEventListener('click', () => {
    activeTab = 'verify';
    render();
  });
  tabHistoryBtn.addEventListener('click', () => {
    activeTab = 'history';
    render();
  });

  window.addEventListener('message', (ev: MessageEvent) => {
    const msg = ev.data as SidebarHostToWebviewMessage | undefined;
    if (!msg || pictureDesk.answered(msg)) return;
    if (msg.type === 'sidebar.drafts') {
      takeHostDrafts(msg.projectRoot, msg.drafts);
    } else if (msg.type === 'sidebar.snapshot') {
      snapshot = msg.snapshot;
      projectUri = msg.projectUri;
      if (snapshot.verifyReport) checking = false;
      // Another project's list with no drafts sent for it: its drafts start empty.
      if (snapshot.projectRoot && snapshot.projectRoot !== draftsProject) {
        takeHostDrafts(snapshot.projectRoot, []);
      }
      render();
      if (pendingReveal) {
        const ref = pendingReveal;
        pendingReveal = null;
        reveal(ref);
      }
    } else if (msg.type === 'sidebar.reveal') {
      reveal(msg);
    } else if (msg.type === 'sidebar.done') {
      sent.get(msg.requestId)?.isKept?.();
      sent.delete(msg.requestId);
      for (const [key, requestId] of waiting) {
        if (requestId !== msg.requestId) continue;
        waiting.delete(key);
        // Sent: the list closes (it stays open, note and all, when the host refused it or the
        // person cancelled, KF D45).
        if (key === 'agent.send' && !sendFailed && !msg.kept) sendPanel = null;
        if (key === 'todo.add') todoField?.answered(refused?.request !== key);
        // Stored: no draft any more, also when another box was opened meanwhile.
        const stays = following.get(key);
        following.delete(key);
        if (stays && !stays.failed) dropBox(stays.box);
      }
      render();
    } else if (msg.type === 'sidebar.error') {
      if (waiting.has('agent.send')) sendFailed = true;
      const back = msg.requestId === undefined ? undefined : sent.get(msg.requestId);
      if (msg.requestId !== undefined) sent.delete(msg.requestId);
      const waited = [...waiting].find(([, requestId]) => requestId === msg.requestId)?.[0];
      const request = back?.about ?? waited;
      // One that names no request can be about any of them.
      for (const [key, box] of following) if (!request || key === waited) box.failed = true;
      refused = { message: msg.message, ...(request ? { request } : {}) };
      back?.putBack();
      sayRefusal();
      body.querySelector('.ptx-sb-refused')?.scrollIntoView({ block: 'nearest' });
    } else if (msg.type === 'sidebar.sendPanel') {
      activeTab = 'open';
      // Which session is the app's to choose (KF D101).
      const destinations = msg.destinations.map(({ chat, ...to }): SendDestination =>
        calm && chat ? { ...to, chat } : to,
      );
      const [usual] = destinations;
      if (!sendPanel) trays.delete('send:note');
      sendPanel = {
        scope: '',
        ...(msg.frontDocument ? { frontDocument: msg.frontDocument } : {}),
        unticked: new Set(),
        note: sendPanel?.note ?? '',
        pictures: sendPanel?.pictures ?? [],
        destinations,
        ...(usual ? { to: usual.id } : {}),
        ...(usual?.chat ? { chat: usual.chat } : {}),
        ...(calm ? { checks: true as const } : {}),
      };
      render();
      body.scrollTop = 0;
    } else if (msg.type === 'sidebar.filter') {
      activeTab = 'open';
      surfaceFilter = msg.filter;
      if (calm) documentFilter = '';
      render();
    }
  });

  // The desktop app's window looks for words here (⌘F), or stops: then the list is folded as
  // before, but for the part that has the place shown last. VS Code never says this.
  window.addEventListener('palimtex:looking', (ev) => {
    const { has, at, had } = (
      ev as CustomEvent<{
        has?: (text: string) => boolean;
        at?: Element | null;
        had?: HTMLElement;
      }>
    ).detail;
    hasLookedFor = has;
    if (!has && at?.closest('.ptx-sb-resolved')) resolvedOpen = true;
    const turn = has ? undefined : at?.closest<HTMLElement>('.ptx-sb-part')?.dataset.turn;
    if (turn) foldedParts.delete(turn as CalmTurn);
    renderAround(had ?? document.activeElement);
  });

  render();
  post({ type: 'sidebar.ready', ...(calm ? { sections: true } : {}) });
}

if (typeof document !== 'undefined') {
  const mount = document.getElementById('app') ?? document.body;
  if (mount) {
    mountSidebarWebview(mount);
  }
}
