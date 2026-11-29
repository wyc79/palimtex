import 'katex/dist/katex.min.css';
import './styles.css';
import katex from 'katex';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, Plugin, PluginKey, TextSelection } from 'prosemirror-state';
import { DecorationSet, EditorView, type NodeView } from 'prosemirror-view';
import type { BatchConflict, Comment, Revision, RevisionBatch } from '@palimtex/core';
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
  buildDeterministicReplaceAction,
  buildRevisionCards,
  resolveSelectionToSourceRange,
  resolveSourceRangeToPmRange,
} from './popover.js';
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
import { buildSuggestionDecorations } from './structural-decorations.js';
import { SuggestingController } from './suggesting.js';

interface VsCodeWebviewApi {
  postMessage(message: WebviewToHostMessage): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

const suggestionPluginKey = new PluginKey<DecorationSet>('palimtex-suggestions');

function renderKatexInline(latex: string, displayMode: boolean): string {
  const cleaned = latex.replace(/^\$+|\$+$/g, '').replace(/^\\\(|\\\)$/g, '');
  try {
    return katex.renderToString(cleaned, {
      displayMode,
      throwOnError: false,
    });
  } catch {
    return latex;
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
    dom.innerHTML = renderKatexInline(raw, false);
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

function createRawBlockNodeView(
  node: PMNode,
  onJumpToSource: (offset: number) => void,
  onOpenInclude: (targetRelPath: string) => void,
  onSubSelection: (range: {
    from: number;
    to: number;
    exactText: string;
    blockId: string;
    rect: DOMRect;
  }) => void,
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

  // 5. Remaining raw/math/table/command blocks
  dom.className = 'palimtex-raw-block';
  const header = document.createElement('div');
  header.className = 'palimtex-raw-header';
  const badge = document.createElement('span');
  badge.textContent = envName || (latexCmd ? `\\${latexCmd}` : 'LaTeX Block');
  const jumpBtn = document.createElement('button');
  jumpBtn.type = 'button';
  jumpBtn.textContent = 'Edit in Source';
  jumpBtn.addEventListener('click', () => {
    onJumpToSource(sourceFrom);
  });
  header.append(badge, jumpBtn);
  dom.appendChild(header);

  const body = document.createElement('div');
  if (node.attrs.previewKind === 'math') {
    body.innerHTML = renderKatexInline(rawLatex, true);
  } else {
    const pre = document.createElement('pre');
    pre.textContent = rawLatex;
    wireSelectablePre(pre, node, onSubSelection);
    body.appendChild(pre);
  }
  dom.appendChild(body);

  return {
    dom,
    stopEvent: () => true,
  };
}

function createFigureCardNodeView(
  node: PMNode,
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

  const header = document.createElement('div');
  header.className = 'palimtex-raw-header';
  const title = document.createElement('strong');
  title.textContent = `Figure Card (${String(node.attrs.imageRelPath || 'unassigned')})`;
  const jumpBtn = document.createElement('button');
  jumpBtn.type = 'button';
  jumpBtn.textContent = 'Edit in Source';
  jumpBtn.addEventListener('click', () => {
    onJumpToSource(Math.max(0, Number(node.attrs.sourceFrom ?? 0)));
  });
  header.append(title, jumpBtn);

  const grid = document.createElement('div');
  grid.className = 'palimtex-figure-grid';

  const mkRow = (labelText: string, value: string) => {
    const lbl = document.createElement('label');
    lbl.textContent = labelText;
    const inp = document.createElement('input');
    inp.value = value;
    grid.append(lbl, inp);
    return inp;
  };

  const imgInput = mkRow('Image path', String(node.attrs.imageRelPath ?? ''));
  const widthInput = mkRow('Width', String(node.attrs.width ?? '\\linewidth'));
  const placeInput = mkRow('Placement', String(node.attrs.placement ?? 't'));
  const captionInput = mkRow('Caption', String(node.attrs.caption ?? ''));
  const labelInput = mkRow('Label', String(node.attrs.label ?? ''));

  const actions = document.createElement('div');
  actions.className = 'palimtex-figure-actions';
  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.textContent = 'Apply Figure';
  applyBtn.addEventListener('click', () => {
    onUpdateFigure(Number(node.attrs.sourceFrom ?? 0), Number(node.attrs.sourceTo ?? 0), {
      imageRelPath: imgInput.value.trim(),
      width: widthInput.value.trim() || '\\linewidth',
      placement: placeInput.value.trim() || 't',
      caption: captionInput.value.trim(),
      ...(labelInput.value.trim() ? { label: labelInput.value.trim() } : {}),
    });
  });
  actions.appendChild(applyBtn);

  dom.append(header, grid, actions);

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
  const popReplaceInput = document.createElement('input');
  popReplaceInput.placeholder = 'Deterministic replacement text...';
  const popReplaceBtn = document.createElement('button');
  popReplaceBtn.type = 'button';
  popReplaceBtn.textContent = 'Apply Replace';
  const popCloseBtn = document.createElement('button');
  popCloseBtn.type = 'button';
  popCloseBtn.textContent = 'Close';
  const popBtnRow = document.createElement('div');
  popBtnRow.style.display = 'flex';
  popBtnRow.style.gap = '6px';
  popBtnRow.append(popCommentBtn, popReplaceBtn, popCloseBtn);
  popover.append(popPreview, popCommentBox, popReplaceInput, popBtnRow);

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
  let currentSelection: ResolvedSelectionRange | null = null;
  let suggestingController: SuggestingController | null = null;
  let suggestFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const ime = createImeCompositionGuard();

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
        c.status !== 'superseded'
      );
    });
    const cmtHeader = document.createElement('div');
    cmtHeader.className = 'palimtex-rail-title';
    cmtHeader.textContent = `Open Comments (${fileComments.length})`;
    cardsRail.appendChild(cmtHeader);

