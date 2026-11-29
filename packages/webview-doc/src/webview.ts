import katex from 'katex';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { EditorView, type NodeView } from 'prosemirror-view';
import {
  createImeCompositionGuard,
  createNativeEditingPlugins,
  redo,
  toggleBoldCommand,
  toggleItalicCommand,
  undo,
} from './editing.js';
import {
  type ProjectionResult,
  diffProjectedBlocksToSourceOps,
  projectLatexToDoc,
} from './projection.js';
import type { EditorMode, HostToWebviewMessage, WebviewToHostMessage } from './protocol.js';
import { palimtexSchema } from './schema.js';

interface VsCodeWebviewApi {
  postMessage(message: WebviewToHostMessage): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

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
  if (node.type.name === 'inline_math') {
    dom.innerHTML = renderKatexInline(String(node.attrs.raw ?? ''), false);
  } else {
    dom.textContent = label ?? String(node.attrs.raw ?? '');
  }
  return {
    dom,
    stopEvent: () => true,
  };
}

function createRawBlockNodeView(node: PMNode, onJumpToSource: (offset: number) => void): NodeView {
  const dom = document.createElement('div');
  dom.className = 'palimtex-raw-block';
  dom.contentEditable = 'false';

  const header = document.createElement('div');
  header.className = 'palimtex-raw-header';
  const badge = document.createElement('span');
  badge.textContent = String(node.attrs.envName ?? 'LaTeX');
  const jumpBtn = document.createElement('button');
  jumpBtn.type = 'button';
  jumpBtn.textContent = 'Edit in Source';
  jumpBtn.addEventListener('click', () => {
    onJumpToSource(Math.max(0, Number(node.attrs.sourceFrom ?? 0)));
  });
  header.append(badge, jumpBtn);
  dom.appendChild(header);

  const body = document.createElement('div');
  if (node.attrs.previewKind === 'math') {
    body.innerHTML = renderKatexInline(String(node.attrs.rawLatex ?? ''), true);
  } else {
    const pre = document.createElement('pre');
    pre.textContent = String(node.attrs.rawLatex ?? '');
    body.appendChild(pre);
  }
  dom.appendChild(body);

  return {
    dom,
    stopEvent: () => true,
  };
}

export function mountDocumentWebview(container: HTMLElement): void {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  container.innerHTML = '';

  const toolbar = document.createElement('div');
  toolbar.className = 'palimtex-toolbar';
  const fileSelect = document.createElement('select');
  const modeSelect = document.createElement('select');
  for (const m of ['suggesting', 'editing', 'reviewing'] as const) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m[0]!.toUpperCase() + m.slice(1);
    modeSelect.appendChild(opt);
  }
  const boldBtn = document.createElement('button');
  boldBtn.type = 'button';
  boldBtn.textContent = 'B';
  const italicBtn = document.createElement('button');
  italicBtn.type = 'button';
  italicBtn.textContent = 'I';
  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.textContent = 'Undo';
  const redoBtn = document.createElement('button');
  redoBtn.type = 'button';
  redoBtn.textContent = 'Redo';

  toolbar.append(fileSelect, modeSelect, boldBtn, italicBtn, undoBtn, redoBtn);

  const editorHost = document.createElement('div');
  editorHost.className = 'palimtex-editor';
  container.append(toolbar, editorHost);

  let currentRelPath = '';
  let currentSource = '';
  let currentMode: EditorMode = 'suggesting';
  let currentProj: ProjectionResult = projectLatexToDoc('');
  const ime = createImeCompositionGuard();

  const view = new EditorView(editorHost, {
    state: EditorState.create({
      schema: palimtexSchema,
      doc: currentProj.doc,
      plugins: createNativeEditingPlugins({ getMode: () => currentMode }),
    }),
    nodeViews: {
      inline_math: (n) => createInlineAtomNodeView(n, 'palimtex-chip-math'),
      citation_chip: (n) => createInlineAtomNodeView(n, 'palimtex-chip-cite'),
      ref_chip: (n) => createInlineAtomNodeView(n, 'palimtex-chip-ref'),
      label_chip: (n) => createInlineAtomNodeView(n, 'palimtex-chip-label'),
      protected_macro: (n) => createInlineAtomNodeView(n, 'palimtex-chip-macro'),
      escape_char: (n) => createInlineAtomNodeView(n, 'palimtex-chip-escape'),
      raw_latex_block: (n) =>
        createRawBlockNodeView(n, (offset) => {
          vscode?.postMessage({ type: 'source.jumpToOffset', relPath: currentRelPath, offset });
        }),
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
      if (currentMode === 'editing' && tr.docChanged && !ime.composing && !view.composing) {
        const ops = diffProjectedBlocksToSourceOps(
          currentSource,
          currentRelPath,
          currentProj,
          nextState.doc,
        );
        if (ops.length > 0) {
          vscode?.postMessage({ type: 'edit.applyOps', ops });
        }
      }
    },
  });

  modeSelect.addEventListener('change', () => {
    currentMode = modeSelect.value as EditorMode;
  });

  fileSelect.addEventListener('change', () => {
    vscode?.postMessage({ type: 'outline.openFile', relPath: fileSelect.value });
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
    const msg = event.data;
    if (!msg) return;
    if (msg.type === 'document.load') {
      currentRelPath = msg.relPath;
      currentSource = msg.text;
      currentMode = msg.mode;
      modeSelect.value = msg.mode;
      currentProj = projectLatexToDoc(msg.text);

      fileSelect.innerHTML = '';
      for (const file of msg.outline) {
        const opt = document.createElement('option');
        opt.value = file.relPath;
        opt.textContent = file.relPath;
        opt.selected = file.relPath === msg.relPath;
        fileSelect.appendChild(opt);
      }

      view.updateState(
        EditorState.create({
          schema: palimtexSchema,
          doc: currentProj.doc,
          plugins: createNativeEditingPlugins({ getMode: () => currentMode }),
        }),
      );
    } else if (msg.type === 'mode.set') {
      currentMode = msg.mode;
      modeSelect.value = msg.mode;
    }
  });

  vscode?.postMessage({ type: 'ready' });
}

if (typeof document !== 'undefined') {
  const mountPoint = document.getElementById('app') ?? document.body;
  if (mountPoint) {
    mountDocumentWebview(mountPoint);
  }
}
