import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, type Plugin, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { applyOps } from '@palimtex/core/browser';
import { createClipboardPlugin, pasteLatex } from './copied-text.js';
import { createNativeEditingPlugins } from './editing.js';
import { type InlineAtomNodeViewOptions, createInlineAtomNodeViews } from './inline-views.js';
import {
  type ProjectionResult,
  diffProjectedBlocksToSourceOps,
  inlineTokensToPMNodes,
  projectLatexToDoc,
} from './projection.js';
import { palimtexSchema } from './schema.js';

const RICH_SNIPPET_NODE_TYPES = new Set([
  'paragraph',
  'heading',
  'bullet_list',
  'ordered_list',
  'caption_block',
]);

export interface MinimalSnippetDiff {
  from: number;
  to: number;
  expectedOriginal: string;
  replacement: string;
}

export interface DocSnippetEditorOptions {
  onChange: (nextLatex: string, changed: boolean) => void;
  onSubmit?: () => void;
  extraPlugins?: Plugin[];
  getCitationLabel?: InlineAtomNodeViewOptions['getCitationLabel'];
  onAtomActivate?: InlineAtomNodeViewOptions['onAtomActivate'];
}

export interface DocSnippetEditor {
  load(rawLatex: string, relPath: string): { mode: 'doc' | 'raw'; canUseDoc: boolean };
  clear(): void;
  toggleMode(): { mode: 'doc' | 'raw'; canUseDoc: boolean };
  getValue(): { latex: string; changed: boolean };
  getMode(): 'doc' | 'raw';
  getView(): EditorView | null;
  replaceSpanWithLatex(pmFrom: number, pmTo: number, latex: string): boolean;
  focus(): void;
  destroy(): void;
}

/**
 * Returns `true` when every projected top-level node in a LaTeX snippet can be
 * edited directly as rich Doc View content without losing structural fidelity.
 */
export function canEditSnippetAsRichDoc(proj: ProjectionResult): boolean {
  if (proj.isEmptyPlaceholder || proj.doc.childCount === 0) {
    return false;
  }
  let allRich = true;
  proj.doc.forEach((child) => {
    if (!RICH_SNIPPET_NODE_TYPES.has(child.type.name)) {
      allRich = false;
    }
  });
  return allRich;
}

/**
 * Reconstructs updated LaTeX from an edited ProseMirror snippet `nextDoc` using
 * minimal block diff ops against `initialProj`, preserving untouched line breaks
 * and inline LaTeX atoms.
 */
export function computeSnippetLatexFromDoc(
  baseRawLatex: string,
  relPath: string,
  initialProj: ProjectionResult,
  nextDoc: PMNode,
): { nextLatex: string; changedFromBase: boolean } {
  const ops = diffProjectedBlocksToSourceOps(baseRawLatex, relPath, initialProj, nextDoc);
  if (ops.length === 0) {
    return { nextLatex: baseRawLatex, changedFromBase: false };
  }
  return {
    nextLatex: applyOps(baseRawLatex, ops),
    changedFromBase: true,
  };
}

/**
 * Computes the minimal single-span byte diff between `originalLatex` and `nextLatex`
 * anchored at `baseOffset`. Returns `null` when both strings are identical.
 */
export function computeMinimalSnippetDiff(
  baseOffset: number,
  originalLatex: string,
  nextLatex: string,
): MinimalSnippetDiff | null {
  if (originalLatex === nextLatex) {
    return null;
  }
  const minLen = Math.min(originalLatex.length, nextLatex.length);
  let p = 0;
  while (p < minLen && originalLatex[p] === nextLatex[p]) {
    p += 1;
  }
  let s = 0;
  while (
    s < minLen - p &&
    originalLatex[originalLatex.length - 1 - s] === nextLatex[nextLatex.length - 1 - s]
  ) {
    s += 1;
  }
  return {
    from: baseOffset + p,
    to: baseOffset + originalLatex.length - s,
    expectedOriginal: originalLatex.slice(p, originalLatex.length - s),
    replacement: nextLatex.slice(p, nextLatex.length - s),
  };
}

/**
 * Mounts a single-region Doc View (ProseMirror + KaTeX/cite/macro atoms) snippet
 * editor inside `container`, falling back or toggling to a raw LaTeX textarea
 * when needed.
 */
