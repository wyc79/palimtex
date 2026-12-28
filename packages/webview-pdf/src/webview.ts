import 'katex/dist/katex.min.css';
import './styles.css';
import {
  GlobalWorkerOptions,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type RenderTask,
  RenderingCancelledException,
  TextLayer,
  getDocument,
} from 'pdfjs-dist';
import type { AnchorStatus, CommentPicture, PdfRect } from '@palimtex/core';
import { todoTypeLabel, type PdfTextItem } from '@palimtex/core/browser';
import {
  type LitPlace,
  type PicturePlace,
  PictureTray,
  WebviewPictureDesk,
  chosenAfter,
  computeMinimalSnippetDiff,
  createDiscardPrompt,
  createDocSnippetEditor,
  createTodoToggle,
  draftPreview,
  dropDraft,
  findDraft,
  followColors,
  forgetSaved,
  halfPairMessage,
  hasCalmLook,
  hasDraftContent,
  keepEditHistoryInTextFields,
  markOpenDraft,
  markSaving,
  mergeDrafts,
  parseDrafts,
  putDraft,
  settleSaving,
  showPictureLarge,
  writerClass,
} from '@palimtex/webview-doc';
import {
  type ScreenBox,
  boundsOf,
  changeWords,
  peekContent,
  placeBubble,
  placeUnfolding,
} from './bubble.js';
import { describeBuildFailure } from './build-failure.js';
import { describeChangeMark, pinName } from './change-marks.js';
import {
  type PdfCommentDraft,
  type PdfDraftAnchor,
  type PdfDraftPage,
  parsePdfDraftAnchor,
  pdfDraftAnchor,
  relocatePdfDraftAnchor,
  samePdfDraftAnchor,
} from './drafts.js';
import {
  type PinBox,
  evenTints,
  groupOverlaysByPage,
  orderLineBoxes,
  othersWords,
  overlapping,
  pinPreview,
} from './overlays.js';
import type {
  PdfBuildFailure,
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
  findQuoteOnPage,
  narrowRectsToQuote,
  pdfPtPointToViewportPx,
  pickRightClickSelection,
  pdfPtRectToViewportPx,
  resizeRegionRectFromHandle,
  viewportPxPointToPdfPt,
  viewportPxRectToPdfPt,
} from './selection.js';
import { laidOutPages, pagesInView, pageWindow } from './page-window.js';
import { type PageBox, captureScrollAnchor, scrollTopForAnchor } from './scroll-anchor.js';
import { createHostTransport } from './transport.js';
import {
  DEFAULT_ZOOM,
  clampZoom,
  fitZoom,
  openZoom,
  stepZoom,
  wheelZoom,
  zoomScrollTarget,
} from './zoom.js';
import {
  describeMakeOriginal,
  describePdfVersionStatus,
  checkpointRows,
  groupPdfBuildHistory,
  textVersionRows,
} from './version-history.js';

interface RenderedPageState {
  pageNumber: number;
  pageWidthPt: number;
  pageHeightPt: number;
  scale: number;
  wrapEl: HTMLElement;
  overlayEl: HTMLElement;
  textItems: PdfTextItem[];
  page: PDFPageProxy;
  /** Its picture, while it is near the view (KF D100). */
  canvas?: HTMLCanvasElement;
  /** The picture being made. */
  drawing?: RenderTask;
  /** PDF.js could not draw it: not tried again and again. */
  failed?: boolean;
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
  /**
   * The edge the handle stands on (a box's corner): it moves by the distance the pointer moves
   * from `downAt`, not to the pointer, which is on the handle's knob a little past the edge.
   */
  movingEdgePt: { x: number; y: number };
  downAt: { x: number; y: number };
  /** Set once the pointer has moved more than a slip; until then nothing changes (KF D33). */
  moved: boolean;
  origRect?: PdfRect;
  previewRects: PdfRect[];
  previewText?: string;
}

/** How long a mark is pointed at before its note shows. */
const PEEK_AFTER_MS = 220;

/** Pointer travel (CSS px) below which a press on a handle is a click or a slip, not a drag. */
const HANDLE_SLIP_PX = 3;

function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

/** A to-do's pin has its own marker: a box, ticked when done. */
const todoPinClass = (pin: PdfOverlayPin) =>
  pin.todo ? ` todo${pin.todo.done ? ' done' : ''}` : '';
const pinTagText = (pin: PdfOverlayPin) =>
  pin.todo ? `${pin.todo.done ? '☑' : '☐'} ${pinName(pin)} · ${pin.todo.label}` : pinName(pin);

