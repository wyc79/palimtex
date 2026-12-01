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
  ['latest-only', 'Latest only'],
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

  const archiveGroup = (state: SettingsState): HTMLElement => {
    const { archive } = state;
    const number = (key: 'recentBuilds' | 'dailyCanonicalDays', value: number) => {
      const input = el('input', { type: 'number', min: '0', step: '1', value: String(value) });
      input.addEventListener('change', () =>
        send({ type: 'settings.archive', key, value: Number(input.value) }),
      );
      return input;
    };
    const cleanUp = el('button', { type: 'button', textContent: 'Clean Up Now' });
    cleanUp.disabled = archive.removableBuilds === 0;
    cleanUp.addEventListener('click', () => send({ type: 'settings.cleanUpNow' }));
    return el(
      'div',
      {},
      el('h3', { textContent: 'PDF Archive' }),
      field(
        'Versions to keep',
        number('recentBuilds', archive.recentBuilds),
        'Per document. Identical rebuilds count once.',
      ),
      field(
        'Daily snapshots (days)',
        number('dailyCanonicalDays', archive.dailyCanonicalDays),
        'Keeps one Original PDF per day for this many days.',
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
        'Never removed: the latest PDF, pinned PDFs, PDFs open in a viewer, and PDFs linked to comments or suggestions.',
      ),
      el(
        'div',
        { className: 'ptx-row' },
        el('span', {
          className: 'ptx-stats',
          textContent:
            `${archive.keptBuilds} PDF${archive.keptBuilds === 1 ? '' : 's'} · ${formatBytes(archive.keptBytes)}` +
            (archive.removableBuilds > 0
              ? ` · ${archive.removableBuilds} removable (${formatBytes(archive.removableBytes)})`
              : ' · none removable'),
        }),
        cleanUp,
      ),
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
        el('span', { className: 'ptx-key', textContent: 'History storage' }),
        el('span', {
          textContent:
            state.fixed.historyMode === 'per-user' ? 'Per-user files' : 'Single shared file',
        }),
      ),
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
      el('h2', { textContent: 'User Settings' }),
      el('p', { className: 'ptx-hint', textContent: 'Not saved to the project folder.' }),
      field(
        'Author name',
        name,
        `Shown on your comments and suggestions. Default: ${personal.authorFallback}`,
      ),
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
        'Rebuilds the Proposed PDF when suggestions change.',
      ),
      toggle(
        'Allow shell escape',
        checkbox('allowShellEscape', personal.allowShellEscape),
        'LaTeX Workshop recipes in trusted workspaces only. Lets LaTeX run external programs.',
      ),
      field(
        'History storage for new projects',
        select(
          [
            ['per-user', 'Per-user files (Google Drive, Box, Git)'],
            ['single', 'Single shared file'],
          ],
          personal.historyMode,
          'History storage for new projects',
          (value) => send({ type: 'settings.personal', key: 'historyMode', value }),
        ),
      ),
      el('div', { className: 'ptx-row' }, openAll),
    );
  };

  const render = (state: SettingsState) => {
    mountEl.replaceChildren(
      el('h1', { textContent: `PalimTeX Settings · ${state.projectName}` }),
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
        archiveGroup(state),
        fixedGroup(state),
      ),
      userSection(state),
    );
  };

  window.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data as SettingsHostToWebviewMessage | undefined;
    if (msg?.type === 'settings.state') render(msg.state);
  });
  mountEl.replaceChildren(el('p', { className: 'ptx-hint', textContent: 'Loading…' }));
  send({ type: 'settings.ready' });
}

if (typeof document !== 'undefined') {
  mountSettingsWebview(document.getElementById('app') ?? document.body);
}
