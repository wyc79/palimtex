/**
 * Editors: the workbench's tabs as `window.tabGroups`, text editors (`showTextDocument`,
 * `activeTextEditor`) and custom editors (Document View, PDF View). Which editor opens a file:
 * `.tex` in Document View and `.pdf` in PDF View when the extension registered them (the app's
 * own surfaces), everything else in the source editor; `vscode.openWith` chooses explicitly.
 */
import * as path from 'node:path';
import {
  WorkbenchMethods,
  type GroupTarget,
  type SelectionDto,
  type TabDto,
  type TabsStateDto,
} from '../../shared/protocol.js';
import type { DocumentRegistry, TextDocumentImpl } from './documents.js';
import { freshId, hostLog, runtime } from './runtime.js';
import {
  CancellationTokenSource,
  EventEmitter,
  Position,
  Range,
  Selection,
  TabInputCustom,
  TabInputText,
  TabInputWebview,
  TextEditorRevealType,
  Uri,
  type ViewColumn,
  ViewColumn as ViewColumnEnum,
  WorkspaceEdit,
  rangeToDto,
  selectionFromDto,
  selectionToDto,
  uriFromDto,
  uriToDto,
} from './types.js';
import { groupTargetOf, type WebviewPanelImpl, type WebviewService } from './webviews.js';

export interface CustomTextEditorProvider {
  resolveCustomTextEditor(
    document: TextDocumentImpl,
    panel: WebviewPanelImpl,
    token: CancellationTokenSource['token'],
  ): void | Promise<void>;
}

export interface CustomDocument {
  readonly uri: Uri;
  dispose(): void;
}

export interface CustomReadonlyEditorProvider {
  openCustomDocument(
    uri: Uri,
    context: { backupId?: string; untitledDocumentData?: Uint8Array },
    token: CancellationTokenSource['token'],
  ): CustomDocument | Promise<CustomDocument>;
  resolveCustomEditor(
    document: CustomDocument,
    panel: WebviewPanelImpl,
    token: CancellationTokenSource['token'],
  ): void | Promise<void>;
}

type AnyCustomProvider = CustomTextEditorProvider | CustomReadonlyEditorProvider;

interface ProviderEntry {
  provider: AnyCustomProvider;
  options: {
    webviewOptions?: { enableFindWidget?: boolean; retainContextWhenHidden?: boolean };
    supportsMultipleEditorsPerDocument?: boolean;
  };
}

/** The app's choice of editor for a file when nothing else says. */
const DEFAULT_EDITORS: Record<string, string> = {
  '.tex': 'palimtex.documentView',
  '.pdf': 'palimtex.pdfView',
};

export class TextEditorImpl {
  private selectionsValue: Selection[] = [new Selection(0, 0, 0, 0)];
  viewColumn: ViewColumn | undefined;
  options = { tabSize: 2, insertSpaces: true };
  visibleRanges: Range[] = [];

  constructor(
    readonly id: string,
    readonly document: TextDocumentImpl,
    private readonly service: EditorService,
  ) {}

  get selection(): Selection {
    return this.selectionsValue[0]!;
  }

  set selection(value: Selection) {
    this.selections = [value];
  }

  get selections(): Selection[] {
    return this.selectionsValue;
  }

  set selections(value: Selection[]) {
    this.selectionsValue = value.length > 0 ? value : [new Selection(0, 0, 0, 0)];
    runtime().workbench.notify(WorkbenchMethods.editorSelect, {
      editorId: this.id,
      selections: this.selectionsValue.map(selectionToDto),
    });
    this.service.selectionChanged(this);
  }

  revealRange(range: Range, revealType?: TextEditorRevealType): void {
    runtime().workbench.notify(WorkbenchMethods.editorReveal, {
      editorId: this.id,
      range: rangeToDto(range),
      center: revealType === TextEditorRevealType.InCenter,
    });
  }

