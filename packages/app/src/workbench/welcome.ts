/**
 * What an empty window shows: the welcome page when no folder is open (open a folder, recent
 * folders), and a short list of shortcuts when a folder is open but no editor is.
 */
import { chordLabel, normalizeChord } from '../shared/keybindings.js';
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

export function watermark(platform: NodeJS.Platform): HTMLElement {
  const rows: [string, string][] = [
    ['Show All Commands', 'cmdorctrl+shift+p'],
    ['Go to File', 'cmdorctrl+p'],
    ['Show or Hide Files', 'cmdorctrl+b'],
    ['Show or Hide Review', 'cmdorctrl+alt+b'],
    ['Show or Hide Terminal', 'cmdorctrl+j'],
  ];
  return h(
    'div',
    { class: 'watermark' },
    h(
      'dl',
      {},
      rows.flatMap(([label, chord]) => [
        h('dt', {}, label),
        h('dd', {}, shortcut(chord, platform)),
      ]),
    ),
  );
}

function shortcut(chord: string, platform: NodeJS.Platform): string {
  return chordLabel(normalizeChord(chord, platform), platform);
}

function baseName(folder: string): string {
  const parts = folder.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? folder;
}
