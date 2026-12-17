/**
 * The editor area: groups side by side, each with its tabs. A tab shows a source editor
 * (CodeMirror) or a webview (Document View, PDF View, a webview panel); webview tabs hold an
 * empty pane that the webview's frame is drawn over. The host keeps a copy of the tabs
 * (`tabs.changed`) for `window.tabGroups`, the active editor and each panel's view state.
 */
import type { Contributions } from '../shared/contributions.js';
import {
  HostMethods,
  type GroupTarget,
  type OpenTextParams,
  type TabDto,
  type TabKind,
  type TabsStateDto,
  type UriDto,
  type WebviewCreateParams,
  type WebviewViewStateParams,
} from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import type { ContextValue } from '../shared/when.js';
import type { CommandService, ContextKeys } from './commands.js';
import { glyph, h } from './dom.js';
import { TextEditorView, uriKey } from './text-editor.js';
import { buttonLabel, editorTitleCommands } from './title-actions.js';
import type { WebviewFrames } from './webviews.js';
import type { MenuItemDto } from '../shared/protocol.js';
import { native } from './bridge.js';

const MAX_GROUPS = 4;

export interface Tab {
  id: string;
  kind: TabKind;
  label: string;
  uri?: UriDto;
  viewType?: string;
  dirty: boolean;
  pane: HTMLDivElement;
  header: HTMLDivElement;
  text?: TextEditorView;
  group: EditorGroup;
}

export class EditorGroup {
  readonly tabs: Tab[] = [];
  active: Tab | undefined;
  readonly element: HTMLDivElement;
  readonly tabList: HTMLDivElement;
  readonly actions: HTMLDivElement;
  readonly body: HTMLDivElement;

  constructor() {
    this.tabList = h('div', { class: 'tab-list', role: 'tablist' });
    this.actions = h('div', { class: 'group-actions' });
    this.body = h('div', { class: 'group-body' });
    this.element = h(
      'div',
      { class: 'editor-group' },
      h('div', { class: 'tab-bar' }, this.tabList, this.actions),
      this.body,
    );
  }
}

export interface EditorAreaDeps {
  frames: WebviewFrames;
  context: ContextKeys;
  commands: CommandService;
  host(): RpcEndpoint | undefined;
  contributions(): Contributions | undefined;
  /** Ask before closing the last editor of a file with unsaved changes. */
  confirmClose(label: string): Promise<'save' | 'discard' | 'cancel'>;
  focusState(): TabsStateDto['focus'];
  changed(): void;
  /** The area is empty (the start page shows) or not. */
  emptyChanged(empty: boolean): void;
  /** A tab that can go to the right panel instead (Review Threads, KF D55). */
  toSidePanel?: { can(tab: Tab): boolean; move(tab: Tab): void };
}

export class EditorArea {
  readonly groups: EditorGroup[] = [];
  private activeGroupIndex = 0;
  private reportPending = false;
  private readonly viewStates = new Map<string, string>();
  private readonly textEvents = {
    selection: (editor: TextEditorView) => {
      this.deps.host()?.notify(HostMethods.editorSelection, {
        editorId: editor.editorId,
        selections: editor.selections(),
      });
      this.deps.changed();
    },
    save: (editor: TextEditorView) => void this.save(editor.uri),
  };

  constructor(
    private readonly root: HTMLElement,
    private readonly deps: EditorAreaDeps,
  ) {
    this.addGroup();
  }

  get activeGroup(): EditorGroup {
    return this.groups[this.activeGroupIndex] ?? this.groups[0]!;
  }

  get activeTab(): Tab | undefined {
    return this.activeGroup.active;
  }

  allTabs(): Tab[] {
    return this.groups.flatMap((group) => group.tabs);
  }

  tab(id: string): Tab | undefined {
    return this.allTabs().find((tab) => tab.id === id);
  }

  // -------------------------------------------------------------------------------------------
  // Groups

  private addGroup(): EditorGroup {
    const group = new EditorGroup();
    this.groups.push(group);
    this.root.append(group.element);
    group.element.addEventListener('focusin', () => this.setActiveGroup(group));
    group.element.addEventListener('mousedown', () => this.setActiveGroup(group));
    this.renderActions(group);
    return group;
  }

  private removeGroup(group: EditorGroup): void {
    if (this.groups.length <= 1) return;
    const index = this.groups.indexOf(group);
    if (index < 0) return;
    this.groups.splice(index, 1);
    group.element.remove();
    if (this.activeGroupIndex >= index)
      this.activeGroupIndex = Math.max(0, this.activeGroupIndex - 1);
    this.report();
  }

