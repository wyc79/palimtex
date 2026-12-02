import 'katex/dist/katex.min.css';
import './styles.css';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, Plugin, PluginKey, TextSelection } from 'prosemirror-state';
import { DecorationSet, EditorView, type NodeView } from 'prosemirror-view';
import type {
  BatchConflict,
  Comment,
  LatexProjectIndex,
  Revision,
  RevisionBatch,
} from '@palimtex/core';
import {
  anchorSpan,
  errorMessage,
  findIncludeGraphics,
  formatCitationDisplay,
  isActionableComment,
  isActiveRevision,
  isDoneTodo,
  isProposedRevision,
  isTodoComment,
  makeOp,
  parseCitationCommand,
  suggestedTodoTypeOf,
  todoTypeLabel,
  parseReferenceCommand,
  tokenizeInline,
} from '@palimtex/core/browser';
import type { LatexCommandDef } from './command-catalog.js';
import {
  CommandCompositionController,
  createCommandCompositionPlugin,
  setCommandCompositionPreedit,
} from './command-composition.js';
import {
  createImeCompositionGuard,
  createNativeEditingPlugins,
  redo,
  toggleBoldCommand,
  toggleItalicCommand,
  toggleUnderlineCommand,
  undo,
} from './editing.js';
import { createParameterPicker } from './parameter-picker.js';
import { type DocSnippetEditor, createDocSnippetEditor } from './snippet-editor.js';
import {
  createInlineAtomNodeViews,
  renderKatexPrepared,
  renderRichLatexSnippet,
} from './inline-views.js';
import {
  type ResolvedSelectionRange,
  buildCommentAction,
  buildRevisionCards,
  resolvePmPosToSourceOffset,
  resolveSelectionToSourceRange,
  resolveSourceRangeToPmRange,
} from './popover.js';
import {
  type ParsedLatexTable,
  type ParsedTableCell,
  expandPreviewMacros,
  extractAllBalancedCommandArgs,
  extractBalancedCommandArg,
  extractBalancedCommandArgSpan,
  parseLatexTable,
} from './preview.js';
import {
  type ProjectionResult,
  diffProjectedBlocksToSourceOps,
  projectLatexToDoc,
} from './projection.js';
import type {
  EditorCommandName,
  EditorMode,
  HostToWebviewMessage,
  ViewMode,
  WebviewToHostMessage,
} from './protocol.js';
import { palimtexSchema } from './schema.js';
import { type PreviewCommentRange, buildSuggestionDecorations } from './structural-decorations.js';
import { SuggestingController } from './suggesting.js';
import { createTodoToggle, createTodoTypePicker } from './todo-toggle.js';
import {
  applyPendingInsertRange,
  extractTrackedRuns,
  hasStaleTrackChangesInDoc,
  hydrateInlineRevisionsIntoDoc,
  isHydratableInlineRevision,
  patchRevisionIdsOnMarks,
  planSuggestingSync,
  rewriteSuggestingTransaction,
  trackChangesMetaKey,
  trackChangesPatchMetaKey,
} from './track-changes.js';

interface VsCodeWebviewApi {
  postMessage(message: WebviewToHostMessage): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

const suggestionPluginKey = new PluginKey<DecorationSet>('palimtex-suggestions');

function extractIncludeTarget(rawLatex: string): string | null {
  const m = rawLatex.match(/\\(?:input|include|subfile)\s*\{([^}]+)\}/);
  if (!m?.[1]) return null;
  const trimmed = m[1].trim();
  return trimmed.endsWith('.tex') ? trimmed : `${trimmed}.tex`;
}

interface SubSelectionRange {
  from: number;
  to: number;
  exactText: string;
  blockId: string;
  rect: DOMRect;
  relPath?: string;
  previewLabel?: string;
}

function wireSelectablePre(
  pre: HTMLElement,
  node: PMNode,
  onSubSelection: (range: SubSelectionRange) => void,
): void {
  const handleSelect = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const domRange = sel.getRangeAt(0);
    if (!pre.contains(domRange.startContainer) || !pre.contains(domRange.endContainer)) {
      return;
    }
    const text = domRange.toString();
    if (!text) return;

    const prefixRange = document.createRange();
    prefixRange.setStart(pre, 0);
    prefixRange.setEnd(domRange.startContainer, domRange.startOffset);
    const startOffset = prefixRange.toString().length;
    const sourceFrom = Math.max(0, Number(node.attrs.sourceFrom ?? 0));
    onSubSelection({
      from: sourceFrom + startOffset,
      to: sourceFrom + startOffset + text.length,
      exactText: text,
      blockId: String(node.attrs.blockId ?? ''),
      rect: domRange.getBoundingClientRect(),
    });
  };
  pre.addEventListener('mouseup', handleSelect);
  pre.addEventListener('keyup', handleSelect);
}

interface RawBlockExtras {
  getCurrentRelPath: () => string;
  getInputContent: (rawTarget: string) => { relPath: string; text: string } | undefined;
  canEdit: () => boolean;
  getEditFlushMs: () => number;
  onHidePopover: () => void;
  onEditRawBlock: (from: number, to: number, newRaw: string, explanation: string) => void;
}

function hasProjectedInlineCaption(rawBlock: string): boolean {
  const capSpan = extractBalancedCommandArgSpan(rawBlock, 'caption');
  if (!capSpan) return false;
  return !tokenizeInline(rawBlock.slice(capSpan.innerFrom, capSpan.innerTo), 0).some(
    (t) => t.kind === 'comment',
  );
}

function findActiveTableInput(
  rawLatex: string,
): { target: string; start: number; end: number } | null {
  const blanked = rawLatex
    .split('\n')
    .map((line) => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '\\') {
          i += 1;
          continue;
        }
        if (line[i] === '%') {
          return line.slice(0, i) + ' '.repeat(line.length - i);
        }
      }
      return line;
    })
    .join('\n');
  const m = blanked.match(/\\(?:input|include)\s*\{([^}]+)\}/);
  if (!m?.[1] || m.index === undefined) return null;
  return {
    target: m[1].trim(),
    start: m.index,
    end: m.index + m[0].length,
  };
}

function lookupInputEntry(
  rawTarget: string,
  getInputContent: RawBlockExtras['getInputContent'],
): { relPath: string; text: string } | undefined {
  const candidates = [rawTarget];
  if (rawTarget.endsWith('.tex')) {
    candidates.push(rawTarget.slice(0, -4));
  } else {
    candidates.push(`${rawTarget}.tex`);
  }
  for (const cand of candidates) {
    const hit = getInputContent(cand);
    if (hit) return hit;
  }
  return undefined;
}