  async edit(
    callback: (builder: {
      replace(location: Range | Position | Selection, value: string): void;
      insert(location: Position, value: string): void;
      delete(location: Range | Selection): void;
    }) => void,
  ): Promise<boolean> {
    const edit = new WorkspaceEdit();
    const uri = this.document.uri;
    callback({
      replace: (location, value) =>
        edit.replace(
          uri,
          location instanceof Position ? new Range(location, location) : location,
          value,
        ),
      insert: (location, value) => edit.insert(uri, location, value),
      delete: (location) => edit.delete(uri, location),
    });
    return this.service.documents.applyEdit(edit);
  }

  /** The person moved the cursor (from the workbench). */
  setSelectionsFromWorkbench(selections: SelectionDto[]): void {
    this.selectionsValue = selections.map(selectionFromDto);
    if (this.selectionsValue.length === 0) this.selectionsValue = [new Selection(0, 0, 0, 0)];
    this.service.selectionChanged(this);
  }
}

class TabImpl {
  constructor(
    readonly dto: TabDto,
    readonly group: TabGroupImpl,
  ) {}
  get label(): string {
    return this.dto.label;
  }
  get isActive(): boolean {
    return this.group.dto.activeTabId === this.dto.id;
  }
  get isDirty(): boolean {
    return this.dto.dirty ?? false;
  }
  get isPreview(): boolean {
    return this.dto.preview ?? false;
  }
  get isPinned(): boolean {
    return false;
  }
  get input(): unknown {
    const uri = this.dto.uri ? uriFromDto(this.dto.uri) : undefined;
    if (this.dto.kind === 'picture' || this.dto.kind === 'keptText') return undefined;
    if (this.dto.kind === 'text' && uri) return new TabInputText(uri);
    if (this.dto.kind === 'customEditor' && uri)
      return new TabInputCustom(uri, this.dto.viewType ?? '');
    return new TabInputWebview(this.dto.viewType ?? '');
  }
}

class TabGroupImpl {
  readonly tabs: TabImpl[];
  constructor(
    readonly dto: TabsStateDto['groups'][number],
    readonly index: number,
    private readonly state: TabsStateDto,
  ) {
    this.tabs = dto.tabs.map((tab) => new TabImpl(tab, this));
  }
  get isActive(): boolean {
    return this.state.activeGroup === this.index;
  }
  get viewColumn(): ViewColumn {
    return (this.index + 1) as ViewColumn;
  }
  get activeTab(): TabImpl | undefined {
    return this.tabs.find((tab) => tab.isActive);
  }
}

export class EditorService {
  private readonly providers = new Map<string, ProviderEntry>();
  private readonly textEditors = new Map<string, TextEditorImpl>();
  /** Text editors the workbench has been asked for and has not answered about (KF D79). */
  private readonly beingOpened = new Set<string>();
  /** Custom editor panels by `viewType|uri`. */
  private readonly customPanels = new Map<string, WebviewPanelImpl>();
  private state: TabsStateDto = { groups: [{ tabs: [] }], activeGroup: 0, focus: 'none' };
  private lastActiveTextEditor: TextEditorImpl | undefined;
  readonly onDidChangeActiveTextEditor = new EventEmitter<TextEditorImpl | undefined>();
  readonly onDidChangeVisibleTextEditors = new EventEmitter<TextEditorImpl[]>();
  readonly onDidChangeTextEditorSelection = new EventEmitter<{
    textEditor: TextEditorImpl;
    selections: Selection[];
    kind: undefined;
  }>();
  readonly onDidChangeTabs = new EventEmitter<unknown>();

  constructor(
    readonly documents: DocumentRegistry,
    private readonly webviews: WebviewService,
  ) {}

  registerProvider(
    viewType: string,
    provider: AnyCustomProvider,
    options: ProviderEntry['options'],
  ): void {
    this.providers.set(viewType, { provider, options });
  }

  hasProvider(viewType: string): boolean {
    return this.providers.has(viewType);
  }

