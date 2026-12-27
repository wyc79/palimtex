/** The Settings page's Reference PDFs section, as drawn; what it shows is worked out in ./references.ts. */
import type { ReferencePdfName, ReferenceProgram } from '@palimtex/core';
import {
  FOUND_BY,
  REFERENCE_STATES,
  listed,
  plural,
  type ReferenceRow,
} from '@palimtex/core/browser';
import { el } from './dom.js';
import type { SettingsReferenceMessage, SettingsReferences } from './protocol.js';

/** What using a reference manager's own folder means, said where it is offered. */
const PROGRAMS: Record<ReferenceProgram, { button: string; says: string }> = {
  zotero: {
    button: 'Use Zotero’s PDFs',
    says: 'Zotero keeps its PDFs on this computer. PalimTeX only reads them there.',
  },
  mendeley: {
    button: 'Use Mendeley’s PDFs',
    says: 'Only papers Mendeley has downloaded to this computer are there, also those of your groups: open a paper in Mendeley once to have it. PalimTeX only reads them there.',
  },
};

/** The groups a person opened, kept while the section is drawn again. */
const opened = new Set<string>();

export function referencesSection(
  references: SettingsReferences,
  send: (msg: SettingsReferenceMessage) => void,
): HTMLElement {
  const button = (text: string, msg: SettingsReferenceMessage, about = text) => {
    const node = el('button', { type: 'button', textContent: text });
    node.setAttribute('aria-label', about);
    node.addEventListener('click', () => send(msg));
    return node;
  };
  const hint = (textContent: string) => el('p', { className: 'ptx-hint', textContent });
  const { sharedFolders, looks } = references;
  return el(
    'section',
    { id: 'ptx-references' },
    el('h2', { textContent: 'Reference PDFs' }),
    hint(
      'The PDFs of the papers you cite, for an agent that checks your citations. PalimTeX only reads them and downloads none.',
    ),
    ...(references.problem
      ? [el('div', { className: 'ptx-error', textContent: references.problem })]
      : []),
    el('h3', { textContent: 'This Paper’s Folder' }),
    hint(
      'Drop PDFs in the folder bib_pdfs. It is in the paper’s folder, so co-authors who share that folder have them too. When PalimTeX makes it, Git leaves the PDFs out.',
    ),
    el('div', { className: 'ptx-row' }, button('Open bib_pdfs', { type: 'settings.openBibPdfs' })),
    el('h3', { textContent: 'Shared Folders' }),
    hint(
      'Used for every paper on this computer, with the folders in them, such as the storage folder of Zotero.',
    ),
    ...sharedFolders.map((folder) =>
      el(
        'div',
        { className: 'ptx-row' },
        el('code', { textContent: folder }),
        button(
          'Remove',
          { type: 'settings.removeReferenceFolder', folder },
          `Remove the shared folder ${folder}`,
        ),
      ),
    ),
    ...(references.offers ?? []).flatMap((program) => [
      el(
        'div',
        { className: 'ptx-row' },
        button(PROGRAMS[program].button, { type: 'settings.useProgramFolder', program }),
      ),
      hint(PROGRAMS[program].says),
    ]),
    el(
      'div',
      { className: 'ptx-row' },
      button('Add Folder…', { type: 'settings.addReferenceFolder' }),
    ),
    hint('PDF text the agent reads goes to the model provider you chose.'),
    ...(looks
      ? paperReferences(references, button, hint)
      : [hint('Which references have a PDF is shown in the PalimTeX app. Here, ask your agent.')]),
  );
}

type Button = (text: string, msg: SettingsReferenceMessage, about?: string) => HTMLElement;

/** Which references of the paper have a PDF; the unsure ones first, as they need an answer. */
function paperReferences(
  { list, looking, hasFolder }: SettingsReferences,
  button: Button,
  hint: (text: string) => HTMLElement,
): HTMLElement[] {
  const heading = el('h3', { textContent: 'This Paper’s References' });
  if (!hasFolder) return [heading, hint('There is no folder with PDFs to look in yet.')];
  const again = button('Look again', { type: 'settings.lookForReferences' }) as HTMLButtonElement;
  again.disabled = looking === true;
  const rows = list?.references ?? [];
  const withPdf = rows.filter(
    ({ state }) => state && !['not_sure', 'no_pdf', 'no_text'].includes(state),
  ).length;
  const said = looking
    ? `Looking for PDFs…${list?.read ? ` ${list.read.pdfs} of ${list.read.of} read` : ''}`
    : !list
      ? ''
      : rows.length === 0
        ? 'This paper’s .bib files have no references.'
        : `${withPdf} of ${plural(rows.length, 'reference')} ${withPdf === 1 ? 'has' : 'have'} a PDF to read.`;
  const inState = (words: string) => rows.filter(({ inWords }) => inWords === words);
  // In the order a person needs them; any others, still being looked for, after.
  const unsure = REFERENCE_STATES.not_sure;
  const states = [...new Set([...Object.values(REFERENCE_STATES), ...rows.map((r) => r.inWords)])];
  return [
    heading,
    el(
      'div',
      { className: 'ptx-row' },
      again,
      el('span', { className: 'ptx-stats', textContent: said }),
    ),
    ...(list?.folders ?? []).flatMap(({ path, problem }) =>
      problem ? [el('div', { className: 'ptx-error', textContent: `${path}: ${problem}` })] : [],
    ),
    ...inState(unsure).map((row) => unsureReference(row, unsure, button)),
    ...states
      .filter((words) => words !== unsure && inState(words).length > 0)
      .map((words) => group(words, inState(words), button)),
    ...refusals(rows, button),
    ...(rows.some(({ foundBy }) => foundBy && foundBy !== 'person')
      ? [
          hint(
            'Is a PDF not the paper? If there is no button to say so, put the right one in bib_pdfs, named after the citation key, and take the wrong one out if it is there.',
          ),
        ]
      : []),
  ];
}