export function createDocSnippetEditor(
  container: HTMLElement,
  opts: DocSnippetEditorOptions,
): DocSnippetEditor {
  container.classList.add('ptx-doc-snippet-editor');

  let originalLatex = '';
  let currentLatex = '';
  let relPath = '';
  let mode: 'doc' | 'raw' = 'raw';
  let view: EditorView | null = null;
  let textarea: HTMLTextAreaElement | null = null;

  const unmountActiveEditor = () => {
    if (view) {
      view.destroy();
      view = null;
    }
    textarea = null;
    container.innerHTML = '';
  };

  const mountDoc = (proj: ProjectionResult) => {
    unmountActiveEditor();
    mode = 'doc';
    const baseProj = proj;
    const baseLatex = currentLatex;
    view = new EditorView(container, {
      state: EditorState.create({
        schema: palimtexSchema,
        doc: baseProj.doc,
        plugins: [
          ...(opts.extraPlugins ?? []),
          createClipboardPlugin(opts.getCitationLabel ?? ((_keys, raw) => raw)),
          ...createNativeEditingPlugins(),
        ],
      }),
      nodeViews: createInlineAtomNodeViews({
        getCitationLabel: opts.getCitationLabel,
        onAtomActivate: opts.onAtomActivate,
      }),
      handleKeyDown: (_editorView, event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          opts.onSubmit?.();
          return true;
        }
        return false;
      },
      dispatchTransaction(tr) {
        if (!view) return;
        const nextState = view.state.apply(tr);
        view.updateState(nextState);
        if (tr.docChanged) {
          currentLatex = computeSnippetLatexFromDoc(
            baseLatex,
            relPath,
            baseProj,
            nextState.doc,
          ).nextLatex;
          opts.onChange(currentLatex, currentLatex !== originalLatex);
        }
      },
    });
  };

  const mountRaw = () => {
    unmountActiveEditor();
    mode = 'raw';
    const ta = document.createElement('textarea');
    ta.className = 'ptx-doc-snippet-raw';
    ta.placeholder = 'Replacement LaTeX...';
    ta.value = currentLatex;
    ta.addEventListener('input', () => {
      currentLatex = ta.value;
      opts.onChange(currentLatex, currentLatex !== originalLatex);
    });
    ta.addEventListener('paste', pasteLatex);
    ta.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        opts.onSubmit?.();
      }
    });
    textarea = ta;
    container.appendChild(ta);
  };

  return {
    load(rawLatex: string, nextRelPath: string) {
      unmountActiveEditor();
      originalLatex = rawLatex;
      currentLatex = rawLatex;
      relPath = nextRelPath;
      const proj = projectLatexToDoc(rawLatex);
      const canUseDoc = canEditSnippetAsRichDoc(proj);
      if (canUseDoc) {
        mountDoc(proj);
      } else {
        mountRaw();
      }
      opts.onChange(currentLatex, false);
      return { mode, canUseDoc };
    },

    clear() {
      unmountActiveEditor();
      originalLatex = '';
      currentLatex = '';
      relPath = '';
    },

    toggleMode() {
      if (mode === 'doc') {
        const canUseDoc = canEditSnippetAsRichDoc(projectLatexToDoc(currentLatex));
        mountRaw();
        return { mode, canUseDoc };
      }
      const proj = projectLatexToDoc(currentLatex);
      const canUseDoc = canEditSnippetAsRichDoc(proj);
      if (canUseDoc) {
        mountDoc(proj);
      }
      return { mode, canUseDoc };
    },

    getValue() {
      return {
        latex: currentLatex,
        changed: currentLatex !== originalLatex,
      };
    },

    getMode() {
      return mode;
    },

    getView() {
      return view;
    },

    replaceSpanWithLatex(pmFrom: number, pmTo: number, latex: string): boolean {
      if (mode === 'doc' && view) {
        const inline = inlineTokensToPMNodes(latex, 0, [], []);
        if (inline.hasComment || inline.nodes.length === 0) {
          return false;
        }
        const safeFrom = Math.max(0, Math.min(pmFrom, view.state.doc.content.size));
        const safeTo = Math.max(safeFrom, Math.min(pmTo, view.state.doc.content.size));
        const tr = view.state.tr.replaceWith(safeFrom, safeTo, inline.nodes);
        tr.setSelection(
          TextSelection.near(tr.doc.resolve(Math.min(tr.doc.content.size, tr.mapping.map(safeTo)))),
        );
        view.dispatch(tr);
        view.focus();
        return true;
      }
      if (mode === 'raw' && textarea) {
        const start = textarea.selectionStart ?? pmFrom;
        const end = textarea.selectionEnd ?? pmTo;
        textarea.setRangeText(latex, start, end, 'end');
        currentLatex = textarea.value;
        opts.onChange(currentLatex, currentLatex !== originalLatex);
        textarea.focus();
        return true;
      }
      return false;
    },

    focus() {
      if (view) {
        view.focus();
      } else if (textarea) {
        textarea.focus();
      }
    },

    destroy() {
      this.clear();
    },
  };
}
