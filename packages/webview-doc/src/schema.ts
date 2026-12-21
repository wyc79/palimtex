import { Schema } from 'prosemirror-model';

/** How an item typed in the editor is written, unless its neighbours are written otherwise. */
const NEW_ITEM_LEAD = '\n  \\item ';

/** A list's source around its items; null for a list made in the editor. */
const listSourceAttrs = {
  env: { default: '' },
  open: { default: null },
  close: { default: null },
};

/** An item's label in plain words: `\textbf{Name.}` shows as `Name.`. */
function labelText(latex: string): string {
  return latex
    .replace(/\\(?:textbullet|bullet)\b|\$\\bullet\$/g, '\u2022')
    .replace(/\\[A-Za-z]+\*?\s*/g, '')
    .replace(/\\([^A-Za-z])/g, '$1')
    .replace(/[{}$]/g, '')
    .replace(/~/g, ' ')
    .trim();
}

export const palimtexSchema = new Schema({
  nodes: {
    doc: {
      content: 'block+',
    },
    paragraph: {
      group: 'block',
      content: 'inline*',
      attrs: {
        blockId: { default: '' },
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
      parseDOM: [{ tag: 'p' }],
      toDOM(node) {
        return ['p', { 'data-block-id': String(node.attrs.blockId ?? '') }, 0];
      },
    },
    heading: {
      group: 'block',
      content: 'inline*',
      defining: true,
      attrs: {
        level: { default: 1 },
        latexCmd: { default: 'section' },
        starred: { default: false },
        /** Source after the closing brace: a `\label` on the same line. */
        tail: { default: '' },
        blockId: { default: '' },
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
      parseDOM: [
        { tag: 'h1', attrs: { level: 1 } },
        { tag: 'h2', attrs: { level: 2 } },
        { tag: 'h3', attrs: { level: 3 } },
        { tag: 'h4', attrs: { level: 4 } },
        { tag: 'h5', attrs: { level: 5 } },
        { tag: 'h6', attrs: { level: 6 } },
      ],
      toDOM(node) {
        const level = Math.max(1, Math.min(6, Number(node.attrs.level || 1)));
        return [`h${level}`, { 'data-block-id': String(node.attrs.blockId ?? '') }, 0];
      },
    },
    bullet_list: {
      group: 'block',
      content: 'list_item+',
      attrs: {
        blockId: { default: '' },
        ...listSourceAttrs,
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
      parseDOM: [{ tag: 'ul' }],
      toDOM(node) {
        return [
          'ul',
          node.attrs.env === 'description' ? { class: 'palimtex-labelled-list' } : {},
          0,
        ];
      },
    },
    ordered_list: {
      group: 'block',
      content: 'list_item+',
      attrs: {
        blockId: { default: '' },
        ...listSourceAttrs,
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
      parseDOM: [{ tag: 'ol' }],
      toDOM() {
        return ['ol', 0];
      },
    },
    list_item: {
      content: 'paragraph+',
      defining: true,
      attrs: {
        /** The source before its words: line break, indentation, `\item` and its label. */
        lead: { default: NEW_ITEM_LEAD },
        /** The words in `\item[…]`, null without one. */
        label: { default: null },
      },
      parseDOM: [{ tag: 'li' }],
      toDOM(node) {
        const label = node.attrs.label === null ? null : labelText(String(node.attrs.label));
        return ['li', label === null ? {} : { 'data-label': label }, 0];
      },
    },
    figure_block: {
      group: 'block',
      atom: true,
      draggable: false,
      attrs: {
        blockId: { default: '' },
        imageRelPath: { default: '' },
        stagedAssetId: { default: null },
        width: { default: '\\linewidth' },
        placement: { default: 't' },
        caption: { default: '' },
        label: { default: '' },
        rawLatex: { default: '' },
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
      toDOM(node) {
        return [
          'div',
          {
            class: 'palimtex-figure-card',
            'data-block-id': String(node.attrs.blockId ?? ''),
          },
          String(node.attrs.caption || node.attrs.imageRelPath || 'Figure'),
        ];
      },
    },
    caption_block: {
      group: 'block',
      content: 'inline*',
      defining: true,
      isolating: true,
      attrs: {
        blockId: { default: '' },
        parentKind: { default: 'figure' },
        parentLabel: { default: '' },
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
      parseDOM: [{ tag: 'div.palimtex-caption-block' }],
      toDOM(node) {
        const label = String(node.attrs.parentLabel ?? '');
        return [
          'div',
          {
            class: 'palimtex-caption-block',
            'data-block-id': String(node.attrs.blockId ?? ''),
            'data-caption-kind': String(node.attrs.parentKind ?? 'figure'),
            ...(label ? { 'data-caption-label': label } : {}),
          },
          0,
        ];
      },
    },
    raw_latex_block: {
      group: 'block',
      atom: true,
      draggable: false,
      attrs: {
        blockId: { default: '' },
        blockKind: { default: 'raw' },
        envName: { default: null },
        latexCmd: { default: null },
        previewKind: { default: 'raw' },
        rawLatex: { default: '' },
        malformed: { default: false },
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
      toDOM(node) {
        return [
          'pre',
          {
            class: 'palimtex-raw-block',
            'data-block-id': String(node.attrs.blockId ?? ''),
          },
          String(node.attrs.rawLatex ?? ''),
        ];
      },
    },
    text: {
      group: 'inline',
    },
    inline_math: {
      inline: true,
      atom: true,
      group: 'inline',
      attrs: {
        raw: { default: '' },
      },
      toDOM(node) {
        return ['span', { class: 'palimtex-chip-math' }, String(node.attrs.raw ?? '')];
      },
    },
    citation_chip: {
      inline: true,
      atom: true,
      group: 'inline',
      attrs: {
        raw: { default: '' },
        keys: { default: [] as string[] },
      },
      toDOM(node) {
        return ['span', { class: 'palimtex-chip-cite' }, String(node.attrs.raw ?? '')];
      },
    },
    ref_chip: {
      inline: true,
      atom: true,
      group: 'inline',
      attrs: {
        raw: { default: '' },
        target: { default: '' },
      },
      toDOM(node) {
        return ['span', { class: 'palimtex-chip-ref' }, String(node.attrs.raw ?? '')];
      },
    },
    label_chip: {
      inline: true,
      atom: true,
      group: 'inline',
      attrs: {
        raw: { default: '' },
        target: { default: '' },
      },
      toDOM(node) {
        return ['span', { class: 'palimtex-chip-label' }, String(node.attrs.raw ?? '')];
      },
    },
    protected_macro: {
      inline: true,
      atom: true,
      group: 'inline',
      attrs: {
        raw: { default: '' },
        command: { default: '' },
      },
      toDOM(node) {
        return ['span', { class: 'palimtex-chip-macro' }, String(node.attrs.raw ?? '')];
      },
    },
    escape_char: {
      inline: true,
      atom: true,
      group: 'inline',
      attrs: {
        raw: { default: '' },
      },
      toDOM(node) {
        const raw = String(node.attrs.raw ?? '');
        if (raw === '~') return ['span', { class: 'palimtex-tie', title: '~' }, '\u00a0'];
        return ['span', { class: 'palimtex-chip-escape' }, raw];
      },
    },
  },
  marks: {
    bold: {
      parseDOM: [{ tag: 'strong' }, { tag: 'b' }],
      toDOM() {
        return ['strong', 0];
      },
    },
    italic: {
      attrs: {
        cmd: { default: 'emph' },
      },
      parseDOM: [{ tag: 'em' }, { tag: 'i' }],
      toDOM() {
        return ['em', 0];
      },
    },
    underline: {
      parseDOM: [{ tag: 'u' }],
      toDOM() {
        return ['u', 0];
      },
    },
    comment_highlight: {
      inclusive: false,
      attrs: {
        commentId: { default: '' },
      },
      toDOM(mark) {
        return [
          'span',
          {
            class: 'palimtex-comment-highlight',
            'data-comment-id': String(mark.attrs.commentId ?? ''),
          },
          0,
        ];
      },
    },
    pending_insert: {
      inclusive: false,
      attrs: {
        revisionId: { default: '' },
        kind: { default: 'insert' },
      },
      toDOM(mark) {
        return [
          'span',
          {
            class: 'palimtex-rev-ins',
            'data-revision-id': String(mark.attrs.revisionId ?? ''),
          },
          0,
        ];
      },
    },
    pending_delete: {
      inclusive: false,
      attrs: {
        revisionId: { default: '' },
        kind: { default: 'delete' },
      },
      toDOM(mark) {
        return [
          'span',
          {
            class: 'palimtex-rev-del',
            'data-revision-id': String(mark.attrs.revisionId ?? ''),
          },
          0,
        ];
      },
    },
  },
});