const nameOf = ({ key, title }: ReferenceRow) =>
  el('span', {}, el('code', { textContent: key }), ...(title === key ? [] : [` ${title}`]));

function unsureReference(row: ReferenceRow, words: string, button: Button): HTMLElement {
  const { key, possible = [] } = row;
  return el(
    'div',
    { className: 'ptx-reference' },
    el('div', {}, el('strong', { textContent: words }), ': is this the PDF of ', nameOf(row), '?'),
    ...possible.flatMap(({ path, name, signs }) => [
      el(
        'div',
        { className: 'ptx-row' },
        el('span', { textContent: name, title: path }),
        openButton({ path, name }, button),
        button(
          'Yes',
          { type: 'settings.confirmReference', key, pdf: path },
          `Yes, ${name} is the PDF of ${key}`,
        ),
        ...(possible.length === 1
          ? [button('No', { type: 'settings.confirmReference', key }, `No, ${name} is not ${key}`)]
          : []),
      ),
      el('p', { className: 'ptx-hint', textContent: `${signs.inWords}.` }),
    ]),
    ...(possible.length > 1
      ? [
          el(
            'div',
            { className: 'ptx-row' },
            button('None of these', { type: 'settings.confirmReference', key }),
          ),
        ]
      : []),
  );
}

/** The references in one state, each with its PDF, how that was found and, where a No holds, the No. */
function group(words: string, rows: readonly ReferenceRow[], button: Button): HTMLElement {
  return folded(
    words,
    rows.map((row) => {
      const { key, pdf, signs, foundBy, problem } = row;
      const how = signs?.inWords ?? (foundBy && FOUND_BY[foundBy]);
      return el(
        'div',
        { className: 'ptx-row' },
        nameOf(row),
        ...(pdf ? [openButton(pdf, button)] : []),
        ...(pdf && (signs || foundBy === 'person')
          ? [
              button(
                'This is not the paper',
                { type: 'settings.confirmReference', key },
                `${pdf.name} is not the paper ${key}`,
              ),
            ]
          : []),
        ...[how, problem].flatMap((said) =>
          said ? [el('span', { className: 'ptx-stats', textContent: said })] : [],
        ),
      );
    }),
  );
}

/** What the person said is not the paper, to be taken back. */
function refusals(rows: readonly ReferenceRow[], button: Button): HTMLElement[] {
  const refused = rows.filter((row) => row.refused);
  if (refused.length === 0) return [];
  const lines = refused.map((row) => {
    const pdfs = row.refused!;
    const names = listed(pdfs.map(({ name }) => name));
    return el(
      'div',
      { className: 'ptx-row' },
      nameOf(row),
      el('span', { className: 'ptx-stats', textContent: `is not ${names}` }),
      ...(pdfs.length === 1 ? [openButton(pdfs[0]!, button)] : []),
      button(
        'Take back',
        { type: 'settings.confirmReference', key: row.key, takeBack: true },
        `Take back that ${names} is not ${row.key}`,
      ),
    );
  });
  return [folded('You said it is not the paper', lines)];
}

const openButton = ({ path, name }: ReferencePdfName, button: Button) =>
  button('Open', { type: 'settings.openReferencePdf', path }, `Open ${name}`);

/** Lines under their name and number, opened by the person and kept as they left them. */
function folded(words: string, lines: readonly HTMLElement[]): HTMLElement {
  const details = el(
    'details',
    { className: 'ptx-references', open: opened.has(words) },
    el('summary', { textContent: `${words} (${lines.length})` }),
    ...lines,
  );
  details.addEventListener('toggle', () => {
    if (details.open) opened.add(words);
    else opened.delete(words);
  });
  return details;
}