  setActiveGroup(group: EditorGroup): void {
    const index = this.groups.indexOf(group);
    if (index < 0 || index === this.activeGroupIndex) return;
    this.activeGroupIndex = index;
    this.report();
  }

  focusGroup(index: number): void {
    const group = this.groups[index];
    if (!group) return;
    this.setActiveGroup(group);
    if (group.active) this.focusTab(group.active);
  }

  private resolveGroup(target: GroupTarget | undefined): EditorGroup {
    if (target === undefined || target === 'active') return this.activeGroup;
    const index = target === 'beside' ? this.activeGroupIndex + 1 : target;
    if (index < this.groups.length) return this.groups[Math.max(0, index)]!;
    if (this.groups.length >= MAX_GROUPS) return this.groups[this.groups.length - 1]!;
    return this.addGroup();
  }

  // -------------------------------------------------------------------------------------------
  // Opening

  /** A webview panel or custom editor the host created. */
  openWebview(params: WebviewCreateParams): Tab | undefined {
    if (params.placement.kind !== 'editor') return undefined;
    this.deps.frames.create(params);
    return this.webviewTab(
      params,
      this.resolveGroup(params.placement.group),
      !params.placement.preserveFocus,
    );
  }

  /** A webview panel whose frame exists already (moved here from the right panel). */
  adoptWebview(params: WebviewCreateParams): Tab {
    return this.webviewTab(params, this.activeGroup, true);
  }

  private webviewTab(params: WebviewCreateParams, group: EditorGroup, focus: boolean): Tab {
    const uri = params.placement.kind === 'editor' ? params.placement.customEditorUri : undefined;
    const tab = this.createTab(group, {
      id: params.id,
      kind: uri ? 'customEditor' : 'webviewPanel',
      label: this.deps.frames.get(params.id)?.title ?? params.title,
      uri,
      viewType: params.viewType,
    });
    tab.pane.classList.add('webview-pane');
    this.activate(tab, focus);
    return tab;
  }

  /** Take a webview panel's tab away and keep its frame (moved to the right panel). */
  releaseWebview(id: string): boolean {
    const tab = this.tab(id);
    if (!tab || tab.kind !== 'webviewPanel') return false;
    const group = tab.group;
    this.detach(tab);
    this.viewStates.delete(id);
    if (group.tabs.length === 0) this.removeGroup(group);
    this.report();
    return true;
  }

  /** `showTextDocument`: reuse the group's tab for the file, or open one. */
  openText(params: OpenTextParams): { editorId: string } {
    const group = this.resolveGroup(params.group);
    const key = uriKey(params.uri);
    const existing = group.tabs.find(
      (tab) => tab.kind === 'text' && tab.uri && uriKey(tab.uri) === key,
    );
    if (existing?.text) {
      this.activate(existing, !params.preserveFocus);
      if (params.selection) existing.text.select(params.selection);
      return { editorId: existing.id };
    }
    const host = this.deps.host();
    if (!host) throw new Error('No folder is open');
    const text = new TextEditorView(params.editorId, params.uri, host, this.textEvents);
    const tab = this.createTab(group, {
      id: params.editorId,
      kind: 'text',
      label: params.title,
      uri: params.uri,
    });
    tab.text = text;
    tab.pane.append(text.element);
    if (params.selection) text.select(params.selection);
    this.activate(tab, !params.preserveFocus);
    void text.whenReady().then(() => {
      if (!params.preserveFocus && this.activeTab === tab) text.focus();
      this.report();
    });
    return { editorId: params.editorId };
  }

