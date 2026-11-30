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
  toggleUnderlineCommand,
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
  extractBalancedCommandArgSpan,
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
  EditorCommandName,
  EditorMode,
  HostToWebviewMessage,
  ViewMode,
  WebviewToHostMessage,
} from './protocol.js';
import { palimtexSchema } from './schema.js';
import { type PreviewCommentRange, buildSuggestionDecorations } from './structural-decorations.js';
import { SuggestingController } from './suggesting.js';
import {
  applyPendingInsertRange,
  extractTrackedRuns,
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

function extractCommandArgs(raw: string, command: string): string[] {
  const m = new RegExp(`^\\\\${command}\\*?`).exec(raw.trim());
  if (!m) return [];
  let i = m[0].length;
  const trimmed = raw.trim();
  const args: string[] = [];
  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i]!)) i += 1;
    if (trimmed[i] === '[') {
      let depth = 1;
      i += 1;
      while (i < trimmed.length && depth > 0) {
        if (trimmed[i] === '[' && trimmed[i - 1] !== '\\') depth += 1;
        else if (trimmed[i] === ']' && trimmed[i - 1] !== '\\') depth -= 1;
        i += 1;
      }
      continue;
    }
    if (trimmed[i] !== '{') break;
    i += 1;
    const start = i;
    let depth = 1;
    while (i < trimmed.length && depth > 0) {
      if (trimmed[i] === '{' && trimmed[i - 1] !== '\\') depth += 1;
      else if (trimmed[i] === '}' && trimmed[i - 1] !== '\\') depth -= 1;
      if (depth > 0) i += 1;
    }
    args.push(trimmed.slice(start, i));
    i += 1;
  }
  return args;
}

function renderProtectedMacro(el: HTMLElement, command: string, raw: string): boolean {
  const cmd = (command || (/^\\([A-Za-z@]+)/.exec(raw.trim())?.[1] ?? '')).replace(/\*$/, '');
  if (!cmd) return false;

  if (cmd === 'texttt' || cmd === 'code') {
    const arg = extractBalancedCommandArg(raw, cmd);
    if (arg === null) return false;
    el.classList.add('palimtex-inline-code');
    renderRichLatexSnippet(el, arg, true);
    return true;
  }
  if (cmd === 'textsc') {
    const arg = extractBalancedCommandArg(raw, cmd);
    if (arg === null) return false;
    el.classList.add('palimtex-inline-smallcaps');
    renderRichLatexSnippet(el, arg);
    return true;
  }
  if (cmd === 'underline') {
    const arg = extractBalancedCommandArg(raw, cmd);
    if (arg === null) return false;
    el.classList.add('palimtex-inline-underline');
    renderRichLatexSnippet(el, arg);
    return true;
  }
  if (cmd === 'textsf' || cmd === 'textrm' || cmd === 'textnormal' || cmd === 'text') {
    const arg = extractBalancedCommandArg(raw, cmd);
    if (arg === null) return false;
    el.classList.add('palimtex-inline-text');
    renderRichLatexSnippet(el, arg);
    return true;
  }
  if (cmd === 'url') {
    const arg = extractBalancedCommandArg(raw, cmd);
    if (arg === null) return false;
    el.classList.add('palimtex-inline-code');
    el.textContent = arg;
    return true;
  }
  if (cmd === 'href') {
    const args = extractCommandArgs(raw, cmd);
    if (args.length < 2 || args[1] === undefined) return false;
    el.classList.add('palimtex-inline-underline');
    renderRichLatexSnippet(el, args[1]);
    return true;
  }
  if (cmd === 'num' || cmd === 'SI' || cmd === 'si') {
    const expanded = expandPreviewMacros(raw);
    if (!expanded || expanded === raw) return false;
    el.classList.add('palimtex-inline-text');
    el.textContent = expanded;
    return true;
  }
  return false;
}

