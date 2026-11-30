import './styles.css';
import { GlobalWorkerOptions, type PDFDocumentProxy, TextLayer, getDocument } from 'pdfjs-dist';
import type { BatchConflict, Comment, PdfRect, Revision, RevisionBatch } from '@palimtex/core';
import type { PdfTextItem } from '@palimtex/core/browser';
import {
  buildPdfCommentCards,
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
  extractSelectedPdfRegion,
  pdfPtRectToViewportPx,
  viewportPxRectToPdfPt,
} from './selection.js';
import { createHostTransport } from './transport.js';

interface RenderedPageState {
  pageNumber: number;
  pageWidthPt: number;
  pageHeightPt: number;
  scale: number;
  wrapEl: HTMLElement;
  overlayEl: HTMLElement;
  textItems: PdfTextItem[];
}

function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function mountPdfWebview(mountEl: HTMLElement): void {
  const transport = createHostTransport<PdfHostToWebviewMessage, PdfWebviewToHostMessage>();

  let currentPdfDoc: PDFDocumentProxy | null = null;
  let currentMode: PdfMode = 'proposed';
  let currentTool: PdfSelectionTool = 'text';
  let currentScale = 1.25;
  let currentPdfBuildHash: string | undefined;
  let currentOverlays: PdfOverlayPin[] = [];
  let currentComments: Comment[] = [];
  let currentRevisions: Revision[] = [];
  let currentBatches: RevisionBatch[] = [];
  let currentConflicts: BatchConflict[] = [];
  let activeFocusId: string | null = null;
  const renderedPages = new Map<number, RenderedPageState>();

  let pendingSelection: {
    page: number;
    rects: PdfRect[];
    selectedText?: string;
    isRegionSelection: boolean;
  } | null = null;

  // Build shell DOM
  const shell = document.createElement('div');
  shell.className = 'ptx-pdf-shell';

  const toolbar = document.createElement('div');
  toolbar.className = 'ptx-pdf-toolbar';

  const modeGroup = document.createElement('div');
  modeGroup.className = 'ptx-pdf-group';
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
  const zoomResetBtn = document.createElement('button');
  zoomResetBtn.textContent = '125%';
  const zoomInBtn = document.createElement('button');
  zoomInBtn.textContent = '+';
  zoomGroup.append(zoomOutBtn, zoomResetBtn, zoomInBtn);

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

  toolbar.append(
    modeGroup,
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

  const workspace = document.createElement('div');
  workspace.className = 'ptx-pdf-workspace';

  const viewport = document.createElement('div');
  viewport.className = 'ptx-pdf-viewport';

  const rail = document.createElement('aside');
  rail.className = 'ptx-pdf-rail';

  workspace.append(viewport, rail);

  // Floating comment creation popover
  const popover = document.createElement('div');
  popover.className = 'ptx-pdf-popover';
  const popHeader = document.createElement('strong');
  popHeader.textContent = 'Add PDF Comment';
  const popQuote = document.createElement('div');
  popQuote.className = 'ptx-pdf-popover-quote';
  const popTextarea = document.createElement('textarea');
  popTextarea.placeholder = 'Comment or ask agent...';
  const popActions = document.createElement('div');
  popActions.className = 'ptx-pdf-popover-actions';
  const popCancel = document.createElement('button');
  popCancel.textContent = 'Cancel';
  const popSubmit = document.createElement('button');
  popSubmit.className = 'primary';
  popSubmit.textContent = 'Comment';
  popActions.append(popCancel, popSubmit);
  popover.append(popHeader, popQuote, popTextarea, popActions);

  shell.append(toolbar, banner, workspace, popover);
  mountEl.innerHTML = '';
  mountEl.appendChild(shell);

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

  function hidePopover(): void {
    popover.style.display = 'none';
    popTextarea.value = '';
    pendingSelection = null;
  }

  function showPopover(
    clientX: number,
    clientY: number,
    sel: NonNullable<typeof pendingSelection>,
  ): void {
    pendingSelection = sel;
    popHeader.textContent = sel.isRegionSelection
      ? `Comment on Region (p.${sel.page})`
      : `Comment on Selection (p.${sel.page})`;
    popQuote.textContent = sel.selectedText
      ? `"${sel.selectedText}"`
      : `Region box (${Math.round(sel.rects[0]?.w ?? 0)}x${Math.round(sel.rects[0]?.h ?? 0)} pt)`;
    const left = Math.min(window.innerWidth - 316, Math.max(12, clientX + 8));
    const top = Math.min(window.innerHeight - 190, Math.max(12, clientY + 8));
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
    popover.style.display = 'flex';
    popTextarea.focus();
  }

  popCancel.addEventListener('click', hidePopover);
  popSubmit.addEventListener('click', () => {
    if (!pendingSelection) return;
    const body = popTextarea.value.trim();
    if (!body) return;
    transport.postMessage({
      type: 'pdf.createComment',
      page: pendingSelection.page,
      rects: pendingSelection.rects,
      ...(pendingSelection.selectedText ? { selectedText: pendingSelection.selectedText } : {}),
      isRegionSelection: pendingSelection.isRegionSelection,
      body,
    });
    hidePopover();
  });

  function renderPageOverlays(pageNum?: number): void {
    const grouped = groupOverlaysByPage(currentOverlays);
    const pages =
      pageNum !== undefined
        ? [renderedPages.get(pageNum)].filter(Boolean)
        : [...renderedPages.values()];
    for (const pState of pages) {
      if (!pState) continue;
      pState.overlayEl.innerHTML = '';
      const pins = grouped.get(pState.pageNumber) ?? [];
      for (const pin of pins) {
        const rects = pin.rects.length > 0 ? pin.rects : [{ x: 36, y: 36, w: 28, h: 14 }];
        rects.forEach((r, idx) => {
          const px = pdfPtRectToViewportPx(r, pState.scale);
          const box = document.createElement('div');
          box.className = `ptx-pdf-pin-box ${pin.kind} ${pin.anchorStatus ?? ''}`;
          if (activeFocusId === pin.id) {
            box.classList.add('pulse');
          }
          box.style.left = `${px.x}px`;
          box.style.top = `${px.y}px`;
          box.style.width = `${Math.max(8, px.w)}px`;
          box.style.height = `${Math.max(8, px.h)}px`;
          box.title = `${pin.id}: ${pin.label}`;
          if (idx === 0) {
            const tag = document.createElement('span');
            tag.className = 'ptx-pdf-pin-tag';
            tag.textContent = pin.id;
            box.appendChild(tag);
          }
          box.addEventListener('click', (ev) => {
            ev.stopPropagation();
            activeFocusId = pin.id;
            if ((ev.metaKey || ev.ctrlKey) && pin.relPath) {
              transport.postMessage({
                type: 'pdf.revealInDoc',
                relPath: pin.relPath,
                from: pin.from,
                to: pin.to,
                ...(pin.kind === 'comment' ? { commentId: pin.id } : { revisionId: pin.id }),
              });
              return;
            }
            renderPageOverlays();
            renderCardsRail();
          });
          pState.overlayEl.appendChild(box);
        });
      }
    }
  }

  function scrollToPagePin(page: number, id?: string): void {
    if (id) activeFocusId = id;
    const pState = renderedPages.get(page);
    if (pState) {
      pState.wrapEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    renderPageOverlays();
    renderCardsRail();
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

    const revHeader = document.createElement('h3');
    const revCards = buildPdfRevisionCards(currentRevisions, currentBatches, currentOverlays);
    revHeader.textContent = `Pending Revisions (${revCards.length})`;
    rail.appendChild(revHeader);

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

        card.append(head, meta, body, actions);
        rail.appendChild(card);
      }
    }

    const cmtHeader = document.createElement('h3');
    const cmtCards = buildPdfCommentCards(currentComments, currentOverlays);
    cmtHeader.textContent = `Comments (${cmtCards.length})`;
    rail.appendChild(cmtHeader);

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
        if (cmt.status !== 'resolved') {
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
        delBtn.textContent = '×';
        delBtn.title = 'Delete comment';
        delBtn.addEventListener('click', () => {
          transport.postMessage({ type: 'pdf.commentDelete', commentId: cmt.commentId });
        });
        actions.appendChild(delBtn);

        card.append(head, meta, body, actions);
        rail.appendChild(card);
      }
    }
  }

  async function renderPdfPages(preserveScroll = false): Promise<void> {
    if (!currentPdfDoc) return;
    const prevTop = preserveScroll ? viewport.scrollTop : 0;
    const prevLeft = preserveScroll ? viewport.scrollLeft : 0;

    viewport.innerHTML = '';
    renderedPages.clear();
    pageInfo.textContent = `${currentPdfDoc.numPages} page(s)`;

    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 2));

    for (let pageNo = 1; pageNo <= currentPdfDoc.numPages; pageNo++) {
      const page = await currentPdfDoc.getPage(pageNo);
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
      viewport.appendChild(wrap);

      const ctx = canvas.getContext('2d');
      if (ctx) {
        await page.render({
          canvasContext: ctx,
          viewport: vp,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        }).promise;
      }

      const textContent = await page.getTextContent();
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

      const pageState: RenderedPageState = {
        pageNumber: pageNo,
        pageWidthPt: baseVp.width,
        pageHeightPt: baseVp.height,
        scale: currentScale,
        wrapEl: wrap,
        overlayEl: overlayLayer,
        textItems,
      };
      renderedPages.set(pageNo, pageState);

      // Region box drag & text selection handlers
      let dragStart: { x: number; y: number } | null = null;
      let dragEl: HTMLElement | null = null;

      wrap.addEventListener('mousedown', (ev) => {
        if (ev.button !== 0) return;
        const useRegion = currentTool === 'region' || ev.shiftKey;
        if (!useRegion) return;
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
          if (ptBox) {
            const extracted = extractSelectedPdfRegion(pageState.textItems, pageState.pageWidthPt, [
              ptBox,
            ]);
            showPopover(ev.clientX, ev.clientY, {
              page: pageNo,
              rects: [ptBox],
              ...(extracted.text ? { selectedText: extracted.text } : {}),
              isRegionSelection: true,
            });
          }
          return;
        }

        // Standard column-aware text selection on mouseup
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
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
        }
      });

      renderPageOverlays(pageNo);
    }

    if (preserveScroll) {
      viewport.scrollTop = prevTop;
      viewport.scrollLeft = prevLeft;
    }
  }

  zoomOutBtn.addEventListener('click', () => {
    currentScale = Math.max(0.5, Number((currentScale - 0.15).toFixed(2)));
    syncToolbarState();
    void renderPdfPages(true);
  });
  zoomResetBtn.addEventListener('click', () => {
    currentScale = 1.25;
    syncToolbarState();
    void renderPdfPages(true);
  });
  zoomInBtn.addEventListener('click', () => {
    currentScale = Math.min(2.75, Number((currentScale + 0.15).toFixed(2)));
    syncToolbarState();
    void renderPdfPages(true);
  });

  async function loadPdfMessage(
    msg: Extract<PdfHostToWebviewMessage, { type: 'pdf.load' }>,
  ): Promise<void> {
    currentMode = msg.mode;
    currentPdfBuildHash = msg.pdfBuildHash;
    currentOverlays = msg.overlays;
    currentComments = msg.comments;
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

    for (const [m, btn] of modeButtons.entries()) {
      btn.disabled = !msg.availableModes.includes(m);
    }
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

    const prevHash = currentPdfDoc ? currentPdfBuildHash : undefined;
    const preserve = Boolean(prevHash && prevHash === msg.pdfBuildHash);
    if (currentPdfDoc) {
      await currentPdfDoc.destroy();
      currentPdfDoc = null;
    }
    const task = getDocument({ data: pdfBytes });
    currentPdfDoc = await task.promise;
    await renderPdfPages(preserve);
  }

  transport.onMessage((msg) => {
    if (msg.type === 'pdf.load') {
      void loadPdfMessage(msg);
    } else if (msg.type === 'pdf.stateUpdate') {
      currentOverlays = msg.overlays;
      currentComments = msg.comments;
      currentRevisions = msg.revisions;
      currentBatches = msg.batches;
      currentConflicts = msg.conflicts;
      if (msg.mode) currentMode = msg.mode;
      if (msg.compileStatus !== undefined) statusSpan.textContent = msg.compileStatus;
      if (msg.nonFatalError) {
        bannerText.textContent = msg.nonFatalError;
        banner.style.display = 'flex';
      }
      syncToolbarState();
      renderPageOverlays();
      renderCardsRail();
    } else if (msg.type === 'pdf.scrollTo') {
      scrollToPagePin(msg.page, msg.commentId ?? msg.revisionId);
    } else if (msg.type === 'pdf.compileStatus') {
      if (msg.mode === currentMode) {
        statusSpan.textContent =
          msg.status === 'building' ? 'Compiling...' : (msg.message ?? msg.status);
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