function createRawBlockNodeView(
  node: PMNode,
  onJumpToSource: (offset: number) => void,
  onOpenInclude: (targetRelPath: string) => void,
  getImageUri: (rawPath: string) => string | undefined,
  onSubSelection: (range: SubSelectionRange) => void,
  extras: RawBlockExtras,
): NodeView {
  const blockKind = String(node.attrs.blockKind ?? 'raw');
  const envName = node.attrs.envName ? String(node.attrs.envName) : '';
  const latexCmd = node.attrs.latexCmd ? String(node.attrs.latexCmd) : '';
  const rawLatex = String(node.attrs.rawLatex ?? '');
  const sourceFrom = Math.max(0, Number(node.attrs.sourceFrom ?? 0));

  const dom = document.createElement('div');
  dom.contentEditable = 'false';
  dom.draggable = false;
  dom.addEventListener('dragstart', (e) => e.preventDefault());

  // 1. Wrapper env begin/end dividers (`abstract`, `quote`, `theorem`, ...)
  if (blockKind === 'command' && (latexCmd === 'begin' || latexCmd === 'end') && envName) {
    dom.className = 'palimtex-env-marker';
    const label = document.createElement('span');
    label.textContent =
      latexCmd === 'begin'
        ? envName[0]!.toUpperCase() + envName.slice(1)
        : `End ${envName[0]!.toUpperCase() + envName.slice(1)}`;
    const srcBtn = document.createElement('button');
    srcBtn.type = 'button';
    srcBtn.textContent = 'Source';
    srcBtn.addEventListener('click', () => onJumpToSource(sourceFrom));
    dom.append(label, srcBtn);
    return { dom, stopEvent: () => true };
  }

  // 2. Section includes (`\input{...}`, `\include{...}`, `\subfile{...}`)
  if (
    blockKind === 'command' &&
    (latexCmd === 'input' || latexCmd === 'include' || latexCmd === 'subfile')
  ) {
    const target = extractIncludeTarget(rawLatex);
    if (target) {
      dom.className = 'palimtex-include-card';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'palimtex-include-link';
      openBtn.textContent = `Open ${target} →`;
      openBtn.addEventListener('click', () => onOpenInclude(target));
      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.textContent = 'Edit in Source';
      jumpBtn.addEventListener('click', () => onJumpToSource(sourceFrom));
      dom.append(openBtn, jumpBtn);
      return { dom, stopEvent: () => true };
    }
  }

  // 3. Preamble & Postamble: collapsed by default so prose leads
  if (blockKind === 'preamble' || blockKind === 'postamble') {
    dom.className = 'palimtex-collapsed-block';
    const lineCount = rawLatex.split('\n').length;
    const head = document.createElement('div');
    head.className = 'palimtex-collapsed-head';
    let expanded = false;
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    const titlePrefix = blockKind === 'preamble' ? 'Preamble' : 'Postamble';
    toggleBtn.textContent = `▸ ${titlePrefix} (${lineCount} lines)`;
    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.textContent = 'Edit in Source';
    jumpBtn.addEventListener('click', () => onJumpToSource(sourceFrom));

    const pre = document.createElement('pre');
    pre.style.display = 'none';
    pre.textContent = rawLatex;
    wireSelectablePre(pre, node, onSubSelection);

    toggleBtn.addEventListener('click', () => {
      expanded = !expanded;
      pre.style.display = expanded ? 'block' : 'none';
      toggleBtn.textContent = `${expanded ? '▾' : '▸'} ${titlePrefix} (${lineCount} lines)`;
    });

    head.append(toggleBtn, jumpBtn);
    dom.append(head, pre);
    return { dom, stopEvent: () => true };
  }

  // 4. LaTeX comments
  if (blockKind === 'comment') {
    dom.className = 'palimtex-comment-note';
    const pre = document.createElement('pre');
    pre.style.margin = '0';
    pre.style.whiteSpace = 'pre-wrap';
    pre.textContent = rawLatex;
    wireSelectablePre(pre, node, onSubSelection);
    dom.appendChild(pre);
    return { dom, stopEvent: () => true };
  }

  // 5. Equations, Tables, Multi-image Figures, or generic raw LaTeX
  dom.className = 'palimtex-raw-block';
  const previewKind = String(node.attrs.previewKind ?? 'raw');
  const isTableCandidate =
    previewKind === 'table' ||
    envName.startsWith('table') ||
    /\\begin\s*\{(tabular\*?|tabularx|tabulary|longtable)\}/.test(rawLatex);

  let parsedTable: ParsedLatexTable | null = isTableCandidate ? parseLatexTable(rawLatex) : null;
  let includedRelPath: string | null = null;
  let tableTargetRelPath = extras.getCurrentRelPath();
  let tableBaseOffset = sourceFrom;
  let tableSourceText = rawLatex;

  if (
    !parsedTable &&
    (previewKind === 'table' || envName.startsWith('table')) &&
    !/\\begin\s*\{(tabular\*?|tabularx|tabulary|longtable)\}/.test(rawLatex)
  ) {
    const activeInput = findActiveTableInput(rawLatex);
    if (activeInput) {
      const included = lookupInputEntry(activeInput.target, extras.getInputContent);
      if (included) {
        const parsedFromInclude = parseLatexTable(included.text);
        if (parsedFromInclude) {
          const floatCaption =
            extractBalancedCommandArg(rawLatex, 'caption') ?? parsedFromInclude.caption;
          const floatLabels = extractAllBalancedCommandArgs(rawLatex, 'label');
          parsedTable = {
            ...parsedFromInclude,
            ...(floatCaption ? { caption: floatCaption } : {}),
            labels: floatLabels.length > 0 ? floatLabels : parsedFromInclude.labels,
          };
          includedRelPath = included.relPath;
          tableTargetRelPath = included.relPath;
          tableBaseOffset = 0;
          tableSourceText = included.text;
        }
      }
    }
  }

  const multiImgPaths =
    previewKind === 'figure' ? findIncludeGraphics(rawLatex).map((include) => include.path) : [];

  const header = document.createElement('div');
  header.className = 'palimtex-raw-header';
  const badge = document.createElement('span');
  const headerActions = document.createElement('div');
  headerActions.className = 'palimtex-raw-header-actions';

  const jumpBtn = document.createElement('button');
  jumpBtn.type = 'button';
  jumpBtn.textContent = 'Edit in Source';
  jumpBtn.addEventListener('click', () => {
    onJumpToSource(sourceFrom);
  });

  const rawPre = document.createElement('pre');
  rawPre.textContent = rawLatex;
  wireSelectablePre(rawPre, node, onSubSelection);

  const renderedWrap = document.createElement('div');
  let hasVisualPreview = false;
  let mathRawEditor: HTMLTextAreaElement | null = null;
  let flushMathRaw: (() => void) | null = null;

  const appendUnprojectedCaptionFallback = (captionText: string) => {
    if (!captionText || hasProjectedInlineCaption(rawLatex)) return;
    const cap = document.createElement('div');
    cap.className = 'palimtex-caption';
    renderRichLatexSnippet(cap, expandPreviewMacros(captionText));
    renderedWrap.appendChild(cap);
  };

  if (previewKind === 'math') {
    dom.classList.add('palimtex-math-block');
    dom.dataset.relPath = extras.getCurrentRelPath();
    dom.dataset.srcFrom = String(sourceFrom);
    dom.dataset.srcTo = String(sourceFrom + rawLatex.length);

    const { html, labels } = renderKatexPrepared(rawLatex, true);
    badge.textContent =
      labels.length > 0
        ? `${envName || 'equation'} · # ${labels.join(', ')}`
        : envName || 'equation';
    if (html) {
      hasVisualPreview = true;
      renderedWrap.className = 'palimtex-math-body';
      renderedWrap.title = 'Click equation to comment · Use Show Raw to edit or select LaTeX';
      renderedWrap.innerHTML = html;
      renderedWrap.addEventListener('click', (e) => {
        e.stopPropagation();
        onSubSelection({
          from: sourceFrom,
          to: sourceFrom + rawLatex.length,
          exactText: rawLatex,
          blockId: String(node.attrs.blockId ?? ''),
          rect: renderedWrap.getBoundingClientRect(),
          previewLabel: `Equation [${sourceFrom}:${sourceFrom + rawLatex.length}]`,
        });
      });

      const ta = document.createElement('textarea');
      ta.className = 'palimtex-math-raw-editor';
      ta.value = rawLatex;
      ta.readOnly = !extras.canEdit();
      ta.title = 'Edit raw LaTeX equation (auto-tracked) or highlight substring to comment';

      let lastFlushed = rawLatex;
      let mathTimer: ReturnType<typeof setTimeout> | null = null;
      const doFlush = () => {
        if (mathTimer) {
          clearTimeout(mathTimer);
          mathTimer = null;
        }
        if (!extras.canEdit()) return;
        const nextVal = ta.value;
        if (nextVal !== lastFlushed) {
          lastFlushed = nextVal;
          extras.onEditRawBlock(sourceFrom, sourceFrom + rawLatex.length, nextVal, 'Edit equation');
        }
      };
      flushMathRaw = doFlush;

      const emitMathSelection = () => {
        const s = ta.selectionStart ?? 0;
        const e = ta.selectionEnd ?? 0;
        if (e <= s) return;
        const selFrom = Math.min(sourceFrom + rawLatex.length, sourceFrom + s);
        const selTo = Math.min(sourceFrom + rawLatex.length, Math.max(selFrom + 1, sourceFrom + e));
        if (ta.value !== rawLatex) {
          doFlush();
        }
        onSubSelection({
          from: selFrom,
          to: selTo,
          exactText: ta.value.slice(s, e),
          blockId: String(node.attrs.blockId ?? ''),
          rect: ta.getBoundingClientRect(),
        });
      };

      ta.addEventListener('keydown', (ke) => {
        ke.stopPropagation();
        if (ke.key === 'Enter' && (ke.metaKey || ke.ctrlKey)) {
          ke.preventDefault();
          doFlush();
        }
      });
      ta.addEventListener('input', () => {
        autoResizeTextarea(ta);
        extras.onHidePopover();
        if (!extras.canEdit()) return;
        if (mathTimer) clearTimeout(mathTimer);
        mathTimer = setTimeout(doFlush, extras.getEditFlushMs());
      });
      ta.addEventListener('blur', doFlush);
      ta.addEventListener('mouseup', emitMathSelection);
      ta.addEventListener('keyup', emitMathSelection);

      mathRawEditor = ta;
    }
  } else if (parsedTable) {
    hasVisualPreview = true;
    const baseLabel =
      parsedTable.labels.length > 0
        ? `Table Card · # ${parsedTable.labels.join(', ')}`
        : 'Table Card';
    badge.textContent = includedRelPath ? `${baseLabel} · from ${includedRelPath}` : baseLabel;
    renderedWrap.className = 'palimtex-table-wrap';

    const tbl = document.createElement('table');
    tbl.className = 'palimtex-table';
    let rowCursor = 0;

    const appendRows = (parent: HTMLElement, tagName: 'th' | 'td', rows: ParsedTableCell[][]) => {
      for (const row of rows) {
        const tr = document.createElement('tr');
        let colCursor = 0;
        for (const cell of row) {
          const el = document.createElement(tagName);
          if (cell.colSpan > 1) el.colSpan = cell.colSpan;
          if (cell.rowSpan > 1) el.rowSpan = cell.rowSpan;
          if (cell.align) el.style.textAlign = cell.align;

          const colStart = colCursor;
          const colEnd = colCursor + cell.colSpan - 1;
          colCursor += cell.colSpan;

          el.className = 'palimtex-table-cell';
          el.dataset.rowIdx = String(rowCursor);
          el.dataset.colStart = String(colStart);
          el.dataset.colEnd = String(colEnd);
          el.dataset.relPath = tableTargetRelPath;
          el.dataset.srcFrom = String(tableBaseOffset + cell.contentFrom);
          el.dataset.srcTo = String(tableBaseOffset + cell.contentTo);
          el.dataset.rawFrom = String(tableBaseOffset + cell.rawFrom);
          el.dataset.rawTo = String(tableBaseOffset + cell.rawTo);
          el.title = 'Click cell or drag across cells to comment';

          renderRichLatexSnippet(el, expandPreviewMacros(cell.text));
          tr.appendChild(el);
        }
        parent.appendChild(tr);
        rowCursor += 1;
      }
    };

    if (parsedTable.headerRows.length > 0) {
      const thead = document.createElement('thead');
      appendRows(thead, 'th', parsedTable.headerRows);
      tbl.appendChild(thead);
    }
    const tbody = document.createElement('tbody');
    appendRows(tbody, 'td', parsedTable.bodyRows);
    tbl.appendChild(tbody);
    renderedWrap.appendChild(tbl);

    const allCellEls = () => tbl.querySelectorAll<HTMLTableCellElement>('.palimtex-table-cell');

    const effectiveCellSpan = (cellEl: HTMLTableCellElement): { from: number; to: number } => {
      const sf = Number(cellEl.dataset.srcFrom);
      const st = Number(cellEl.dataset.srcTo);
      const rf = Number(cellEl.dataset.rawFrom);
      const rt = Number(cellEl.dataset.rawTo);
      return st > sf ? { from: sf, to: st } : { from: rf, to: rt };
    };

    tbl.addEventListener('pointerdown', (downEvt: PointerEvent) => {
      if (downEvt.button !== 0) return;
      const anchorEl = (downEvt.target as Element | null)?.closest<HTMLTableCellElement>(
        '.palimtex-table-cell',
      );
      if (!anchorEl) return;

      downEvt.preventDefault();
      downEvt.stopPropagation();

      const anchorRow = Number(anchorEl.dataset.rowIdx);
      const anchorC0 = Number(anchorEl.dataset.colStart);
      const anchorC1 = Number(anchorEl.dataset.colEnd);
      if (!Number.isFinite(anchorRow) || !Number.isFinite(anchorC0) || !Number.isFinite(anchorC1)) {
        return;
      }

      const rootContainer = tbl.closest('.palimtex-editor') ?? document;
      rootContainer
        .querySelectorAll<HTMLElement>('.palimtex-table-cell-selected')
        .forEach((prev) => prev.classList.remove('palimtex-table-cell-selected'));

      let rMin = anchorRow;
      let rMax = anchorRow;
      let cMin = anchorC0;
      let cMax = anchorC1;

      const paintRegion = (targetCell: HTMLTableCellElement) => {
        const tRow = Number(targetCell.dataset.rowIdx);
        const tC0 = Number(targetCell.dataset.colStart);
        const tC1 = Number(targetCell.dataset.colEnd);
        if (!Number.isFinite(tRow) || !Number.isFinite(tC0) || !Number.isFinite(tC1)) return;
        rMin = Math.min(anchorRow, tRow);
        rMax = Math.max(anchorRow, tRow);
        cMin = Math.min(anchorC0, tC0);
        cMax = Math.max(anchorC1, tC1);

        allCellEls().forEach((cell) => {
          const cr = Number(cell.dataset.rowIdx);
          const cc0 = Number(cell.dataset.colStart);
          const cc1 = Number(cell.dataset.colEnd);
          const hit = cr >= rMin && cr <= rMax && cc1 >= cMin && cc0 <= cMax;
          cell.classList.toggle('palimtex-table-cell-selected', hit);
        });
      };

      paintRegion(anchorEl);

      const handleMove = (moveEvt: PointerEvent) => {
        const hitEl =
          (moveEvt.target as Element | null)?.closest<HTMLTableCellElement>(
            '.palimtex-table-cell',
          ) ??
          document
            .elementFromPoint(moveEvt.clientX, moveEvt.clientY)
            ?.closest<HTMLTableCellElement>('.palimtex-table-cell');
        if (hitEl && tbl.contains(hitEl)) {
          paintRegion(hitEl);
        }
      };

      const handleUp = () => {
        tbl.removeEventListener('pointermove', handleMove);
        const selected = [
          ...tbl.querySelectorAll<HTMLTableCellElement>('.palimtex-table-cell-selected'),
        ];
        if (selected.length === 0) return;

        const spans = selected.map(effectiveCellSpan).filter((s) => s.to > s.from);
        if (spans.length === 0) return;

        const from = Math.min(...spans.map((s) => s.from));
        const to = Math.max(...spans.map((s) => s.to));
        if (to <= from) return;

        let left = Number.POSITIVE_INFINITY;
        let top = Number.POSITIVE_INFINITY;
        let right = Number.NEGATIVE_INFINITY;
        let bottom = Number.NEGATIVE_INFINITY;
        for (const cell of selected) {
          const r = cell.getBoundingClientRect();
          left = Math.min(left, r.left);
          top = Math.min(top, r.top);
          right = Math.max(right, r.right);
          bottom = Math.max(bottom, r.bottom);
        }
        const unionRect = new DOMRect(
          left,
          top,
          Math.max(1, right - left),
          Math.max(1, bottom - top),
        );

        const relStart = Math.max(0, from - tableBaseOffset);
        const relEnd = Math.min(tableSourceText.length, to - tableBaseOffset);
        const exactText = tableSourceText.slice(relStart, relEnd);
        const fileTag =
          tableTargetRelPath !== extras.getCurrentRelPath()
            ? `${tableTargetRelPath.split('/').pop()} `
            : '';
        const previewLabel =
          selected.length === 1
            ? `${fileTag}[${from}:${to}] ${exactText.trim().slice(0, 60) || '(empty cell)'}`
            : `${fileTag}Table R${rMin + 1}C${cMin + 1}–R${rMax + 1}C${cMax + 1} [${from}:${to}]`;

        onSubSelection({
          from,
          to,
          exactText,
          blockId: String(node.attrs.blockId ?? ''),
          rect: unionRect,
          relPath: tableTargetRelPath,
          previewLabel,
        });
      };

      tbl.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp, { once: true });
    });

    if (parsedTable.caption) {
      appendUnprojectedCaptionFallback(parsedTable.caption);
    }
  } else if (previewKind === 'figure' && multiImgPaths.length > 0) {
    const labels = extractAllBalancedCommandArgs(rawLatex, 'label');
    const caption = extractBalancedCommandArg(rawLatex, 'caption');
    badge.textContent =
      labels.length > 0 ? `${envName || 'figure'} · # ${labels.join(', ')}` : envName || 'figure';
    const previewBox = document.createElement('div');
    previewBox.className = 'palimtex-figure-preview';
    let anyLoaded = false;
    for (const imgPath of multiImgPaths) {
      const uri = getImageUri(imgPath);
      if (uri) {
        anyLoaded = true;
        const img = document.createElement('img');
        img.src = uri;
        img.alt = imgPath;
        img.draggable = false;
        previewBox.appendChild(img);
      }
    }
    if (anyLoaded) {
      hasVisualPreview = true;
      renderedWrap.appendChild(previewBox);
      if (caption) {
        appendUnprojectedCaptionFallback(caption);
      }
    }
  }

  if (!badge.textContent) {
    badge.textContent = envName || (latexCmd ? `\\${latexCmd}` : 'LaTeX Block');
  }

  if (hasVisualPreview) {
    const rawViewEl: HTMLElement = mathRawEditor ?? rawPre;
    let showingRaw = false;
    rawViewEl.style.display = 'none';
    const toggleRawBtn = document.createElement('button');
    toggleRawBtn.type = 'button';
    toggleRawBtn.textContent = 'Show Raw';
    toggleRawBtn.addEventListener('click', () => {
      showingRaw = !showingRaw;
      rawViewEl.style.display = showingRaw ? 'block' : 'none';
      renderedWrap.style.display = showingRaw ? 'none' : 'block';
      toggleRawBtn.textContent = showingRaw ? 'Show Preview' : 'Show Raw';
      if (showingRaw && mathRawEditor) {
        autoResizeTextarea(mathRawEditor);
        mathRawEditor.focus();
      } else if (!showingRaw && flushMathRaw) {
        flushMathRaw();
      }
    });
    if (includedRelPath) {
      const openIncludedBtn = document.createElement('button');
      openIncludedBtn.type = 'button';
      openIncludedBtn.textContent = `Open ${includedRelPath} →`;
      openIncludedBtn.addEventListener('click', () => onOpenInclude(includedRelPath!));
      headerActions.append(toggleRawBtn, openIncludedBtn, jumpBtn);
    } else {
      headerActions.append(toggleRawBtn, jumpBtn);
    }
    header.append(badge, headerActions);
    dom.append(header, renderedWrap, rawViewEl);
  } else {
    headerActions.appendChild(jumpBtn);
    header.append(badge, headerActions);
    dom.append(header, rawPre);
  }

  return {
    dom,
    stopEvent: () => true,
  };
}

function autoResizeTextarea(ta: HTMLTextAreaElement): void {
  ta.style.height = 'auto';
  const nextHeight = Math.max(48, ta.scrollHeight + 2);
  ta.style.height = `${nextHeight}px`;
}

function createFigureCardNodeView(
  node: PMNode,
  getImageUri: (rawPath: string) => string | undefined,
  onUpdateFigure: (
    blockFrom: number,
    blockTo: number,
    spec: {
      imageRelPath: string;
      width?: string;
      placement?: string;
      caption: string;
      label?: string;
    },
  ) => void,
  onJumpToSource: (offset: number) => void,
  extras: {
    hasProjectedCaption: boolean;
    onHidePopover: () => void;
    /** Comment on the whole figure (button or right-click on the image, #1). */
    onCommentFigure: (rect: DOMRect) => void;
    /** The image a pending suggestion proposes for this figure, if any (P1). */
    getProposedImageUri: (rawPath: string) => string | undefined;
  },
): NodeView {
  const dom = document.createElement('div');
  dom.className = 'palimtex-figure-card';
  dom.contentEditable = 'false';
  dom.draggable = false;
  dom.addEventListener('dragstart', (e) => e.preventDefault());

  const imageRelPath = String(node.attrs.imageRelPath ?? '');
  const captionText = String(node.attrs.caption ?? '');

  const header = document.createElement('div');
  header.className = 'palimtex-raw-header';
  const title = document.createElement('strong');
  title.textContent = `Figure Card (${imageRelPath || 'unassigned'})`;
  const jumpBtn = document.createElement('button');
  jumpBtn.type = 'button';
  jumpBtn.textContent = 'Edit in Source';
  jumpBtn.addEventListener('click', () => {
    onJumpToSource(Math.max(0, Number(node.attrs.sourceFrom ?? 0)));
  });
  const commentBtn = document.createElement('button');
  commentBtn.type = 'button';
  commentBtn.textContent = 'Comment';
  commentBtn.title = 'Comment on this figure (or right-click the image)';
  commentBtn.addEventListener('click', () => extras.onCommentFigure(dom.getBoundingClientRect()));
  header.append(title, commentBtn, jumpBtn);
  dom.appendChild(header);

  const imgUri = imageRelPath ? getImageUri(imageRelPath) : undefined;
  // Current and proposed images side by side while a replacement is pending (P1).
  const compare = document.createElement('div');
  compare.className = 'palimtex-figure-compare';
  const renderProposed = () => {
    const proposedUri = imageRelPath ? extras.getProposedImageUri(imageRelPath) : undefined;
    compare.replaceChildren();
    compare.style.display = proposedUri ? '' : 'none';
    if (!proposedUri) return;
    const label = document.createElement('div');
    label.className = 'palimtex-figure-compare-label';
    label.textContent = 'Proposed (pending)';
    const img = document.createElement('img');
    img.src = proposedUri;
    img.alt = `Proposed ${imageRelPath}`;
    img.draggable = false;
    compare.append(label, img);
  };
  if (imgUri) {
    const previewBox = document.createElement('div');
    previewBox.className = 'palimtex-figure-preview';
    const img = document.createElement('img');
    img.src = imgUri;
    img.alt = captionText || imageRelPath;
    img.draggable = false;
    img.title = 'Right-click to comment on this figure';
    img.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      extras.onCommentFigure(img.getBoundingClientRect());
    });
    previewBox.appendChild(img);
    previewBox.appendChild(compare);
    dom.appendChild(previewBox);
  } else if (imageRelPath) {
    const missing = document.createElement('div');
    missing.className = 'palimtex-figure-placeholder';
    missing.textContent = `No browser-renderable preview found for "${imageRelPath}" (vector .pdf/.eps or missing file — use Edit in Source or attach PNG/JPG/SVG).`;
    dom.appendChild(missing);
    dom.appendChild(compare);
  }
  renderProposed();
  window.addEventListener('palimtex:pending-images', renderProposed);

  const grid = document.createElement('div');
  grid.className = 'palimtex-figure-grid';

  const mkInputRow = (labelText: string, value: string) => {
    const lbl = document.createElement('label');
    lbl.textContent = labelText;
    const inp = document.createElement('input');
    inp.value = value;
    grid.append(lbl, inp);
    return inp;
  };

  const initialNorm = {
    imageRelPath: imageRelPath.trim(),
    width: String(node.attrs.width ?? '\\linewidth').trim() || '\\linewidth',
    placement: String(node.attrs.placement ?? 't').trim() || 't',
    caption: captionText.trim(),
    label: String(node.attrs.label ?? '').trim(),
  };

  const imgInput = mkInputRow('Image path', imageRelPath);
  const widthInput = mkInputRow('Width', String(node.attrs.width ?? '\\linewidth'));
  const placeInput = mkInputRow('Placement', String(node.attrs.placement ?? 't'));

  let captionInput: HTMLTextAreaElement | null = null;
  if (!extras.hasProjectedCaption) {
    const capLabel = document.createElement('label');
    capLabel.textContent = 'Caption';
    captionInput = document.createElement('textarea');
    captionInput.rows = Math.min(8, Math.max(2, Math.ceil(Math.max(1, captionText.length) / 56)));
    captionInput.value = captionText;
    grid.append(capLabel, captionInput);
  }

  const labelInput = mkInputRow('Label', String(node.attrs.label ?? ''));

  const hasCardChanges = () =>
    imgInput.value.trim() !== initialNorm.imageRelPath ||
    (widthInput.value.trim() || '\\linewidth') !== initialNorm.width ||
    (placeInput.value.trim() || 't') !== initialNorm.placement ||
    (captionInput ? captionInput.value.trim() !== initialNorm.caption : false) ||
    labelInput.value.trim() !== initialNorm.label;

  const actions = document.createElement('div');
  actions.className = 'palimtex-figure-actions';
  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.textContent = 'Apply Figure';
  applyBtn.disabled = true;

  const syncDirtyState = () => {
    applyBtn.disabled = !hasCardChanges();
  };
  if (captionInput) {
    const capTa = captionInput;
    capTa.addEventListener('input', () => {
      autoResizeTextarea(capTa);
      extras.onHidePopover();
      syncDirtyState();
    });
    queueMicrotask(() => autoResizeTextarea(capTa));
  }
  for (const inp of [imgInput, widthInput, placeInput, labelInput]) {
    inp.addEventListener('input', syncDirtyState);
  }

  applyBtn.addEventListener('click', () => {
    if (!hasCardChanges()) return;
    applyBtn.disabled = true;
    onUpdateFigure(Number(node.attrs.sourceFrom ?? 0), Number(node.attrs.sourceTo ?? 0), {
      imageRelPath: imgInput.value.trim(),
      width: widthInput.value.trim() || '\\linewidth',
      placement: placeInput.value.trim() || 't',
      caption: captionInput ? captionInput.value.trim() : initialNorm.caption,
      ...(labelInput.value.trim() ? { label: labelInput.value.trim() } : {}),
    });
  });
  actions.appendChild(applyBtn);

  dom.append(grid, actions);

  return {
    dom,
    stopEvent: () => true,
    destroy: () => window.removeEventListener('palimtex:pending-images', renderProposed),
  };
}

function readImageAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = res.indexOf(',');
      resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed reading dropped image'));
    reader.readAsDataURL(file);
  });
}

export function mountDocumentWebview(container: HTMLElement): void {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  container.innerHTML = '';

  const shell = document.createElement('div');
  shell.className = 'palimtex-shell';

  const toolbar = document.createElement('div');
  toolbar.className = 'palimtex-toolbar';

  const fileSelect = document.createElement('select');
  fileSelect.title = 'Manuscript file';

  const modeSelect = document.createElement('select');
  modeSelect.title = 'Editing mode';
  for (const m of ['suggesting', 'editing', 'reviewing'] as const) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m[0]!.toUpperCase() + m.slice(1);
    modeSelect.appendChild(opt);
  }

  const viewModeBtn = document.createElement('button');
  viewModeBtn.type = 'button';
  viewModeBtn.textContent = 'View: Redline';

  const boldBtn = document.createElement('button');
  boldBtn.type = 'button';
  boldBtn.textContent = 'B';
  boldBtn.style.fontWeight = '700';
  boldBtn.title = 'Bold (Cmd+B / Ctrl+B)';

  const italicBtn = document.createElement('button');
  italicBtn.type = 'button';
  italicBtn.textContent = 'I';
  italicBtn.style.fontStyle = 'italic';
  italicBtn.title = 'Italic (Cmd+I / Ctrl+I)';

  const underlineBtn = document.createElement('button');
  underlineBtn.type = 'button';
  underlineBtn.textContent = 'U';
  underlineBtn.style.textDecoration = 'underline';
  underlineBtn.title = 'Underline (Cmd+U / Ctrl+U)';

  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.textContent = 'Undo';
  undoBtn.title = 'Undo (Cmd+Z / Ctrl+Z)';

  const redoBtn = document.createElement('button');
  redoBtn.type = 'button';
  redoBtn.textContent = 'Redo';
  redoBtn.title = 'Redo (Cmd+Shift+Z / Ctrl+Y)';

  const figBtn = document.createElement('button');
  figBtn.type = 'button';
  figBtn.textContent = '+ Figure';

  const draftBadge = document.createElement('span');
  draftBadge.className = 'palimtex-draft-pill';
  draftBadge.textContent = 'Tracking draft...';

  const spacer = document.createElement('div');
  spacer.className = 'palimtex-toolbar-spacer';

  const renderPdfBtn = document.createElement('button');
  renderPdfBtn.type = 'button';
  renderPdfBtn.className = 'palimtex-btn-primary';
  renderPdfBtn.textContent = 'Render PDF';
  renderPdfBtn.title =
    'Compile shadow Clean/Proposed PDF via latexmk without modifying source files';

  const showPdfBtn = document.createElement('button');
  showPdfBtn.type = 'button';
  showPdfBtn.textContent = 'Show in PDF';
  showPdfBtn.title = 'Locate the current cursor/selection in PalimTeX PDF View via SyncTeX';

  const outputDirBtn = document.createElement('button');
  outputDirBtn.type = 'button';
  outputDirBtn.textContent = 'Folder...';
  outputDirBtn.title = 'Rendered PDF output folder (default: rendered_pdfs). Click to change.';

  const rawBtn = document.createElement('button');
  rawBtn.type = 'button';
  rawBtn.textContent = 'Open Raw .tex';

  toolbar.append(
    fileSelect,
    modeSelect,
    viewModeBtn,
    boldBtn,
    italicBtn,
    underlineBtn,
    undoBtn,
    redoBtn,
    figBtn,
    draftBadge,
    spacer,
    renderPdfBtn,
    showPdfBtn,
    outputDirBtn,
    rawBtn,
  );

  // External conflict banner
  const conflictBanner = document.createElement('div');
  conflictBanner.className = 'palimtex-banner-conflict';
  conflictBanner.style.display = 'none';
  const conflictBannerMsg = document.createElement('span');
  const conflictDismiss = document.createElement('button');
  conflictDismiss.type = 'button';
  conflictDismiss.textContent = 'Dismiss';
  conflictDismiss.addEventListener('click', () => {
    conflictBanner.style.display = 'none';
  });
  conflictBanner.append(conflictBannerMsg, conflictDismiss);

  // Figure insertion dialog
  const figureDialog = document.createElement('div');
  figureDialog.className = 'palimtex-figure-dialog';
  const figImgSelect = document.createElement('select');
  const figCustomPath = document.createElement('input');
  figCustomPath.placeholder = 'Image path (e.g. figures/arch.png)';
  const figCaptionInput = document.createElement('input');
  figCaptionInput.placeholder = 'Caption';
  const figLabelInput = document.createElement('input');
  figLabelInput.placeholder = 'Label (optional, e.g. fig:arch)';
  const figWidthInput = document.createElement('input');
  figWidthInput.value = '\\linewidth';
  const figPlaceInput = document.createElement('input');
  figPlaceInput.value = 't';

  const figRow1 = document.createElement('div');
  figRow1.style.display = 'flex';
  figRow1.style.gap = '6px';
  const figPickBtn = document.createElement('button');
  figPickBtn.type = 'button';
  figPickBtn.textContent = 'Quick Pick...';
  const figImportBtn = document.createElement('button');
  figImportBtn.type = 'button';
  figImportBtn.textContent = 'Import Local...';
  figRow1.append(figImgSelect, figPickBtn, figImportBtn);

  const figRow2 = document.createElement('div');
  figRow2.style.display = 'grid';
  figRow2.style.gridTemplateColumns = '1fr 1fr 1fr 80px 60px';
  figRow2.style.gap = '6px';
  figRow2.append(figCustomPath, figCaptionInput, figLabelInput, figWidthInput, figPlaceInput);

  const figRow3 = document.createElement('div');
  figRow3.style.display = 'flex';
  figRow3.style.gap = '6px';
  const figInsertBtn = document.createElement('button');
  figInsertBtn.type = 'button';
  figInsertBtn.className = 'primary';
  figInsertBtn.textContent = 'Insert Figure';
  const figCancelBtn = document.createElement('button');
  figCancelBtn.type = 'button';
  figCancelBtn.textContent = 'Cancel';
  figRow3.append(figInsertBtn, figCancelBtn);
  figureDialog.append(figRow1, figRow2, figRow3);

  // Workspace split: Editor + Cards Rail
  const workspace = document.createElement('div');
  workspace.className = 'palimtex-workspace';
  const editorPane = document.createElement('div');
  editorPane.className = 'palimtex-editor-pane';
  const editorHost = document.createElement('div');
  editorHost.className = 'palimtex-editor';
  editorPane.appendChild(editorHost);

  const cardsRail = document.createElement('aside');
  cardsRail.className = 'palimtex-cards-rail';
  workspace.append(editorPane, cardsRail);

  // Floating selection popover
  const popover = document.createElement('div');
  popover.className = 'palimtex-popover';
  const popPreview = document.createElement('div');
  popPreview.className = 'palimtex-popover-preview';
  const popCommentBox = document.createElement('textarea');
  popCommentBox.rows = 2;
  popCommentBox.placeholder = 'Comment or instruction for review (no auto agent call)...';
  const popCommentBtn = document.createElement('button');
  popCommentBtn.type = 'button';
  popCommentBtn.className = 'primary';
  popCommentBtn.textContent = 'Save Comment';
  const popDictateBtn = document.createElement('button');
  popDictateBtn.type = 'button';
  popDictateBtn.textContent = '🎙 Dictate';
  popDictateBtn.title = 'Start OS Dictation in comment box (macOS: Fn Fn / Windows: Win+H)';
  const popCloseBtn = document.createElement('button');
  popCloseBtn.type = 'button';
  popCloseBtn.textContent = 'Close';
  const popBtnRow = document.createElement('div');
  popBtnRow.style.display = 'flex';
  popBtnRow.style.flexWrap = 'wrap';
  popBtnRow.style.gap = '6px';
  popBtnRow.append(popCommentBtn, popDictateBtn, popCloseBtn);
  // One comment box for comments and to-dos: the To-do switch saves it as a to-do.
  const popTodo = createTodoToggle();
  popTodo.onChange((on) => {
    popCommentBtn.textContent = on ? 'Save To-do' : 'Save Comment';
  });
  popover.append(popPreview, popCommentBox, popTodo.element, popBtnRow);

  // Floating backslash command completion menu & shared parameter picker
  const cmdMenu = document.createElement('div');
  cmdMenu.className = 'palimtex-cmd-menu';
  const parameterPicker = createParameterPicker(shell);

  shell.append(toolbar, conflictBanner, figureDialog, workspace, popover, cmdMenu);
  container.appendChild(shell);

  let currentRelPath = '';
  let currentSource = '';
  let currentBaseSha256 = '';
  let currentMode: EditorMode = 'suggesting';
  let currentViewMode: ViewMode = 'redline';
  let currentProj: ProjectionResult = projectLatexToDoc('');
  let currentComments: Comment[] = [];
  let currentRevisions: Revision[] = [];
  let currentBatches: RevisionBatch[] = [];
  let currentConflicts: BatchConflict[] = [];
  let currentImageUris: Record<string, string> = {};
  let currentPendingImageUris: Record<string, string> = {};
  /**
   * Update image maps (a missing map means unchanged); figure cards refresh their proposed
   * image when it changes.
   */
  const setImageMaps = (images?: Record<string, string>, pending?: Record<string, string>) => {
    if (images) currentImageUris = images;
    if (pending && JSON.stringify(pending) !== JSON.stringify(currentPendingImageUris)) {
      currentPendingImageUris = pending;
      window.dispatchEvent(new Event('palimtex:pending-images'));
    }
  };
  const resolveFigureImage = (raw: string) => currentPendingImageUris[raw] ?? currentImageUris[raw];
  let currentInputContents: Record<string, { relPath: string; text: string }> = {};
  let currentLatexIndex: LatexProjectIndex = {
    bibEntries: [],
    registeredBibFiles: [],
    unregisteredBibFiles: [],
    duplicateKeys: {},
    labels: [],
    packages: { packages: [], citationPackage: 'standard', citationStyle: 'numeric' },
  };
  let currentSelection: ResolvedSelectionRange | null = null;
  let activeCommentId: string | null = null;
  let editingCommentId: string | null = null;
  let editingRevisionId: string | null = null;
  let activeSnippetEditor: DocSnippetEditor | null = null;
  let pendingRestoreOffset: number | null = null;
  let pendingRestoreFocus = false;
  let previewCommentRange: PreviewCommentRange | null = null;
  let draggingHandle: { commentId: string; fixedEdge: number } | null = null;
  let isPointerDraggingInEditor = false;
  let viewReady = false;
  let suggestingController: SuggestingController | null = null;
  let suggestFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let hydratedRevisionIds = new Set<string>();
  const sessionTrackedRevisionIds = new Set<string>();
  let preSyncActiveRevIds = new Set<string>();
  let inFlightSuggestSync = false;

  const getActiveRelPathRevIds = (): Set<string> => {
    const ids = new Set<string>();
    if (!currentRelPath) return ids;
    for (const r of currentRevisions) {
      if (isActiveRevision(r) && r.sourceOps.some((op) => op.relPath === currentRelPath)) {
        ids.add(r.revisionId);
      }
    }
    return ids;
  };
  let needsResyncAfterUpdate = false;
  let imeCompStartPos: number | null = null;
  const ime = createImeCompositionGuard();
  const cmdController = new CommandCompositionController({
    mode: currentMode,
    packages: currentLatexIndex.packages,
  });
  let cmdTarget:
    | {
        kind: 'main';
      }
    | {
        kind: 'snippet';
        snippetEditor: DocSnippetEditor;
        snippetView: EditorView;
      }
    | null = null;

  const getCitationDisplayLabel = (keys: string[], raw: string): string =>
    formatCitationDisplay(keys, raw, currentLatexIndex);

  const cancelCommandComposition = () => {
    const activeTarget = cmdTarget;
    cmdTarget = null;
    cmdController.cancel();
    cmdMenu.style.display = 'none';
    if (activeTarget?.kind === 'main' && viewReady) {
      setCommandCompositionPreedit(view, { active: false, pmFrom: 0, query: '' });
    } else if (activeTarget?.kind === 'snippet') {
      setCommandCompositionPreedit(activeTarget.snippetView, {
        active: false,
        pmFrom: 0,
        query: '',
      });
    }
  };

  const commitSourceRangeCommand = (
    from: number,
    to: number,
    latex: string,
    explanation: string,
  ) => {
    if (!currentRelPath || currentMode === 'reviewing') return;
    const opKind = from === to ? 'insert' : latex.length === 0 ? 'delete' : 'replace';
    const op = makeOp(currentSource, currentRelPath, from, to, latex, opKind);
    if (currentMode === 'editing') {
      pendingRestoreOffset = from + latex.length;
      pendingRestoreFocus = true;
      vscode?.postMessage({ type: 'edit.applyOps', ops: [op] });
    } else if (currentMode === 'suggesting') {
      flushSuggestingNow();
      vscode?.postMessage({
        type: 'suggest.propose',
        batchName: `${explanation} in ${currentRelPath}`,
        revisions: [{ sourceOps: [op], explanation }],
      });
    }
  };

  const openCommandParameterEditor = (
    cmd: LatexCommandDef,
    anchor: NonNullable<ReturnType<CommandCompositionController['getState']>['anchor']>,
    target: NonNullable<typeof cmdTarget>,
    anchorRect: { left: number; right: number; top: number; bottom: number },
    preservedParams?: Record<string, unknown>,
  ) => {
    cmdMenu.style.display = 'none';
    if (target.kind === 'main' && viewReady) {
      setCommandCompositionPreedit(view, { active: false, pmFrom: 0, query: '' });
    } else if (target.kind === 'snippet') {
      setCommandCompositionPreedit(target.snippetView, { active: false, pmFrom: 0, query: '' });
    }

    const commitParamOutput = (latex: string, explanation: string) => {
      if (target.kind === 'snippet') {
        cmdTarget = null;
        cmdController.cancel();
        target.snippetEditor.replaceSpanWithLatex(anchor.pmFrom, anchor.pmTo, latex);
        return;
      }
      const reval = cmdController.revalidateAnchor(currentSource, currentBaseSha256);
      cmdTarget = null;
      cmdController.cancel();
      if (!reval.ok) {
        showErrorBanner(reval.reason);
        return;
      }
      commitSourceRangeCommand(reval.from, reval.to, latex, explanation);
    };

    const handleGoBack = (draft?: Record<string, unknown>) => {
      cmdController.goBackToCommands(draft);
      renderCommandMenu(anchorRect, target);
      if (target.kind === 'main') {
        setCommandCompositionPreedit(view, {
          active: true,
          pmFrom: anchor.pmFrom,
          query: cmdController.getState().query,
        });
        view.focus();
      } else {
        setCommandCompositionPreedit(target.snippetView, {
          active: true,
          pmFrom: anchor.pmFrom,
          query: cmdController.getState().query,
        });
        target.snippetView.focus();
      }
    };

    if (cmd.paramKind === 'citation') {
      const savedKeys = Array.isArray(preservedParams?.keys)
        ? (preservedParams.keys as string[])
        : [];
      const savedCmd =
        typeof preservedParams?.command === 'string' ? preservedParams.command : cmd.cmdKey;
      parameterPicker.open(
        {
          kind: 'citation',
          title: `Citation (${cmd.latexName})`,
          command: savedCmd,
          keys: savedKeys,
          prenote: typeof preservedParams?.prenote === 'string' ? preservedParams.prenote : '',
          postnote: typeof preservedParams?.postnote === 'string' ? preservedParams.postnote : '',
          canGoBack: true,
          index: currentLatexIndex,
          onConfirm: ({ latex }) => commitParamOutput(latex, `Insert ${cmd.latexName}`),
          onBack: (draft) => handleGoBack(draft),
          onCancel: cancelCommandComposition,
        },
        anchorRect,
      );
      return;
    }

    if (cmd.paramKind === 'reference') {
      const savedCmd =
        typeof preservedParams?.command === 'string' ? preservedParams.command : cmd.cmdKey;
      parameterPicker.open(
        {
          kind: 'reference',
          title: `Reference (${cmd.latexName})`,
          command: savedCmd,
          target: typeof preservedParams?.target === 'string' ? preservedParams.target : '',
          canGoBack: true,
          index: currentLatexIndex,
          onConfirm: ({ latex }) => commitParamOutput(latex, `Insert ${cmd.latexName}`),
          onBack: (draft) => handleGoBack(draft),
          onCancel: cancelCommandComposition,
        },
        anchorRect,
      );
      return;
    }

    if (cmd.paramKind === 'environment') {
      parameterPicker.open(
        {
          kind: 'environment',
          canGoBack: true,
          onConfirmEnv: (env, latex) => {
            if (env === 'figure' && target.kind === 'main') {
              cancelCommandComposition();
              flushSuggestingNow();
              figureDialog.style.display = 'flex';
              vscode?.postMessage({ type: 'images.list' });
              return;
            }
            const resolvedLatex =
              latex ||
              `\\begin{figure}[t]\n\\centering\n\\includegraphics[width=\\linewidth]{figure.png}\n\\caption{Caption}\n\\end{figure}`;
            commitParamOutput(resolvedLatex, `Insert \\begin{${env}}`);
          },
          onBack: () => handleGoBack(),
          onCancel: cancelCommandComposition,
        },
        anchorRect,
      );
      return;
    }

    const placeholderMap: Record<string, string> = {
      footnote: 'Footnote text...',
      label: 'Label key (e.g. sec:intro, eq:loss)...',
      section: 'Heading title...',
    };
    parameterPicker.open(
      {
        kind: 'text',
        command: cmd.cmdKey,
        title: `Insert ${cmd.latexName}`,
        placeholder: placeholderMap[cmd.paramKind ?? 'footnote'] ?? 'Parameter value...',
        initialValue:
          typeof preservedParams?.value === 'string'
            ? preservedParams.value
            : anchor.quote && anchor.hasSelection
              ? anchor.quote
              : '',
        canGoBack: true,
        formatLatex: (val) => `${cmd.latexName}{${val.trim()}}`,
        onConfirm: ({ latex }) => commitParamOutput(latex, `Insert ${cmd.latexName}`),
        onBack: (draft) => handleGoBack(draft),
        onCancel: cancelCommandComposition,
      },
      anchorRect,
    );
  };

  const executeConfirmedCommandResult = (
    confirmed: ReturnType<CommandCompositionController['confirmCommand']>,
    target: NonNullable<typeof cmdTarget>,
    anchorRect: { left: number; right: number; top: number; bottom: number },
  ) => {
    if (confirmed.kind === 'none') {
      renderCommandMenu(anchorRect, target);
      return;
    }
    if (confirmed.kind === 'commit_direct') {
      const { command, anchor } = confirmed;
      cancelCommandComposition();
      const targetView = target.kind === 'snippet' ? target.snippetView : view;
      if (command.id === 'backslash') {
        if (target.kind === 'snippet') {
          target.snippetEditor.replaceSpanWithLatex(anchor.pmFrom, anchor.pmTo, '\\');
        } else {
          const reval = locateRebasedOrOriginal(anchor);
          if (!reval.ok) {
            showErrorBanner(reval.reason);
            return;
          }
          commitSourceRangeCommand(reval.from, reval.to, '\\', 'Insert backslash');
        }
        return;
      }
      if (command.id === 'textbf') toggleBoldCommand(targetView.state, targetView.dispatch);
      else if (command.id === 'textit' || command.id === 'emph') {
        toggleItalicCommand(targetView.state, targetView.dispatch);
      } else if (command.id === 'underline') {
        toggleUnderlineCommand(targetView.state, targetView.dispatch);
      }
      targetView.focus();
      return;
    }

    openCommandParameterEditor(
      confirmed.command,
      confirmed.anchor,
      target,
      anchorRect,
      confirmed.preservedParams,
    );
  };

  const locateRebasedOrOriginal = (
    snap: NonNullable<ReturnType<CommandCompositionController['getState']>['anchor']>,
  ) => {
    const tmp = new CommandCompositionController();
    tmp.start(snap);
    return tmp.revalidateAnchor(currentSource, currentBaseSha256);
  };

  const renderCommandMenu = (
    anchorRect: { left: number; right: number; top: number; bottom: number },
    target: NonNullable<typeof cmdTarget>,
  ) => {
    const state = cmdController.getState();
    if (state.stage !== 'composing' || !state.anchor) {
      cmdMenu.style.display = 'none';
      return;
    }

    const prevScrollTop = cmdMenu.scrollTop;
    let activeItemEl: HTMLButtonElement | null = null;

    cmdMenu.innerHTML = '';
    if (state.candidates.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'palimtex-picker-muted';
      empty.style.padding = '6px 8px';
      empty.textContent = `No matching command for "\\${state.query}" (Esc to cancel)`;
      cmdMenu.appendChild(empty);
    } else {
      state.candidates.forEach((cmd, idx) => {
        const item = document.createElement('button');
        item.type = 'button';
        const isActive = idx === state.selectedIndex;
        item.className = `palimtex-cmd-menu-item${isActive ? ' active' : ''}`;
        if (isActive) activeItemEl = item;
        const mainCol = document.createElement('div');
        mainCol.className = 'palimtex-cmd-menu-main';
        const nameSpan = document.createElement('span');
        nameSpan.className = 'palimtex-cmd-menu-name';
        nameSpan.textContent = cmd.latexName;
        const descSpan = document.createElement('span');
        descSpan.className = 'palimtex-cmd-menu-desc';
        descSpan.textContent = cmd.description;
        mainCol.append(nameSpan, descSpan);
        item.appendChild(mainCol);
        if (cmd.paramHint) {
          const badge = document.createElement('span');
          badge.className = 'palimtex-cmd-menu-badge';
          badge.textContent = cmd.paramHint;
          item.appendChild(badge);
        }
        item.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
        });
        item.addEventListener('click', () => {
          cmdController.setSelectedIndex(idx);
          const confirmed = cmdController.confirmCommand(cmd);
          executeConfirmedCommandResult(confirmed, target, anchorRect);
        });
        cmdMenu.appendChild(item);
      });
    }

    cmdMenu.style.visibility = 'hidden';
    cmdMenu.style.display = 'flex';
    const left = Math.min(window.innerWidth - 332, Math.max(12, anchorRect.left));
    const h = cmdMenu.offsetHeight || 220;
    let top = anchorRect.bottom + 6;
    if (top + h > window.innerHeight - 12) {
      top = Math.max(48, anchorRect.top - h - 6);
    }
    cmdMenu.style.left = `${left}px`;
    cmdMenu.style.top = `${top}px`;
    cmdMenu.style.visibility = 'visible';
    cmdMenu.scrollTop = prevScrollTop;
    (activeItemEl as HTMLButtonElement | null)?.scrollIntoView({ block: 'nearest' });
  };

  const handleCommandKeyEvent = (
    key: 'type' | 'backspace' | 'up' | 'down' | 'confirm' | 'escape',
    char?: string,
  ) => {
    if (!cmdTarget) return;
    const state = cmdController.getState();
    if (state.stage !== 'composing' || !state.anchor) return;
    const target = cmdTarget;
    const targetView = target.kind === 'snippet' ? target.snippetView : view;
    const coords = targetView.coordsAtPos(state.anchor.pmFrom);
    const anchorRect = {
      left: coords.left,
      right: coords.right,
      top: coords.top,
      bottom: coords.bottom,
    };

    if (key === 'escape') {
      cancelCommandComposition();
      return;
    }
    if (key === 'up') {
      cmdController.moveSelection(-1);
      renderCommandMenu(anchorRect, target);
      return;
    }
    if (key === 'down') {
      cmdController.moveSelection(1);
      renderCommandMenu(anchorRect, target);
      return;
    }
    if (key === 'backspace') {
      if (state.query.length === 0) {
        cancelCommandComposition();
        return;
      }
      const next = cmdController.setQuery(state.query.slice(0, -1));
      setCommandCompositionPreedit(targetView, {
        active: true,
        pmFrom: next.anchor!.pmFrom,
        query: next.query,
      });
      renderCommandMenu(anchorRect, target);
      return;
    }
    if (key === 'type' && char) {
      const next = cmdController.setQuery(state.query + char);
      setCommandCompositionPreedit(targetView, {
        active: true,
        pmFrom: next.anchor!.pmFrom,
        query: next.query,
      });
      renderCommandMenu(anchorRect, target);
      return;
    }
    if (key === 'confirm') {
      const confirmed = cmdController.confirmCommand();
      executeConfirmedCommandResult(confirmed, target, anchorRect);
    }
  };

  const syncViewModeClass = () => {
    editorHost.classList.toggle('palimtex-view-clean', currentViewMode === 'clean_proposed');
  };
  syncViewModeClass();

  const renderSuggestionContent = (el: HTMLElement, text: string, isDisplayBlock: boolean) => {
    if (isDisplayBlock) {
      const { html } = renderKatexPrepared(text, true);
      if (html) {
        el.innerHTML = html;
        return;
      }
    }
    renderRichLatexSnippet(el, expandPreviewMacros(text));
  };

  const showErrorBanner = (err: unknown) => {
    const msgText = errorMessage(err);
    conflictBannerMsg.textContent = `PalimTeX Webview Error: ${msgText}`;
    conflictBanner.style.display = 'flex';
  };

  const wireDictateButton = (btn: HTMLButtonElement, targetBox: HTMLTextAreaElement) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      targetBox.focus();
      const end = targetBox.value.length;
      targetBox.setSelectionRange(end, end);
      setTimeout(() => {
        vscode?.postMessage({ type: 'comment.dictate' });
      }, 30);
    });
  };

  const buildCompositionSnapshot = (
    targetView: EditorView,
    from: number,
    to: number,
    proj: ProjectionResult | null,
    sourceText: string,
    relPath: string,
    baseSha: string,
  ) => {
    let sourceFrom = 0;
    let sourceTo = 0;
    let blockId = '';
    if (proj && sourceText !== undefined) {
      if (to > from) {
        const mapped = resolveSelectionToSourceRange(
          proj,
          sourceText,
          relPath,
          from,
          to,
          targetView.state.doc,
        );
        if (mapped) {
          sourceFrom = mapped.from;
          sourceTo = mapped.to;
          blockId = mapped.blockId;
        }
      } else {
        const mappedOffset = resolvePmPosToSourceOffset(proj, from, targetView.state.doc);
        if (mappedOffset !== null) {
          sourceFrom = mappedOffset;
          sourceTo = mappedOffset;
        }
      }
    }
    const $from = targetView.state.doc.resolve(from);
    const parentType = $from.parent.type.name;
    return {
      pmFrom: from,
      pmTo: to,
      sourceFrom,
      sourceTo,
      quote: sourceText.slice(sourceFrom, sourceTo),
      prefix: sourceText.slice(Math.max(0, sourceFrom - 40), sourceFrom),
      suffix: sourceText.slice(sourceTo, Math.min(sourceText.length, sourceTo + 40)),
      relPath,
      baseSha256: baseSha,
      hasSelection: to > from,
      atBlockStart: $from.parentOffset === 0,
      insideHeadingOrCaption: parentType === 'heading' || parentType === 'caption_block',
      blockId,
    };
  };

  const handleMainAtomActivate = (
    node: PMNode,
    dom: HTMLElement,
    getPos: () => number | undefined,
  ) => {
    const pos = getPos();
    if (pos === undefined || !currentRelPath) return;
    const raw = String(node.attrs.raw ?? '');
    const anchorRect = dom.getBoundingClientRect();

    if (currentMode === 'reviewing') {
      showErrorBanner(
        'Cannot edit citations or references in Reviewing mode; switch to Suggesting or Editing mode.',
      );
      return;
    }

    const pendingMark = node.marks.find((m) => m.type.name === 'pending_insert');
    const pendingRevId = pendingMark ? String(pendingMark.attrs.revisionId ?? '') : '';
    if (pendingRevId && !pendingRevId.startsWith('DRAFT-')) {
      const targetRev = currentRevisions.find((r) => r.revisionId === pendingRevId);
      const targetOp = targetRev?.sourceOps.length === 1 ? targetRev.sourceOps[0] : undefined;
      if (targetRev && targetOp && targetOp.replacement.includes(raw)) {
        const openPendingFallback = () => {
          editingRevisionId = targetRev.revisionId;
          refreshCardsRail();
        };
        const commitPendingAtomReplacement = (newLatex: string) => {
          const nextReplacement = targetOp.replacement.replace(raw, newLatex);
          if (nextReplacement === targetOp.replacement) return;
          vscode?.postMessage({
            type: 'revision.amend',
            revisionId: targetRev.revisionId,
            sourceOps: [{ ...targetOp, replacement: nextReplacement }],
            explanation: targetRev.explanation,
            reason: 'Updated citation/reference in pending proposal',
          });
        };
        if (node.type.name === 'citation_chip') {
          const parsed = parseCitationCommand(raw);
          if (!parsed) {
            openPendingFallback();
            return;
          }
          parameterPicker.open(
            {
              kind: 'citation',
              title: `Edit Pending Citation (${targetRev.revisionId})`,
              command: parsed.command,
              starred: parsed.starred,
              keys: parsed.keys,
              prenote: parsed.prenote,
              postnote: parsed.postnote,
              rawLatex: raw,
              confirmLabel: 'Update Proposal',
              allowRawFallback: true,
              index: currentLatexIndex,
              onConfirm: ({ latex }) => commitPendingAtomReplacement(latex),
              onRawFallback: openPendingFallback,
            },
            anchorRect,
          );
          return;
        }
        if (node.type.name === 'ref_chip') {
          const parsed = parseReferenceCommand(raw);
          if (!parsed) {
            openPendingFallback();
            return;
          }
          parameterPicker.open(
            {
              kind: 'reference',
              title: `Edit Pending Reference (${targetRev.revisionId})`,
              command: parsed.command,
              target: parsed.target,
              rawLatex: raw,
              confirmLabel: 'Update Proposal',
              allowRawFallback: true,
              index: currentLatexIndex,
              onConfirm: ({ latex }) => commitPendingAtomReplacement(latex),
              onRawFallback: openPendingFallback,
            },
            anchorRect,
          );
          return;
        }
      }
    }

    const mapped = resolveSelectionToSourceRange(
      currentProj,
      currentSource,
      currentRelPath,
      pos,
      pos + node.nodeSize,
      view.state.doc,
    );
    if (!mapped || currentSource.slice(mapped.from, mapped.to) !== raw) {
      if (mapped) {
        vscode?.postMessage({
          type: 'source.jumpToOffset',
          relPath: currentRelPath,
          offset: mapped.from,
        });
      }
      return;
    }

    const openRawSource = () => {
      vscode?.postMessage({
        type: 'source.jumpToOffset',
        relPath: currentRelPath,
        offset: mapped.from,
      });
    };

    if (node.type.name === 'citation_chip') {
      const parsed = parseCitationCommand(raw);
      if (!parsed) {
        openRawSource();
        return;
      }
      parameterPicker.open(
        {
          kind: 'citation',
          title: 'Edit Citation',
          command: parsed.command,
          starred: parsed.starred,
          keys: parsed.keys,
          prenote: parsed.prenote,
          postnote: parsed.postnote,
          rawLatex: raw,
          confirmLabel: currentMode === 'editing' ? 'Update' : 'Propose Update',
          allowRawFallback: true,
          index: currentLatexIndex,
          onConfirm: ({ latex }) =>
            commitSourceRangeCommand(mapped.from, mapped.to, latex, `Update citation`),
          onRawFallback: openRawSource,
        },
        anchorRect,
      );
      return;
    }

    if (node.type.name === 'ref_chip') {
      const parsed = parseReferenceCommand(raw);
      if (!parsed) {
        openRawSource();
        return;
      }
      parameterPicker.open(
        {
          kind: 'reference',
          title: 'Edit Cross-Reference',
          command: parsed.command,
          target: parsed.target,
          rawLatex: raw,
          confirmLabel: currentMode === 'editing' ? 'Update' : 'Propose Update',
          allowRawFallback: true,
          index: currentLatexIndex,
          onConfirm: ({ latex }) =>
            commitSourceRangeCommand(mapped.from, mapped.to, latex, `Update reference`),
          onRawFallback: openRawSource,
        },
        anchorRect,
      );
    }
  };

  window.addEventListener('mousedown', (ev) => {
    const t = ev.target as HTMLElement | null;
    if (cmdController.getState().stage === 'composing' && !t?.closest('.palimtex-cmd-menu')) {
      cancelCommandComposition();
    }
  });

  const createPlugins = () => [
    createCommandCompositionPlugin({
      getMode: () => currentMode,
      isImeComposing: () => ime.composing,
      isActive: () => cmdTarget?.kind === 'main' && cmdController.getState().stage === 'composing',
      onTrigger: ({ view: triggerView, from, to }) => {
        hidePopover();
        parameterPicker.close();
        const snap = buildCompositionSnapshot(
          triggerView,
          from,
          to,
          currentProj,
          currentSource,
          currentRelPath,
          currentBaseSha256,
        );
        cmdController.updateContext({
          mode: currentMode,
          packages: currentLatexIndex.packages,
          allowBlockCommands: true,
        });
        cmdTarget = { kind: 'main' };
        cmdController.start(snap);
        setCommandCompositionPreedit(triggerView, { active: true, pmFrom: from, query: '' });
        const coords = triggerView.coordsAtPos(from);
        renderCommandMenu(
          { left: coords.left, right: coords.right, top: coords.top, bottom: coords.bottom },
          cmdTarget,
        );
        vscode?.postMessage({ type: 'latex.requestIndex' });
      },
      onKeyCommand: handleCommandKeyEvent,
    }),
    ...createNativeEditingPlugins({ getMode: () => currentMode }),
    new Plugin<DecorationSet>({
      key: suggestionPluginKey,
      state: {
        init(_cfg, state) {
          return buildSuggestionDecorations(
            state.doc,
            currentRevisions,
            currentViewMode,
            currentProj,
            currentRelPath || undefined,
            currentComments,
            activeCommentId,
            previewCommentRange,
            currentSelection ? { from: currentSelection.from, to: currentSelection.to } : null,
            renderSuggestionContent,
            hydratedRevisionIds,
            resolveFigureImage,
          ).decorationSet;
        },
        apply(tr, oldSet, _oldState, newState) {
          if (tr.docChanged || tr.getMeta(suggestionPluginKey)) {
            return buildSuggestionDecorations(
              newState.doc,
              currentRevisions,
              currentViewMode,
              currentProj,
              currentRelPath || undefined,
              currentComments,
              activeCommentId,
              previewCommentRange,
              currentSelection ? { from: currentSelection.from, to: currentSelection.to } : null,
              renderSuggestionContent,
              hydratedRevisionIds,
              resolveFigureImage,
            ).decorationSet;
          }
          return oldSet.map(tr.mapping, tr.doc);
        },
      },
      props: {
        decorations(state) {
          return suggestionPluginKey.getState(state) ?? DecorationSet.empty;
        },
      },
    }),
  ];

  const rebuildEditorView = (targetSourceOffset?: number) => {
    const prevScrollTop = editorPane.scrollTop;
    const hadFocus = view.hasFocus();
    let desiredSourceOffset = targetSourceOffset;
    if (desiredSourceOffset === undefined && currentRelPath && !currentProj.isEmptyPlaceholder) {
      const sel = view.state.selection;
      const mapped = resolveSelectionToSourceRange(
        currentProj,
        currentSource,
        currentRelPath,
        sel.from,
        sel.to,
        view.state.doc,
      );
      if (mapped) desiredSourceOffset = mapped.to;
    }

    currentProj = projectLatexToDoc(currentSource);
    let initialDoc = currentProj.doc;
    if (currentMode === 'suggesting' && currentRelPath && !currentProj.isEmptyPlaceholder) {
      const hydrated = hydrateInlineRevisionsIntoDoc(
        currentSource,
        currentRelPath,
        currentProj,
        currentRevisions,
      );
      initialDoc = hydrated.doc;
      hydratedRevisionIds = hydrated.hydratedRevisionIds;
    } else {
      hydratedRevisionIds = new Set<string>();
    }

    let nextState = EditorState.create({
      schema: palimtexSchema,
      doc: initialDoc,
      plugins: createPlugins(),
    });

    if (desiredSourceOffset !== undefined && !currentProj.isEmptyPlaceholder) {
      const pmTarget = resolveSourceRangeToPmRange(
        currentProj,
        desiredSourceOffset,
        desiredSourceOffset,
        nextState.doc,
      );
      if (pmTarget) {
        const clamped = Math.max(0, Math.min(pmTarget.from, nextState.doc.content.size));
        nextState = nextState.apply(
          nextState.tr.setSelection(TextSelection.near(nextState.doc.resolve(clamped))),
        );
      }
    }

    view.updateState(nextState);
    refreshTableCommentHighlights();
    editorPane.scrollTop = prevScrollTop;
    if (hadFocus) view.focus();
  };

  const initSuggestingController = () => {
    suggestingController = new SuggestingController({
      relPath: currentRelPath,
      source: currentSource,
    });
  };

  const computeMatchingHydratedIds = (doc: PMNode): Set<string> => {
    if (!currentRelPath || currentProj.isEmptyPlaceholder) return new Set<string>();
    const runs = extractTrackedRuns(currentSource, currentRelPath, currentProj, doc);
    const nextHydrated = new Set<string>();
    const occupied: Array<{ from: number; to: number }> = [];
    for (const rev of currentRevisions) {
      if (!isHydratableInlineRevision(rev, currentRelPath, currentProj, occupied)) continue;
      const matchesRun = runs.some((run) =>
        rev.sourceOps.some(
          (op) =>
            op.relPath === currentRelPath &&
            (op.from === op.to && run.op.from === run.op.to
              ? op.from === run.op.from
              : op.from <= run.op.to && run.op.from <= op.to),
        ),
      );
      if (matchesRun) {
        nextHydrated.add(rev.revisionId);
        for (const op of rev.sourceOps) {
          occupied.push({ from: op.from, to: op.to });
        }
      }
    }
    return nextHydrated;
  };

  const flushSuggestingNow = () => {
    if (suggestFlushTimer) {
      clearTimeout(suggestFlushTimer);
      suggestFlushTimer = null;
    }
    if (currentMode !== 'suggesting' || !currentRelPath || !vscode) {
      draftBadge.style.display = 'none';
      return;
    }
    if (inFlightSuggestSync) {
      needsResyncAfterUpdate = true;
      return;
    }

    const plan = planSuggestingSync(
      currentSource,
      currentRelPath,
      currentProj,
      view.state.doc,
      currentRevisions,
      hydratedRevisionIds,
      sessionTrackedRevisionIds,
    );
    if (plan.syncOps.length === 0) {
      draftBadge.style.display = 'none';
      return;
    }

    preSyncActiveRevIds = getActiveRelPathRevIds();
    inFlightSuggestSync = true;
    draftBadge.textContent = 'Syncing suggestion...';
    draftBadge.style.display = 'inline-block';
    vscode.postMessage({ type: 'suggest.sync', ops: plan.syncOps });
  };

  const refreshTableCommentHighlights = () => {
    const openComments = currentComments.filter((c) => isActionableComment(c));
    editorHost
      .querySelectorAll<HTMLElement>('.palimtex-table-cell, .palimtex-math-block')
      .forEach((cell) => {
        const isMath = cell.classList.contains('palimtex-math-block');
        const cellRel = cell.dataset.relPath ?? currentRelPath;
        const sf = Number(cell.dataset.srcFrom);
        const st = Number(cell.dataset.srcTo);
        const rf = Number(cell.dataset.rawFrom);
        const rt = Number(cell.dataset.rawTo);
        const cellFrom = st > sf ? sf : rf;
        const cellTo = st > sf ? st : rt;
        let hasAny = false;
        let hasActive = false;

        if (Number.isFinite(cellFrom) && Number.isFinite(cellTo) && cellTo > cellFrom) {
          for (const cmt of openComments) {
            const { relPath: cRel, from: cFrom, to: cTo } = anchorSpan(cmt.anchor);
            if (cRel !== cellRel) continue;
            if (
              typeof cFrom === 'number' &&
              typeof cTo === 'number' &&
              cTo > cellFrom &&
              cFrom < cellTo
            ) {
              hasAny = true;
              if (cmt.commentId === activeCommentId) {
                hasActive = true;
              }
            }
          }
        }
        cell.classList.toggle(
          isMath ? 'palimtex-math-block-commented' : 'palimtex-table-cell-commented',
          hasAny,
        );
        cell.classList.toggle(
          isMath ? 'palimtex-math-block-commented-active' : 'palimtex-table-cell-commented-active',
          hasActive,
        );
      });
  };

  const focusRevisionInEditor = (revisionId: string) => {
    const matches = editorHost.querySelectorAll<HTMLElement>(
      `[data-revision-id="${CSS.escape(revisionId)}"]`,
    );
    const first = matches[0];
    if (!first) return;
    first.scrollIntoView({ behavior: 'smooth', block: 'center' });
    matches.forEach((node) => {
      node.classList.add('palimtex-rev-focus');
      setTimeout(() => node.classList.remove('palimtex-rev-focus'), 1500);
    });
  };

  /** Rail section title with optional one-click actions over everything listed below it. */
  const railHeader = (
    label: string,
    actions: Array<{ label: string; title: string; run: () => void }>,
  ): HTMLElement => {
    const head = document.createElement('div');
    head.className = 'palimtex-rail-head';
    const title = document.createElement('div');
    title.className = 'palimtex-rail-title';
    title.textContent = label;
    head.appendChild(title);
    if (actions.length > 0) {
      const group = document.createElement('div');
      group.className = 'palimtex-rail-head-actions';
      for (const action of actions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = action.label;
        btn.title = action.title;
        btn.addEventListener('click', action.run);
        group.appendChild(btn);
      }
      head.appendChild(group);
    }
    return head;
  };

  /** Bring the active comment card into view and flash it (after clicking its highlight). */
  const revealActiveCommentCard = () => {
    const el = cardsRail.querySelector<HTMLElement>('.palimtex-card-active');
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    el.classList.add('palimtex-card-flash');
    setTimeout(() => el.classList.remove('palimtex-card-flash'), 1200);
  };

  const refreshCardsRail = () => {
    if (activeSnippetEditor) {
      activeSnippetEditor.destroy();
      activeSnippetEditor = null;
    }
    cardsRail.innerHTML = '';
    const cards = buildRevisionCards(
      currentRevisions,
      currentBatches,
      currentConflicts,
      currentRelPath || undefined,
    );
    const revisionIds = cards.flatMap((card) => card.revisionIds);
    cardsRail.appendChild(
      railHeader(
        `Revisions (${currentViewMode === 'redline' ? 'Redline' : 'Clean Proposed'})`,
        revisionIds.length === 0
          ? []
          : [
              {
                label: 'Accept all',
                title: 'Accept every suggestion listed for this file (asks first)',
                run: () =>
                  vscode?.postMessage({
                    type: 'review.bulk',
                    action: 'acceptSuggestions',
                    ids: revisionIds,
                  }),
              },
              {
                label: 'Reject all',
                title:
                  'Reject every suggestion listed here, with the rest of their batches (other files too); asks first',
                run: () =>
                  vscode?.postMessage({
                    type: 'review.bulk',
                    action: 'rejectSuggestions',
                    ids: revisionIds,
                  }),
              },
            ],
      ),
    );

    if (cards.length === 0) {
      const empty = document.createElement('div');
      empty.style.opacity = '0.7';
      empty.textContent = 'No active suggestions for this file.';
      cardsRail.appendChild(empty);
    }

    for (const card of cards) {
      const el = document.createElement('div');
      el.className = `palimtex-card${card.status === 'conflicting' ? ' palimtex-card-conflict' : ''}`;

      const head = document.createElement('div');
      head.className = 'palimtex-card-head';
      const title = document.createElement('strong');
      title.textContent = card.revisionIds.join(', ');
      const pill = document.createElement('span');
      pill.className = 'palimtex-pill';
      pill.textContent = card.provenance.agentName
        ? `${card.origin} · ${card.provenance.agentName}`
        : `${card.origin} · ${card.provenance.author}`;
      head.append(title, pill);
      el.appendChild(head);

      const batchLine = document.createElement('div');
      batchLine.style.fontSize = '11px';
      batchLine.style.opacity = '0.8';
      batchLine.textContent = `${card.batchId}: ${card.batchName}`;
      el.appendChild(batchLine);

      if (card.explanation) {
        const exp = document.createElement('div');
        exp.textContent = card.explanation;
        el.appendChild(exp);
      }

      const diffBox = document.createElement('div');
      diffBox.className = 'palimtex-card-diff';
      let hasDiff = false;
      for (const rev of card.revisions) {
        for (const op of rev.sourceOps) {
          if (op.expectedOriginal) {
            const delSpan = document.createElement('span');
            delSpan.className = 'palimtex-diff-del';
            delSpan.textContent = `- ${op.expectedOriginal}`;
            diffBox.appendChild(delSpan);
            hasDiff = true;
          }
          if (op.replacement) {
            const insSpan = document.createElement('span');
            insSpan.className = 'palimtex-diff-ins';
            insSpan.textContent = `+ ${op.replacement}`;
            diffBox.appendChild(insSpan);
            hasDiff = true;
          }
        }
      }
      if (hasDiff) {
        el.appendChild(diffBox);
      }

      el.style.cursor = 'pointer';
      el.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        const targetId = card.revisionIds[0];
        if (targetId) focusRevisionInEditor(targetId);
      });

      if (card.citedHistoryIds.length > 0) {
        const cited = document.createElement('div');
        cited.style.fontSize = '11px';
        cited.style.opacity = '0.85';
        cited.textContent = `Cited history: ${card.citedHistoryIds.join(', ')}`;
        el.appendChild(cited);
      }

      if (card.conflictReasons.length > 0) {
        const warn = document.createElement('div');
        warn.style.color = '#f59e0b';
        warn.style.fontSize = '11px';
        warn.textContent = `Conflict: ${card.conflictReasons.join('; ')}`;
        el.appendChild(warn);
      }

      const actions = document.createElement('div');
      actions.className = 'palimtex-card-actions';

      const disableCardButtons = () => {
        actions.querySelectorAll('button').forEach((btn) => {
          btn.disabled = true;
        });
      };

      if (card.canAcceptSingle) {
        const acc = document.createElement('button');
        acc.type = 'button';
        acc.className = 'primary';
        acc.textContent = 'Accept';
        acc.addEventListener('click', () => {
          disableCardButtons();
          flushSuggestingNow();
          vscode?.postMessage({ type: 'revision.accept', revisionIds: card.revisionIds });
        });
        actions.appendChild(acc);
      } else if (card.canAcceptGroup) {
        const accGrp = document.createElement('button');
        accGrp.type = 'button';
        accGrp.className = 'primary';
        accGrp.textContent = `Accept Group (${card.revisionIds.length})`;
        accGrp.addEventListener('click', () => {
          disableCardButtons();
          flushSuggestingNow();
          vscode?.postMessage({ type: 'revision.accept', revisionIds: card.revisionIds });
        });
        actions.appendChild(accGrp);
      }

      if (card.canAcceptBatch) {
        const accBatch = document.createElement('button');
        accBatch.type = 'button';
        accBatch.textContent = `Accept Batch (${card.batchPendingRevisionIds.length})`;
        accBatch.addEventListener('click', () => {
          disableCardButtons();
          flushSuggestingNow();
          vscode?.postMessage({ type: 'batch.accept', batchId: card.batchId });
        });
        actions.appendChild(accBatch);
      }

      const rej = document.createElement('button');
      rej.type = 'button';
      rej.textContent = card.canAcceptGroup ? 'Reject Group' : 'Reject';
      rej.addEventListener('click', () => {
        if (suggestFlushTimer) {
          clearTimeout(suggestFlushTimer);
          suggestFlushTimer = null;
        }
        disableCardButtons();
        for (const revId of card.revisionIds) {
          vscode?.postMessage({ type: 'revision.reject', revisionId: revId });
        }
      });
      actions.appendChild(rej);

      if (card.revisionIds.some((id) => id.startsWith('DRAFT-'))) {
        disableCardButtons();
      }

      const singleRev = card.revisions.length === 1 ? card.revisions[0]! : null;
      const singleOp =
        singleRev && singleRev.sourceOps.length === 1 ? singleRev.sourceOps[0]! : null;
      const isEditablePending = Boolean(
        singleRev && singleOp && !singleRev.revisionId.startsWith('DRAFT-'),
      );

      if (isEditablePending && singleRev) {
        const editRevBtn = document.createElement('button');
        editRevBtn.type = 'button';
        editRevBtn.textContent = editingRevisionId === singleRev.revisionId ? 'Close Edit' : 'Edit';
        editRevBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          editingRevisionId =
            editingRevisionId === singleRev.revisionId ? null : singleRev.revisionId;
          refreshCardsRail();
        });
        actions.appendChild(editRevBtn);
      }

      el.appendChild(actions);

      if (
        isEditablePending &&
        singleRev &&
        singleOp &&
        editingRevisionId === singleRev.revisionId
      ) {
        const panel = document.createElement('div');
        panel.className = 'palimtex-rev-edit-panel';
        panel.addEventListener('click', (e) => e.stopPropagation());

        const panelHead = document.createElement('div');
        panelHead.className = 'palimtex-card-head';
        const panelTitle = document.createElement('strong');
        panelTitle.textContent = `Amend ${singleRev.revisionId}`;
        const modeToggleBtn = document.createElement('button');
        modeToggleBtn.type = 'button';
        modeToggleBtn.textContent = 'Raw LaTeX';
        panelHead.append(panelTitle, modeToggleBtn);

        const editorWrap = document.createElement('div');
        const expInput = document.createElement('input');
        expInput.type = 'text';
        expInput.className = 'palimtex-picker-input';
        expInput.placeholder = 'Amendment explanation...';
        expInput.value = singleRev.explanation;

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'primary';
        saveBtn.textContent = 'Save Amendment';
        saveBtn.disabled = true;

        const cancelEditBtn = document.createElement('button');
        cancelEditBtn.type = 'button';
        cancelEditBtn.textContent = 'Cancel';

        const revEditorRef: { current: DocSnippetEditor | null } = { current: null };

        const revCmdPlugin = createCommandCompositionPlugin({
          getMode: () => 'suggesting',
          isImeComposing: () => false,
          isActive: () =>
            cmdTarget?.kind === 'snippet' &&
            cmdTarget.snippetEditor === revEditorRef.current &&
            cmdController.getState().stage === 'composing',
          onTrigger: ({ view: snippetView, from, to }) => {
            if (!revEditorRef.current) return;
            parameterPicker.close();
            const snap = buildCompositionSnapshot(
              snippetView,
              from,
              to,
              null,
              revEditorRef.current.getValue().latex,
              singleOp.relPath,
              '',
            );
            cmdController.updateContext({
              mode: 'suggesting',
              packages: currentLatexIndex.packages,
              allowBlockCommands: false,
            });
            cmdTarget = { kind: 'snippet', snippetEditor: revEditorRef.current, snippetView };
            cmdController.start(snap);
            setCommandCompositionPreedit(snippetView, { active: true, pmFrom: from, query: '' });
            const coords = snippetView.coordsAtPos(from);
            renderCommandMenu(
              { left: coords.left, right: coords.right, top: coords.top, bottom: coords.bottom },
              cmdTarget,
            );
            vscode?.postMessage({ type: 'latex.requestIndex' });
          },
          onKeyCommand: handleCommandKeyEvent,
        });

        const handleRevisionAtomActivate = (
          node: PMNode,
          dom: HTMLElement,
          getPos: () => number | undefined,
        ) => {
          const ed = revEditorRef.current;
          if (!ed) return;
          const atomPos = getPos();
          if (atomPos === undefined) return;
          const raw = String(node.attrs.raw ?? '');
          const rect = dom.getBoundingClientRect();
          if (node.type.name === 'citation_chip') {
            const parsed = parseCitationCommand(raw);
            if (!parsed) {
              if (ed.getMode() === 'doc') {
                const res = ed.toggleMode();
                modeToggleBtn.textContent = res.mode === 'doc' ? 'Raw LaTeX' : 'Doc View';
              }
              return;
            }
            parameterPicker.open(
              {
                kind: 'citation',
                title: `Edit Citation in ${singleRev.revisionId}`,
                command: parsed.command,
                starred: parsed.starred,
                keys: parsed.keys,
                prenote: parsed.prenote,
                postnote: parsed.postnote,
                rawLatex: raw,
                confirmLabel: 'Apply to Proposal',
                allowRawFallback: true,
                index: currentLatexIndex,
                onConfirm: ({ latex }) => {
                  ed.replaceSpanWithLatex(atomPos, atomPos + node.nodeSize, latex);
                },
                onRawFallback: () => {
                  if (ed.getMode() === 'doc') {
                    const res = ed.toggleMode();
                    modeToggleBtn.textContent = res.mode === 'doc' ? 'Raw LaTeX' : 'Doc View';
                  }
                },
              },
              rect,
            );
            return;
          }
          if (node.type.name === 'ref_chip') {
            const parsed = parseReferenceCommand(raw);
            if (!parsed) {
              if (ed.getMode() === 'doc') {
                const res = ed.toggleMode();
                modeToggleBtn.textContent = res.mode === 'doc' ? 'Raw LaTeX' : 'Doc View';
              }
              return;
            }
            parameterPicker.open(
              {
                kind: 'reference',
                title: `Edit Reference in ${singleRev.revisionId}`,
                command: parsed.command,
                target: parsed.target,
                rawLatex: raw,
                confirmLabel: 'Apply to Proposal',
                allowRawFallback: true,
                index: currentLatexIndex,
                onConfirm: ({ latex }) => {
                  ed.replaceSpanWithLatex(atomPos, atomPos + node.nodeSize, latex);
                },
                onRawFallback: () => {
                  if (ed.getMode() === 'doc') {
                    const res = ed.toggleMode();
                    modeToggleBtn.textContent = res.mode === 'doc' ? 'Raw LaTeX' : 'Doc View';
                  }
                },
              },
              rect,
            );
          }
        };

        const submitAmendment = () => {
          const ed = revEditorRef.current;
          if (!ed) return;
          const { latex, changed } = ed.getValue();
          const expChanged = expInput.value.trim() !== singleRev.explanation.trim();
          if (!changed && !expChanged) return;
          const amendedOp = {
            ...singleOp,
            replacement: latex,
          };
          editingRevisionId = null;
          vscode?.postMessage({
            type: 'revision.amend',
            revisionId: singleRev.revisionId,
            sourceOps: [amendedOp],
            explanation: expInput.value.trim() || singleRev.explanation,
            reason: 'Amended pending proposal in Document View',
          });
        };

        const snippetEditor = createDocSnippetEditor(editorWrap, {
          extraPlugins: [revCmdPlugin],
          getCitationLabel: getCitationDisplayLabel,
          onAtomActivate: handleRevisionAtomActivate,
          onChange: (_nextLatex, changed) => {
            saveBtn.disabled = !changed && expInput.value.trim() === singleRev.explanation.trim();
          },
          onSubmit: submitAmendment,
        });
        revEditorRef.current = snippetEditor;
        activeSnippetEditor = snippetEditor;
        const loadState = snippetEditor.load(singleOp.replacement, singleOp.relPath);
        modeToggleBtn.style.display = loadState.canUseDoc ? 'inline-block' : 'none';
        modeToggleBtn.textContent = loadState.mode === 'doc' ? 'Raw LaTeX' : 'Doc View';

        modeToggleBtn.addEventListener('click', () => {
          const next = snippetEditor.toggleMode();
          if (!next.canUseDoc) {
            modeToggleBtn.style.display = 'none';
            return;
          }
          modeToggleBtn.textContent = next.mode === 'doc' ? 'Raw LaTeX' : 'Doc View';
          snippetEditor.focus();
        });
        expInput.addEventListener('input', () => {
          const { changed } = snippetEditor.getValue();
          saveBtn.disabled = !changed && expInput.value.trim() === singleRev.explanation.trim();
        });
        saveBtn.addEventListener('click', submitAmendment);
        cancelEditBtn.addEventListener('click', () => {
          editingRevisionId = null;
          refreshCardsRail();
        });

        const editBtnRow = document.createElement('div');
        editBtnRow.className = 'palimtex-card-actions';
        editBtnRow.append(cancelEditBtn, saveBtn);
        panel.append(panelHead, editorWrap, expInput, editBtnRow);
        el.appendChild(panel);
      }

      cardsRail.appendChild(el);
    }

    const includedRelPaths = new Set(Object.values(currentInputContents).map((v) => v.relPath));
    const inThisFile = (c: Comment) => {
      const cRelPath = anchorSpan(c.anchor).relPath;
      return (
        !currentRelPath ||
        cRelPath === currentRelPath ||
        (cRelPath ? includedRelPaths.has(cRelPath) : false)
      );
    };
    const fileComments = currentComments.filter((c) => inThisFile(c) && isActionableComment(c));
    const commentIds = fileComments.map((c) => c.commentId);
    cardsRail.appendChild(
      railHeader(
        `Open Comments (${fileComments.length})`,
        commentIds.length === 0
          ? []
          : [
              {
                label: 'Resolve all',
                title: 'Resolve every open comment listed for this file',
                run: () =>
                  vscode?.postMessage({
                    type: 'review.bulk',
                    action: 'resolveComments',
                    ids: commentIds,
                  }),
              },
              {
                label: 'Delete all',
                title: 'Delete every comment listed for this file (asks first)',
                run: () =>
                  vscode?.postMessage({
                    type: 'review.bulk',
                    action: 'deleteComments',
                    ids: commentIds,
                  }),
              },
            ],
      ),
    );

    for (const cmt of fileComments) {
      const el = document.createElement('div');
      el.className = `palimtex-card${cmt.commentId === activeCommentId ? ' palimtex-card-active' : ''}`;
      el.style.cursor = 'pointer';
      el.title = 'Click to highlight & show drag handles · Double-click to edit';

      const head = document.createElement('div');
      head.className = 'palimtex-card-head';
      const strongId = document.createElement('strong');
      strongId.textContent = cmt.commentId;
      const authorPill = document.createElement('span');
      authorPill.className = 'palimtex-pill';
      const cSpan = anchorSpan(cmt.anchor);
      const cRelPath = cSpan.relPath;
      const fileTag =
        cRelPath && cRelPath !== currentRelPath ? ` · ${cRelPath.split('/').pop()}` : '';
      const isTodo = isTodoComment(cmt);
      authorPill.textContent = isTodo
        ? `To-do · ${todoTypeLabel(cmt.todoType)} · ${cmt.author.name}${fileTag}`
        : `${cmt.author.kind} · ${cmt.author.name} (${cmt.status})${fileTag}`;
      if (isTodo) {
        el.classList.add('palimtex-card-todo');
        head.appendChild(todoCheckbox(cmt));
      }
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'palimtex-card-close-btn';
      delBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.2h11"/><path d="M6 4.2V2.7c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.5"/><path d="M3.8 4.2l.7 8.4c0 .5.4.9.9.9h5.2c.5 0 .9-.4.9-.9l.7-8.4"/><path d="M6.5 6.8v4.3"/><path d="M9.5 6.8v4.3"/></svg>`;
      delBtn.setAttribute('aria-label', 'Delete comment');
      delBtn.title = 'Delete comment';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (activeCommentId === cmt.commentId) activeCommentId = null;
        if (editingCommentId === cmt.commentId) editingCommentId = null;
        vscode?.postMessage({ type: 'comment.delete', commentId: cmt.commentId });
      });
      head.append(strongId, authorPill, delBtn);
      el.appendChild(head);

      const quote = cmt.anchor.historical.quote;
      if (quote) {
        const quoteEl = document.createElement('div');
        quoteEl.style.fontSize = '11px';
        quoteEl.style.opacity = '0.78';
        quoteEl.style.fontStyle = 'italic';
        quoteEl.textContent = `"${quote.slice(0, 120)}${quote.length > 120 ? '...' : ''}"`;
        el.appendChild(quoteEl);
      }

      if (editingCommentId === cmt.commentId) {
        const editBox = document.createElement('textarea');
        editBox.className = 'palimtex-comment-edit-box';
        editBox.value = cmt.body;

        const editActions = document.createElement('div');
        editActions.className = 'palimtex-card-actions';

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'primary';
        saveBtn.textContent = 'Save';
        const dictateEditBtn = document.createElement('button');
        dictateEditBtn.type = 'button';
        dictateEditBtn.textContent = '🎙 Dictate';
        dictateEditBtn.title = 'Start OS Dictation';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Cancel';

        const commitEdit = () => {
          const nextBody = editBox.value.trim();
          if (!nextBody) return;
          editingCommentId = null;
          vscode?.postMessage({
            type: 'comment.edit',
            commentId: cmt.commentId,
            body: nextBody,
          });
        };

        saveBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          commitEdit();
        });
        wireDictateButton(dictateEditBtn, editBox);
        cancelBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          editingCommentId = null;
          refreshCardsRail();
        });
        editBox.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            editingCommentId = null;
            refreshCardsRail();
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            commitEdit();
          }
        });
        editActions.append(saveBtn, dictateEditBtn, cancelBtn);
        el.append(editBox, editActions);
        requestAnimationFrame(() => editBox.focus());
      } else {
        const body = document.createElement('div');
        body.textContent = cmt.body;
        el.appendChild(body);
        if (!isTodo) el.appendChild(makeTodoRow(cmt));
      }

      el.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button, textarea, input, select')) return;
        activeCommentId = cmt.commentId;
        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshTableCommentHighlights();
        refreshCardsRail();
        const match =
          editorHost.querySelector<HTMLElement>(
            `[data-comment-id="${CSS.escape(cmt.commentId)}"]`,
          ) ??
          editorHost.querySelector<HTMLElement>(
            '.palimtex-table-cell-commented-active, .palimtex-math-block-commented-active',
          );
        if (match) {
          match.scrollIntoView({ behavior: 'smooth', block: 'center' });
          match.classList.add('palimtex-rev-focus');
          setTimeout(() => match.classList.remove('palimtex-rev-focus'), 1500);
        }
      });

      el.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('button, textarea, input, select')) return;
        e.stopPropagation();
        activeCommentId = cmt.commentId;
        editingCommentId = cmt.commentId;
        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshCardsRail();
      });

      if (cRelPath && cSpan.from !== undefined) {
        const cardFoot = document.createElement('div');
        cardFoot.className = 'palimtex-card-actions';
        const pdfLocBtn = document.createElement('button');
        pdfLocBtn.type = 'button';
        pdfLocBtn.textContent = 'Show in PDF';
        pdfLocBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode?.postMessage({
            type: 'pdf.showAtOffset',
            relPath: cRelPath,
            offset: cSpan.from ?? 0,
            commentId: cmt.commentId,
          });
        });
        cardFoot.appendChild(pdfLocBtn);
        el.appendChild(cardFoot);
      }

      cardsRail.appendChild(el);
    }

    // Done to-dos stay listed, checked, so they can be reopened.
    const doneTodos = currentComments.filter((c) => inThisFile(c) && isDoneTodo(c));
    if (doneTodos.length > 0) {
      cardsRail.appendChild(railHeader(`Done To-dos (${doneTodos.length})`, []));
      for (const todo of doneTodos) {
        const el = document.createElement('div');
        el.className = 'palimtex-card palimtex-card-todo palimtex-card-todo-done';
        const head = document.createElement('div');
        head.className = 'palimtex-card-head';
        const strongId = document.createElement('strong');
        strongId.textContent = todo.commentId;
        const pill = document.createElement('span');
        pill.className = 'palimtex-pill';
        pill.textContent = `To-do · ${todoTypeLabel(todo.todoType)} · done`;
        head.append(todoCheckbox(todo), strongId, pill);
        const body = document.createElement('div');
        body.textContent = todo.body;
        el.append(head, body);
        cardsRail.appendChild(el);
      }
    }
  };

  /** A to-do's checkbox: checking marks it done, unchecking reopens it. */
  const todoCheckbox = (cmt: Comment): HTMLInputElement => {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'palimtex-todo-check';
    box.checked = isDoneTodo(cmt);
    box.title = box.checked ? 'Done: uncheck to reopen' : 'Mark done';
    box.setAttribute('aria-label', box.title);
    box.addEventListener('click', (e) => e.stopPropagation());
    box.addEventListener('change', () => {
      vscode?.postMessage({
        type: box.checked ? 'comment.resolve' : 'comment.reopen',
        commentId: cmt.commentId,
      });
    });
    return box;
  };

  /** Make To-do on a comment card; highlighted and pre-filled when an agent suggested one. */
  const makeTodoRow = (cmt: Comment): HTMLElement => {
    const suggested = suggestedTodoTypeOf(cmt);
    const row = document.createElement('div');
    row.className = `palimtex-card-actions palimtex-make-todo${suggested ? ' suggested' : ''}`;
    const picker = createTodoTypePicker('palimtex-make-todo-picker');
    picker.setType(suggested);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Make To-do';
    btn.title = suggested
      ? `${cmt.author.name} suggests a to-do: ${todoTypeLabel(suggested)}`
      : 'Turn this comment into a to-do';
    if (suggested) btn.className = 'primary';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (picker.missingWords()) return;
      const todoType = picker.type();
      vscode?.postMessage({
        type: 'comment.makeTodo',
        commentId: cmt.commentId,
        ...(todoType ? { todoType } : {}),
      });
    });
    row.append(picker.element, btn);
    return row;
  };

  const hidePopover = () => {
    const hadSelection = currentSelection !== null;
    popover.style.display = 'none';
    popTodo.set(false);
    currentSelection = null;
    editorHost
      .querySelectorAll<HTMLElement>('.palimtex-table-cell-selected')
      .forEach((cell) => cell.classList.remove('palimtex-table-cell-selected'));
    if (hadSelection && viewReady) {
      view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
    }
  };

  const positionPopoverSmart = (anchorRect: {
    left: number;
    right: number;
    top: number;
    bottom: number;
  }) => {
    popover.style.visibility = 'hidden';
    popover.style.display = 'flex';
    const popW = Math.max(260, popover.offsetWidth || 300);
    const popH = Math.max(110, popover.offsetHeight || 140);

    let left = anchorRect.right + 8;
    if (left + popW > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - popW - 12);
    }
    let top = anchorRect.bottom + 10;
    if (top + popH > window.innerHeight - 12) {
      top = Math.max(48, anchorRect.top - popH - 10);
    }
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
    popover.style.visibility = 'visible';
  };

  const openSubSelectionPopover = (range: SubSelectionRange) => {
    const targetRel = range.relPath ?? currentRelPath;
    if (!targetRel) return;
    currentSelection = {
      relPath: targetRel,
      from: range.from,
      to: range.to,
      exactText: range.exactText,
      blockId: range.blockId,
    };
    if (viewReady) {
      view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
    }
    if (range.previewLabel) {
      popPreview.textContent = range.previewLabel;
    } else {
      const filePrefix = targetRel !== currentRelPath ? `${targetRel.split('/').pop()} ` : '';
      popPreview.textContent = `${filePrefix}[${range.from}:${range.to}] ${range.exactText}`;
    }
    positionPopoverSmart(range.rect);
  };

  const updatePopoverFromSelection = (editorView: EditorView) => {
    const sel = editorView.state.selection;
    if (sel.empty || ime.composing || editorView.composing || !currentRelPath) {
      hidePopover();
      return;
    }
    const resolved = resolveSelectionToSourceRange(
      currentProj,
      currentSource,
      currentRelPath,
      sel.from,
      sel.to,
      editorView.state.doc,
    );
    if (!resolved || resolved.to <= resolved.from) {
      hidePopover();
      return;
    }
    const selectionChanged =
      !currentSelection ||
      currentSelection.from !== resolved.from ||
      currentSelection.to !== resolved.to;
    currentSelection = resolved;
    if (selectionChanged && viewReady) {
      view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
    }
    popPreview.textContent = `[${resolved.from}:${resolved.to}] ${resolved.exactText}`;

    let anchorRect: { left: number; right: number; top: number; bottom: number } | null = null;
    try {
      const domSel = window.getSelection();
      if (domSel && !domSel.isCollapsed && domSel.rangeCount > 0) {
        const r = domSel.getRangeAt(0);
        if (editorHost.contains(r.startContainer) && editorHost.contains(r.endContainer)) {
          const rect = r.getBoundingClientRect();
          if (rect.width > 0 || rect.height > 0) {
            anchorRect = rect;
          }
        }
      }
      if (!anchorRect) {
        const c1 = editorView.coordsAtPos(sel.from);
        const c2 = editorView.coordsAtPos(sel.to);
        anchorRect = {
          left: Math.min(c1.left, c2.left),
          right: Math.max(c1.right, c2.right),
          top: Math.min(c1.top, c2.top),
          bottom: Math.max(c1.bottom, c2.bottom),
        };
      }
    } catch {
      anchorRect = { left: 24, right: 200, top: 64, bottom: 80 };
    }
    positionPopoverSmart(anchorRect);
  };

  const view = new EditorView(editorHost, {
    state: EditorState.create({
      schema: palimtexSchema,
      doc: currentProj.doc,
      plugins: createPlugins(),
    }),
    nodeViews: {
      ...createInlineAtomNodeViews({
        getCitationLabel: getCitationDisplayLabel,
        onAtomActivate: handleMainAtomActivate,
      }),
      figure_block: (n) => {
        const sf = Math.max(0, Number(n.attrs.sourceFrom ?? 0));
        const st = Math.max(sf, Number(n.attrs.sourceTo ?? sf));
        const rawBlock = currentSource.slice(sf, st) || String(n.attrs.rawLatex ?? '');
        return createFigureCardNodeView(
          n,
          (rawPath) => currentImageUris[rawPath],
          (blockFrom, blockTo, spec) => {
            vscode?.postMessage({
              type: 'figure.updateCard',
              relPath: currentRelPath,
              blockFrom,
              blockTo,
              spec,
            });
          },
          (offset) => {
            vscode?.postMessage({ type: 'source.jumpToOffset', relPath: currentRelPath, offset });
          },
          {
            hasProjectedCaption: hasProjectedInlineCaption(rawBlock),
            onHidePopover: hidePopover,
            onCommentFigure: (rect) =>
              openSubSelectionPopover({
                from: sf,
                to: st,
                exactText: rawBlock,
                blockId: String(n.attrs.blockId ?? `figure-${sf}`),
                rect,
                previewLabel: `Figure: ${String(n.attrs.imageRelPath ?? '') || 'figure'}`,
              }),
            getProposedImageUri: (rawPath) => currentPendingImageUris[rawPath],
          },
        );
      },
      raw_latex_block: (n) =>
        createRawBlockNodeView(
          n,
          (offset) => {
            vscode?.postMessage({ type: 'source.jumpToOffset', relPath: currentRelPath, offset });
          },
          (targetRelPath) => {
            vscode?.postMessage({ type: 'outline.openFile', relPath: targetRelPath });
          },
          (rawPath) => currentImageUris[rawPath],
          openSubSelectionPopover,
          {
            getCurrentRelPath: () => currentRelPath,
            getInputContent: (rawTarget) => currentInputContents[rawTarget],
            canEdit: () => currentMode !== 'reviewing',
            getEditFlushMs: () => (currentMode === 'editing' ? 600 : 1200),
            onHidePopover: hidePopover,
            onEditRawBlock: (from, to, newRaw, explanation) => {
              if (!currentRelPath) return;
              flushSuggestingNow();
              try {
                const kind = newRaw === '' ? 'delete' : from === to ? 'insert' : 'replace';
                const op = makeOp(currentSource, currentRelPath, from, to, newRaw, kind);
                if (currentMode === 'editing') {
                  vscode?.postMessage({ type: 'edit.applyOps', ops: [op] });
                } else if (currentMode === 'suggesting') {
                  vscode?.postMessage({
                    type: 'suggest.propose',
                    batchName: `${explanation} in ${currentRelPath}`,
                    revisions: [{ sourceOps: [op], explanation }],
                  });
                }
              } catch (err) {
                showErrorBanner(err);
              }
            },
          },
        ),
    },
    handleDOMEvents: {
      compositionstart: () => {
        imeCompStartPos = view.state.selection.from;
        ime.start();
        return false;
      },
      compositionend: () => {
        ime.end();
        if (currentMode === 'suggesting' && imeCompStartPos !== null) {
          const endPos = view.state.selection.to;
          const startPos = Math.min(imeCompStartPos, endPos);
          imeCompStartPos = null;
          if (endPos > startPos) {
            const markTr = applyPendingInsertRange(view.state, startPos, endPos);
            if (markTr) {
              view.dispatch(markTr);
            }
          }
        } else {
          imeCompStartPos = null;
        }
        return false;
      },
    },
    dispatchTransaction(tr) {
      const effectiveTr =
        currentMode === 'suggesting' &&
        tr.docChanged &&
        !ime.composing &&
        !view.composing &&
        !tr.getMeta(trackChangesMetaKey) &&
        !tr.getMeta('history$')
          ? rewriteSuggestingTransaction(view.state, tr)
          : tr;

      const nextState = view.state.apply(effectiveTr);
      view.updateState(nextState);

      if (effectiveTr.docChanged && !ime.composing && !view.composing) {
        if (currentMode === 'editing') {
          const ops = diffProjectedBlocksToSourceOps(
            currentSource,
            currentRelPath,
            currentProj,
            nextState.doc,
          );
          if (ops.length > 0) {
            vscode?.postMessage({ type: 'edit.applyOps', ops });
          }
        } else if (currentMode === 'suggesting' && !effectiveTr.getMeta(trackChangesPatchMetaKey)) {
          draftBadge.textContent = 'Suggesting draft...';
          draftBadge.style.display = 'inline-block';
          if (suggestFlushTimer) clearTimeout(suggestFlushTimer);
          suggestFlushTimer = setTimeout(() => {
            flushSuggestingNow();
          }, 1000);
        }
      }

      if (effectiveTr.selectionSet && !effectiveTr.docChanged) {
        if (!isPointerDraggingInEditor) {
          updatePopoverFromSelection(view);
        }
      } else if (effectiveTr.docChanged) {
        hidePopover();
      }
    },
  });
  viewReady = true;

  // Image drag & drop + paste onto editor surface
  const handleImageFile = async (file: File) => {
    if (!currentRelPath || !file.type.startsWith('image/')) return;
    const dataBase64 = await readImageAsBase64(file);
    const sel = view.state.selection;
    const range = resolveSelectionToSourceRange(
      currentProj,
      currentSource,
      currentRelPath,
      sel.from,
      sel.to,
      view.state.doc,
    );
    const insertOffset = range ? range.to : currentSource.length;
    vscode?.postMessage({
      type: 'figure.dropImage',
      requestId: `drop-${Date.now()}`,
      relPath: currentRelPath,
      insertOffset,
      fileName: file.name || `figure-${Date.now()}.png`,
      dataBase64,
      caption: 'Dropped figure',
    });
  };

  editorHost.addEventListener('dragover', (e: DragEvent) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault();
    }
  });
  editorHost.addEventListener('drop', (e: DragEvent) => {
    const file = [...(e.dataTransfer?.files ?? [])].find((f) => f.type.startsWith('image/'));
    if (file) {
      e.preventDefault();
      void handleImageFile(file);
    }
  });
  editorHost.addEventListener('paste', (e: ClipboardEvent) => {
    const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
    if (file) {
      e.preventDefault();
      void handleImageFile(file);
    }
  });

  // Popover actions
  popCommentBtn.addEventListener('click', () => {
    if (!currentSelection) return;
    const body = popCommentBox.value.trim();
    const todo = popTodo.value();
    if (popTodo.missingWords() || (!body && !todo?.type)) return;
    const action = buildCommentAction(currentSelection, body, todo);
    vscode?.postMessage(action.message);
    popCommentBox.value = '';
    hidePopover();
  });

  /** Where the last right-click landed, for Add To-do at a spot with no selection. */
  let lastContextPoint: { left: number; top: number } | null = null;
  editorHost.addEventListener('contextmenu', (e: MouseEvent) => {
    lastContextPoint = { left: e.clientX, top: e.clientY };
  });

  /** Select the word at a screen point (Add To-do on a spot rather than a selection). */
  const selectWordAt = (point: { left: number; top: number }): boolean => {
    const hit = view.posAtCoords(point);
    if (!hit) return false;
    const $pos = view.state.doc.resolve(hit.pos);
    const parent = $pos.parent;
    if (!parent.isTextblock) return false;
    // One character per inline leaf (math, cite) keeps offsets aligned with positions.
    const text = parent.textBetween(0, parent.content.size, undefined, '\ufffc');
    const isWordChar = (ch: string | undefined) => !!ch && /[\p{L}\p{N}_'’-]/u.test(ch);
    let start = $pos.parentOffset;
    let end = $pos.parentOffset;
    while (start > 0 && isWordChar(text[start - 1])) start -= 1;
    while (end < text.length && isWordChar(text[end])) end += 1;
    if (end <= start) return false;
    const base = $pos.start();
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, base + start, base + end)),
    );
    return currentSelection !== null;
  };

  /** Add To-do: the comment box on the selection (or the word right-clicked), switch on. */
  const composeTodo = (todoType?: string) => {
    const hasSelection = currentSelection !== null && popover.style.display !== 'none';
    if (!hasSelection && !(lastContextPoint && selectWordAt(lastContextPoint))) return;
    popTodo.set(true, todoType);
    if (todoType !== 'custom') requestAnimationFrame(() => popCommentBox.focus());
  };

  wireDictateButton(popDictateBtn, popCommentBox);

  popCloseBtn.addEventListener('click', hidePopover);

  // Comment highlight selection + draggable range handle listeners
  editorHost.addEventListener('pointerdown', (e: PointerEvent) => {
    const targetEl = e.target as HTMLElement | null;
    const handle = targetEl?.closest<HTMLElement>('.palimtex-comment-handle');
    if (!handle) {
      if (
        e.button === 0 &&
        !targetEl?.closest(
          '.palimtex-table-cell, .palimtex-math-body, .palimtex-math-raw-editor, button, input, textarea',
        )
      ) {
        isPointerDraggingInEditor = true;
        hidePopover();
      }
      return;
    }
    const commentId = handle.dataset.commentId;
    const side = handle.dataset.handleSide;
    if (!commentId || (side !== 'start' && side !== 'end')) return;
    const target = currentComments.find((c) => c.commentId === commentId);
    if (!target) return;
    const { from: origFrom, to: origTo } = anchorSpan(target.anchor);
    if (typeof origFrom !== 'number' || typeof origTo !== 'number') return;

    e.preventDefault();
    e.stopPropagation();
    activeCommentId = commentId;
    draggingHandle = {
      commentId,
      fixedEdge: side === 'start' ? origTo : origFrom,
    };
    previewCommentRange = { commentId, from: origFrom, to: origTo };
    view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
  });

  editorHost.addEventListener('click', (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('.palimtex-comment-handle')) return;
    const hl = (e.target as HTMLElement).closest<HTMLElement>('.palimtex-comment-highlight');
    const clickedId = hl?.dataset.commentId ?? null;
    if (clickedId !== activeCommentId) {
      activeCommentId = clickedId;
      view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
      refreshCardsRail();
    }
    if (clickedId) revealActiveCommentCard();
  });

  window.addEventListener('pointermove', (e: PointerEvent) => {
    if (!draggingHandle) return;
    const posRes = view.posAtCoords({ left: e.clientX, top: e.clientY });
    if (!posRes) return;
    const offset = resolvePmPosToSourceOffset(currentProj, posRes.pos, view.state.doc);
    if (offset === null) return;

    const rawFrom = Math.min(offset, draggingHandle.fixedEdge);
    const rawTo = Math.max(offset, draggingHandle.fixedEdge);
    const nextFrom = rawFrom;
    const nextTo = rawTo === rawFrom ? rawFrom + 1 : rawTo;
    previewCommentRange = {
      commentId: draggingHandle.commentId,
      from: nextFrom,
      to: nextTo,
    };
    view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
  });

  window.addEventListener('pointerup', () => {
    if (isPointerDraggingInEditor) {
      isPointerDraggingInEditor = false;
      requestAnimationFrame(() => updatePopoverFromSelection(view));
    }
    if (!draggingHandle) return;
    const drag = draggingHandle;
    const nextRange = previewCommentRange;
    draggingHandle = null;
    previewCommentRange = null;
    view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));

    if (!nextRange || !currentRelPath || nextRange.to <= nextRange.from) return;
    const target = currentComments.find((c) => c.commentId === drag.commentId);
    const prev = target ? anchorSpan(target.anchor) : undefined;
    const prevFrom = prev?.from;
    const prevTo = prev?.to;
    if (nextRange.from !== prevFrom || nextRange.to !== prevTo) {
      vscode?.postMessage({
        type: 'comment.reanchor',
        commentId: drag.commentId,
        relPath: currentRelPath,
        from: nextRange.from,
        to: nextRange.to,
      });
    }
  });

  // Figure dialog handlers
  figImgSelect.addEventListener('change', () => {
    if (figImgSelect.value) {
      figCustomPath.value = figImgSelect.value;
    }
  });
  figBtn.addEventListener('click', () => {
    flushSuggestingNow();
    figureDialog.style.display = figureDialog.style.display === 'flex' ? 'none' : 'flex';
    vscode?.postMessage({ type: 'images.list' });
  });
  figCancelBtn.addEventListener('click', () => {
    figureDialog.style.display = 'none';
  });
  figPickBtn.addEventListener('click', () => {
    vscode?.postMessage({ type: 'figure.pickExisting', requestId: `pick-${Date.now()}` });
  });
  figImportBtn.addEventListener('click', () => {
    vscode?.postMessage({ type: 'figure.importLocal', requestId: `import-${Date.now()}` });
  });
  figInsertBtn.addEventListener('click', () => {
    const imagePath = figCustomPath.value.trim();
    if (!imagePath || !currentRelPath) return;
    const sel = view.state.selection;
    const range = resolveSelectionToSourceRange(
      currentProj,
      currentSource,
      currentRelPath,
      sel.from,
      sel.to,
      view.state.doc,
    );
    vscode?.postMessage({
      type: 'figure.insertExisting',
      relPath: currentRelPath,
      insertOffset: range ? range.to : currentSource.length,
      existingRelPath: imagePath,
      caption: figCaptionInput.value.trim() || 'Figure caption',
      ...(figLabelInput.value.trim() ? { label: figLabelInput.value.trim() } : {}),
      width: figWidthInput.value.trim() || '\\linewidth',
      placement: figPlaceInput.value.trim() || 't',
    });
    figureDialog.style.display = 'none';
  });

  // Toolbar handlers
  modeSelect.addEventListener('change', () => {
    flushSuggestingNow();
    currentMode = modeSelect.value as EditorMode;
    cmdController.updateContext({ mode: currentMode });
    if (currentMode === 'reviewing') {
      cancelCommandComposition();
      parameterPicker.close();
    }
    suggestingController?.setMode(currentMode);
    vscode?.postMessage({ type: 'mode.changed', mode: currentMode });
    rebuildEditorView();
    if (currentSelection) updatePopoverFromSelection(view);
  });

  viewModeBtn.addEventListener('click', () => {
    currentViewMode = currentViewMode === 'redline' ? 'clean_proposed' : 'redline';
    viewModeBtn.textContent =
      currentViewMode === 'redline' ? 'View: Redline' : 'View: Clean Proposed';
    syncViewModeClass();
    suggestingController?.setViewMode(currentViewMode);
    vscode?.postMessage({ type: 'viewMode.changed', viewMode: currentViewMode });
    view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
    refreshCardsRail();
  });

  fileSelect.addEventListener('change', () => {
    const targetRel = fileSelect.value;
    if (!targetRel || targetRel === currentRelPath) return;
    flushSuggestingNow();
    vscode?.postMessage({ type: 'outline.openFile', relPath: targetRel });
    fileSelect.value = currentRelPath;
  });

  renderPdfBtn.addEventListener('click', () => {
    flushSuggestingNow();
    renderPdfBtn.disabled = true;
    renderPdfBtn.textContent = 'Rendering PDF...';
    const hasPending = currentRevisions.some(isProposedRevision);
    vscode?.postMessage({
      type: 'pdf.render',
      mode: currentViewMode === 'clean_proposed' || hasPending ? 'proposed' : 'canonical',
    });
  });

  showPdfBtn.addEventListener('click', () => {
    if (!currentRelPath) return;
    const sel = view.state.selection;
    const range = resolveSelectionToSourceRange(
      currentProj,
      currentSource,
      currentRelPath,
      sel.from,
      sel.to,
      view.state.doc,
    );
    vscode?.postMessage({
      type: 'pdf.showAtOffset',
      relPath: currentRelPath,
      offset: range?.from ?? 0,
    });
  });

  outputDirBtn.addEventListener('click', () => {
    vscode?.postMessage({ type: 'pdf.chooseOutputDir' });
  });

  rawBtn.addEventListener('click', () => {
    if (!currentRelPath) return;
    const sel = view.state.selection;
    const range = resolveSelectionToSourceRange(
      currentProj,
      currentSource,
      currentRelPath,
      sel.from,
      sel.to,
      view.state.doc,
    );
    vscode?.postMessage({
      type: 'source.jumpToOffset',
      relPath: currentRelPath,
      offset: range?.from ?? 0,
    });
  });

  const lastLocalShortcutAt: Partial<Record<EditorCommandName, number>> = {};

  const isTextInputFocused = (): boolean => {
    const active = document.activeElement;
    return active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  };

  editorHost.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || isTextInputFocused()) return;
      const key = e.key.toLowerCase();
      let cmd: EditorCommandName | null = null;
      if (key === 'b' && !e.shiftKey) cmd = 'toggleBold';
      else if (key === 'i' && !e.shiftKey) cmd = 'toggleItalic';
      else if (key === 'u' && !e.shiftKey) cmd = 'toggleUnderline';
      else if (key === 'z') cmd = e.shiftKey ? 'redo' : 'undo';
      else if (key === 'y' && !e.shiftKey) cmd = 'redo';
      if (cmd) {
        lastLocalShortcutAt[cmd] = Date.now();
      }
    },
    true,
  );

  const runEditorCommand = (cmd: EditorCommandName, fromHost: boolean) => {
    if (fromHost) {
      if (isTextInputFocused()) {
        if (cmd === 'undo' || cmd === 'redo') {
          try {
            document.execCommand(cmd);
          } catch {
            // Native input undo/redo fallback
          }
        }
        return;
      }
      if (Date.now() - (lastLocalShortcutAt[cmd] ?? 0) < 100) {
        return;
      }
    }

    switch (cmd) {
      case 'toggleBold':
        toggleBoldCommand(view.state, view.dispatch);
        break;
      case 'toggleItalic':
        toggleItalicCommand(view.state, view.dispatch);
        break;
      case 'toggleUnderline':
        toggleUnderlineCommand(view.state, view.dispatch);
        break;
      case 'undo':
        undo(view.state, view.dispatch);
        break;
      case 'redo':
        redo(view.state, view.dispatch);
        break;
    }
    view.focus();
  };

  boldBtn.addEventListener('click', () => {
    runEditorCommand('toggleBold', false);
  });
  italicBtn.addEventListener('click', () => {
    runEditorCommand('toggleItalic', false);
  });
  underlineBtn.addEventListener('click', () => {
    runEditorCommand('toggleUnderline', false);
  });
  undoBtn.addEventListener('click', () => {
    runEditorCommand('undo', false);
  });
  redoBtn.addEventListener('click', () => {
    runEditorCommand('redo', false);
  });

  window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
    try {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'document.load') {
        const externalTextChanged = currentSource !== '' && msg.text !== currentSource;
        currentRelPath = msg.relPath;
        currentSource = msg.text;
        currentBaseSha256 = msg.baseSha256;
        currentMode = msg.mode;
        currentViewMode = msg.viewMode;
        currentComments = msg.comments;
        currentRevisions = msg.revisions;
        currentBatches = msg.batches;
        currentConflicts = msg.conflicts;
        setImageMaps(msg.imageUris ?? {}, msg.pendingImageUris ?? {});
        currentInputContents = msg.inputContents ?? {};
        if (msg.latexIndex) {
          currentLatexIndex = msg.latexIndex;
        }
        cmdController.updateContext({ mode: currentMode, packages: currentLatexIndex.packages });
        if (externalTextChanged && cmdController.getState().stage === 'composing') {
          cancelCommandComposition();
        }
        if (msg.renderOutputDir) {
          outputDirBtn.title = `Rendered PDF output folder: ${msg.renderOutputDir} (click to change)`;
        }

        modeSelect.value = msg.mode;
        viewModeBtn.textContent =
          currentViewMode === 'redline' ? 'View: Redline' : 'View: Clean Proposed';
        syncViewModeClass();

        fileSelect.innerHTML = '';
        for (const file of msg.outline) {
          const opt = document.createElement('option');
          opt.value = file.relPath;
          opt.textContent = file.relPath;
          opt.selected = file.relPath === msg.relPath;
          fileSelect.appendChild(opt);
        }

        inFlightSuggestSync = false;
        needsResyncAfterUpdate = false;
        sessionTrackedRevisionIds.clear();
        preSyncActiveRevIds.clear();
        if (suggestFlushTimer) {
          clearTimeout(suggestFlushTimer);
          suggestFlushTimer = null;
        }
        draftBadge.style.display = 'none';
        initSuggestingController();
        const restoreOffset = pendingRestoreOffset ?? undefined;
        const restoreFocus = pendingRestoreFocus;
        pendingRestoreOffset = null;
        pendingRestoreFocus = false;
        rebuildEditorView(restoreOffset);
        if (restoreFocus) view.focus();
        hidePopover();
        refreshCardsRail();
      } else if (msg.type === 'state.update') {
        currentComments = msg.comments;
        currentRevisions = msg.revisions;
        setImageMaps(msg.imageUris, msg.pendingImageUris);
        currentBatches = msg.batches;
        currentConflicts = msg.conflicts;
        if (msg.latexIndex) {
          currentLatexIndex = msg.latexIndex;
          cmdController.updateContext({ packages: currentLatexIndex.packages });
          parameterPicker.updateIndex(currentLatexIndex);
        }
        if (
          editingRevisionId &&
          !currentRevisions.some((r) => r.revisionId === editingRevisionId && isActiveRevision(r))
        ) {
          editingRevisionId = null;
        }

        const activeRelPathIds = getActiveRelPathRevIds();

        if (inFlightSuggestSync) {
          inFlightSuggestSync = false;
          for (const id of activeRelPathIds) {
            if (!preSyncActiveRevIds.has(id)) {
              sessionTrackedRevisionIds.add(id);
            }
          }
          for (const id of [...sessionTrackedRevisionIds]) {
            if (!activeRelPathIds.has(id)) {
              sessionTrackedRevisionIds.delete(id);
            }
          }
          preSyncActiveRevIds.clear();

          if (currentMode === 'suggesting') {
            hydratedRevisionIds = computeMatchingHydratedIds(view.state.doc);
            const patchTr = patchRevisionIdsOnMarks(
              view.state,
              currentProj,
              currentRelPath,
              currentRevisions,
            );
            if (patchTr) {
              view.updateState(view.state.apply(patchTr));
            }
            if (needsResyncAfterUpdate) {
              needsResyncAfterUpdate = false;
              flushSuggestingNow();
            } else {
              if (!suggestFlushTimer) {
                draftBadge.style.display = 'none';
              }
              if (
                !suggestFlushTimer &&
                currentRelPath &&
                hasStaleTrackChangesInDoc(view.state.doc, currentProj, activeRelPathIds)
              ) {
                rebuildEditorView();
              }
            }
          } else {
            needsResyncAfterUpdate = false;
            draftBadge.style.display = 'none';
          }
        } else if (currentMode === 'suggesting' && !suggestFlushTimer && currentRelPath) {
          const expectedIds = hydrateInlineRevisionsIntoDoc(
            currentSource,
            currentRelPath,
            currentProj,
            currentRevisions,
          ).hydratedRevisionIds;
          const setsDiffer =
            expectedIds.size !== hydratedRevisionIds.size ||
            [...expectedIds].some((id) => !hydratedRevisionIds.has(id));
          const trackedRevRemoved = [...sessionTrackedRevisionIds].some(
            (id) => !activeRelPathIds.has(id),
          );
          for (const id of [...sessionTrackedRevisionIds]) {
            if (!activeRelPathIds.has(id)) {
              sessionTrackedRevisionIds.delete(id);
            }
          }
          const staleInDoc = hasStaleTrackChangesInDoc(
            view.state.doc,
            currentProj,
            activeRelPathIds,
          );
          if (setsDiffer || trackedRevRemoved || staleInDoc) {
            rebuildEditorView();
          }
        }

        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshTableCommentHighlights();
        refreshCardsRail();
      } else if (msg.type === 'latex.index') {
        currentLatexIndex = msg.index;
        cmdController.updateContext({ packages: msg.index.packages });
        parameterPicker.updateIndex(msg.index);
      } else if (msg.type === 'mode.set') {
        flushSuggestingNow();
        sessionTrackedRevisionIds.clear();
        preSyncActiveRevIds.clear();
        currentMode = msg.mode;
        cmdController.updateContext({ mode: currentMode });
        if (currentMode === 'reviewing') {
          cancelCommandComposition();
          parameterPicker.close();
        }
        modeSelect.value = msg.mode;
        suggestingController?.setMode(currentMode);
        rebuildEditorView();
      } else if (msg.type === 'viewMode.set') {
        currentViewMode = msg.viewMode;
        viewModeBtn.textContent =
          currentViewMode === 'redline' ? 'View: Redline' : 'View: Clean Proposed';
        syncViewModeClass();
        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshCardsRail();
      } else if (msg.type === 'images.listed') {
        figImgSelect.innerHTML = '<option value="">-- Choose project image --</option>';
        for (const img of msg.images) {
          const opt = document.createElement('option');
          opt.value = img;
          opt.textContent = img;
          figImgSelect.appendChild(opt);
        }
        if (!figCustomPath.value && msg.images[0]) {
          figCustomPath.value = msg.images[0];
        }
      } else if (msg.type === 'asset.picked') {
        figCustomPath.value = msg.assetOp.targetRelPath;
      } else if (msg.type === 'external.conflict') {
        conflictBannerMsg.textContent = `${msg.message} (${msg.conflictingRevisionIds.join(', ')})`;
        conflictBanner.style.display = 'flex';
      } else if (msg.type === 'pdf.rendered') {
        renderPdfBtn.disabled = false;
        renderPdfBtn.textContent = 'Render PDF';
        if (msg.outputDir) {
          outputDirBtn.title = `Rendered PDF output folder: ${msg.outputDir} (click to change)`;
        }
        if (!msg.ok) {
          conflictBannerMsg.textContent = msg.message;
          conflictBanner.style.display = 'flex';
        }
      } else if (msg.type === 'pdf.outputDir') {
        outputDirBtn.title = `Rendered PDF output folder: ${msg.outputDir} (click to change)`;
      } else if (msg.type === 'editor.command') {
        runEditorCommand(msg.command, true);
      } else if (msg.type === 'todo.compose') {
        composeTodo(msg.todoType);
      } else if (msg.type === 'reveal.range') {
        if (msg.relPath !== currentRelPath) return;
        if (msg.commentId) {
          activeCommentId = msg.commentId;
          view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
          refreshTableCommentHighlights();
          refreshCardsRail();
        }
        if (msg.from !== undefined && currentProj) {
          const toOffset = msg.to ?? msg.from + 1;
          const mapped = resolveSourceRangeToPmRange(
            currentProj,
            msg.from,
            toOffset,
            view.state.doc,
          );
          if (mapped) {
            const safePos = Math.max(1, Math.min(mapped.from, view.state.doc.content.size));
            view.dispatch(
              view.state.tr
                .setSelection(TextSelection.create(view.state.doc, safePos))
                .scrollIntoView(),
            );
          }
        }
        if (msg.commentId) {
          const match = editorHost.querySelector<HTMLElement>(
            `[data-comment-id="${CSS.escape(msg.commentId)}"]`,
          );
          if (match) {
            match.scrollIntoView({ behavior: 'smooth', block: 'center' });
            match.classList.add('palimtex-rev-focus');
            setTimeout(() => match.classList.remove('palimtex-rev-focus'), 1500);
          }
        }
        // A suggestion card clicked in the sidebar: outline its marks in the text.
        if (msg.revisionId) focusRevisionInEditor(msg.revisionId);
      }
    } catch (err) {
      showErrorBanner(err);
    }
  });

  vscode?.postMessage({ type: 'ready' });
}

if (typeof document !== 'undefined') {
  const mountPoint = document.getElementById('app') ?? document.body;
  if (mountPoint) {
    try {
      mountDocumentWebview(mountPoint);
    } catch (err) {
      const box = document.createElement('pre');
      box.style.padding = '16px';
      box.style.color = '#f87171';
      box.textContent = `PalimTeX failed to mount Document View:\n${
        err instanceof Error ? (err.stack ?? err.message) : String(err)
      }`;
      mountPoint.appendChild(box);
    }
  }
}
