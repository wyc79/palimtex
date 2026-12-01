import './styles.css';
import type {
  DocumentRoleChoice,
  PdfHistoryChoice,
  SettingsHostToWebviewMessage,
  SettingsState,
  SettingsWebviewToHostMessage,
} from './protocol.js';

interface VsCodeApiLike {
  postMessage(msg: SettingsWebviewToHostMessage): void;
}
declare function acquireVsCodeApi(): VsCodeApiLike;

const ROLE_OPTIONS: Array<[DocumentRoleChoice, string]> = [
  ['main', 'Main'],
  ['supplement', 'Supplementary'],
  ['none', 'Not tracked'],
];
const HISTORY_OPTIONS: Array<[PdfHistoryChoice, string]> = [
  ['archive', 'Keep versions'],
  ['latest-only', 'Latest PDF only'],
];

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of children) node.append(child);
  return node;
}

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

/** PalimTeX Settings page: renders the host's state; every control saves on change. */
export function mountSettingsWebview(mountEl: HTMLElement): void {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : undefined;
  const send = (msg: SettingsWebviewToHostMessage) => vscode?.postMessage(msg);

  const documentsSection = (state: SettingsState): HTMLElement => {
    const body = el('tbody');
    for (const doc of state.documents) {
      const name = el('td', { className: 'ptx-path' }, el('code', { textContent: doc.path }));
      if (doc.primary) {
        name.append(
          el('span', {
            className: 'ptx-badge',
            textContent: 'primary',
            title: 'Built by default when a command does not name a document',
          }),
        );
      }
      if (doc.note) name.append(el('div', { className: 'ptx-hint', textContent: doc.note }));
      const history = select(HISTORY_OPTIONS, doc.history, `PDF history for ${doc.path}`, (value) =>
        send({ type: 'settings.documentHistory', path: doc.path, history: value }),
      );
      history.disabled = doc.role === 'none';
      const bib = el('td', { className: 'ptx-bib' });
      if (doc.bib.length > 0) bib.append(el('div', { textContent: doc.bib.join(', ') }));
      const connect = el('button', { type: 'button', textContent: 'Connect .bib…' });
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
          'Each main or supplementary document builds its own PDF with its own history. A supplement differs in one way: typed numbers like "Supplementary Figure S3" in a main document are checked against it.',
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
            ...['File', 'Role', 'PDF history', 'Bibliography'].map((h) =>
              el('th', { textContent: h }),
            ),
          ),
        ),
        body,
      ),
    );
  };

  const archiveSection = (state: SettingsState): HTMLElement => {
    const { archive } = state;
    const number = (key: 'recentBuilds' | 'dailyCanonicalDays', value: number) => {
      const input = el('input', { type: 'number', min: '0', step: '1', value: String(value) });
      input.addEventListener('change', () =>
        send({ type: 'settings.archive', key, value: Number(input.value) }),
      );
      return input;
    };
    const cleanUp = el('button', { type: 'button', textContent: 'Clean up now' });
    cleanUp.disabled = archive.removableBuilds === 0;
    cleanUp.addEventListener('click', () => send({ type: 'settings.cleanUpNow' }));
    return el(
      'div',
      {},
      el('h3', { textContent: 'PDF archive' }),
      field(
        'Recent versions kept per document',
        number('recentBuilds', archive.recentBuilds),
        'Rebuilds of identical text count as one version.',
      ),
      field(
        'Days with one Original PDF kept per day',
        number('dailyCanonicalDays', archive.dailyCanonicalDays),
      ),
      field(
        'Remove old PDFs',
        select(
          [
            ['automatic', 'Automatically after each render'],
            ['manual', 'Only when I click Clean up'],
          ],
          archive.cleanup,
          'Remove old PDFs',
          (value) => send({ type: 'settings.archive', key: 'cleanup', value }),
        ),
        'Always kept: the latest build, the versions above, pinned builds, builds open in a viewer, and builds linked to comments or suggestions.',
      ),
      el(
        'div',
        { className: 'ptx-row' },
        el('span', {
          className: 'ptx-stats',
          textContent:
            `${archive.keptBuilds} archived PDF(s), ${formatBytes(archive.keptBytes)}` +
            (archive.removableBuilds > 0
              ? ` · ${archive.removableBuilds} can be removed (${formatBytes(archive.removableBytes)})`
              : ' · nothing to remove'),
        }),
        cleanUp,
      ),
    );
  };

  const personalSection = (state: SettingsState): HTMLElement => {
    const { personal } = state;
    const name = el('input', {
      type: 'text',
      value: personal.authorName,
      placeholder: personal.authorFallback,
    });
    name.addEventListener('change', () =>
      send({ type: 'settings.personal', key: 'authorName', value: name.value.trim() }),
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
      el('h2', { textContent: 'You, on this computer' }),
      el('p', {
        className: 'ptx-hint',
        textContent: 'Your VS Code settings. They are not saved in the project.',
      }),
      field(
        'Your name on comments and suggestions',
        name,
        `Empty: "${personal.authorFallback}" is used.`,
      ),
      field(
        'Open rendered PDFs in',
        select(
          [
            ['builtin', 'PalimTeX PDF View'],
            ['external', 'Your system PDF viewer'],
          ],
          personal.pdfOpenMode,
          'Open rendered PDFs in',
          (value) => send({ type: 'settings.personal', key: 'pdfOpenMode', value }),
        ),
      ),
      toggle(
        'Refresh the Proposed PDF when suggestions change',
        checkbox('autoRefreshProposedPdf', personal.autoRefreshProposedPdf),
      ),
      toggle(
        'Allow shell escape in LaTeX Workshop recipes',
        checkbox('allowShellEscape', personal.allowShellEscape),
        'Lets LaTeX run programs. Only applies in trusted workspaces.',
      ),
      field(
        'History storage for projects you set up',
        select(
          [
            ['per-user', 'One file per person (for Google Drive, Box, Git)'],
            ['single', 'One shared file'],
          ],
          personal.historyMode,
          'History storage for projects you set up',
          (value) => send({ type: 'settings.personal', key: 'historyMode', value }),
        ),
      ),
      el('div', { className: 'ptx-row' }, openAll),
    );
  };

  const render = (state: SettingsState) => {
    const changeFolder = el('button', { type: 'button', textContent: 'Change…' });
    changeFolder.addEventListener('click', () => send({ type: 'settings.changeRenderFolder' }));
    mountEl.replaceChildren(
      el('h1', { textContent: `PalimTeX Settings · ${state.projectName}` }),
      ...(state.error ? [el('div', { className: 'ptx-error', textContent: state.error })] : []),
      ...(state.notice ? [el('div', { className: 'ptx-notice', textContent: state.notice })] : []),
      el(
        'section',
        {},
        el('h2', { textContent: 'This project' }),
        el('p', {
          className: 'ptx-hint',
          textContent:
            'Saved in palimtex/config.json, so the CLI, agents and collaborators use them too. Changes save at once.',
        }),
        documentsSection(state),
        el('h3', { textContent: 'Rendered PDFs' }),
        el(
          'div',
          { className: 'ptx-row' },
          el('span', {}, 'Render folder: ', el('code', { textContent: state.renderDir })),
          changeFolder,
        ),
        archiveSection(state),
        el('h3', { textContent: 'Set when the project was created' }),
        el('div', {
          className: 'ptx-fixed',
          textContent: `History storage: ${state.fixed.historyMode === 'per-user' ? 'one file per person' : 'one shared file'} · Git: ${state.fixed.gitPolicy === 'ignore-all' ? 'palimtex/ ignored' : 'history tracked'}`,
        }),
      ),
      personalSection(state),
    );
  };

  window.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data as SettingsHostToWebviewMessage | undefined;
    if (msg?.type === 'settings.state') render(msg.state);
  });
  mountEl.replaceChildren(el('p', { className: 'ptx-hint', textContent: 'Loading settings…' }));
  send({ type: 'settings.ready' });
}

if (typeof document !== 'undefined') {
  mountSettingsWebview(document.getElementById('app') ?? document.body);
}
