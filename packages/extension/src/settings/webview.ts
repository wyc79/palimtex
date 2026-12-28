import './styles.css';
import {
  CHANGE_COLORS,
  type ChangeColor,
  type ChosenColors,
  formatBytes,
  pdfsAndVersions,
  plural,
  putColors,
} from '@palimtex/core/browser';
import { dictationSection, redrawDictation } from './dictation-view.js';
import { el } from './dom.js';
import { referencesSection } from './references-view.js';
import type {
  CheckpointSettingKey,
  DocumentRoleChoice,
  PdfHistoryChoice,
  SettingsArchiveCounts,
  SettingsHostToWebviewMessage,
  SettingsSaving,
  SettingsSideTab,
  SettingsState,
  SettingsWebviewToHostMessage,
  SubmissionProfile,
  TidiedWebviewToHostMessage,
} from './protocol.js';
import { mountTidiedPage } from './tidied-webview.js';

interface VsCodeApiLike {
  postMessage(msg: SettingsWebviewToHostMessage | TidiedWebviewToHostMessage): void;
}
declare function acquireVsCodeApi(): VsCodeApiLike;

const ROLE_OPTIONS: Array<[DocumentRoleChoice, string]> = [
  ['main', 'Main'],
  ['supplement', 'Supplementary'],
  ['none', 'Not tracked'],
];
const HISTORY_OPTIONS: Array<[PdfHistoryChoice, string]> = [
  ['archive', 'Keep versions'],
  ['latest-only', 'Latest only'],
];
const BIBLIOGRAPHY_OPTIONS: Array<[SubmissionProfile['bibliography'], string]> = [
  ['bbl', 'Reference list in the .tex (.bbl)'],
  ['bib', 'One .bib with the cited entries'],
  ['keep', 'The .bib files as they are'],
];
const PLACEMENT_OPTIONS: Array<[SubmissionProfile['figures']['placement'], string]> = [
  ['in-tex', 'In the .tex'],
  ['separate', 'Apart: compilable ones in the .tex, the venue’s files in upload/'],
];
const COLOR_OPTIONS: Array<[SubmissionProfile['figures']['color'], string]> = [
  ['any', 'Any'],
  ['rgb', 'RGB'],
  ['cmyk', 'CMYK'],
];

function select<T extends string>(
  options: Array<[T, string]>,
  value: T,
  label: string,
  onChange: (value: T) => void,
): HTMLSelectElement {
  const box = el('select', { title: label });
  box.setAttribute('aria-label', label);
  for (const [optionValue, text] of options) {
    box.append(
      el('option', { value: optionValue, textContent: text, selected: optionValue === value }),
    );
  }
  box.addEventListener('change', () => onChange(box.value as T));
  return box;
}

function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const id = `f-${Math.random().toString(36).slice(2)}`;
  control.id = id;
  return el(
    'div',
    { className: 'ptx-field' },
    el('label', { htmlFor: id, textContent: label }),
    control,
    ...(hint ? [el('div', { className: 'ptx-hint', textContent: hint })] : []),
  );
}

/** A checkbox with its label on the same line. */
function toggle(label: string, box: HTMLInputElement, hint?: string): HTMLElement {
  return el(
    'div',
    { className: 'ptx-field' },
    el('label', { className: 'ptx-toggle' }, box, label),
    ...(hint ? [el('div', { className: 'ptx-hint', textContent: hint })] : []),
  );
}

/** What is so of where a send goes, beside the choice itself: nothing where there is one place. */
function whereItGoes({
  forOneSend,
  claudeCodeMissing,
}: SettingsState['agent']): string | undefined {
  const said = [
    ...(claudeCodeMissing
      ? ['Claude Code is not installed here, so what you send goes to an agent in the Terminal.']
      : []),
    ...(forOneSend.length > 0
      ? [
          `In Send to Agent’s list you can choose another place for a single send: ${forOneSend.map((name) => `“${name}”`).join(' or ')}.`,
        ]
      : []),
  ];
  return said.join(' ') || undefined;
}

