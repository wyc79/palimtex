import 'katex/dist/katex.min.css';
import './styles.css';
import {
  type CommentDraft,
  type DocSnippetEditor,
  createDiscardPrompt,
  createDocSnippetEditor,
  hasDraftText,
  keepEditHistoryInTextFields,
  mergeDrafts,
  parseDrafts,
} from '@palimtex/webview-doc';
import type {
  BulkReviewAction,
  SidebarCardRef,
  SidebarCommentItem,
  SidebarCommentSurface,
  SidebarDraftBox,
  SidebarFilter,
  SidebarHostToWebviewMessage,
  SidebarRevisionItem,
  SidebarSnapshot,
  SidebarWebviewToHostMessage,
} from './protocol.js';
import { type SendPanelState, renderSendPanel } from './send-panel.js';
import { type SummaryFolds, renderChangeSummaries } from './summary-view.js';
import { renderThread } from './thread-view.js';
import {
  NO_THREAD_FILTERS,
  type ThreadFilters,
  groupThreads,
  threadFilterChoices,
} from './threads-page.js';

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
  mode: 'reply' | 'edit' | 'promote';
  card: CardKey;
  commentId: string;
  pdfNote: boolean;
}
/** A card button's `data-action`, for a host that styles the page: "Send to Agent (2)" is `send-to-agent`. */
const actionName = (label: string) => (label.toLowerCase().match(/[a-z]+/g) ?? []).join('-');
const editorKey = (e: Pick<OpenEditor, 'mode' | 'card'>) => `${e.mode}:${e.card}`;
const sameBox = (a: SidebarDraftBox, b: SidebarDraftBox) =>
  editorKey(a as OpenEditor) === editorKey(b as OpenEditor);

