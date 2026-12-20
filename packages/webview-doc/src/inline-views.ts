import katex from 'katex';
import type { Node as PMNode } from 'prosemirror-model';
import type { NodeView } from 'prosemirror-view';
import { tokenizeInline } from '@palimtex/core/browser';
import { inlineImage, isGap, isLayoutCommand, markOf } from './layout.js';
import { expandPreviewMacros, extractBalancedCommandArg, prepareKatexLatex } from './preview.js';

export function renderKatexPrepared(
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

export function replaceUnescapedTilde(text: string): string {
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

export function appendPreviewTextSegment(target: HTMLElement, raw: string): void {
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

export function extractCommandArgs(raw: string, command: string): string[] {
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

export function renderProtectedMacro(el: HTMLElement, command: string, raw: string): boolean {
  const cmd = (command || (/^\\([A-Za-z@]+)/.exec(raw.trim())?.[1] ?? '')).replace(/\*$/, '');
  if (!cmd) return false;

  const mark = markOf(raw);
  if (mark) {
    el.classList.add('palimtex-inline-text');
    el.textContent = mark;
    return true;
  }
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
  if (cmd === 'textcolor') {
    const args = extractCommandArgs(raw, cmd);
    if (args.length < 2 || args[1] === undefined) return false;
    el.classList.add('palimtex-inline-text');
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

export function renderRichLatexSnippet(
  target: HTMLElement,
  text: string,
  literalText = false,
): void {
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

export interface InlineAtomNodeViewOptions {
  getCitationLabel?: (keys: string[], raw: string) => string;
  onAtomActivate?: (node: PMNode, dom: HTMLElement, getPos: () => number | undefined) => void;
  /** Where an image's file can be loaded from; undefined when the project has none. */
  getImageUri?: (path: string) => string | undefined;
  /** An image was clicked or right-clicked. */
  onImageActivate?: (path: string, dom: HTMLElement, getPos: () => number | undefined) => void;
}

/** Sent when the project's images changed: an image drawn or missing looks for its file again. */
export const IMAGES_CHANGED_EVENT = 'palimtex:images';

/**
 * An image among the words, in its own proportions and at the width its LaTeX asks for: a share
 * of the line is the same share here (KF-D72). Its LaTeX while the project has no such file.
 */
function createInlineImageNodeView(
  raw: string,
  image: NonNullable<ReturnType<typeof inlineImage>>,
  opts: InlineAtomNodeViewOptions,
  getPos?: () => number | undefined,
): NodeView {
  const dom = document.createElement('span');
  dom.contentEditable = 'false';
  dom.draggable = false;
  const draw = () => {
    const uri = opts.getImageUri?.(image.path);
    dom.replaceChildren();
    dom.className = uri ? 'palimtex-inline-image' : 'palimtex-chip-macro';
    dom.title = uri ? `${image.path} (click to comment)` : `${raw} (image not found)`;
    dom.style.width = (uri && image.width) || '';
    if (!uri) {
      dom.textContent = raw;
      return;
    }
    const img = document.createElement('img');
    img.src = uri;
    img.alt = image.path;
    img.draggable = false;
    if (image.width) img.style.width = '100%';
    if (image.height) img.style.height = image.height;
    img.addEventListener('error', () => {
      dom.className = 'palimtex-chip-macro';
      dom.style.width = '';
      dom.textContent = raw;
    });
    dom.appendChild(img);
  };
  draw();
  const activate = (event: Event) => {
    if (!dom.querySelector('img') || !opts.onImageActivate) return;
    event.preventDefault();
    event.stopPropagation();
    opts.onImageActivate(image.path, dom, getPos ?? (() => undefined));
  };
  dom.addEventListener('click', activate);
  dom.addEventListener('contextmenu', activate);
  dom.addEventListener('dragstart', (event) => event.preventDefault());
  window.addEventListener(IMAGES_CHANGED_EVENT, draw);
  return {
    dom,
    stopEvent: () => true,
    destroy: () => window.removeEventListener(IMAGES_CHANGED_EVENT, draw),
  };
}

export function createInlineAtomNodeView(
  node: PMNode,
  className: string,
  label?: string,
  opts?: InlineAtomNodeViewOptions,
  getPos?: () => number | undefined,
): NodeView {
  const image =
    opts?.getImageUri && node.type.name === 'protected_macro'
      ? inlineImage(String(node.attrs.raw ?? ''))
      : null;
  if (opts && image) {
    return createInlineImageNodeView(String(node.attrs.raw), image, opts, getPos);
  }
  const dom = document.createElement('span');
  const isInteractive =
    Boolean(opts?.onAtomActivate) &&
    (node.type.name === 'citation_chip' || node.type.name === 'ref_chip');
  dom.className = isInteractive ? `${className} palimtex-chip-editable` : className;
  dom.contentEditable = 'false';
  dom.draggable = false;
  dom.addEventListener('dragstart', (e) => e.preventDefault());

  const raw = String(node.attrs.raw ?? '');
  dom.title = isInteractive ? `${raw} (click to edit)` : raw;

  if (node.type.name === 'inline_math') {
    const { html } = renderKatexPrepared(raw, false);
    if (html) dom.innerHTML = html;
    else dom.textContent = raw;
  } else if (label !== undefined) {
    dom.textContent = label;
  } else if (node.type.name === 'citation_chip') {
    const keys = Array.isArray(node.attrs.keys) ? (node.attrs.keys as string[]) : [];
    dom.textContent = opts?.getCitationLabel
      ? opts.getCitationLabel(keys, raw)
      : keys.length > 0
        ? `[${keys.join(', ')}]`
        : raw;
  } else if (node.type.name === 'ref_chip') {
    const target = String(node.attrs.target ?? '');
    dom.textContent = target ? `↗ ${target}` : raw;
  } else if (node.type.name === 'label_chip') {
    const target = String(node.attrs.target ?? '');
    dom.textContent = target ? `# ${target}` : raw;
  } else if (node.type.name === 'escape_char') {
    dom.textContent =
      raw === '~' ? '\u00a0' : raw.startsWith('\\') && raw.length === 2 ? raw[1]! : raw;
  } else if (node.type.name === 'protected_macro' && isGap(raw)) {
    dom.className = 'palimtex-gap';
  } else if (node.type.name === 'protected_macro' && isLayoutCommand(raw)) {
    dom.className = 'palimtex-layout-command';
    dom.textContent = raw;
  } else if (node.type.name === 'protected_macro') {
    if (!renderProtectedMacro(dom, String(node.attrs.command ?? ''), raw)) {
      dom.textContent = raw;
    }
  } else {
    dom.textContent = raw;
  }

  if (isInteractive && opts?.onAtomActivate) {
    const onActivate = opts.onAtomActivate;
    dom.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onActivate(node, dom, getPos ?? (() => undefined));
    });
  }

  return {
    dom,
    stopEvent: () => true,
  };
}

export function createInlineAtomNodeViews(
  opts?: InlineAtomNodeViewOptions,
): Record<string, (node: PMNode, view: unknown, getPos: () => number | undefined) => NodeView> {
  return {
    inline_math: (n, _v, gp) =>
      createInlineAtomNodeView(n, 'palimtex-chip-math', undefined, opts, gp),
    citation_chip: (n, _v, gp) =>
      createInlineAtomNodeView(n, 'palimtex-chip-cite', undefined, opts, gp),
    ref_chip: (n, _v, gp) => createInlineAtomNodeView(n, 'palimtex-chip-ref', undefined, opts, gp),
    label_chip: (n, _v, gp) =>
      createInlineAtomNodeView(n, 'palimtex-chip-label', undefined, opts, gp),
    protected_macro: (n, _v, gp) =>
      createInlineAtomNodeView(n, 'palimtex-chip-macro', undefined, opts, gp),
    escape_char: (n, _v, gp) =>
      createInlineAtomNodeView(
        n,
        n.attrs.raw === '~' ? 'palimtex-tie' : 'palimtex-chip-escape',
        undefined,
        opts,
        gp,
      ),
  };
}
