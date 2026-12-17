/**
 * The workbench: the window's own page. It lays out the window, connects to this window's
 * extension host, and answers the host's requests (show this editor, this message, this quick
 * pick) with the pieces in this folder. Without a folder it shows the welcome page.
 */
import { commandLabel, menuGroups, type Contributions } from '../shared/contributions.js';
import { chordLabel, normalizeChord, type KeyPress } from '../shared/keybindings.js';
import {
  HostMethods,
  WorkbenchMethods,
  type AppInfo,
  type DocUpdatesParams,
  type GroupTarget,
  type HostReadyParams,
  type MenuItemDto,
  type MessageParams,
  type OpenTextParams,
  type ProgressReportParams,
  type ProgressStartParams,
  type ProjectDocumentsDto,
  type QuickInputState,
  type QuickItemDto,
  type RangeDto,
  type SelectionDto,
  type TabsStateDto,
  type TerminalCreateParams,
  type UriDto,
  type WebviewCreateParams,
  type WebviewHtmlParams,
  type WebviewOptionsDto,
} from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { whenHolds, type ContextValue } from '../shared/when.js';
import { connectHost, native } from './bridge.js';
import { CommandService, ContextKeys, KeybindingService } from './commands.js';
import { h } from './dom.js';
import { EditorArea } from './editors.js';
import { Explorer, fileUri } from './explorer.js';
import { FindBar } from './find.js';
import { Layout, type PartName } from './layout.js';
import { Notifications } from './notifications.js';
import { OutputView } from './output.js';
import { QuickInputWidget, stripIcons, type QuickController } from './quick-input.js';
import { ReviewView } from './review-view.js';
import { SidePanel } from './side-panel.js';
import { Terminals } from './terminals.js';
import { ThreadsView, THREADS_VIEW_TYPE } from './threads-view.js';
import { uriKey } from './text-editor.js';
import { SETTINGS_COMMAND } from './title-actions.js';
import { projectStart, welcomePage } from './welcome.js';
import { WebviewFrames, type WebviewFrame } from './webviews.js';

/** The workbench's own commands that the palette lists. */
const APP_COMMANDS: [string, string][] = [
  ['workbench.action.files.save', 'File: Save'],
  ['workbench.action.files.saveAll', 'File: Save All'],
  ['workbench.action.files.openFolder', 'File: Open Folder…'],
  ['workbench.action.closeActiveEditor', 'View: Close Editor'],
  ['workbench.action.closeAllEditors', 'View: Close All Editors'],
  ['workbench.action.quickOpen', 'Go to File…'],
  ['workbench.action.splitEditor', 'View: Split Editor'],
  ['workbench.action.toggleSidebarVisibility', 'View: Show or Hide Files'],
  ['workbench.action.toggleAuxiliaryBar', 'View: Show or Hide the Right Panel'],
  ['workbench.action.output.toggleOutput', 'View: Show or Hide Output'],
  ['workbench.action.terminal.new', 'Terminal: New Terminal'],
  ['workbench.action.terminal.toggleTerminal', 'View: Show or Hide Terminal'],
  ['actions.find', 'Find'],
  ['workbench.action.reloadWindow', 'Developer: Reload Window'],
];

const RECENT_COMMANDS_KEY = 'palimtex.recentCommands';

function pressOf(event: KeyboardEvent): KeyPress {
  return {
    key: event.key,
    code: event.code,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
  };
}