/** PalimTeX Settings page: renders the host's state; every control saves on change. */
export function mountSettingsWebview(mountEl: HTMLElement): void {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : undefined;
  const send = (msg: SettingsWebviewToHostMessage) => vscode?.postMessage(msg);

  const documentsGroup = (state: SettingsState): HTMLElement => {
    const body = el('tbody');
    for (const doc of state.documents) {
      const name = el('td', { className: 'ptx-path' }, el('code', { textContent: doc.path }));
      if (doc.primary) {
        name.append(
          el('span', {
            className: 'ptx-badge',
            textContent: 'default',
            title: 'Used when a command does not name a document',
          }),
        );
      }
      if (doc.note) name.append(el('div', { className: 'ptx-hint', textContent: doc.note }));
      const history = select(HISTORY_OPTIONS, doc.history, `PDF history of ${doc.path}`, (value) =>
        send({ type: 'settings.documentHistory', path: doc.path, history: value }),
      );
      history.disabled = doc.role === 'none';
      const bib = el('td', { className: 'ptx-bib' });
      if (doc.bib.length > 0) bib.append(el('div', { textContent: doc.bib.join(', ') }));
      const connect = el('button', { type: 'button', textContent: 'Add .bib…' });
      connect.disabled = doc.role === 'none';
      connect.addEventListener('click', () =>
        send({ type: 'settings.connectBib', path: doc.path }),
      );
      bib.append(connect);
      body.append(
        el(
          'tr',
          { className: doc.role === 'none' ? 'ptx-untracked' : '' },
          name,
          el(
            'td',
            {},
            select(ROLE_OPTIONS, doc.role, `Role of ${doc.path}`, (value) =>
              send({ type: 'settings.documentRole', path: doc.path, role: value }),
            ),
          ),
          el('td', {}, history),
          bib,
        ),
      );
    }
    return el(
      'div',
      {},
      el('h3', { textContent: 'Documents' }),
      el('p', {
        className: 'ptx-hint',
        textContent:
          'Each tracked document builds its own PDF and history. Supplementary: references such as "Figure S3" in Main documents are checked against it.',
      }),
      el(
        'table',
        { className: 'ptx-documents' },
        el(
          'thead',
          {},
          el(
            'tr',
            {},
            ...['File', 'Role', 'PDF History', 'Bibliography'].map((h) =>
              el('th', { textContent: h }),
            ),
          ),
        ),
        body,
      ),
    );
  };

  const outputGroup = (state: SettingsState): HTMLElement => {
    const change = el('button', { type: 'button', textContent: 'Change…' });
    change.addEventListener('click', () => send({ type: 'settings.changeRenderFolder' }));
    return el(
      'div',
      {},
      el('h3', { textContent: 'Output' }),
      el(
        'div',
        { className: 'ptx-row' },
        el('span', { className: 'ptx-key', textContent: 'Render folder' }),
        el('code', { textContent: state.renderDir }),
        change,
      ),
    );
  };

  /** When the folders were last tidied, with the page of what was moved (KF D129). */
  const tidiedGroup = (tidiedAt: string): HTMLElement => {
    const show = el('button', { type: 'button', textContent: 'Show What Moved' });
    show.dataset.action = 'show-tidied';
    show.addEventListener('click', () => send({ type: 'settings.showTidied' }));
    return el(
      'div',
      {},
      el('h3', { textContent: 'Project Folders' }),
      el(
        'div',
        { className: 'ptx-row' },
        el('span', { className: 'ptx-key', textContent: 'Last tidied' }),
        el('span', { textContent: new Date(tidiedAt).toLocaleString() }),
        show,
      ),
    );
  };

  const notesGroup = (notesFolder: string): HTMLElement => {
    const folder = el('input', { type: 'text', value: notesFolder, spellcheck: false });
    folder.addEventListener('change', () =>
      send({ type: 'settings.notesFolder', folder: folder.value }),
    );
    return el(
      'div',
      {},
      el('h3', { textContent: 'Notes' }),
      field(
        'Folder for new notes',
        folder,
        'A path inside the paper, such as notes; it is made when it is not there. Empty: the “notes” folder if there is one, else beside the main document.',
      ),
    );
  };

  const number = (
    key: 'recentBuilds' | 'dailyTextVersionDays',
    value: number,
  ): HTMLInputElement => {
    const input = el('input', { type: 'number', min: '0', step: '1', value: String(value) });
    input.addEventListener('change', () =>
      send({ type: 'settings.archive', key, value: Number(input.value) }),
    );
    return input;
  };

  /** Why nothing is removed just now, and how to choose; `rulesFound` says it for this paper. */
  const rulesInDoubtText = ({ rulesInDoubt, rulesFound }: SettingsState['archive']): string =>
    rulesInDoubt === 'lost'
      ? 'The rules for what to keep were lost, and these are the usual ones. Nothing is removed until you change one of them or press Clean Up Now.'
      : `${rulesFound ?? 'These rules keep less than the ones last set here.'} Nothing is removed until you set what you want to keep, or press Clean Up Now.`;

  const countsText = (counts: SettingsArchiveCounts): string => {
    const { counting, countError, keptBuilds, keptBytes = 0 } = counts;
    if (keptBuilds === undefined) {
      if (countError) return `The stored PDFs could not be counted: ${countError}`;
      return counting ? 'Counting stored PDFs…' : 'PalimTeX keeps the PDFs it builds.';
    }
    const stored = `${plural(keptBuilds, 'PDF')} · ${formatBytes(keptBytes)}`;
    if (countError) return `${stored} · what can be removed could not be checked: ${countError}`;
    if (counting) return `${stored} · checking what can be removed…`;
    const { removableBuilds = 0, removableBytes = 0, removableOther, keptFor } = counts;
    return (
      stored +
      (removableBuilds > 0
        ? ` · ${removableBuilds} removable (${formatBytes(removableBytes)})`
        : ' · none removable') +
      (removableOther ? ` · also ${removableOther}` : '') +
      (keptFor ? `. ${keptFor}` : '')
    );
  };

  /** Puts the counts into the page as it is shown, so nothing being typed is lost. */
  let showCounts: (counts: SettingsArchiveCounts) => void = () => {};

  const archiveGroup = (state: SettingsState): HTMLElement => {
    const { archive } = state;
    const stats = el('span', { className: 'ptx-stats' });
    stats.setAttribute('role', 'status');
    const ask = el('button', { type: 'button' });
    ask.addEventListener('click', () => {
      showCounts({ counting: true });
      send({ type: 'settings.countArchive' });
    });
    const cleanUp = el('button', { type: 'button', textContent: 'Clean Up Now' });
    cleanUp.addEventListener('click', () => send({ type: 'settings.cleanUpNow' }));
    const held = el('span');
    const putBack = el('button', { type: 'button', textContent: 'Put Back…' });
    putBack.addEventListener('click', () => send({ type: 'settings.putBack' }));
    const empty = el('button', { type: 'button', textContent: 'Empty Now' });
    empty.addEventListener('click', () => send({ type: 'settings.emptyHeld' }));
    const heldRow = el('div', { className: 'ptx-row ptx-held' }, held, putBack, empty);
    // One button at a time: asking for the numbers, then cleaning up what they found.
    showCounts = (counts) => {
      heldRow.hidden = !counts.held;
      if (counts.held) {
        held.textContent = `Removed, not yet deleted: ${pdfsAndVersions(counts.held)} · ${formatBytes(counts.held.bytes)}. They are deleted for good about a month after a cleanup removed them. Until then they can be put back.`;
      }
      stats.textContent = countsText(counts);
      ask.textContent = counts.countError ? 'Try Again' : 'Show How Much Space They Take';
      ask.hidden = Boolean(counts.counting) || counts.removableBuilds !== undefined;
      cleanUp.hidden = !ask.hidden && !archive.rulesInDoubt;
      cleanUp.disabled = !counts.removableBuilds && !counts.removableOther && !archive.rulesInDoubt;
    };
    showCounts(archive);
    return el(
      'div',
      {},
      el('h3', { textContent: 'PDF Archive' }),
      ...(archive.rulesInDoubt
        ? [
            el('p', {
              className: 'ptx-hint',
              textContent: rulesInDoubtText(archive),
            }),
          ]
        : []),
      field(
        'Versions to keep',
        number('recentBuilds', archive.recentBuilds),
        'Per document. Identical rebuilds count once.',
      ),
      field(
        'Cleanup',
        select(
          [
            ['automatic', 'Automatic (after each render)'],
            ['manual', 'Manual'],
          ],
          archive.cleanup,
          'Cleanup',
          (value) => send({ type: 'settings.archive', key: 'cleanup', value }),
        ),
        'Never removed: the latest PDF, pinned PDFs, PDFs open in a viewer, PDFs of checkpoints, and PDFs linked to comments or suggestions.',
      ),
      el('div', { className: 'ptx-row' }, stats, ask, cleanUp),
      heldRow,
    );
  };

  const PDF_NOTES: Record<string, string> = {
    pending: ' (PDF being built)',
    failed: ' (PDF could not be built)',
    missing: ' (PDF missing)',
    none: ' (text only)',
  };

  const checkpointRow = (checkpoint: SettingsState['checkpoints']['list'][number]) => {
    const name = el('input', { type: 'text', value: checkpoint.name });
    name.setAttribute('aria-label', `Name of the checkpoint ${checkpoint.name}`);
    name.addEventListener('change', () => {
      const next = name.value.trim();
      if (!next || next === checkpoint.name) {
        name.value = checkpoint.name;
        return;
      }
      send({
        type: 'settings.renameCheckpoint',
        checkpointId: checkpoint.checkpointId,
        name: next,
      });
    });
    const nameCell = el('td', { className: 'ptx-checkpoint-name' }, name);
    if (checkpoint.kind === 'automatic') {
      nameCell.append(
        el('span', {
          className: 'ptx-badge',
          textContent: 'Automatic',
          title:
            'Removed when there are more automatic checkpoints than you keep, unless you Keep it',
        }),
      );
    }
    if (checkpoint.note)
      nameCell.append(el('div', { className: 'ptx-hint', textContent: checkpoint.note }));
    const saved = new Date(checkpoint.createdAt);
    const documents = el(
      'td',
      { className: 'ptx-path' },
      ...checkpoint.documents.map((doc) =>
        el('div', {}, el('code', { textContent: doc.rootTex }), PDF_NOTES[doc.pdf] ?? ''),
      ),
    );
    const actions = el('td', { className: 'ptx-checkpoint-actions' });
    if (checkpoint.kind === 'automatic') {
      const keep = el('button', {
        type: 'button',
        textContent: 'Keep',
        title: 'Keep it as your own: never removed automatically',
      });
      keep.addEventListener('click', () =>
        send({ type: 'settings.keepCheckpoint', checkpointId: checkpoint.checkpointId }),
      );
      actions.append(keep);
    }
    const remove = el('button', { type: 'button', textContent: 'Delete' });
    remove.addEventListener('click', () =>
      send({ type: 'settings.deleteCheckpoint', checkpointId: checkpoint.checkpointId }),
    );
    actions.append(remove);
    return el(
      'tr',
      {},
      nameCell,
      el('td', { textContent: saved.toLocaleString(), title: checkpoint.createdAt }),
      documents,
      actions,
    );
  };

  const textVersionsGroup = (state: SettingsState): HTMLElement => {
    const { checkpoints } = state;
    const setting = (key: CheckpointSettingKey, value: number, min: number) => {
      const input = el('input', {
        type: 'number',
        min: String(min),
        step: '1',
        value: String(value),
      });
      input.addEventListener('change', () =>
        send({ type: 'settings.checkpointSetting', key, value: Number(input.value) }),
      );
      return input;
    };
    const list =
      checkpoints.list.length > 0
        ? el(
            'table',
            { className: 'ptx-checkpoints' },
            el(
              'thead',
              {},
              el(
                'tr',
                {},
                ...['Checkpoint', 'Saved', 'Documents', ''].map((h) =>
                  el('th', { textContent: h }),
                ),
              ),
            ),
            el('tbody', {}, ...checkpoints.list.map(checkpointRow)),
          )
        : el('p', {
            className: 'ptx-hint',
            textContent:
              'No checkpoints yet. Add one with PalimTeX: Add Checkpoint… or with Save as checkpoint in PDF View’s History.',
          });
    return el(
      'div',
      {},
      el('h3', { textContent: 'Text Versions' }),
      field(
        'Daily text versions (days)',
        number('dailyTextVersionDays', state.archive.dailyTextVersionDays),
        "Keeps each document's text and figures as they were at the end of each day you edited " +
          'it, for this many days back from the last day you worked on the paper. ' +
          'Rebuild any of them from PDF View’s History.',
      ),
      field(
        'Automatic checkpoint after (days away)',
        setting('automaticAfterDays', checkpoints.automaticAfterDays, 0),
        'When you come back after this many days without a new text version, the text as you left it is kept as a checkpoint, with its PDF. 0: never.',
      ),
      field(
        'Automatic checkpoints to keep',
        setting('automaticKept', checkpoints.automaticKept, 1),
        'The oldest automatic checkpoint goes when there are more. One you rename or Keep is yours and stays.',
      ),
      el('p', {
        className: 'ptx-hint',
        textContent:
          "Checkpoints keep every document's text, figures and Original PDF until you delete them.",
      }),
      list,
    );
  };

  const submissionGroup = (state: SettingsState): HTMLElement => {
    // Edits change this copy; each one sends the whole list, which the host checks and saves.
    const profiles: SubmissionProfile[] = state.submission.profiles.map((profile) => ({
      ...profile,
      figures: { ...profile.figures, types: [...profile.figures.types] },
    }));
    const save = () => send({ type: 'settings.submissionProfiles', profiles });
    const card = (profile: SubmissionProfile, index: number): HTMLElement => {
      const text = (value: string, onChange: (value: string) => void) => {
        const input = el('input', { type: 'text', value });
        input.addEventListener('change', () => {
          onChange(input.value.trim());
          save();
        });
        return input;
      };
      const dpi = el('input', {
        type: 'number',
        min: '0',
        step: '1',
        value: String(profile.figures.minDpi),
      });
      dpi.addEventListener('change', () => {
        profile.figures.minDpi = Number(dpi.value);
        save();
      });
      const exportButton = el('button', { type: 'button', textContent: 'Export…' });
      exportButton.addEventListener('click', () =>
        send({ type: 'settings.exportSubmission', profile: profile.name }),
      );
      const remove = el('button', { type: 'button', textContent: 'Remove' });
      remove.disabled = profiles.length === 1;
      remove.addEventListener('click', () => {
        profiles.splice(index, 1);
        save();
      });
      return el(
        'div',
        { className: 'ptx-profile' },
        field(
          'Name',
          text(profile.name, (value) => (profile.name = value)),
          'Names the folder: submission/<name>-<date>/',
        ),
        field(
          '.tex files',
          select(
            [
              ['one', 'One .tex (\\input and \\include put in)'],
              ['apart', 'As in the project'],
            ],
            profile.singleTex ? 'one' : 'apart',
            '.tex files',
            (value) => {
              profile.singleTex = value === 'one';
              save();
            },
          ),
        ),
        field(
          'Bibliography',
          select(BIBLIOGRAPHY_OPTIONS, profile.bibliography, 'Bibliography', (value) => {
            profile.bibliography = value;
            save();
          }),
          'biblatex lists cannot go into the .tex: they get the one .bib instead.',
        ),
        field(
          'Figure types',
          text(profile.figures.types.join(', '), (value) => {
            profile.figures.types = value
              .split(',')
              .map((type) => type.trim())
              .filter(Boolean);
          }),
          'File extensions the venue accepts, e.g. tif, eps, pdf.',
        ),
        field('Minimum dpi', dpi, 'For raster figures; 0: none. Vector figures have no dpi.'),
        field(
          'Colour',
          select(COLOR_OPTIONS, profile.figures.color, 'Colour', (value) => {
            profile.figures.color = value;
            save();
          }),
        ),
        field(
          'Figure placement',
          select(PLACEMENT_OPTIONS, profile.figures.placement, 'Figure placement', (value) => {
            profile.figures.placement = value;
            save();
          }),
          'Apart for formats TeX cannot include (TIFF): the copy still compiles, and the files to upload are checked.',
        ),
        field(
          'Figure names',
          text(profile.figures.naming, (value) => (profile.figures.naming = value)),
          '{n}: the number in order of first use; {name}: the file’s own name.',
        ),
        el('div', { className: 'ptx-row' }, exportButton, remove),
      );
    };
    const add = el('button', { type: 'button', textContent: 'Add Profile' });
    add.addEventListener('click', () => send({ type: 'settings.addSubmissionProfile' }));
    return el(
      'div',
      {},
      el('h3', { textContent: 'Submission Profiles' }),
      el('p', {
        className: 'ptx-hint',
        textContent:
          'What each venue asks for. Export Submission Copy writes submission/<profile>-<date>/ beside the project, checks the figures against the profile and compares the copy’s PDF with the Original. PalimTeX records and checks; it never converts figures: your agent fixes them from their source.' +
          (state.submission.recorded
            ? ''
            : ' The default profile is not saved until you change it.'),
      }),
      ...profiles.map(card),
      el('div', { className: 'ptx-row' }, add),
    );
  };

  /** Whether agents may decide when a person tells them to, and why it is off when nobody chose. */
  const agentDecisionsGroup = ({ agentDecisions }: SettingsState): HTMLElement => {
    const { chosen, why, removes } = agentDecisions;
    const label = 'Agents may accept, reject and close suggestions when a person tells them to';
    const choice = select<'' | 'allowed' | 'off'>(
      [
        ...(chosen ? [] : [['', 'Off until you choose'] as ['', string]]),
        ['allowed', 'Allowed'],
        ['off', 'Off'],
      ],
      chosen ?? '',
      label,
      (value) => {
        // Only what the page has named goes from the file.
        if (value) send({ type: 'settings.agentDecisions', value, removes });
      },
    );
    choice.dataset.action = 'agent-decisions';
    return el(
      'div',
      { id: 'ptx-agent-decisions' },
      el('h3', { textContent: 'Agents’ Decisions' }),
      ...(why ? [el('p', { className: 'ptx-notice', textContent: why })] : []),
      field(
        label,
        choice,
        'Allowed: an agent does it only when a person tells it to, also putting a kept text back into its file, and it is always recorded as the agent’s decision, on whose instruction, with the instruction’s words. Off: only people decide; agents can still comment and suggest.',
      ),
    );
  };

  /** The paper's settings cannot be read: why, and looking again. */
  const renderNotRead = (projectName: string, why: string) => {
    const again = el('button', { type: 'button', textContent: 'Try Again' });
    again.addEventListener('click', () => send({ type: 'settings.ready' }));
    mountEl.replaceChildren(
      el('h1', { textContent: `PalimTeX Settings · ${projectName}` }),
      el('div', { className: 'ptx-error', textContent: why }),
      el('div', { className: 'ptx-row' }, again),
    );
  };

  const fixedGroup = (state: SettingsState): HTMLElement =>
    el(
      'div',
      {},
      el('h3', { textContent: 'Set at Project Creation' }),
      el(
        'div',
        { className: 'ptx-row' },
        el('span', { className: 'ptx-key', textContent: 'Git' }),
        el('span', {
          textContent:
            state.fixed.gitPolicy === 'ignore-all' ? 'palimtex/ ignored' : 'History tracked',
        }),
      ),
    );

  const userSection = (state: SettingsState): HTMLElement => {
    const { personal } = state;
    const name = el('input', {
      type: 'text',
      value: personal.displayName,
      placeholder: personal.usualName,
    });
    name.addEventListener('change', () => {
      if (name.value.trim()) send({ type: 'settings.displayName', name: name.value });
      else name.value = personal.displayName;
    });
    const { nameHere: here, nameProblem } = personal;
    const useFree = el('button', {
      type: 'button',
      textContent: `Use “${nameProblem?.free}” in this paper`,
    });
    useFree.addEventListener('click', () =>
      send({ type: 'settings.displayName', name: nameProblem!.free, onlyHere: true }),
    );
    const checkbox = (key: 'autoRefreshProposedPdf' | 'allowShellEscape', checked: boolean) => {
      const box = el('input', { type: 'checkbox', checked });
      box.addEventListener('change', () =>
        send({ type: 'settings.personal', key, value: box.checked }),
      );
      return box;
    };
    const openAll = el('button', { type: 'button', textContent: 'Open in VS Code Settings' });
    openAll.addEventListener('click', () => send({ type: 'settings.openVsCodeSettings' }));
    return el(
      'section',
      {},
      el('h2', { textContent: 'User Settings' }),
      el('p', { className: 'ptx-hint', textContent: 'Not saved to the project folder.' }),
      field(
        'Display name',
        name,
        'Shown on what you write, in every paper. What you wrote on this computer before gets it too.',
      ),
      ...(here
        ? [
            el('p', {
              className: 'ptx-hint',
              textContent: `In this paper you are “${here}”, as another computer has “${personal.usualName}” in it. A new display name takes its place.`,
            }),
          ]
        : []),
      ...(nameProblem
        ? [
            el(
              'div',
              { className: 'ptx-name-problem', role: 'status' },
              el('p', { textContent: nameProblem.say }),
              useFree,
            ),
          ]
        : []),
      field(
        'PDF viewer',
        select(
          [
            ['builtin', 'PalimTeX PDF View'],
            ['external', 'System default'],
          ],
          personal.pdfOpenMode,
          'PDF viewer',
          (value) => send({ type: 'settings.personal', key: 'pdfOpenMode', value }),
        ),
      ),
      toggle(
        'Auto-refresh Proposed PDF',
        checkbox('autoRefreshProposedPdf', personal.autoRefreshProposedPdf),
        'Rebuilds the Proposed PDF after every suggestion change. Off: PDF View says when it is outdated, and Recompile PDF rebuilds it.',
      ),
      toggle(
        'Allow shell escape',
        checkbox('allowShellEscape', personal.allowShellEscape),
        'LaTeX Workshop recipes in trusted workspaces only. Lets LaTeX run external programs.',
      ),
      // The app has no other page of settings to open.
      ...(state.inApp ? [] : [el('div', { className: 'ptx-row' }, openAll)]),
    );
  };

  /** Where Send to Agent goes, and how it starts there (KF D128). */
  const agentSection = ({ agent }: SettingsState): HTMLElement => {
    const command = el('input', {
      type: 'text',
      value: agent.command,
      placeholder: 'claude',
      spellcheck: false,
    });
    command.addEventListener('change', () =>
      send({ type: 'settings.personal', key: 'agentCommand', value: command.value.trim() }),
    );
    const newSession = el('input', { type: 'checkbox', checked: agent.newSession === true });
    newSession.addEventListener('change', () =>
      send({
        type: 'settings.personal',
        key: 'app.agentRounds',
        value: newSession.checked ? 'new' : 'continue',
      }),
    );
    const section = el(
      'section',
      { id: 'ptx-agent' },
      el('h2', { textContent: 'Agent' }),
      el('p', { className: 'ptx-hint', textContent: 'Not saved to the project folder.' }),
      field(
        'Send to Agent goes to',
        select(
          agent.choices.map(({ id, name }): [typeof id, string] => [id, name]),
          agent.launch,
          'Send to Agent goes to',
          (value) => send({ type: 'settings.personal', key: 'agentLaunch', value }),
        ),
        whereItGoes(agent),
      ),
      field(
        'Command that starts an agent in the Terminal',
        command,
        'For example claude or codex. It is given what you send as its first message.',
      ),
    );
    if (agent.newSession !== undefined) {
      section.append(
        toggle(
          'Start a new session with each send',
          newSession,
          'Off: the agent goes on in the session it has, and remembers what was said there.',
        ),
      );
    }
    return section;
  };

  /** The colours of changes, comments and to-dos, each to be changed and put back (KF D132). */
  const colorsSection = (chosen: ChosenColors): HTMLElement => {
    const row = (name: ChangeColor): HTMLElement => {
      const { label, usual, css } = CHANGE_COLORS[name];
      const color = el('input', { type: 'color', value: chosen[name] ?? usual });
      color.dataset.color = name;
      // Seen on the page while it is being chosen, and saved once it is.
      color.addEventListener('input', () =>
        document.documentElement.style.setProperty(css, color.value),
      );
      color.addEventListener('change', () =>
        send({ type: 'settings.colors', colors: { ...chosen, [name]: color.value } }),
      );
      const reset = el('button', { type: 'button', textContent: 'Reset' });
      reset.setAttribute('aria-label', `Reset: ${label}`);
      reset.dataset.reset = name;
      reset.disabled = chosen[name] === undefined;
      reset.addEventListener('click', () =>
        send({ type: 'settings.colors', colors: { ...chosen, [name]: undefined } }),
      );
      return el('div', { className: 'ptx-row ptx-color' }, el('label', {}, color, label), reset);
    };
    const words = (kind: 'person' | 'agent', added: string, deleted: string) =>
      el(
        'span',
        { className: `ptx-by-${kind}` },
        el('del', { textContent: deleted }),
        ' ',
        el('ins', { textContent: added }),
      );
    return el(
      'section',
      { id: 'ptx-colors' },
      el('h2', { textContent: 'Colours' }),
      el('p', {
        className: 'ptx-hint',
        textContent:
          'In the document, on the PDF and in the review list, for every paper you open. Only you see them so. A co-author’s changes have a person’s colours, with their name.',
      }),
      ...(Object.keys(CHANGE_COLORS) as ChangeColor[]).map(row),
      el(
        'p',
        { className: 'ptx-color-sample' },
        'A person writes that the ',
        words('person', 'new', 'old'),
        ' method is ',
        words('agent', 'faster', 'more fast'),
        '.',
      ),
    );
  };

  /** Layout: the tabs of the desktop app's right side, which and in which order (the app only). */
  const layoutSection = (tabs: SettingsSideTab[]): HTMLElement => {
    const save = (next: SettingsSideTab[]) =>
      send({ type: 'settings.sideTabs', tabs: next.map(({ id, on }) => ({ id, on })) });
    const row = (tab: SettingsSideTab, index: number): HTMLElement => {
      const box = el('input', { type: 'checkbox', checked: tab.on, disabled: tab.always === true });
      box.addEventListener('change', () =>
        save(tabs.map((other) => (other === tab ? { ...tab, on: box.checked } : other))),
      );
      const move = (label: string, by: -1 | 1) => {
        const button = el('button', { type: 'button', textContent: label });
        button.setAttribute('aria-label', `${label}: ${tab.label}`);
        button.dataset.move = `${tab.id}:${by}`;
        button.disabled = tabs[index + by] === undefined;
        button.addEventListener('click', () => {
          const next = tabs.filter((other) => other !== tab);
          next.splice(index + by, 0, tab);
          save(next);
        });
        return button;
      };
      return el(
        'div',
        { className: 'ptx-row ptx-side-tab' },
        el('label', {}, box, tab.label),
        move('Up', -1),
        move('Down', 1),
        ...(tab.always
          ? [el('span', { className: 'ptx-stats', textContent: 'Always shown' })]
          : []),
      );
    };
    return el(
      'section',
      {},
      el('h2', { textContent: 'Layout' }),
      el('p', { className: 'ptx-hint', textContent: 'The same for every paper you open.' }),
      el('h3', { textContent: 'Tabs on the Right Side' }),
      el('p', {
        className: 'ptx-hint',
        textContent:
          'Which tabs there are; the top one is on the left. One that is off still comes up when something needs it, such as Terminal when you send there, until the window closes. A right click on the tabs offers the same.',
      }),
      ...tabs.map(row),
    );
  };

  /** Saving: whether what is typed is saved by itself, and how often (the app only). */
  const savingSection = (saving: SettingsSaving): HTMLElement => {
    const on = el('input', { type: 'checkbox', checked: saving.on });
    const minutes = el('input', {
      type: 'number',
      min: '1',
      max: '60',
      step: '1',
      value: String(saving.minutes),
      disabled: !saving.on,
    });
    const save = () =>
      send({
        type: 'settings.saving',
        saving: { on: on.checked, minutes: Number(minutes.value) },
      });
    on.addEventListener('change', save);
    minutes.addEventListener('change', save);
    return el(
      'section',
      {},
      el('h2', { textContent: 'Saving' }),
      el('p', { className: 'ptx-hint', textContent: 'The same for every paper you open.' }),
      toggle(
        'Save by itself',
        on,
        'What you type is saved when you click somewhere else or go to another view or window. Undo still takes it back. Off: it is saved only when you save it. Comments, suggestions and what you accept or reject are always saved at once.',
      ),
      field(
        'While you go on typing, save every (minutes)',
        minutes,
        'A whole number from 1 to 60.',
      ),
    );
  };

  /** TeX is missing, so PDFs cannot be rendered, with where to get it (the app only, KF D119). */
  const texNotice = (tex: NonNullable<SettingsState['tex']>): HTMLElement => {
    const download = el('button', { type: 'button', textContent: `Download ${tex.name}` });
    download.dataset.action = 'download-tex';
    download.addEventListener('click', () => send({ type: 'settings.openTexDownload' }));
    return el(
      'div',
      { className: 'ptx-tex' },
      el('strong', { textContent: 'PDFs cannot be rendered: TeX is not installed' }),
      el('p', {
        textContent: `PalimTeX renders PDFs with latexmk, which comes with ${tex.name}. After installing it, quit and reopen PalimTeX.`,
      }),
      el('div', { className: 'ptx-row' }, download),
    );
  };

  const render = (state: SettingsState) => {
    putColors(document.documentElement.style, state.colors);
    // Up or Down pressed again goes on with the same tab.
    const moving = (document.activeElement as HTMLElement | null)?.dataset.move;
    mountEl.replaceChildren(
      el('h1', { textContent: `PalimTeX Settings · ${state.projectName}` }),
      ...(state.tex ? [texNotice(state.tex)] : []),
      el('p', { className: 'ptx-hint', textContent: 'Changes apply immediately.' }),
      ...(state.error ? [el('div', { className: 'ptx-error', textContent: state.error })] : []),
      ...(state.notice ? [el('div', { className: 'ptx-notice', textContent: state.notice })] : []),
      el(
        'section',
        {},
        el('h2', { textContent: 'Project Settings' }),
        el('p', {
          className: 'ptx-hint',
          textContent:
            'Saved to palimtex/config.json. Shared with collaborators, agents and the CLI.',
        }),
        documentsGroup(state),
        outputGroup(state),
        ...(state.tidiedAt ? [tidiedGroup(state.tidiedAt)] : []),
        ...(state.notesFolder === undefined ? [] : [notesGroup(state.notesFolder)]),
        archiveGroup(state),
        textVersionsGroup(state),
        submissionGroup(state),
        agentDecisionsGroup(state),
        fixedGroup(state),
      ),
      agentSection(state),
      ...(state.references ? [referencesSection(state.references, send)] : []),
      userSection(state),
      colorsSection(state.colors),
      ...(state.dictation ? [dictationSection(state.dictation, send)] : []),
      ...(state.saving ? [savingSection(state.saving)] : []),
      ...(state.sideTabs ? [layoutSection(state.sideTabs)] : []),
    );
    if (moving) {
      mountEl.querySelector<HTMLElement>(`[data-move="${CSS.escape(moving)}"]`)?.focus();
    }
  };

  window.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data as SettingsHostToWebviewMessage | undefined;
    if (msg?.type === 'settings.state') render(msg.state);
    else if (msg?.type === 'settings.notRead') renderNotRead(msg.projectName, msg.why);
    else if (msg?.type === 'settings.archiveCounts') showCounts(msg.counts);
    else if (msg?.type === 'settings.references') {
      // This section alone: what is typed elsewhere on the page stays.
      document
        .getElementById('ptx-references')
        ?.replaceWith(referencesSection(msg.references, send));
    } else if (msg?.type === 'settings.dictation') {
      redrawDictation(msg.dictation, send);
    } else if (msg?.type === 'settings.goTo') {
      document.getElementById(`ptx-${msg.section}`)?.scrollIntoView();
    }
  });
  mountEl.replaceChildren(el('p', { className: 'ptx-hint', textContent: 'Loading…' }));
  send({ type: 'settings.ready' });
}

if (typeof document !== 'undefined') {
  const app = document.getElementById('app') ?? document.body;
  if (app.dataset.page === 'tidied') {
    const vscode = acquireVsCodeApi();
    mountTidiedPage(app, (msg) => vscode.postMessage(msg));
  } else mountSettingsWebview(app);
}