  // -------------------------------------------------------------------------------------------
  // Tabs

  get tabGroups() {
    const state = this.state;
    const groups = state.groups.map((group, index) => new TabGroupImpl(group, index, state));
    return {
      all: groups,
      activeTabGroup: groups[state.activeGroup] ?? groups[0]!,
      onDidChangeTabs: this.onDidChangeTabs.event,
      onDidChangeTabGroups: new EventEmitter<unknown>().event,
      close: async () => false,
    };
  }

  get focus(): TabsStateDto['focus'] {
    return this.state.focus;
  }

  /** The workbench's tabs changed: close editors whose tab went, update the active editor. */
  tabsChanged(state: TabsStateDto): void {
    this.state = state;
    const openIds = new Set(state.groups.flatMap((group) => group.tabs.map((tab) => tab.id)));
    for (const [id, editor] of this.textEditors) {
      // One the workbench has not answered about yet may be in no tab, or shown by another's.
      if (!openIds.has(id) && !this.beingOpened.has(id)) {
        this.textEditors.delete(id);
        this.documents.release(editor.document);
      }
    }
    for (const [index, group] of state.groups.entries()) {
      for (const tab of group.tabs) {
        const editor = this.textEditors.get(tab.id);
        if (editor) editor.viewColumn = (index + 1) as ViewColumn;
      }
    }
    const active = this.activeTextEditor;
    if (active !== this.lastActiveTextEditor) {
      this.lastActiveTextEditor = active;
      this.onDidChangeActiveTextEditor.fire(active);
    }
    this.onDidChangeVisibleTextEditors.fire(this.visibleTextEditors);
    this.onDidChangeTabs.fire({ opened: [], closed: [], changed: [] });
  }

  get activeTextEditor(): TextEditorImpl | undefined {
    const group = this.state.groups[this.state.activeGroup];
    return group?.activeTabId ? this.textEditors.get(group.activeTabId) : undefined;
  }

  get visibleTextEditors(): TextEditorImpl[] {
    return this.state.groups
      .map((group) => (group.activeTabId ? this.textEditors.get(group.activeTabId) : undefined))
      .filter((editor): editor is TextEditorImpl => editor !== undefined);
  }

  textEditor(id: string): TextEditorImpl | undefined {
    return this.textEditors.get(id);
  }

  selectionChanged(editor: TextEditorImpl): void {
    this.onDidChangeTextEditorSelection.fire({
      textEditor: editor,
      selections: editor.selections,
      kind: undefined,
    });
  }

  // -------------------------------------------------------------------------------------------
  // Opening

  /** `window.showTextDocument`. */
  async showTextDocument(
    target: TextDocumentImpl | Uri,
    options?:
      | ViewColumn
      | { viewColumn?: ViewColumn; preserveFocus?: boolean; preview?: boolean; selection?: Range },
  ): Promise<TextEditorImpl> {
    const doc =
      target instanceof Uri ? await this.documents.open(target) : (target as TextDocumentImpl);
    const { group, preserveFocus } = groupTargetOf(options);
    const preview = typeof options === 'object' ? (options.preview ?? false) : false;
    const selection = typeof options === 'object' ? options.selection : undefined;
    return this.openText(doc, group, preserveFocus, preview, selection);
  }

  private async openText(
    doc: TextDocumentImpl,
    group: GroupTarget,
    preserveFocus: boolean,
    preview: boolean,
    selection: Range | undefined,
  ): Promise<TextEditorImpl> {
    const editorId = freshId('te');
    const editor = new TextEditorImpl(editorId, doc, this);
    this.textEditors.set(editorId, editor);
    this.documents.retain(doc);
    this.beingOpened.add(editorId);
    const result = await runtime()
      .workbench.request<{ editorId: string }>(WorkbenchMethods.openText, {
        editorId,
        uri: uriToDto(doc.uri),
        title: path.basename(doc.fileName),
        group,
        preserveFocus,
        preview,
        selection: selection
          ? selectionToDto(new Selection(selection.start, selection.end))
          : undefined,
      })
      .finally(() => this.beingOpened.delete(editorId));
    // The workbench reused a tab already showing the file.
    if (result.editorId !== editorId) {
      this.textEditors.delete(editorId);
      this.documents.release(doc);
      const existing = this.textEditors.get(result.editorId);
      if (existing) {
        if (selection) existing.selection = new Selection(selection.start, selection.end);
        return existing;
      }
      this.textEditors.set(editorId, editor);
      this.documents.retain(doc);
    }
    if (selection) editor.selection = new Selection(selection.start, selection.end);
    return editor;
  }

