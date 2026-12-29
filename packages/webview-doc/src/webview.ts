import 'katex/dist/katex.min.css';
import './styles.css';
import { selectAll } from 'prosemirror-commands';
import { keydownHandler, keymap } from 'prosemirror-keymap';
import type { Node as PMNode } from 'prosemirror-model';
import {
  EditorState,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Command,
  type Transaction,
} from 'prosemirror-state';
import { ReplaceStep } from 'prosemirror-transform';
import { Decoration, DecorationSet, EditorView, type NodeView } from 'prosemirror-view';
import type {
  Comment,
  CommentPicture,
  LatexProjectIndex,
  Revision,
  SourceOp,
  Writer,
} from '@palimtex/core';
import {
  EditHistory,
  type TextChange,
  anchorSpan,
  applyTextChanges,
  changesAfter,
  errorMessage,
  findIncludeGraphics,
  formatCitationDisplay,
  isActionableComment,
  isProposedRevision,
  joinInsertions,
  makeOp,
  placeAfter,
  parseCitationCommand,
  parseReferenceCommand,
  rebaseOp,
  sha256Pure,
  textChanges,
  tokenizeInline,
  typedChange,
  waitsForHalf,
  withShownNames,
  writersOf,
} from '@palimtex/core/browser';
import type { LatexCommandDef } from './command-catalog.js';
import { drawCommentMarks, showsSource } from './comment-marks.js';
import {
  type CommentDraft,
  type SourceDraftAnchor,
  createDiscardPrompt,
  draftPreview,
  dropDraft,
  findDraft,
  forgetSaved,
  hasDraftContent,
  keepEditHistoryInTextFields,
  markOpenDraft,
  markSaving,
  mergeDrafts,
  parseDrafts,
  parseSourceAnchor,
  putDraft,
  carrySourceAnchor,
  relocateSourceAnchor,
  sameSourceAnchor,
  settleSaving,
} from './comment-box.js';
import {
  type CommandAnchorSnapshot,
  CommandCompositionController,
  createCommandCompositionPlugin,
  setCommandCompositionPreedit,
} from './command-composition.js';
import {
  type PicturePlace,
  PictureTray,
  WebviewPictureDesk,
  pastedFiles,
  showPictureLarge,
} from './pictures.js';
import {
  createImeCompositionGuard,
  createNativeEditingPlugins,
  dollarSign,
  editAfterCard,
  isCardChosen,
  isEndChosen,
  paragraphAfterCard,
  percentSigns,
  roomForWord,
  toggleBoldCommand,
  toggleItalicCommand,
  toggleUnderlineCommand,
  typedSigns,
  wordsAsLatex,
} from './editing.js';
import { copiedText, createClipboardPlugin, hasSuggestion } from './copied-text.js';
import { makeUpdateFigureOp } from './figures.js';
import { PAGE_COMMANDS, environmentLabel, layoutDecorations } from './layout.js';
import { chosenAfter, litDecorations } from './lit.js';
import { hasCalmLook } from './look.js';
import { createParameterPicker } from './parameter-picker.js';
import {
  IMAGES_CHANGED_EVENT,
  createInlineAtomNodeViews,
  renderKatexPrepared,
  renderRichLatexSnippet,
} from './inline-views.js';
import {
  type ResolvedSelectionRange,
  buildCommentAction,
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
  isFoldedBlock,
  tableInBlock,
} from './preview.js';
import { type ProjectionResult, missingBreaks, projectLatexToDoc } from './projection.js';
import type {
  EditorCommandName,
  EditorMode,
  HostToWebviewMessage,
  LitPlace,
  SuggestSyncReply,
  ViewMode,
  WebviewToHostMessage,
} from './protocol.js';
import {
  asInFile,
  blocksAfter,
  changesMade,
  collisionBannerMessage,
  drawnAnew,
  endOfChanges,
  formatsAfter,
  formatsChosen,
  hadLoneDollar,
  resolveEditingOutsideChange,
  selectionAfter,
  selectionOver,
  textOfPage,
} from './redrawn.js';
import { palimtexSchema } from './schema.js';
import {
  type PreviewCommentRange,
  buildSuggestionDecorations,
  isDrawnRevision,
} from './structural-decorations.js';
import { type HeldText, type HostText, SuggestedText, parseHeldTexts } from './suggested-text.js';
import { followColors } from './look.js';
import { type WrittenRun, writerDecorations } from './who-wrote.js';
import { SuggestSyncTracker, SuggestingController } from './suggesting.js';
import { createTodoToggle } from './todo-toggle.js';
import {
  patchRevisionIdsOnMarks,
  type SuggestedEdit,
  rewriteSuggestingTransaction,
  trackChangesMetaKey,
} from './track-changes.js';

/** Letters typed or deleted: undone together with those just before (KF D133). */
const isTyping = (tr: Transaction): boolean =>
  !tr.getMeta('uiEvent') && tr.steps.every((step) => step instanceof ReplaceStep);

/** What was typed; undefined when it was no typing. */
const typedIn = (tr: Transaction): string | undefined =>
  isTyping(tr)
    ? tr.steps
        .map((step) => (step as ReplaceStep).slice.content)
        .map((content) => content.textBetween(0, content.size))
        .join('')
    : undefined;

const UNREADABLE =
  'The last change could not be made a suggestion. It is on this page only: undo it, or copy it before you close the paper.';
const NOT_SAVED =
  'The last change is not stored yet: the words around it are not saved, or were just changed. It is stored once the paper is saved.';
const NOT_WRITTEN =
  'The last change is not stored yet: PalimTeX could not write to its folder beside the paper, “palimtex”. It is on this page, and is stored by itself once that works again.';
const waitsFor = waitsForHalf;
const STAYS = ' Until then this stays in Suggesting.';

interface VsCodeWebviewApi {
  postMessage(message: WebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

const suggestionPluginKey = new PluginKey<DecorationSet>('palimtex-suggestions');
const writersPluginKey = new PluginKey<DecorationSet>('palimtex-writers');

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
  /** What Ask calls it, for a figure: its LaTeX says little to a reader. */
  words?: string;
}

function wireSelectablePre(
  pre: HTMLElement,
  node: PMNode,
  onSubSelection: (range: SubSelectionRange) => void,
): void {
  const start = Math.max(0, Number(node.attrs.sourceFrom ?? 0));
  showsSource(pre, start, start + String(node.attrs.rawLatex ?? '').length);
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
  /** `was`: the block's LaTeX that `newRaw` was typed over. */
  onEditRawBlock: (from: number, to: number, newRaw: string, was: string) => void;
  /** Whether a block of the new text goes on in this one's drawing: a person is typing in it. */
  goesOnHere: (next: PMNode) => boolean;
  /** What sends the LaTeX typed in an equation's box, for as long as the box is there. */
  unsentLatex: Set<() => void>;
  /** What shows in it the LaTeX suggested from here, when that was changed elsewhere. */
  shownAsSuggested: Set<() => void>;
  suggestedFor: (from: number, to: number) => string | undefined;
  /** The block shows its LaTeX now, or its preview again: comments are marked in the one shown. */
  onShownAnew: () => void;
}

/** Says on a block which part of the file it is (`drawCommentMarks`). */
function setPlace(dom: HTMLElement, { attrs }: PMNode): void {
  dom.dataset.blockFrom = String(attrs.sourceFrom);
  dom.dataset.blockTo = String(attrs.sourceTo);
}

/** Says on what shows a caption which part of the file it shows; `latex` as in `showsSource`. */
function showsCaption(element: HTMLElement, { attrs }: PMNode, latex?: string): void {
  const caption = extractBalancedCommandArgSpan(String(attrs.rawLatex), 'caption');
  if (!caption) return;
  const start = Number(attrs.sourceFrom);
  showsSource(element, start + caption.innerFrom, start + caption.innerTo, latex);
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
  drawn: PMNode,
  onJumpToSource: (offset: number) => void,
  onOpenInclude: (targetRelPath: string) => void,
  getImageUri: (rawPath: string) => string | undefined,
  onSubSelection: (range: SubSelectionRange) => void,
  extras: RawBlockExtras,
): NodeView {
  // An equation being typed in goes on in this drawing: it is another node then (KF D137).
  let node = drawn;
  const blockKind = String(node.attrs.blockKind ?? 'raw');
  const envName = node.attrs.envName ? String(node.attrs.envName) : '';
  const latexCmd = node.attrs.latexCmd ? String(node.attrs.latexCmd) : '';
  let rawLatex = String(node.attrs.rawLatex ?? '');
  let sourceFrom = Math.max(0, Number(node.attrs.sourceFrom ?? 0));

  const dom = document.createElement('div');
  dom.contentEditable = 'false';
  dom.draggable = false;
  dom.addEventListener('dragstart', (e) => e.preventDefault());
  setPlace(dom, node);

  // 1. Wrapper env begin/end dividers (`abstract`, `quote`, `theorem`, ...) and page breaks
  const wraps = (latexCmd === 'begin' || latexCmd === 'end') && envName !== '';
  if (blockKind === 'command' && (wraps || PAGE_COMMANDS.has(latexCmd))) {
    dom.className = 'palimtex-env-marker';
    const label = document.createElement('span');
    label.textContent = wraps
      ? environmentLabel(envName, rawLatex, latexCmd === 'end')
      : 'New page';
    dom.dataset.env = envName;
    const srcBtn = document.createElement('button');
    srcBtn.type = 'button';
    srcBtn.textContent = 'Source';
    srcBtn.dataset.action = 'edit-source';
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
      jumpBtn.dataset.action = 'edit-source';
      jumpBtn.addEventListener('click', () => onJumpToSource(sourceFrom));
      dom.append(openBtn, jumpBtn);
      return { dom, stopEvent: () => true };
    }
  }

  // 3. Preamble & Postamble: collapsed by default so prose leads
  if (isFoldedBlock(node)) {
    dom.className = 'palimtex-collapsed-block';
    const lineCount = rawLatex.split('\n').length;
    const head = document.createElement('div');
    head.className = 'palimtex-collapsed-head';
    let expanded = false;
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    const titlePrefix = blockKind === 'preamble' ? 'Preamble' : 'Postamble';
    toggleBtn.textContent = `▸ ${titlePrefix} (${lineCount} ${lineCount === 1 ? 'line' : 'lines'})`;
    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.textContent = 'Edit in Source';
    jumpBtn.dataset.action = 'edit-source';
    jumpBtn.addEventListener('click', () => onJumpToSource(sourceFrom));

    const pre = document.createElement('pre');
    pre.style.display = 'none';
    pre.textContent = rawLatex;
    wireSelectablePre(pre, node, onSubSelection);

    toggleBtn.addEventListener('click', () => {
      expanded = !expanded;
      pre.style.display = expanded ? 'block' : 'none';
      toggleBtn.textContent = `${expanded ? '▾' : '▸'} ${titlePrefix} (${lineCount} ${lineCount === 1 ? 'line' : 'lines'})`;
      extras.onShownAnew();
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
  let parsedTable: ParsedLatexTable | null = tableInBlock(node);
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
  jumpBtn.dataset.action = 'edit-source';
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
  let goOnAs: ((next: PMNode) => boolean) | undefined;
  let stopTyping: (() => void) | undefined;

  const appendUnprojectedCaptionFallback = (captionText: string) => {
    if (!captionText || hasProjectedInlineCaption(rawLatex)) return;
    const cap = document.createElement('div');
    cap.className = 'palimtex-caption';
    const drawn = expandPreviewMacros(captionText);
    renderRichLatexSnippet(cap, drawn);
    showsCaption(cap, node, drawn === captionText ? drawn : '');
    renderedWrap.appendChild(cap);
  };

  if (previewKind === 'math') {
    dom.classList.add('palimtex-math-block');
    dom.dataset.relPath = extras.getCurrentRelPath();
    const drawEquation = (): string => {
      dom.dataset.srcFrom = String(sourceFrom);
      dom.dataset.srcTo = String(sourceFrom + rawLatex.length);
      const env = String(node.attrs.envName || 'equation');
      const { html, labels } = renderKatexPrepared(rawLatex, true);
      badge.textContent = labels.length > 0 ? `${env} · # ${labels.join(', ')}` : env;
      return html;
    };
    const html = drawEquation();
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
      // What was suggested for it from here is gone on with, not begun again.
      ta.value = extras.suggestedFor(sourceFrom, sourceFrom + rawLatex.length) ?? rawLatex;
      ta.readOnly = !extras.canEdit();
      ta.title = 'Edit raw LaTeX equation (auto-tracked) or highlight substring to comment';

      let lastFlushed = ta.value;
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
          extras.onEditRawBlock(sourceFrom, sourceFrom + rawLatex.length, nextVal, rawLatex);
        }
      };
      flushMathRaw = doFlush;

      const emitMathSelection = () => {
        const s = ta.selectionStart ?? 0;
        const e = ta.selectionEnd ?? 0;
        if (e <= s) return;
        // The box can have other LaTeX than the file: its places in the file's.
        const changes = textChanges(ta.value, rawLatex);
        const [start, end] = [placeAfter(s, changes), placeAfter(e, changes)];
        const selFrom = Math.min(sourceFrom + rawLatex.length, sourceFrom + start);
        const selTo = Math.min(
          sourceFrom + rawLatex.length,
          Math.max(selFrom + 1, sourceFrom + end),
        );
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
      extras.unsentLatex.add(doFlush);
      const showSuggested = () => {
        const latex = extras.suggestedFor(sourceFrom, sourceFrom + rawLatex.length) ?? rawLatex;
        lastFlushed = latex;
        if (latex !== ta.value) showInBox(latex);
      };
      extras.shownAsSuggested.add(showSuggested);

      /** The box shows `latex`, its cursor staying with the words it was at. */
      const showInBox = (latex: string) => {
        const changes = textChanges(ta.value, latex);
        const [start, end] = [ta.selectionStart, ta.selectionEnd];
        ta.value = latex;
        ta.setSelectionRange(placeAfter(start, changes), placeAfter(end, changes));
        if (ta.offsetHeight > 0) autoResizeTextarea(ta);
      };
      goOnAs = (next) => {
        const latex = String(next.attrs.rawLatex ?? '');
        if (latex !== rawLatex && latex !== ta.value && !extras.goesOnHere(next)) return false;
        const theirs = textChanges(rawLatex, latex);
        const typed = textChanges(lastFlushed, ta.value);
        node = next;
        rawLatex = latex;
        sourceFrom = Math.max(0, Number(next.attrs.sourceFrom ?? 0));
        renderedWrap.innerHTML = drawEquation();
        ta.readOnly = !extras.canEdit();
        if (theirs.length > 0) {
          // What others wrote in it is there too, with what was typed and is not sent yet.
          lastFlushed = latex;
          if (latex !== ta.value)
            showInBox(applyTextChanges(latex, changesAfter(typed, theirs) ?? []));
        }
        return true;
      };
      stopTyping = () => {
        if (mathTimer) clearTimeout(mathTimer);
        extras.unsentLatex.delete(doFlush);
        extras.shownAsSuggested.delete(showSuggested);
        // Taken off the page while it was typed in: what waited is not dropped without a word.
        queueMicrotask(doFlush);
      };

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
      dom.classList.toggle('palimtex-showing-raw', showingRaw);
      rawViewEl.style.display = showingRaw ? 'block' : 'none';
      renderedWrap.style.display = showingRaw ? 'none' : 'block';
      toggleRawBtn.textContent = showingRaw ? 'Show Preview' : 'Show Raw';
      if (showingRaw && mathRawEditor) {
        autoResizeTextarea(mathRawEditor);
        mathRawEditor.focus();
      } else if (!showingRaw && flushMathRaw) {
        flushMathRaw();
      }
      extras.onShownAnew();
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
    ...(goOnAs
      ? { update: (next: PMNode) => next.sameMarkup(node) || goOnAs!(next), destroy: stopTyping }
      : {}),
  };
}

function autoResizeTextarea(ta: HTMLTextAreaElement): void {
  ta.style.height = 'auto';
  const nextHeight = Math.max(48, ta.scrollHeight + 2);
  ta.style.height = `${nextHeight}px`;
}

function createFigureCardNodeView(
  drawn: PMNode,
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
    onCommentFigure: (rect: DOMRect, figure: PMNode) => void;
    /** The image a pending suggestion proposes for this figure, if any (P1). */
    getProposedImageUri: (rawPath: string) => string | undefined;
    /** What shows in the card what is suggested for the figure from here, as in `RawBlockExtras`. */
    shownAsSuggested: Set<() => void>;
    suggestedFor: (from: number, to: number) => string | undefined;
  },
): NodeView {
  let node = drawn;
  const dom = document.createElement('div');
  dom.className = 'palimtex-figure-card';
  setPlace(dom, node);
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
  jumpBtn.dataset.action = 'edit-source';
  jumpBtn.addEventListener('click', () => {
    onJumpToSource(Math.max(0, Number(node.attrs.sourceFrom ?? 0)));
  });
  const commentBtn = document.createElement('button');
  commentBtn.type = 'button';
  commentBtn.textContent = 'Comment';
  commentBtn.title = 'Comment on this figure (or right-click the image)';
  commentBtn.addEventListener('click', () =>
    extras.onCommentFigure(dom.getBoundingClientRect(), node),
  );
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
      extras.onCommentFigure(img.getBoundingClientRect(), node);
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

  const fieldsOf = (attrs: PMNode['attrs']) => ({
    imageRelPath: String(attrs.imageRelPath ?? '').trim(),
    width: String(attrs.width ?? '\\linewidth').trim() || '\\linewidth',
    placement: String(attrs.placement ?? 't').trim() || 't',
    caption: String(attrs.caption ?? '').trim(),
    label: String(attrs.label ?? '').trim(),
  });
  /** What the fields had before anything was typed in them. */
  let shown = fieldsOf(node.attrs);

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
    showsCaption(captionInput, node);
    grid.append(capLabel, captionInput);
  }