  private createTab(
    group: EditorGroup,
    spec: { id: string; kind: TabKind; label: string; uri?: UriDto; viewType?: string },
  ): Tab {
    const pane = h('div', { class: 'tab-pane' });
    const label = h('span', { class: 'tab-label' }, spec.label);
    const close = h('button', { class: 'tab-close', title: 'Close', tabindex: -1 }, glyph.close);
    const header = h(
      'div',
      { class: 'tab', role: 'tab', title: spec.uri ? spec.uri.path : spec.label },
      label,
      close,
    );
    const tab: Tab = { ...spec, dirty: false, pane, header, group };
    header.addEventListener('mousedown', (event) => {
      if (event.button === 1) event.preventDefault();
    });
    header.addEventListener('click', (event) => {
      if (event.target === close) return;
      this.activate(tab, true);
    });
    header.addEventListener('auxclick', (event) => {
      if (event.button === 1) void this.close(tab);
    });
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      void this.close(tab);
    });
    header.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      void this.tabMenu(tab, event.clientX, event.clientY);
    });
    group.tabs.push(tab);
    group.tabList.append(header);
    group.body.append(pane);
    return tab;
  }

  // -------------------------------------------------------------------------------------------
  // Showing and closing

  activate(tab: Tab, focus: boolean): void {
    const group = tab.group;
    if (group.active !== tab) {
      if (group.active) {
        group.active.header.classList.remove('active');
        group.active.pane.classList.remove('active');
      }
      group.active = tab;
      tab.header.classList.add('active');
      tab.pane.classList.add('active');
      tab.header.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    this.setActiveGroup(group);
    if (focus) this.focusTab(tab);
    this.report();
  }

  focusTab(tab: Tab): void {
    if (tab.text) tab.text.focus();
    else this.deps.frames.focus(tab.id);
  }

  /** A webview panel's `reveal`, optionally into another group. */
  reveal(id: string, target: GroupTarget | undefined, preserveFocus: boolean): void {
    const tab = this.tab(id);
    if (!tab) return;
    if (target !== undefined) {
      const group = this.resolveGroup(target);
      if (group !== tab.group) this.move(tab, group);
    }
    this.activate(tab, !preserveFocus);
  }

  private move(tab: Tab, to: EditorGroup): void {
    const from = tab.group;
    this.detach(tab);
    tab.group = to;
    to.tabs.push(tab);
    to.tabList.append(tab.header);
    to.body.append(tab.pane);
    tab.header.classList.remove('active');
    tab.pane.classList.remove('active');
    if (from.tabs.length === 0) this.removeGroup(from);
  }

  /** Take a tab out of its group; the group shows its neighbour. */
  private detach(tab: Tab): void {
    const group = tab.group;
    const index = group.tabs.indexOf(tab);
    if (index < 0) return;
    group.tabs.splice(index, 1);
    tab.header.remove();
    tab.pane.remove();
    if (group.active === tab) {
      group.active = undefined;
      const next = group.tabs[Math.min(index, group.tabs.length - 1)];
      if (next) {
        group.active = next;
        next.header.classList.add('active');
        next.pane.classList.add('active');
      }
    }
  }

  /** Close a tab; false when the person kept it (unsaved changes, Cancel). */
  async close(tab: Tab, options: { force?: boolean } = {}): Promise<boolean> {
    if (!options.force && tab.dirty && tab.uri && this.isLastViewOf(tab)) {
      const choice = await this.deps.confirmClose(tab.label);
      if (choice === 'cancel') return false;
      const host = this.deps.host();
      if (choice === 'save') {
        const saved = await host?.request<boolean>(HostMethods.docSave, { uri: tab.uri });
        if (!saved) return false;
      } else {
        await host?.request(HostMethods.docRevert, { uri: tab.uri });
      }
    }
    if (!this.tab(tab.id)) return true;
    const group = tab.group;
    this.detach(tab);
    if (tab.text) tab.text.dispose();
    else {
      this.deps.host()?.notify(HostMethods.webviewClosed, { id: tab.id });
      this.deps.frames.dispose(tab.id);
    }
    this.viewStates.delete(tab.id);
    if (group.tabs.length === 0) this.removeGroup(group);
    if (group.active && this.activeGroup === group) this.focusTab(group.active);
    this.report();
    return true;
  }

  private isLastViewOf(tab: Tab): boolean {
    const key = tab.uri ? uriKey(tab.uri) : '';
    return !this.allTabs().some(
      (other) =>
        other !== tab && other.uri && uriKey(other.uri) === key && other.kind !== 'webviewPanel',
    );
  }

  /** The host disposed a webview panel (the extension called `dispose`). */
  disposeWebview(id: string): void {
    const tab = this.tab(id);
    if (!tab) return;
    const group = tab.group;
    this.detach(tab);
    this.deps.frames.dispose(id);
    this.viewStates.delete(id);
    if (group.tabs.length === 0) this.removeGroup(group);
    this.report();
  }

  async closeAll(): Promise<boolean> {
    for (const tab of this.allTabs()) {
      if (!(await this.close(tab))) return false;
    }
    return true;
  }

  setTitle(id: string, title: string): void {
    const tab = this.tab(id);
    if (!tab) return;
    tab.label = title;
    tab.header.querySelector('.tab-label')!.textContent = title;
    this.report();
  }

  /** A document's unsaved state changed: every tab showing it follows. */
  markDirty(uri: UriDto, dirty: boolean): void {
    const key = uriKey(uri);
    for (const tab of this.allTabs()) {
      if (tab.kind === 'webviewPanel' || !tab.uri || uriKey(tab.uri) !== key) continue;
      tab.dirty = dirty;
      tab.header.classList.toggle('dirty', dirty);
    }
    this.report();
  }

  dirtyUris(): UriDto[] {
    const seen = new Map<string, UriDto>();
    for (const tab of this.allTabs()) if (tab.dirty && tab.uri) seen.set(uriKey(tab.uri), tab.uri);
    return [...seen.values()];
  }

  cycle(step: 1 | -1): void {
    const group = this.activeGroup;
    if (group.tabs.length < 2 || !group.active) return;
    const index = group.tabs.indexOf(group.active);
    const next = group.tabs[(index + step + group.tabs.length) % group.tabs.length]!;
    this.activate(next, true);
  }

  async save(uri?: UriDto): Promise<void> {
    const target = uri ?? this.activeTab?.uri;
    if (!target) return;
    await this.deps.host()?.request(HostMethods.docSave, { uri: target });
  }

  async saveAll(): Promise<void> {
    for (const uri of this.dirtyUris()) await this.save(uri);
  }

  /** Open the active file again beside (a custom editor moves when it allows one view). */
  async split(): Promise<void> {
    const tab = this.activeTab;
    const host = this.deps.host();
    if (!tab || !host) return;
    if (!tab.uri) {
      this.reveal(tab.id, 'beside', false);
      return;
    }
    await host.request(HostMethods.openEditor, {
      uri: tab.uri,
      viewType: tab.kind === 'text' ? 'default' : tab.viewType,
      group: 'beside',
    });
  }

  // -------------------------------------------------------------------------------------------
  // Menus and title actions

  private async tabMenu(tab: Tab, x: number, y: number): Promise<void> {
    const items: MenuItemDto[] = [
      { id: 'close', label: 'Close' },
      { id: 'others', label: 'Close Others', enabled: tab.group.tabs.length > 1 },
      { id: 'all', label: 'Close All' },
      { type: 'separator' },
      { id: 'split', label: 'Open to the Side' },
    ];
    const ext = tab.uri?.path.toLowerCase().split('.').pop();
    if (this.deps.toSidePanel?.can(tab)) {
      items.push({ id: 'side', label: 'Move to the Right Panel' });
    }
    if (tab.uri && tab.kind !== 'text') items.push({ id: 'source', label: 'Open as Source Text' });
    if (tab.uri && tab.kind === 'text' && ext === 'tex') {
      items.push({ id: 'document', label: 'Open in Document View' });
    }
    if (tab.uri?.scheme === 'file') {
      items.push({ type: 'separator' }, { id: 'reveal', label: revealLabel() });
    }
    const chosen = await native.popupMenu(items, x, y);
    const host = this.deps.host();
    switch (chosen) {
      case 'close':
        await this.close(tab);
        break;
      case 'others':
        for (const other of [...tab.group.tabs]) if (other !== tab) await this.close(other);
        break;
      case 'all':
        for (const other of [...tab.group.tabs]) if (!(await this.close(other))) break;
        break;
      case 'split':
        this.activate(tab, false);
        await this.split();
        break;
      case 'side':
        this.deps.toSidePanel?.move(tab);
        break;
      case 'source':
        await host?.request(HostMethods.openEditor, { uri: tab.uri, viewType: 'default' });
        break;
      case 'document':
        await host?.request(HostMethods.openEditor, {
          uri: tab.uri,
          viewType: 'palimtex.documentView',
        });
        break;
      case 'reveal':
        await this.deps.commands.run('revealFileInOS', { $uri: tab.uri });
        break;
    }
  }

  /** The context a group's title actions are evaluated in: its own active editor. */
  private groupLookup(group: EditorGroup): (key: string) => ContextValue {
    const own = tabContext(group.active);
    return (key) => (key in own ? own[key] : this.deps.context.lookup(key));
  }

  /** A group's buttons (title-actions.ts says which; Settings only in the rightmost group). */
  renderActions(group: EditorGroup): void {
    const commands = editorTitleCommands(
      this.deps.contributions(),
      this.groupLookup(group),
      group === this.groups[this.groups.length - 1],
    );
    group.actions.replaceChildren(
      ...commands.map((command) =>
        h(
          'button',
          {
            class: 'action-button',
            title: command.title,
            onclick: () => {
              this.setActiveGroup(group);
              void this.deps.commands.run(command.command);
            },
          },
          buttonLabel(command.title),
        ),
      ),
    );
  }

  // -------------------------------------------------------------------------------------------
  // Telling the host and the rest of the workbench

  report(): void {
    if (this.reportPending) return;
    this.reportPending = true;
    queueMicrotask(() => {
      this.reportPending = false;
      this.flush();
    });
  }

  private flush(): void {
    const groups = this.groups;
    this.root.dataset.groups = String(groups.length);
    for (const group of groups) {
      group.element.classList.toggle('active', group === this.activeGroup);
      group.element.classList.toggle('empty', group.tabs.length === 0);
      this.renderActions(group);
    }
    // Webview frames follow their panes.
    for (const group of groups) {
      for (const tab of group.tabs) {
        if (tab.kind === 'text') continue;
        this.deps.frames.place(tab.id, tab.pane, group.active === tab);
      }
    }
    const state: TabsStateDto = {
      groups: groups.map((group) => ({
        tabs: group.tabs.map(tabDto),
        activeTabId: group.active?.id,
      })),
      activeGroup: this.activeGroupIndex,
      focus: this.deps.focusState(),
    };
    const host = this.deps.host();
    host?.notify(HostMethods.tabsChanged, state);
    for (const [index, group] of groups.entries()) {
      for (const tab of group.tabs) {
        if (tab.kind === 'text') continue;
        const visible = group.active === tab;
        const view: WebviewViewStateParams = {
          id: tab.id,
          visible,
          active: visible && index === this.activeGroupIndex,
          group: index,
        };
        const key = `${view.visible}|${view.active}|${view.group}`;
        if (this.viewStates.get(tab.id) === key) continue;
        this.viewStates.set(tab.id, key);
        host?.notify(HostMethods.webviewViewState, view);
      }
    }
    const context = tabContext(this.activeTab);
    for (const [key, value] of Object.entries(context)) this.deps.context.set(key, value);
    this.deps.context.set('multipleEditorGroups', groups.length > 1);
    this.deps.emptyChanged(this.allTabs().length === 0);
    this.deps.changed();
  }
}