function renderRichLatexSnippet(target: HTMLElement, text: string, literalText = false): void {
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
      const tagName =
        tok.meta.command === 'textbf' ? 'strong' : tok.meta.command === 'underline' ? 'u' : 'em';
      const el = document.createElement(tagName);
      renderRichLatexSnippet(el, inner, literalText);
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
    } else if (tok.kind === 'macro') {
      const span = document.createElement('span');
      if (renderProtectedMacro(span, String(tok.meta?.command ?? ''), tok.raw)) {
        target.appendChild(span);
      } else {
        target.appendChild(document.createTextNode(tok.raw));
      }
    } else if (tok.kind === 'text') {
      if (literalText) target.appendChild(document.createTextNode(tok.raw));
      else appendPreviewTextSegment(target, tok.raw);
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
  } else if (node.type.name === 'protected_macro') {
    if (!renderProtectedMacro(dom, String(node.attrs.command ?? ''), raw)) {
      dom.textContent = raw;
    }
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
  let isPointerDraggingInEditor = false;
  let viewReady = false;
  let suggestingController: SuggestingController | null = null;
  let suggestFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let hydratedRevisionIds = new Set<string>();
  let inFlightSuggestSync = false;
  let needsResyncAfterUpdate = false;
  let imeCompStartPos: number | null = null;
  const ime = createImeCompositionGuard();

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
            renderSuggestionContent,
            hydratedRevisionIds,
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
    );
    if (plan.syncOps.length === 0) {
      draftBadge.style.display = 'none';
      return;
    }

    inFlightSuggestSync = true;
    draftBadge.textContent = 'Syncing suggestion...';
    draftBadge.style.display = 'inline-block';
    vscode.postMessage({ type: 'suggest.sync', ops: plan.syncOps });
  };

  const refreshTableCommentHighlights = () => {
    const openComments = currentComments.filter(
      (c) => c.status !== 'resolved' && c.status !== 'superseded' && c.status !== 'deleted',
    );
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
            const cRel = cmt.anchor.current.relPath ?? cmt.anchor.historical.relPath;
            if (cRel !== cellRel) continue;
            const cFrom = cmt.anchor.current.from ?? cmt.anchor.historical.from;
            const cTo = cmt.anchor.current.to ?? cmt.anchor.historical.to;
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

    const includedRelPaths = new Set(Object.values(currentInputContents).map((v) => v.relPath));
    const fileComments = currentComments.filter((c) => {
      const cRelPath = c.anchor.current.relPath ?? c.anchor.historical.relPath;
      return (
        (!currentRelPath ||
          cRelPath === currentRelPath ||
          (cRelPath ? includedRelPaths.has(cRelPath) : false)) &&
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
      const cRelPath = cmt.anchor.current.relPath ?? cmt.anchor.historical.relPath;
      const fileTag =
        cRelPath && cRelPath !== currentRelPath ? ` · ${cRelPath.split('/').pop()}` : '';
      authorPill.textContent = `${cmt.author.kind} · ${cmt.author.name} (${cmt.status})${fileTag}`;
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
      }

      el.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button, textarea, input')) return;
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
        if ((e.target as HTMLElement).closest('button, textarea, input')) return;
        e.stopPropagation();
        activeCommentId = cmt.commentId;
        editingCommentId = cmt.commentId;
        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshCardsRail();
      });

      if (cRelPath && (cmt.anchor.current.from ?? cmt.anchor.historical.from) !== undefined) {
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
            offset: cmt.anchor.current.from ?? cmt.anchor.historical.from ?? 0,
            commentId: cmt.commentId,
          });
        });
        cardFoot.appendChild(pdfLocBtn);
        el.appendChild(cardFoot);
      }

      cardsRail.appendChild(el);
    }
  };

  const hidePopover = () => {
    const hadSelection = currentSelection !== null;
    popover.style.display = 'none';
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
      inline_math: (n) => createInlineAtomNodeView(n, 'palimtex-chip-math'),
      citation_chip: (n) => createInlineAtomNodeView(n, 'palimtex-chip-cite'),
      ref_chip: (n) => createInlineAtomNodeView(n, 'palimtex-chip-ref'),
      label_chip: (n) => createInlineAtomNodeView(n, 'palimtex-chip-label'),
      protected_macro: (n) => createInlineAtomNodeView(n, 'palimtex-chip-macro'),
      escape_char: (n) => createInlineAtomNodeView(n, 'palimtex-chip-escape'),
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
    const hasPending = currentRevisions.some((r) => r.status === 'pending' || r.status === 'draft');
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
        if (suggestFlushTimer) {
          clearTimeout(suggestFlushTimer);
          suggestFlushTimer = null;
        }
        draftBadge.style.display = 'none';
        initSuggestingController();
        rebuildEditorView();
        hidePopover();
        refreshCardsRail();
      } else if (msg.type === 'state.update') {
        currentComments = msg.comments;
        currentRevisions = msg.revisions;
        currentBatches = msg.batches;
        currentConflicts = msg.conflicts;

        if (inFlightSuggestSync) {
          inFlightSuggestSync = false;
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
            } else if (!suggestFlushTimer) {
              draftBadge.style.display = 'none';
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
          if (setsDiffer) {
            rebuildEditorView();
          }
        }

        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshTableCommentHighlights();
        refreshCardsRail();
      } else if (msg.type === 'mode.set') {
        flushSuggestingNow();
        currentMode = msg.mode;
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
