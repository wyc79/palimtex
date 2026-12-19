/**
 * What the middle shows without a view: Papers (a window without a folder: the papers opened
 * before, and opening another), and the start page (a folder open, nothing shown yet: its
 * documents, one click each, KF D54).
 */
import type { PaperDocumentDto, PaperDto, RecentPaper } from '../shared/protocol.js';
import { native } from './bridge.js';
import { h, icon } from './dom.js';
import { baseName, dayLabel } from './labels.js';

/** The papers opened before, newest first, and opening another. */
export function papersHome(recent: RecentPaper[], shortcut: (key: string) => string): HTMLElement {
  const papers = recent.map((paper) =>
    h(
      'button',
      {
        class: 'paper-card',
        title: paper.folder,
        onclick: () => void native.openRecent(paper.folder),
      },
      h('span', { class: 'paper-card-title' }, paper.title ?? baseName(paper.folder)),
      h('span', { class: 'paper-card-folder' }, paper.folder),
      paper.openedAt
        ? h('span', { class: 'paper-card-date' }, dayLabel(new Date(paper.openedAt)))
        : null,
    ),
  );
  return h(
    'div',
    { class: 'start-page' },
    h(
      'div',
      { class: 'start-inner' },
      h(
        'div',
        { class: 'start-head' },
        h('h1', {}, 'Papers'),
        h(
          'button',
          {
            class: 'button primary',
            title: `Open the folder of a LaTeX paper (${shortcut('cmdorctrl+o')})`,
            onclick: () => void native.openFolder(),
          },
          icon('folder'),
          'Open paper',
        ),
      ),
      papers.length > 0
        ? h('div', { class: 'paper-cards' }, papers)
        : h(
            'div',
            { class: 'start-empty' },
            h('p', {}, 'Open the folder that holds your LaTeX paper.'),
            h(
              'p',
              { class: 'muted' },
              'PalimTeX reads the .tex files in place, tracks every change, and leaves your source as it is until you accept one.',
            ),
          ),
    ),
  );
}

export interface PaperStart {
  readonly element: HTMLElement;
  /** Show the folder's documents (undefined while they are being looked for). */
  show(paper: PaperDto | undefined): void;
}

const ROLE_LABEL = { main: 'Main document', supplement: 'Supplement', other: 'Document' };

/** The folder's documents, main ones first, or its .tex files when it has none. */
export function paperStart(
  folderName: string,
  actions: { open(relPath: string): void; goToFile(): void; openFolder(): void },
): PaperStart {
  const heading = h('h1', {}, folderName);
  const list = h('div', { class: 'paper-cards' });
  const card = (relPath: string, title: string, detail: string | undefined) =>
    h(
      'button',
      { class: 'paper-card', title: relPath, onclick: () => actions.open(relPath) },
      h('span', { class: 'paper-card-title' }, title),
      title === relPath ? null : h('span', { class: 'paper-card-folder' }, relPath),
      detail ? h('span', { class: 'paper-card-date' }, detail) : null,
    );
  const element = h(
    'div',
    { class: 'start-page' },
    h(
      'div',
      { class: 'start-inner' },
      h('div', { class: 'start-head' }, heading),
      list,
      h(
        'div',
        { class: 'start-actions' },
        h('button', { class: 'button', onclick: () => actions.goToFile() }, 'Go to file'),
        h('button', { class: 'button', onclick: () => actions.openFolder() }, 'Open another paper'),
      ),
    ),
  );
  const show = (paper: PaperDto | undefined) => {
    if (!paper) {
      list.replaceChildren(h('p', { class: 'muted' }, 'Reading the paper…'));
      return;
    }
    const cards =
      paper.documents.length > 0
        ? paper.documents.map((document: PaperDocumentDto) =>
            card(document.path, document.title ?? document.path, ROLE_LABEL[document.role]),
          )
        : paper.texFiles.map((file) => card(file, file, undefined));
    list.replaceChildren(
      ...(cards.length > 0
        ? cards
        : [
            h(
              'p',
              { class: 'muted' },
              'No LaTeX in this folder yet. A paper is a .tex file with a \\documentclass line.',
            ),
          ]),
    );
  };
  show(undefined);
  return { element, show };
}
