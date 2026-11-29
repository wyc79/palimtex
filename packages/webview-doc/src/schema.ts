import { Schema } from 'prosemirror-model';

export const palimtexSchema = new Schema({
  nodes: {
    doc: {
      content: 'block+',
    },
    heading: {
      group: 'block',
      content: 'inline*',
      defining: true,
      attrs: {
        level: { default: 1 },
        latexCmd: { default: 'section' },
        starred: { default: false },
        blockId: { default: '' },
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
    },
    paragraph: {
      group: 'block',
      content: 'inline*',
      attrs: {
        blockId: { default: '' },
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
    },
    bullet_list: {
      group: 'block',
      content: 'list_item+',
      attrs: {
        blockId: { default: '' },
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
    },
    ordered_list: {
      group: 'block',
      content: 'list_item+',
      attrs: {
        blockId: { default: '' },
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
      },
    },
    list_item: {
      content: 'paragraph+',
      defining: true,
    },
    figure_block: {
      group: 'block',
      atom: true,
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
    },
    raw_latex_block: {
      group: 'block',
      atom: true,
      attrs: {
        blockId: { default: '' },
        envName: { default: null },
        previewKind: { default: 'raw' },
        rawLatex: { default: '' },
        malformed: { default: false },
        sourceFrom: { default: -1 },
        sourceTo: { default: -1 },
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
    },
    citation_chip: {
      inline: true,
      atom: true,
      group: 'inline',
      attrs: {
        raw: { default: '' },
        keys: { default: [] as string[] },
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
    },
    label_chip: {
      inline: true,
      atom: true,
      group: 'inline',
      attrs: {
        raw: { default: '' },
        target: { default: '' },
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
    },
    escape_char: {
      inline: true,
      atom: true,
      group: 'inline',
      attrs: {
        raw: { default: '' },
      },
    },
  },
  marks: {
    bold: {},
    italic: {
      attrs: {
        cmd: { default: 'emph' },
      },
    },
    comment_highlight: {
      inclusive: false,
      attrs: {
        commentId: { default: '' },
      },
    },
    pending_insert: {
      inclusive: false,
      attrs: {
        revisionId: { default: '' },
        kind: { default: 'insert' },
      },
    },
    pending_delete: {
      inclusive: false,
      attrs: {
        revisionId: { default: '' },
        kind: { default: 'delete' },
      },
    },
  },
});