  /** The editor a file opens in by default here. */
  defaultViewType(uri: Uri): string | undefined {
    const viewType = DEFAULT_EDITORS[path.extname(uri.fsPath).toLowerCase()];
    return viewType && this.providers.has(viewType) ? viewType : undefined;
  }

  /** Open a file in its default editor (the explorer, `vscode.open`). */
  async open(uri: Uri, group: GroupTarget = 'active', preserveFocus = false): Promise<void> {
    const viewType = this.defaultViewType(uri);
    if (viewType) await this.openCustom(uri, viewType, group, preserveFocus);
    else
      await this.openText(await this.documents.open(uri), group, preserveFocus, false, undefined);
  }

  /** `vscode.openWith`: a custom editor by view type, or `default` for the text editor. */
  async openWith(
    uri: Uri,
    viewType: string,
    show?: ViewColumn | { viewColumn?: ViewColumn; preserveFocus?: boolean },
  ): Promise<void> {
    const { group, preserveFocus } = groupTargetOf(show);
    if (viewType === 'default' || !this.providers.has(viewType)) {
      await this.openText(await this.documents.open(uri), group, preserveFocus, false, undefined);
      return;
    }
    await this.openCustom(uri, viewType, group, preserveFocus);
  }

  private async openCustom(
    uri: Uri,
    viewType: string,
    group: GroupTarget,
    preserveFocus: boolean,
  ): Promise<void> {
    const entry = this.providers.get(viewType)!;
    const key = `${viewType}|${uri.toString()}`;
    const existing = this.customPanels.get(key);
    // One place, so one view of a file, also for an editor that could have several.
    if (existing && !existing.isDisposed) {
      existing.reveal(
        group === 'active' ? undefined : group === 'beside' ? ViewColumnEnum.Beside : group + 1,
        preserveFocus,
      );
      return;
    }
    const token = new CancellationTokenSource().token;
    const isText = 'resolveCustomTextEditor' in entry.provider;
    const textDoc = isText ? await this.documents.open(uri) : undefined;
    const customDoc = !isText
      ? await (entry.provider as CustomReadonlyEditorProvider).openCustomDocument(uri, {}, token)
      : undefined;
    const panel = this.webviews.createPanel(
      viewType,
      path.basename(uri.fsPath),
      { kind: 'editor', group, preserveFocus, customEditorUri: uriToDto(uri) },
      { ...entry.options.webviewOptions },
    );
    this.customPanels.set(key, panel);
    if (textDoc) this.documents.retain(textDoc);
    if (textDoc) this.documents.tellWhyReadOnly(textDoc);
    panel.onDidDispose(() => {
      if (this.customPanels.get(key) === panel) this.customPanels.delete(key);
      if (textDoc) this.documents.release(textDoc);
      customDoc?.dispose();
    });
    try {
      if (textDoc) {
        await (entry.provider as CustomTextEditorProvider).resolveCustomTextEditor(
          textDoc,
          panel,
          token,
        );
      } else {
        await (entry.provider as CustomReadonlyEditorProvider).resolveCustomEditor(
          customDoc!,
          panel,
          token,
        );
      }
    } catch (error) {
      hostLog(`opening ${uri.fsPath} in ${viewType} failed: ${String(error)}`);
      throw error;
    }
  }
}
