/**
 * What copying from Document View gives (KF D133): plain text for any other program, as the page
 * reads, with the math as LaTeX. Pasted back into a paper it is what it was: the same words with
 * their formatting go along in a kind of data only PalimTeX reads.
 */
import type { Fragment, Node as PMNode } from 'prosemirror-model';
import { Plugin } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { createInlineAtomNodeView } from './inline-views.js';
import { inlineImage, isGap, isLayoutCommand } from './layout.js';
import { tableInBlock } from './preview.js';

const OWN_KIND = 'application/x-palimtex-html';

type CitationLabel = (keys: string[], raw: string) => string;

/** Blocks with nothing of the paper's own to read. */
const UNREAD_BLOCKS = new Set(['preamble', 'postamble', 'comment', 'command']);

function chipText(node: PMNode, citationLabel: CitationLabel): string {
  const raw = String(node.attrs.raw ?? '');
  switch (node.type.name) {
    case 'inline_math':
      return raw;
    case 'label_chip':
      return '';
    case 'ref_chip':
      return String(node.attrs.target || raw);
    case 'protected_macro':
      if (isGap(raw) || isLayoutCommand(raw) || inlineImage(raw)) return '';
  }
  const { dom } = createInlineAtomNodeView(node, '', undefined, {
    getCitationLabel: citationLabel,
  });
  return (dom.textContent ?? '').replace(/\u00a0/g, ' ');
}

function blockText(node: PMNode): string {
  if (node.type.name !== 'raw_latex_block' || UNREAD_BLOCKS.has(String(node.attrs.blockKind)))
    return '';
  const table = tableInBlock(node);
  if (!table) return String(node.attrs.rawLatex ?? '').trim();
  return [...table.headerRows, ...table.bodyRows]
    .map((row) => row.map((cell) => cell.text.trim()).join('\t'))
    .join('\n');
}

const isStruck = (node: PMNode) => node.marks.some((mark) => mark.type.name === 'pending_delete');

/** The words of `content`; those a suggestion strikes only when there are no others. */
export function copiedText(content: Fragment, citationLabel: CitationLabel): string {
  let struck = true;
  content.descendants((node) => {
    if (node.isInline && !isStruck(node)) struck = false;
  });
  let text = '';
  const add = (words: string, between: string) => {
    if (words) text += (text ? between : '') + words;
  };
  const read = (node: PMNode, between: string) => {
    if (node.isTextblock) {
      let words = '';
      node.forEach((child) => {
        if (isStruck(child) && !struck) return;
        words += child.isText
          ? child.text!.replace(/\s*\n\s*/g, ' ')
          : chipText(child, citationLabel);
      });
      add(words, between);
    } else if (node.isLeaf) add(blockText(node), between);
    else {
      node.forEach((child, _offset, index) =>
        read(child, node.type.name === 'list_item' || index > 0 ? '\n' : between),
      );
    }
  };
  content.forEach((node) => read(node, '\n\n'));
  return text;
}

/** Put what is selected on the clipboard; false when nothing is. */
function take(view: EditorView, event: ClipboardEvent): boolean {
  const { selection } = view.state;
  if (selection.empty || !event.clipboardData) return false;
  const { dom, text } = view.serializeForClipboard(selection.content());
  event.preventDefault();
  event.clipboardData.clearData();
  event.clipboardData.setData('text/plain', text);
  event.clipboardData.setData(OWN_KIND, dom.innerHTML);
  return true;
}

export function createClipboardPlugin(citationLabel: CitationLabel): Plugin {
  return new Plugin({
    props: {
      clipboardTextSerializer: (slice) => copiedText(slice.content, citationLabel),
      handleDOMEvents: {
        copy: take,
        cut: (view, event) => {
          if (!take(view, event)) return false;
          if (view.editable)
            view.dispatch(
              view.state.tr.deleteSelection().scrollIntoView().setMeta('uiEvent', 'cut'),
            );
          return true;
        },
        paste: (view, event) => {
          const own = event.clipboardData?.getData(OWN_KIND);
          if (!own || view.composing || !view.pasteHTML(own, event)) return false;
          event.preventDefault();
          return true;
        },
      },
    },
  });
}