async function start(): Promise<void> {
  const info: AppInfo = await native.appInfo();
  const platform = info.platform;
  const layout = new Layout(platform);
  document.body.append(layout.root);
  const folder = info.folder ? { name: baseName(info.folder), path: info.folder } : undefined;
  const sep = platform === 'win32' ? '\\' : '/';
  layout.title.textContent = folder?.name ?? 'PalimTeX';
  document.title = folder?.name ?? 'PalimTeX';

  const context = new ContextKeys();
  const commands = new CommandService();
  const keybindings = new KeybindingService(platform, context, commands);
  const notifications = new Notifications(layout.overlay, layout.statusLeft);
  commands.onError = (message) => notifications.error(message);
  const quick = new QuickInputWidget(layout.overlay);
  // Set once the host answers (a window without a folder has neither).
  let host: RpcEndpoint | undefined = undefined;
  let contributions: Contributions | undefined = undefined;
  let focus: TabsStateDto['focus'] = 'none';

  // ---------------------------------------------------------------------------------------------
  // Parts

  const frames = new WebviewFrames(layout.webviewLayer, {
    keydown: (_frame, press) => keybindings.dispatch(press),
    contextmenu: (frame, where) => void webviewMenu(frame, where),
    focus: (frame) => {
      if (review.owns(frame.id) || threads.owns(frame.id)) {
        setFocus('sidebar');
        return;
      }
      const tab = editors.tab(frame.id);
      if (tab && tab.group.active !== tab) editors.activate(tab, false);
      if (tab) editors.setActiveGroup(tab.group);
      setFocus('editor');
    },
  });
  const groupsRoot = h('div', { class: 'editor-groups' });
  const start = folder
    ? projectStart(folder.name, platform, {
        open: (relPath) =>
          void commands.runHost(HostMethods.openEditor, {
            uri: fileUri(joinPath(folder.path, relPath, platform)),
          }),
        goToFile: () => void commands.run('workbench.action.quickOpen'),
        openFolder: () => void native.openFolder(),
        settings: () => void commands.run(SETTINGS_COMMAND),
      })
    : undefined;
  const emptyState = start?.element ?? welcomePage(info.recent, platform);
  layout.editorArea.append(groupsRoot, emptyState);
  /** The start page's documents, looked for again when files change while it shows. */
  const loadDocuments = async () => {
    if (!start || !folder || !host) return;
    const found = await commands.runHost<ProjectDocumentsDto>(HostMethods.listDocuments, {
      root: folder.path,
    });
    if (found) start.show(found);
  };
  const findBar = new FindBar(layout.editorArea);
  const editors = new EditorArea(groupsRoot, {
    frames,
    context,
    commands,
    host: () => host,
    contributions: () => contributions,
    confirmClose: async (label) => {
      const choice = await native.messageBox({
        severity: 'warning',
        message: `Do you want to save the changes you made to ${label}?`,
        detail: 'Your changes will be lost if you don’t save them.',
        buttons: ['Save', 'Don’t Save', 'Cancel'],
        cancelId: 2,
      });
      return choice === 0 ? 'save' : choice === 1 ? 'discard' : 'cancel';
    },
    focusState: () => focus,
    changed: () => updateChrome(),
    emptyChanged: (empty) => emptyState.classList.toggle('hidden', !empty),
    toSidePanel: {
      can: (tab) => tab.kind === 'webviewPanel' && tab.viewType === THREADS_VIEW_TYPE,
      move: (tab) => {
        threads.moveHere();
        if (threads.owns(tab.id)) side.select('threads', true);
      },
    },
  });

  // The right panel: Review, Threads, Terminal and Output in tabs (KF D55).
  const shortcut = (chord: string) => chordLabel(normalizeChord(chord, platform), platform);
  const side = new SidePanel(
    layout.auxbar,
    {
      isVisible: () => layout.isVisible('auxbar'),
      setVisible: (visible) => layout.setVisible('auxbar', visible),
    },
    `Hide the right panel (${shortcut('cmdorctrl+alt+b')})`,
  );
  const review = new ReviewView(frames, commands, context);
  const threads = new ThreadsView(frames, commands, {
    toEditor: (params) => editors.adoptWebview(params),
    fromEditor: (id) => editors.releaseWebview(id),
    revealEditor: (id) => editors.reveal(id, undefined, false),
    inEditor: (id) => editors.tab(id) !== undefined,
  });
  const terminals = new Terminals(() => host);
  const output = new OutputView();
  side.add('review', review);
  side.add('threads', threads);
  side.add('terminal', terminals);
  side.add('output', output);
  threads.onChanged = () => side.refreshToolbar('threads');
  terminals.onChanged = () => side.refreshToolbar('terminal');
  output.onChanged = () => side.refreshToolbar('output');
  layout.titlebarRight.append(
    side.titleButton(
      'terminal',
      'Terminal',
      `Show or hide the Terminal, where Send to Agent runs the agent (${shortcut('cmdorctrl+j')})`,
    ),
    side.titleButton('review', 'Review', 'Show or hide Review & History'),
  );
  let explorer: Explorer | undefined = undefined;

  if (!folder) {
    layout.root.classList.add('no-folder');
    layout.setVisible('sidebar', false);
    layout.setVisible('auxbar', false);
  }

  layout.onDidLayout(() => {
    frames.scheduleLayout();
    terminals.fit();
  });
  layout.onDidChangeVisibility((part: PartName, visible) => {
    context.set(`${part}Visible`, visible);
    if (part === 'auxbar') side.visibilityChanged();
  });

  // ---------------------------------------------------------------------------------------------
  // Focus and chrome

  function setFocus(next: TabsStateDto['focus']): void {
    focus = next;
    context.set('sideBarFocus', next === 'explorer' || next === 'sidebar');
    context.set('panelFocus', next === 'panel');
    context.set('terminalFocus', next === 'panel' && terminals.focused());
    context.set('editorFocus', next === 'editor');
    context.set('inQuickOpen', next === 'quickInput');
    editors.report();
  }

  document.addEventListener('focusin', (event) => {
    const target = event.target as HTMLElement;
    if (target.tagName === 'IFRAME') return; // the frame says itself (bootstrap focus message)
    const part = target.closest<HTMLElement>('[data-part], .quick-input');
    if (!part) return;
    if (part.classList.contains('quick-input')) setFocus('quickInput');
    else if (part.dataset.part === 'sidebar') setFocus('explorer');
    else if (part.dataset.part === 'panel') setFocus('panel');
    else if (part.dataset.part === 'auxbar') setFocus('sidebar');
    else if (part.dataset.part === 'editor') setFocus('editor');
  });

  let lastEdited = false;
  function updateChrome(): void {
    const tab = editors.activeTab;
    const label = tab ? `${tab.dirty ? '● ' : ''}${tab.label}` : '';
    const title = [label, folder?.name ?? 'PalimTeX'].filter(Boolean).join(' — ');
    document.title = title;
    layout.title.textContent = title;
    const edited = editors.dirtyUris().length > 0;
    if (edited !== lastEdited) {
      lastEdited = edited;
      void native.setDocumentEdited(edited);
    }
    const cursor = tab?.text?.cursor();
    const language = tab?.kind === 'text' ? (tab.text?.languageId ?? '') : '';
    layout.statusRight.replaceChildren(
      ...(cursor
        ? [h('div', { class: 'status-item' }, `Ln ${cursor.line}, Col ${cursor.column}`)]
        : []),
      ...(language ? [h('div', { class: 'status-item' }, languageName(language))] : []),
    );
    const path = tab?.uri?.scheme === 'file' ? fsPathOf(tab.uri, platform) : undefined;
    explorer?.setActive(path);
    saveEditors();
  }

  // ---------------------------------------------------------------------------------------------
  // Keyboard, menus, closing

  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !/^F\d+$/.test(event.key)) return;
    if (keybindings.dispatch(pressOf(event))) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  native.onMenuCommand((id) => void commands.run(id));

  document.addEventListener('contextmenu', (event) => {
    if (event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    const editable = target.closest('input, textarea, [contenteditable="true"], .cm-content');
    event.preventDefault();
    if (!editable) return;
    void native.popupMenu(
      [
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { type: 'separator' },
        { role: 'selectAll' },
      ],
      event.clientX,
      event.clientY,
    );
  });

  let closingAfterSave = false;
  window.addEventListener('beforeunload', (event) => {
    if (closingAfterSave || editors.dirtyUris().length === 0) return;
    event.preventDefault();
    event.returnValue = false;
  });

  async function webviewMenu(
    frame: WebviewFrame,
    where: { x: number; y: number; hasSelection: boolean; editable: boolean },
  ): Promise<void> {
    const lookup = (key: string): ContextValue =>
      key === 'webviewId' ? frame.viewType : context.lookup(key);
    const holds = (when: string | undefined) => whenHolds(when, lookup);
    const items: MenuItemDto[] = [];
    if (where.editable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' });
    else if (where.hasSelection) items.push({ role: 'copy' });
    const toItems = (menu: string): MenuItemDto[] =>
      menuGroups(contributions?.menus[menu] ?? [], holds).flatMap((group, index) => [
        ...(index > 0 ? [{ type: 'separator' as const }] : []),
        ...group.flatMap((item): MenuItemDto[] => {
          if (item.submenu) {
            const label =
              contributions?.submenus.find((s) => s.id === item.submenu)?.label ?? item.submenu;
            return [{ type: 'submenu', label, submenu: toItems(item.submenu) }];
          }
          const command = contributions?.commands.find((c) => c.command === item.command);
          return command ? [{ id: command.command, label: menuTitle(command.title) }] : [];
        }),
      ]);
    const contributed = toItems('webview/context');
    if (items.length > 0 && contributed.length > 0) items.push({ type: 'separator' });
    items.push(...contributed);
    if (items.length === 0) return;
    const chosen = await native.popupMenu(items, where.x, where.y);
    if (chosen) await commands.run(chosen);
  }

  // ---------------------------------------------------------------------------------------------
  // Quick input: the host's, the Command Palette, Go to File

  function hostController(id: string): QuickController {
    const send = (event: Record<string, unknown>) =>
      host?.notify(HostMethods.quickInputEvent, { id, ...event });
    return {
      accept: (value, selected) => send({ type: 'accept', value, selected }),
      value: (value) => send({ type: 'value', value }),
      active: (active) => send({ type: 'active', active }),
      selection: (selected) => send({ type: 'selection', selected }),
      button: (button) => send({ type: 'button', button }),
      hide: () => send({ type: 'hide' }),
    };
  }

  let localQuickId = 0;
  function showLocalPick(
    placeholder: string,
    items: QuickItemDto[],
    accept: (index: number) => void,
    options: { matchOnDescription?: boolean } = {},
  ): void {
    const id = `local-${++localQuickId}`;
    quick.show(
      { id, kind: 'pick', placeholder, items, matchOnDescription: options.matchOnDescription },
      {
        accept: (_value, selected) => {
          quick.hide(id);
          const index = selected[0];
          if (index !== undefined) accept(index);
        },
        hide: () => undefined,
      },
    );
  }

  function showCommandPalette(): void {
    const lookup = context.lookup;
    const hidden = new Set(
      (contributions?.menus.commandPalette ?? [])
        .filter((item) => item.command && !whenHolds(item.when, lookup))
        .map((item) => item.command!),
    );
    const entries: { id: string; label: string }[] = [];
    for (const command of contributions?.commands ?? []) {
      if (hidden.has(command.command) || !commands.hostCommands.has(command.command)) continue;
      entries.push({ id: command.command, label: stripIcons(commandLabel(command)) });
    }
    for (const [id, label] of APP_COMMANDS) {
      if (folder || !id.startsWith('workbench.action.terminal')) entries.push({ id, label });
    }
    entries.sort((a, b) => a.label.localeCompare(b.label));
    const recent = readRecent().filter((id) => entries.some((entry) => entry.id === id));
    const ordered = [
      ...recent.map((id) => entries.find((entry) => entry.id === id)!),
      ...entries.filter((entry) => !recent.includes(entry.id)),
    ];
    const items: QuickItemDto[] = ordered.map((entry) => {
      const chord = keybindings.chordFor(entry.id);
      return { label: entry.label, description: chord ? chordLabel(chord, platform) : undefined };
    });
    showLocalPick('Type the name of a command to run.', items, (index) => {
      const entry = ordered[index];
      if (!entry) return;
      writeRecent(entry.id);
      void commands.run(entry.id);
    });
  }

  let fileList: Promise<string[] | undefined> | undefined;
  async function showQuickOpen(): Promise<void> {
    if (!folder) return;
    fileList ??= commands.runHost<string[]>(HostMethods.findFiles, { root: folder.path });
    const files = (await fileList) ?? [];
    const items = files.map((relative) => {
      const index = Math.max(relative.lastIndexOf('/'), relative.lastIndexOf('\\'));
      return {
        label: index >= 0 ? relative.slice(index + 1) : relative,
        description: index >= 0 ? relative.slice(0, index) : undefined,
      };
    });
    showLocalPick(
      'Search files by name',
      items,
      (index) => {
        const relative = files[index];
        if (relative) void explorer?.open(`${folder.path}${sep}${relative}`, {});
      },
      { matchOnDescription: true },
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Find

  function find(): void {
    const tab = editors.activeTab;
    if (!tab) return;
    if (tab.text) {
      tab.text.find();
      return;
    }
    const id = tab.id;
    findBar.open({
      find: (text, backwards) => frames.find(id, text, backwards),
      stop: () => frames.stopFind(id),
      focus: () => frames.focus(id),
    });
  }

  // ---------------------------------------------------------------------------------------------
  // The workbench's commands

  const toggle = (part: PartName) => () => layout.toggle(part);
  const local: Record<string, (...args: unknown[]) => unknown> = {
    'workbench.action.files.save': () => editors.save(),
    'workbench.action.files.saveAll': () => editors.saveAll(),
    'workbench.action.files.openFolder': () => native.openFolder(),
    'workbench.action.closeActiveEditor': async () => {
      const tab = editors.activeTab;
      if (tab) await editors.close(tab);
      else window.close();
    },
    'workbench.action.closeAllEditors': () => editors.closeAll(),
    'workbench.action.showCommands': () => showCommandPalette(),
    'workbench.action.quickOpen': () => showQuickOpen(),
    'workbench.action.splitEditor': () => editors.split(),
    'workbench.action.toggleSidebarVisibility': toggle('sidebar'),
    'workbench.action.toggleAuxiliaryBar': toggle('auxbar'),
    'workbench.action.focusFirstEditorGroup': () => editors.focusGroup(0),
    'workbench.action.focusSecondEditorGroup': () => editors.focusGroup(1),
    'workbench.action.nextEditor': () => editors.cycle(1),
    'workbench.action.previousEditor': () => editors.cycle(-1),
    'workbench.action.terminal.new': () => {
      host?.notify(HostMethods.terminalNew, {});
    },
    'workbench.action.terminal.toggleTerminal': () => side.toggleTab('terminal'),
    'workbench.action.output.toggleOutput': () => side.toggleTab('output'),
    'workbench.action.reloadWindow': () => location.reload(),
    'workbench.view.explorer': () => {
      layout.setVisible('sidebar', true);
      layout.sidebar.querySelector<HTMLElement>('.tree')?.focus();
    },
    'workbench.view.extension.palimtex': () => showView(review.id ?? '', false),
    'palimtex.app.showView': (viewId, preserveFocus) =>
      showView(String(viewId), Boolean(preserveFocus)),
    'palimtex.app.saveAllAndClose': async () => {
      await editors.saveAll();
      if (editors.dirtyUris().length === 0) {
        closingAfterSave = true;
        window.close();
      }
    },
    'actions.find': () => find(),
    'editor.action.webvieweditor.showFind': () => find(),
  };
  for (const [id, handler] of Object.entries(local)) commands.register(id, handler);
  // Scenario runs drive the window through its commands (the page's own world only).
  (window as unknown as { __palimtexWorkbench: unknown }).__palimtexWorkbench = {
    run: (id: string, ...args: unknown[]) => commands.run(id, ...args),
    context: (key: string) => context.get(key),
  };

  async function showView(viewId: string, preserveFocus: boolean): Promise<void> {
    if (viewId !== review.id) return;
    side.select('review', !preserveFocus);
    await review.resolved();
  }

  // ---------------------------------------------------------------------------------------------
  // Restoring the editors a folder had open

  const editorsKey = folder ? `palimtex.editors:${folder.path}` : undefined;
  let restoring = true;
  function saveEditors(): void {
    if (!editorsKey || restoring) return;
    const saved = editors.groups.map((group) =>
      group.tabs
        .filter((tab) => tab.uri && tab.kind !== 'webviewPanel')
        .map((tab) => ({
          uri: tab.uri!,
          viewType: tab.kind === 'text' ? 'default' : tab.viewType,
          active: group.active === tab,
        })),
    );
    try {
      localStorage.setItem(editorsKey, JSON.stringify(saved));
    } catch {
      // not kept
    }
  }

  async function restoreEditors(): Promise<void> {
    if (!editorsKey) return;
    let saved: { uri: UriDto; viewType?: string; active?: boolean }[][] = [];
    try {
      saved = JSON.parse(localStorage.getItem(editorsKey) ?? '[]') as typeof saved;
    } catch {
      saved = [];
    }
    for (const [index, group] of saved.entries()) {
      const ordered = [...group.filter((tab) => !tab.active), ...group.filter((tab) => tab.active)];
      for (const tab of ordered) {
        await commands.runHost(HostMethods.openEditor, {
          uri: tab.uri,
          viewType: tab.viewType,
          group: index as GroupTarget,
          preserveFocus: true,
        });
      }
    }
  }

  if (!folder) {
    restoring = false;
    editors.report();
    return;
  }

  // ---------------------------------------------------------------------------------------------
  // The host

  host = await connectHost();
  commands.host = host;
  frames.host = host;
  explorer = new Explorer(folder, host, commands, context, () => contributions);
  layout.sidebar.append(explorer.element);
  registerHostHandlers(host);
  native.onHostExited(({ code }) => {
    void notifications
      .show({
        severity: 'error',
        message: `PalimTeX’s extension host stopped (exit code ${code}). Reload the window to start it again.`,
        items: ['Reload Window'],
        modal: false,
      })
      .then((choice) => {
        if (choice === 0) location.reload();
      });
  });

  function registerHostHandlers(rpc: RpcEndpoint): void {
    rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => notifications.show(p));
    rpc.handle(WorkbenchMethods.openText, (p: OpenTextParams) => editors.openText(p));
    rpc.handle(WorkbenchMethods.executeCommand, async (p: { id: string; args?: unknown[] }) => {
      if (!commands.hasLocal(p.id)) throw new Error(`command '${p.id}' not found`);
      return commands.run(p.id, ...(p.args ?? []));
    });
    rpc.on(WorkbenchMethods.webviewCreate, (p: WebviewCreateParams) => {
      if (p.placement.kind === 'view') {
        frames.create(p);
        review.attach(p.id);
      } else if (threads.claim(p)) {
        side.select('threads', !p.placement.preserveFocus);
      } else {
        editors.openWebview(p);
      }
    });
    rpc.on(WorkbenchMethods.webviewHtml, (p: WebviewHtmlParams) => void frames.setHtml(p));
    rpc.on(WorkbenchMethods.webviewOptions, (p: { id: string; options: WebviewOptionsDto }) =>
      frames.setOptions(p.id, p.options),
    );
    rpc.on(WorkbenchMethods.webviewTitle, (p: { id: string; title: string }) =>
      editors.setTitle(p.id, p.title),
    );
    rpc.on(WorkbenchMethods.webviewPost, (p: { id: string; message: unknown }) =>
      frames.post(p.id, p.message),
    );
    rpc.on(
      WorkbenchMethods.webviewReveal,
      (p: { id: string; group?: GroupTarget; preserveFocus: boolean }) => {
        if (review.owns(p.id)) void showView(review.id ?? '', p.preserveFocus);
        else if (threads.owns(p.id)) side.select('threads', !p.preserveFocus);
        else editors.reveal(p.id, p.group, p.preserveFocus);
      },
    );
    rpc.on(WorkbenchMethods.webviewDispose, (p: { id: string }) => {
      const inSidePanel = threads.owns(p.id);
      threads.disposed(p.id);
      if (!inSidePanel) editors.disposeWebview(p.id);
    });
    rpc.on(WorkbenchMethods.editorSelect, (p: { editorId: string; selections: SelectionDto[] }) => {
      const selection = p.selections[0];
      const tab = editors.tab(p.editorId);
      if (selection && tab?.text) tab.text.select(selection);
    });
    rpc.on(WorkbenchMethods.editorReveal, (p: { editorId: string; range: RangeDto }) =>
      editors.tab(p.editorId)?.text?.reveal(p.range),
    );
    rpc.on(WorkbenchMethods.docUpdates, (p: DocUpdatesParams) => {
      const key = uriKey(p.uri);
      for (const tab of editors.allTabs()) {
        if (tab.text && uriKey(tab.text.uri) === key) tab.text.receive(p);
      }
    });
    rpc.on(WorkbenchMethods.docDirty, (p: { uri: UriDto; dirty: boolean }) =>
      editors.markDirty(p.uri, p.dirty),
    );
    rpc.on(WorkbenchMethods.quickInputShow, (state: QuickInputState) =>
      quick.show(state, hostController(state.id)),
    );
    rpc.on(WorkbenchMethods.quickInputHide, (p: { id: string }) => quick.hide(p.id));
    rpc.on(WorkbenchMethods.progressStart, (p: ProgressStartParams) =>
      notifications.progressStart(p, () => rpc.notify(HostMethods.progressCancel, { id: p.id })),
    );
    rpc.on(WorkbenchMethods.progressReport, (p: ProgressReportParams) =>
      notifications.progressReport(p),
    );
    rpc.on(WorkbenchMethods.progressEnd, (p: { id: string }) => notifications.progressEnd(p.id));
    rpc.on(WorkbenchMethods.outputAppend, (p: { name: string; text: string }) =>
      output.append(p.name, p.text),
    );
    rpc.on(WorkbenchMethods.outputReplace, (p: { name: string; text: string }) =>
      output.replace(p.name, p.text),
    );
    rpc.on(WorkbenchMethods.outputShow, (p: { name: string; preserveFocus: boolean }) => {
      output.show(p.name);
      side.select('output', !p.preserveFocus);
    });
    rpc.on(WorkbenchMethods.terminalCreate, (p: TerminalCreateParams) => terminals.create(p));
    rpc.on(WorkbenchMethods.terminalData, (p: { id: string; data: string }) =>
      terminals.data(p.id, p.data),
    );
    // A terminal shown (Send to Agent's agent) opens the right panel's Terminal tab (KF D55).
    rpc.on(WorkbenchMethods.terminalShow, (p: { id: string; preserveFocus: boolean }) => {
      terminals.showTerminal(p.id, false);
      side.select('terminal', !p.preserveFocus);
    });
    rpc.on(WorkbenchMethods.terminalExit, (p: { id: string; code?: number }) =>
      terminals.exited(p.id, p.code),
    );
    rpc.on(WorkbenchMethods.terminalDispose, (p: { id: string }) => terminals.dispose(p.id));
    rpc.on(WorkbenchMethods.contextSet, (p: { key: string; value: ContextValue }) =>
      context.set(p.key, p.value),
    );
    rpc.on(WorkbenchMethods.filesChanged, (p: { dirs: string[] }) => {
      fileList = undefined;
      void explorer?.refresh(p.dirs);
      if (!emptyState.classList.contains('hidden')) void loadDocuments();
    });
    rpc.on(WorkbenchMethods.hostLog, (p: { level: string; message: string }) => {
      if (p.level === 'error') notifications.error(p.message);
      else console.log(p.message);
    });
  }

  const ready = await host.request<HostReadyParams>(HostMethods.ready);
  void loadDocuments();
  contributions = ready.contributions;
  commands.hostCommands = new Set(ready.commands);
  keybindings.addContributions(ready.contributions);
  review.configure(ready.contributions);
  side.refreshToolbar('review');
  for (const name of ['sidebar', 'auxbar'] as const)
    context.set(`${name}Visible`, layout.isVisible(name));
  side.visibilityChanged();
  await restoreEditors();
  restoring = false;
  editors.report();
}

/** A file of the folder from its relative path (always written with `/`). */
function joinPath(folder: string, relPath: string, platform: NodeJS.Platform): string {
  const sep = platform === 'win32' ? '\\' : '/';
  return `${folder.replace(/[\\/]+$/, '')}${sep}${relPath.split('/').join(sep)}`;
}

function baseName(folder: string): string {
  const parts = folder.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? folder;
}

function menuTitle(title: string): string {
  return stripIcons(title.replace(/^PalimTeX:\s*/, ''));
}

function languageName(id: string): string {
  const names: Record<string, string> = {
    latex: 'LaTeX',
    bibtex: 'BibTeX',
    markdown: 'Markdown',
    json: 'JSON',
  };
  return names[id] ?? (id === 'plaintext' ? 'Plain Text' : id);
}

/** A file URI's path as the platform writes it. */
function fsPathOf(uri: UriDto, platform: NodeJS.Platform): string {
  const path = uri.path;
  if (platform === 'win32') {
    const drive = /^\/[a-zA-Z]:/.test(path) ? path.slice(1) : path;
    return drive.replace(/\//g, '\\');
  }
  return path;
}

function readRecent(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(RECENT_COMMANDS_KEY) ?? '[]') as unknown;
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeRecent(id: string): void {
  try {
    const recent = [id, ...readRecent().filter((other) => other !== id)].slice(0, 5);
    localStorage.setItem(RECENT_COMMANDS_KEY, JSON.stringify(recent));
  } catch {
    // not kept
  }
}

start().catch((error: unknown) => {
  console.error(error);
  document.body.textContent = `PalimTeX could not start: ${error instanceof Error ? error.message : String(error)}`;
});
