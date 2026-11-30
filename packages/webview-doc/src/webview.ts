import 'katex/dist/katex.min.css';
import './styles.css';
import katex from 'katex';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, Plugin, PluginKey, TextSelection } from 'prosemirror-state';
import { DecorationSet, EditorView, type NodeView } from 'prosemirror-view';
import type { BatchConflict, Comment, Revision, RevisionBatch } from '@palimtex/core';
import { makeOp, tokenizeInline } from '@palimtex/core/browser';
import {
  createImeCompositionGuard,
  createNativeEditingPlugins,
  redo,
  toggleBoldCommand,
  toggleItalicCommand,
  undo,
} from './editing.js';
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
  extractIncludeGraphicsPaths,
  parseLatexTable,
  prepareKatexLatex,
} from './preview.js';
import {
  type ProjectionResult,
  diffProjectedBlocksToSourceOps,
  projectLatexToDoc,
} from './projection.js';
import type {
  EditorMode,
  HostToWebviewMessage,
  ViewMode,
  WebviewToHostMessage,
} from './protocol.js';
import { palimtexSchema } from './schema.js';
import { type PreviewCommentRange, buildSuggestionDecorations } from './structural-decorations.js';
import { SuggestingController } from './suggesting.js';

interface VsCodeWebviewApi {
  postMessage(message: WebviewToHostMessage): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

const suggestionPluginKey = new PluginKey<DecorationSet>('palimtex-suggestions');

function renderKatexPrepared(
  latex: string,
  displayMode: boolean,
): { html: string; labels: string[] } {
  const prepared = prepareKatexLatex(latex, displayMode);
  try {
    return {
      html: katex.renderToString(prepared.latex, {
        displayMode,
        throwOnError: false,
      }),
      labels: prepared.labels,
    };
  } catch {
    return { html: '', labels: prepared.labels };
  }
}

function replaceUnescapedTilde(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\') {
      const len = i + 1 < text.length ? 2 : 1;
      out += text.slice(i, i + len);
      i += len - 1;
      continue;
    }
    out += ch === '~' ? '\u00A0' : ch;
  }
  return out;
}

function appendPreviewTextSegment(target: HTMLElement, raw: string): void {
  const parts = raw.split(/\\\\(?:\s*\[[^\]]*\])?/);
  for (let idx = 0; idx < parts.length; idx++) {
    if (idx > 0) {
      target.appendChild(document.createElement('br'));
    }
    const clean = replaceUnescapedTilde(parts[idx]!);
    if (clean.length > 0) {
      target.appendChild(document.createTextNode(clean));
    }
  }
}

function renderRichLatexSnippet(target: HTMLElement, text: string): void {
  target.innerHTML = '';
  const tokens = tokenizeInline(text, 0);
  for (const tok of tokens) {
    if (tok.kind === 'comment') continue;
    if (tok.kind === 'math') {
      const span = document.createElement('span');
      const { html } = renderKatexPrepared(tok.raw, false);
      if (html) span.innerHTML = html;
      else span.textContent = tok.raw;
      target.appendChild(span);
    } else if (
      tok.kind === 'format' &&
      tok.meta?.innerFrom !== undefined &&
      tok.meta?.innerTo !== undefined
    ) {
      const inner = text.slice(tok.meta.innerFrom, tok.meta.innerTo);
      const el = document.createElement(tok.meta.command === 'textbf' ? 'strong' : 'em');
      renderRichLatexSnippet(el, inner);
      target.appendChild(el);
    } else if (tok.kind === 'cite') {
      const keys = tok.meta?.keys ?? [];
      target.appendChild(
        document.createTextNode(keys.length > 0 ? `[${keys.join(', ')}]` : tok.raw),
      );
    } else if (tok.kind === 'ref') {
      target.appendChild(
        document.createTextNode(tok.meta?.target ? `↗ ${tok.meta.target}` : tok.raw),
      );
    } else if (tok.kind === 'escape') {
      target.appendChild(
        document.createTextNode(
          tok.raw.startsWith('\\') && tok.raw.length === 2 ? tok.raw[1]! : tok.raw,
        ),
      );
    } else if (tok.kind === 'text') {
      appendPreviewTextSegment(target, tok.raw);
    } else {
      target.appendChild(document.createTextNode(tok.raw));
    }
  }
}