export function mountPdfWebview(mountEl: HTMLElement): void {
  const transport = createHostTransport<PdfHostToWebviewMessage, PdfWebviewToHostMessage>();
  followColors();

  let currentPdfDoc: PDFDocumentProxy | null = null;
  let currentMode: PdfMode = 'proposed';
  let currentTool: PdfSelectionTool = 'text';
  let currentScale = DEFAULT_ZOOM;
  // A host whose stylesheet says `--ptx-pdf-open-zoom: fit-width` (the app) has PDFs open at the
  // view's width and keep to it until the person zooms; VS Code opens them at DEFAULT_ZOOM.
  const opensAtWidth =
    getComputedStyle(document.documentElement).getPropertyValue('--ptx-pdf-open-zoom').trim() ===
    'fit-width';
  let followsWidth = opensAtWidth;
  /** The app's look: marks say who and what when pointed at, and the comment box opens short. */
  const calm = hasCalmLook();
  let currentPdfBuildHash: string | undefined;
  let currentOverlays: PdfOverlayPin[] = [];
  /** The pin last clicked or located: drawn pulsing, with drag handles on a comment. */
  let activeFocusId: string | null = null;
  /** What the cards open in Review are about: lit until the host says otherwise (KF D127). */
  let litPlaces: readonly LitPlace[] = [];
  /** Where the lit ones with no mark on the page are (resolved, settled). */
  let unmarkedPlaces: PdfOverlayPin[] = [];
  const isLit = (id: string): boolean => litPlaces.some((place) => place.id === id);
  const isChosen = (pin: PdfOverlayPin): boolean => activeFocusId === pin.id || isLit(pin.id);
  const takeOverlays = (overlays: PdfOverlayPin[]): void => {
    currentOverlays = overlays.filter((pin) => !pin.unmarked);
    unmarkedPlaces = overlays.filter((pin) => pin.unmarked);
  };
  /**
   * Where an item with no pin is, outlined for a moment (a resolved comment's or settled
   * suggestion's sidebar card, KF D10); gone after a while or at the next click.
   */
  let revealBox: { page: number; rects: PdfRect[] } | null = null;
  let revealTimer: ReturnType<typeof setTimeout> | null = null;
  const clearRevealBox = (): void => {
    if (revealTimer) clearTimeout(revealTimer);
    revealTimer = null;
    if (!revealBox) return;
    revealBox = null;
    // Removed in place: redrawing the pins under a click would lose that click.
    for (const el of document.querySelectorAll('.ptx-pdf-reveal-box')) el.remove();
  };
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
  // `data-action` and `data-group` name the controls for a host that styles the page (the
  // desktop app's theme).

  const modeGroup = document.createElement('div');
  modeGroup.className = 'ptx-pdf-group ptx-source-only';
  modeGroup.dataset.group = 'mode';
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
  toolGroup.dataset.group = 'tool';
  const textToolBtn = document.createElement('button');
  textToolBtn.textContent = 'Text';
  textToolBtn.dataset.action = 'tool-text';
  textToolBtn.title = 'Column-aware text selection (hold Shift + drag for region box)';
  const regionToolBtn = document.createElement('button');
  regionToolBtn.textContent = 'Region Box';
  regionToolBtn.dataset.action = 'tool-region';
  regionToolBtn.title = 'Draw rectangular box on figures, tables, or equations';
  toolGroup.append(textToolBtn, regionToolBtn);

  const zoomGroup = document.createElement('div');
  zoomGroup.className = 'ptx-pdf-group';
  zoomGroup.dataset.group = 'zoom';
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
  zoomFitWidthBtn.dataset.action = 'fit-width';
  zoomFitWidthBtn.title = 'Fit width';
  const zoomFitPageBtn = document.createElement('button');
  zoomFitPageBtn.textContent = '⤢';
  zoomFitPageBtn.dataset.action = 'fit-page';
  zoomFitPageBtn.title = 'Fit page';
  zoomGroup.append(zoomOutBtn, zoomResetBtn, zoomInBtn, zoomFitWidthBtn, zoomFitPageBtn);

  const pageInfo = document.createElement('span');
  pageInfo.className = 'ptx-pdf-status';
  pageInfo.dataset.info = 'pages';
  pageInfo.textContent = 'No PDF loaded';

  const spacer = document.createElement('div');
  spacer.className = 'ptx-pdf-spacer';

  const statusSpan = document.createElement('span');
  statusSpan.className = 'ptx-pdf-status';
  statusSpan.dataset.info = 'build';
  /** The app leaves out which version's build it is: the buttons say the one, History the other. */
  const statusWords = (status: string): string =>
    calm && /^(Original|Proposed|Redline) · /.test(status) ? '' : status;

  const refreshBtn = document.createElement('button');
  refreshBtn.textContent = 'Refresh';
  refreshBtn.dataset.action = 'refresh';
  refreshBtn.title = 'Show the newest PDF';
  refreshBtn.addEventListener('click', () => {
    transport.postMessage({ type: 'pdf.refresh' });
  });

  const importAnnotsBtn = document.createElement('button');
  importAnnotsBtn.textContent = 'Import PDF Notes';
  importAnnotsBtn.dataset.action = 'import-notes';
  importAnnotsBtn.addEventListener('click', () => {
    transport.postMessage({ type: 'pdf.importAnnotations' });
  });

  const externalBtn = document.createElement('button');
  externalBtn.textContent = 'System Preview';
  externalBtn.dataset.action = 'external';
  externalBtn.title = 'Open this PDF in the system viewer';
  externalBtn.addEventListener('click', () => {
    transport.postMessage({ type: 'pdf.openExternal' });
  });

  const historyBtn = document.createElement('button');
  historyBtn.textContent = 'History';
  historyBtn.title = 'Archived PDF builds for this mode';
  historyBtn.style.display = 'none';

  // On a Proposed PDF: accept its suggestions and make it the newest Original (the host asks).
  // The app has none: there suggestions are accepted in Review, where each is read (KF D90).
  const makeOriginalBtn = document.createElement('button');
  makeOriginalBtn.className = 'ptx-pdf-make-original';
  makeOriginalBtn.textContent = 'Make Original…';
  makeOriginalBtn.style.display = 'none';
  makeOriginalBtn.addEventListener('click', () => {
    const make = describeMakeOriginal(versionState);
    if (!make.enabled || !make.buildId) return;
    // Waits for the host: it posts the version state again when done or cancelled.
    makeOriginalBtn.disabled = true;
    transport.postMessage({ type: 'pdf.makeOriginal', buildId: make.buildId });
  });

  // An agent's many changes can cover the pages in marks (KF D50): Hide Marks takes every
  // comment, highlight, suggestion mark and to-do pin off them, on every version, until Show
  // Marks. Kept in the view's saved state, so it outlasts a reload.
  let marksHidden =
    (transport.getState() as { marksHidden?: unknown } | undefined)?.marksHidden === true;
  const marksBtn = document.createElement('button');
  marksBtn.className = 'ptx-pdf-marks-toggle';
  const syncMarksButton = (): void => {
    marksBtn.textContent = marksHidden ? 'Show Marks' : 'Hide Marks';
    marksBtn.title = marksHidden
      ? 'Draw the comments, highlights, suggestion marks and to-do pins again'
      : 'Hide the comments, highlights, suggestion marks and to-do pins on the pages';
    marksBtn.setAttribute('aria-pressed', String(marksHidden));
    marksBtn.classList.toggle('active', marksHidden);
  };
  syncMarksButton();
  marksBtn.addEventListener('click', () => {
    marksHidden = !marksHidden;
    transport.setState({ ...((transport.getState() as object | undefined) ?? {}), marksHidden });
    syncMarksButton();
    if (marksHidden) {
      activeFocusId = null;
      hideChangeCard();
    }
    renderPageOverlays();
  });

  toolbar.append(
    modeGroup,
    marksBtn,
    historyBtn,
    ...(calm ? [] : [makeOriginalBtn]),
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

  // A suggestion mark's card (KF D22), shown by a click on the mark: no list beside the pages (D5).
  const changeCard = document.createElement('div');
  changeCard.className = 'ptx-pdf-change-card';
  changeCard.style.display = 'none';
  let changeCardFor: string | undefined;

  // A failed build (KF D17): which one failed and why, the PDF still shown, Retry with XeLaTeX, Open log.
  const failureBanner = document.createElement('div');
  failureBanner.className = 'ptx-pdf-failure';
  failureBanner.setAttribute('role', 'alert');
  failureBanner.style.display = 'none';
  function showBuildFailure(failure: PdfBuildFailure | undefined): void {
    failureBanner.replaceChildren();
    failureBanner.style.display = failure ? 'flex' : 'none';
    shell.classList.toggle('ptx-pdf-stale', Boolean(failure?.shown));
    if (!failure) return;
    const described = describeBuildFailure(failure);
    const text = document.createElement('div');
    text.className = 'ptx-pdf-failure-text';
    const heading = document.createElement('strong');
    heading.className = 'ptx-pdf-failure-title';
    heading.textContent = described.stale ?? described.title;
    text.append(heading);
    for (const line of described.lines) {
      const row = document.createElement('div');
      row.className = 'ptx-pdf-failure-line';
      row.textContent = line;
      text.append(row);
    }
    const actions = document.createElement('div');
    actions.className = 'ptx-pdf-failure-actions';
    for (const action of described.actions) {
      const button = document.createElement('button');
      button.dataset.action = action;
      if (action === 'retryXelatex') {
        button.textContent = 'Retry with XeLaTeX';
        button.title = 'Build this PDF again with XeLaTeX';
        button.addEventListener('click', () => {
          transport.postMessage({ type: 'pdf.retryBuild', mode: failure.mode, engine: 'xelatex' });
        });
      } else {
        button.textContent = 'Open log';
        button.title = failure.hasLog
          ? 'Open the failed build’s LaTeX log'
          : 'Show the PalimTeX output';
        button.addEventListener('click', () => transport.postMessage({ type: 'pdf.openBuildLog' }));
      }
      actions.append(button);
    }
    const dismiss = document.createElement('button');
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => {
      failureBanner.style.display = 'none';
    });
    actions.append(dismiss);
    failureBanner.append(text, actions);
  }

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

  // The pages only: comments, to-dos and suggestions are listed in the review sidebar.
  const viewport = document.createElement('div');
  viewport.className = 'ptx-pdf-viewport';

  workspace.append(viewport);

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
  popHighlightBtn.dataset.action = 'highlight';
  popHighlightBtn.type = 'button';
  popHighlightBtn.className = 'ptx-pdf-highlight-btn';
  popHighlightBtn.textContent = 'Highlight';
  popHighlightBtn.title = 'Save a persistent reading highlight (no comment required)';
  const popCancel = document.createElement('button');
  popCancel.dataset.action = 'cancel';
  popCancel.textContent = 'Cancel';
  const popSubmit = document.createElement('button');
  popSubmit.dataset.action = 'comment';
  popSubmit.className = 'primary';
  popSubmit.textContent = 'Comment';
  const popDictateBtn = document.createElement('button');
  popDictateBtn.type = 'button';
  popDictateBtn.dataset.action = 'dictate';
  popDictateBtn.textContent = '🎙 Dictate';
  popDictateBtn.title = 'Start OS dictation in the comment box (macOS: Fn Fn / Windows: Win+H)';
  popDictateBtn.addEventListener('click', () => {
    popTextarea.focus();
    transport.postMessage({ type: 'pdf.dictate' });
  });
  /** The box's pictures; a closed box's are in its draft. */
  let boxPictures: readonly CommentPicture[] = [];
  const pictureDesk = new WebviewPictureDesk(
    (message) => transport.postMessage(message),
    showPictureLarge,
  );
  const popPictures = new PictureTray(
    pictureDesk,
    () => picturesHere(),
    () => popTextarea,
    // Its comments are notes in the PDF itself, which have words only.
    () =>
      shell.classList.contains('ptx-reader-mode')
        ? 'A note in this PDF has words only: pictures go with comments on your own paper.'
        : undefined,
  );
  popPictures.takeFrom(popover);
  popPictures.button.classList.add('ptx-source-only');
  popCommentActions.append(
    popHighlightBtn,
    popPictures.button,
    popDictateBtn,
    popCancel,
    popSubmit,
  );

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
  const popReplaceWarning = document.createElement('div');
  popReplaceWarning.className = 'ptx-pdf-popover-warning';
  popReplaceWarning.setAttribute('role', 'alert');
  popReplaceWarning.hidden = true;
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
    popReplaceWarning,
    popReplaceActions,
  );
  // In the calm look the box is for a comment; the words' own text to change opens under it.
  const popSuggestBtn = document.createElement('button');
  popSuggestBtn.type = 'button';
  popSuggestBtn.className = 'ptx-source-only';
  popSuggestBtn.dataset.action = 'suggest-change';
  popSuggestBtn.textContent = 'Suggest a change';
  const setSuggesting = (open: boolean) => {
    popover.classList.toggle('ptx-suggesting', open);
    popSuggestBtn.setAttribute('aria-expanded', String(open));
  };
  popSuggestBtn.addEventListener('click', () => {
    const open = !popover.classList.contains('ptx-suggesting');
    setSuggesting(open);
    if (open) replaceEditor.focus();
    else popTextarea.focus();
  });
  // The desktop app only: VS Code has no Agent tab. Nor in reader mode: not a page of the paper.
  const popAskBtn = document.createElement('button');
  popAskBtn.type = 'button';
  popAskBtn.className = 'ptx-source-only';
  popAskBtn.dataset.action = 'ask';
  popAskBtn.textContent = 'Ask';
  popAskBtn.title =
    'Ask the agent about these words in the Agent tab. No comment is made and nothing changes in the paper.';
  if (calm) {
    popTextarea.placeholder = 'Comment, or ask the agent';
    popDictateBtn.textContent = 'Dictate';
    popDictateBtn.title = 'Say what you would write here';
    popReplaceBtn.textContent = 'Suggest change';
  }

  // One comment box for comments and to-dos: the To-do switch saves it as a to-do.
  const popTodo = createTodoToggle();
  let submitLabel = 'Comment';
  popTodo.onChange((on) => {
    submitLabel = on ? 'Add To-do' : 'Comment';
    if (!savingComment) popSubmit.textContent = submitLabel;
  });
  /**
   * The save the host has not answered yet: the box says Saving… and further clicks do nothing
   * until the host answers (a repeated click made a second comment, KF D8).
   */
  let savingComment: { requestId: string } | null = null;
  const setCommentSaving = (saving: { requestId: string } | null) => {
    savingComment = saving;
    popSubmit.disabled = saving !== null;
    popTextarea.readOnly = saving !== null;
    popPictures.lock(saving !== null);
    popSubmit.textContent = saving ? 'Saving…' : submitLabel;
    popover.classList.toggle('ptx-saving', saving !== null);
  };
  popover.append(
    popHeader,
    popQuote,
    popTextarea,
    popPictures.element,
    popTodo.element,
    popCommentActions,
    popReplaceSection,
  );
  if (calm) {
    // What else the selection is for in one row, then Cancel, Ask and Comment.
    const tools = document.createElement('div');
    tools.className = 'ptx-pdf-popover-actions ptx-pdf-popover-tools';
    tools.append(
      popTodo.element,
      popHighlightBtn,
      popSuggestBtn,
      popPictures.button,
      popDictateBtn,
    );
    popCommentActions.before(tools);
    popSubmit.before(popAskBtn);
  }

  // Comment drafts (KF D21): text typed in the box is never thrown away without asking. It is
  // kept per selection in the view's saved state and by the host (`pdf.draftsChanged`), drawn
  // as a pin at its place while its box is closed, and back in the box from the pin, the same
  // selection made again, or after the view reloads.
  const savedView = (transport.getState() ?? {}) as {
    commentDrafts?: { scope?: string; drafts?: unknown };
  };
  let draftScope = savedView.commentDrafts?.scope;
  let drafts: PdfCommentDraft[] = parseDrafts(savedView.commentDrafts?.drafts, parsePdfDraftAnchor);
  /** Where the open box's text is kept: its selection when last typed in. */
  let boxAnchor: PdfDraftAnchor | null = null;
  /**
   * Saves this view sent and has not heard back about. Their drafts carry the save's request ID
   * (`saving`): the host forgets them once it records the comment, even if this view closes first.
   */
  const sentSaves = new Set<string>();
  const discardPrompt = createDiscardPrompt();
  popCommentActions.after(discardPrompt.element);
  const boxShown = () => popover.style.display === 'flex';
  const hasBoxContent = () => hasDraftContent({ body: popTextarea.value, pictures: boxPictures });
  /** What is in the box, set together: its words and its pictures. */
  const setBox = (body: string, pictures: readonly CommentPicture[] = []) => {
    popTextarea.value = body;
    boxPictures = pictures;
    popPictures.forgetProblem();
  };
  /**
   * The pictures of the box as it is now, or of its draft once it is closed or on another place: a
   * picture still on its way then lands where it was added.
   */
  const picturesHere = (): PicturePlace | undefined => {
    if (!pendingSelection) return undefined;
    const anchor = pdfDraftAnchor(pendingSelection);
    const isOpen = () =>
      boxShown() &&
      pendingSelection !== null &&
      samePdfDraftAnchor(pdfDraftAnchor(pendingSelection), anchor);
    const draft = () => findDraft(drafts, anchor, samePdfDraftAnchor);
    return {
      get: () => (isOpen() ? boxPictures : (draft()?.pictures ?? [])),
      set: (pictures) => {
        if (isOpen()) {
          boxPictures = pictures;
          keepBoxDraft();
          popPictures.refresh();
          return;
        }
        const kept = { body: '', ...draft(), anchor, pictures, updatedAt: Date.now() };
        drafts = putDraft(drafts, kept, samePdfDraftAnchor);
        storeDrafts();
      },
    };
  };

  function storeDrafts(): void {
    const commentDrafts = { ...(draftScope ? { scope: draftScope } : {}), drafts };
    transport.setState({ ...((transport.getState() as object | undefined) ?? {}), commentDrafts });
    transport.postMessage({ type: 'pdf.draftsChanged', ...commentDrafts });
  }

  /** The open box's text kept as its selection's draft (an empty box keeps none). */
  function keepBoxDraft(): void {
    if (!pendingSelection || !boxShown()) return;
    const anchor = pdfDraftAnchor(pendingSelection);
    const todo = popTodo.value();
    const others = boxAnchor ? dropDraft(drafts, boxAnchor, samePdfDraftAnchor) : drafts;
    drafts = putDraft(
      others,
      {
        anchor,
        body: popTextarea.value,
        ...(todo ? { todo } : {}),
        ...(boxPictures.length > 0 ? { pictures: boxPictures } : {}),
        updatedAt: Date.now(),
        open: true,
      },
      samePdfDraftAnchor,
    );
    boxAnchor = anchor;
    storeDrafts();
  }
  popTextarea.addEventListener('input', keepBoxDraft);
  popTodo.onChange(() => keepBoxDraft());

  /** A box opening on `anchor` holds that place's draft, or nothing: never another's text. */
  function fillBoxFromDraft(anchor: PdfDraftAnchor): void {
    const draft = findDraft(drafts, anchor, samePdfDraftAnchor);
    boxAnchor = draft?.anchor ?? null;
    setBox(draft?.body ?? '', draft?.pictures);
    popTodo.set(Boolean(draft?.todo), draft?.todo?.type);
    drafts = markOpenDraft(drafts, boxAnchor, samePdfDraftAnchor);
    storeDrafts();
  }

  /** Discard: the box's text and its draft are thrown away, and the box closes. */
  function discardBox(): void {
    if (pendingSelection) {
      drafts = dropDraft(drafts, pdfDraftAnchor(pendingSelection), samePdfDraftAnchor);
    }
    if (boxAnchor) drafts = dropDraft(drafts, boxAnchor, samePdfDraftAnchor);
    boxAnchor = null;
    setBox('');
    storeDrafts();
    hidePopover();
  }

  /** Cancel or Escape: an empty box closes; typed text is not thrown away without asking. */
  function cancelBox(): void {
    if (discardPrompt.isOpen()) {
      discardPrompt.close();
      popTextarea.focus();
    } else if (savingComment || !hasBoxContent()) {
      hidePopover();
    } else {
      discardPrompt.ask(discardBox, hidePopover, popTextarea);
    }
  }

  /**
   * The host answered a save: recorded, its draft goes (unless typed on since) and its box
   * closes; failed, the draft stays as typed.
   */
  function settleDraftSave(requestId: string, saved: boolean): void {
    sentSaves.delete(requestId);
    if (saved && savingComment?.requestId === requestId) {
      // The box was read-only while saving: its text is the comment just recorded.
      setBox('');
      boxAnchor = null;
    }
    const next = settleSaving(drafts, requestId, saved);
    if (next === drafts) return;
    drafts = [...next];
    storeDrafts();
    renderPageOverlays();
  }

  /**
   * The host's drafts for the PDF shown: added to the view's own, or another PDF's instead.
   * Drafts sent with a save the host has recorded (`saved`) go, also those kept in the view's
   * state from before a reload.
   */
  function takeHostDrafts(scope: string, stored: unknown, saved?: readonly string[]): void {
    if (draftScope !== undefined && scope !== draftScope) {
      if (pendingSelection) hidePopover();
      drafts = [];
    }
    draftScope = scope;
    drafts = forgetSaved(
      mergeDrafts(drafts, parseDrafts(stored, parsePdfDraftAnchor), samePdfDraftAnchor),
      saved,
    );
    storeDrafts();
    renderPageOverlays();
    reopenOpenDraft();
  }

  /** After a reload (or reopening the view), the box that was open opens again. */
  function reopenOpenDraft(): void {
    const open = drafts.find((draft) => draft.open);
    const pState = open && renderedPages.get(open.anchor.page);
    if (!open || !pState || boxShown()) return;
    const first = pdfPtRectToViewportPx(open.anchor.rects[0]!, pState.scale);
    const area = viewport.getBoundingClientRect();
    const wrapTop = pState.wrapEl.getBoundingClientRect().top;
    viewport.scrollTop += wrapTop + first.y - area.top - viewport.clientHeight / 3;
    const wrapBox = pState.wrapEl.getBoundingClientRect();
    showPopover(wrapBox.left + first.x, wrapBox.top + first.y + first.h, open.anchor);
  }

  /** A new build on screen: each draft placed again by its words (KF D21). */
  function placeDraftsOnPages(): void {
    if (renderedPages.size === 0) return;
    const pages = new Map<number, PdfDraftPage>();
    for (const [pageNo, p] of renderedPages) {
      pages.set(pageNo, { items: p.textItems, width: p.pageWidthPt, height: p.pageHeightPt });
    }
    let moved = false;
    drafts = drafts.map((draft) => {
      const anchor = relocatePdfDraftAnchor(draft.anchor, pages);
      if (anchor === draft.anchor) return draft;
      moved = true;
      if (boxAnchor === draft.anchor) boxAnchor = anchor;
      return { ...draft, anchor };
    });
    if (pendingSelection && boxShown()) {
      const current = pdfDraftAnchor(pendingSelection);
      const placed = relocatePdfDraftAnchor(current, pages);
      if (placed !== current) {
        pendingSelection.page = placed.page;
        pendingSelection.rects = placed.rects;
        requestResolveForPending();
      }
    }
    if (moved) storeDrafts();
    renderPageOverlays();
    reopenOpenDraft();
  }

  /** A draft whose comment this view sent and is on its way (it goes when the host has it). */
  const beingSaved = (draft: PdfCommentDraft) =>
    draft.saving !== undefined && sentSaves.has(draft.saving);

  /** Drafts whose box is closed, as pins at their places: a click opens the box again. */
  function drawDraftPins(pState: RenderedPageState): void {
    for (const draft of drafts) {
      if (draft.anchor.page !== pState.pageNumber || (draft.open && boxShown())) continue;
      if (beingSaved(draft)) continue;
      const first = draft.anchor.rects[0]!;
      const at = pdfPtPointToViewportPx(draft.anchor.point ?? first, pState.scale);
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'ptx-pdf-draft-pin';
      pin.textContent = '✎ Draft';
      pin.title = `Unsent comment (click to go on): ${draftPreview(draft.body, undefined, draft.pictures?.length)}`;
      pin.style.left = `${at.x}px`;
      pin.style.top = `${at.y}px`;
      for (const type of ['mousedown', 'mouseup', 'dblclick'] as const) {
        pin.addEventListener(type, (ev) => ev.stopPropagation());
      }
      pin.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const box = pin.getBoundingClientRect();
        showPopover(box.left, box.bottom, draft.anchor);
      });
      pState.overlayEl.appendChild(pin);
    }
  }

  // Back from another app with a click on the page: the box with text is still open, and
  // typing or pasting goes on in it.
  let boxAtPress: PendingSelectionState | null = null;
  viewport.addEventListener(
    'mousedown',
    () => {
      boxAtPress = boxShown() ? pendingSelection : null;
    },
    true,
  );
  window.addEventListener('mouseup', () => {
    const box = boxAtPress;
    boxAtPress = null;
    if (box && box === pendingSelection && boxShown() && window.getSelection()?.isCollapsed) {
      popTextarea.focus({ preventScroll: true });
    }
  });

  // Cmd/Ctrl+C right after selecting words (KF D20): the box took the focus, and with it the
  // page's selection, so nothing is selected; the selected words are copied.
  const copiesSelectedWords = () =>
    popTextarea.selectionStart === popTextarea.selectionEnd &&
    Boolean(pendingSelection?.selectedText);
  popTextarea.addEventListener('beforecopy', (ev) => {
    if (copiesSelectedWords()) ev.preventDefault();
  });
  popTextarea.addEventListener('copy', (ev) => {
    if (!copiesSelectedWords() || !ev.clipboardData) return;
    ev.clipboardData.setData('text/plain', pendingSelection!.selectedText!);
    ev.preventDefault();
  });
  // Undo and redo keys in the box (and other text fields) act there, not on VS Code's editor.
  keepEditHistoryInTextFields(shell);

  // PDF context menu (the native webview menu is replaced on pages)
  const contextMenu = document.createElement('div');
  contextMenu.className = 'ptx-pdf-context-menu';
  function addContextMenuItem(
    action: string,
    label: string,
    onClick: () => void,
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.action = action;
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
  addContextMenuItem('show-doc', 'Show in Document View', () =>
    locateFromMenu('doc'),
  ).classList.add('ptx-source-only');
  addContextMenuItem('show-source', 'Show in Source', () => locateFromMenu('source')).classList.add(
    'ptx-source-only',
  );
  addContextMenuItem('find', 'Find…', () => {
    hideContextMenu();
    transport.postMessage({ type: 'pdf.find' });
  });
  const zoomFromMenu = (scale: (current: number) => number) => {
    const at = pendingContextTarget;
    hideContextMenu();
    zoomTo(scale(currentScale), at ? { clientX: at.clientX, clientY: at.clientY } : undefined);
  };
  addContextMenuItem('zoom-in', 'Zoom In', () => zoomFromMenu((s) => stepZoom(s, 1)));
  addContextMenuItem('zoom-out', 'Zoom Out', () => zoomFromMenu((s) => stepZoom(s, -1)));
  addContextMenuItem('menu-fit-width', 'Fit Width', () => {
    hideContextMenu();
    zoomToFit('width');
  });
  addContextMenuItem('menu-fit-page', 'Fit Page', () => {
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
  // A PDF PalimTeX did not build belongs to no project's versions: none in reader mode.
  addContextMenuItem('checkpoint', 'Add Checkpoint…', () => {
    hideContextMenu();
    transport.postMessage({ type: 'pdf.addCheckpoint' });
  }).classList.add('ptx-source-only');
  addContextMenuItem('settings', 'PalimTeX Settings…', () => {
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
  // The next click ends a place shown for a moment (KF D10).
  viewport.addEventListener('pointerdown', clearRevealBox);
  if (calm) {
    // A click on the page away from any mark lets go of the one chosen, its handles with it.
    viewport.addEventListener('click', (ev) => {
      if (!activeFocusId || (ev.target as HTMLElement).closest('[data-pin-id], .ptx-pdf-handle')) {
        return;
      }
      activeFocusId = null;
      renderPageOverlays();
    });
  }

  shell.append(toolbar, versionBanner, banner, workspace, popover, contextMenu, historyPanel);
  versionBanner.after(failureBanner);
  shell.append(changeCard);
  // A click elsewhere closes a mark's card; a mark gone from the PDF (accepted, rejected) too.
  viewport.addEventListener('pointerdown', (ev) => {
    if (!changeCard.contains(ev.target as Node)) hideChangeCard();
  });

  /** Redline against this version: the current Original text compared with `what`. */
  function redlineAgainstButton(against: string, what: string): HTMLButtonElement {
    const vs = document.createElement('button');
    vs.textContent = 'Redline against';
    vs.title = `Redline against this version: mark every change in the current text since ${what} (a Redline PDF)`;
    vs.addEventListener('click', (event) => {
      event.stopPropagation();
      setHistoryOpen(false);
      transport.postMessage({ type: 'pdf.redlineAgainst', against });
    });
    return vs;
  }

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
          badge.className = `ptx-pdf-history-badge badge-${label.toLowerCase().split(/[ ,]/)[0]}`;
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
        // An Original PDF can be kept, with its text, as a named checkpoint.
        if (versionState.mode === 'canonical' && row.openable && !row.checkpoint) {
          const save = document.createElement('button');
          save.textContent = 'Save as checkpoint';
          save.title = 'Keep this PDF with its text and figures under a name (pins it)';
          save.addEventListener('click', (event) => {
            event.stopPropagation();
            transport.postMessage({ type: 'pdf.saveBuildAsCheckpoint', buildId: row.buildId });
          });
          item.append(save);
        }
        if (row.redlineAgainst) {
          item.append(redlineAgainstButton(row.redlineAgainst, 'this build'));
        }
        if (row.openable) {
          item.addEventListener('click', () => {
            setHistoryOpen(false);
            transport.postMessage({ type: 'pdf.openBuild', buildId: row.buildId });
          });
        }
        historyList.appendChild(item);
      }
    }
    // The document's checkpoints: open the PDF kept with each, or compile its text again.
    const checkpoints = checkpointRows(versionState.checkpoints ?? [], new Date());
    if (checkpoints.length > 0) {
      const heading = document.createElement('div');
      heading.className = 'ptx-pdf-history-date';
      heading.textContent = 'Checkpoints';
      heading.title =
        'Named versions kept with their text, figures and Original PDF until deleted.';
      historyList.appendChild(heading);
    }
    for (const checkpoint of checkpoints) {
      const item = document.createElement('div');
      item.className = 'ptx-pdf-history-row ptx-pdf-checkpoint';
      item.classList.toggle('current', checkpoint.buildId === versionState.displayedBuildId);
      item.title = checkpoint.title;
      const name = document.createElement('span');
      name.className = 'ptx-pdf-history-time ptx-pdf-checkpoint-name';
      name.textContent = checkpoint.name;
      const day = document.createElement('span');
      day.className = 'ptx-pdf-history-notes';
      day.textContent = checkpoint.pdfLabel
        ? `${checkpoint.dayLabel} · ${checkpoint.pdfLabel}`
        : checkpoint.dayLabel;
      const badges = document.createElement('span');
      badges.className = 'ptx-pdf-history-badges';
      for (const label of checkpoint.badges) {
        const badge = document.createElement('span');
        badge.className = `ptx-pdf-history-badge badge-${label.toLowerCase()}`;
        badge.textContent = label;
        badges.appendChild(badge);
      }
      const rebuild = document.createElement('button');
      rebuild.textContent = 'Rebuild this version';
      rebuild.title = `Compile the text of “${checkpoint.name}” as an Original PDF`;
      rebuild.addEventListener('click', (event) => {
        event.stopPropagation();
        setHistoryOpen(false);
        transport.postMessage({
          type: 'pdf.rebuildVersion',
          snapshotId: checkpoint.snapshotId,
          checkpointId: checkpoint.checkpointId,
        });
      });
      item.append(
        name,
        badges,
        day,
        rebuild,
        redlineAgainstButton(checkpoint.redlineAgainst, `the checkpoint “${checkpoint.name}”`),
      );
      if (checkpoint.openable && checkpoint.buildId) {
        const buildId = checkpoint.buildId;
        item.classList.add('openable');
        item.addEventListener('click', () => {
          setHistoryOpen(false);
          transport.postMessage({ type: 'pdf.openBuild', buildId });
        });
      }
      historyList.appendChild(item);
    }
    // The document's daily text versions: any of them can be compiled again.
    const versions = textVersionRows(versionState.textVersions ?? [], new Date());
    if (versions.length > 0) {
      const heading = document.createElement('div');
      heading.className = 'ptx-pdf-history-date';
      heading.textContent = 'Daily text versions';
      heading.title =
        "The document's text and figures as they were at the end of each day it was edited.";
      historyList.appendChild(heading);
    }
    for (const version of versions) {
      const item = document.createElement('div');
      item.className = 'ptx-pdf-history-row ptx-pdf-text-version';
      const day = document.createElement('span');
      day.className = 'ptx-pdf-history-time';
      day.textContent = version.label;
      day.title = version.date;
      const rebuild = document.createElement('button');
      rebuild.textContent = 'Rebuild this version';
      rebuild.title = `Compile the text version of ${version.date} as an Original PDF`;
      rebuild.addEventListener('click', (event) => {
        event.stopPropagation();
        setHistoryOpen(false);
        transport.postMessage({
          type: 'pdf.rebuildVersion',
          snapshotId: version.snapshotId,
          date: version.date,
        });
      });
      item.append(
        day,
        rebuild,
        redlineAgainstButton(version.date, `the text version of ${version.date}`),
      );
      historyList.appendChild(item);
    }
  }

  function renderVersionState(): void {
    const enabled = versionState?.enabled === true;
    historyBtn.style.display = enabled ? '' : 'none';
    const make = describeMakeOriginal(versionState);
    makeOriginalBtn.style.display = make.shown ? '' : 'none';
    makeOriginalBtn.disabled = !make.enabled;
    makeOriginalBtn.title = make.title;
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
      status.action === 'openLatest'
        ? 'Open Latest PDF'
        : status.action === 'history'
          ? 'See earlier changes'
          : 'Recompile PDF';
    versionBannerAction.onclick = () => {
      if (status.action === 'history') {
        setHistoryOpen(true);
        return;
      }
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
    const problem = halfPairMessage(res.rawLatex, latex);
    if (problem) {
      popReplaceWarning.textContent = problem;
      popReplaceWarning.hidden = false;
      placeBox();
      replaceEditor.focus();
      return;
    }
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
    onChange: (latex, changed) => {
      popReplaceBtn.disabled = !changed;
      if (!popReplaceWarning.hidden) {
        const next = halfPairMessage(pendingSelection?.resolved?.rawLatex ?? '', latex);
        popReplaceWarning.textContent = next ?? '';
        popReplaceWarning.hidden = !next;
        placeBox();
      }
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
    popReplaceWarning.textContent = '';
    popReplaceWarning.hidden = true;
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
      // Found only the passage around the words (KF D51): never offered to replace whole.
      popReplaceStatus.textContent =
        resolved.relPath && resolved.from !== undefined && resolved.status !== 'pdf_only'
          ? `Only the passage around these words was found in ${resolved.relPath} (${Math.round(resolved.confidence * 100)}%), not the words — select them again, or use Comment above.`
          : 'PDF-only (no unique LaTeX match) — use Comment / Ask Agent above.';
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

  /** Close the box; what is typed in it stays as its selection's draft (KF D21). */
  function hidePopover(): void {
    keepBoxDraft();
    popover.style.display = 'none';
    discardPrompt.close();
    if (boxAnchor || drafts.some((draft) => draft.open)) {
      drafts = markOpenDraft(drafts, null, samePdfDraftAnchor);
      boxAnchor = null;
      storeDrafts();
    }
    // A save still waiting goes on; this box is closed, so its answer only clears it.
    if (savingComment) setCommentSaving(null);
    setBox('');
    popTodo.set(false);
    replaceEditor.clear();
    popReplaceEditorHost.style.display = 'none';
    popReplaceWarning.textContent = '';
    popReplaceWarning.hidden = true;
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

  /** Where a selection, a drawn box or a point is on screen now. */
  function wordsOnScreen(
    sel: Pick<PendingSelectionState, 'page' | 'rects' | 'isPointSelection' | 'point'>,
  ): ScreenBox | undefined {
    const pState = renderedPages.get(sel.page);
    const rects =
      sel.isPointSelection && sel.point
        ? [{ x: sel.point.x - 6, y: sel.point.y - 6, w: 12, h: 12 }]
        : sel.rects;
    if (!pState || rects.length === 0) return undefined;
    const page = pState.wrapEl.getBoundingClientRect();
    const box = boundsOf(rects.map((rect) => pdfPtRectToViewportPx(rect, pState.scale)));
    return { ...box, x: page.left + box.x, y: page.top + box.y };
  }

  /** What the open box is about, on screen when it opened. */
  let boxWords: ScreenBox | null = null;
  /** Whole inside the view beside its words, again when it grows (its editor loads later). */
  function placeBox(): void {
    if (!boxWords) return;
    const { left, top } = placeBubble(
      boxWords,
      { w: popover.offsetWidth, h: popover.offsetHeight },
      { w: window.innerWidth, h: window.innerHeight },
    );
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
  }
  new ResizeObserver(() => {
    if (boxShown()) placeBox();
  }).observe(popover);

  function showPopover(
    clientX: number,
    clientY: number,
    sel: Omit<PendingSelectionState, 'requestId' | 'resolved'>,
  ): void {
    hideContextMenu();
    // An open box closes first: its text stays as a draft (a pin at its place) and a save still
    // waiting goes on. This box holds its own selection's draft, or nothing (KF D21).
    if (pendingSelection) hidePopover();
    if (!sel.isPointSelection) lastSelection = { ...sel };
    pendingSelection = {
      ...sel,
      requestId: '',
    };
    fillBoxFromDraft(pdfDraftAnchor(sel));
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
    // Words are asked about: a point or a picture has none.
    popAskBtn.style.display = sel.selectedText ? '' : 'none';
    popReplaceSection.style.display = sel.isPointSelection ? 'none' : 'flex';
    setSuggesting(false);
    // Under the words, not over them; with no page to measure, at the cursor.
    boxWords = wordsOnScreen(sel) ?? { x: clientX, y: clientY, w: 1, h: 1 };
    popover.style.display = 'flex';
    placeBox();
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

  const askFromBox = () => {
    if (!pendingSelection?.selectedText || savingComment) return;
    const question = popTextarea.value.trim();
    transport.postMessage({
      type: 'pdf.ask',
      page: pendingSelection.page,
      rects: pendingSelection.rects,
      selectedText: pendingSelection.selectedText,
      isRegionSelection: pendingSelection.isRegionSelection,
      ...(question ? { question } : {}),
      ...(boxPictures.length > 0 ? { pictures: boxPictures } : {}),
    });
    // What was typed goes along into the message: it is no comment's draft any more.
    discardBox();
  };
  popAskBtn.addEventListener('click', () => popPictures.whenReady(askFromBox));

  popCancel.addEventListener('click', cancelBox);
  const saveBox = () => {
    if (!pendingSelection || savingComment) return;
    const body = popTextarea.value.trim();
    const todo = popTodo.value();
    if (popTodo.missingWords() || (!hasBoxContent() && !todo?.type)) return;
    // The box stays, saying Saving…, until the host answers (`pdf.commentSaved`).
    const requestId = `comment-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    keepBoxDraft();
    // The draft goes to the host marked with the save before the save itself (KF D21).
    drafts = markSaving(drafts, pdfDraftAnchor(pendingSelection), samePdfDraftAnchor, requestId);
    sentSaves.add(requestId);
    storeDrafts();
    setCommentSaving({ requestId });
    transport.postMessage({
      requestId,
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
      ...(boxPictures.length > 0 ? { pictures: boxPictures } : {}),
    });
  };
  popSubmit.addEventListener('click', () => popPictures.whenReady(saveBox));

  popReplaceBtn.addEventListener('click', submitDeterministicReplace);

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (historyPanel.style.display === 'flex') {
        setHistoryOpen(false);
      } else if (pendingContextTarget) {
        hideContextMenu();
      } else if (pendingSelection) {
        cancelBox();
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

  /** A press on a comment's or a new selection's start or end handle. */
  function startHandleDrag(
    ev: PointerEvent,
    grabbed: {
      target: 'draft' | 'comment';
      commentId?: string;
      page: number;
      side: 'start' | 'end';
      isRegionSelection: boolean;
      rects: PdfRect[];
      text?: string;
    },
  ): void {
    ev.preventDefault();
    ev.stopPropagation();
    const first = grabbed.rects[0]!;
    const last = grabbed.rects[grabbed.rects.length - 1]!;
    const isStart = grabbed.side === 'start';
    const movingEdgePt = grabbed.isRegionSelection
      ? isStart
        ? { x: first.x, y: first.y }
        : { x: first.x + first.w, y: first.y + first.h }
      : isStart
        ? { x: first.x, y: first.y + first.h / 2 }
        : { x: last.x + last.w, y: last.y + last.h / 2 };
    draggingHandle = {
      target: grabbed.target,
      ...(grabbed.commentId ? { commentId: grabbed.commentId } : {}),
      page: grabbed.page,
      side: grabbed.side,
      isRegionSelection: grabbed.isRegionSelection,
      fixedEdgePt: isStart
        ? { x: last.x + last.w, y: last.y + last.h / 2 }
        : { x: first.x, y: first.y + first.h / 2 },
      movingEdgePt,
      downAt: { x: ev.clientX, y: ev.clientY },
      moved: false,
      origRect: first,
      previewRects: [...grabbed.rects],
      ...(grabbed.text ? { previewText: grabbed.text } : {}),
    };
  }

  // Pointed at, a mark says who and what in a note under it (the calm look; else its tooltip).
  const peek = document.createElement('div');
  peek.className = 'ptx-pdf-peek';
  peek.setAttribute('role', 'note');
  if (calm) {
    shell.append(peek);
    viewport.addEventListener('scroll', () => hidePeek());
    viewport.addEventListener('pointerdown', () => hidePeek());
    // One that unfolds can be pointed at itself.
    peek.addEventListener('mouseenter', () => clearTimeout(peekTimer));
    peek.addEventListener('mouseleave', leavePeek);
  }
  let peekTimer: ReturnType<typeof setTimeout> | undefined;
  let peekFor: string | undefined;
  /** The review sidebar is in sight: the comment chosen there says itself (KF D98). */
  let reviewShown = false;
  const marksOf = (id: string) =>
    viewport.querySelectorAll<HTMLElement>(`[data-pin-id="${CSS.escape(id)}"]`);

  function hidePeek(): void {
    clearTimeout(peekTimer);
    if (peekFor) for (const el of marksOf(peekFor)) el.classList.remove('hover');
    peekFor = undefined;
    peek.classList.remove('shown', 'unfolds');
  }

  /** The pointer left the mark or its note: time to come back, or to cross from one to the other. */
  function leavePeek(): void {
    clearTimeout(peekTimer);
    peekTimer = setTimeout(hidePeek, peek.classList.contains('unfolds') ? 300 : 80);
  }

  function showPeek(pin: PdfOverlayPin, open = false): void {
    const marks = [...marksOf(pin.id)].map((el) => el.getBoundingClientRect());
    if (marks.length === 0 || boxShown() || changeCardFor) return;
    if (reviewShown && isChosen(pin)) return;
    const fill = (unfolded: boolean) => {
      const content = peekContent(pin, {
        open: unfolded,
        toggle: () => showPeek(pin, !unfolded),
      });
      peek.replaceChildren(...content);
      peek.classList.toggle('shown', content.length > 0);
      peek.classList.toggle('unfolds', peek.querySelector('button') !== null);
      return peek.offsetHeight;
    };
    const unfolded = fill(true);
    const h = fill(open);
    if (h === 0) return;
    const { left, top } = placeUnfolding(
      boundsOf(marks.map((r) => ({ x: r.left, y: r.top, w: r.width, h: r.height }))),
      { w: peek.offsetWidth, h, unfolded },
      { w: window.innerWidth, h: window.innerHeight },
    );
    peek.style.left = `${left}px`;
    peek.style.top = `${top}px`;
    // What came last is what was read: the rest is above it.
    if (open) peek.scrollTop = peek.scrollHeight;
  }

  function describePin(el: HTMLElement, pin: PdfOverlayPin): void {
    if (!calm) {
      el.title = pinPreview(pin);
      return;
    }
    el.setAttribute('aria-label', pinPreview(pin));
    el.addEventListener('mouseenter', () => {
      if (peekFor === pin.id) return clearTimeout(peekTimer);
      hidePeek();
      peekFor = pin.id;
      for (const mark of marksOf(pin.id)) mark.classList.add('hover');
      peekTimer = setTimeout(() => showPeek(pin), PEEK_AFTER_MS);
    });
    // Between two lines of one passage the pointer is off its marks for a moment.
    el.addEventListener('mouseleave', leavePeek);
  }

  function renderPageOverlays(pageNum?: number): void {
    hidePeek();
    const grouped = groupOverlaysByPage(currentOverlays);
    // A comment answered by a change marked on the PDF: the change's mark stands for both.
    const answered = new Set(
      currentOverlays.flatMap((pin) => (pin.change?.answers ?? []).map((a) => a.commentId)),
    );
    const pages =
      pageNum !== undefined
        ? [renderedPages.get(pageNum)].filter(Boolean)
        : [...renderedPages.values()];
    for (const pState of pages) {
      if (!pState) continue;
      pState.overlayEl.innerHTML = '';

      // 1. Saved comment & revision pins (none while the marks are hidden, KF D50)
      const pins = marksHidden ? [] : (grouped.get(pState.pageNumber) ?? []);
      const chosenChanges = pins.filter((pin) => pin.change && isChosen(pin));
      // Words two changes are on have one even tint (KF D131); a deletion's mark is none.
      const boxesOf = new Map<PdfOverlayPin, PinBox[]>();
      const tinted = pins
        .filter((pin) => pin.kind === 'revision' && !pin.isPoint && pin.change?.kind !== 'delete')
        .flatMap((pin) => {
          const [rects, chosen] = [pinPlace(pin), isChosen(pin)];
          const by = pin.change?.writers?.by;
          // Words others put in it have their own colours (KF D132), its writer's all around them.
          const others = othersWords(pin).flatMap(({ text, by: other }) => {
            const found = narrowRectsToQuote(pState.textItems, pState.pageWidthPt, rects, text);
            return found ? [{ pin, rects: found, chosen, by: other }] : [];
          });
          return [...others, { pin, rects, chosen, by }];
        });
      for (const [{ pin, by }, boxes] of evenTints(tinted)) {
        boxesOf.set(pin, [...(boxesOf.get(pin) ?? []), ...boxes.map((box) => ({ ...box, by }))]);
      }
      for (const pin of pins) {
        // A change opened on its comment's card: on the words of both, its mark lights them alone.
        const stoodInFor = chosenChanges.some(
          (change) =>
            change.change?.answers?.some((answer) => answer.commentId === pin.id) &&
            overlapping(pinPlace(change), pinPlace(pin)),
        );
        const chosen = isChosen(pin) && !stoodInFor;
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
          dot.className = `ptx-pdf-point-pin${chosen ? ' pulse' : ''}${todoPinClass(pin)}`;
          dot.style.left = `${ptPx.x}px`;
          dot.style.top = `${ptPx.y}px`;
          describePin(dot, pin);
          const tag = document.createElement('span');
          tag.className = 'ptx-pdf-pin-tag';
          tag.textContent = pinTagText(pin);
          dot.appendChild(tag);
          dot.dataset.pinId = pin.id;
          dot.addEventListener('click', (ev) => {
            ev.stopPropagation();
            focusPin(pin, ev);
          });
          dot.addEventListener('dblclick', (ev) => editPinInSidebar(pin, ev));
          pState.overlayEl.appendChild(dot);
          continue;
        }

        const struckBy = pin.change?.writers?.struck?.[0]?.by ?? pin.change?.writers?.by;
        const boxes = boxesOf.get(pin) ?? rects.map((rect): PinBox => ({ rect, by: struckBy }));
        boxes.forEach(({ rect, under, by }, idx) => {
          const px = pdfPtRectToViewportPx(rect, pState.scale);
          const box = document.createElement('div');
          box.className = `ptx-pdf-pin-box ${pin.kind} ${pin.anchorStatus ?? ''}${todoPinClass(pin)}${pin.change ? ` change-${pin.change.kind}` : ''}`;
          if (under) box.classList.add('under');
          if (by) box.classList.add(writerClass(by));
          if (chosen) box.classList.add('pulse');
          if (pin.kind === 'comment' && answered.has(pin.id)) box.classList.add('answered');
          box.style.left = `${px.x}px`;
          box.style.top = `${px.y}px`;
          box.style.width = `${Math.max(8, px.w)}px`;
          box.style.height = `${Math.max(8, px.h)}px`;
          describePin(box, pin);
          if (idx === 0 && pin.kind !== 'highlight') {
            const tag = document.createElement('span');
            tag.className = 'ptx-pdf-pin-tag';
            tag.textContent = pinTagText(pin);
            box.appendChild(tag);
          }
          box.dataset.pinId = pin.id;
          box.addEventListener('dblclick', (ev) => editPinInSidebar(pin, ev));
          box.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if ((ev.metaKey || ev.ctrlKey) && pin.relPath) {
              activeFocusId = pin.id;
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
            focusPin(pin, ev);
          });
          pState.overlayEl.appendChild(box);
        });

        // Draggable start & end handles on active comment
        if (pin.kind === 'comment' && activeFocusId === pin.id && pxRects.length > 0) {
          const isRegion = Boolean(pin.anchorStatus === 'pdf_only' && rects.length === 1);
          const grab = (side: 'start' | 'end') => (ev: PointerEvent) =>
            startHandleDrag(ev, {
              target: 'comment',
              commentId: pin.id,
              page: pState.pageNumber,
              side,
              isRegionSelection: isRegion,
              rects,
            });
          const startHandle = createHandleElement('start', pxRects[0]!, grab('start'));
          const endHandle = createHandleElement('end', pxRects[pxRects.length - 1]!, grab('end'));
          pState.overlayEl.append(startHandle, endHandle);
        }
      }

      const outline = (rects: readonly PdfRect[], className: string): void => {
        for (const rect of rects) {
          const px = pdfPtRectToViewportPx(rect, pState.scale);
          const box = document.createElement('div');
          box.className = className;
          box.style.left = `${px.x - 2}px`;
          box.style.top = `${px.y - 2}px`;
          box.style.width = `${Math.max(8, px.w) + 4}px`;
          box.style.height = `${Math.max(8, px.h) + 4}px`;
          pState.overlayEl.appendChild(box);
        }
      };
      // Lit places with no mark to light: resolved or settled, or every one while marks are hidden.
      for (const place of [...unmarkedPlaces, ...(marksHidden ? currentOverlays : [])]) {
        if (place.page === pState.pageNumber && isLit(place.id)) {
          outline(pinPlace(place), 'ptx-pdf-lit-box');
        }
      }
      // A resolved item's place, shown for a moment (no pin: KF D10).
      if (revealBox?.page === pState.pageNumber) outline(revealBox.rects, 'ptx-pdf-reveal-box');

      drawDraftPins(pState);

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
          const isRegion = pendingSelection.isRegionSelection;
          const grab = (side: 'start' | 'end') => (ev: PointerEvent) =>
            startHandleDrag(ev, {
              target: 'draft',
              page: pState.pageNumber,
              side,
              isRegionSelection: isRegion,
              rects: draftRects,
              ...(pendingSelection?.selectedText ? { text: pendingSelection.selectedText } : {}),
            });
          const startHandle = createHandleElement('start', pxRects[0]!, grab('start'));
          const endHandle = createHandleElement('end', pxRects[pxRects.length - 1]!, grab('end'));
          pState.overlayEl.append(startHandle, endHandle);
        }
      }
    }
  }

  window.addEventListener('pointermove', (ev) => {
    if (!draggingHandle) return;
    const pState = renderedPages.get(draggingHandle.page);
    if (!pState) return;
    const dx = ev.clientX - draggingHandle.downAt.x;
    const dy = ev.clientY - draggingHandle.downAt.y;
    if (!draggingHandle.moved && Math.hypot(dx, dy) < HANDLE_SLIP_PX) return;
    draggingHandle.moved = true;
    const edge = draggingHandle.movingEdgePt;
    const pointerPt = {
      x: Math.max(0, Math.min(pState.pageWidthPt, edge.x + dx / pState.scale)),
      y: Math.max(0, Math.min(pState.pageHeightPt, edge.y + dy / pState.scale)),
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
    // A click or a slip on a handle changes nothing (KF D33).
    if (!finished.moved) return;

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
    if (!pin.approximate) return pin.rects;
    if (!pin.quote) return orderLineBoxes(pin.rects);
    const key = `${pin.page}|${pin.quote}|${JSON.stringify(pin.rects)}`;
    let rects = preciseRectCache.get(key);
    if (!rects) {
      rects =
        narrowRectsToQuote(pState.textItems, pState.pageWidthPt, pin.rects, pin.quote) ??
        findQuoteOnPage(pState.textItems, pState.pageWidthPt, pin.quote) ??
        orderLineBoxes(pin.rects);
      preciseRectCache.set(key, rects);
    }
    return rects;
  }

  /** Where a pin is drawn, in PDF points: its boxes, or a small box around its point. */
  function pinPlace(pin: PdfOverlayPin): PdfRect[] {
    if (pin.isPoint && pin.point) return [{ x: pin.point.x - 6, y: pin.point.y - 6, w: 12, h: 12 }];
    const pState = renderedPages.get(pin.page);
    const rects = pState ? preciseRects(pin, pState) : pin.rects;
    // A pin with no boxes is drawn at the page's corner.
    return rects.length > 0 ? rects : [{ x: 36, y: 36, w: 28, h: 14 }];
  }

  /**
   * Show a pin on its page and mark it (a card clicked in the sidebar, or Show in PDF). An item
   * with no pin (resolved, or a settled suggestion), or any while the marks are hidden (KF D50),
   * has its place outlined for a moment instead.
   */
  function scrollToPagePin(page: number, id?: string, rects?: PdfRect[]): void {
    if (id && !marksHidden) activeFocusId = id;
    if (revealTimer) clearTimeout(revealTimer);
    revealTimer = null;
    const pin = id ? currentOverlays.find((p) => p.id === id && p.page === page) : undefined;
    const place = !pin ? rects : marksHidden ? pinPlace(pin) : undefined;
    revealBox = place && place.length > 0 ? { page, rects: place } : null;
    renderPageOverlays();
    const pState = renderedPages.get(page);
    if (!pState) return;
    const pinEl = id
      ? pState.overlayEl.querySelector<HTMLElement>(`[data-pin-id="${CSS.escape(id)}"]`)
      : null;
    const outline = pState.overlayEl.querySelector<HTMLElement>('.ptx-pdf-reveal-box');
    // The pin stays marked, every line of it: while its card is open, or until another is chosen.
    (pinEl ?? outline ?? pState.wrapEl).scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (revealBox) revealTimer = setTimeout(clearRevealBox, 2000);
  }

  /**
   * Clicking a pin marks it (with drag handles on a comment) and shows its card in the review
   * sidebar. The second click of a double-click sends nothing: the double-click does.
   */
  function focusPin(pin: PdfOverlayPin, ev: MouseEvent): void {
    activeFocusId = pin.id;
    renderPageOverlays();
    if (ev.detail > 1) return;
    reviewShown = true; // This brings it up; the host says when it goes again.
    transport.postMessage({ type: 'pdf.revealCard', id: pin.id, kind: pin.kind });
    if (pin.change) showChangeCard(pin, ev);
  }

  /** A suggestion mark's card (KF D22): what it changes, the comments it answers, Accept, Reject. */
  function showChangeCard(pin: PdfOverlayPin, ev: MouseEvent): void {
    const card = describeChangeMark(pin);
    if (!card) return;
    changeCardFor = pin.id;
    changeCard.replaceChildren();
    const title = document.createElement('strong');
    title.textContent = calm ? pin.label.trim() || 'Suggested change' : card.title;
    changeCard.append(title);
    if (calm && pin.change) changeCard.append(changeWords(pin.change));
    for (const line of calm ? [] : card.lines) {
      const row = document.createElement('div');
      row.className = 'ptx-pdf-change-line';
      row.textContent = line;
      changeCard.append(row);
    }
    for (const answer of card.answers) {
      const row = document.createElement('div');
      row.className = 'ptx-pdf-change-answer';
      row.textContent = `Answers ${answer}`;
      changeCard.append(row);
    }
    if (pin.change?.alsoOthers) {
      const row = document.createElement('div');
      row.className = 'ptx-pdf-change-answer';
      row.textContent = 'Also changes other places, listed on its card in Review';
      changeCard.append(row);
    }
    const actions = document.createElement('div');
    actions.className = 'ptx-pdf-change-actions';
    for (const [label, action] of [
      ['Accept', 'accept'],
      ['Reject', 'reject'],
    ] as const) {
      const button = document.createElement('button');
      button.textContent = label;
      button.dataset.action = action;
      button.addEventListener('click', () => {
        transport.postMessage({ type: 'pdf.reviewSuggestion', revisionId: pin.id, action });
        hideChangeCard();
      });
      actions.append(button);
    }
    changeCard.append(actions);
    changeCard.style.display = 'flex';
    if (calm) {
      const marks = [...marksOf(pin.id)].map((el) => el.getBoundingClientRect());
      const at = placeBubble(
        boundsOf(marks.map((r) => ({ x: r.left, y: r.top, w: r.width, h: r.height }))),
        { w: changeCard.offsetWidth, h: changeCard.offsetHeight },
        { w: window.innerWidth, h: window.innerHeight },
      );
      changeCard.style.left = `${at.left}px`;
      changeCard.style.top = `${at.top}px`;
      return;
    }
    const left = Math.min(ev.clientX + 8, window.innerWidth - changeCard.offsetWidth - 8);
    const top = Math.min(ev.clientY + 8, window.innerHeight - changeCard.offsetHeight - 8);
    changeCard.style.left = `${Math.max(8, left)}px`;
    changeCard.style.top = `${Math.max(8, top)}px`;
  }

  function hideChangeCard(): void {
    changeCardFor = undefined;
    changeCard.style.display = 'none';
  }

  /** Double-clicking a comment's pin opens its editor on its card in the review sidebar. */
  function editPinInSidebar(pin: PdfOverlayPin, ev: MouseEvent): void {
    if (pin.kind !== 'comment') return;
    ev.stopPropagation();
    transport.postMessage({ type: 'pdf.revealCard', id: pin.id, kind: pin.kind, edit: true });
  }

  /** Rendered pages' positions inside the viewport, which their offsets are measured from. */
  function pageGeometry(): PageBox[] {
    return [...viewport.querySelectorAll<HTMLElement>('.ptx-pdf-page-wrap')].map((el) => ({
      top: el.offsetTop,
      height: el.offsetHeight,
    }));
  }

  let renderGeneration = 0;
  let rendering = false;
  let pendingScrollTo: { page: number; id?: string; rects?: PdfRect[] } | null = null;

  const isDrawn = (page: number) => {
    const pState = renderedPages.get(page);
    return Boolean(pState?.canvas || pState?.failed);
  };

  /** Make one page's picture and put it on the page, whole; not when it is stopped meanwhile. */
  async function drawPage(pState: RenderedPageState): Promise<void> {
    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 2));
    const vp = pState.page.getViewport({ scale: pState.scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = `${Math.floor(vp.width)}px`;
    canvas.style.height = `${Math.floor(vp.height)}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      pState.failed = true;
      return;
    }
    pState.drawing = pState.page.render({
      canvasContext: ctx,
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    });
    try {
      await pState.drawing.promise;
      pState.canvas = canvas;
      pState.wrapEl.prepend(canvas);
    } catch (error) {
      canvas.width = 0;
      if (!(error instanceof RenderingCancelledException)) pState.failed = true;
    } finally {
      pState.drawing = undefined;
    }
  }

  /** Give a page's picture up, its memory now and not when the browser gets to it. */
  function dropPage(pState: RenderedPageState): void {
    pState.drawing?.cancel();
    if (!pState.canvas) return;
    pState.canvas.remove();
    pState.canvas.width = 0;
    pState.canvas = undefined;
  }

  let drawingPages = false;

  /**
   * Draw the pages near the view, one after another and the nearest first, and give up those far
   * from it (KF D100). Runs once: what is near is asked again after each page.
   */
  async function drawNearPages(): Promise<void> {
    // Out of sight (another tab in front) everything stays as it is.
    if (drawingPages || viewport.clientHeight === 0) return;
    drawingPages = true;
    try {
      for (;;) {
        const { draw, drop } = nearView();
        for (const page of drop) dropPage(renderedPages.get(page)!);
        const next = draw[0] !== undefined && renderedPages.get(draw[0]);
        if (!next) return;
        await drawPage(next);
      }
    } finally {
      drawingPages = false;
    }
  }

  const nearView = () =>
    pageWindow(pageGeometry(), { top: viewport.scrollTop, height: viewport.clientHeight }, (page) =>
      isDrawn(page),
    );

  let nearTimer: number | undefined;
  /** The view moved or changed its size. */
  function viewMoved(): void {
    nearTimer ??= requestAnimationFrame(() => {
      nearTimer = undefined;
      if (viewport.clientHeight === 0) return;
      // Scrolled past the page being drawn: the one now in view goes first.
      const wanted = new Set(nearView().draw);
      for (const [page, pState] of renderedPages)
        if (pState.drawing && !wanted.has(page)) pState.drawing.cancel();
      void drawNearPages();
    });
  }
  viewport.addEventListener('scroll', viewMoved);
  new ResizeObserver(viewMoved).observe(viewport);

  /**
   * Lay every page out off-screen, with its words, draw those that will be in view, and swap them
   * all in at the end, so the old pages stay visible meanwhile and the reader keeps their place
   * (P4). The pages around follow (KF D100). A newer render abandons this one.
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

    if (followsWidth && viewport.clientWidth > 0) {
      const first = await doc.getPage(1);
      if (superseded()) return;
      currentScale = openZoom(viewport.clientWidth, first.getViewport({ scale: 1 }).width);
      syncToolbarState();
    }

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

      const textLayerDiv = document.createElement('div');
      textLayerDiv.className = 'textLayer';
      textLayerDiv.style.width = `${Math.floor(vp.width)}px`;
      textLayerDiv.style.height = `${Math.floor(vp.height)}px`;

      const overlayLayer = document.createElement('div');
      overlayLayer.className = 'ptx-pdf-overlay-layer';

      wrap.append(textLayerDiv, overlayLayer);
      wraps.push(wrap);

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
        page,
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
        // A new selection starts: an empty or saving box closes; one with text stays until
        // another box opens (its text is then kept as a draft, KF D21).
        if (pendingSelection && (savingComment || !hasBoxContent())) {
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

    // Drawn before they are swapped in: what will be in view.
    const { paddingTop, rowGap } = getComputedStyle(viewport);
    const boxes = laidOutPages(
      wraps.map((wrap) => parseFloat(wrap.style.height)),
      { top: parseFloat(paddingTop) || 0, gap: parseFloat(rowGap) || 0 },
    );
    const top = scrollTarget?.top ?? (anchor ? scrollTopForAnchor(boxes, anchor) : 0);
    // A view still out of sight is taken to be as high as a page.
    const height = viewport.clientHeight || (boxes[0]?.height ?? 0);
    for (const pageNo of pagesInView(boxes, { top, height })) {
      await drawPage(nextPages.get(pageNo)!);
      if (superseded()) return;
    }

    // Swap in the new pages and put the reader back where they were.
    viewport.replaceChildren(...wraps);
    for (const old of renderedPages.values()) dropPage(old);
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
    if (queued) scrollToPagePin(queued.page, queued.id, queued.rects);
    void drawNearPages();
  }

  /** Zoom keeping the content under `anchor` (the cursor, else the viewport centre) in place. */
  function zoomTo(nextScale: number, anchor?: { clientX: number; clientY: number }): void {
    const scale = clampZoom(nextScale);
    followsWidth = false;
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
  zoomFitWidthBtn.addEventListener('click', () => {
    zoomToFit('width');
    followsWidth = opensAtWidth;
  });
  zoomFitPageBtn.addEventListener('click', () => zoomToFit('page'));

  if (opensAtWidth) {
    let width = viewport.offsetWidth;
    let timer: ReturnType<typeof setTimeout> | undefined;
    new ResizeObserver(() => {
      if (viewport.offsetWidth === width) return;
      width = viewport.offsetWidth;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (followsWidth) void renderPdfPages(true);
      }, 120);
    }).observe(viewport);
  }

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
    takeOverlays(msg.overlays);
    statusSpan.textContent = statusWords(msg.compileStatus ?? '');

    if (msg.nonFatalError) {
      bannerText.textContent = msg.nonFatalError;
      banner.style.display = 'flex';
    } else {
      banner.style.display = 'none';
    }

    applyModeAvailability(msg.availableModes, msg.redlineDisabledReason);
    syncToolbarState();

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
    placeDraftsOnPages();
    if (previousDoc) await previousDoc.destroy();
  }

  transport.onMessage((msg) => {
    if (pictureDesk.answered(msg)) return;
    if (msg.type === 'pdf.load') {
      void loadPdfMessage(msg);
    } else if (msg.type === 'pdf.stateUpdate') {
      takeOverlays(msg.overlays);
      if (changeCardFor && !currentOverlays.some((pin) => pin.id === changeCardFor)) {
        hideChangeCard();
      }
      if (msg.mode) currentMode = msg.mode;
      if (msg.availableModes) applyModeAvailability(msg.availableModes, msg.redlineDisabledReason);
      if (msg.compileStatus !== undefined) statusSpan.textContent = statusWords(msg.compileStatus);
      if (msg.nonFatalError) {
        bannerText.textContent = msg.nonFatalError;
        banner.style.display = 'flex';
      }
      syncToolbarState();
      renderPageOverlays();
    } else if (msg.type === 'pdf.reviewShown') {
      reviewShown = msg.shown;
    } else if (msg.type === 'pdf.lit') {
      activeFocusId = chosenAfter(activeFocusId, litPlaces, msg.places);
      litPlaces = msg.places;
      renderPageOverlays();
    } else if (msg.type === 'pdf.versionState') {
      versionState = msg;
      renderVersionState();
    } else if (msg.type === 'pdf.buildFailure') {
      showBuildFailure(msg.failure);
    } else if (msg.type === 'pdf.commentSaved') {
      settleDraftSave(msg.requestId, !msg.error);
      // The host recorded the box's comment (or could not): the box closes, or can save again.
      if (savingComment && savingComment.requestId === msg.requestId) {
        setCommentSaving(null);
        if (!msg.error) hidePopover();
      }
    } else if (msg.type === 'pdf.composeTodo') {
      // From VS Code's menu or the palette: the comment box on the last selection.
      if (!lastSelection) return;
      const area = viewport.getBoundingClientRect();
      showPopover(area.left + 24, area.top + 24, lastSelection);
      popTodo.set(true, msg.todoType);
    } else if (msg.type === 'pdf.scrollTo') {
      // Before the first PDF is on screen (a view just opened to show a comment), wait for it.
      if (rendering || !currentPdfDoc) {
        pendingScrollTo = { page: msg.page, id: msg.commentId ?? msg.revisionId, rects: msg.rects };
      } else {
        scrollToPagePin(msg.page, msg.commentId ?? msg.revisionId, msg.rects);
      }
    } else if (msg.type === 'pdf.compileStatus') {
      if (msg.mode === currentMode) {
        statusSpan.textContent =
          msg.status === 'building' ? 'Compiling...' : (msg.message ?? msg.status);
      }
    } else if (msg.type === 'pdf.drafts') {
      takeHostDrafts(msg.scope, msg.drafts, msg.saved);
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