function tabDto(tab: Tab): TabDto {
  return {
    id: tab.id,
    kind: tab.kind,
    label: tab.label,
    uri: tab.uri,
    viewType: tab.viewType,
    dirty: tab.dirty,
  };
}

const LANG_BY_EXT: Record<string, string> = {
  tex: 'latex',
  sty: 'latex',
  cls: 'latex',
  bib: 'bibtex',
  md: 'markdown',
  json: 'json',
  pdf: 'pdf',
};

/** VS Code's editor context keys for a tab (or none). */
export function tabContext(tab: Tab | undefined): Record<string, ContextValue> {
  const path = tab?.uri?.path ?? '';
  const filename = path.split('/').pop() ?? '';
  const dot = filename.lastIndexOf('.');
  const extname = dot > 0 ? filename.slice(dot).toLowerCase() : '';
  const langId =
    tab?.text?.languageId ?? LANG_BY_EXT[extname.slice(1)] ?? (tab?.uri ? 'plaintext' : '');
  return {
    activeEditor: tab
      ? tab.kind === 'text'
        ? 'workbench.editors.files.textFileEditor'
        : (tab.viewType ?? '')
      : '',
    activeCustomEditorId: tab?.kind === 'customEditor' ? (tab.viewType ?? '') : '',
    activeWebviewPanelId: tab?.kind === 'webviewPanel' ? (tab.viewType ?? '') : '',
    activeEditorIsDirty: tab?.dirty ?? false,
    resource: tab?.uri ? `${tab.uri.scheme}://${tab.uri.authority}${tab.uri.path}` : '',
    resourceFilename: filename,
    resourceExtname: extname,
    resourceLangId: langId,
    editorLangId: tab?.kind === 'text' ? langId : '',
  };
}

function revealLabel(): string {
  return navigator.userAgent.includes('Windows') ? 'Reveal in File Explorer' : 'Reveal in Finder';
}