  const labelInput = mkInputRow('Label', String(node.attrs.label ?? ''));

  const typedFields = () => ({
    imageRelPath: imgInput.value.trim(),
    width: widthInput.value.trim() || '\\linewidth',
    placement: placeInput.value.trim() || 't',
    caption: captionInput ? captionInput.value.trim() : shown.caption,
    label: labelInput.value.trim(),
  });
  const hasCardChanges = () => JSON.stringify(typedFields()) !== JSON.stringify(shown);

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
    shown = typedFields();
    const { label, ...fields } = shown;
    onUpdateFigure(Number(node.attrs.sourceFrom ?? 0), Number(node.attrs.sourceTo ?? 0), {
      ...fields,
      ...(label ? { label } : {}),
    });
    shownLatex = suggestedLatex();
    // Its keys are the text's again, ⌘Z too.
    applyBtn.blur();
  });
  actions.appendChild(applyBtn);

  const suggestedLatex = () =>
    extras.suggestedFor(Number(node.attrs.sourceFrom ?? 0), Number(node.attrs.sourceTo ?? 0));
  let shownLatex: string | undefined;
  const showSuggested = () => {
    const latex = suggestedLatex();
    // Another change was taken back: what is typed in this card and not applied yet stays.
    if (latex === shownLatex) return;
    shownLatex = latex;
    shown = fieldsOf((latex && projectLatexToDoc(latex).doc.firstChild?.attrs) || node.attrs);
    imgInput.value = shown.imageRelPath;
    widthInput.value = shown.width;
    placeInput.value = shown.placement;
    if (captionInput) captionInput.value = shown.caption;
    labelInput.value = shown.label;
    applyBtn.disabled = true;
  };
  showSuggested();
  extras.shownAsSuggested.add(showSuggested);

  dom.append(grid, actions);

  return {
    dom,
    stopEvent: () => true,
    // Only its place is another: what is typed in the card stays, with its cursor (KF D137).
    update: (next) => {
      const { blockId, sourceFrom, sourceTo } = next.attrs;
      const moved = node.type.create({ ...node.attrs, blockId, sourceFrom, sourceTo });
      if (!next.sameMarkup(moved)) return false;
      node = next;
      setPlace(dom, node);
      if (captionInput) showsCaption(captionInput, node);
      return true;
    },
    destroy: () => {
      window.removeEventListener('palimtex:pending-images', renderProposed);
      extras.shownAsSuggested.delete(showSuggested);
    },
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
  followColors();
  container.innerHTML = '';

  const shell = document.createElement('div');
  shell.className = 'palimtex-shell';

  const toolbar = document.createElement('div');
  toolbar.className = 'palimtex-toolbar';
  // `data-action` names each control for a host that styles the page (the desktop app's theme).

  const fileSelect = document.createElement('select');
  fileSelect.dataset.action = 'file';
  fileSelect.title = 'Manuscript file';

  const modeSelect = document.createElement('select');
  modeSelect.dataset.action = 'mode';
  modeSelect.title = 'Editing mode';
  for (const m of ['suggesting', 'editing', 'reviewing'] as const) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m[0]!.toUpperCase() + m.slice(1);
    modeSelect.appendChild(opt);
  }

  const viewModeBtn = document.createElement('button');
  viewModeBtn.type = 'button';
  viewModeBtn.dataset.action = 'view';
  viewModeBtn.textContent = 'View: Redline';

  const boldBtn = document.createElement('button');
  boldBtn.type = 'button';
  boldBtn.dataset.action = 'bold';
  boldBtn.textContent = 'B';
  boldBtn.style.fontWeight = '700';
  boldBtn.title = 'Bold (Cmd+B / Ctrl+B)';

  const italicBtn = document.createElement('button');
  italicBtn.type = 'button';
  italicBtn.dataset.action = 'italic';
  italicBtn.textContent = 'I';
  italicBtn.style.fontStyle = 'italic';
  italicBtn.title = 'Italic (Cmd+I / Ctrl+I)';

  const underlineBtn = document.createElement('button');
  underlineBtn.type = 'button';
  underlineBtn.dataset.action = 'underline';
  underlineBtn.textContent = 'U';
  underlineBtn.style.textDecoration = 'underline';
  underlineBtn.title = 'Underline (Cmd+U / Ctrl+U)';

  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.dataset.action = 'undo';
  undoBtn.textContent = 'Undo';
  undoBtn.title = 'Undo (Cmd+Z / Ctrl+Z)';

  const redoBtn = document.createElement('button');
  redoBtn.type = 'button';
  redoBtn.dataset.action = 'redo';
  redoBtn.textContent = 'Redo';
  redoBtn.title = 'Redo (Cmd+Shift+Z / Ctrl+Y)';

  const figBtn = document.createElement('button');
  figBtn.type = 'button';
  figBtn.dataset.action = 'figure';
  figBtn.textContent = '+ Figure';

  const draftBadge = document.createElement('span');
  draftBadge.className = 'palimtex-draft-pill';
  draftBadge.textContent = 'Tracking draft...';

  const spacer = document.createElement('div');
  spacer.className = 'palimtex-toolbar-spacer';

  const renderPdfBtn = document.createElement('button');
  renderPdfBtn.type = 'button';
  renderPdfBtn.dataset.action = 'render';
  renderPdfBtn.className = 'palimtex-btn-primary';
  renderPdfBtn.textContent = 'Render PDF';
  renderPdfBtn.title =
    'Compile shadow Clean/Proposed PDF via latexmk without modifying source files';

  const showPdfBtn = document.createElement('button');
  showPdfBtn.type = 'button';
  showPdfBtn.dataset.action = 'show-in-pdf';
  showPdfBtn.textContent = 'Show in PDF';
  showPdfBtn.title = 'Locate the current cursor/selection in PalimTeX PDF View via SyncTeX';

  const outputDirBtn = document.createElement('button');
  outputDirBtn.type = 'button';
  outputDirBtn.dataset.action = 'folder';
  outputDirBtn.textContent = 'Folder...';
  outputDirBtn.title = 'Rendered PDF output folder (default: rendered_pdfs). Click to change.';

  const rawBtn = document.createElement('button');
  rawBtn.type = 'button';
  rawBtn.dataset.action = 'raw';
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
  let hasConflictNote = false;
  const conflictDismiss = document.createElement('button');
  conflictDismiss.type = 'button';
  conflictDismiss.textContent = 'Dismiss';
  conflictDismiss.addEventListener('click', () => {
    hasConflictNote = false;
    conflictBanner.style.display = 'none';
  });
  conflictBanner.append(conflictBannerMsg, conflictDismiss);

  // Why the file can only be read and commented on: said once, until dismissed.
  let readOnly: string | null = null;
  const readOnlyNote = document.createElement('div');
  readOnlyNote.className = 'palimtex-read-only-note';
  readOnlyNote.hidden = true;
  const readOnlyWhy = document.createElement('span');
  const readOnlyDismiss = document.createElement('button');
  readOnlyDismiss.type = 'button';
  readOnlyDismiss.textContent = 'Dismiss';
  readOnlyDismiss.addEventListener('click', () => {
    readOnlyNote.hidden = true;
  });
  readOnlyNote.append(readOnlyWhy, readOnlyDismiss);
  /** A load says whether the file can be changed; the note comes back only when that is news. */
  const setReadOnly = (why: string | null) => {
    if (why !== readOnly) {
      readOnlyWhy.textContent = why ?? '';
      readOnlyNote.hidden = why === null;
    }
    readOnly = why;
    modeSelect.disabled = why !== null;
    modeSelect.title = why ?? 'Editing mode';
    figBtn.disabled = why !== null;
  };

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

  // The document takes the whole view: its comments and suggestions are listed in the review
  // sidebar (KF D6), where clicking a highlight or suggestion reveals its card.
  const workspace = document.createElement('div');
  workspace.className = 'palimtex-workspace';
  const editorPane = document.createElement('div');
  editorPane.className = 'palimtex-editor-pane';
  const editorHost = document.createElement('div');
  editorHost.className = 'palimtex-editor';
  editorPane.appendChild(editorHost);
  workspace.append(editorPane);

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
  popDictateBtn.dataset.action = 'dictate';
  popDictateBtn.textContent = hasCalmLook() ? 'Dictate' : '🎙 Dictate';
  popDictateBtn.title = hasCalmLook()
    ? 'Say what you would write here'
    : 'Start OS Dictation in comment box (macOS: Fn Fn / Windows: Win+H)';
  const popCloseBtn = document.createElement('button');
  popCloseBtn.type = 'button';
  popCloseBtn.textContent = 'Close';
  const popBtnRow = document.createElement('div');
  popBtnRow.style.display = 'flex';
  popBtnRow.style.flexWrap = 'wrap';
  popBtnRow.style.gap = '6px';
  // The desktop app only: VS Code has no Agent tab to ask in.
  const popAskBtn = document.createElement('button');
  popAskBtn.type = 'button';
  popAskBtn.dataset.action = 'ask';
  popAskBtn.textContent = 'Ask';
  popAskBtn.title =
    'Ask the agent about these words in the Agent tab. No comment is made and nothing changes in the paper.';
  /** The box's pictures; a closed box's are in its draft. */
  let boxPictures: readonly CommentPicture[] = [];
  const pictureDesk = new WebviewPictureDesk(
    (message) => vscode?.postMessage(message),
    showPictureLarge,
  );
  const popPictures = new PictureTray(
    pictureDesk,
    () => picturesHere(),
    () => popCommentBox,
  );
  popPictures.takeFrom(popover);
  popBtnRow.append(
    popCommentBtn,
    ...(hasCalmLook() ? [popAskBtn] : []),
    popDictateBtn,
    popCloseBtn,
  );
  // One comment box for comments and to-dos: the To-do switch saves it as a to-do.
  const popTodo = createTodoToggle();
  let commentLabel = 'Save Comment';
  popTodo.onChange((on) => {
    commentLabel = on ? 'Save To-do' : 'Save Comment';
    if (!savingComment) popCommentBtn.textContent = commentLabel;
  });
  /** What a box was sent as: a comment to be saved, or a question to the agent. */
  interface SentBox {
    requestId: string;
    isAsk?: boolean;
  }
  /**
   * The save the host has not answered yet, or the question whose picture is still on its way: the
   * box says Saving… or Asking…, takes nothing more, and further clicks do nothing until then (a
   * repeated click made a second comment, KF D8, and asked twice, D174).
   */
  let savingComment: SentBox | null = null;
  const setCommentSaving = (saving: SentBox | null) => {
    savingComment = saving;
    popCommentBtn.disabled = saving !== null;
    popAskBtn.disabled = saving !== null;
    popCommentBox.readOnly = saving !== null;
    popPictures.lock(saving !== null);
    popCommentBtn.textContent = saving && !saving.isAsk ? 'Saving…' : commentLabel;
    popAskBtn.textContent = saving?.isAsk ? 'Asking…' : 'Ask';
    popover.classList.toggle('palimtex-saving', saving !== null);
  };
  // What else the comment can be or have, over the row of what is done with it.
  const popMoreRow = document.createElement('div');
  popMoreRow.className = 'palimtex-popover-more';
  popMoreRow.append(popTodo.element, popPictures.button);
  popover.append(popPreview, popCommentBox, popPictures.element, popMoreRow, popBtnRow);

  // Floating backslash command completion menu & shared parameter picker
  const cmdMenu = document.createElement('div');
  cmdMenu.className = 'palimtex-cmd-menu';
  const parameterPicker = createParameterPicker(shell);

  shell.append(toolbar, readOnlyNote, conflictBanner, figureDialog, workspace, popover, cmdMenu);
  container.appendChild(shell);

  let currentRelPath = '';
  let currentSource = '';
  let currentBaseSha256 = '';
  let currentMode: EditorMode = 'suggesting';
  let currentViewMode: ViewMode = 'redline';
  let currentProj: ProjectionResult = projectLatexToDoc('');
  let currentComments: Comment[] = [];
  /** What things are called on screen, as the host says; one stored just now it has not yet. */
  let currentShown: Record<string, string> = {};
  const nameOf = (id: string): string => currentShown[id] ?? 'New suggestion';
  let currentRevisions: Revision[] = [];
  /** Whoever is looking, as what they wrote is read; nobody while nothing here is theirs. */
  let currentMe: Writer | undefined;
  /** The person's words under the agent's corrections, struck before the agent's (KF D118). */
  let currentCorrections: Record<string, Record<string, string>> = {};
  let currentImageUris: Record<string, string> = {};
  let currentPendingImageUris: Record<string, string> = {};
  /**
   * Update image maps (a missing map means unchanged); figure cards refresh their proposed
   * image when it changes.
   */
  const setImageMaps = (images?: Record<string, string>, pending?: Record<string, string>) => {
    if (images && JSON.stringify(images) !== JSON.stringify(currentImageUris)) {
      currentImageUris = images;
      window.dispatchEvent(new Event(IMAGES_CHANGED_EVENT));
    }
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
  /** The selected words as they read, for Ask, and whether a suggestion is among them. */
  let currentWords = '';
  let currentSuggested = false;
  let activeCommentId: string | null = null;
  let previewCommentRange: PreviewCommentRange | null = null;
  let draggingHandle: { commentId: string; fixedEdge: number } | null = null;
  let isPointerDraggingInEditor = false;
  let viewReady = false;

  /** What the cards open in Review are about: lit until the host says otherwise (KF D127). */
  let litPlaces: readonly LitPlace[] = [];
  // A suggestion is drawn as marks, cards and badges that all carry its id: a rule on the id lights
  // them, and holds however often the editor draws them again.
  const litSuggestions = document.createElement('style');
  document.head.append(litSuggestions);
  /** Where the lit comments are now, and the suggestions the text shows no mark for. */
  const litSpans = (): Array<{ relPath?: string; from: number; to: number }> =>
    litPlaces.flatMap((place) => {
      if (place.kind === 'revision') {
        const rev = currentRevisions.find((r) => r.revisionId === place.id);
        if (rev && isDrawnRevision(rev, currentViewMode)) return [];
      }
      const open =
        place.kind === 'comment' &&
        currentComments.find((c) => c.commentId === place.id && isActionableComment(c));
      const dragged = previewCommentRange?.commentId === place.id ? previewCommentRange : undefined;
      const { relPath, from, to } = open ? { ...anchorSpan(open.anchor), ...dragged } : place;
      return from === undefined || to === undefined || to <= from ? [] : [{ relPath, from, to }];
    });
  const light = (places: readonly LitPlace[]): void => {
    activeCommentId = chosenAfter(activeCommentId, litPlaces, places);
    litPlaces = places;
    // The outermost of a suggestion's marks only: a badge inside a lit block is lit with it.
    const marks = places
      .filter((place) => place.kind === 'revision')
      .map((place) => `[data-revision-id="${CSS.escape(place.id)}"]`)
      .map((mark) => `.palimtex-editor-pane ${mark}:not(${mark} *)`);
    litSuggestions.textContent =
      marks.length === 0
        ? ''
        : `${marks.join(', ')} { box-shadow: var(--palimtex-lit); box-decoration-break: clone; -webkit-box-decoration-break: clone; }`;
    view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
    refreshTableCommentHighlights();
  };

  // Comment drafts (KF D21): text typed in the comment box is never thrown away without asking.
  // It is kept per selection in the view's saved state and by the host (`drafts.changed`),
  // marked in the text while its box is closed, and back in the box from the mark, the same
  // selection made again, or after the view (or its text) reloads.
  const savedView = (vscode?.getState() ?? {}) as {
    commentDrafts?: unknown;
    heldTexts?: unknown;
  };
  let heldTexts = parseHeldTexts(savedView.heldTexts);
  let docDrafts: CommentDraft<SourceDraftAnchor>[] = parseDrafts(
    savedView.commentDrafts,
    parseSourceAnchor,
  );
  /** Where the open box's text is kept: its selection when last typed in. */
  let docBoxAnchor: SourceDraftAnchor | null = null;
  /** The draft whose box opens once the text is on screen (it was open before a reload). */
  let reopenDraft: SourceDraftAnchor | null = docDrafts.find((d) => d.open)?.anchor ?? null;
  /** The draft a selection made to reopen it stands for (its offsets may differ slightly). */
  let reopening: SourceDraftAnchor | null = null;
  /**
   * Saves this view sent and has not heard back about. Their drafts carry the save's request ID
   * (`saving`): the host forgets them once it records the comment, even if this view closes first.
   */
  const sentDocSaves = new Map<string, SentBox>();
  const docDiscardPrompt = createDiscardPrompt();
  popBtnRow.after(docDiscardPrompt.element);
  keepEditHistoryInTextFields(popover);
  const docBoxShown = () => popover.style.display === 'flex';
  /** A box with typed words stays open when the text is clicked or the selection is cleared. */
  const keepsTypedBox = () => docBoxShown() && !savingComment && hasDocBoxContent();
  const hasDocBoxContent = () =>
    hasDraftContent({ body: popCommentBox.value, pictures: boxPictures });
  /** What is in the box, set together: its words and its pictures. */
  const setDocBox = (body: string, pictures: readonly CommentPicture[] = []) => {
    popCommentBox.value = body;
    boxPictures = pictures;
    popPictures.forgetProblem();
  };
  /** Where pictures on their way were added: each place goes with its words, as a draft does. */
  const awaited = new Set<{ anchor: SourceDraftAnchor }>();
  /**
   * The pictures of the box as it is now, or of its draft once it is closed or on other words: a
   * picture still on its way then lands where it was added.
   */
  const picturesHere = (
    at = currentSelection && { anchor: selectionAnchor(currentSelection) },
  ): PicturePlace | undefined => {
    if (!at) return undefined;
    const isOpen = () =>
      docBoxShown() &&
      currentSelection !== null &&
      [selectionAnchor(currentSelection), docBoxAnchor].some(
        (anchor) => anchor && sameSourceAnchor(anchor, at.anchor),
      );
    const draft = () => findDraft(docDrafts, at.anchor, sameSourceAnchor);
    return {
      get: () => (isOpen() ? boxPictures : (draft()?.pictures ?? [])),
      set: (pictures) => {
        if (isOpen()) {
          boxPictures = pictures;
          keepDocBoxDraft();
          popPictures.refresh();
          return;
        }
        const kept = { body: '', ...draft(), ...at, pictures, updatedAt: Date.now() };
        docDrafts = putDraft(docDrafts, kept, sameSourceAnchor);
        storeDocDrafts();
      },
      follow: () => {
        awaited.add(at);
        return () => void awaited.delete(at);
      },
    };
  };
  const selectionAnchor = (sel: ResolvedSelectionRange): SourceDraftAnchor => ({
    relPath: sel.relPath,
    from: sel.from,
    to: sel.to,
    exactText: sel.exactText,
  });
  const draftMarksKey = new PluginKey('palimtex-comment-drafts');
  let draftMarksQueued = false;

  function storeDocDrafts(): void {
    const state = (vscode?.getState() as object | undefined) ?? {};
    vscode?.setState({ ...state, commentDrafts: docDrafts });
    vscode?.postMessage({ type: 'drafts.changed', drafts: docDrafts });
    if (draftMarksQueued) return;
    draftMarksQueued = true;
    queueMicrotask(() => {
      draftMarksQueued = false;
      if (viewReady) view.dispatch(view.state.tr.setMeta(draftMarksKey, true));
    });
  }

  /** The open box's text kept as its selection's draft (an empty box keeps none). */
  function keepDocBoxDraft(): void {
    if (!currentSelection || !docBoxShown()) return;
    const anchor = selectionAnchor(currentSelection);
    const todo = popTodo.value();
    // Its draft of before, when that was on other words; one here keeps the mark of its save.
    const isElsewhere = docBoxAnchor && !sameSourceAnchor(docBoxAnchor, anchor);
    const others = isElsewhere ? dropDraft(docDrafts, docBoxAnchor!, sameSourceAnchor) : docDrafts;
    docDrafts = putDraft(
      others,
      {
        anchor,
        body: popCommentBox.value,
        ...(todo ? { todo } : {}),
        ...(boxPictures.length > 0 ? { pictures: boxPictures } : {}),
        updatedAt: Date.now(),
        open: true,
      },
      sameSourceAnchor,
    );
    docBoxAnchor = anchor;
    storeDocDrafts();
  }
  popCommentBox.addEventListener('input', keepDocBoxDraft);
  popTodo.onChange(() => keepDocBoxDraft());

  /** A box opening on `sel` holds that place's draft, or nothing: never another's text. */
  function fillDocBox(sel: ResolvedSelectionRange): void {
    const draft =
      findDraft(docDrafts, selectionAnchor(sel), sameSourceAnchor) ??
      (reopening ? findDraft(docDrafts, reopening, sameSourceAnchor) : undefined);
    docBoxAnchor = draft?.anchor ?? null;
    setDocBox(draft?.body ?? '', draft?.pictures);
    popTodo.set(Boolean(draft?.todo), draft?.todo?.type);
    // On its way already: the box says so, as it did when it was sent.
    const sent = draft?.saving === undefined ? undefined : sentDocSaves.get(draft.saving);
    if (sent) setCommentSaving(sent);
    docDrafts = markOpenDraft(docDrafts, docBoxAnchor, sameSourceAnchor);
    storeDocDrafts();
  }

  /** Discard: the box's text and its draft are thrown away, and the box closes. */
  function discardDocBox(): void {
    if (currentSelection) {
      docDrafts = dropDraft(docDrafts, selectionAnchor(currentSelection), sameSourceAnchor);
    }
    if (docBoxAnchor) docDrafts = dropDraft(docDrafts, docBoxAnchor, sameSourceAnchor);
    docBoxAnchor = null;
    setDocBox('');
    storeDocDrafts();
    hidePopover();
  }

  /** Close or Escape: an empty box closes; typed text is not thrown away without asking. */
  function cancelDocBox(): void {
    if (docDiscardPrompt.isOpen()) {
      docDiscardPrompt.close();
      popCommentBox.focus();
    } else if (savingComment || !hasDocBoxContent()) {
      hidePopover();
    } else {
      docDiscardPrompt.ask(discardDocBox, hidePopover, popCommentBox);
    }
  }
  popover.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || ev.defaultPrevented) return;
    ev.preventDefault();
    cancelDocBox();
  });

  /** The host answered a save: recorded, its draft goes (unless typed on since); failed, it stays. */
  function settleDocDraftSave(requestId: string | undefined, saved: boolean): void {
    if (requestId === undefined) return;
    sentDocSaves.delete(requestId);
    // The box was read-only while saving: its text is the comment just recorded.
    if (saved && savingComment?.requestId === requestId) docBoxAnchor = null;
    const next = settleSaving(docDrafts, requestId, saved);
    if (next === docDrafts) return;
    docDrafts = [...next];
    storeDocDrafts();
  }

  /** A draft whose comment this view sent and is on its way (it goes when the host has it). */
  const beingSavedDoc = (draft: CommentDraft<SourceDraftAnchor>) =>
    draft.saving !== undefined && sentDocSaves.has(draft.saving);

  /** Select a draft's words again: its box opens with its text, ready to go on typing. */
  function openDocDraft(anchor: SourceDraftAnchor): void {
    if (anchor.relPath !== currentRelPath || !viewReady) return;
    const mapped = resolveSourceRangeToPmRange(currentProj, anchor.from, anchor.to, view.state.doc);
    if (!mapped || (mapped.to <= mapped.from && anchor.from !== anchor.to)) return;
    reopening = anchor;
    try {
      if (mapped.to <= mapped.from) selectWordAt(mapped.from);
      else
        view.dispatch(
          view.state.tr
            .setSelection(selectionOver(view.state.doc, mapped.from, mapped.to))
            .scrollIntoView(),
        );
    } finally {
      reopening = null;
    }
    if (docBoxShown()) popCommentBox.focus();
  }

  /**
   * This file's text is another now: what the box is about, this file's drafts, and the comments
   * and suggestions on it go with their words, each with its own copy of them where the same words
   * are there twice (KF D135, D138). The host says where the last two are with the text it sends.
   */
  function setSource(next: string): void {
    if (next !== currentSource) {
      const changes = textChanges(currentSource, next);
      const carried = <A extends SourceDraftAnchor>(anchor: A): A =>
        anchor.relPath === currentRelPath
          ? { ...anchor, ...carrySourceAnchor(anchor, changes, next) }
          : anchor;
      const before = docDrafts;
      docDrafts = docDrafts.map((draft) => {
        const anchor = carried(draft.anchor);
        const isSame =
          sameSourceAnchor(anchor, draft.anchor) && anchor.exactText === draft.anchor.exactText;
        return isSame ? draft : { ...draft, anchor };
      });
      docBoxAnchor &&= carried(docBoxAnchor);
      currentSelection &&= carried(currentSelection);
      for (const at of awaited) at.anchor = carried(at.anchor);
      if (docDrafts.some((draft, i) => draft !== before[i])) storeDocDrafts();
      const placed = (at: { relPath?: string; from?: number; to?: number }) => {
        const { relPath = '', from = 0, to = from } = at;
        const { from: start, to: end } = carried({ relPath, from, to, exactText: '' });
        return { from: start, to: end };
      };
      currentComments = currentComments.map((comment) => {
        const { anchor } = comment;
        const span = anchorSpan(anchor);
        if (span.relPath !== currentRelPath || span.from === undefined) return comment;
        return {
          ...comment,
          anchor: { ...anchor, current: { ...anchor.current, ...placed(span) } },
        };
      });
      currentRevisions = currentRevisions.map((rev) => ({
        ...rev,
        sourceOps: rev.sourceOps.map((op) => ({ ...op, ...placed(op) })),
      }));
    }
    currentSource = next;
  }

  /** The text (re)loaded: drafts follow their words; a box open before opens again. */
  function placeDocDrafts(openBefore: SourceDraftAnchor | null, areInPlace = false): void {
    let reopen = openBefore ?? reopenDraft;
    reopenDraft = null;
    let moved = false;
    const placed = (before: SourceDraftAnchor): SourceDraftAnchor => {
      if (areInPlace || before.relPath !== currentRelPath) return before;
      // Its words are gone: it is about none, not about those that stand there now.
      const gone = before.from === before.to ? before : { ...before, to: before.from };
      return relocateSourceAnchor(before, currentSource) ?? gone;
    };
    for (const at of awaited) at.anchor = placed(at.anchor);
    docDrafts = docDrafts.map((draft) => {
      const anchor = placed(draft.anchor);
      if (anchor === draft.anchor) return draft;
      moved = true;
      if (reopen && sameSourceAnchor(reopen, draft.anchor)) reopen = anchor;
      return { ...draft, anchor };
    });
    if (moved) storeDocDrafts();
    if (reopen && reopen.to > reopen.from && findDraft(docDrafts, reopen, sameSourceAnchor))
      openDocDraft(reopen);
  }

  /** A closed draft's mark in the text: a click opens its box again. */
  function draftPinElement(draft: CommentDraft<SourceDraftAnchor>): HTMLElement {
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'palimtex-draft-pin';
    pin.contentEditable = 'false';
    pin.textContent = '✎ Draft';
    const about = draftPreview(draft.body, undefined, draft.pictures?.length);
    pin.title =
      draft.anchor.from === draft.anchor.to
        ? `Unsent comment, whose words are gone (click to go on with it here): ${about}`
        : `Unsent comment (click to go on): ${about}`;
    pin.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    pin.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openDocDraft(draft.anchor);
    });
    return pin;
  }

  /** Drafts of this file whose box is closed: their words underlined, with a Draft pin. */
  function draftMarkDecorations(doc: PMNode): DecorationSet {
    const decorations: Decoration[] = [];
    for (const draft of docDrafts) {
      const { relPath, from, to } = draft.anchor;
      if (relPath !== currentRelPath || (draft.open && docBoxShown()) || beingSavedDoc(draft)) {
        continue;
      }
      const mapped = resolveSourceRangeToPmRange(currentProj, from, to, doc);
      const isGone = from === to; // its words were taken out: the pin is where they were
      if (!mapped || (mapped.to <= mapped.from && !isGone)) continue;
      decorations.push(
        ...(isGone
          ? []
          : [Decoration.inline(mapped.from, mapped.to, { class: 'palimtex-draft-mark' })]),
        Decoration.widget(mapped.from, () => draftPinElement(draft), {
          side: -1,
          key: `draft-${from}-${to}-${draft.updatedAt}`,
          stopEvent: () => true,
          ignoreSelection: true,
        }),
      );
    }
    return DecorationSet.create(doc, decorations);
  }
  let suggestingController: SuggestingController | null = null;
  let suggestFlushTimer: ReturnType<typeof setTimeout> | null = null;
  /** One suggestion sync with the host at a time, ended only by its own reply (D9). */
  const syncTracker = new SuggestSyncTracker();

  /** The text words from an input method began in, until they are marked and sent. */
  let composedIn: EditorState | null = null;
  const ime = createImeCompositionGuard();
  const cmdController = new CommandCompositionController({
    mode: currentMode,
    packages: currentLatexIndex.packages,
  });
  /** The editor a backslash command is being typed in (only the document's own since D6). */
  let cmdTarget: { kind: 'main' } | null = null;

  const getCitationDisplayLabel = (keys: string[], raw: string): string =>
    formatCitationDisplay(keys, raw, currentLatexIndex);

  const cancelCommandComposition = () => {
    const activeTarget = cmdTarget;
    cmdTarget = null;
    cmdController.cancel();
    cmdMenu.style.display = 'none';
    if (activeTarget?.kind === 'main' && viewReady) {
      setCommandCompositionPreedit(view, { active: false, pmFrom: 0, query: '' });
    }
  };

  /**
   * The command half typed in the menu ends, and is in the text as it was typed: nothing of it is
   * lost, whatever the person does next (KF D167). Over words selected only `isTypedOn` puts it in
   * their place. Whether anything was put in.
   */
  const endCommand = (isTypedOn = false): boolean => {
    const { stage, anchor, query } = cmdController.getState();
    if (stage !== 'composing' || !anchor) return false;
    cancelCommandComposition();
    const isOverWords = !view.state.selection.empty && !isCardChosen(view.state);
    if (!isTypedOn && (query === '' || isOverWords)) return false;
    const room = paragraphAfterCard(view.state);
    if (room) view.dispatch(room);
    view.dispatch(view.state.tr.insertText(`\\${query}`).scrollIntoView());
    return true;
  };

  // Editing mode (KF D133). `currentSource` is the text the page was drawn from; `sentText` the
  // same with the person's edits since, all sent to the host and not all back from it yet.
  let editHistory = new EditHistory();
  let sentText: string | null = null;
  /** The file without what was typed in it here: which `$` were there (KF D144). */
  let textOfOthers = '';
  /** `document.load`'s, of the text shown (KF D195). */
  let changesByOthers: number | undefined;
  let lastEditId = 0;

  const sendEdit = (changes: readonly TextChange[]) => {
    const text = sentText ?? currentSource;
    const ops = joinInsertions(
      changes.map(({ from, removed, inserted }) => {
        const kind = !removed ? 'insert' : !inserted ? 'delete' : 'replace';
        return makeOp(text, currentRelPath, from, from + removed.length, inserted, kind);
      }),
    );
    sentText = applyTextChanges(text, changes);
    lastEditId += 1;
    vscode?.postMessage({ type: 'edit.applyOps', ops, editId: lastEditId });
  };

  /** What was typed (or formatted, pasted, cut) in the text since the last edit was sent. */
  const unsentChanges = (typed?: string, isAtEnd = false): TextChange[] =>
    changesMade(sentText ?? currentSource, textOfPage(currentProj, view.state.doc), typed, isAtEnd);

  const makeEdit = (changes: readonly TextChange[], typing: boolean) => {
    if (changes.length === 0) return;
    const before = sentText ?? currentSource;
    editHistory = editHistory.record(changes, { typing, at: Date.now(), before });
    sendEdit(changes);
  };

  /** `typed`: what was typed, when it was typing; `isAtEnd`: at the end of a paragraph. */
  const sendTypedEdits = (typed?: string, isAtEnd = false) => {
    try {
      makeEdit(unsentChanges(typed, isAtEnd), typed !== undefined);
    } catch (error) {
      // Not to be left on the page as if it were in the file.
      showErrorBanner(error);
      setSource(sentText ?? currentSource);
      currentBaseSha256 = sha256Pure(currentSource);
      editedHere = null;
      rebuildEditorView();
    }
  };

  /** The LaTeX typed in equations' boxes that waits for a pause to be sent. */
  const unsentLatex = new Set<() => void>();
  /** Shows in the boxes and cards what is suggested for them now: after ⌘Z and ⌘Y. */
  const shownAsSuggested = new Set<() => void>();
  let isSendingLatex = false;
  /** Send it now; whether there was any. */
  const sendLatexTyped = (): boolean => {
    const before = lastEditId;
    isSendingLatex = true;
    unsentLatex.forEach((send) => send());
    isSendingLatex = false;
    return lastEditId > before;
  };

  /**
   * Show the text as the edits sent leave it, before it is back from the host: the cursor goes to
   * the end of `changes`, or stays where it is in the text (`isInField`).
   */
  const drawSentText = (changes: readonly TextChange[], isInField = false) => {
    if (sentText === null) return;
    setSource(sentText);
    currentBaseSha256 = sha256Pure(currentSource);
    rebuildEditorView(isInField ? undefined : endOfChanges(changes), changes);
    if (!isInField) view.dispatch(view.state.tr.scrollIntoView());
  };

  /**
   * Words typed just now have a place only in the text as it was sent: the page is of that one
   * before a comment (KF D135) or a command (KF D167) is to be at them. Whether it was drawn anew.
   */
  const drawTyped = (): boolean => {
    const isAllSent = currentMode === 'editing' && composedIn === null;
    if (!isAllSent || sentText === null || sentText === currentSource) return false;
    drawSentText([], true);
    return true;
  };

  /**
   * An edit made beside the text: a citation picked, or in a field of its own (`isInField`: an
   * equation's LaTeX, a figure's card).
   */
  const applySourceEdit = (op: SourceOp, isInField = false) => {
    const placed = rebaseOp(sentText ?? currentSource, op).op;
    if (!placed) {
      showErrorBanner('The words this changes were edited meanwhile. Nothing was changed.');
      return;
    }
    const { from, expectedOriginal: removed } = placed;
    const inserted = asInFile(currentSource, placed.replacement);
    if (removed === inserted) return;
    const changes = [{ from, removed, inserted }];
    makeEdit(changes, false);
    drawSentText(changes, isInField);
  };

  /** ⌘Z and ⌘Y in the text: one change taken back, or brought back. */
  const changeBack = (step: 'undo' | 'redo') => {
    if (currentMode === 'suggesting') {
      // What was typed in an equation's box and waits for a pause is the newest change.
      unsentLatex.forEach((send) => send());
      const before = view.state.doc;
      const doc = readable(() => suggested.changeBack(step, before));
      if (!doc) return;
      currentProj = suggested.proj;
      shownAsSuggested.forEach((show) => show());
      const end = before.content.findDiffEnd(doc.content)?.b;
      // Where the words that changed end, not where the paragraph after them starts.
      showDoc(doc, end === undefined ? end : Selection.near(doc.resolve(end), -1).head);
      view.dispatch(view.state.tr.scrollIntoView());
      keepHeld();
      suggestSoon();
    } else if (currentMode === 'editing') {
      const done = editHistory[step]();
      if (!done) return;
      editHistory = done.history;
      sendEdit(done.changes);
      drawSentText(done.changes);
    }
  };

  const changeBackKey =
    (step: 'undo' | 'redo'): Command =>
    () => {
      changeBack(step);
      return true;
    };
  const historyKeys: Record<string, Command> = {
    'Mod-z': changeBackKey('undo'),
    'Mod-y': changeBackKey('redo'),
    'Shift-Mod-z': changeBackKey('redo'),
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
      applySourceEdit(op);
      view.focus();
    } else if (currentMode === 'suggesting') {
      flushSuggestingNow();
      suggestedHere.add(op.opId);
      vscode?.postMessage({
        type: 'suggest.propose',
        batchName: `${explanation} in ${currentRelPath}`,
        revisions: [{ sourceOps: [op], explanation }],
      });
    }
  };

  /** A command typed in the text goes where it was typed: on a chosen card, in a paragraph after it. */
  const commitCommand = (
    { isAfterCard }: CommandAnchorSnapshot,
    { from, to }: { from: number; to: number },
    latex: string,
    explanation: string,
  ) => {
    const missing = isAfterCard && missingBreaks(currentSource, currentProj.blocks, to);
    const isAtLineStart = currentSource[to - 1] === '\n';
    const words = missing
      ? `${isAtLineStart ? missing.before : '\n\n'}${latex}${missing.after}`
      : latex;
    commitSourceRangeCommand(from, to, words, explanation);
  };

  const openCommandParameterEditor = (
    cmd: LatexCommandDef,
    anchor: NonNullable<ReturnType<CommandCompositionController['getState']>['anchor']>,
    target: NonNullable<typeof cmdTarget>,
    anchorRect: { left: number; right: number; top: number; bottom: number },
    preservedParams?: Record<string, unknown>,
  ) => {
    cmdMenu.style.display = 'none';
    if (viewReady) {
      setCommandCompositionPreedit(view, { active: false, pmFrom: 0, query: '' });
    }

    const commitParamOutput = (latex: string, explanation: string) => {
      const reval = cmdController.revalidateAnchor(currentSource, currentBaseSha256);
      cmdTarget = null;
      cmdController.cancel();
      if (!reval.ok) {
        showErrorBanner(reval.reason);
        return;
      }
      commitCommand(anchor, reval, latex, explanation);
    };

    const handleGoBack = (draft?: Record<string, unknown>) => {
      cmdController.goBackToCommands(draft);
      renderCommandMenu(anchorRect, target);
      setCommandCompositionPreedit(view, {
        active: true,
        pmFrom: anchor.pmFrom,
        query: cmdController.getState().query,
      });
      view.focus();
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
    const chosen = anchor.hasSelection ? anchor.quote : '';
    parameterPicker.open(
      {
        kind: 'text',
        command: cmd.cmdKey,
        title: `Insert ${cmd.latexName}`,
        placeholder: placeholderMap[cmd.paramKind ?? 'footnote'] ?? 'Parameter value...',
        initialValue: typeof preservedParams?.value === 'string' ? preservedParams.value : chosen,
        canGoBack: true,
        // A footnote's or a heading's words; a label is no words.
        formatLatex: (val) =>
          `${cmd.latexName}{${cmd.paramKind === 'label' ? val.trim() : wordsAsLatex(val.trim(), chosen)}}`,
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
      const targetView = view;
      if (command.id === 'backslash') {
        const reval = locateRebasedOrOriginal(anchor);
        if (!reval.ok) {
          showErrorBanner(reval.reason);
          return;
        }
        commitCommand(anchor, reval, '\\', 'Insert backslash');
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
    const targetView = view;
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

  /** Told over the text, until it is dismissed. */
  const say = (words: string) => {
    notStored = null;
    hasConflictNote = true;
    conflictBannerMsg.textContent = words;
    conflictBanner.style.display = 'flex';
  };
  const showErrorBanner = (err: unknown) => say(`PalimTeX Webview Error: ${errorMessage(err)}`);

  const wireDictateButton = (btn: HTMLButtonElement, targetBox: HTMLTextAreaElement) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      targetBox.focus();
      // In the desktop app what is said goes in at the cursor.
      if (!hasCalmLook()) {
        const end = targetBox.value.length;
        targetBox.setSelectionRange(end, end);
      }
      setTimeout(() => {
        vscode?.postMessage({ type: 'comment.dictate', at: currentSelection?.from });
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
    const isAfterCard = isCardChosen(targetView.state);
    if (isEndChosen(targetView.state)) sourceTo = sourceFrom;
    else if (isAfterCard) sourceFrom = sourceTo;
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
      hasSelection: to > from && !isAfterCard,
      isAfterCard,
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
        readOnly ??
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
        // Raw LaTeX: the suggestion's Edit box on its card in the review sidebar.
        const openPendingFallback = () => {
          vscode?.postMessage({
            type: 'sidebar.revealCard',
            kind: 'revision',
            id: targetRev.revisionId,
            edit: true,
          });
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
              title: `Edit Pending Citation (${nameOf(targetRev.revisionId)})`,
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
              title: `Edit Pending Reference (${nameOf(targetRev.revisionId)})`,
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

  // Before the press moves the cursor: the command goes where it was typed.
  window.addEventListener(
    'mousedown',
    (ev) => {
      const t = ev.target as HTMLElement | null;
      if (!t?.closest('.palimtex-cmd-menu')) endCommand();
    },
    true,
  );

  /** The menu of commands for a backslash typed at a place, or over what is selected. */
  const startCommand = (at: { from: number; to: number }) => {
    hidePopover();
    parameterPicker.close();
    const { from, to } = drawTyped() ? view.state.selection : at;
    const snap = buildCompositionSnapshot(
      view,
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
    setCommandCompositionPreedit(view, { active: true, pmFrom: from, query: '' });
    const { left, right, top, bottom } = view.coordsAtPos(from);
    renderCommandMenu({ left, right, top, bottom }, cmdTarget);
    vscode?.postMessage({ type: 'latex.requestIndex' });
  };

  /**
   * The command half typed in the menu, taken out of it while others' change is drawn: what is
   * given puts it back where the cursor is then, and the person types on (KF D167).
   */
  const pauseCommand = (): (() => void) | undefined => {
    const { stage, query } = cmdController.getState();
    if (stage !== 'composing') return undefined;
    cancelCommandComposition();
    return () => {
      startCommand(view.state.selection);
      handleCommandKeyEvent('type', query);
    };
  };

  const createPlugins = () => [
    new Plugin({
      key: draftMarksKey,
      props: { decorations: (state) => draftMarkDecorations(state.doc) },
    }),
    new Plugin({
      props: {
        decorations: (state) => DecorationSet.create(state.doc, layoutDecorations(state.doc)),
      },
    }),
    new Plugin({
      props: {
        decorations: ({ doc }) => {
          const here = litSpans().filter((span) => span.relPath === currentRelPath);
          return DecorationSet.create(doc, litDecorations(doc, currentProj, here));
        },
      },
    }),
    createCommandCompositionPlugin({
      getMode: () => currentMode,
      isImeComposing: () => ime.composing,
      isActive: () => cmdTarget?.kind === 'main' && cmdController.getState().stage === 'composing',
      onTrigger: startCommand,
      isKnown: () => cmdController.getState().candidates.length > 0,
      onKeyCommand: handleCommandKeyEvent,
      onEnd: endCommand,
    }),
    // Undo and redo are always this view's: with nothing to take back the key goes no further.
    keymap(historyKeys),
    new Plugin({
      props: {
        handleDOMEvents: {
          beforeinput: (_view, ev) => {
            const { inputType } = ev;
            if (inputType !== 'historyUndo' && inputType !== 'historyRedo') return false;
            ev.preventDefault();
            changeBack(inputType === 'historyUndo' ? 'undo' : 'redo');
            return true;
          },
        },
      },
    }),
    createClipboardPlugin(getCitationDisplayLabel),
    ...createNativeEditingPlugins({ getMode: () => currentMode }),
    new Plugin<DecorationSet>({
      key: suggestionPluginKey,
      state: {
        init(_cfg, state) {
          return buildSuggestionDecorations(
            state.doc,
            shownRevisions(),
            currentViewMode,
            currentProj,
            currentRelPath || undefined,
            currentComments,
            activeCommentId,
            previewCommentRange,
            currentSelection ? { from: currentSelection.from, to: currentSelection.to } : null,
            renderSuggestionContent,
            idsInText(),
            resolveFigureImage,
            currentCorrections,
            nameOf,
            currentMe?.name,
          ).decorationSet;
        },
        apply(tr, oldSet, _oldState, newState) {
          if (tr.docChanged || tr.getMeta(suggestionPluginKey)) {
            return buildSuggestionDecorations(
              newState.doc,
              shownRevisions(),
              currentViewMode,
              currentProj,
              currentRelPath || undefined,
              currentComments,
              activeCommentId,
              previewCommentRange,
              currentSelection ? { from: currentSelection.from, to: currentSelection.to } : null,
              renderSuggestionContent,
              idsInText(),
              resolveFigureImage,
              currentCorrections,
              nameOf,
              currentMe?.name,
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
    // Whose the words of the changes in the text are (KF D132).
    new Plugin<DecorationSet>({
      key: writersPluginKey,
      state: {
        init: (_config, state) => writersIn(state.doc),
        apply(tr, old, _oldState, newState) {
          // Not while an input method is at work in the words: nothing beside it is redrawn.
          if (ime.composing) return old.map(tr.mapping, tr.doc);
          const isNew = tr.docChanged || tr.getMeta(suggestionPluginKey);
          return isNew ? writersIn(newState.doc) : old;
        },
      },
      props: {
        decorations(state) {
          return writersPluginKey.getState(state) ?? DecorationSet.empty;
        },
      },
    }),
  ];

  const writersIn = (doc: PMNode): DecorationSet => {
    if (currentMode !== 'suggesting') return DecorationSet.empty;
    let runs: WrittenRun[] = [];
    try {
      runs = suggested.written(doc);
    } catch {
      // Not to be read as suggestions, which the person is told when it is to be stored.
    }
    const isCorrected = (id: string) => currentCorrections[id] !== undefined;
    return DecorationSet.create(
      doc,
      writerDecorations(
        doc,
        runs.map((written) => ({
          ...written,
          isCorrection: written.run.touchedRevisionIds.some(isCorrected),
        })),
        {
          me: currentMe,
          firstWriterOf: (id) => {
            const rev = currentRevisions.find((one) => one.revisionId === id);
            return rev && writersOf(rev)[0];
          },
          showTakenOut: currentViewMode !== 'clean_proposed',
          render: renderSuggestionContent,
        },
      ),
    );
  };

  /** Which block of the text has the field a person is typing in: an equation's LaTeX, a card's. */
  const blockTypedIn = (): number | undefined => {
    const field = document.activeElement;
    const isField = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
    if (!isField || !view.dom.contains(field)) return undefined;
    let block: number | undefined;
    view.state.doc.forEach((_node, pos, index) => {
      if (view.nodeDOM(pos)?.contains(field)) block = index;
    });
    return block;
  };
  /** The block of the new text that goes on in the drawing with that field (KF D137). */
  let goesOnAs: PMNode | undefined;

  /**
   * Draw `doc` around the field a person is typing in, which stays in the page and so keeps its
   * cursor: first what is above its block, with the block and what is below it as they were. The
   * editor keeps the end of a text that is the same.
   */
  const drawAbove = (doc: PMNode, block: number, next: number) => {
    const { doc: shown } = view.state;
    const above = doc.children.slice(0, next);
    if (above.length === block && above.every((node, i) => node.eq(shown.child(i)))) return;
    for (const blocks of [shown.children, [...above, ...shown.children.slice(block)]])
      view.updateState(EditorState.create({ doc: doc.type.create(doc.attrs, blocks) }));
  };

  const topOfBlock = (index: number): number | undefined => {
    const dom = view.nodeDOM(view.state.doc.resolve(0).posAtIndex(index));
    return dom instanceof HTMLElement ? dom.getBoundingClientRect().top : undefined;
  };

  /**
   * What a person reads stays where it is on the screen when `doc` takes the place of the text
   * shown and has other lines above it, such as a co-author's (KF D130). Call what this returns
   * once `doc` is shown.
   */
  const keepReading = (doc: PMNode): (() => void) => {
    const { doc: shown } = view.state;
    const changed = shown.content.findDiffStart(doc.content);
    if (editorPane.scrollTop === 0 || changed === null) return () => undefined;
    const { top } = editorPane.getBoundingClientRect();
    const isInSight = (_block: PMNode, index: number) => {
      const dom = view.nodeDOM(shown.resolve(0).posAtIndex(index));
      return dom instanceof HTMLElement && dom.getBoundingClientRect().bottom > top;
    };
    const first = shown.children.findIndex(isInSight);
    if (first < 0 || changed >= shown.resolve(0).posAtIndex(first)) return () => undefined;
    const before = topOfBlock(first)!;
    const next = blocksAfter(shown, doc)(first);
    return () => {
      const now = next === undefined ? undefined : topOfBlock(next);
      if (now !== undefined) editorPane.scrollTop += now - before;
    };
  };

  /**
   * Show `doc` in place of the text shown: the cursor (or `cursor`) stays with its words, and with
   * the formats of what is typed next, but where it `isMoved`.
   */
  const showDoc = (doc: PMNode, cursor?: number, isMoved = cursor !== undefined) => {
    const prevScrollTop = editorPane.scrollTop;
    const readOn = keepReading(doc);
    const hadFocus = view.hasFocus();
    const { doc: shown } = view.state;
    const selection = selectionAfter(view.state, doc, cursor);
    const typedIn = blockTypedIn();
    const next = typedIn === undefined ? undefined : blocksAfter(shown, doc)(typedIn);
    if (typedIn !== undefined && next !== undefined) {
      drawAbove(doc, typedIn, next);
      goesOnAs = doc.child(next);
    }
    const plain = EditorState.create({ schema: palimtexSchema, doc, plugins: createPlugins() });
    const now = selection ? plain.apply(plain.tr.setSelection(selection)) : plain;
    const formats = isMoved ? undefined : formatsAfter(view.state, now);
    view.updateState(formats ? now.apply(now.tr.setStoredMarks(formats)) : now);
    goesOnAs = undefined;
    const { stage, anchor, query } = cmdController.getState();
    if (stage === 'composing' && anchor)
      setCommandCompositionPreedit(view, { active: true, pmFrom: anchor.pmFrom, query });
    refreshTableCommentHighlights();
    editorPane.scrollTop = prevScrollTop;
    readOn();
    // With no text left for the cursor, what is typed next would replace a whole block.
    if (hadFocus && !selection) view.dom.blur();
    else if (hadFocus) view.focus();
  };

  /** The file whose text is on the page to be written in: what it keeps stays through a redraw. */
  let editedHere: string | null = null;

  /**
   * Draw the file's text anew, with its suggestions in Suggesting; the cursor at `offset`, the end
   * of `changes` when these were made to it here.
   */
  const rebuildEditorView = (offset?: number, changes: readonly TextChange[] = []) => {
    let doc: PMNode;
    let cursor: number | undefined;
    if (currentMode === 'suggesting') {
      const held = heldTexts.find(({ relPath }) => relPath === currentRelPath);
      doc = suggested.read({ ...hostText(), ...(held ? { held } : {}) })!;
      currentProj = suggested.proj;
      if (held) suggestSoon(0);
    } else {
      const isEdited = currentMode === 'editing' && editedHere === currentRelPath;
      const page = { proj: currentProj, doc: view.state.doc, cursor: view.state.selection.head };
      const moved = offset === undefined ? undefined : { changes, to: offset };
      const next = isEdited
        ? drawnAnew(page, currentSource, moved)
        : { proj: projectLatexToDoc(currentSource) };
      currentProj = next.proj;
      cursor = next.cursor;
      ({ doc } = currentProj);
    }
    editedHere = currentMode === 'editing' ? currentRelPath : null;
    if (offset !== undefined)
      cursor ??= resolveSourceRangeToPmRange(currentProj, offset, offset, doc)?.from;
    showDoc(doc, cursor, offset !== undefined);
    if (currentMode === 'suggesting') showSuggestingCollision();
  };

  const suggested = new SuggestedText();
  const setMe = (me?: Writer) => {
    currentMe = me;
    suggested.me = me ?? { kind: 'human', name: '' };
  };
  /** To draw, each with what its reason names as people read it. */
  const shownRevisions = () =>
    (currentMode === 'suggesting' ? suggested.toDraw() : currentRevisions).map((revision) => ({
      ...revision,
      explanation: withShownNames(revision.explanation, currentShown),
    }));
  const idsInText = (): ReadonlySet<string> =>
    currentMode === 'suggesting' ? suggested.inText : new Set();
  /** Edits suggested from here beside the text (a citation picked), until the host has them. */
  const suggestedHere = new Set<string>();
  const suggestedFor = (from: number, to: number): string | undefined =>
    currentMode === 'suggesting' ? suggested.suggestedFor(from, to) : undefined;
  /** The number of a suggestion the host makes, by which it is known to be from here. */
  const newOpHere = (): string => {
    const opId = `OP-${crypto.randomUUID().slice(0, 8)}`;
    suggestedHere.add(opId);
    return opId;
  };
  const hostText = (): HostText => ({
    relPath: currentRelPath,
    source: currentSource,
    revisions: currentRevisions,
    ...(changesByOthers === undefined ? {} : { changesByOthers }),
    isOwn: (op) => suggestedHere.has(op.opId),
  });

  const showSuggestingCollision = (): boolean => {
    const dropped = suggested.consumeCollision();
    if (dropped === null) return false;
    modeToCome = null;
    modeSelect.value = currentMode;
    if (!suggested.isHeld && notStored && notStored !== UNREADABLE) sayNotStored(null);
    say(collisionBannerMessage('suggesting', dropped));
    if (suggestFlushTimer && !suggested.heldIn(view.state.doc)) {
      clearTimeout(suggestFlushTimer);
      suggestFlushTimer = null;
      draftBadge.style.display = 'none';
    }
    return true;
  };

  /** The host's text or suggestions changed: draw what is not shown yet, and keep what is typed. */
  const readSuggested = (reply?: SuggestSyncReply): boolean => {
    const created = reply && new Set(reply.created.map((rev) => rev.revisionId));
    const now = { ...hostText(), ...(created ? { created, refused: reply.refused } : {}) };
    let collided = false;
    readable(() => {
      const doc = suggested.read(now, view.state.doc);
      currentProj = suggested.proj;
      if (doc) showDoc(doc);
      const marked = suggested.marked();
      const patch = patchRevisionIdsOnMarks(view.state, currentProj, currentRelPath, marked);
      if (patch)
        view.updateState(view.state.apply(patch.setStoredMarks(formatsChosen(view.state))));
      collided = showSuggestingCollision();
    });
    return collided;
  };

  const initSuggestingController = () => {
    suggestingController = new SuggestingController({
      relPath: currentRelPath,
      source: currentSource,
    });
  };

  /** A change made beside the text, in Suggesting: an equation's LaTeX, a figure's card. */
  const suggestBeside = (edit: SuggestedEdit) => {
    readable(() => suggested.changed(edit, view.state.doc));
    keepHeld();
    view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
    flushSuggestingNow();
  };

  /** What was suggested in the text is stored once nothing was typed for a second. */
  const suggestSoon = (ms = 1000) => {
    draftBadge.textContent = 'Suggesting draft...';
    draftBadge.style.display = 'inline-block';
    if (suggestFlushTimer) clearTimeout(suggestFlushTimer);
    suggestFlushTimer = setTimeout(flushSuggestingNow, ms);
  };

  /** Said while something suggested is on this page alone; null when nothing is. */
  let notStored: string | null = null;
  const sayNotStored = (why: string | null) => {
    // A mode chosen since waits for what is on this page alone: said with why it cannot be had.
    const stays = why !== null && modeToCome !== null;
    if (stays) {
      modeToCome = null;
      modeSelect.value = currentMode;
    }
    if (why === notStored && !stays) return;
    notStored = why;
    if (!why && hasConflictNote) return;
    if (why) hasConflictNote = false;
    conflictBannerMsg.textContent = `${why ?? ''}${stays ? STAYS : ''}`;
    conflictBanner.style.display = why ? 'flex' : 'none';
  };
  /** Reads the text's suggestions; the person is told when that cannot be done. */
  const readable = <T>(read: () => T): T | undefined => {
    try {
      const result = read();
      if (notStored === UNREADABLE) sayNotStored(null);
      return result;
    } catch (error) {
      console.error(error);
      sayNotStored(UNREADABLE);
      return undefined;
    }
  };

  /** How often in a row the host could not store what was sent. */
  let refusals = 0;

  /** The mode chosen while something suggested was not stored: switched to once it is. */
  let modeToCome: EditorMode | null = null;

  const setMode = (mode: EditorMode) => {
    modeToCome = null;
    currentMode = mode;
    modeSelect.value = mode;
    cmdController.updateContext({ mode });
    if (mode === 'reviewing') {
      cancelCommandComposition();
      parameterPicker.close();
    }
    suggestingController?.setMode(mode);
    vscode?.postMessage({ type: 'mode.changed', mode });
    rebuildEditorView();
    if (currentSelection) updatePopoverFromSelection(view);
  };

  /**
   * What is typed and not yet stored on the host (debounced, in-flight, or waiting for the other
   * half of a pair), for each file: kept in the view's state and by the host, as comments' drafts
   * are, and on the page again when the file is shown again (KF D144, D187).
   */
  const keepHeld = () => {
    if (currentMode !== 'suggesting' || !currentRelPath || !vscode) return;
    let ok = false;
    const held = readable(() => {
      const next = suggested.heldIn(view.state.doc);
      ok = true;
      return next;
    });
    if (!ok) return;
    const others = heldTexts.filter(({ relPath }) => relPath !== currentRelPath);
    if (!held && others.length === heldTexts.length) return;
    heldTexts = held ? [...others, held] : others;
    vscode.setState({ ...((vscode.getState() as object | undefined) ?? {}), heldTexts });
    vscode.postMessage({ type: 'held.changed', held: heldTexts });
  };

  /**
   * The person has left a paragraph, or the text: a `$` alone there is the sign a reader sees, and
   * what was typed is stored (KF D144).
   */
  const writeDollarSigns = (hasLeft = false) => {
    if (currentMode === 'reviewing' || ime.composing || composedIn !== null) return;
    if (heldWhileComposing.length > 0) return;
    const isSuggesting = currentMode === 'suggesting';
    // In Editing it is in the file as `$` already, as it was typed.
    let change: TextChange | undefined;
    const isTyped = (at: number, { marks }: PMNode) => {
      const text = sentText ?? currentSource;
      const { doc } = view.state.tr.replaceWith(at, at + 1, palimtexSchema.text('\\$', marks));
      const [sign] = textChanges(text, textOfPage(currentProj, doc));
      if (!sign || hadLoneDollar(textOfOthers, text, sign.from)) return false;
      change = { from: sign.from, removed: '$', inserted: '\\$' };
      return true;
    };
    const next = () =>
      isSuggesting
        ? suggested.dollarSign(view.state, hasLeft)
        : dollarSign(view.state, hasLeft, isTyped);
    let isWritten = false;
    for (let sign = next(); sign; sign = next()) {
      view.updateState(view.state.apply(sign));
      if (isSuggesting) readable(() => suggested.signed(view.state.doc, Date.now()));
      else if (change) {
        editHistory = editHistory.into(change);
        sendEdit([change]);
      }
      isWritten = true;
    }
    if (!isWritten || !isSuggesting) return;
    keepHeld();
    if (hasLeft) flushSuggestingNow();
    else suggestSoon();
  };

  /** Nothing suggested is on this page alone any more, but for what cannot be read. */
  const allStored = () => {
    refusals = 0;
    draftBadge.style.display = 'none';
    if (notStored === UNREADABLE) return;
    keepHeld();
    sayNotStored(suggested.isHeld ? waitsFor(suggested.halfAlone) : null);
    if (suggested.isHeld) return;
    if (modeToCome) setMode(modeToCome);
  };

  /** What is only on the page is gone from it in another mode: the switch waits until it is stored. */
  const chooseMode = (mode: EditorMode) => {
    modeToCome = null;
    modeSelect.value = mode;
    if (mode === currentMode) return;
    endCommand();
    flushSuggestingNow();
    if (currentMode !== 'suggesting' || !vscode) {
      setMode(mode);
      return;
    }
    modeToCome = mode;
    if (notStored) sayNotStored(notStored);
    else if (ime.composing || syncTracker.busy)
      draftBadge.textContent = 'Storing your last suggestion, then switching...';
    else setMode(mode);
  };

  /** Words an input method put in `before`: suggested as if they had been typed there. */
  const suggestComposed = (before: EditorState) => {
    const { from: start } = (roomForWord(before) ?? before).selection;
    const words = view.state.doc.slice(start, Math.max(start, view.state.selection.to)).content;
    const put = (state: EditorState) => {
      const { from, to } = state.selection;
      return rewriteSuggestingTransaction(state, state.tr.replaceWith(from, to, words));
    };
    const typed = editAfterCard(before, put) ?? put(before);
    showDoc(typed.doc, typed.selection.head);
    readable(() => suggested.edited(typed.doc, { typing: true, at: Date.now() }));
    keepHeld();
    suggestSoon();
  };

  /**
   * A word begun in the paragraph just made for it: the browser puts the cursor after its first
   * letter by the place the card had, in another paragraph, and would end the word there.
   */
  const keepInParagraph = () => {
    const { node } = view.domAtPos(view.state.selection.from);
    const stay = () => {
      const letters = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode();
      if (letters && ime.composing) getSelection()?.collapse(letters, letters.nodeValue!.length);
    };
    window.addEventListener('input', stay, { capture: true, once: true });
  };

  /** What an input method has put in, once it is done with a word. */
  const readComposed = () => {
    // The next word has begun: both are sent when that one is done.
    if (ime.composing || composedIn === null) return;
    const before = composedIn;
    composedIn = null;
    const room = roomForWord(before) ?? before.tr.deleteSelection();
    if (!before.selection.empty && room.doc.eq(view.state.doc)) {
      // Given up with Escape: what was selected is there again.
      view.updateState(before);
      updatePopoverFromSelection(view);
    } else {
      const composed = [room.selection.from, view.state.selection.to] as const;
      const signs = percentSigns(view.state, [composed]);
      if (signs) view.updateState(view.state.apply(signs));
      if (currentMode === 'editing') {
        const more = typedSigns(view.state, [composed]);
        if (more) view.updateState(view.state.apply(more));
      }
      if (currentMode === 'suggesting') suggestComposed(before);
    }
    for (const msg of heldWhileComposing.splice(0)) receive(msg);
    if (currentMode === 'editing') sendTypedEdits('');
    // The paragraph, or the text, may have been left as the word ended (KF D144).
    writeDollarSigns(!view.hasFocus());
  };

  const flushSuggestingNow = () => {
    // Half a word is no suggestion: it is stored after it is done.
    if (ime.composing) return;
    writeDollarSigns();
    if (suggestFlushTimer) {
      clearTimeout(suggestFlushTimer);
      suggestFlushTimer = null;
    }
    if (currentMode !== 'suggesting' || !currentRelPath || !vscode) {
      draftBadge.style.display = 'none';
      return;
    }
    // Typing while a sync waits for its reply is synced after the reply (D9).
    if (syncTracker.busy) {
      syncTracker.requestResync();
      return;
    }

    const ops = readable(() => suggested.plan(view.state.doc)) ?? [];
    if (ops.length === 0) {
      allStored();
      return;
    }

    keepHeld();
    draftBadge.textContent = 'Syncing suggestion...';
    draftBadge.style.display = 'inline-block';
    vscode.postMessage({ type: 'suggest.sync', syncId: syncTracker.begin(), ops });
  };

  const refreshTableCommentHighlights = () => {
    const openComments = currentComments.filter((c) => isActionableComment(c));
    const lit = litSpans();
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
              // Its words are gone: an empty range marks nothing (KF D120).
              cTo > cFrom &&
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
        // An equation is lit as a block (`litDecorations`), a table's cells one by one here.
        if (!isMath) {
          const isLit = lit.some(
            (span) => span.relPath === cellRel && span.to > cellFrom && span.from < cellTo,
          );
          cell.classList.toggle('palimtex-lit', isLit);
        }
      });
    const file = { relPath: currentRelPath, source: currentSource };
    drawCommentMarks(editorHost, file, openComments, nameOf, activeCommentId);
  };

  /**
   * Outline parts of the text for a moment, with boxes drawn over it: a class added to the
   * editor's own nodes would make ProseMirror redraw them (it watches their attributes).
   */
  const flashInText = (elements: readonly HTMLElement[]) =>
    flashRects(elements.flatMap((el) => [...el.getClientRects()]));

  const flashRects = (rects: readonly DOMRect[]) => {
    const pane = editorPane.getBoundingClientRect();
    const boxes = rects
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => {
        const box = document.createElement('div');
        box.className = 'palimtex-focus-box';
        box.style.left = `${r.left - pane.left + editorPane.scrollLeft - 2}px`;
        box.style.top = `${r.top - pane.top + editorPane.scrollTop - 2}px`;
        box.style.width = `${r.width + 4}px`;
        box.style.height = `${r.height + 4}px`;
        editorPane.appendChild(box);
        return box;
      });
    setTimeout(() => boxes.forEach((box) => box.remove()), 1500);
  };

  /** Outline a suggestion's marks in the text; false when it is not drawn (settled). */
  const focusRevisionInEditor = (revisionId: string): boolean => {
    const matches = [
      ...editorHost.querySelectorAll<HTMLElement>(`[data-revision-id="${CSS.escape(revisionId)}"]`),
    ];
    const first = matches[0];
    if (!first) return false;
    first.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flashInText(matches);
    return true;
  };

  /**
   * Bring a span of the source into view and outline it for a moment: a heading chosen in the
   * Contents, or where a resolved comment or a settled suggestion was (KF D10). The page is
   * moved itself: ProseMirror moves it only while the text has the focus (KF-D73).
   */
  const showSourceRange = (from: number, to: number, place: 'start' | 'center') => {
    if (currentProj.isEmptyPlaceholder) return;
    const mapped = resolveSourceRangeToPmRange(currentProj, from, to, view.state.doc);
    if (!mapped) return;
    const block = view.state.doc.resolve(mapped.from).before(1);
    const at = view.domAtPos(mapped.from).node;
    const element =
      place === 'center' && at !== view.dom
        ? at instanceof HTMLElement
          ? at
          : at.parentElement
        : view.nodeDOM(block);
    if (element instanceof HTMLElement) element.scrollIntoView({ block: place });
    if (place === 'start') {
      if (element instanceof HTMLElement) flashInText([element]);
      return;
    }
    if (mapped.to <= mapped.from) return;
    const start = view.domAtPos(mapped.from);
    const end = view.domAtPos(mapped.to);
    const span = document.createRange();
    try {
      span.setStart(start.node, start.offset);
      span.setEnd(end.node, end.offset);
    } catch {
      return;
    }
    flashRects([...span.getClientRects()]);
  };

  /** Close the box; what is typed in it stays as its selection's draft (KF D21). */
  const hidePopover = () => {
    keepDocBoxDraft();
    const hadSelection = currentSelection !== null;
    popover.style.display = 'none';
    docDiscardPrompt.close();
    if (docBoxAnchor || docDrafts.some((draft) => draft.open)) {
      docDrafts = markOpenDraft(docDrafts, null, sameSourceAnchor);
      docBoxAnchor = null;
      storeDocDrafts();
    }
    // A save still waiting goes on; this box is closed, so its answer only clears it.
    if (savingComment) setCommentSaving(null);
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
    // An open box closes first: its text stays as a draft at its place (KF D21).
    if (docBoxShown()) hidePopover();
    currentSelection = {
      relPath: targetRel,
      from: range.from,
      to: range.to,
      exactText: range.exactText,
      blockId: range.blockId,
    };
    currentWords = range.words ?? range.exactText;
    currentSuggested = false;
    if (viewReady) {
      view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
    }
    fillDocBox(currentSelection);
    if (range.previewLabel) {
      popPreview.textContent = range.previewLabel;
    } else {
      const filePrefix = targetRel !== currentRelPath ? `${targetRel.split('/').pop()} ` : '';
      popPreview.textContent = `${filePrefix}[${range.from}:${range.to}] ${range.exactText}`;
    }
    positionPopoverSmart(range.rect);
  };

  const updatePopoverFromSelection = (editorView: EditorView) => {
    let sel = editorView.state.selection;
    if (sel.empty || ime.composing || editorView.composing || !currentRelPath) {
      if (!keepsTypedBox()) hidePopover();
      return;
    }
    drawTyped();
    sel = editorView.state.selection;
    const resolved = resolveSelectionToSourceRange(
      currentProj,
      currentSource,
      currentRelPath,
      sel.from,
      sel.to,
      editorView.state.doc,
    );
    if (!resolved || resolved.to <= resolved.from) {
      if (!keepsTypedBox()) hidePopover();
      return;
    }
    const selectionChanged =
      !currentSelection ||
      currentSelection.from !== resolved.from ||
      currentSelection.to !== resolved.to;
    // Another selection: the open box's text stays as a draft at its place, and this box holds
    // its own selection's draft or nothing (KF D21).
    const opening = selectionChanged || !docBoxShown();
    if (opening && docBoxShown()) hidePopover();
    currentSelection = resolved;
    const { content } = sel.content();
    currentWords = copiedText(content, getCitationDisplayLabel) || resolved.exactText;
    currentSuggested = hasSuggestion(content);
    if (selectionChanged && savingComment) {
      // The box was saving another selection: its save goes on, and this box starts fresh.
      setCommentSaving(null);
      setDocBox('');
      popTodo.set(false);
    }
    if (opening) fillDocBox(resolved);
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
        getImageUri: resolveFigureImage,
        onImageActivate: (path, dom, getPos) => {
          const pos = getPos();
          if (pos === undefined) return;
          const range = resolveSelectionToSourceRange(
            currentProj,
            currentSource,
            currentRelPath,
            pos,
            pos + 1,
            view.state.doc,
          );
          if (!range) return;
          openSubSelectionPopover({
            from: range.from,
            to: range.to,
            exactText: range.exactText,
            blockId: range.blockId,
            rect: dom.getBoundingClientRect(),
            previewLabel: `Figure: ${path}`,
            words: `Figure: ${path}`,
          });
        },
      }),
      figure_block: (n) => {
        return createFigureCardNodeView(
          n,
          (rawPath) => currentImageUris[rawPath],
          (blockFrom, blockTo, spec) => {
            if (currentMode === 'reviewing') {
              vscode?.postMessage({
                type: 'figure.updateCard',
                relPath: currentRelPath,
                blockFrom,
                blockTo,
                spec,
              });
              return;
            }
            const op = makeUpdateFigureOp(currentSource, currentRelPath, blockFrom, blockTo, spec);
            if (op && currentMode === 'editing') applySourceEdit(op, true);
            else if (currentMode === 'suggesting') {
              // As the file has it again: what was suggested from here goes.
              const replacement = op?.replacement ?? currentSource.slice(blockFrom, blockTo);
              suggestBeside({ from: blockFrom, to: blockTo, replacement });
            }
          },
          (offset) => {
            vscode?.postMessage({ type: 'source.jumpToOffset', relPath: currentRelPath, offset });
          },
          {
            hasProjectedCaption: hasProjectedInlineCaption(String(n.attrs.rawLatex)),
            onHidePopover: hidePopover,
            onCommentFigure: (rect, { attrs }) =>
              openSubSelectionPopover({
                from: Number(attrs.sourceFrom),
                to: Number(attrs.sourceTo),
                exactText: String(attrs.rawLatex),
                blockId: String(attrs.blockId),
                rect,
                previewLabel: `Figure: ${String(attrs.imageRelPath ?? '') || 'figure'}`,
                words: `Figure: ${String(attrs.imageRelPath ?? '') || 'figure'}`,
              }),
            getProposedImageUri: (rawPath) => currentPendingImageUris[rawPath],
            shownAsSuggested,
            suggestedFor,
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
            onEditRawBlock: (from, to, newRaw, was) => {
              if (!currentRelPath) return;
              // Other words are there now: it is no change of those (KF D173).
              if (currentSource.slice(from, to) !== was) {
                const done = currentMode === 'editing' ? 'written' : 'suggested';
                say(
                  `The equation was changed or taken out of the paper while you typed in its box, so what you typed was not ${done}. You had written: ${newRaw}`,
                );
                return;
              }
              flushSuggestingNow();
              try {
                const kind = newRaw === '' ? 'delete' : from === to ? 'insert' : 'replace';
                const op = makeOp(currentSource, currentRelPath, from, to, newRaw, kind);
                if (currentMode === 'editing') {
                  // Only what was typed, so that others can change the rest of it meanwhile.
                  const typed = typedChange(op.expectedOriginal, newRaw).map((change) => {
                    const at = from + change.from;
                    const end = at + change.removed.length;
                    const kind = !change.removed
                      ? 'insert'
                      : !change.inserted
                        ? 'delete'
                        : 'replace';
                    return makeOp(currentSource, currentRelPath, at, end, change.inserted, kind);
                  });
                  const edit = () => typed.forEach((change) => applySourceEdit(change, true));
                  // The block is drawn anew: once what called this has finished with it.
                  if (isSendingLatex) edit();
                  else queueMicrotask(edit);
                } else if (currentMode === 'suggesting') suggestBeside(op);
              } catch (err) {
                showErrorBanner(err);
              }
            },
            goesOnHere: (next) => next === goesOnAs,
            unsentLatex,
            shownAsSuggested,
            suggestedFor,
            onShownAnew: () => refreshTableCommentHighlights(),
          },
        ),
    },
    handleDOMEvents: {
      blur: () => {
        // In the field of a command picked in the text, the person is still in their sentence.
        if (cmdController.getState().stage !== 'parameterizing') writeDollarSigns(true);
        return false;
      },
      compositionstart: () => {
        endCommand(true);
        composedIn ??= view.state;
        ime.start();
        const isAfterCard = isCardChosen(view.state);
        const room = roomForWord(view.state);
        if (room) view.dispatch(room);
        if (isAfterCard) keepInParagraph();
        return false;
      },
      compositionend: () => {
        ime.end();
        // Once the word is in the text: it is sent, and what the host said meanwhile is read.
        setTimeout(readComposed);
        return false;
      },
      // A key that is not a word's: the browser gave the word up without saying so. What there is of
      // it is read, or nothing typed after it would be sent (KF D148).
      keydown: (_view, event) => {
        if (!ime.composing || event.isComposing) return false;
        ime.end();
        readComposed();
        return false;
      },
    },
    dispatchTransaction(tr) {
      const composing = ime.composing || composedIn !== null;
      const effectiveTr =
        currentMode === 'suggesting' &&
        tr.docChanged &&
        !composing &&
        !tr.getMeta(trackChangesMetaKey)
          ? rewriteSuggestingTransaction(view.state, tr)
          : tr;

      const before = view.state;
      const nextState = before.apply(effectiveTr);
      view.updateState(nextState);

      if (effectiveTr.docChanged && !composing) {
        if (currentMode === 'editing') {
          // What came while a word was composed is read first: this is sent after it.
          const { $from } = before.selection;
          const isAtEnd = $from.parentOffset === $from.parent.content.size;
          if (heldWhileComposing.length === 0) sendTypedEdits(typedIn(effectiveTr), isAtEnd);
        } else if (currentMode === 'suggesting') {
          readable(() => suggested.edited(nextState.doc, { typing: isTyping(tr), at: Date.now() }));
          keepHeld();
          suggestSoon();
        }
      }

      if (before.selection.$head.start() !== nextState.selection.$head.start()) writeDollarSigns();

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
      opId: newOpHere(),
      relPath: currentRelPath,
      insertOffset,
      fileName: file.name || `figure-${Date.now()}.png`,
      dataBase64,
      caption: 'Dropped figure',
    });
  };

  // While a comment is being written a picture dropped anywhere is meant for it: one that lands
  // beside the box must not go into the paper.
  for (const type of ['dragover', 'drop'] as const) {
    window.addEventListener(type, (e: DragEvent) => {
      if (!docBoxShown() || !e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      if (type === 'drop') popPictures.give([...e.dataTransfer.files]);
    });
  }
  editorHost.addEventListener('dragover', (e: DragEvent) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault();
    }
  });
  editorHost.addEventListener('drop', (e: DragEvent) => {
    if (docBoxShown()) return;
    const file = [...(e.dataTransfer?.files ?? [])].find((f) => f.type.startsWith('image/'));
    if (file) {
      e.preventDefault();
      void handleImageFile(file);
    }
  });
  editorHost.addEventListener(
    'paste',
    (e: ClipboardEvent) => {
      if (!docBoxShown()) return;
      const files = e.clipboardData ? pastedFiles(e.clipboardData) : [];
      const file = files.find((f) => f.type.startsWith('image/'));
      if (file) {
        e.preventDefault();
        e.stopPropagation();
        popPictures.give([file]);
      }
    },
    true,
  );
  editorHost.addEventListener('paste', (e: ClipboardEvent) => {
    if (docBoxShown()) return;
    const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
    if (file) {
      e.preventDefault();
      void handleImageFile(file);
    }
  });

  /** The text the places of what is selected are in, for the host: this file's or a table's. */
  const baseOf = (relPath: string): { baseSha256?: string } => {
    if (relPath === currentRelPath) return { baseSha256: currentBaseSha256 };
    const shown = Object.values(currentInputContents).find((input) => input.relPath === relPath);
    return shown ? { baseSha256: sha256Pure(shown.text) } : {};
  };

  // Popover actions
  /**
   * The box goes out as it is now, once its pictures are with the host: until then it says so, and
   * the person can have another box open (KF D174). Its draft is marked with `sent` before it goes
   * (KF D21). `send` says whether it went; it is given where the words are by then.
   */
  const sendDocBox = (
    sent: SentBox,
    send: (anchor: SourceDraftAnchor, pictures: readonly CommentPicture[]) => boolean,
  ) => {
    const { requestId } = sent;
    const [body, todo] = [popCommentBox.value, popTodo.value()];
    const at = { anchor: selectionAnchor(currentSelection!) };
    const place = picturesHere(at)!;
    const mark = () => {
      const isMarked = docDrafts.some(({ saving }) => saving === requestId);
      const now = { body, ...(todo ? { todo } : {}), pictures: place.get() };
      if (isMarked) return;
      docDrafts = markSaving(docDrafts, at.anchor, sameSourceAnchor, requestId, now);
      storeDocDrafts();
    };
    const letGo = () => {
      settleDocDraftSave(requestId, false);
      if (savingComment?.requestId === requestId) setCommentSaving(null);
    };
    keepDocBoxDraft();
    sentDocSaves.set(requestId, sent);
    mark();
    setCommentSaving(sent);
    awaited.add(at);
    popPictures.whenReady(
      () => {
        awaited.delete(at);
        mark();
        if (!send(at.anchor, place.get())) letGo();
      },
      () => {
        awaited.delete(at);
        letGo();
      },
    );
  };
  const newRequest = (kind: string) =>
    `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  const saveDocBox = () => {
    if (!currentSelection || savingComment) return;
    const selection = currentSelection;
    const body = popCommentBox.value.trim();
    const todo = popTodo.value();
    const hasContent = hasDocBoxContent() || popPictures.isAdding || Boolean(todo?.type);
    if (popTodo.missingWords() || !hasContent) return;
    const requestId = newRequest('comment');
    // It stays, saying Saving…, until the host answers (`comment.saved`).
    sendDocBox({ requestId }, (anchor, pictures) => {
      // The picture that was on its way was another box's.
      if (!hasDraftContent({ body, pictures }) && !todo?.type) return false;
      const action = buildCommentAction({ ...selection, ...anchor }, body, todo, pictures);
      vscode?.postMessage({ ...action.message, ...baseOf(anchor.relPath), requestId });
      return true;
    });
  };
  popCommentBtn.addEventListener('click', saveDocBox);

  const askFromDocBox = () => {
    if (!currentSelection || savingComment) return;
    const requestId = newRequest('ask');
    const [words, isSuggested] = [currentWords, currentSuggested];
    const question = popCommentBox.value.trim();
    sendDocBox({ requestId, isAsk: true }, (anchor, pictures) => {
      vscode?.postMessage({
        type: 'agent.ask',
        relPath: anchor.relPath,
        from: anchor.from,
        ...baseOf(anchor.relPath),
        quote: anchor.exactText,
        words,
        ...(isSuggested ? { suggested: true } : {}),
        ...(question ? { question } : {}),
        ...(pictures.length > 0 ? { pictures } : {}),
      });
      const isHere = savingComment?.requestId === requestId;
      // What was typed goes along into the message: it is no comment's draft any more.
      settleDocDraftSave(requestId, true);
      if (!isHere) return true;
      setCommentSaving(null);
      discardDocBox();
      // Drawn again without its mark, the text would keep more than the words asked about selected.
      window.getSelection()?.removeAllRanges();
      return true;
    });
  };
  popAskBtn.addEventListener('click', askFromDocBox);

  /** Where the last right-click landed, for Add To-do at a spot with no selection. */
  let lastContextPoint: { left: number; top: number } | null = null;
  editorHost.addEventListener('contextmenu', (e: MouseEvent) => {
    lastContextPoint = { left: e.clientX, top: e.clientY };
  });

  /** Select the word at a place (Add To-do on a spot rather than a selection). */
  const selectWordAt = (pos: number): boolean => {
    const $pos = view.state.doc.resolve(pos);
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
    const spot = lastContextPoint && view.posAtCoords(lastContextPoint);
    if (!hasSelection && !(spot && selectWordAt(spot.pos))) return;
    popTodo.set(true, todoType);
    if (todoType !== 'custom') requestAnimationFrame(() => popCommentBox.focus());
  };

  wireDictateButton(popDictateBtn, popCommentBox);

  popCloseBtn.addEventListener('click', cancelDocBox);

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
        // A box with typed words stays open (KF D21); another selection parks it as a draft.
        if (!keepsTypedBox()) hidePopover();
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

  // A highlight or suggestion clicked in the text: its card is shown in the review sidebar
  // (opened if closed, the focus staying here), as a PDF View pin does (KF D5, D6).
  editorHost.addEventListener('click', (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest('.palimtex-comment-handle')) return;
    const hl = target.closest<HTMLElement>(
      '.palimtex-comment-highlight, .palimtex-part-commented:not(.palimtex-words-marked)',
    );
    const clickedId = hl?.dataset.commentId ?? null;
    if (clickedId !== activeCommentId) {
      activeCommentId = clickedId;
      view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
      refreshTableCommentHighlights();
    }
    if (clickedId) {
      vscode?.postMessage({ type: 'sidebar.revealCard', kind: 'comment', id: clickedId });
      return;
    }
    const revisionId = target.closest<HTMLElement>('[data-revision-id]')?.dataset.revisionId;
    if (revisionId && !revisionId.startsWith('DRAFT-')) {
      vscode?.postMessage({ type: 'sidebar.revealCard', kind: 'revision', id: revisionId });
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
      opId: newOpHere(),
      relPath: currentRelPath,
      insertOffset: range ? range.to : currentSource.length,
      existingRelPath: imagePath,
      caption: wordsAsLatex(figCaptionInput.value.trim()) || 'Figure caption',
      ...(figLabelInput.value.trim() ? { label: figLabelInput.value.trim() } : {}),
      width: figWidthInput.value.trim() || '\\linewidth',
      placement: figPlaceInput.value.trim() || 't',
    });
    figureDialog.style.display = 'none';
  });

  // Toolbar handlers
  modeSelect.addEventListener('change', () => chooseMode(modeSelect.value as EditorMode));

  viewModeBtn.addEventListener('click', () => {
    currentViewMode = currentViewMode === 'redline' ? 'clean_proposed' : 'redline';
    viewModeBtn.textContent =
      currentViewMode === 'redline' ? 'View: Redline' : 'View: Clean Proposed';
    syncViewModeClass();
    suggestingController?.setViewMode(currentViewMode);
    vscode?.postMessage({ type: 'viewMode.changed', viewMode: currentViewMode });
    view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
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

  const isTextInputFocused = (): boolean => {
    const active = document.activeElement;
    return active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  };

  const isEditorCommandKey = (e: KeyboardEvent): boolean => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return false;
    const key = e.key.toLowerCase();
    return key === 'z' || (!e.shiftKey && ['b', 'i', 'u', 'y'].includes(key));
  };

  // The view is in front and the cursor is in no text (a section was just chosen in the
  // Contents, or a button pressed): these keys are for the paper's (KF D133).
  const textKeys = keydownHandler({ ...historyKeys, 'Mod-a': selectAll });
  document.addEventListener('keydown', (ev) => {
    const at = ev.target instanceof HTMLElement ? ev.target : null;
    const inText = at?.isContentEditable || at?.closest('input, textarea');
    if (!ev.defaultPrevented && !inText && textKeys(view, ev)) {
      ev.preventDefault();
      view.focus();
    }
    // Done here: VS Code hears the keys that reach the window and would send its own command
    // for this one as well, which would take back a second change.
    if (ev.defaultPrevented && isEditorCommandKey(ev)) ev.stopPropagation();
  });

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
      case 'redo':
        changeBack(cmd);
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

  /**
   * Drawing the text anew would cut a word being composed in two: read when it is done, and the
   * page has read the word itself (`readComposed`).
   */
  const heldWhileComposing: HostToWebviewMessage[] = [];
  window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
    const isHeld = ime.composing || composedIn !== null || heldWhileComposing.length > 0;
    if (isHeld) heldWhileComposing.push(event.data);
    else receive(event.data);
  });

  const receive = (msg: HostToWebviewMessage) => {
    try {
      if (!msg || pictureDesk.answered(msg)) return;
      if (msg.type === 'document.load') {
        const sameFile = msg.relPath === currentRelPath;
        // A text from before the last edit sent from here: the one after it is on its way.
        if (sameFile && (msg.editId ?? 0) < lastEditId) return;
        const theirs = sameFile ? textChanges(sentText ?? currentSource, msg.text) : [];
        // LaTeX typed in an equation's box is sent as it was typed: the text with both comes back.
        if (theirs.length > 0 && currentMode === 'editing' && sendLatexTyped()) return;
        // Proposal C (KF-D192): keep unsent typing in untouched paragraphs, drop colliding
        // typing in changed paragraphs with a calm banner, and stop ⌘Z at outside changes; the
        // person's own doing beside this view is none (KF-D195).
        const isOwn = msg.changesByOthers !== undefined && msg.changesByOthers === changesByOthers;
        changesByOthers = msg.changesByOthers;
        const typed = sameFile && currentMode === 'editing' ? unsentChanges() : [];
        const resolved = sameFile
          ? resolveEditingOutsideChange({
              currentSource,
              sentText,
              nextSource: msg.text,
              typed,
              editHistory,
              textOfOthers,
              isOwn,
            })
          : {
              theirs,
              keptTyped: [],
              hasCollision: false,
              droppedWords: null,
              nextEditHistory: new EditHistory(),
              nextTextOfOthers: msg.text,
            };
        const typedAfter = resolved.keptTyped;
        editHistory = resolved.nextEditHistory;
        textOfOthers = resolved.nextTextOfOthers;
        if (!sameFile) {
          hasConflictNote = false;
          conflictBanner.style.display = 'none';
        }
        sentText = null;
        if (resolved.hasCollision) {
          editedHere = null;
          say(collisionBannerMessage('editing', resolved.droppedWords ?? ''));
        }
        const wordsBefore = currentSelection?.exactText;
        if (sameFile) setSource(msg.text);
        // The box stays as it is while its words do, wherever the person is by now: a look brings
        // the text again, and so does a save (KF D130, D135).
        const isOpen = sameFile && docBoxShown() && !savingComment;
        const stillOn =
          isOpen && currentSelection?.exactText === wordsBefore ? currentSelection : null;
        const openBefore =
          !stillOn && keepsTypedBox() && currentSelection
            ? selectionAnchor(currentSelection)
            : null;
        const wasSuggesting = currentMode === 'suggesting';
        if (!sameFile) {
          keepHeld();
          sayNotStored(null);
        }
        currentRelPath = msg.relPath;
        currentSource = msg.text;
        currentBaseSha256 = msg.baseSha256;
        setReadOnly(msg.readOnly ?? null);
        if (readOnly !== null) modeToCome = null;
        currentMode = readOnly === null ? msg.mode : 'reviewing';
        currentViewMode = msg.viewMode;
        currentComments = msg.comments;
        currentShown = msg.shown;
        currentRevisions = syncTracker.overlay(msg.revisions);
        currentCorrections = msg.corrections ?? {};
        setMe(msg.me);
        setImageMaps(msg.imageUris ?? {}, msg.pendingImageUris ?? {});
        currentInputContents = msg.inputContents ?? {};
        if (msg.latexIndex) {
          currentLatexIndex = msg.latexIndex;
        }
        cmdController.updateContext({ mode: currentMode, packages: currentLatexIndex.packages });
        // The person's own words coming back leave a command half typed in its menu.
        const goOnWithCommand = !sameFile || theirs.length > 0 ? pauseCommand() : undefined;
        if (msg.renderOutputDir) {
          outputDirBtn.title = `Rendered PDF output folder: ${msg.renderOutputDir} (click to change)`;
        }

        modeSelect.value = readOnly === null ? (modeToCome ?? msg.mode) : currentMode;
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

        if (!sameFile) syncTracker.documentReloaded();
        initSuggestingController();
        let collidedInSuggesting = false;
        if (currentMode === 'suggesting' && wasSuggesting && sameFile) {
          collidedInSuggesting = readSuggested();
          keepHeld();
          view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        } else rebuildEditorView(sameFile ? undefined : 0);
        if (typedAfter.length > 0) {
          makeEdit(typedAfter, true);
          drawSentText(typedAfter);
        }
        if (
          sameFile &&
          currentMode !== 'reviewing' &&
          !resolved.hasCollision &&
          !collidedInSuggesting
        )
          goOnWithCommand?.();
        if (stillOn && stillOn.from < stillOn.to) {
          const place = `[${stillOn.from}:${stillOn.to}]`;
          popPreview.textContent = popPreview.textContent.replace(/\[\d+:\d+\]/, place);
        } else hidePopover();
        placeDocDrafts(openBefore, sameFile);
      } else if (msg.type === 'drafts.load') {
        // Drafts sent with saves the host has recorded go, also those this view kept in its
        // state from before a reload (KF D21).
        docDrafts = forgetSaved(
          mergeDrafts(docDrafts, parseDrafts(msg.drafts, parseSourceAnchor), sameSourceAnchor),
          msg.saved,
        );
        storeDocDrafts();
        const isKeptHere = ({ relPath }: HeldText) =>
          heldTexts.some((here) => here.relPath === relPath);
        const addedHeld = parseHeldTexts(msg.held).filter((held) => !isKeptHere(held));
        heldTexts.push(...addedHeld);
        if (
          currentMode === 'suggesting' &&
          currentRelPath &&
          addedHeld.some(({ relPath }) => relPath === currentRelPath) &&
          !suggested.heldIn(view.state.doc)
        ) {
          rebuildEditorView(0);
        }
        if (!docBoxShown()) {
          reopenDraft ??= docDrafts.find((draft) => draft.open)?.anchor ?? null;
          if (currentRelPath) placeDocDrafts(null);
        }
      } else if (msg.type === 'state.update') {
        currentComments = msg.comments;
        currentShown = msg.shown;
        // A state older than a sync reply already in keeps that reply's suggestions (D9).
        currentRevisions = syncTracker.overlay(msg.revisions);
        currentCorrections = msg.corrections ?? {};
        setMe(msg.me);
        setImageMaps(msg.imageUris, msg.pendingImageUris);
        if (msg.latexIndex) {
          currentLatexIndex = msg.latexIndex;
          cmdController.updateContext({ packages: currentLatexIndex.packages });
          parameterPicker.updateIndex(currentLatexIndex);
        }
        // While a sync waits for its reply, what is typed is as it was: the reply settles it.
        if (currentMode === 'suggesting' && !syncTracker.busy) readSuggested();

        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshTableCommentHighlights();
      } else if (msg.type === 'suggest.synced') {
        // The host stored the sync in flight: only now may the next one be planned (D9).
        if (!syncTracker.acknowledge(msg)) return;
        currentRevisions = syncTracker.overlay(currentRevisions);
        if (currentMode === 'suggesting') {
          readSuggested(msg);
          const isWanted = syncTracker.takeResync() || (modeToCome && suggestFlushTimer);
          if (msg.refused?.length) {
            keepHeld();
            refusals += 1;
            // The text it was made on is changing: sent again with the one that comes.
            if (msg.isFailed) sayNotStored(NOT_WRITTEN);
            else if (msg.why) sayNotStored(msg.why);
            else if (refusals > 3) sayNotStored(NOT_SAVED);
            if (!suggestFlushTimer) suggestSoon(notStored ? 5000 : 1000);
          } else if (isWanted) flushSuggestingNow();
          else if (!suggestFlushTimer) allStored();
          else keepHeld();
        } else {
          syncTracker.takeResync();
          draftBadge.style.display = 'none';
        }
        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
        refreshTableCommentHighlights();
      } else if (msg.type === 'latex.index') {
        currentLatexIndex = msg.index;
        cmdController.updateContext({ packages: msg.index.packages });
        parameterPicker.updateIndex(msg.index);
      } else if (msg.type === 'mode.set') {
        if (readOnly !== null) return;
        chooseMode(msg.mode);
      } else if (msg.type === 'viewMode.set') {
        currentViewMode = msg.viewMode;
        viewModeBtn.textContent =
          currentViewMode === 'redline' ? 'View: Redline' : 'View: Clean Proposed';
        syncViewModeClass();
        view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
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
        say(msg.message);
      } else if (msg.type === 'pdf.rendered') {
        renderPdfBtn.disabled = false;
        renderPdfBtn.textContent = 'Render PDF';
        if (msg.outputDir) {
          outputDirBtn.title = `Rendered PDF output folder: ${msg.outputDir} (click to change)`;
        }
        if (!msg.ok) {
          say(msg.message);
        }
      } else if (msg.type === 'pdf.outputDir') {
        outputDirBtn.title = `Rendered PDF output folder: ${msg.outputDir} (click to change)`;
      } else if (msg.type === 'editor.command') {
        runEditorCommand(msg.command, true);
      } else if (msg.type === 'comment.saved') {
        settleDocDraftSave(msg.requestId, !msg.error);
        // The host recorded the box's comment (or could not): the box closes, or can save again.
        if (savingComment && savingComment.requestId === msg.requestId) {
          setCommentSaving(null);
          if (!msg.error) {
            setDocBox('');
            hidePopover();
          }
        }
      } else if (msg.type === 'todo.compose') {
        composeTodo(msg.todoType);
      } else if (msg.type === 'review.lit') {
        light(msg.places);
      } else if (msg.type === 'reveal.range') {
        if (msg.relPath !== currentRelPath) return;
        if (msg.commentId) {
          activeCommentId = msg.commentId;
          view.dispatch(view.state.tr.setMeta(suggestionPluginKey, true));
          refreshTableCommentHighlights();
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
            const { doc } = view.state;
            const at = Math.max(0, Math.min(mapped.from, doc.content.size));
            view.dispatch(view.state.tr.setSelection(TextSelection.near(doc.resolve(at))));
          }
        }
        let drawn = false;
        if (msg.commentId) {
          const marks = `[data-comment-id="${CSS.escape(msg.commentId)}"]`;
          const match =
            [...editorHost.querySelectorAll<HTMLElement>(`${marks}.palimtex-comment-highlight`)]
              .filter((mark) => mark.checkVisibility())
              .at(0) ?? editorHost.querySelector<HTMLElement>(marks);
          if (match) {
            match.scrollIntoView({ behavior: 'smooth', block: 'center' });
            flashInText([match]);
            drawn = true;
          }
        }
        // A suggestion card clicked in the sidebar: outline its marks in the text.
        if (msg.revisionId) drawn = focusRevisionInEditor(msg.revisionId) || drawn;
        // A heading of the Contents, or a resolved or settled item (not drawn, KF D10): brought
        // into view and outlined for a moment.
        if (!drawn && msg.from !== undefined) {
          showSourceRange(
            msg.from,
            Math.max(msg.to ?? msg.from, msg.from + 1),
            msg.commentId || msg.revisionId ? 'center' : 'start',
          );
        }
      }
    } catch (err) {
      showErrorBanner(err);
    }
  };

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
