import { plural } from '@palimtex/core/browser';
import type { TidiedDeletion, TidiedLeft, TidiedMove, TidyReport } from '@palimtex/core';
import { el } from './dom.js';
import type {
  TidiedHostToWebviewMessage,
  TidiedState,
  TidiedWebviewToHostMessage,
} from './protocol.js';

/** What was moved, by what it is: a heading and what became of it. */
const MOVED: Record<TidiedMove['what'], [string, string]> = {
  'stored-pdf': [
    'PDFs PalimTeX Keeps',
    'Earlier PDFs of the paper, now where PalimTeX keeps every PDF it built.',
  ],
  'notes-backup': [
    'PDFs From Before Notes Were Saved in Them',
    'Copies PalimTeX made before it wrote notes into a PDF.',
  ],
  'set-aside': [
    'Set Aside',
    'Made by PalimTeX, but in none of its records. They were not deleted; they have a folder of their own now.',
  ],
  mended: [
    'Put in the Place of a Damaged File',
    'What PalimTeX kept of these PDFs was damaged: empty, cut short or changed. These copies were whole, so each was moved into its place.',
  ],
};

const PDF_NAMES = { canonical: 'Original', proposed: 'Proposed PDF', redline: 'Redline' };

const were = (count: number, one: string, many: string) =>
  count === 1 ? `1 ${one}` : `${count} ${many}`;

/** Whether anything was deleted, and what, a line each: said first, in plain words. */
function whatWasDeleted({ deleted, deletedTempFolders }: TidyReport): string[] {
  const count = (test: (item: TidiedDeletion) => boolean) => deleted.filter(test).length;
  const copies = count((item) => item.what === 'copy' || Boolean(item.keptAt));
  const links = count((item) => item.what === 'synctex' && !item.keptAt);
  const folders = count((item) => item.what === 'build-folder') + deletedTempFolders;
  const said = [
    copies > 0 &&
      were(
        copies,
        'file was deleted, a copy PalimTeX had made: the same file is still in the project, as listed below.',
        'files were deleted, all copies PalimTeX had made: the same files are still in the project, as listed below.',
      ),
    links > 0 &&
      were(
        links,
        '.synctex.gz file beside such a copy was deleted too. It connects a PDF with the lines of the paper, and PalimTeX makes a new one with each PDF.',
        '.synctex.gz files beside such copies were deleted too. They connect a PDF with the lines of the paper, and PalimTeX makes a new one with each PDF.',
      ),
    folders > 0 &&
      were(
        folders,
        'working folder of an earlier build was deleted: PalimTeX’s own copies of the paper’s files, and what LaTeX made of them.',
        'working folders of earlier builds were deleted: PalimTeX’s own copies of the paper’s files, and what LaTeX made of them.',
      ),
  ].filter((sentence): sentence is string => Boolean(sentence));
  return said.length > 0 ? [...said, 'Nothing else was deleted.'] : ['Nothing was deleted.'];
}

function whyLeft({ why, copy, reason }: TidiedLeft): string {
  if (why === 'not-palimtex') return 'PalimTeX did not make it.';
  if (why === 'other-pdf') {
    return 'A copy of a PDF outside this project, from before notes were saved in it. It goes with that PDF when you next open it.';
  }
  if (why === 'changed') {
    return `It changed while the folders were being tidied.${copy ? ` As it was before, it is in ${copy}.` : ''}`;
  }
  if (why === 'not-compared') {
    return 'A copy of a PDF PalimTeX keeps. The one it keeps could not be checked or put right just now, so this copy was not deleted.';
  }
  return reason
    ? `It cannot be merged into this project: ${reason}.`
    : 'A PalimTeX folder of its own. It is merged into this project only when you ask for it.';
}