/** A stored draft's box read back, or undefined when malformed. */
function parseDraftBox(raw: unknown): OpenEditor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { mode, card, commentId, pdfNote } = raw as Record<string, unknown>;
  if (mode !== 'reply' && mode !== 'edit' && mode !== 'promote') return undefined;
  if (typeof card !== 'string' || !/^(comment|revision|note):./.test(card)) return undefined;
  if (typeof commentId !== 'string') return undefined;
  return { mode, card: card as CardKey, commentId, pdfNote: pdfNote === true };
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
  /** PalimTeX: Review Threads, every thread on one page in the editor area (request 4). */
  const threadsPage = mountEl.dataset.mode === 'threads';
  let snapshot: SidebarSnapshot | null = null;
  let activeTab: SidebarTab = 'open';
  let surfaceFilter: SidebarFilter = 'all';
  /** One document's comments only ('' lists every document's). */
  let documentFilter = '';
  let searchQuery = '';
  let searchDebounce: ReturnType<typeof setTimeout> | null = null;
  /** The card last revealed (a PDF pin) or clicked: outlined until another is. */
  let activeCard: CardKey | null = null;
  let openEditor: OpenEditor | null = null;
  /** Unsent reply and edit text, kept across re-renders (every state update rebuilds the list). */
  const drafts = new Map<string, string>();
  // Reply and edit drafts outlive the view too (KF D21): kept per project in the view's saved
  // state and by the host (`sidebar.draftsChanged`), with the box that was open opened again.
  /** The box each draft was typed in, and when. */
  const draftBoxes = new Map<string, { box: OpenEditor; updatedAt: number }>();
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
  refreshBtn.title = 'Refresh sidebar state';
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
  mountEl.innerHTML = '';
  mountEl.appendChild(root);

  const post = (msg: SidebarWebviewToHostMessage) => vscode?.postMessage(msg);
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
    const requestId = `${key}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    waiting.set(key, requestId);
    if (button) button.disabled = true;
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

  /** The drafts with words, as stored (the open box's marked). */
  function draftList(): CommentDraft<OpenEditor>[] {
    const list: CommentDraft<OpenEditor>[] = [];
    for (const [key, body] of drafts) {
      const kept = draftBoxes.get(key);
      if (!kept || !hasDraftText(body)) continue;
      const open = openEditor !== null && editorKey(openEditor) === key;
      list.push({ anchor: kept.box, body, updatedAt: kept.updatedAt, ...(open ? { open } : {}) });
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

  function closeEditor(): void {
    if (openEditor) {
      drafts.delete(editorKey(openEditor));
      draftBoxes.delete(editorKey(openEditor));
    }
    openEditor = null;
    storeDrafts();
    render();
  }

  /** Close the box; its text stays as a draft (the same box opened again shows it). */
  function parkEditor(): void {
    openEditor = null;
    storeDrafts();
    render();
  }

  function startEditor(editor: OpenEditor): void {
    openEditor = editor;
    focusEditorKey = editorKey(editor);
    render();
  }

  /** The reply, edit or Add Comment box: Dictate, Cmd/Ctrl+Enter sends, Escape cancels. */
  function renderEditor(editor: OpenEditor, initial: string): HTMLElement {
    const key = editorKey(editor);
    const labels = {
      reply: { submit: 'Send', placeholder: 'Reply…' },
      edit: { submit: 'Save', placeholder: 'Edit comment…' },
      promote: { submit: 'Convert', placeholder: 'Turn this highlight into a comment…' },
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
    // Escape or Cancel with typed words asks first (KF D21).
    const prompt = createDiscardPrompt();
    const cancel = () => {
      if (prompt.isOpen()) {
        prompt.close();
        textarea.focus();
      } else if (hasDraftText(textarea.value) && textarea.value !== initial) {
        prompt.ask(closeEditor, parkEditor, textarea);
      } else {
        closeEditor();
      }
    };
    const submit = () => {
      const text = textarea.value.trim();
      if (!text) return;
      const type =
        editor.mode === 'reply'
          ? 'comment.reply'
          : editor.mode === 'edit'
            ? 'comment.edit'
            : 'comment.promote';
      post({ type, commentId: editor.commentId, body: text, ...noteScope(editor.pdfNote) });
      closeEditor();
    };
    textarea.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
        ev.preventDefault();
        submit();
      } else if (ev.key === 'Escape') {
        ev.stopPropagation();
        cancel();
      }
    });
    const actions = document.createElement('div');
    actions.className = 'ptx-sb-actions';
    const submitBtn = document.createElement('button');
    submitBtn.className = 'primary';
    submitBtn.textContent = labels.submit;
    submitBtn.addEventListener('click', submit);
    const dictateBtn = document.createElement('button');
    dictateBtn.textContent = '🎙 Dictate';
    dictateBtn.title = 'Start OS dictation';
    dictateBtn.addEventListener('click', () => {
      textarea.focus();
      post({ type: 'dictate' });
    });
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', cancel);
    actions.append(submitBtn, dictateBtn, cancelBtn);
    box.append(textarea, actions, prompt.element);
    return box;
  }

  function trashButton(title: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.className = 'ptx-sb-trash-btn';
    btn.innerHTML = TRASH_SVG;
    btn.setAttribute('aria-label', title);
    btn.title = title;
    btn.addEventListener('click', onClick);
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
      choose.title = `Anchor ${c.commentId} at ${candidate.relPath}, line ${candidate.line}`;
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

  /**
   * A comment, to-do or highlight card. `pdfNote`: a note stored in the reader-mode PDF on
   * screen, whose actions go to that PDF and which has no source to show.
   */
  /** Whether a comment has gone to an agent, as its card's meta line says it. */
  function sendStateText(c: SidebarCommentItem): string | undefined {
    switch (c.sendState) {
      case 'unsent':
        return `${c.unsentCount} not sent to the agent`;
      case 'waiting':
        return `Sent in ${c.lastRequestId} · waiting for the agent`;
      case 'answered':
        return `Agent answered ${c.lastRequestId}`;
      default:
        return undefined;
    }
  }

  function renderCommentCard(
    c: SidebarCommentItem,
    isHistory: boolean,
    pdfNote = false,
  ): HTMLElement {
    const key: CardKey = pdfNote ? `note:${c.commentId}` : `comment:${c.commentId}`;
    const scope = noteScope(pdfNote);
    const card = document.createElement('div');
    card.className = `ptx-sb-card${c.isTodo ? ' ptx-sb-todo' : ''}${c.done ? ' done' : ''}${activeCard === key ? ' active' : ''}`;
    if (pdfNote) card.dataset.noteId = c.commentId;
    else card.dataset.commentId = c.commentId;
    card.title = 'Click to show it where it was made';
    // Clicking the card (not its controls) shows the comment where it was made.
    card.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('button, input, select, textarea, label')) return;
      markActive(key);
      post({ type: 'comment.locate', commentId: c.commentId, ...scope });
    });

    const head = document.createElement('div');
    head.className = 'ptx-sb-card-head';
    const title = document.createElement('strong');
    title.textContent = `${c.commentId} · ${c.author}`;
    if (c.isTodo) {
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
          ...scope,
        });
      });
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

    if (c.quote || c.nearbyText) {
      const text = (c.quote ?? c.nearbyText)!;
      const q = document.createElement('div');
      q.className = 'ptx-sb-quote';
      q.textContent = `${c.quote ? '' : 'near '}"${text.slice(0, 110)}${text.length > 110 ? '...' : ''}"`;
      card.appendChild(q);
    }
    if (!pdfNote && !isHistory && c.anchorCandidates && c.anchorCandidates.length > 0) {
      card.appendChild(renderAnchorCandidates(c, c.anchorCandidates));
    }

    const editing = openEditor?.card === key ? openEditor : null;
    if (editing?.mode === 'edit') {
      card.appendChild(renderEditor(editing, c.body));
    } else if (c.body) {
      const bodyEl = document.createElement('div');
      bodyEl.textContent = c.body;
      card.appendChild(bodyEl);
    }

    const meta = document.createElement('div');
    meta.className = 'ptx-sb-meta';
    meta.textContent = [
      c.relPath,
      c.page ? `p.${c.page}` : undefined,
      c.externalSource,
      c.supersededByCommentId ? `Superseded by ${c.supersededByCommentId}` : undefined,
      // Replies are in the thread; a reader-mode PDF's notes have none, so they are counted.
      !c.thread && c.replies.length > 0
        ? `${c.replies.length} repl${c.replies.length === 1 ? 'y' : 'ies'}`
        : undefined,
      sendStateText(c),
    ]
      .filter(Boolean)
      .join(' · ');
    if (meta.textContent) card.appendChild(meta);

    const resolveKey = `resolve:${key}`;
    // One Resolve request per card, from its button or its thread's accepted entry (D35).
    const resolveOnce = (button: HTMLButtonElement) =>
      requestOnce(
        resolveKey,
        (requestId) => ({ type: 'comment.resolve', commentId: c.commentId, requestId, ...scope }),
        button,
      );
    // Its thread (KF D31, D35): the newest entry, the earlier ones folded (all on the page).
    const threadEl = renderThread(c.commentId, c.thread ?? [], {
      open: threadsPage || openThreads.has(c.commentId),
      foldable: !threadsPage,
      onToggle: () => {
        if (openThreads.has(c.commentId)) openThreads.delete(c.commentId);
        else openThreads.add(c.commentId);
        render();
      },
      actions: {
        accept: (revisionId) => post({ type: 'revision.accept', revisionIds: [revisionId] }),
        reject: (revisionId) => post({ type: 'revision.reject', revisionId }),
        resolve: (button) => {
          resolveOnce(button);
          render(); // The card's own Resolve waits with it.
        },
        waiting: (waitKey) => waiting.has(waitKey),
      },
    });
    if (threadEl) card.appendChild(threadEl);

    const actions = document.createElement('div');
    actions.className = 'ptx-sb-actions';
    const addButton = (label: string, onClick: () => void) => {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.dataset.action = actionName(label);
      btn.addEventListener('click', onClick);
      actions.appendChild(btn);
      return btn;
    };

    if (!pdfNote && c.relPath) {
      addButton('Doc', () =>
        post({
          type: 'reveal.doc',
          relPath: c.relPath!,
          from: c.from,
          to: c.to,
          commentId: c.commentId,
        }),
      );
      addButton('Source', () => post({ type: 'jump.source', relPath: c.relPath!, offset: c.from }));
    }
    if (!pdfNote && (c.page || c.relPath)) {
      addButton('PDF', () =>
        post({
          type: 'reveal.pdf',
          relPath: c.relPath,
          offset: c.from,
          page: c.page,
          commentId: c.commentId,
        }),
      );
    }
    const editorFor = (mode: OpenEditor['mode']) =>
      startEditor({ mode, card: key, commentId: c.commentId, pdfNote });
    if (c.isHighlight) {
      addButton('Add Comment', () => editorFor('promote'));
    } else {
      addButton('Reply', () => editorFor('reply'));
      addButton('Edit', () => editorFor('edit'));
    }

    if (!isHistory) {
      // A to-do is marked done with its checkbox; a highlight has nothing to resolve.
      if (!c.isTodo && !c.isHighlight) {
        const resolveBtn = addButton('Resolve', () => resolveOnce(resolveBtn));
        resolveBtn.disabled = waiting.has(resolveKey);
      }
      // Send to Agent: its unsent comment and replies, else the comment itself (KF D31).
      if (!pdfNote && !c.isHighlight && c.thread) {
        const sendKey = `send:${c.commentId}`;
        const sendCardBtn = addButton(
          c.unsentCount ? `Send to Agent (${c.unsentCount})` : 'Send to Agent',
          () => {
            const unsent = (snapshot?.unsent ?? []).filter(
              (item) => item.commentId === c.commentId,
            );
            const items =
              unsent.length > 0
                ? unsent.map((item) => ({
                    commentId: item.commentId,
                    ...(item.replyId ? { replyId: item.replyId } : {}),
                  }))
                : [{ commentId: c.commentId }];
            requestOnce(
              sendKey,
              (requestId) => ({ type: 'agent.send', items, requestId }),
              sendCardBtn,
            );
          },
        );
        sendCardBtn.classList.add('ptx-sb-send-card');
        sendCardBtn.title = c.unsentCount
          ? 'Send what is new on this comment to the agent'
          : 'Send this comment to the agent again';
        sendCardBtn.disabled = waiting.has(sendKey);
      }
    } else if (!c.isTodo) {
      if (c.canReopen) {
        addButton('Reopen', () =>
          post({ type: 'comment.reopen', commentId: c.commentId, ...scope }),
        );
      }
      if (c.canSupersede && !pdfNote) {
        addButton('Supersede', () => post({ type: 'comment.supersede', commentId: c.commentId }));
      }
    }
    if (c.status !== 'deleted') {
      const deleteKey = `delete:${key}`;
      const trash = trashButton(c.isHighlight ? 'Delete highlight' : 'Delete comment', () =>
        requestOnce(
          deleteKey,
          (requestId) => ({ type: 'comment.delete', commentId: c.commentId, requestId, ...scope }),
          trash,
        ),
      );
      trash.disabled = waiting.has(deleteKey);
      actions.appendChild(trash);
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
    title.textContent = `Amend ${rev.revisionId}`;
    const modeBtn = document.createElement('button');
    head.append(title, modeBtn);
    const editorHost = document.createElement('div');
    const explanation = document.createElement('input');
    explanation.className = 'ptx-sb-amend-explanation';
    explanation.placeholder = 'Amendment explanation...';
    explanation.value = rev.explanation;
    const actions = document.createElement('div');
    actions.className = 'ptx-sb-actions';
    const save = document.createElement('button');
    save.className = 'primary';
    save.textContent = 'Save Amendment';
    save.disabled = true;
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    actions.append(save, cancel);
    element.append(head, editorHost, explanation, actions);

    const changedExplanation = () => explanation.value.trim() !== rev.explanation.trim();
    const submit = () => {
      const { latex, changed } = editor.getValue();
      if (!changed && !changedExplanation()) return;
      post({
        type: 'revision.amend',
        revisionId: rev.revisionId,
        replacement: latex,
        explanation: explanation.value.trim() || rev.explanation,
      });
      closeAmend();
    };
    const editor = createDocSnippetEditor(editorHost, {
      onChange: (_latex, changed) => {
        save.disabled = !changed && !changedExplanation();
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

  /**
   * A pending suggestion's card: what it changes and why, Accept and Reject (for its whole group
   * when it is accepted with others), Edit, and where to see it.
   */
  function renderRevisionCard(rev: SidebarRevisionItem): HTMLElement {
    const revKey: CardKey = `revision:${rev.revisionId}`;
    const rBox = document.createElement('div');
    const conflicting = rev.status === 'conflicting' || Boolean(rev.conflictReasons?.length);
    rBox.className = `ptx-sb-card${conflicting ? ' conflict' : ''}${activeCard === revKey ? ' active' : ''}`;
    rBox.dataset.revisionId = rev.revisionId;
    if (rev.relPath) {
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
    rId.textContent = `${rev.revisionId} (${rev.status})`;
    const rPill = document.createElement('span');
    rPill.className = `ptx-sb-pill${conflicting ? ' warn' : ''}`;
    rPill.textContent = rev.relPath ?? 'asset';
    rHead.append(rId, rPill);

    const rExp = document.createElement('div');
    rExp.textContent = rev.explanation || 'Pending revision';
    rBox.append(rHead, rExp);

    if (rev.conflictReasons?.length) {
      const warn = document.createElement('div');
      warn.className = 'ptx-sb-conflict';
      warn.textContent = `Conflict: ${rev.conflictReasons.join('; ')}`;
      rBox.appendChild(warn);
    }
    if (rev.citedHistoryIds.length > 0) {
      const cited = document.createElement('div');
      cited.className = 'ptx-sb-meta';
      cited.textContent = `Cited history: ${rev.citedHistoryIds.join(', ')}`;
      rBox.appendChild(cited);
    }
    if (rev.assetFiles?.length) {
      const files = document.createElement('div');
      files.className = 'ptx-sb-meta';
      files.textContent = `Figure files: ${rev.assetFiles
        .map((file) => `${file.relPath} (${file.kind === 'import_new' ? 'new' : 'replaced'})`)
        .join(', ')}${rev.groupId ? ' · accepted together with its group' : ''}`;
      rBox.appendChild(files);
    }
    if (rev.diffPreview) {
      const pre = document.createElement('pre');
      pre.className = 'ptx-sb-diff';
      pre.textContent = rev.diffPreview;
      rBox.appendChild(pre);
    }
    const rActs = document.createElement('div');
    rActs.className = 'ptx-sb-actions';
    if (rev.status === 'already_applied') {
      // Its change is already in the file (KF D25): nothing to accept; one click closes it.
      const note = document.createElement('div');
      note.className = 'ptx-sb-meta';
      note.textContent = `Already in the file: ${rev.appliedReason ?? 'its change is there.'}`;
      rBox.insertBefore(note, rBox.querySelector('pre.ptx-sb-diff'));
      const close = document.createElement('button');
      close.className = 'primary';
      close.textContent = 'Close';
      close.title = 'Its change is already in the file: close it, changing nothing';
      close.addEventListener('click', () => {
        post({ type: 'revision.close', revisionId: rev.revisionId });
      });
      rActs.appendChild(close);
    }
    const group = rev.group ?? [rev.revisionId];
    const acc = document.createElement('button');
    acc.className = 'primary';
    acc.textContent = group.length > 1 ? `Accept group (${group.length})` : 'Accept';
    acc.dataset.action = 'accept';
    acc.addEventListener('click', () => {
      post({ type: 'revision.accept', revisionIds: group });
    });
    const rej = document.createElement('button');
    rej.textContent = group.length > 1 ? `Reject group (${group.length})` : 'Reject';
    rej.dataset.action = 'reject';
    rej.addEventListener('click', () => {
      for (const revisionId of group) post({ type: 'revision.reject', revisionId });
    });
    if (rev.status !== 'already_applied') rActs.append(acc, rej);
    const editing = amendBox?.revisionId === rev.revisionId;
    if (rev.editableText !== undefined) {
      const editB = document.createElement('button');
      editB.textContent = editing ? 'Close Edit' : 'Edit';
      editB.dataset.action = 'edit';
      editB.addEventListener('click', () => {
        if (amendBox?.revisionId === rev.revisionId) {
          closeAmend();
        } else {
          openAmend(rev);
          render();
        }
      });
      rActs.appendChild(editB);
    }
    if (rev.relPath) {
      const docB = document.createElement('button');
      docB.textContent = 'Doc';
      docB.dataset.action = 'doc';
      docB.addEventListener('click', () => {
        post({
          type: 'reveal.doc',
          relPath: rev.relPath!,
          from: rev.from,
          to: rev.to,
          revisionId: rev.revisionId,
        });
      });
      const srcB = document.createElement('button');
      srcB.textContent = 'Source';
      srcB.dataset.action = 'source';
      srcB.addEventListener('click', () => {
        post({ type: 'jump.source', relPath: rev.relPath!, offset: rev.from });
      });
      const pdfB = document.createElement('button');
      pdfB.textContent = 'PDF';
      pdfB.dataset.action = 'pdf';
      pdfB.addEventListener('click', () => {
        post({
          type: 'reveal.pdf',
          relPath: rev.relPath,
          offset: rev.from,
          revisionId: rev.revisionId,
        });
      });
      rActs.append(docB, srcB, pdfB);
    }
    rBox.appendChild(rActs);
    if (editing) rBox.appendChild(amendBox!.element);
    return rBox;
  }

  /**
   * A settled suggestion's card in the Resolved group: what it changed and how it was settled.
   * Clicking it shows the change where it was in Document View, for a moment (KF D10).
   */
  function renderSettledRevisionCard(rev: SidebarRevisionItem): HTMLElement {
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
    title.textContent = `${rev.revisionId} (${rev.status})`;
    const pill = document.createElement('span');
    pill.className = 'ptx-sb-pill';
    pill.textContent = rev.relPath ?? rev.batchId;
    head.append(title, pill);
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
    if (rev.diffPreview) {
      const pre = document.createElement('pre');
      pre.className = 'ptx-sb-diff';
      pre.textContent = rev.diffPreview;
      card.appendChild(pre);
    }
    if (rev.relPath) {
      const actions = document.createElement('div');
      actions.className = 'ptx-sb-actions';
      const docB = document.createElement('button');
      docB.textContent = 'Doc';
      docB.dataset.action = 'doc';
      docB.addEventListener('click', showInDoc);
      const pdfB = document.createElement('button');
      pdfB.textContent = 'PDF';
      pdfB.dataset.action = 'pdf';
      pdfB.addEventListener('click', () =>
        post({
          type: 'reveal.pdf',
          relPath: rev.relPath,
          offset: rev.from,
          revisionId: rev.revisionId,
        }),
      );
      actions.append(docB, pdfB);
      card.appendChild(actions);
    }
    return card;
  }

  /** Mark a card active in place (no re-render, so a click on it still lands). */
  function markActive(key: CardKey): void {
    activeCard = key;
    for (const el of body.querySelectorAll<HTMLElement>('.ptx-sb-card.active')) {
      el.classList.remove('active');
    }
    body.querySelector(cardSelector(key))?.classList.add('active');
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
      post({ type: 'bulk', action, ids, ...noteScope(pdfNote) });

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
      sectionHead(`Notes in ${fileName} (${notes.length})`, commentBulkActions(notes, true)),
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
  function filteredComments(s: SidebarSnapshot, filter = surfaceFilter): SidebarCommentItem[] {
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
   * under To-dos are not repeated.
   */
  function resolvedItems(
    s: SidebarSnapshot,
    filter = surfaceFilter,
  ): Array<{ comment: SidebarCommentItem } | { revision: SidebarRevisionItem }> {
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
      ...s.historicalRevisions
        .filter((r) => !documentFilter || (r.documents ?? []).includes(documentFilter))
        .map((revision) => ({ revision, at: revision.updatedAt })),
    ];
    return items
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      .map((item) => ('comment' in item ? { comment: item.comment } : { revision: item.revision }));
  }

  /** The folded group at the end of the open list: Resolved (N). */
  function renderResolvedGroup(s: SidebarSnapshot): HTMLElement {
    const items = resolvedItems(s);
    const group = document.createElement('div');
    group.className = 'ptx-sb-resolved';
    const toggle = document.createElement('button');
    toggle.className = 'ptx-sb-resolved-toggle';
    toggle.textContent = `${resolvedOpen ? '▾' : '▸'} Resolved (${items.length})`;
    toggle.title = resolvedOpen
      ? 'Fold the resolved comments and settled suggestions'
      : 'Show the resolved comments and settled suggestions';
    toggle.setAttribute('aria-expanded', String(resolvedOpen));
    toggle.addEventListener('click', () => {
      resolvedOpen = !resolvedOpen;
      render();
    });
    group.appendChild(toggle);
    if (!resolvedOpen) return group;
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
    const s = snapshot;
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
      } else if (open || closed?.isTodo) {
        if (!filteredComments(s).includes(item)) surfaceFilter = open ? 'all' : 'todos';
      } else {
        // A resolved comment is in the Resolved group (KF D10), unfolded to show it.
        if (!resolvedItems(s).some((r) => 'comment' in r && r.comment === item)) {
          surfaceFilter = 'all';
        }
        resolvedOpen = true;
      }
      key = `comment:${ref.id}`;
    }
    activeCard = key;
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
    const el = body.querySelector<HTMLElement>(cardSelector(key));
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    el.classList.add('ptx-sb-flash');
    setTimeout(() => body.querySelector(cardSelector(key))?.classList.remove('ptx-sb-flash'), 1600);
  }

  function render(): void {
    if (!snapshot) {
      body.innerHTML = '<div class="ptx-sb-empty">Loading PalimTeX review state...</div>';
      return;
    }
    // A reply or edit being typed keeps its focus and cursor through the rebuild.
    const typing = document.activeElement?.closest<HTMLElement>('.ptx-sb-inline-editor');
    const typingKey = typing?.dataset.editorKey;
    const typingArea = typing?.querySelector('textarea');
    const typingAt = typingArea
      ? [typingArea.selectionStart, typingArea.selectionEnd, body.scrollTop]
      : undefined;
    // The Edit box is moved into the rebuilt card, not rebuilt: its editor keeps its state.
    const amendFocus = amendBox?.element.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : null;
    const amendScroll = body.scrollTop;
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
    else renderBody(snapshot);
    const focusKey = focusEditorKey ?? typingKey;
    focusEditorKey = null;
    const area = focusKey
      ? body.querySelector<HTMLTextAreaElement>(
          `.ptx-sb-inline-editor[data-editor-key="${CSS.escape(focusKey)}"] textarea`,
        )
      : null;
    if (area) {
      area.focus();
      if (typingAt && focusKey === typingKey) {
        area.setSelectionRange(typingAt[0]!, typingAt[1]!);
        body.scrollTop = typingAt[2]!;
      } else {
        area.setSelectionRange(area.value.length, area.value.length);
      }
    } else if (amendBox && (focusAmend || amendFocus)) {
      if (amendFocus?.classList.contains('ptx-sb-amend-explanation')) amendFocus.focus();
      else amendBox.editor.focus();
      if (!focusAmend) body.scrollTop = amendScroll;
    }
    focusAmend = false;
  }

  /** Send to Agent's list at the top of the open list (KF D31). */
  function renderSendBox(s: SidebarSnapshot, panel: SendPanelState): HTMLElement {
    return renderSendPanel(s, panel, {
      changed: render,
      send: (items, button) => {
        sendFailed = false;
        const note = panel.note.trim();
        requestOnce(
          'agent.send',
          (requestId) => ({
            type: 'agent.send',
            items: items.map((item) => ({
              commentId: item.commentId,
              ...(item.replyId ? { replyId: item.replyId } : {}),
            })),
            ...(note ? { note } : {}),
            ...(panel.scope ? { document: panel.scope } : {}),
            requestId,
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
    const summaries = renderChangeSummaries(s.changeSummaries ?? [], summaryFolds, render);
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

  function renderBody(snapshot: SidebarSnapshot): void {
    roundLabel.textContent = snapshot.activeRound
      ? `${snapshot.activeRound.roundId}${snapshot.activeRound.name ? ` · ${snapshot.activeRound.name}` : ''}`
      : 'No Active Round';
    roundActionBtn.textContent = snapshot.activeRound ? 'Complete Round' : 'Start Round';
    roundActionBtn.className = snapshot.activeRound ? '' : 'primary';
    roundActionBtn.disabled = !snapshot.activeRound && waiting.has('round.start');
    roundActionBtn.onclick = () => {
      if (snapshot?.activeRound) {
        vscode?.postMessage({ type: 'round.complete', roundId: snapshot.activeRound.roundId });
      } else {
        requestOnce(
          'round.start',
          (requestId) => ({ type: 'round.start', requestId }),
          roundActionBtn,
        );
      }
    };

    const alerts: string[] = [];
    // The same comment saved twice is a duplicate to tidy up, not a conflict (KF D13); an
    // agent's follow-up on a comment is related to it, not a conflict either (KF D28).
    const duplicates = snapshot.conflicts.filter((c) => c.kind === 'duplicate_comments');
    const related = snapshot.conflicts.filter((c) => c.kind === 'related_comments');
    const conflictCount = snapshot.conflicts.length - duplicates.length - related.length;
    if (conflictCount > 0) {
      alerts.push(`${conflictCount} conflict(s)`);
    }
    if (duplicates.length > 0) {
      const pairs = duplicates.map((c) => c.commentIds.join(' and ')).join(', ');
      alerts.push(
        `${duplicates.length} duplicate comment${duplicates.length === 1 ? '' : 's'} (${pairs})`,
      );
    }
    if (related.length > 0) {
      const pairs = related.map((c) => c.commentIds.join(' and ')).join(', ');
      alerts.push(`${related.length} related comment${related.length === 1 ? '' : 's'} (${pairs})`);
    }
    if (snapshot.unsavedDirtyPaths.length > 0) {
      alerts.push(`${snapshot.unsavedDirtyPaths.length} unsaved buffer(s)`);
    }
    const errCount = snapshot.verifyReport?.summary.errors ?? 0;
    if (errCount > 0) {
      alerts.push(`${errCount} verification error(s)`);
    }
    if (alerts.length > 0) {
      alertStrip.textContent = `Attention: ${alerts.join(' · ')}`;
      alertStrip.style.display = 'block';
    } else {
      alertStrip.style.display = 'none';
    }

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
      const summaries = renderChangeSummaries(snapshot.changeSummaries ?? [], summaryFolds, render);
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
      ] as Array<[SidebarFilter, string]>) {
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
      const batches = snapshot.pendingBatches
        .map((b) => ({
          ...b,
          revisions: b.revisions.filter(
            (r) => !documentFilter || (r.documents ?? []).includes(documentFilter),
          ),
        }))
        .filter((b) => b.revisions.length > 0);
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
          bTitleEl.textContent = `${batch.batchId} · ${batch.name}`;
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
          bMeta.textContent = `${batch.origin} · ${batch.provenance.agentName ?? batch.provenance.author}${batch.provenance.sessionId ? ` · ${batch.provenance.sessionId}` : ''}`;
          bCard.append(bHead, bMeta);

          for (const rev of batch.revisions) bCard.appendChild(renderRevisionCard(rev));
          body.appendChild(bCard);
        }
      }

      // Resolved comments and settled suggestions: one folded group, last (KF D10).
      body.appendChild(renderResolvedGroup(snapshot));
    } else if (activeTab === 'verify') {
      const rep = snapshot.verifyReport;
      const summary = document.createElement('div');
      summary.className = 'ptx-sb-card';
      summary.textContent = rep
        ? `${rep.ok ? 'PASS' : 'ISSUES FOUND'} · ${rep.summary.filesChecked} file(s), ${rep.summary.errors} error(s), ${rep.summary.warnings} warning(s)`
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
    } else {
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

      if (snapshot.searchHits.length > 0) {
        const hTitle = document.createElement('div');
        hTitle.className = 'ptx-sb-section-title';
        hTitle.textContent = `Search Matches (${snapshot.searchHits.length})`;
        body.appendChild(hTitle);
        for (const hit of snapshot.searchHits) {
          const card = document.createElement('div');
          card.className = 'ptx-sb-card';
          const head = document.createElement('div');
          head.className = 'ptx-sb-card-head';
          const id = document.createElement('strong');
          id.textContent = `${hit.id} (${hit.kind})`;
          const st = document.createElement('span');
          st.className = 'ptx-sb-pill';
          st.textContent = hit.status;
          head.append(id, st);
          const snip = document.createElement('div');
          snip.textContent = hit.snippet;
          card.append(head, snip);
          body.appendChild(card);
        }
      }

      const rTitle = document.createElement('div');
      rTitle.className = 'ptx-sb-section-title';
      rTitle.textContent = `Rounds (${snapshot.rounds.length})`;
      body.appendChild(rTitle);
      for (const rnd of [...snapshot.rounds].reverse()) {
        const card = document.createElement('div');
        card.className = 'ptx-sb-card';
        card.textContent = `${rnd.roundId}${rnd.name ? ` · ${rnd.name}` : ''} (${rnd.status})`;
        body.appendChild(card);
      }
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
    if (!msg) return;
    if (msg.type === 'sidebar.drafts') {
      takeHostDrafts(msg.projectRoot, msg.drafts);
    } else if (msg.type === 'sidebar.snapshot') {
      snapshot = msg.snapshot;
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
      for (const [key, requestId] of waiting) {
        if (requestId !== msg.requestId) continue;
        waiting.delete(key);
        // Sent: the list closes (it stays open, note and all, when the host refused it or the
        // person cancelled, KF D45).
        if (key === 'agent.send' && !sendFailed && !msg.kept) sendPanel = null;
      }
      render();
    } else if (msg.type === 'sidebar.error') {
      if (waiting.has('agent.send')) sendFailed = true;
      alertStrip.textContent = msg.message;
      alertStrip.style.display = 'block';
    } else if (msg.type === 'sidebar.sendPanel') {
      activeTab = 'open';
      sendPanel = {
        scope: '',
        ...(msg.frontDocument ? { frontDocument: msg.frontDocument } : {}),
        unticked: new Set(),
        note: sendPanel?.note ?? '',
      };
      render();
      body.scrollTop = 0;
    } else if (msg.type === 'sidebar.filter') {
      activeTab = 'open';
      surfaceFilter = msg.filter;
      render();
    }
  });

  render();
  vscode?.postMessage({ type: 'sidebar.ready' });
}

if (typeof document !== 'undefined') {
  const mount = document.getElementById('app') ?? document.body;
  if (mount) {
    mountSidebarWebview(mount);
  }
}