function createInlineAtomNodeView(node: PMNode, className: string, label?: string): NodeView {
  const dom = document.createElement('span');
  dom.className = className;
  dom.contentEditable = 'false';
  dom.draggable = false;
  dom.addEventListener('dragstart', (e) => e.preventDefault());

  const raw = String(node.attrs.raw ?? '');
  dom.title = raw;

  if (node.type.name === 'inline_math') {
    const { html } = renderKatexPrepared(raw, false);
    if (html) dom.innerHTML = html;
    else dom.textContent = raw;
  } else if (label !== undefined) {
    dom.textContent = label;
  } else if (node.type.name === 'citation_chip') {
    const keys = Array.isArray(node.attrs.keys) ? (node.attrs.keys as string[]) : [];
    dom.textContent = keys.length > 0 ? `[${keys.join(', ')}]` : raw;
  } else if (node.type.name === 'ref_chip') {
    const target = String(node.attrs.target ?? '');
    dom.textContent = target ? `↗ ${target}` : raw;
  } else if (node.type.name === 'label_chip') {
    const target = String(node.attrs.target ?? '');
    dom.textContent = target ? `# ${target}` : raw;
  } else if (node.type.name === 'escape_char') {
    dom.textContent = raw.startsWith('\\') && raw.length === 2 ? raw[1]! : raw;
  } else {
    dom.textContent = raw;
  }
  return {
    dom,
    stopEvent: () => true,
  };
}

function extractIncludeTarget(rawLatex: string): string | null {
  const m = rawLatex.match(/\\(?:input|include|subfile)\s*\{([^}]+)\}/);
  if (!m?.[1]) return null;
  const trimmed = m[1].trim();
  return trimmed.endsWith('.tex') ? trimmed : `${trimmed}.tex`;
}