    for (const cmt of fileComments) {
      const el = document.createElement('div');
      el.className = 'palimtex-card';
      const head = document.createElement('div');
      head.className = 'palimtex-card-head';
      head.innerHTML = `<strong>${cmt.commentId}</strong><span class="palimtex-pill">${cmt.status}</span>`;
      const body = document.createElement('div');
      body.textContent = cmt.body;
      el.append(head, body);
      cardsRail.appendChild(el);
    }
  };

  const hidePopover = () => {
    popover.style.display = 'none';
    currentSelection = null;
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
    currentSelection = resolved;
    popPreview.textContent = `[${resolved.from}:${resolved.to}] ${resolved.exactText}`;
    popReplaceInput.disabled = currentMode === 'reviewing';
    popReplaceBtn.disabled = currentMode === 'reviewing';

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
          (range) => {
            if (!currentRelPath) return;
            currentSelection = {
              relPath: currentRelPath,
              from: range.from,
              to: range.to,
              exactText: range.exactText,
              blockId: range.blockId,
            };
            popPreview.textContent = `[${range.from}:${range.to}] ${range.exactText}`;
            popReplaceInput.disabled = currentMode === 'reviewing';
            popReplaceBtn.disabled = currentMode === 'reviewing';
            popover.style.left = `${Math.max(12, Math.min(window.innerWidth - 330, range.rect.left))}px`;
            popover.style.top = `${Math.max(48, Math.min(window.innerHeight - 220, range.rect.bottom + 8))}px`;
            popover.style.display = 'flex';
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

  popReplaceBtn.addEventListener('click', () => {
    if (!currentSelection) return;
    const action = buildDeterministicReplaceAction(
      currentSource,
      currentSelection,
      popReplaceInput.value,
      currentMode,
    );
    if (action.message) {
      vscode?.postMessage(action.message);
    }
    popReplaceInput.value = '';
    hidePopover();
  });

  popCloseBtn.addEventListener('click', hidePopover);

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
    flushSuggestingNow();
    vscode?.postMessage({ type: 'outline.openFile', relPath: fileSelect.value });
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

  const showErrorBanner = (err: unknown) => {
    const msgText = err instanceof Error ? err.message : String(err);
    conflictBannerMsg.textContent = `PalimTeX Webview Error: ${msgText}`;
    conflictBanner.style.display = 'flex';
  };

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