/** The page after tidying (KF D129): what was where before, where it is now, and what stayed. */
export function mountTidiedPage(
  mountEl: HTMLElement,
  send: (msg: TidiedWebviewToHostMessage) => void,
): void {
  const render = ({ projectName, report, showLabel }: TidiedState) => {
    const show = (path: string) => {
      const button = el('button', { type: 'button', textContent: showLabel });
      button.setAttribute('aria-label', `${showLabel}: ${path}`);
      button.addEventListener('click', () => send({ type: 'tidied.show', path }));
      return button;
    };
    const name = (path: string, folder = false) =>
      el('code', { textContent: folder ? `${path}/` : path });
    const table = (heads: string[], rows: Array<[Node | string, Node | string, string?]>) =>
      el(
        'table',
        { className: 'ptx-tidied' },
        el('thead', {}, el('tr', {}, ...[...heads, ''].map((h) => el('th', { textContent: h })))),
        el(
          'tbody',
          {},
          ...rows.map(([first, second, path]) =>
            el(
              'tr',
              {},
              el('td', {}, first),
              el('td', {}, second),
              el('td', { className: 'ptx-tidied-show' }, ...(path ? [show(path)] : [])),
            ),
          ),
        ),
      );
    const section = (title: string, ...body: Node[]) =>
      el('section', {}, el('h2', { textContent: title }), ...body);
    const hint = (textContent: string) => el('p', { className: 'ptx-hint', textContent });

    const { moved, deleted, written, merged, left, emptyFolders, formerRenderDir } = report;
    const kinds = Object.entries(MOVED).flatMap(([what, [title, text]]) => {
      const files = moved.filter((file) => file.what === what);
      if (files.length === 0) return [];
      const rows = files.map(({ from, to }): [Node, Node, string] => [name(from), name(to), to]);
      return [el('h3', { textContent: title }), hint(text), table(['Before', 'After'], rows)];
    });
    const copies = deleted.filter(({ what }) => what !== 'build-folder');
    const folders = deleted.filter(({ what }) => what === 'build-folder');

    mountEl.replaceChildren(
      el('h1', { textContent: `What Tidying Moved · ${projectName}` }),
      hint(`Tidied ${new Date(report.at).toLocaleString()}.`),
      ...(report.stopped
        ? [
            el('div', {
              className: 'ptx-error',
              role: 'status',
              textContent:
                'Tidying stopped before its end. This page lists what was done until then; everything else is still where it was. To go on, run PalimTeX: Tidy Project Folders.',
            }),
          ]
        : []),
      el(
        'div',
        { className: 'ptx-notice' },
        ...whatWasDeleted(report).map((textContent) => el('div', { textContent })),
      ),
      el(
        'div',
        { className: 'ptx-row' },
        el(
          'span',
          {},
          'The current PDFs are in ',
          name(report.renderDir, true),
          ...(formerRenderDir ? ['. Before, they were in ', name(formerRenderDir, true)] : []),
          '.',
        ),
        show(report.renderDir),
      ),
      section(
        moved.length > 0 ? `Moved (${plural(moved.length, 'file')})` : 'Moved',
        ...(kinds.length > 0 ? kinds : [hint('No file was moved.')]),
      ),
      ...(merged.length > 0
        ? [
            section(
              'Merged PalimTeX Folders',
              ...merged.flatMap(({ from, to, lines, unfinished }) => [
                // One that is not finished is still where it was; its last line says so.
                ...(unfinished
                  ? []
                  : [table(['Before', 'After'], [[name(from, true), name(to, true), to]])]),
                el('ul', {}, ...lines.map((textContent) => el('li', { textContent }))),
              ]),
            ),
          ]
        : []),
      ...(deleted.length > 0
        ? [
            section(
              'Deleted',
              ...(copies.length > 0
                ? [
                    table(
                      ['Deleted', 'The Same File Is Here'],
                      copies.map(({ path, what, keptAt }) => [
                        name(path),
                        keptAt
                          ? name(keptAt)
                          : what === 'copy'
                            ? 'With the other PDFs PalimTeX keeps'
                            : 'Nowhere else: a new one comes with each PDF',
                        keptAt,
                      ]),
                    ),
                  ]
                : []),
              ...(folders.length > 0
                ? [
                    el('h3', { textContent: 'Working Folders of Earlier Builds' }),
                    el('ul', {}, ...folders.map(({ path }) => el('li', {}, name(path, true)))),
                  ]
                : []),
            ),
          ]
        : []),
      ...(written.length > 0
        ? [
            section(
              'Copied Again',
              hint(
                'Current PDFs that were not in their folder, copied there from the ones PalimTeX keeps.',
              ),
              table(
                ['File', 'What It Is'],
                written.map(({ path, document, buildType }) => [
                  name(path),
                  `The newest ${PDF_NAMES[buildType]} of ${document}`,
                  path,
                ]),
              ),
            ),
          ]
        : []),
      ...(left.length > 0
        ? [
            section(
              'Left Where It Was',
              table(
                ['File or Folder', 'Why'],
                left.map((item) => [
                  name(item.path, item.why === 'inner-folder'),
                  whyLeft(item),
                  item.path,
                ]),
              ),
            ),
          ]
        : []),
      ...(emptyFolders.length > 0
        ? [
            section(
              'Empty Folders Removed',
              hint('Nothing was left in them.'),
              el('ul', {}, ...emptyFolders.map((path) => el('li', {}, name(path, true)))),
            ),
          ]
        : []),
    );
  };

  window.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data as TidiedHostToWebviewMessage | undefined;
    if (msg?.type === 'tidied.state') render(msg.state);
  });
  send({ type: 'tidied.ready' });
}
