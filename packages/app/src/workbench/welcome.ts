/**
 * What an empty window shows: the welcome page when no folder is open (open a folder, recent
 * folders), and the folder's documents to open when a folder is open but no editor is (KF D54).
 */
import { chordLabel, normalizeChord } from '../shared/keybindings.js';
import type { ProjectDocumentsDto } from '../shared/protocol.js';
import { native } from './bridge.js';
import { h } from './dom.js';

export function welcomePage(recent: string[], platform: NodeJS.Platform): HTMLElement {
  const openFolder = h(
    'button',
    { class: 'button primary large', onclick: () => void native.openFolder() },
    'Open Folder…',
  );
  const recentList =
    recent.length > 0
      ? h(
          'ul',
          { class: 'recent-list' },
          recent.map((folder) =>
            h(
              'li',
              {},
              h(
                'a',
                {
                  href: '#',
                  title: folder,
                  onclick: (event: Event) => {
                    event.preventDefault();
                    void native.openRecent(folder);
                  },
                },
                h('span', { class: 'recent-name' }, baseName(folder)),
                h('span', { class: 'recent-path' }, folder),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'Folders you open appear here.');
  return h(
    'div',
    { class: 'welcome' },
    h(
      'div',
      { class: 'welcome-inner' },
      h('h1', {}, 'PalimTeX'),
      h(
        'p',
        { class: 'muted' },
        'Review and edit LaTeX papers with tracked changes, comments and history.',
      ),
      h('div', { class: 'welcome-actions' }, openFolder),
      h(
        'p',
        { class: 'muted small' },
        `Open a folder that holds a LaTeX project (${shortcut('cmdorctrl+o', platform)}).`,
      ),
      h('h2', {}, 'Recent'),
      recentList,
    ),
  );
}

export interface ProjectStart {
  readonly element: HTMLElement;
  /** Show the folder's documents (undefined while they are being looked for). */
  show(found: ProjectDocumentsDto | undefined): void;
}

const ROLE_LABEL = { main: 'Main document', supplement: 'Supplement', other: 'Document' };

/**
 * The folder's documents, main ones first, each opened with one click (Document View for a
 * .tex file), then its other .tex files, and the ways to find anything else.
 */
export function projectStart(
  folderName: string,
  platform: NodeJS.Platform,
  actions: { open(relPath: string): void; goToFile(): void; openFolder(): void; settings(): void },
): ProjectStart {
  const list = h(
    'div',
    { class: 'project-start-list' },
    h('p', { class: 'muted' }, 'Looking for documents…'),
  );
  const fileButton = (relPath: string, detail: string | undefined, primary: boolean) =>
    h(
      'li',
      {},
      h(
        'button',
        {
          class: `doc-link${primary ? ' primary' : ''}`,
          title: relPath,
          onclick: () => actions.open(relPath),
        },
        h('span', { class: 'doc-name' }, relPath),
        detail ? h('span', { class: 'doc-role' }, detail) : null,
      ),
    );
  const element = h(
    'div',
    { class: 'project-start' },
    h(
      'div',
      { class: 'project-start-inner' },
      h('h1', {}, folderName),
      list,
      h(
        'div',
        { class: 'project-start-actions' },
        h(
          'button',
          { class: 'button', onclick: () => actions.goToFile() },
          `Go to File… ${shortcut('cmdorctrl+p', platform)}`,
        ),
        h(
          'button',
          { class: 'button', onclick: () => actions.openFolder() },
          'Open Another Folder…',
        ),
        h('button', { class: 'button', onclick: () => actions.settings() }, 'Settings'),
      ),
    ),
  );
  return {
    element,
    show(found) {
      if (!found) {
        list.replaceChildren(h('p', { class: 'muted' }, 'Looking for documents…'));
        return;
      }
      const sections: HTMLElement[] = [];
      if (found.documents.length > 0) {
        sections.push(
          h('h2', {}, 'Documents'),
          h(
            'ul',
            { class: 'doc-list' },
            found.documents.map((doc) =>
              fileButton(doc.path, ROLE_LABEL[doc.role], doc.role !== 'other'),
            ),
          ),
        );
      } else {
        sections.push(
          h(
            'p',
            { class: 'muted' },
            'No LaTeX document (a .tex file with \\documentclass) in this folder.',
          ),
        );
      }
      if (found.texFiles.length > 0) {
        sections.push(
          h('h2', {}, 'Other .tex files'),
          h(
            'ul',
            { class: 'doc-list files' },
            found.texFiles.map((file) => fileButton(file, undefined, false)),
          ),
        );
      }
      list.replaceChildren(...sections);
    },
  };
}

function shortcut(chord: string, platform: NodeJS.Platform): string {
  return chordLabel(normalizeChord(chord, platform), platform);
}

function baseName(folder: string): string {
  const parts = folder.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? folder;
}
