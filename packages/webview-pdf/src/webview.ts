import 'katex/dist/katex.min.css';
import './styles.css';
import { GlobalWorkerOptions, type PDFDocumentProxy, TextLayer, getDocument } from 'pdfjs-dist';
import type {
  AnchorStatus,
  BatchConflict,
  Comment,
  PdfRect,
  Revision,
  RevisionBatch,
} from '@palimtex/core';
import { todoTypeLabel, type PdfTextItem } from '@palimtex/core/browser';
import {
  computeMinimalSnippetDiff,
  createDocSnippetEditor,
  createTodoToggle,
} from '@palimtex/webview-doc';
import {
  buildPdfCommentCards,
  buildPdfHighlightCards,
  buildPdfOtherPdfCards,
  buildPdfRevisionCards,
  formatAnchorBadge,
  groupOverlaysByPage,
} from './overlays.js';
import type {
  PdfHostToWebviewMessage,
  PdfMode,
  PdfOverlayPin,
  PdfSelectionTool,
  PdfWebviewToHostMessage,
} from './protocol.js';
import {
  clampRegionRect,
  computePdfTextRangeFromPoints,
  extractSelectedPdfRegion,
  findNearbyPdfText,
  isPointNearRects,
  makePointAnchorRect,
  narrowRectsToQuote,
  pdfPtPointToViewportPx,
  pickRightClickSelection,
  pdfPtRectToViewportPx,
  resizeRegionRectFromHandle,
  viewportPxPointToPdfPt,
  viewportPxRectToPdfPt,
} from './selection.js';
import { type PageBox, captureScrollAnchor, scrollTopForAnchor } from './scroll-anchor.js';
import { createHostTransport } from './transport.js';
import { DEFAULT_ZOOM, clampZoom, fitZoom, stepZoom, wheelZoom, zoomScrollTarget } from './zoom.js';
import { describePdfVersionStatus, groupPdfBuildHistory } from './version-history.js';

interface RenderedPageState {
  pageNumber: number;
  pageWidthPt: number;
  pageHeightPt: number;
  scale: number;
  wrapEl: HTMLElement;
  overlayEl: HTMLElement;
  textItems: PdfTextItem[];
}

interface PendingSelectionState {
  page: number;
  rects: PdfRect[];
  selectedText?: string;
  isRegionSelection: boolean;
  isPointSelection?: boolean;
  point?: { x: number; y: number };
  /** Text near a point or inside an empty box, e.g. a figure's legend or caption. */
  nearbyText?: string;
  requestId: string;
  resolved?: {
    status: AnchorStatus;
    confidence: number;
    candidateCount?: number;
    relPath?: string;
    from?: number;
    to?: number;
    rawLatex?: string;
    buildId?: string;
    sourceSnapshotId?: string;
    selectionToken?: string;
  };
}

interface DraggingHandleState {
  target: 'draft' | 'comment';
  commentId?: string;
  page: number;
  side: 'start' | 'end';
  isRegionSelection: boolean;
  fixedEdgePt: { x: number; y: number };
  origRect?: PdfRect;
  previewRects: PdfRect[];
  previewText?: string;
}

function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function createTrashSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of [
    'M3 6h18',
    'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6',
    'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
    'M10 11v6',
    'M14 11v6',
  ]) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

/** A to-do's pin has its own marker: a box, ticked when done. */
const todoPinClass = (pin: PdfOverlayPin) =>
  pin.todo ? ` todo${pin.todo.done ? ' done' : ''}` : '';
const pinTagText = (pin: PdfOverlayPin) =>
  pin.todo ? `${pin.todo.done ? '☑' : '☐'} ${pin.id} · ${pin.todo.label}` : pin.id;

