/**
 * What the middle shows without a view: Papers (a window without a folder: the papers opened
 * before, opening another and starting a new one), and the start page (a folder open, nothing shown yet: its
 * documents, one click each, KF D54).
 */
import { paperFolderName } from '../shared/new-paper.js';
import type { AppInfo, PaperDocumentDto, PaperDto } from '../shared/protocol.js';
import { native } from './bridge.js';
import { h, icon } from './dom.js';
import { baseName, dayLabel, shortPath } from './labels.js';

export interface PapersHome {
  readonly element: HTMLElement;
  /** Show the New paper form, or go back to it. */
  newPaper(): void;
}

/** The papers opened before, newest first, opening another, and starting a new one (KF D59). */
export function papersHome(info: AppInfo, shortcut: (key: string) => string): PapersHome {
  const papers = info.recent.map((paper) =>
    h(
      'button',
      {
        class: 'paper-card',
        title: paper.folder,
        onclick: () => void native.openRecent(paper.folder),
      },
      h('span', { class: 'paper-card-title' }, paper.title ?? baseName(paper.folder)),
      h('span', { class: 'paper-card-folder' }, shortPath(paper.folder, info.home)),
      paper.openedAt
        ? h('span', { class: 'paper-card-date' }, dayLabel(new Date(paper.openedAt)))
        : null,
    ),
  );
  const form = newPaperForm(info, () => showForm(false));
  // The form has its own main button (Create), so these two wait until it is done.
  const actions = h(
    'div',
    { class: 'start-head-actions' },
    h(
      'button',
      {
        class: 'button',
        title: `Start a new LaTeX paper (${shortcut('cmdorctrl+n')})`,
        onclick: () => showForm(true),
      },
      icon('plus'),
      'New paper',
    ),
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
  );
  const showForm = (shown: boolean) => {
    form.element.classList.toggle('hidden', !shown);
    actions.classList.toggle('hidden', shown);
    if (shown) form.focus();
    else actions.querySelector('button')?.focus();
  };
  const element = h(
    'div',
    { class: 'start-page', tabIndex: -1 },
    h(
      'div',
      { class: 'start-inner' },
      h('div', { class: 'start-head' }, h('h1', {}, 'Papers'), actions),
      form.element,
      papers.length > 0
        ? h('div', { class: 'paper-cards' }, papers)
        : h(
            'div',
            { class: 'start-empty' },
            h('p', {}, 'Open the folder that holds your LaTeX paper, or start a new one.'),
            h(
              'p',
              { class: 'muted' },
              'PalimTeX reads the .tex files in place, tracks every change, and leaves your source as it is until you accept one.',
            ),
          ),
    ),
  );
  return { element, newPaper: () => showForm(true) };
}

/** A title and where its folder goes; Create makes the paper and opens it here. */
function newPaperForm(info: AppInfo, cancel: () => void): { element: HTMLElement; focus(): void } {
  let place = info.newPapersIn;
  const title = h('input', {
    class: 'new-paper-title',
    placeholder: 'Title of the paper',
    'aria-label': 'Title of the paper',
    maxlength: '300',
    oninput: () => update(),
  });
  const parent = h('span', { class: 'new-paper-parent' });
  const name = h('span', { class: 'new-paper-name' });
  const where = h('span', { class: 'new-paper-where' }, 'In\u00a0', parent, name);
  const problem = h('p', { class: 'new-paper-problem hidden', role: 'alert' });
  const create = h('button', { class: 'button primary', type: 'submit' }, 'Create');
  const say = (message: string) => {
    problem.textContent = message;
    problem.classList.toggle('hidden', !message);
  };
  const update = () => {
    const folder = paperFolderName(title.value);
    const separator = place.includes('\\') ? '\\' : '/';
    parent.textContent = shortPath(place, info.home);
    name.textContent = folder && `${separator}${folder}`;
    where.title = folder ? `${place}${separator}${folder}` : place;
    create.disabled = !folder;
    say('');
  };
  const element = h(
    'form',
    {
      class: 'new-paper hidden',
      'aria-label': 'New paper',
      onsubmit: (event: Event) => {
        event.preventDefault();
        if (create.disabled) return;
        create.disabled = true; // a second Return must not ask for a second folder
        void native.createPaper(title.value).then(
          (why) => {
            create.disabled = false;
            say(why ?? '');
          },
          (error: unknown) => {
            create.disabled = false;
            say(String(error));
          },
        );
      },
      onkeydown: (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.isComposing) return;
        event.preventDefault();
        cancel();
      },
    },
    title,
    h(
      'div',
      { class: 'new-paper-row' },
      where,
      h(
        'button',
        {
          class: 'button quiet small',
          type: 'button',
          title: 'Choose another folder to make the paper in',
          onclick: () =>
            void native.choosePaperPlace().then((chosen) => {
              if (chosen) place = chosen;
              update();
              title.focus();
            }),
        },
        'Change',
      ),
      h('span', { class: 'new-paper-space' }),
      h('button', { class: 'button quiet', type: 'button', onclick: cancel }, 'Cancel'),
      create,
    ),
    problem,
  );
  update();
  return { element, focus: () => title.focus() };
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
    { class: 'start-page', tabIndex: -1 },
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
