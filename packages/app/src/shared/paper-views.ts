/** The three ways a paper is shown, one at a time: the window's switch, its menu and shortcuts. */
export type PaperView = 'document' | 'pdf' | 'source';

export const PAPER_VIEWS: readonly {
  id: PaperView;
  label: string;
  title: string;
  key: string;
  command: string;
}[] = [
  {
    id: 'document',
    label: 'Document',
    title: 'Read and edit the text, with suggestions and comments in place',
    key: 'cmdorctrl+1',
    command: 'palimtex.app.showDocument',
  },
  {
    id: 'pdf',
    label: 'PDF',
    title: 'The typeset pages',
    key: 'cmdorctrl+2',
    command: 'palimtex.app.showPdf',
  },
  {
    id: 'source',
    label: 'Source',
    title: 'The LaTeX as written',
    key: 'cmdorctrl+3',
    command: 'palimtex.app.showSource',
  },
];