function wireSelectablePre(
  pre: HTMLElement,
  node: PMNode,
  onSubSelection: (range: {
    from: number;
    to: number;
    exactText: string;
    blockId: string;
    rect: DOMRect;
  }) => void,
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
  getInputContent: (rawTarget: string) => { relPath: string; text: string } | undefined;
  canEditCells: () => boolean;
  onCellEditStart: () => void;
  onEditCell: (from: number, to: number, newText: string) => void;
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
  onSubSelection: (range: {
    from: number;
    to: number;
    exactText: string;
    blockId: string;
    rect: DOMRect;
  }) => void,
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
  let readOnlyCells = false;
  let includedRelPath: string | null = null;

  if (
    !parsedTable &&
    (previewKind === 'table' || envName.startsWith('table')) &&
    !/\\begin\s*\{(tabular\*?|tabularx|tabulary|longtable)\}/.test(rawLatex)
  ) {
    const activeInput = findActiveTableInput(rawLatex);
    if (activeInput) {
      const included = lookupInputEntry(activeInput.target, extras.getInputContent);
      if (included) {
        const previewSource =
          rawLatex.slice(0, activeInput.start) + included.text + rawLatex.slice(activeInput.end);
        const parsedFromInclude = parseLatexTable(previewSource);
        if (parsedFromInclude) {
          parsedTable = parsedFromInclude;
          readOnlyCells = true;
          includedRelPath = included.relPath;
        }
      }
    }
  }

  const multiImgPaths = previewKind === 'figure' ? extractIncludeGraphicsPaths(rawLatex) : [];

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

  if (previewKind === 'math') {
    const { html, labels } = renderKatexPrepared(rawLatex, true);
    badge.textContent =
      labels.length > 0
        ? `${envName || 'equation'} · # ${labels.join(', ')}`
        : envName || 'equation';
    if (html) {
      hasVisualPreview = true;
      renderedWrap.className = 'palimtex-math-body';
      renderedWrap.innerHTML = html;
    }
  } else if (parsedTable) {
    hasVisualPreview = true;
    const baseLabel =
      parsedTable.labels.length > 0
        ? `${envName || 'table'} · # ${parsedTable.labels.join(', ')}`
        : envName || 'table';
    badge.textContent = includedRelPath ? `${baseLabel} · from ${includedRelPath}` : baseLabel;
    renderedWrap.className = 'palimtex-table-wrap';

    const renderCellDisplay = (el: HTMLTableCellElement, rawCellText: string) => {
      renderRichLatexSnippet(el, expandPreviewMacros(rawCellText));
    };

    const populateCell = (el: HTMLTableCellElement, cell: ParsedTableCell) => {
      if (cell.colSpan > 1) el.colSpan = cell.colSpan;
      if (cell.rowSpan > 1) el.rowSpan = cell.rowSpan;
      if (cell.align) el.style.textAlign = cell.align;
      renderCellDisplay(el, cell.text);

      if (!readOnlyCells) {
        const absFrom = sourceFrom + cell.contentFrom;
        const absTo = sourceFrom + cell.contentTo;
        el.className = 'palimtex-table-cell';
        el.dataset.srcFrom = String(absFrom);
        el.dataset.srcTo = String(absTo);
        el.addEventListener('dblclick', (e) => {
          if (!extras.canEditCells() || el.querySelector('.palimtex-cell-editor')) return;
          e.preventDefault();
          e.stopPropagation();
          window.getSelection()?.removeAllRanges();
          extras.onCellEditStart();

          const initialRaw = rawLatex.slice(cell.contentFrom, cell.contentTo);
          el.innerHTML = '';
          const ta = document.createElement('textarea');
          ta.className = 'palimtex-cell-editor';
          ta.value = initialRaw;
          el.appendChild(ta);
          ta.focus();

          let done = false;
          const finish = (applyEdit: boolean) => {
            if (done) return;
            done = true;
            const nextVal = ta.value;
            if (applyEdit && nextVal !== initialRaw) {
              extras.onEditCell(absFrom, absTo, nextVal);
              renderCellDisplay(el, nextVal);
            } else {
              renderCellDisplay(el, cell.text);
            }
          };

          ta.addEventListener('keydown', (ke) => {
            ke.stopPropagation();
            if (ke.key === 'Enter' && !ke.shiftKey) {
              ke.preventDefault();
              finish(true);
            } else if (ke.key === 'Escape') {
              ke.preventDefault();
              finish(false);
            }
          });
          ta.addEventListener('blur', () => finish(true));
        });
      }
    };

    const tbl = document.createElement('table');
    tbl.className = 'palimtex-table';
    if (parsedTable.headerRows.length > 0) {
      const thead = document.createElement('thead');
      for (const row of parsedTable.headerRows) {
        const tr = document.createElement('tr');
        for (const cell of row) {
          const th = document.createElement('th');
          populateCell(th, cell);
          tr.appendChild(th);
        }
        thead.appendChild(tr);
      }
      tbl.appendChild(thead);
    }
    const tbody = document.createElement('tbody');
    for (const row of parsedTable.bodyRows) {
      const tr = document.createElement('tr');
      for (const cell of row) {
        const td = document.createElement('td');
        populateCell(td, cell);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    renderedWrap.appendChild(tbl);

    if (!readOnlyCells) {
      const handleTableSelection = () => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
        const domRange = sel.getRangeAt(0);
        if (
          !renderedWrap.contains(domRange.startContainer) ||
          !renderedWrap.contains(domRange.endContainer)
        ) {
          return;
        }
        const startEl =
          domRange.startContainer instanceof Element
            ? domRange.startContainer
            : domRange.startContainer.parentElement;
        const endEl =
          domRange.endContainer instanceof Element
            ? domRange.endContainer
            : domRange.endContainer.parentElement;
        if (startEl?.closest('.palimtex-cell-editor') || endEl?.closest('.palimtex-cell-editor')) {
          return;
        }
        const startCell = startEl?.closest<HTMLTableCellElement>('.palimtex-table-cell');
        const endCell = endEl?.closest<HTMLTableCellElement>('.palimtex-table-cell');
        if (!startCell || !endCell) return;

        const startFrom = Number(startCell.dataset.srcFrom);
        const endTo = Number(endCell.dataset.srcTo);
        if (!Number.isFinite(startFrom) || !Number.isFinite(endTo)) return;

        let from = Math.min(startFrom, Number(endCell.dataset.srcFrom ?? startFrom));
        let to = Math.max(endTo, Number(startCell.dataset.srcTo ?? endTo));

        if (startCell === endCell) {
          const selText = domRange.toString().trim();
          const cf = startFrom - sourceFrom;
          const ct = endTo - sourceFrom;
          const cellRaw = rawLatex.slice(cf, ct);
          if (selText) {
            const firstIdx = cellRaw.indexOf(selText);
            const lastIdx = cellRaw.lastIndexOf(selText);
            if (firstIdx !== -1 && firstIdx === lastIdx) {
              from = sourceFrom + cf + firstIdx;
              to = from + selText.length;
            }
          }
        }

        if (to > from) {
          onSubSelection({
            from,
            to,
            exactText: rawLatex.slice(from - sourceFrom, to - sourceFrom),
            blockId: String(node.attrs.blockId ?? ''),
            rect: domRange.getBoundingClientRect(),
          });
        }
      };
      renderedWrap.addEventListener('mouseup', handleTableSelection);
      renderedWrap.addEventListener('keyup', handleTableSelection);
    }

    if (parsedTable.caption) {
      const cap = document.createElement('div');
      cap.className = 'palimtex-caption';
      renderRichLatexSnippet(cap, expandPreviewMacros(parsedTable.caption));
      renderedWrap.appendChild(cap);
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
        const cap = document.createElement('div');
        cap.className = 'palimtex-caption';
        renderRichLatexSnippet(cap, caption);
        renderedWrap.appendChild(cap);
      }
    }
  }

  if (!badge.textContent) {
    badge.textContent = envName || (latexCmd ? `\\${latexCmd}` : 'LaTeX Block');
  }

  if (hasVisualPreview) {
    let showingRaw = false;
    rawPre.style.display = 'none';
    const toggleRawBtn = document.createElement('button');
    toggleRawBtn.type = 'button';
    toggleRawBtn.textContent = 'Show Raw';
    toggleRawBtn.addEventListener('click', () => {
      showingRaw = !showingRaw;
      rawPre.style.display = showingRaw ? 'block' : 'none';
      renderedWrap.style.display = showingRaw ? 'none' : 'block';
      toggleRawBtn.textContent = showingRaw ? 'Show Preview' : 'Show Raw';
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
    dom.append(header, renderedWrap, rawPre);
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
  header.append(title, jumpBtn);
  dom.appendChild(header);

  const imgUri = imageRelPath ? getImageUri(imageRelPath) : undefined;
  if (imgUri) {
    const previewBox = document.createElement('div');
    previewBox.className = 'palimtex-figure-preview';
    const img = document.createElement('img');
    img.src = imgUri;
    img.alt = captionText || imageRelPath;
    img.draggable = false;
    previewBox.appendChild(img);
    dom.appendChild(previewBox);
  } else if (imageRelPath) {
    const missing = document.createElement('div');
    missing.className = 'palimtex-figure-placeholder';
    missing.textContent = `No browser-renderable preview found for "${imageRelPath}" (vector .pdf/.eps or missing file — use Edit in Source or attach PNG/JPG/SVG).`;
    dom.appendChild(missing);
  }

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

  const capLabel = document.createElement('label');
  capLabel.textContent = 'Caption';
  const captionInput = document.createElement('textarea');
  captionInput.rows = Math.min(8, Math.max(2, Math.ceil(Math.max(1, captionText.length) / 56)));
  captionInput.value = captionText;
  grid.append(capLabel, captionInput);

  const labelInput = mkInputRow('Label', String(node.attrs.label ?? ''));

  const hasCardChanges = () =>
    imgInput.value.trim() !== initialNorm.imageRelPath ||
    (widthInput.value.trim() || '\\linewidth') !== initialNorm.width ||
    (placeInput.value.trim() || 't') !== initialNorm.placement ||
    captionInput.value.trim() !== initialNorm.caption ||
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
  captionInput.addEventListener('input', () => {
    autoResizeTextarea(captionInput);
    syncDirtyState();
  });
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
      caption: captionInput.value.trim(),
      ...(labelInput.value.trim() ? { label: labelInput.value.trim() } : {}),
    });
  });
  actions.appendChild(applyBtn);

  dom.append(grid, actions);
  queueMicrotask(() => autoResizeTextarea(captionInput));

  return {
    dom,
    stopEvent: () => true,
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
  boldBtn.title = 'Bold (\\textbf)';

  const italicBtn = document.createElement('button');
  italicBtn.type = 'button';
  italicBtn.textContent = 'I';
  italicBtn.title = 'Italic (\\emph)';

  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.textContent = 'Undo';

  const redoBtn = document.createElement('button');
  redoBtn.type = 'button';
  redoBtn.textContent = 'Redo';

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
    undoBtn,
    redoBtn,
    figBtn,
    draftBadge,
    spacer,
    renderPdfBtn,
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
  popover.append(popPreview, popCommentBox, popBtnRow);

  shell.append(toolbar, conflictBanner, figureDialog, workspace, popover);
  container.appendChild(shell);

  let currentRelPath = '';
  let currentSource = '';
  let currentMode: EditorMode = 'suggesting';
  let currentViewMode: ViewMode = 'redline';
  let currentProj: ProjectionResult = projectLatexToDoc('');
  let currentComments: Comment[] = [];
  let currentRevisions: Revision[] = [];
  let currentBatches: RevisionBatch[] = [];
  let currentConflicts: BatchConflict[] = [];
  let currentImageUris: Record<string, string> = {};
  let currentInputContents: Record<string, { relPath: string; text: string }> = {};
  let currentSelection: ResolvedSelectionRange | null = null;
  let activeCommentId: string | null = null;
  let editingCommentId: string | null = null;
  let previewCommentRange: PreviewCommentRange | null = null;
  let draggingHandle: { commentId: string; fixedEdge: number } | null = null;
  let viewReady = false;
  let suggestingController: SuggestingController | null = null;
  let suggestFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const ime = createImeCompositionGuard();

  const showErrorBanner = (err: unknown) => {
    const msgText = err instanceof Error ? err.message : String(err);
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

  const createPlugins = () => [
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

  const resetViewToCanonical = (targetSourceOffset?: number) => {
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
      );
      if (mapped) desiredSourceOffset = mapped.to;
    }

    currentProj = projectLatexToDoc(currentSource);
    let nextState = EditorState.create({
      schema: palimtexSchema,
      doc: currentProj.doc,
      plugins: createPlugins(),
    });

    if (desiredSourceOffset !== undefined && !currentProj.isEmptyPlaceholder) {
      const pmTarget = resolveSourceRangeToPmRange(
        currentProj,
        desiredSourceOffset,
        desiredSourceOffset,
      );
      if (pmTarget) {
        const clamped = Math.max(0, Math.min(pmTarget.from, nextState.doc.content.size));
        nextState = nextState.apply(
          nextState.tr.setSelection(TextSelection.near(nextState.doc.resolve(clamped))),
        );
      }
    }

    view.updateState(nextState);
    editorPane.scrollTop = prevScrollTop;
    if (hadFocus) view.focus();
  };

  const initSuggestingController = () => {
    suggestingController = new SuggestingController({
      relPath: currentRelPath,
      source: currentSource,
      onCommitDraft: (draft) => {
        vscode?.postMessage({
          type: 'suggest.propose',
          batchName: draft.batchName,
          revisions: [{ sourceOps: draft.sourceOps, explanation: draft.explanation }],
        });
      },
    });
  };

  const flushSuggestingNow = () => {
    if (suggestFlushTimer) {
      clearTimeout(suggestFlushTimer);
      suggestFlushTimer = null;
    }
    draftBadge.style.display = 'none';
    if (!suggestingController || currentMode !== 'suggesting') return;
    const ops = diffProjectedBlocksToSourceOps(
      currentSource,
      currentRelPath,
      currentProj,
      view.state.doc,
    );
    if (ops.length === 0) {
      suggestingController.flushDraft();
      return;
    }

    const nowIso = new Date().toISOString();
    const optimisticDrafts: Revision[] = ops.map((op, idx) => ({
      revisionId: `DRAFT-${Date.now()}-${idx}`,
      batchId: 'BATCH-DRAFT',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [op],
      assetOps: [],
      status: 'draft',
      explanation: `Suggested ${op.kind} in ${currentRelPath}`,
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    }));

    for (const op of ops) {
      suggestingController.recordEdit(op.from, op.to, op.replacement, op.kind);
      suggestingController.flushDraft();
    }

    currentRevisions = [
      ...currentRevisions.filter((r) => !r.revisionId.startsWith('DRAFT-')),
      ...optimisticDrafts,
    ];
    const lastOp = ops[ops.length - 1];
    resetViewToCanonical(lastOp ? lastOp.to : undefined);
    refreshCardsRail();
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

  const refreshCardsRail = () => {
    cardsRail.innerHTML = '';
    const revHeader = document.createElement('div');
    revHeader.className = 'palimtex-rail-title';
    revHeader.textContent = `Revisions (${currentViewMode === 'redline' ? 'Redline' : 'Clean Proposed'})`;
    cardsRail.appendChild(revHeader);

    const cards = buildRevisionCards(
      currentRevisions,
      currentBatches,
      currentConflicts,
      currentRelPath || undefined,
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
        disableCardButtons();
        for (const revId of card.revisionIds) {
          vscode?.postMessage({ type: 'revision.reject', revisionId: revId });
        }
      });
      actions.appendChild(rej);

      if (card.revisionIds.some((id) => id.startsWith('DRAFT-'))) {
        disableCardButtons();
      }

      el.appendChild(actions);
      cardsRail.appendChild(el);
    }

    const fileComments = currentComments.filter((c) => {
      const cRelPath = c.anchor.current.relPath ?? c.anchor.historical.relPath;
      return (
        (!currentRelPath || cRelPath === currentRelPath) &&
        c.status !== 'resolved' &&
        c.status !== 'superseded' &&
        c.status !== 'deleted'
      );
    });
    const cmtHeader = document.createElement('div');
    cmtHeader.className = 'palimtex-rail-title';
    cmtHeader.textContent = `Open Comments (${fileComments.length})`;
    cardsRail.appendChild(cmtHeader);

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
      authorPill.textContent = `${cmt.author.kind} · ${cmt.author.name} (${cmt.status})`;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'palimtex-card-close-btn';
      delBtn.textContent = '×';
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
      }

      el.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button, textarea, input')) return;
        activeCommentId = cmt.commentId;
        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshCardsRail();
        const match = editorHost.querySelector<HTMLElement>(
          `[data-comment-id="${CSS.escape(cmt.commentId)}"]`,
        );
        if (match) {
          match.scrollIntoView({ behavior: 'smooth', block: 'center' });
          match.classList.add('palimtex-rev-focus');
          setTimeout(() => match.classList.remove('palimtex-rev-focus'), 1500);
        }
      });

      el.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('button, textarea, input')) return;
        e.stopPropagation();
        activeCommentId = cmt.commentId;
        editingCommentId = cmt.commentId;
        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshCardsRail();
      });

      cardsRail.appendChild(el);
    }
  };

  const hidePopover = () => {
    const hadSelection = currentSelection !== null;
    popover.style.display = 'none';
    currentSelection = null;
    if (hadSelection && viewReady) {
      view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
    }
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
    );
    if (!resolved) {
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

    try {
      const coords = editorView.coordsAtPos(sel.from);
      popover.style.left = `${Math.max(12, Math.min(window.innerWidth - 330, coords.left))}px`;
      popover.style.top = `${Math.max(48, Math.min(window.innerHeight - 220, coords.bottom + 8))}px`;
    } catch {
      popover.style.left = '24px';
      popover.style.top = '80px';
    }
    popover.style.display = 'flex';
  };

  const view = new EditorView(editorHost, {
    state: EditorState.create({
      schema: palimtexSchema,
      doc: currentProj.doc,
      plugins: createPlugins(),
    }),
    nodeViews: {
      inline_math: (n) => createInlineAtomNodeView(n, 'palimtex-chip-math'),
      citation_chip: (n) => createInlineAtomNodeView(n, 'palimtex-chip-cite'),
      ref_chip: (n) => createInlineAtomNodeView(n, 'palimtex-chip-ref'),
      label_chip: (n) => createInlineAtomNodeView(n, 'palimtex-chip-label'),
      protected_macro: (n) => createInlineAtomNodeView(n, 'palimtex-chip-macro'),
      escape_char: (n) => createInlineAtomNodeView(n, 'palimtex-chip-escape'),
      figure_block: (n) =>
        createFigureCardNodeView(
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
        ),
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
          (range) => {
            if (!currentRelPath) return;
            currentSelection = {
              relPath: currentRelPath,
              from: range.from,
              to: range.to,
              exactText: range.exactText,
              blockId: range.blockId,
            };
            if (viewReady) {
              view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
            }
            popPreview.textContent = `[${range.from}:${range.to}] ${range.exactText}`;
            popover.style.left = `${Math.max(12, Math.min(window.innerWidth - 330, range.rect.left))}px`;
            popover.style.top = `${Math.max(48, Math.min(window.innerHeight - 220, range.rect.bottom + 8))}px`;
            popover.style.display = 'flex';
          },
          {
            getInputContent: (rawTarget) => currentInputContents[rawTarget],
            canEditCells: () => currentMode !== 'reviewing',
            onCellEditStart: () => hidePopover(),
            onEditCell: (from, to, newText) => {
              if (!currentRelPath) return;
              flushSuggestingNow();
              try {
                const kind = newText === '' ? 'delete' : from === to ? 'insert' : 'replace';
                const op = makeOp(currentSource, currentRelPath, from, to, newText, kind);
                if (currentMode === 'editing') {
                  vscode?.postMessage({ type: 'edit.applyOps', ops: [op] });
                } else if (currentMode === 'suggesting') {
                  vscode?.postMessage({
                    type: 'suggest.propose',
                    batchName: `Edit table cell in ${currentRelPath}`,
                    revisions: [{ sourceOps: [op], explanation: 'Edit table cell' }],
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
        ime.start();
        return false;
      },
      compositionend: () => {
        ime.end();
        return false;
      },
    },
    dispatchTransaction(tr) {
      const nextState = view.state.apply(tr);
      view.updateState(nextState);

      if (tr.docChanged && !ime.composing && !view.composing) {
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
        } else if (currentMode === 'suggesting') {
          draftBadge.style.display = 'inline-block';
          if (suggestFlushTimer) clearTimeout(suggestFlushTimer);
          suggestFlushTimer = setTimeout(() => {
            flushSuggestingNow();
          }, 1500);
        }
      }

      if (tr.selectionSet && !tr.docChanged) {
        updatePopoverFromSelection(view);
      } else if (tr.docChanged) {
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
    if (!body) return;
    const action = buildCommentAction(currentSelection, body);
    vscode?.postMessage(action.message);
    popCommentBox.value = '';
    hidePopover();
  });

  wireDictateButton(popDictateBtn, popCommentBox);

  popCloseBtn.addEventListener('click', hidePopover);

  // Comment highlight selection + draggable range handle listeners
  editorHost.addEventListener('pointerdown', (e: PointerEvent) => {
    const handle = (e.target as HTMLElement).closest<HTMLElement>('.palimtex-comment-handle');
    if (!handle) return;
    const commentId = handle.dataset.commentId;
    const side = handle.dataset.handleSide;
    if (!commentId || (side !== 'start' && side !== 'end')) return;
    const target = currentComments.find((c) => c.commentId === commentId);
    if (!target) return;
    const origFrom = target.anchor.current.from ?? target.anchor.historical.from;
    const origTo = target.anchor.current.to ?? target.anchor.historical.to;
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
  });

  window.addEventListener('pointermove', (e: PointerEvent) => {
    if (!draggingHandle) return;
    const posRes = view.posAtCoords({ left: e.clientX, top: e.clientY });
    if (!posRes) return;
    const offset = resolvePmPosToSourceOffset(currentProj, posRes.pos);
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
    if (!draggingHandle) return;
    const drag = draggingHandle;
    const nextRange = previewCommentRange;
    draggingHandle = null;
    previewCommentRange = null;
    view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));

    if (!nextRange || !currentRelPath || nextRange.to <= nextRange.from) return;
    const target = currentComments.find((c) => c.commentId === drag.commentId);
    const prevFrom = target?.anchor.current.from ?? target?.anchor.historical.from;
    const prevTo = target?.anchor.current.to ?? target?.anchor.historical.to;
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
    suggestingController?.setMode(currentMode);
    vscode?.postMessage({ type: 'mode.changed', mode: currentMode });
    if (currentSelection) updatePopoverFromSelection(view);
  });

  viewModeBtn.addEventListener('click', () => {
    currentViewMode = currentViewMode === 'redline' ? 'clean_proposed' : 'redline';
    viewModeBtn.textContent =
      currentViewMode === 'redline' ? 'View: Redline' : 'View: Clean Proposed';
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
    const hasPending = currentRevisions.some((r) => r.status === 'pending' || r.status === 'draft');
    vscode?.postMessage({
      type: 'pdf.render',
      mode: currentViewMode === 'clean_proposed' || hasPending ? 'proposed' : 'canonical',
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
    );
    vscode?.postMessage({
      type: 'source.jumpToOffset',
      relPath: currentRelPath,
      offset: range?.from ?? 0,
    });
  });

  boldBtn.addEventListener('click', () => {
    toggleBoldCommand(view.state, view.dispatch);
  });
  italicBtn.addEventListener('click', () => {
    toggleItalicCommand(view.state, view.dispatch);
  });
  undoBtn.addEventListener('click', () => {
    undo(view.state, view.dispatch);
  });
  redoBtn.addEventListener('click', () => {
    redo(view.state, view.dispatch);
  });

  window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
    try {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'document.load') {
        currentRelPath = msg.relPath;
        currentSource = msg.text;
        currentMode = msg.mode;
        currentViewMode = msg.viewMode;
        currentComments = msg.comments;
        currentRevisions = msg.revisions;
        currentBatches = msg.batches;
        currentConflicts = msg.conflicts;
        currentImageUris = msg.imageUris ?? {};
        currentInputContents = msg.inputContents ?? {};
        if (msg.renderOutputDir) {
          outputDirBtn.title = `Rendered PDF output folder: ${msg.renderOutputDir} (click to change)`;
        }

        modeSelect.value = msg.mode;
        viewModeBtn.textContent =
          currentViewMode === 'redline' ? 'View: Redline' : 'View: Clean Proposed';

        fileSelect.innerHTML = '';
        for (const file of msg.outline) {
          const opt = document.createElement('option');
          opt.value = file.relPath;
          opt.textContent = file.relPath;
          opt.selected = file.relPath === msg.relPath;
          fileSelect.appendChild(opt);
        }

        initSuggestingController();
        resetViewToCanonical();
        hidePopover();
        refreshCardsRail();
      } else if (msg.type === 'state.update') {
        currentComments = msg.comments;
        currentRevisions = msg.revisions;
        currentBatches = msg.batches;
        currentConflicts = msg.conflicts;
        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshCardsRail();
      } else if (msg.type === 'mode.set') {
        currentMode = msg.mode;
        modeSelect.value = msg.mode;
        suggestingController?.setMode(currentMode);
      } else if (msg.type === 'viewMode.set') {
        currentViewMode = msg.viewMode;
        viewModeBtn.textContent =
          currentViewMode === 'redline' ? 'View: Redline' : 'View: Clean Proposed';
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