export function mountPdfWebview(mountEl: HTMLElement): void {
  const transport = createHostTransport<PdfHostToWebviewMessage, PdfWebviewToHostMessage>();

  let currentPdfDoc: PDFDocumentProxy | null = null;
  let currentMode: PdfMode = 'proposed';
  let currentTool: PdfSelectionTool = 'text';
  let currentScale = DEFAULT_ZOOM;
  let currentPdfBuildHash: string | undefined;
  let currentOverlays: PdfOverlayPin[] = [];
  let currentComments: Comment[] = [];
  /** PDF comments not known to be on this document's PDF (listed apart, never drawn). */
  let currentOtherPdfComments: Comment[] = [];
  let currentRevisions: Revision[] = [];
  let currentBatches: RevisionBatch[] = [];
  let currentConflicts: BatchConflict[] = [];
  let activeFocusId: string | null = null;
  /** Comment being edited inline (double-click) or replied to in the cards rail. */
  let editingCommentId: string | null = null;
  let replyingCommentId: string | null = null;
  /** Unsent edit/reply text, kept across rail re-renders (state updates rebuild it). */
  const commentDrafts = new Map<string, string>();
  let focusDraftKey: string | null = null;
  let versionState: Extract<PdfHostToWebviewMessage, { type: 'pdf.versionState' }> | null = null;
  const renderedPages = new Map<number, RenderedPageState>();

  let pendingSelection: PendingSelectionState | null = null;
  let draggingHandle: DraggingHandleState | null = null;
  let isPointerSelecting = false;
  window.addEventListener('mouseup', () => {
    for (const layer of document.querySelectorAll('.textLayer.selecting')) {
      layer.classList.remove('selecting');
    }
  });
  /** Where a plain (non-Shift) drag started, so a drag over a figure can become a box. */
  let plainDragStart: { x: number; y: number } | null = null;
  /** The last text selection or box, reused by a right-click inside it (P12). */
  let lastSelection: Omit<PendingSelectionState, 'requestId' | 'resolved'> | null = null;
  let reqCounter = 0;

  // Build shell DOM
  const shell = document.createElement('div');
  shell.className = 'ptx-pdf-shell';

  const toolbar = document.createElement('div');
  toolbar.className = 'ptx-pdf-toolbar';

  const modeGroup = document.createElement('div');
  modeGroup.className = 'ptx-pdf-group ptx-source-only';
  const modeButtons = new Map<PdfMode, HTMLButtonElement>();
  for (const [m, label] of [
    ['canonical', 'Original'],
    ['proposed', 'Proposed'],
    ['redline', 'Redline'],
  ] as Array<[PdfMode, string]>) {
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.addEventListener('click', () => {
      transport.postMessage({ type: 'pdf.switchMode', mode: m });
    });
    modeButtons.set(m, btn);
    modeGroup.appendChild(btn);
  }

  const toolGroup = document.createElement('div');
  toolGroup.className = 'ptx-pdf-group';
  const textToolBtn = document.createElement('button');
  textToolBtn.textContent = 'Text';
  textToolBtn.title = 'Column-aware text selection (hold Shift + drag for region box)';
  const regionToolBtn = document.createElement('button');
  regionToolBtn.textContent = 'Region Box';
  regionToolBtn.title = 'Draw rectangular box on figures, tables, or equations';
  toolGroup.append(textToolBtn, regionToolBtn);

  const zoomGroup = document.createElement('div');
  zoomGroup.className = 'ptx-pdf-group';
  const zoomOutBtn = document.createElement('button');
  zoomOutBtn.textContent = '−';
  zoomOutBtn.title = 'Zoom out (−, or Ctrl/Cmd + scroll)';
  const zoomResetBtn = document.createElement('button');
  zoomResetBtn.textContent = '125%';
  zoomResetBtn.title = 'Reset zoom (0)';
  const zoomInBtn = document.createElement('button');
  zoomInBtn.textContent = '+';
  zoomInBtn.title = 'Zoom in (+, or Ctrl/Cmd + scroll / pinch)';
  const zoomFitWidthBtn = document.createElement('button');
  zoomFitWidthBtn.textContent = '↔';
  zoomFitWidthBtn.title = 'Fit width';
  const zoomFitPageBtn = document.createElement('button');
  zoomFitPageBtn.textContent = '⤢';
  zoomFitPageBtn.title = 'Fit page';
  zoomGroup.append(zoomOutBtn, zoomResetBtn, zoomInBtn, zoomFitWidthBtn, zoomFitPageBtn);

  const pageInfo = document.createElement('span');
  pageInfo.className = 'ptx-pdf-status';
  pageInfo.textContent = 'No PDF loaded';

  const spacer = document.createElement('div');
  spacer.className = 'ptx-pdf-spacer';

  const statusSpan = document.createElement('span');
  statusSpan.className = 'ptx-pdf-status';

  const refreshBtn = document.createElement('button');
  refreshBtn.textContent = 'Refresh';
  refreshBtn.addEventListener('click', () => {
    transport.postMessage({ type: 'pdf.refresh' });
  });

  const importAnnotsBtn = document.createElement('button');
  importAnnotsBtn.textContent = 'Import PDF Notes';
  importAnnotsBtn.addEventListener('click', () => {
    transport.postMessage({ type: 'pdf.importAnnotations' });
  });

  const externalBtn = document.createElement('button');
  externalBtn.textContent = 'System Preview';
  externalBtn.addEventListener('click', () => {
    transport.postMessage({ type: 'pdf.openExternal' });
  });

  const historyBtn = document.createElement('button');
  historyBtn.textContent = 'History';
  historyBtn.title = 'Archived PDF builds for this mode';
  historyBtn.style.display = 'none';

  toolbar.append(
    modeGroup,
    historyBtn,
    toolGroup,
    zoomGroup,
    pageInfo,
    spacer,
    statusSpan,
    refreshBtn,
    importAnnotsBtn,
    externalBtn,
  );

  const banner = document.createElement('div');
  banner.className = 'ptx-pdf-banner';
  const bannerText = document.createElement('span');
  const bannerClose = document.createElement('button');
  bannerClose.textContent = 'Dismiss';
  bannerClose.addEventListener('click', () => {
    banner.style.display = 'none';
  });
  banner.append(bannerText, bannerClose);

  // Version status: one primary banner for the displayed build (archived / outdated / missing).
  const versionBanner = document.createElement('div');
  versionBanner.className = 'ptx-pdf-version-banner';
  const versionBannerText = document.createElement('span');
  const versionBannerAction = document.createElement('button');
  versionBanner.append(versionBannerText, versionBannerAction);

  // Version history dropdown, grouped by UTC date.
  const historyPanel = document.createElement('div');
  historyPanel.className = 'ptx-pdf-history';
  const historyHeader = document.createElement('div');
  historyHeader.className = 'ptx-pdf-history-header';
  const historyTitle = document.createElement('strong');
  const historyClose = document.createElement('button');
  historyClose.textContent = '×';
  historyClose.title = 'Close';
  historyHeader.append(historyTitle, historyClose);
  const historyList = document.createElement('div');
  historyList.className = 'ptx-pdf-history-list';
  const historyFooter = document.createElement('div');
  historyFooter.className = 'ptx-pdf-history-footer';
  const historyLatestBtn = document.createElement('button');
  historyLatestBtn.textContent = 'Open Latest';
  const historyFolderBtn = document.createElement('button');
  historyFolderBtn.textContent = 'Open Archive Folder';
  const historyCleanupBtn = document.createElement('button');
  historyCleanupBtn.textContent = 'Clean Up Old PDFs…';
  historyCleanupBtn.title =
    'Remove old archived PDFs; keeps latest, recent, pinned, and annotated builds';
  historyFooter.append(historyLatestBtn, historyFolderBtn, historyCleanupBtn);
  historyPanel.append(historyHeader, historyList, historyFooter);

  const workspace = document.createElement('div');
  workspace.className = 'ptx-pdf-workspace';

  const viewport = document.createElement('div');
  viewport.className = 'ptx-pdf-viewport';

  const rail = document.createElement('aside');
  rail.className = 'ptx-pdf-rail';

  workspace.append(viewport, rail);

  // Floating comment + deterministic replacement popover
  const popover = document.createElement('div');
  popover.className = 'ptx-pdf-popover';
  const popHeader = document.createElement('strong');
  popHeader.textContent = 'Comment / Ask Agent';
  const popQuote = document.createElement('div');
  popQuote.className = 'ptx-pdf-popover-quote';
  const popTextarea = document.createElement('textarea');
  popTextarea.placeholder = 'Comment or ask agent...';
  const popCommentActions = document.createElement('div');
  popCommentActions.className = 'ptx-pdf-popover-actions';
  const popHighlightBtn = document.createElement('button');
  popHighlightBtn.type = 'button';
  popHighlightBtn.className = 'ptx-pdf-highlight-btn';
  popHighlightBtn.textContent = 'Highlight';
  popHighlightBtn.title = 'Save a persistent reading highlight (no comment required)';
  const popCancel = document.createElement('button');
  popCancel.textContent = 'Cancel';
  const popSubmit = document.createElement('button');
  popSubmit.className = 'primary';
  popSubmit.textContent = 'Comment';
  const popDictateBtn = document.createElement('button');
  popDictateBtn.type = 'button';
  popDictateBtn.textContent = '🎙 Dictate';
  popDictateBtn.title = 'Start OS dictation in the comment box (macOS: Fn Fn / Windows: Win+H)';
  popDictateBtn.addEventListener('click', () => {
    popTextarea.focus();
    transport.postMessage({ type: 'pdf.dictate' });
  });
  popCommentActions.append(popHighlightBtn, popDictateBtn, popCancel, popSubmit);

  const popReplaceSection = document.createElement('div');
  popReplaceSection.className = 'ptx-pdf-popover-section ptx-source-only';
  const popReplaceHead = document.createElement('div');
  popReplaceHead.className = 'ptx-pdf-popover-section-head';
  const popReplaceTitle = document.createElement('strong');
  popReplaceTitle.textContent = 'Suggest deterministic replacement';
  const popModeToggle = document.createElement('button');
  popModeToggle.type = 'button';
  popModeToggle.className = 'ptx-pdf-mode-toggle';
  popModeToggle.style.display = 'none';
  popModeToggle.textContent = 'Raw LaTeX';
  popReplaceHead.append(popReplaceTitle, popModeToggle);
  const popReplaceStatus = document.createElement('div');
  popReplaceStatus.className = 'ptx-pdf-popover-status';
  const popReplaceEditorHost = document.createElement('div');
  popReplaceEditorHost.className = 'ptx-pdf-replace-editor';
  popReplaceEditorHost.style.display = 'none';
  const popReplaceActions = document.createElement('div');
  popReplaceActions.className = 'ptx-pdf-popover-actions';
  const popReplaceBtn = document.createElement('button');
  popReplaceBtn.className = 'primary';
  popReplaceBtn.textContent = 'Propose Replace';
  popReplaceBtn.disabled = true;
  popReplaceActions.appendChild(popReplaceBtn);
  popReplaceSection.append(
    popReplaceHead,
    popReplaceStatus,
    popReplaceEditorHost,
    popReplaceActions,
  );

  // One comment box for comments and to-dos: the To-do switch saves it as a to-do.
  const popTodo = createTodoToggle();
  popTodo.onChange((on) => {
    popSubmit.textContent = on ? 'Add To-do' : 'Comment';
  });
  popover.append(
    popHeader,
    popQuote,
    popTextarea,
    popTodo.element,
    popCommentActions,
    popReplaceSection,
  );

  // PDF context menu (the native webview menu is replaced on pages)
  const contextMenu = document.createElement('div');
  contextMenu.className = 'ptx-pdf-context-menu';
  function addContextMenuItem(label: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      onClick();
    });
    contextMenu.appendChild(btn);
    return btn;
  }
  const ctxAddCommentBtn = document.createElement('button');
  ctxAddCommentBtn.type = 'button';
  ctxAddCommentBtn.textContent = 'Add Comment Here';
  contextMenu.appendChild(ctxAddCommentBtn);
  /** Where the last right-click landed, for Show in Document View / Source (#4). */
  let contextPoint: { page: number; x: number; y: number } | null = null;
  const locateFromMenu = (target: 'doc' | 'source') => {
    const at = contextPoint;
    hideContextMenu();
    if (at) {
      transport.postMessage({
        type: 'pdf.locateSource',
        page: at.page,
        point: { x: at.x, y: at.y },
        target,
      });
    }
  };
  // Source-only controls are hidden in reader mode (PDFs PalimTeX does not build, #11).
  addContextMenuItem('Show in Document View', () => locateFromMenu('doc')).classList.add(
    'ptx-source-only',
  );
  addContextMenuItem('Show in Source', () => locateFromMenu('source')).classList.add(
    'ptx-source-only',
  );
  addContextMenuItem('Find…', () => {
    hideContextMenu();
    transport.postMessage({ type: 'pdf.find' });
  });
  const zoomFromMenu = (scale: (current: number) => number) => {
    const at = pendingContextTarget;
    hideContextMenu();
    zoomTo(scale(currentScale), at ? { clientX: at.clientX, clientY: at.clientY } : undefined);
  };
  addContextMenuItem('Zoom In', () => zoomFromMenu((s) => stepZoom(s, 1)));
  addContextMenuItem('Zoom Out', () => zoomFromMenu((s) => stepZoom(s, -1)));
  addContextMenuItem('Fit Width', () => {
    hideContextMenu();
    zoomToFit('width');
  });
  addContextMenuItem('Fit Page', () => {
    hideContextMenu();
    zoomToFit('page');
  });

  // Add To-do ▸ Verify / Add evidence / Write more / Custom…: the comment box, switch on.
  const ctxTodoTrigger = document.createElement('button');
  ctxTodoTrigger.type = 'button';
  ctxTodoTrigger.className = 'ptx-pdf-ctx-sub-trigger';
  ctxTodoTrigger.textContent = 'Add To-do ▸';
  const ctxTodoSubmenu = document.createElement('div');
  ctxTodoSubmenu.className = 'ptx-pdf-context-submenu';
  const setTodoSubmenu = (open: boolean) => {
    ctxTodoSubmenu.style.display = open ? 'flex' : 'none';
  };
  ctxTodoTrigger.addEventListener('click', (ev) => {
    ev.stopPropagation();
    setTodoSubmenu(ctxTodoSubmenu.style.display !== 'flex');
  });
  ctxTodoTrigger.addEventListener('mouseenter', () => setTodoSubmenu(true));
  for (const [todoType, label] of [
    ['verify', 'Verify'],
    ['evidence', 'Add evidence'],
    ['write', 'Write more'],
    ['custom', 'Custom…'],
  ] as const) {
    const item = document.createElement('button');
    item.type = 'button';
    item.textContent = label;
    item.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const target = pendingContextTarget;
      hideContextMenu();
      if (!target) return;
      showPopover(target.clientX, target.clientY, target.sel);
      popTodo.set(true, todoType);
    });
    ctxTodoSubmenu.appendChild(item);
  }
  contextMenu.insertBefore(ctxTodoSubmenu, ctxAddCommentBtn.nextSibling);
  contextMenu.insertBefore(ctxTodoTrigger, ctxTodoSubmenu);
  /** Make To-do, when the right-click lands on a comment's pin (pre-filled when suggested). */
  const ctxMakeTodoBtn = document.createElement('button');
  ctxMakeTodoBtn.type = 'button';
  ctxMakeTodoBtn.textContent = 'Make To-do';
  contextMenu.insertBefore(ctxMakeTodoBtn, ctxTodoTrigger);
  let contextPin: PdfOverlayPin | null = null;
  ctxMakeTodoBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const pin = contextPin;
    hideContextMenu();
    if (!pin) return;
    transport.postMessage({
      type: 'pdf.makeTodo',
      commentId: pin.id,
      ...(pin.suggestedTodoType ? { todoType: pin.suggestedTodoType } : {}),
    });
  });
  addContextMenuItem('PalimTeX Settings…', () => {
    hideContextMenu();
    transport.postMessage({ type: 'pdf.openSettings' });
  });

  let pendingContextTarget: {
    clientX: number;
    clientY: number;
    sel: Omit<PendingSelectionState, 'requestId' | 'resolved'>;
  } | null = null;

  function hideContextMenu(): void {
    contextMenu.style.display = 'none';
    pendingContextTarget = null;
    contextPin = null;
    setTodoSubmenu(false);
  }

  function openContextMenu(
    clientX: number,
    clientY: number,
    sel: Omit<PendingSelectionState, 'requestId' | 'resolved'>,
  ): void {
    pendingContextTarget = { clientX, clientY, sel };
    const pin = contextPin;
    const suggested = pin?.suggestedTodoType;
    ctxMakeTodoBtn.style.display = pin ? '' : 'none';
    ctxMakeTodoBtn.classList.toggle('suggested', Boolean(suggested));
    ctxMakeTodoBtn.textContent = suggested
      ? `Make To-do (${todoTypeLabel(suggested)})`
      : 'Make To-do';
    setTodoSubmenu(false);
    contextMenu.style.display = 'flex';
    const left = Math.min(window.innerWidth - 170, Math.max(8, clientX));
    const top = Math.min(window.innerHeight - contextMenu.offsetHeight - 8, Math.max(8, clientY));
    contextMenu.style.left = `${left}px`;
    contextMenu.style.top = `${top}px`;
  }

  ctxAddCommentBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const target = pendingContextTarget;
    hideContextMenu();
    if (!target) return;
    showPopover(target.clientX, target.clientY, target.sel);
  });

  window.addEventListener('mousedown', (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target?.closest('.ptx-pdf-context-menu')) {
      hideContextMenu();
    }
  });
  viewport.addEventListener('scroll', hideContextMenu);

  shell.append(toolbar, versionBanner, banner, workspace, popover, contextMenu, historyPanel);

  function setHistoryOpen(open: boolean): void {
    historyPanel.style.display = open ? 'flex' : 'none';
    historyBtn.classList.toggle('active', open);
    if (open) historyPanel.style.top = `${toolbar.offsetHeight + 4}px`;
  }

  function renderHistoryList(): void {
    historyList.replaceChildren();
    if (!versionState) return;
    historyTitle.textContent = `${modeButtons.get(versionState.mode)?.textContent ?? 'PDF'} history`;
    const groups = groupPdfBuildHistory(versionState.builds, new Date());
    if (groups.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ptx-pdf-history-empty';
      empty.textContent =
        'No archived builds for this mode yet. Successful compiles are archived here.';
      historyList.appendChild(empty);
    }
    for (const group of groups) {
      const heading = document.createElement('div');
      heading.className = 'ptx-pdf-history-date';
      heading.textContent = group.label;
      historyList.appendChild(heading);
      for (const row of group.rows) {
        const item = document.createElement('div');
        item.className = 'ptx-pdf-history-row';
        item.classList.toggle('current', row.buildId === versionState.displayedBuildId);
        item.classList.toggle('unavailable', !row.openable);
        if (row.protectionTitle) item.title = row.protectionTitle;
        const time = document.createElement('span');
        time.className = 'ptx-pdf-history-time';
        time.textContent = row.timeLabel;
        const badges = document.createElement('span');
        badges.className = 'ptx-pdf-history-badges';
        for (const label of row.badges) {
          const badge = document.createElement('span');
          badge.className = `ptx-pdf-history-badge badge-${label.toLowerCase()}`;
          badge.textContent = label;
          badges.appendChild(badge);
        }
        const notes = document.createElement('span');
        notes.className = 'ptx-pdf-history-notes';
        notes.textContent = row.annotationLabel ?? '';
        const pinBtn = document.createElement('button');
        pinBtn.textContent = row.pinned ? 'Unpin' : 'Pin';
        pinBtn.title = row.pinned
          ? 'Allow cleanup to remove this build'
          : 'Keep this build when cleaning up';
        pinBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          transport.postMessage({
            type: 'pdf.pinBuild',
            buildId: row.buildId,
            pinned: !row.pinned,
          });
        });
        // Pinning a removed or missing build protects nothing; still allow unpinning it.
        pinBtn.style.visibility = row.openable || row.pinned ? 'visible' : 'hidden';
        item.append(time, badges, notes, pinBtn);
        if (row.openable) {
          item.addEventListener('click', () => {
            setHistoryOpen(false);
            transport.postMessage({ type: 'pdf.openBuild', buildId: row.buildId });
          });
        }
        historyList.appendChild(item);
      }
    }
  }

  function renderVersionState(): void {
    const enabled = versionState?.enabled === true;
    historyBtn.style.display = enabled ? '' : 'none';
    if (!enabled || !versionState) {
      setHistoryOpen(false);
      versionBanner.style.display = 'none';
      return;
    }
    const status =
      versionState.status && versionState.status.buildId === versionState.displayedBuildId
        ? describePdfVersionStatus(versionState.status)
        : { tone: 'none' as const, message: '' };
    versionBanner.className = `ptx-pdf-version-banner tone-${status.tone}`;
    versionBanner.style.display = status.tone === 'none' ? 'none' : 'flex';
    versionBannerText.textContent = status.message;
    versionBannerAction.style.display = status.action ? '' : 'none';
    versionBannerAction.textContent =
      status.action === 'openLatest' ? 'Open Latest PDF' : 'Recompile PDF';
    versionBannerAction.onclick = () => {
      transport.postMessage(
        status.action === 'openLatest' ? { type: 'pdf.openLatest' } : { type: 'pdf.refresh' },
      );
    };
    const latest = versionState.builds.find((build) => build.isLatest);
    historyLatestBtn.disabled =
      versionState.followLatest && (!latest || latest.buildId === versionState.displayedBuildId);
    renderHistoryList();
  }

  historyBtn.addEventListener('click', () => {
    setHistoryOpen(historyPanel.style.display !== 'flex');
  });
  historyClose.addEventListener('click', () => setHistoryOpen(false));
  historyLatestBtn.addEventListener('click', () => {
    setHistoryOpen(false);
    transport.postMessage({ type: 'pdf.openLatest' });
  });
  historyFolderBtn.addEventListener('click', () => {
    transport.postMessage({ type: 'pdf.openArchiveFolder' });
  });
  historyCleanupBtn.addEventListener('click', () => {
    transport.postMessage({ type: 'pdf.cleanupArchive' });
  });
  mountEl.innerHTML = '';
  mountEl.appendChild(shell);

  function submitDeterministicReplace(): void {
    const res = pendingSelection?.resolved;
    if (
      !pendingSelection ||
      !res ||
      !res.relPath ||
      res.from === undefined ||
      res.to === undefined ||
      res.rawLatex === undefined
    ) {
      return;
    }
    const { latex, changed } = replaceEditor.getValue();
    const diff = computeMinimalSnippetDiff(res.from, res.rawLatex, latex);
    if (!changed || !diff) return;
    transport.postMessage({
      type: 'pdf.proposeReplace',
      selectionToken: res.selectionToken!,
      relPath: res.relPath,
      from: diff.from,
      to: diff.to,
      expectedOriginal: diff.expectedOriginal,
      buildId: res.buildId,
      sourceSnapshotId: res.sourceSnapshotId,
      replacement: diff.replacement,
      explanation: `Replace "${pendingSelection.selectedText ?? res.rawLatex.slice(0, 40)}" from PDF View`,
    });
    hidePopover();
  }

  const replaceEditor = createDocSnippetEditor(popReplaceEditorHost, {
    onChange: (_latex, changed) => {
      popReplaceBtn.disabled = !changed;
    },
    onSubmit: () => {
      if (!popReplaceBtn.disabled) {
        submitDeterministicReplace();
      }
    },
  });

  popModeToggle.addEventListener('click', () => {
    const { mode, canUseDoc } = replaceEditor.toggleMode();
    if (!canUseDoc) {
      popModeToggle.style.display = 'none';
      return;
    }
    popModeToggle.style.display = 'inline-block';
    popModeToggle.textContent = mode === 'doc' ? 'Raw LaTeX' : 'Doc View';
    replaceEditor.focus();
  });

  function syncToolbarState(): void {
    for (const [m, btn] of modeButtons.entries()) {
      btn.classList.toggle('active', m === currentMode);
    }
    textToolBtn.classList.toggle('active', currentTool === 'text');
    regionToolBtn.className = currentTool === 'region' ? 'active' : '';
    viewport.classList.toggle('tool-region', currentTool === 'region');
    zoomResetBtn.textContent = `${Math.round(currentScale * 100)}%`;
  }

  textToolBtn.addEventListener('click', () => {
    currentTool = 'text';
    syncToolbarState();
  });
  regionToolBtn.addEventListener('click', () => {
    currentTool = 'region';
    syncToolbarState();
  });

  function syncPopoverReplaceUI(): void {
    const resolved = pendingSelection?.resolved;
    if (!pendingSelection) {
      replaceEditor.clear();
      popReplaceStatus.textContent = '';
      popReplaceEditorHost.style.display = 'none';
      popModeToggle.style.display = 'none';
      popReplaceBtn.disabled = true;
      return;
    }
    if (!resolved) {
      replaceEditor.clear();
      popReplaceStatus.textContent = 'Resolving LaTeX source via SyncTeX...';
      popReplaceEditorHost.style.display = 'none';
      popModeToggle.style.display = 'none';
      popReplaceBtn.disabled = true;
      return;
    }

    const canReplace =
      resolved.status !== 'ambiguous' &&
      resolved.status !== 'pdf_only' &&
      Boolean(resolved.relPath) &&
      resolved.from !== undefined &&
      resolved.to !== undefined &&
      resolved.rawLatex !== undefined &&
      resolved.confidence >= 0.8 &&
      Boolean(resolved.buildId) &&
      Boolean(resolved.sourceSnapshotId) &&
      Boolean(resolved.selectionToken);

    if (canReplace && resolved.rawLatex !== undefined && resolved.relPath) {
      const pct = Math.round(resolved.confidence * 100);
      popReplaceStatus.textContent = `Anchored in ${resolved.relPath} (${pct}%)`;
      popReplaceEditorHost.style.display = 'block';
      const { mode, canUseDoc } = replaceEditor.load(resolved.rawLatex, resolved.relPath);
      if (canUseDoc) {
        popModeToggle.style.display = 'inline-block';
        popModeToggle.textContent = mode === 'doc' ? 'Raw LaTeX' : 'Doc View';
      } else {
        popModeToggle.style.display = 'none';
      }
      popReplaceBtn.disabled = true;
    } else if (resolved.status === 'ambiguous') {
      replaceEditor.clear();
      popReplaceStatus.textContent = `Ambiguous (${resolved.candidateCount ?? 2}+ matches) — refine selection or use Comment.`;
      popReplaceEditorHost.style.display = 'none';
      popModeToggle.style.display = 'none';
      popReplaceBtn.disabled = true;
    } else {
      replaceEditor.clear();
      popReplaceStatus.textContent =
        'PDF-only (no unique LaTeX match) — use Comment / Ask Agent above.';
      popReplaceEditorHost.style.display = 'none';
      popModeToggle.style.display = 'none';
      popReplaceBtn.disabled = true;
    }
  }

  function requestResolveForPending(): void {
    if (!pendingSelection) return;
    const reqId = `sel-${++reqCounter}`;
    pendingSelection.requestId = reqId;
    pendingSelection.resolved = undefined;
    syncPopoverReplaceUI();
    transport.postMessage({
      type: 'pdf.resolveSelection',
      requestId: reqId,
      page: pendingSelection.page,
      rects: pendingSelection.rects,
      ...(pendingSelection.selectedText ? { selectedText: pendingSelection.selectedText } : {}),
      isRegionSelection: pendingSelection.isRegionSelection,
    });
  }

  function hidePopover(): void {
    popover.style.display = 'none';
    popTextarea.value = '';
    popTodo.set(false);
    replaceEditor.clear();
    popReplaceEditorHost.style.display = 'none';
    popModeToggle.style.display = 'none';
    popReplaceBtn.disabled = true;
    pendingSelection = null;
    renderPageOverlays();
  }

  /** Open the comment popover for a drawn box, keeping its text or the text around it. */
  function showRegionPopover(ev: MouseEvent, ptBox: PdfRect, page: number): void {
    const pageState = renderedPages.get(page);
    if (!pageState) return;
    const extracted = extractSelectedPdfRegion(pageState.textItems, pageState.pageWidthPt, [ptBox]);
    const nearbyText = extracted.text
      ? ''
      : findNearbyPdfText(pageState.textItems, pageState.pageWidthPt, ptBox);
    showPopover(ev.clientX, ev.clientY, {
      page,
      rects: [ptBox],
      ...(extracted.text ? { selectedText: extracted.text } : {}),
      ...(nearbyText ? { nearbyText } : {}),
      isRegionSelection: true,
    });
  }

  function showPopover(
    clientX: number,
    clientY: number,
    sel: Omit<PendingSelectionState, 'requestId' | 'resolved'>,
  ): void {
    hideContextMenu();
    if (!sel.isPointSelection) lastSelection = { ...sel };
    pendingSelection = {
      ...sel,
      requestId: '',
    };
    popHeader.textContent = sel.isPointSelection
      ? `Point Comment (p.${sel.page})`
      : sel.isRegionSelection
        ? `Region Selection (p.${sel.page})`
        : `Text Selection (p.${sel.page})`;
    popQuote.textContent = sel.selectedText
      ? `"${sel.selectedText}"`
      : sel.isPointSelection && sel.point
        ? `Pinned location (${Math.round(sel.point.x)}, ${Math.round(sel.point.y)} pt)`
        : `Region box (${Math.round(sel.rects[0]?.w ?? 0)}×${Math.round(sel.rects[0]?.h ?? 0)} pt)`;
    popHighlightBtn.style.display =
      !sel.isRegionSelection && !sel.isPointSelection ? 'inline-block' : 'none';
    popReplaceSection.style.display = sel.isPointSelection ? 'none' : 'flex';
    const left = Math.min(window.innerWidth - 376, Math.max(12, clientX + 10));
    const top = Math.min(window.innerHeight - 360, Math.max(12, clientY + 12));
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
    popover.style.display = 'flex';
    renderPageOverlays(sel.page);
    if (!sel.isPointSelection) {
      requestResolveForPending();
    }
    popTextarea.focus();
  }

  popHighlightBtn.addEventListener('click', () => {
    if (
      !pendingSelection ||
      pendingSelection.isRegionSelection ||
      pendingSelection.isPointSelection
    ) {
      return;
    }
    transport.postMessage({
      type: 'pdf.createHighlight',
      page: pendingSelection.page,
      rects: pendingSelection.rects,
      ...(pendingSelection.selectedText ? { selectedText: pendingSelection.selectedText } : {}),
    });
    hidePopover();
  });

  popCancel.addEventListener('click', hidePopover);
  popSubmit.addEventListener('click', () => {
    if (!pendingSelection) return;
    const body = popTextarea.value.trim();
    const todo = popTodo.value();
    if (popTodo.missingWords() || (!body && !todo?.type)) return;
    transport.postMessage({
      type: 'pdf.createComment',
      page: pendingSelection.page,
      rects: pendingSelection.rects,
      ...(pendingSelection.selectedText ? { selectedText: pendingSelection.selectedText } : {}),
      isRegionSelection: pendingSelection.isRegionSelection,
      ...(pendingSelection.isPointSelection ? { isPointSelection: true } : {}),
      ...(pendingSelection.point ? { point: pendingSelection.point } : {}),
      ...(pendingSelection.nearbyText ? { nearbyText: pendingSelection.nearbyText } : {}),
      body,
      ...(todo ? { todo } : {}),
    });
    hidePopover();
  });

  popReplaceBtn.addEventListener('click', submitDeterministicReplace);

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (historyPanel.style.display === 'flex') {
        setHistoryOpen(false);
      } else if (pendingContextTarget) {
        hideContextMenu();
      } else if (pendingSelection) {
        hidePopover();
      }
    }
  });

  function createHandleElement(
    side: 'start' | 'end',
    rectPx: PdfRect,
    onPointerDown: (ev: PointerEvent) => void,
  ): HTMLElement {
    const h = document.createElement('div');
    h.className = `ptx-pdf-handle ptx-pdf-handle-${side}`;
    const leftPx = side === 'start' ? rectPx.x - 1 : rectPx.x + Math.max(8, rectPx.w) - 1;
    h.style.left = `${leftPx}px`;
    h.style.top = `${rectPx.y}px`;
    h.style.height = `${Math.max(12, rectPx.h)}px`;
    h.title = side === 'start' ? 'Drag to adjust selection start' : 'Drag to adjust selection end';
    h.addEventListener('pointerdown', onPointerDown);
    return h;
  }

  function renderPageOverlays(pageNum?: number): void {
    const grouped = groupOverlaysByPage(currentOverlays);
    const pages =
      pageNum !== undefined
        ? [renderedPages.get(pageNum)].filter(Boolean)
        : [...renderedPages.values()];
    for (const pState of pages) {
      if (!pState) continue;
      pState.overlayEl.innerHTML = '';

      // 1. Saved comment & revision pins
      const pins = grouped.get(pState.pageNumber) ?? [];
      for (const pin of pins) {
        const isBeingDragged =
          draggingHandle?.target === 'comment' &&
          draggingHandle.commentId === pin.id &&
          draggingHandle.page === pState.pageNumber;
        const rects = isBeingDragged
          ? draggingHandle!.previewRects
          : pin.rects.length > 0
            ? preciseRects(pin, pState)
            : [{ x: 36, y: 36, w: 28, h: 14 }];
        const pxRects = rects.map((r) => pdfPtRectToViewportPx(r, pState.scale));

        if (pin.isPoint && pin.point) {
          const ptPx = pdfPtPointToViewportPx(pin.point, pState.scale);
          const dot = document.createElement('div');
          dot.className = `ptx-pdf-point-pin${activeFocusId === pin.id ? ' pulse' : ''}${todoPinClass(pin)}`;
          dot.style.left = `${ptPx.x}px`;
          dot.style.top = `${ptPx.y}px`;
          dot.title = `${pin.id}: ${pin.label}`;
          const tag = document.createElement('span');
          tag.className = 'ptx-pdf-pin-tag';
          tag.textContent = pinTagText(pin);
          dot.appendChild(tag);
          dot.dataset.pinId = pin.id;
          dot.addEventListener('click', (ev) => {
            ev.stopPropagation();
            activeFocusId = pin.id;
            renderPageOverlays();
            renderCardsRail();
            revealActiveCard();
          });
          dot.addEventListener('dblclick', (ev) => {
            if (pin.kind !== 'comment') return;
            ev.stopPropagation();
            startEditingComment(pin.id);
          });
          pState.overlayEl.appendChild(dot);
          continue;
        }

        pxRects.forEach((px, idx) => {
          const box = document.createElement('div');
          box.className = `ptx-pdf-pin-box ${pin.kind} ${pin.anchorStatus ?? ''}${todoPinClass(pin)}`;
          if (activeFocusId === pin.id) {
            box.classList.add('pulse');
          }
          box.style.left = `${px.x}px`;
          box.style.top = `${px.y}px`;
          box.style.width = `${Math.max(8, px.w)}px`;
          box.style.height = `${Math.max(8, px.h)}px`;
          box.title =
            pin.kind === 'highlight' ? `${pin.id}: Reading highlight` : `${pin.id}: ${pin.label}`;
          if (idx === 0 && pin.kind !== 'highlight') {
            const tag = document.createElement('span');
            tag.className = 'ptx-pdf-pin-tag';
            tag.textContent = pinTagText(pin);
            box.appendChild(tag);
          }
          box.dataset.pinId = pin.id;
          box.addEventListener('dblclick', (ev) => {
            if (pin.kind !== 'comment') return;
            ev.stopPropagation();
            startEditingComment(pin.id);
          });
          box.addEventListener('click', (ev) => {
            ev.stopPropagation();
            activeFocusId = pin.id;
            if ((ev.metaKey || ev.ctrlKey) && pin.relPath) {
              transport.postMessage({
                type: 'pdf.revealInDoc',
                relPath: pin.relPath,
                from: pin.from,
                to: pin.to,
                ...(pin.kind === 'comment' || pin.kind === 'highlight'
                  ? { commentId: pin.id }
                  : { revisionId: pin.id }),
              });
              return;
            }
            renderPageOverlays();
            renderCardsRail();
            revealActiveCard();
          });
          pState.overlayEl.appendChild(box);
        });

        // Draggable start & end handles on active comment
        if (pin.kind === 'comment' && activeFocusId === pin.id && pxRects.length > 0) {
          const firstPt = rects[0]!;
          const lastPt = rects[rects.length - 1]!;
          const isRegion = Boolean(pin.anchorStatus === 'pdf_only' && rects.length === 1);
          const startHandle = createHandleElement('start', pxRects[0]!, (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            draggingHandle = {
              target: 'comment',
              commentId: pin.id,
              page: pState.pageNumber,
              side: 'start',
              isRegionSelection: isRegion,
              fixedEdgePt: { x: lastPt.x + lastPt.w, y: lastPt.y + lastPt.h / 2 },
              origRect: firstPt,
              previewRects: [...rects],
            };
          });
          const endHandle = createHandleElement('end', pxRects[pxRects.length - 1]!, (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            draggingHandle = {
              target: 'comment',
              commentId: pin.id,
              page: pState.pageNumber,
              side: 'end',
              isRegionSelection: isRegion,
              fixedEdgePt: { x: firstPt.x, y: firstPt.y + firstPt.h / 2 },
              origRect: firstPt,
              previewRects: [...rects],
            };
          });
          pState.overlayEl.append(startHandle, endHandle);
        }
      }

      // 2. Persistent draft selection highlight + start/end handles while typing (text, region, or point)
      if (pendingSelection && pendingSelection.page === pState.pageNumber) {
        if (pendingSelection.isPointSelection && pendingSelection.point) {
          const ptPx = pdfPtPointToViewportPx(pendingSelection.point, pState.scale);
          const dot = document.createElement('div');
          dot.className = 'ptx-pdf-point-pin draft';
          dot.style.left = `${ptPx.x}px`;
          dot.style.top = `${ptPx.y}px`;
          pState.overlayEl.appendChild(dot);
          continue;
        }
        const draftRects = pendingSelection.rects;
        const pxRects = draftRects.map((r) => pdfPtRectToViewportPx(r, pState.scale));
        for (const px of pxRects) {
          const hl = document.createElement('div');
          hl.className = `ptx-pdf-draft-highlight${pendingSelection.isRegionSelection ? ' region' : ''}`;
          hl.style.left = `${px.x}px`;
          hl.style.top = `${px.y}px`;
          hl.style.width = `${Math.max(8, px.w)}px`;
          hl.style.height = `${Math.max(8, px.h)}px`;
          pState.overlayEl.appendChild(hl);
        }
        if (pxRects.length > 0) {
          const firstPt = draftRects[0]!;
          const lastPt = draftRects[draftRects.length - 1]!;
          const isRegion = pendingSelection.isRegionSelection;
          const startHandle = createHandleElement('start', pxRects[0]!, (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            draggingHandle = {
              target: 'draft',
              page: pState.pageNumber,
              side: 'start',
              isRegionSelection: isRegion,
              fixedEdgePt: { x: lastPt.x + lastPt.w, y: lastPt.y + lastPt.h / 2 },
              origRect: firstPt,
              previewRects: [...draftRects],
              previewText: pendingSelection?.selectedText,
            };
          });
          const endHandle = createHandleElement('end', pxRects[pxRects.length - 1]!, (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            draggingHandle = {
              target: 'draft',
              page: pState.pageNumber,
              side: 'end',
              isRegionSelection: isRegion,
              fixedEdgePt: { x: firstPt.x, y: firstPt.y + firstPt.h / 2 },
              origRect: firstPt,
              previewRects: [...draftRects],
              previewText: pendingSelection?.selectedText,
            };
          });
          pState.overlayEl.append(startHandle, endHandle);
        }
      }
    }
  }

  window.addEventListener('pointermove', (ev) => {
    if (!draggingHandle) return;
    const pState = renderedPages.get(draggingHandle.page);
    if (!pState) return;
    const wrapRect = pState.wrapEl.getBoundingClientRect();
    const pointerPt = {
      x: Math.max(0, Math.min(pState.pageWidthPt, (ev.clientX - wrapRect.left) / pState.scale)),
      y: Math.max(0, Math.min(pState.pageHeightPt, (ev.clientY - wrapRect.top) / pState.scale)),
    };

    if (draggingHandle.isRegionSelection && draggingHandle.origRect) {
      const nextBox = resizeRegionRectFromHandle(
        draggingHandle.origRect,
        draggingHandle.side,
        pointerPt,
        pState.pageWidthPt,
        pState.pageHeightPt,
      );
      if (nextBox) {
        const extracted = extractSelectedPdfRegion(pState.textItems, pState.pageWidthPt, [nextBox]);
        draggingHandle.previewRects = [nextBox];
        draggingHandle.previewText = extracted.text || undefined;
      }
    } else {
      const ranged = computePdfTextRangeFromPoints(
        pState.textItems,
        pState.pageWidthPt,
        draggingHandle.side === 'start' ? pointerPt : draggingHandle.fixedEdgePt,
        draggingHandle.side === 'start' ? draggingHandle.fixedEdgePt : pointerPt,
      );
      if (ranged.rects.length > 0) {
        draggingHandle.previewRects = ranged.rects;
        draggingHandle.previewText = ranged.text || undefined;
      }
    }

    if (draggingHandle.target === 'draft' && pendingSelection) {
      pendingSelection.rects = draggingHandle.previewRects;
      pendingSelection.selectedText = draggingHandle.previewText;
      popQuote.textContent = pendingSelection.selectedText
        ? `"${pendingSelection.selectedText}"`
        : `Region box (${Math.round(pendingSelection.rects[0]?.w ?? 0)}×${Math.round(pendingSelection.rects[0]?.h ?? 0)} pt)`;
    }
    renderPageOverlays(draggingHandle.page);
  });

  window.addEventListener('pointerup', () => {
    if (!draggingHandle) return;
    const finished = draggingHandle;
    draggingHandle = null;

    if (finished.target === 'draft' && pendingSelection) {
      pendingSelection.rects = finished.previewRects;
      pendingSelection.selectedText = finished.previewText;
      renderPageOverlays(finished.page);
      requestResolveForPending();
    } else if (finished.target === 'comment' && finished.commentId) {
      transport.postMessage({
        type: 'pdf.reanchorComment',
        commentId: finished.commentId,
        page: finished.page,
        rects: finished.previewRects,
        ...(finished.previewText ? { selectedText: finished.previewText } : {}),
        isRegionSelection: finished.isRegionSelection,
      });
    }
  });

  /** Clipped rects per pin, keyed by its line boxes and quote (cleared when a PDF loads). */
  const preciseRectCache = new Map<string, PdfRect[]>();
  /**
   * Line boxes from SyncTeX clipped to the pin's quoted words (#6), so a comment on part of a
   * sentence does not cover the whole paragraph. Exact PDF selections are drawn as stored.
   */
  function preciseRects(pin: PdfOverlayPin, pState: RenderedPageState): PdfRect[] {
    if (!pin.approximate || !pin.quote) return pin.rects;
    const key = `${pin.page}|${pin.quote}|${JSON.stringify(pin.rects)}`;
    let rects = preciseRectCache.get(key);
    if (!rects) {
      rects =
        narrowRectsToQuote(pState.textItems, pState.pageWidthPt, pin.rects, pin.quote) ?? pin.rects;
      preciseRectCache.set(key, rects);
    }
    return rects;
  }

  function scrollToPagePin(page: number, id?: string): void {
    if (id) focusCard(id);
    else renderPageOverlays();
    const pState = renderedPages.get(page);
    if (!pState) return;
    const pinEl = id
      ? pState.overlayEl.querySelector<HTMLElement>(`[data-pin-id="${CSS.escape(id)}"]`)
      : null;
    (pinEl ?? pState.wrapEl).scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (pinEl) {
      pinEl.classList.add('pulse');
      setTimeout(() => pinEl.classList.remove('pulse'), 1500);
    }
  }

  /** Mark a card active in place (no rail rebuild, so a double-click still lands). */
  function focusCard(id: string): void {
    activeFocusId = id;
    for (const el of rail.querySelectorAll<HTMLElement>('.ptx-pdf-card[data-card-id]')) {
      el.classList.toggle('active', el.dataset.cardId === id);
    }
    renderPageOverlays();
  }

  /** Bring the active card into view and flash it (after clicking its highlight). */
  function revealActiveCard(): void {
    const el = rail.querySelector<HTMLElement>('.ptx-pdf-card.active');
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    el.classList.add('ptx-pdf-card-flash');
    setTimeout(() => el.classList.remove('ptx-pdf-card-flash'), 1200);
  }

  /** Card click: show the item on the page; buttons and text boxes keep their own behaviour. */
  function wireCardNavigation(card: HTMLElement, id: string, page?: number): void {
    card.dataset.cardId = id;
    card.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('button, textarea, input, a')) return;
      if (page) scrollToPagePin(page, id);
      else focusCard(id);
    });
  }

  function startEditingComment(id: string): void {
    editingCommentId = id;
    replyingCommentId = null;
    focusDraftKey = `edit:${id}`;
    activeFocusId = id;
    renderPageOverlays();
    renderCardsRail();
    revealActiveCard();
  }

  /** Inline editor for editing or replying to a comment in the cards rail. */
  function buildInlineEditor(opts: {
    draftKey: string;
    initial: string;
    submitLabel: string;
    placeholder: string;
    onSubmit: (text: string) => void;
    onCancel: () => void;
  }): HTMLElement {
    const box = document.createElement('div');
    box.className = 'ptx-pdf-inline-editor';
    const textarea = document.createElement('textarea');
    textarea.placeholder = opts.placeholder;
    textarea.value = commentDrafts.get(opts.draftKey) ?? opts.initial;
    textarea.addEventListener('input', () => commentDrafts.set(opts.draftKey, textarea.value));
    const submit = () => {
      const text = textarea.value.trim();
      if (!text) return;
      commentDrafts.delete(opts.draftKey);
      opts.onSubmit(text);
    };
    const cancel = () => {
      commentDrafts.delete(opts.draftKey);
      opts.onCancel();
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
    actions.className = 'ptx-pdf-card-actions';
    const submitBtn = document.createElement('button');
    submitBtn.className = 'primary';
    submitBtn.textContent = opts.submitLabel;
    submitBtn.addEventListener('click', submit);
    const dictateBtn = document.createElement('button');
    dictateBtn.textContent = '🎙 Dictate';
    dictateBtn.title = 'Start OS dictation';
    dictateBtn.addEventListener('click', () => {
      textarea.focus();
      transport.postMessage({ type: 'pdf.dictate' });
    });
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', cancel);
    actions.append(submitBtn, dictateBtn, cancelBtn);
    box.append(textarea, actions);
    if (focusDraftKey === opts.draftKey) {
      focusDraftKey = null;
      requestAnimationFrame(() => {
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      });
    }
    return box;
  }

  /** Section header with optional one-click actions over everything listed below it. */
  function railHeader(
    label: string,
    actions: Array<{ label: string; title: string; run: () => void }>,
  ): HTMLElement {
    const head = document.createElement('div');
    head.className = 'ptx-pdf-rail-head';
    const title = document.createElement('h3');
    title.textContent = label;
    head.appendChild(title);
    if (actions.length > 0) {
      const group = document.createElement('div');
      group.className = 'ptx-pdf-rail-head-actions';
      for (const action of actions) {
        const btn = document.createElement('button');
        btn.textContent = action.label;
        btn.title = action.title;
        btn.addEventListener('click', action.run);
        group.appendChild(btn);
      }
      head.appendChild(group);
    }
    return head;
  }

  function renderCardsRail(): void {
    rail.innerHTML = '';

    if (currentConflicts.length > 0) {
      const warn = document.createElement('div');
      warn.className = 'ptx-pdf-card';
      warn.style.borderColor = 'var(--palimtex-warn-border)';
      warn.textContent = `${currentConflicts.length} active conflict(s) detected — check Document View / Sidebar.`;
      rail.appendChild(warn);
    }

    const revCards = buildPdfRevisionCards(currentRevisions, currentBatches, currentOverlays);
    const revisionIds = revCards.map((rev) => rev.revisionId);
    rail.appendChild(
      railHeader(
        `Pending Revisions (${revCards.length})`,
        revCards.length === 0
          ? []
          : [
              {
                label: 'Accept all',
                title: 'Accept every pending suggestion listed here (asks first)',
                run: () =>
                  transport.postMessage({
                    type: 'pdf.bulk',
                    action: 'acceptSuggestions',
                    ids: revisionIds,
                  }),
              },
              {
                label: 'Reject all',
                title: 'Reject every pending suggestion listed here (asks first)',
                run: () =>
                  transport.postMessage({
                    type: 'pdf.bulk',
                    action: 'rejectSuggestions',
                    ids: revisionIds,
                  }),
              },
            ],
      ),
    );

    if (revCards.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ptx-pdf-empty';
      empty.textContent = 'No pending revisions.';
      rail.appendChild(empty);
    } else {
      for (const rev of revCards) {
        const card = document.createElement('div');
        card.className = `ptx-pdf-card${activeFocusId === rev.revisionId ? ' active' : ''}`;

        const head = document.createElement('div');
        head.className = 'ptx-pdf-card-head';
        const title = document.createElement('strong');
        title.textContent = `${rev.revisionId} · ${rev.batchId}`;
        const badge = document.createElement('span');
        badge.className = 'ptx-pdf-badge';
        badge.textContent = rev.status;
        head.append(title, badge);

        const meta = document.createElement('div');
        meta.className = 'ptx-pdf-card-meta';
        meta.textContent = [rev.batchName, rev.relPath, rev.page ? `p.${rev.page}` : undefined]
          .filter(Boolean)
          .join(' · ');

        const body = document.createElement('div');
        body.className = 'ptx-pdf-card-body';
        body.textContent = rev.explanation || rev.previewText || 'Pending edit';

        const actions = document.createElement('div');
        actions.className = 'ptx-pdf-card-actions';
        const accBtn = document.createElement('button');
        accBtn.className = 'primary';
        accBtn.textContent = 'Accept';
        accBtn.addEventListener('click', () => {
          transport.postMessage({ type: 'pdf.revisionAccept', revisionIds: [rev.revisionId] });
        });
        const rejBtn = document.createElement('button');
        rejBtn.textContent = 'Reject';
        rejBtn.addEventListener('click', () => {
          transport.postMessage({ type: 'pdf.revisionReject', revisionId: rev.revisionId });
        });
        actions.append(accBtn, rejBtn);

        if (rev.page) {
          const locateBtn = document.createElement('button');
          locateBtn.textContent = 'Locate';
          locateBtn.addEventListener('click', () => scrollToPagePin(rev.page!, rev.revisionId));
          actions.appendChild(locateBtn);
        }
        if (rev.relPath) {
          const docBtn = document.createElement('button');
          docBtn.textContent = 'Doc View';
          docBtn.addEventListener('click', () => {
            transport.postMessage({
              type: 'pdf.revealInDoc',
              relPath: rev.relPath!,
              from: rev.from,
              to: rev.to,
              revisionId: rev.revisionId,
            });
          });
          const srcBtn = document.createElement('button');
          srcBtn.textContent = 'Source';
          srcBtn.addEventListener('click', () => {
            transport.postMessage({
              type: 'pdf.jumpToSource',
              relPath: rev.relPath!,
              offset: rev.from,
            });
          });
          actions.append(docBtn, srcBtn);
        }

        wireCardNavigation(card, rev.revisionId, rev.page);
        card.append(head, meta, body, actions);
        rail.appendChild(card);
      }
    }

    const cmtCards = buildPdfCommentCards(currentComments, currentOverlays);
    const commentIds = cmtCards.map((cmt) => cmt.commentId);
    rail.appendChild(
      railHeader(
        `Comments (${cmtCards.length})`,
        cmtCards.length === 0
          ? []
          : [
              {
                label: 'Resolve all',
                title: 'Resolve every open comment listed here',
                run: () =>
                  transport.postMessage({
                    type: 'pdf.bulk',
                    action: 'resolveComments',
                    ids: commentIds,
                  }),
              },
              {
                label: 'Delete all',
                title: 'Delete every comment listed here (asks first)',
                run: () =>
                  transport.postMessage({
                    type: 'pdf.bulk',
                    action: 'deleteComments',
                    ids: commentIds,
                  }),
              },
            ],
      ),
    );

    if (cmtCards.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ptx-pdf-empty';
      empty.textContent = 'Select text or Shift+drag a region box on the PDF to comment.';
      rail.appendChild(empty);
    } else {
      for (const cmt of cmtCards) {
        const card = document.createElement('div');
        card.className = `ptx-pdf-card${activeFocusId === cmt.commentId ? ' active' : ''}`;

        const head = document.createElement('div');
        head.className = 'ptx-pdf-card-head';
        const title = document.createElement('strong');
        title.textContent = `${cmt.commentId} · ${cmt.author} (${cmt.status})`;
        const badge = document.createElement('span');
        badge.className = `ptx-pdf-badge ${cmt.anchorStatus}`;
        badge.textContent = formatAnchorBadge(cmt.anchorStatus, cmt.confidence, cmt.candidateCount);
        if (cmt.anchorStatus === 'valid' || cmt.anchorStatus === 'rebased') {
          const pct = Math.round((cmt.confidence ?? 1) * 100);
          badge.title = `SyncTeX + normalized text alignment confidence (${pct}%). Values between 85%–99% happen when inline macros (e.g. \\method{}), \\cite{}/\\ref{}, or line-wrap hyphens differ slightly between PDF text and raw LaTeX.`;
        } else if (cmt.anchorStatus === 'ambiguous') {
          badge.title = 'Multiple matching passages exist; refine selection or review manually.';
        } else if (cmt.anchorStatus === 'pdf_only') {
          badge.title = 'Anchored to PDF page coordinates only (no unique LaTeX source match).';
        }
        head.append(title, badge);

        const body = document.createElement('div');
        body.className = 'ptx-pdf-card-body';
        body.textContent = cmt.body;

        const meta = document.createElement('div');
        meta.className = 'ptx-pdf-card-meta';
        meta.textContent = [
          cmt.page ? `p.${cmt.page}` : undefined,
          cmt.relPath,
          cmt.externalSource,
          cmt.replyCount > 0
            ? `${cmt.replyCount} repl${cmt.replyCount === 1 ? 'y' : 'ies'}`
            : undefined,
        ]
          .filter(Boolean)
          .join(' · ');

        const actions = document.createElement('div');
        actions.className = 'ptx-pdf-card-actions';
        if (cmt.page) {
          const locBtn = document.createElement('button');
          locBtn.textContent = 'Locate';
          locBtn.addEventListener('click', () => scrollToPagePin(cmt.page!, cmt.commentId));
          actions.appendChild(locBtn);
        }
        if (cmt.relPath) {
          const docBtn = document.createElement('button');
          docBtn.textContent = 'Doc View';
          docBtn.addEventListener('click', () => {
            transport.postMessage({
              type: 'pdf.revealInDoc',
              relPath: cmt.relPath!,
              from: cmt.from,
              to: cmt.to,
              commentId: cmt.commentId,
            });
          });
          const srcBtn = document.createElement('button');
          srcBtn.textContent = 'Source';
          srcBtn.addEventListener('click', () => {
            transport.postMessage({
              type: 'pdf.jumpToSource',
              relPath: cmt.relPath!,
              offset: cmt.from,
            });
          });
          actions.append(docBtn, srcBtn);
        }
        if (!cmt.canReopen) {
          const resBtn = document.createElement('button');
          resBtn.textContent = 'Resolve';
          resBtn.addEventListener('click', () => {
            transport.postMessage({ type: 'pdf.commentResolve', commentId: cmt.commentId });
          });
          actions.appendChild(resBtn);
        } else {
          const reoBtn = document.createElement('button');
          reoBtn.textContent = 'Reopen';
          reoBtn.addEventListener('click', () => {
            transport.postMessage({ type: 'pdf.commentReopen', commentId: cmt.commentId });
          });
          actions.appendChild(reoBtn);
        }
        const delBtn = document.createElement('button');
        delBtn.className = 'ptx-trash-btn';
        delBtn.title = 'Delete comment';
        delBtn.setAttribute('aria-label', 'Delete comment');
        delBtn.appendChild(createTrashSvg());
        delBtn.addEventListener('click', () => {
          transport.postMessage({ type: 'pdf.commentDelete', commentId: cmt.commentId });
        });
        actions.appendChild(delBtn);

        const replyBtn = document.createElement('button');
        replyBtn.textContent = 'Reply';
        replyBtn.addEventListener('click', () => {
          replyingCommentId = cmt.commentId;
          editingCommentId = null;
          focusDraftKey = `reply:${cmt.commentId}`;
          renderCardsRail();
        });
        actions.insertBefore(replyBtn, actions.firstChild);
        if (editingCommentId === cmt.commentId) {
          body.replaceChildren(
            buildInlineEditor({
              draftKey: `edit:${cmt.commentId}`,
              initial: cmt.body,
              submitLabel: 'Save',
              placeholder: 'Edit comment…',
              onSubmit: (text) => {
                editingCommentId = null;
                transport.postMessage({
                  type: 'pdf.commentEdit',
                  commentId: cmt.commentId,
                  body: text,
                });
              },
              onCancel: () => {
                editingCommentId = null;
                renderCardsRail();
              },
            }),
          );
        }
        card.title = 'Click to show it on the page · Double-click to edit';
        wireCardNavigation(card, cmt.commentId, cmt.page);
        card.addEventListener('dblclick', (ev) => {
          if ((ev.target as HTMLElement).closest('button, textarea, input, a')) return;
          startEditingComment(cmt.commentId);
        });
        card.append(head, meta, body, actions);
        if (replyingCommentId === cmt.commentId) {
          card.appendChild(
            buildInlineEditor({
              draftKey: `reply:${cmt.commentId}`,
              initial: '',
              submitLabel: 'Send',
              placeholder: 'Reply…',
              onSubmit: (text) => {
                replyingCommentId = null;
                transport.postMessage({
                  type: 'pdf.commentReply',
                  commentId: cmt.commentId,
                  body: text,
                });
              },
              onCancel: () => {
                replyingCommentId = null;
                renderCardsRail();
              },
            }),
          );
        }
        rail.appendChild(card);
      }
    }

    renderOtherPdfCards();

    const highlightCards = buildPdfHighlightCards(currentComments, currentOverlays);
    if (highlightCards.length > 0) {
      const hlHeader = document.createElement('h3');
      hlHeader.textContent = `Highlights (${highlightCards.length})`;
      rail.appendChild(hlHeader);

      for (const hl of highlightCards) {
        const card = document.createElement('div');
        card.className = `ptx-pdf-card${activeFocusId === hl.commentId ? ' active' : ''}`;

        const head = document.createElement('div');
        head.className = 'ptx-pdf-card-head';
        const title = document.createElement('strong');
        title.textContent = hl.page ? `${hl.commentId} · p.${hl.page}` : hl.commentId;
        const badge = document.createElement('span');
        badge.className = 'ptx-pdf-badge';
        badge.textContent = 'Highlight';
        head.append(title, badge);

        const body = document.createElement('div');
        body.className = 'ptx-pdf-card-body';
        body.textContent = hl.quotedText ? `"${hl.quotedText}"` : 'PDF highlight';

        const actions = document.createElement('div');
        actions.className = 'ptx-pdf-card-actions';
        if (hl.page) {
          const locBtn = document.createElement('button');
          locBtn.textContent = 'Locate';
          locBtn.addEventListener('click', () => scrollToPagePin(hl.page!, hl.commentId));
          actions.appendChild(locBtn);
        }

        const promoteBtn = document.createElement('button');
        promoteBtn.textContent = 'Add Comment';
        const delBtn = document.createElement('button');
        delBtn.className = 'ptx-trash-btn';
        delBtn.title = 'Remove highlight';
        delBtn.setAttribute('aria-label', 'Remove highlight');
        delBtn.appendChild(createTrashSvg());
        delBtn.addEventListener('click', () => {
          transport.postMessage({ type: 'pdf.commentDelete', commentId: hl.commentId });
        });
        actions.append(promoteBtn, delBtn);

        const promoteForm = document.createElement('div');
        promoteForm.style.display = 'none';
        promoteForm.style.flexDirection = 'column';
        promoteForm.style.gap = '4px';
        const promoteInput = document.createElement('textarea');
        promoteInput.rows = 2;
        promoteInput.placeholder = 'Convert highlight into a comment...';
        const promoteRow = document.createElement('div');
        promoteRow.className = 'ptx-pdf-popover-actions';
        const cancelPromote = document.createElement('button');
        cancelPromote.textContent = 'Cancel';
        const savePromote = document.createElement('button');
        savePromote.className = 'primary';
        savePromote.textContent = 'Convert';
        promoteRow.append(cancelPromote, savePromote);
        promoteForm.append(promoteInput, promoteRow);

        promoteBtn.addEventListener('click', () => {
          promoteForm.style.display = 'flex';
          promoteInput.focus();
        });
        cancelPromote.addEventListener('click', () => {
          promoteForm.style.display = 'none';
          promoteInput.value = '';
        });
        savePromote.addEventListener('click', () => {
          const text = promoteInput.value.trim();
          if (!text) return;
          transport.postMessage({
            type: 'pdf.promoteHighlight',
            commentId: hl.commentId,
            body: text,
          });
        });

        wireCardNavigation(card, hl.commentId, hl.page);
        card.append(head, body, actions, promoteForm);
        rail.appendChild(card);
      }
    }
  }

  /**
   * Comments made on a PDF not known to be this document's (older records): listed with their
   * page and quote so they can be resolved or deleted, but not drawn or located here.
   */
  function renderOtherPdfCards(): void {
    const cards = buildPdfOtherPdfCards(currentOtherPdfComments);
    if (cards.length === 0) return;
    rail.appendChild(railHeader(`From another PDF (${cards.length})`, []));
    const note = document.createElement('div');
    note.className = 'ptx-pdf-empty';
    note.textContent = 'Made on a PDF that is not known to be this one; not shown on its pages.';
    rail.appendChild(note);
    for (const other of cards) {
      const card = document.createElement('div');
      card.className = `ptx-pdf-card${activeFocusId === other.commentId ? ' active' : ''}`;
      card.dataset.cardId = other.commentId;

      const head = document.createElement('div');
      head.className = 'ptx-pdf-card-head';
      const title = document.createElement('strong');
      title.textContent = `${other.commentId} · ${other.author} (${other.status})`;
      const badge = document.createElement('span');
      badge.className = 'ptx-pdf-badge pdf_only';
      badge.textContent = other.isHighlight ? 'Highlight · other PDF' : 'Other PDF';
      head.append(title, badge);

      const meta = document.createElement('div');
      meta.className = 'ptx-pdf-card-meta';
      meta.textContent = [
        other.page ? `p.${other.page}` : undefined,
        other.pdfRelPath,
        other.quotedText ? `"${other.quotedText}"` : undefined,
      ]
        .filter(Boolean)
        .join(' · ');

      const body = document.createElement('div');
      body.className = 'ptx-pdf-card-body';
      body.textContent = other.isHighlight ? 'PDF highlight' : other.body;

      const actions = document.createElement('div');
      actions.className = 'ptx-pdf-card-actions';
      if (!other.isHighlight) {
        const toggle = document.createElement('button');
        toggle.textContent = other.canReopen ? 'Reopen' : 'Resolve';
        toggle.addEventListener('click', () => {
          transport.postMessage(
            other.canReopen
              ? { type: 'pdf.commentReopen', commentId: other.commentId }
              : { type: 'pdf.commentResolve', commentId: other.commentId },
          );
        });
        actions.appendChild(toggle);
      }
      const delBtn = document.createElement('button');
      delBtn.className = 'ptx-trash-btn';
      delBtn.title = 'Delete comment';
      delBtn.setAttribute('aria-label', 'Delete comment');
      delBtn.appendChild(createTrashSvg());
      delBtn.addEventListener('click', () => {
        transport.postMessage({ type: 'pdf.commentDelete', commentId: other.commentId });
      });
      actions.appendChild(delBtn);

      card.append(head, meta, body, actions);
      rail.appendChild(card);
    }
  }

  /** Rendered pages' positions inside the viewport. */
  function pageGeometry(): PageBox[] {
    return [...viewport.querySelectorAll<HTMLElement>('.ptx-pdf-page-wrap')].map((el) => ({
      top: el.offsetTop - viewport.offsetTop,
      height: el.offsetHeight,
    }));
  }

  let renderGeneration = 0;
  let rendering = false;
  let pendingScrollTo: { page: number; id?: string } | null = null;

  /**
   * Render every page off-screen and swap them in at the end, so the old pages stay visible
   * meanwhile and the reader keeps their place (P4). A newer render abandons this one.
   */
  async function renderPdfPages(
    preserveScroll = false,
    scrollTarget?: { left: number; top: number },
  ): Promise<void> {
    if (!currentPdfDoc) return;
    const doc = currentPdfDoc;
    const gen = ++renderGeneration;
    const superseded = () => gen !== renderGeneration || doc !== currentPdfDoc;
    const anchor = preserveScroll
      ? captureScrollAnchor(pageGeometry(), viewport.scrollTop, viewport.scrollLeft)
      : null;
    rendering = true;
    const wraps: HTMLElement[] = [];
    const nextPages = new Map<number, RenderedPageState>();

    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 2));

    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      if (superseded()) return;
      const baseVp = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: currentScale });

      const wrap = document.createElement('div');
      wrap.className = 'ptx-pdf-page-wrap';
      wrap.style.width = `${Math.floor(vp.width)}px`;
      wrap.style.height = `${Math.floor(vp.height)}px`;
      wrap.style.setProperty('--scale-factor', String(currentScale));

      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      canvas.style.width = `${Math.floor(vp.width)}px`;
      canvas.style.height = `${Math.floor(vp.height)}px`;

      const textLayerDiv = document.createElement('div');
      textLayerDiv.className = 'textLayer';
      textLayerDiv.style.width = `${Math.floor(vp.width)}px`;
      textLayerDiv.style.height = `${Math.floor(vp.height)}px`;

      const overlayLayer = document.createElement('div');
      overlayLayer.className = 'ptx-pdf-overlay-layer';

      wrap.append(canvas, textLayerDiv, overlayLayer);
      wraps.push(wrap);

      const ctx = canvas.getContext('2d');
      if (ctx) {
        await page.render({
          canvasContext: ctx,
          viewport: vp,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        }).promise;
      }
      if (superseded()) return;

      const textContent = await page.getTextContent();
      if (superseded()) return;
      const textItems: PdfTextItem[] = [];
      for (const raw of textContent.items) {
        const item = raw as { str?: string; transform?: number[]; width?: number; height?: number };
        if (!item.str || !item.transform || item.transform.length < 6) continue;
        const h = Math.max(
          1,
          item.height || Math.hypot(item.transform[2]!, item.transform[3]!) || 10,
        );
        const w = Math.max(1, item.width ?? item.str.length * 4);
        textItems.push({
          str: item.str,
          x: item.transform[4]!,
          y: Math.max(0, baseVp.height - item.transform[5]! - h),
          w,
          h,
        });
      }

      const textLayer = new TextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport: vp,
      });
      await textLayer.render();
      if (superseded()) return;
      // As in PDF.js's viewer: while selecting, an element filling the layer behind the text
      // keeps a drag that starts or passes between lines from jumping the selection (#5).
      const endOfContent = document.createElement('div');
      endOfContent.className = 'endOfContent';
      textLayerDiv.appendChild(endOfContent);
      textLayerDiv.addEventListener('mousedown', () => textLayerDiv.classList.add('selecting'));

      const pageState: RenderedPageState = {
        pageNumber: pageNo,
        pageWidthPt: baseVp.width,
        pageHeightPt: baseVp.height,
        scale: currentScale,
        wrapEl: wrap,
        overlayEl: overlayLayer,
        textItems,
      };
      nextPages.set(pageNo, pageState);

      // Region box drag & text selection handlers (popover shown ONLY after pointer release)
      let dragStart: { x: number; y: number } | null = null;
      let dragEl: HTMLElement | null = null;

      wrap.addEventListener('mousedown', (ev) => {
        if (ev.button !== 0) return;
        const target = ev.target as HTMLElement | null;
        if (target?.closest('.ptx-pdf-handle') || target?.closest('.ptx-pdf-pin-box')) {
          return;
        }
        // Hide any previous popover/draft highlight while user starts a new selection
        if (pendingSelection) {
          hidePopover();
        }
        isPointerSelecting = true;

        const useRegion = currentTool === 'region' || ev.shiftKey;
        if (!useRegion) {
          const startRect = wrap.getBoundingClientRect();
          plainDragStart = { x: ev.clientX - startRect.left, y: ev.clientY - startRect.top };
          return;
        }
        plainDragStart = null;
        ev.preventDefault();
        window.getSelection()?.removeAllRanges();
        const rect = wrap.getBoundingClientRect();
        dragStart = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
        dragEl = document.createElement('div');
        dragEl.className = 'ptx-pdf-drag-box';
        dragEl.style.left = `${dragStart.x}px`;
        dragEl.style.top = `${dragStart.y}px`;
        dragEl.style.width = '0px';
        dragEl.style.height = '0px';
        wrap.appendChild(dragEl);
      });

      wrap.addEventListener('mousemove', (ev) => {
        if (!dragStart || !dragEl) return;
        const rect = wrap.getBoundingClientRect();
        const curX = ev.clientX - rect.left;
        const curY = ev.clientY - rect.top;
        dragEl.style.left = `${Math.min(dragStart.x, curX)}px`;
        dragEl.style.top = `${Math.min(dragStart.y, curY)}px`;
        dragEl.style.width = `${Math.abs(curX - dragStart.x)}px`;
        dragEl.style.height = `${Math.abs(curY - dragStart.y)}px`;
      });

      wrap.addEventListener('mouseup', (ev) => {
        if (draggingHandle) return;
        const wasSelecting = isPointerSelecting;
        isPointerSelecting = false;

        if (dragStart && dragEl) {
          const rect = wrap.getBoundingClientRect();
          const curX = ev.clientX - rect.left;
          const curY = ev.clientY - rect.top;
          const pxBox: PdfRect = {
            x: Math.min(dragStart.x, curX),
            y: Math.min(dragStart.y, curY),
            w: Math.abs(curX - dragStart.x),
            h: Math.abs(curY - dragStart.y),
          };
          dragEl.remove();
          dragStart = null;
          dragEl = null;
          const ptBox = clampRegionRect(
            viewportPxRectToPdfPt(pxBox, pageState.scale),
            pageState.pageWidthPt,
            pageState.pageHeightPt,
          );
          if (ptBox) showRegionPopover(ev, ptBox, pageNo);
          return;
        }

        if (!wasSelecting) return;

        // A plain drag that selects no text (e.g. across a figure) becomes a box (P12).
        const dragStartPx = plainDragStart;
        plainDragStart = null;
        const showDragRegion = (): void => {
          if (!dragStartPx) return;
          const rect = wrap.getBoundingClientRect();
          const curX = ev.clientX - rect.left;
          const curY = ev.clientY - rect.top;
          const ptBox = clampRegionRect(
            viewportPxRectToPdfPt(
              {
                x: Math.min(dragStartPx.x, curX),
                y: Math.min(dragStartPx.y, curY),
                w: Math.abs(curX - dragStartPx.x),
                h: Math.abs(curY - dragStartPx.y),
              },
              pageState.scale,
            ),
            pageState.pageWidthPt,
            pageState.pageHeightPt,
          );
          if (ptBox) showRegionPopover(ev, ptBox, pageNo);
        };

        // Standard column-aware text selection on mouseup (popover opens only on release)
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          showDragRegion();
          return;
        }
        const range = sel.getRangeAt(0);
        if (!wrap.contains(range.commonAncestorContainer)) return;

        const wrapRect = wrap.getBoundingClientRect();
        const clientRects = Array.from(range.getClientRects());
        const ptRects: PdfRect[] = [];
        for (const cr of clientRects) {
          if (cr.width < 2 || cr.height < 2) continue;
          const clamped = clampRegionRect(
            viewportPxRectToPdfPt(
              {
                x: cr.left - wrapRect.left,
                y: cr.top - wrapRect.top,
                w: cr.width,
                h: cr.height,
              },
              pageState.scale,
            ),
            pageState.pageWidthPt,
            pageState.pageHeightPt,
            2,
          );
          if (clamped) ptRects.push(clamped);
        }
        const extracted = extractSelectedPdfRegion(
          pageState.textItems,
          pageState.pageWidthPt,
          ptRects,
          sel.toString(),
        );
        if (extracted.text && extracted.rects.length > 0) {
          showPopover(ev.clientX, ev.clientY, {
            page: pageNo,
            rects: extracted.rects,
            selectedText: extracted.text,
            isRegionSelection: false,
          });
        } else {
          showDragRegion();
        }
      });

      // Cmd/Ctrl+click anywhere in the text opens that spot in Document View (#4).
      wrap.addEventListener('click', (ev) => {
        if (!(ev.metaKey || ev.ctrlKey)) return;
        const target = ev.target as HTMLElement | null;
        if (target?.closest('.ptx-pdf-pin-box, .ptx-pdf-point-pin, .ptx-pdf-handle')) return;
        const wrapRect = wrap.getBoundingClientRect();
        const point = viewportPxPointToPdfPt(
          { x: ev.clientX - wrapRect.left, y: ev.clientY - wrapRect.top },
          pageState.scale,
          pageState.pageWidthPt,
          pageState.pageHeightPt,
        );
        transport.postMessage({ type: 'pdf.locateSource', page: pageNo, point, target: 'doc' });
      });

      wrap.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        // On a comment's pin (not yet a to-do), the menu offers Make To-do.
        const pinId = (ev.target as HTMLElement | null)?.closest<HTMLElement>('[data-pin-id]')
          ?.dataset.pinId;
        contextPin =
          currentOverlays.find((p) => p.id === pinId && p.kind === 'comment' && !p.todo) ?? null;
        const wrapRect = wrap.getBoundingClientRect();
        const clickPt = viewportPxPointToPdfPt(
          { x: ev.clientX - wrapRect.left, y: ev.clientY - wrapRect.top },
          pageState.scale,
          pageState.pageWidthPt,
          pageState.pageHeightPt,
        );
        contextPoint = { page: pageNo, ...clickPt };

        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          if (wrap.contains(range.commonAncestorContainer)) {
            const ptRects: PdfRect[] = [];
            for (const cr of Array.from(range.getClientRects())) {
              if (cr.width < 2 || cr.height < 2) continue;
              const clamped = clampRegionRect(
                viewportPxRectToPdfPt(
                  {
                    x: cr.left - wrapRect.left,
                    y: cr.top - wrapRect.top,
                    w: cr.width,
                    h: cr.height,
                  },
                  pageState.scale,
                ),
                pageState.pageWidthPt,
                pageState.pageHeightPt,
                2,
              );
              if (clamped) ptRects.push(clamped);
            }
            if (isPointNearRects(clickPt, ptRects, 8)) {
              const extracted = extractSelectedPdfRegion(
                pageState.textItems,
                pageState.pageWidthPt,
                ptRects,
                sel.toString(),
              );
              if (extracted.text && extracted.rects.length > 0) {
                openContextMenu(ev.clientX, ev.clientY, {
                  page: pageNo,
                  rects: extracted.rects,
                  selectedText: extracted.text,
                  isRegionSelection: false,
                  isPointSelection: false,
                });
                return;
              }
            }
          }
        }

        // The popover's focus clears the browser selection: reuse the last one (P12).
        const reused = pickRightClickSelection({
          page: pageNo,
          point: clickPt,
          last: lastSelection,
        });
        if (reused) {
          openContextMenu(ev.clientX, ev.clientY, reused);
          return;
        }
        const pointRect = makePointAnchorRect(
          clickPt,
          pageState.pageWidthPt,
          pageState.pageHeightPt,
        );
        const nearbyText = findNearbyPdfText(pageState.textItems, pageState.pageWidthPt, pointRect);
        openContextMenu(ev.clientX, ev.clientY, {
          page: pageNo,
          rects: [pointRect],
          isRegionSelection: false,
          isPointSelection: true,
          point: clickPt,
          ...(nearbyText ? { nearbyText } : {}),
        });
      });
    }

    // Swap in the new pages and put the reader back where they were.
    viewport.replaceChildren(...wraps);
    renderedPages.clear();
    for (const [pageNo, pageState] of nextPages) renderedPages.set(pageNo, pageState);
    pageInfo.textContent = `${doc.numPages} page(s)`;
    renderPageOverlays();
    if (scrollTarget) {
      viewport.scrollTop = scrollTarget.top;
      viewport.scrollLeft = scrollTarget.left;
    } else if (anchor) {
      viewport.scrollTop = scrollTopForAnchor(pageGeometry(), anchor);
      viewport.scrollLeft = anchor.left;
    }
    rendering = false;
    // A jump requested while rendering lands now instead of being overwritten.
    const queued = pendingScrollTo;
    pendingScrollTo = null;
    if (queued) scrollToPagePin(queued.page, queued.id);
  }

  /** Zoom keeping the content under `anchor` (the cursor, else the viewport centre) in place. */
  function zoomTo(nextScale: number, anchor?: { clientX: number; clientY: number }): void {
    const scale = clampZoom(nextScale);
    if (!currentPdfDoc || scale === currentScale) return;
    const box = viewport.getBoundingClientRect();
    const target = zoomScrollTarget({
      scrollLeft: viewport.scrollLeft,
      scrollTop: viewport.scrollTop,
      anchorX: anchor ? anchor.clientX - box.left : viewport.clientWidth / 2,
      anchorY: anchor ? anchor.clientY - box.top : viewport.clientHeight / 2,
      oldScale: currentScale,
      newScale: scale,
    });
    currentScale = scale;
    syncToolbarState();
    void renderPdfPages(false, target);
  }

  function zoomToFit(mode: 'width' | 'page'): void {
    const first = renderedPages.get(1);
    if (!first) return;
    zoomTo(
      fitZoom(
        mode,
        { width: viewport.clientWidth, height: viewport.clientHeight },
        { width: first.pageWidthPt, height: first.pageHeightPt },
      ),
    );
  }

  zoomOutBtn.addEventListener('click', () => zoomTo(stepZoom(currentScale, -1)));
  zoomResetBtn.addEventListener('click', () => zoomTo(DEFAULT_ZOOM));
  zoomInBtn.addEventListener('click', () => zoomTo(stepZoom(currentScale, 1)));
  zoomFitWidthBtn.addEventListener('click', () => zoomToFit('width'));
  zoomFitPageBtn.addEventListener('click', () => zoomToFit('page'));

  // Ctrl/Cmd + scroll, and trackpad pinch (delivered as Ctrl + wheel), zoom at the cursor.
  let wheelScale: number | null = null;
  let wheelTimer: ReturnType<typeof setTimeout> | undefined;
  viewport.addEventListener(
    'wheel',
    (ev) => {
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault();
      wheelScale = wheelZoom(wheelScale ?? currentScale, ev.deltaY);
      const anchor = { clientX: ev.clientX, clientY: ev.clientY };
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        const next = wheelScale;
        wheelScale = null;
        if (next !== null) zoomTo(next, anchor);
      }, 120);
    },
    { passive: false },
  );

  // + / − / 0 zoom while the PDF has focus (Cmd/Ctrl+= is left to VS Code's window zoom).
  window.addEventListener('keydown', (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const target = ev.target instanceof Element ? ev.target : null;
    if (target?.closest('textarea, input, [contenteditable="true"]')) return;
    if (ev.key === '+' || ev.key === '=') zoomTo(stepZoom(currentScale, 1));
    else if (ev.key === '-' || ev.key === '_') zoomTo(stepZoom(currentScale, -1));
    else if (ev.key === '0') zoomTo(DEFAULT_ZOOM);
    else return;
    ev.preventDefault();
  });

  function applyModeAvailability(available: PdfMode[], redlineDisabledReason?: string): void {
    for (const [m, btn] of modeButtons.entries()) {
      btn.disabled = !available.includes(m);
      btn.title = m === 'redline' && btn.disabled ? (redlineDisabledReason ?? '') : '';
    }
  }

  let loadGeneration = 0;

  async function loadPdfMessage(
    msg: Extract<PdfHostToWebviewMessage, { type: 'pdf.load' }>,
  ): Promise<void> {
    const gen = ++loadGeneration;
    const previousHash = currentPdfBuildHash;
    shell.classList.toggle('ptx-reader-mode', Boolean(msg.readerMode));
    currentMode = msg.mode;
    currentOverlays = msg.overlays;
    currentComments = msg.comments;
    currentOtherPdfComments = msg.otherPdfComments ?? [];
    currentRevisions = msg.revisions;
    currentBatches = msg.batches;
    currentConflicts = msg.conflicts;
    statusSpan.textContent = msg.compileStatus ?? '';

    if (msg.nonFatalError) {
      bannerText.textContent = msg.nonFatalError;
      banner.style.display = 'flex';
    } else {
      banner.style.display = 'none';
    }

    applyModeAvailability(msg.availableModes, msg.redlineDisabledReason);
    syncToolbarState();
    renderCardsRail();

    GlobalWorkerOptions.workerSrc = msg.workerUrl;
    let pdfBytes: Uint8Array | undefined;
    if (msg.pdfBase64) {
      pdfBytes = decodeBase64ToUint8Array(msg.pdfBase64);
    } else if (msg.pdfUrl) {
      const resp = await fetch(msg.pdfUrl);
      pdfBytes = new Uint8Array(await resp.arrayBuffer());
    }
    if (!pdfBytes) {
      viewport.innerHTML =
        '<div class="ptx-pdf-empty">No compiled PDF available for this mode.</div>';
      return;
    }

    // The same PDF again: refresh overlays only, without redrawing or moving the page.
    if (currentPdfDoc && msg.pdfBuildHash && msg.pdfBuildHash === previousHash) {
      renderPageOverlays();
      return;
    }
    const nextDoc = await getDocument({ data: pdfBytes }).promise;
    if (gen !== loadGeneration) {
      await nextDoc.destroy();
      return;
    }
    const previousDoc = currentPdfDoc;
    currentPdfDoc = nextDoc;
    currentPdfBuildHash = msg.pdfBuildHash;
    preciseRectCache.clear();
    // Keep the reader's place whenever something was already on screen (P4).
    await renderPdfPages(Boolean(previousDoc));
    if (previousDoc) await previousDoc.destroy();
  }

  transport.onMessage((msg) => {
    if (msg.type === 'pdf.load') {
      void loadPdfMessage(msg);
    } else if (msg.type === 'pdf.stateUpdate') {
      currentOverlays = msg.overlays;
      currentComments = msg.comments;
      currentOtherPdfComments = msg.otherPdfComments ?? [];
      currentRevisions = msg.revisions;
      currentBatches = msg.batches;
      currentConflicts = msg.conflicts;
      if (msg.mode) currentMode = msg.mode;
      if (msg.availableModes) applyModeAvailability(msg.availableModes, msg.redlineDisabledReason);
      if (msg.compileStatus !== undefined) statusSpan.textContent = msg.compileStatus;
      if (msg.nonFatalError) {
        bannerText.textContent = msg.nonFatalError;
        banner.style.display = 'flex';
      }
      syncToolbarState();
      renderPageOverlays();
      renderCardsRail();
    } else if (msg.type === 'pdf.versionState') {
      versionState = msg;
      renderVersionState();
    } else if (msg.type === 'pdf.composeTodo') {
      // From VS Code's menu or the palette: the comment box on the last selection.
      if (!lastSelection) return;
      const area = viewport.getBoundingClientRect();
      showPopover(area.left + 24, area.top + 24, lastSelection);
      popTodo.set(true, msg.todoType);
    } else if (msg.type === 'pdf.scrollTo') {
      // Before the first PDF is on screen (a view just opened to show a comment), wait for it.
      if (rendering || !currentPdfDoc) {
        pendingScrollTo = { page: msg.page, id: msg.commentId ?? msg.revisionId };
      } else {
        scrollToPagePin(msg.page, msg.commentId ?? msg.revisionId);
      }
    } else if (msg.type === 'pdf.compileStatus') {
      if (msg.mode === currentMode) {
        statusSpan.textContent =
          msg.status === 'building' ? 'Compiling...' : (msg.message ?? msg.status);
      }
    } else if (msg.type === 'pdf.selectionResolved') {
      if (pendingSelection && pendingSelection.requestId === msg.requestId) {
        pendingSelection.resolved = {
          status: msg.status,
          confidence: msg.confidence,
          candidateCount: msg.candidateCount,
          relPath: msg.relPath,
          from: msg.from,
          to: msg.to,
          rawLatex: msg.rawLatex,
          buildId: msg.buildId,
          sourceSnapshotId: msg.sourceSnapshotId,
          selectionToken: msg.selectionToken,
        };
        syncPopoverReplaceUI();
      }
    }
  });

  syncToolbarState();
  transport.postMessage({ type: 'pdf.ready' });
}

if (typeof document !== 'undefined') {
  const mount = document.getElementById('app') ?? document.body;
  if (mount) {
    mountPdfWebview(mount);
  }
}
