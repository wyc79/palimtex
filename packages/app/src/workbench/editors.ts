/**
 * The middle of the window: one view at a time (the rules are in views.ts). A view is a source
 * editor (CodeMirror; a Markdown note formatted), a picture of the folder, or a webview (Document
 * View, PDF View, Settings, Review Threads); webview views hold an empty pane that the webview's
 * frame is drawn over. The views behind the one
 * shown keep their place and their unsaved text. The host sees them as the tabs of one group
 * (`tabs.changed`), for `window.tabGroups`, the active editor and each panel's view state.
 */
import type { PaperView } from '../shared/paper-views.js';
import {
  HostMethods,
  type DocUpdatesParams,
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
import type { ContextKeys } from './commands.js';
import { h } from './dom.js';
import type { KeptTextView } from './kept-text.js';
import type { MarkdownDeps } from './markdown-editor.js';
import { TextEditorView, uriKey } from './text-editor.js';
import { FilesBeingSaved } from './saving.js';
import { paperViewOf, staysBehind, viewsToClose } from './views.js';
import type { WebviewFrames } from './webviews.js';

export interface OpenView {
  id: string;
  kind: TabKind;
  label: string;
  uri?: UriDto;
  viewType?: string;
  dirty: boolean;
  /** Opened behind the person's view and not looked at yet. */
  unseen: boolean;
  /** When it was last shown (a counter). */
  shownAt: number;
  pane: HTMLDivElement;
  text?: TextEditorView;
  /** A text kept of a file, which `text` shows. */
  kept?: KeptTextView;
}

export interface EditorAreaDeps {
  frames: WebviewFrames;
  context: ContextKeys;
  host(): RpcEndpoint | undefined;
  /** Ask before closing the last view of a file with unsaved changes. */
  confirmClose(label: string): Promise<'save' | 'discard' | 'cancel'>;
  /** What a Markdown note shown formatted needs; undefined for any other file. */
  noteOf(uri: UriDto): MarkdownDeps | undefined;
  /** The host could not save a file. */
  notSaved(label: string): void;
  /** ⌘S or Save All is done, and every file is saved; also when nothing was unsaved. */
  savedAsAsked?(): void;
  /** A picture of the folder as a data URL. */
  picture(uri: UriDto): Promise<string | undefined>;
  focusState(): TabsStateDto['focus'];
  changed(): void;
  /** The person went to another view, or another place of one. */
  movedOn?(): void;
  /** Save a file by itself, where that is on; whether it was. */
  saveByItself?(uri: UriDto): Promise<boolean>;
}

export class EditorArea {
  private readonly views: OpenView[] = [];
  private shown: OpenView | undefined;
  private clock = 0;
  private reportPending = false;
  private plainNotes = readPlainNotes();
  private readonly viewStates = new Map<string, string>();
  private readonly textEvents = {
    selection: (editor: TextEditorView) => {
      this.deps.host()?.notify(HostMethods.editorSelection, {
        editorId: editor.editorId,
        selections: editor.selections(),
      });
      this.deps.changed();
    },
    save: () => void this.save(),
    jumped: () => this.deps.movedOn?.(),
  };

  constructor(
    private readonly root: HTMLElement,
    private readonly deps: EditorAreaDeps,
    readonly beingSaved = new FilesBeingSaved(),
  ) {}

  get active(): OpenView | undefined {
    return this.shown;
  }

  all(): readonly OpenView[] {
    return this.views;
  }

  view(id: string): OpenView | undefined {
    return this.views.find((view) => view.id === id);
  }

  /** The open Document or Source of a file, or the PDF. */
  paperView(kind: PaperView, uri?: UriDto): OpenView | undefined {
    const key = uri && kind !== 'pdf' ? uriKey(uri) : undefined;
    return this.views.find(
      (view) =>
        paperViewOf(view) === kind &&
        (key === undefined || (view.uri !== undefined && uriKey(view.uri) === key)),
    );
  }

  // -------------------------------------------------------------------------------------------
  // Opening

  /** A webview panel or custom editor the host created. */
  openWebview(params: WebviewCreateParams): OpenView | undefined {
    if (params.placement.kind !== 'editor') return undefined;
    const { group, preserveFocus } = params.placement;
    this.deps.frames.create(params);
    return this.webviewView(params, group, preserveFocus);
  }

  /** A webview panel whose frame exists already (moved here from the right panel). */
  adoptWebview(params: WebviewCreateParams): OpenView {
    return this.webviewView(params, 'active', false);
  }

  private webviewView(
    params: WebviewCreateParams,
    target: GroupTarget | undefined,
    preserveFocus: boolean,
  ): OpenView {
    const uri = params.placement.kind === 'editor' ? params.placement.customEditorUri : undefined;
    const view = this.add({
      id: params.id,
      kind: uri ? 'customEditor' : 'webviewPanel',
      label: this.deps.frames.get(params.id)?.title ?? params.title,
      uri,
      viewType: params.viewType,
    });
    view.pane.classList.add('webview-pane');
    this.show(view, target, preserveFocus);
    return view;
  }

  /** Take a webview panel out of the middle and keep its frame (moved to the right panel). */
  releaseWebview(id: string): boolean {
    const view = this.view(id);
    if (!view || view.kind !== 'webviewPanel') return false;
    this.remove(view);
    this.report();
    return true;
  }

  /** `showTextDocument`: show the file's source, opening it when it is not open. */
  openText(params: OpenTextParams): { editorId: string } {
    const key = uriKey(params.uri);
    const existing = this.views.find(
      (view) => view.kind === 'text' && view.uri && uriKey(view.uri) === key,
    );
    if (existing?.text) {
      this.show(existing, params.group, params.preserveFocus);
      if (params.selection) existing.text.select(params.selection);
      return { editorId: existing.id };
    }
    const host = this.deps.host();
    if (!host) throw new Error('No folder is open');
    const note = this.deps.noteOf(params.uri);
    const text = new TextEditorView(
      params.editorId,
      params.uri,
      host,
      this.textEvents,
      note && { ...note, plain: this.plainNotes },
    );
    const view = this.add({
      id: params.editorId,
      kind: 'text',
      label: params.title,
      uri: params.uri,
    });
    view.text = text;
    view.pane.append(text.element);
    if (params.selection) text.select(params.selection);
    this.show(view, params.group, params.preserveFocus);
    void text.whenReady().then(() => {
      if (!params.preserveFocus && this.shown === view) text.focus();
      this.report();
    });
    return { editorId: params.editorId };
  }

  /** Notes formatted (false), or as they are in their files; kept for every paper. */
  get notesArePlain(): boolean {
    return this.plainNotes;
  }

  showNotesPlain(plain: boolean): void {
    this.plainNotes = plain;
    for (const { text } of this.views) text?.setPlain(plain);
    try {
      localStorage.setItem(PLAIN_NOTES_KEY, String(plain));
    } catch {
      // not kept
    }
  }

  /** A picture of the folder, as large as fits; a click shows it at its own size and back. */
  openPicture(uri: UriDto, label: string): void {
    const id = `picture:${uriKey(uri)}`;
    let view = this.view(id);
    if (!view) {
      view = this.add({ id, kind: 'picture', label, uri });
      view.pane.classList.add('picture-pane');
      view.pane.tabIndex = -1;
      this.drawPicture(view);
    }
    this.show(view, 'active', false);
  }

  private drawPicture({ pane, uri, label }: OpenView): void {
    void this.deps.picture(uri!).then((src) => {
      if (!src) {
        pane.replaceChildren(h('p', { class: 'muted' }, `${label} cannot be shown here.`));
        return;
      }
      const say = () =>
        pane.classList.contains('full-size') ? 'Fit in the window' : 'Show at its own size';
      const image = h('img', { src, alt: label, title: say() });
      image.addEventListener('click', () => {
        pane.classList.toggle('full-size');
        image.title = say();
      });
      pane.replaceChildren(image);
    });
  }

  /** Pictures changed on disk: the ones open, also in notes, are drawn again. */
  refreshPictures(): void {
    for (const view of this.views) {
      view.text?.refreshPictures();
      if (view.kind === 'picture') this.drawPicture(view);
    }
  }

  /** A text kept of a file, to be read: the one open, else the one `make` gives. */
  async openKeptText(id: string, make: () => Promise<KeptTextView>): Promise<void> {
    let view = this.view(id);
    if (!view) {
      const kept = await make();
      view = this.view(id);
      if (!view) {
        view = this.add({ id, kind: 'keptText', label: kept.name, uri: kept.uri });
        Object.assign(view, { kept, text: kept.text });
        view.pane.append(kept.text.element);
      }
    }
    this.show(view, 'active', false);
  }

  /**
   * Files changed, or the one given: a text kept of it is compared again while it is shown. One
   * behind another view is when it is shown again.
   */
  refreshKeptText(changed?: string): void {
    const kept = this.shown?.kept;
    if (kept && (changed === undefined || kept.file === changed)) void kept.refresh();
  }

  private add(spec: Pick<OpenView, 'id' | 'kind' | 'label' | 'uri' | 'viewType'>): OpenView {
    const key = spec.uri && spec.kind !== 'webviewPanel' ? uriKey(spec.uri) : undefined;
    const view: OpenView = {
      ...spec,
      dirty: this.views.some((other) => other.dirty && other.uri && uriKey(other.uri) === key),
      unseen: false,
      shownAt: ++this.clock,
      pane: h('div', { class: 'view-pane' }),
    };
    this.views.push(view);
    this.root.append(view.pane);
    return view;
  }

  // -------------------------------------------------------------------------------------------
  // Showing and closing

  private show(view: OpenView, target: GroupTarget | undefined, preserveFocus: boolean): void {
    if (view !== this.shown && staysBehind(target, preserveFocus, this.shown !== undefined)) {
      view.unseen = true;
      this.report();
    } else this.activate(view, !preserveFocus);
  }

  activate(view: OpenView, focus: boolean): void {
    if (this.shown !== view) {
      this.shown?.pane.classList.remove('active');
      this.shown = view;
      view.pane.classList.add('active');
      this.deps.movedOn?.();
      void view.kept?.refresh();
    }
    view.unseen = false;
    view.shownAt = ++this.clock;
    if (focus) this.focus(view);
    this.report();
    for (const spare of viewsToClose(this.views, view)) void this.close(spare);
  }

  focus(view: OpenView): void {
    if (view.text) view.text.focus();
    else if (view.kind === 'picture') view.pane.focus();
    else this.deps.frames.focus(view.id);
  }

  /** A webview panel's `reveal`. */
  reveal(id: string, target: GroupTarget | undefined, preserveFocus: boolean): void {
    const view = this.view(id);
    if (view) this.show(view, target, preserveFocus);
  }

  /** Take a view out; the one last shown before it takes its place. */
  private remove(view: OpenView): void {
    const index = this.views.indexOf(view);
    if (index < 0) return;
    this.views.splice(index, 1);
    this.viewStates.delete(view.id);
    view.pane.remove();
    if (this.shown !== view) return;
    this.shown = undefined;
    const previous = [...this.views].sort((a, b) => b.shownAt - a.shownAt)[0];
    if (previous) this.activate(previous, false);
  }

  /** Close a view; false when the person kept it (unsaved changes, Cancel). */
  async close(view: OpenView): Promise<boolean> {
    // Undone while it is written, a text is unsaved again once it is in the file.
    const key = view.uri && uriKey(view.uri);
    if (key && this.beingSaved.has(key)) {
      await this.beingSaved.done(key);
      return !this.view(view.id) || this.close(view);
    }
    if (view.dirty && view.uri && this.isLastOf(view)) {
      if (await this.deps.saveByItself?.(view.uri)) return this.close(view);
      const choice = await this.askToSave(view.label, view.uri);
      if (choice === 'cancel') return false;
      if (choice === 'save') {
        if (!(await this.save(view.uri))) return false;
        // Changed again while it was saved.
        if (view.dirty) return this.close(view);
      }
    }
    if (!this.view(view.id)) return true;
    const wasShown = this.shown === view;
    this.remove(view);
    if (view.text) view.text.dispose();
    else if (hasFrame(view)) {
      this.deps.host()?.notify(HostMethods.webviewClosed, { id: view.id });
      this.deps.frames.dispose(view.id);
    }
    if (wasShown && this.shown) this.focus(this.shown);
    this.report();
    return true;
  }

  /**
   * What the person says of a file with unsaved changes, which are gone once they give them up. It
   * is not saved by itself in the meantime (KF D203).
   */
  private async askToSave(label: string, uri: UriDto): Promise<'save' | 'discard' | 'cancel'> {
    const host = this.deps.host();
    const setAsked = (asked: boolean) => host?.notify(HostMethods.docAskedToSave, { uri, asked });
    setAsked(true);
    try {
      const choice = await this.deps.confirmClose(label);
      if (choice === 'discard') await host?.request(HostMethods.docRevert, { uri });
      return choice;
    } finally {
      setAsked(false);
    }
  }

  private isLastOf(view: OpenView): boolean {
    const key = view.uri ? uriKey(view.uri) : '';
    return !this.views.some(
      (other) =>
        other !== view && other.uri && uriKey(other.uri) === key && other.kind !== 'webviewPanel',
    );
  }

  /** The host disposed a webview panel (the extension called `dispose`). */
  disposeWebview(id: string): void {
    const view = this.view(id);
    if (!view) return;
    this.remove(view);
    this.deps.frames.dispose(id);
    this.report();
  }

  setTitle(id: string, title: string): void {
    const view = this.view(id);
    if (!view) return;
    view.label = title;
    this.report();
  }

  /** A document's text changed in the host: its source editor follows. */
  receive(params: DocUpdatesParams): void {
    const key = uriKey(params.uri);
    for (const { text } of this.views) if (text?.key === key) text.receive(params);
  }

  /** A document can only be read now, for the reason given; none: it can be changed again. */
  markReadOnly(uri: UriDto, why?: string): void {
    const key = uriKey(uri);
    for (const { text } of this.views) if (text?.key === key) text.setReadOnly(why);
  }

  /** A document's unsaved state changed: every view of it follows. */
  markDirty(uri: UriDto, dirty: boolean): void {
    const key = uriKey(uri);
    for (const view of this.views) {
      if (view.kind === 'webviewPanel' || !view.uri || uriKey(view.uri) !== key) continue;
      view.dirty = dirty;
    }
    this.report();
  }

  dirtyUris(): UriDto[] {
    const seen = new Map<string, UriDto>();
    for (const view of this.views) if (view.dirty && view.uri) seen.set(uriKey(view.uri), view.uri);
    return [...seen.values()];
  }

  /** The next or previous open view, in the order they were opened. */
  cycle(step: 1 | -1): void {
    if (this.views.length < 2 || !this.shown) return;
    const index = this.views.indexOf(this.shown);
    this.activate(this.views[(index + step + this.views.length) % this.views.length]!, true);
  }

  /**
   * The file given; else (⌘S) all unsaved text, whichever view is shown, or the file shown. Says
   * so when a file could not be saved; whether all were.
   */
  async save(uri?: UriDto): Promise<boolean> {
    if (uri) return (await this.saveFile(uri)) === 'saved';
    if (this.dirtyUris().length > 0) return this.saveAll();
    const done = this.shown?.uri ? await this.saveFile(this.shown.uri) : 'nothing to save';
    if (done !== 'not saved') this.answer();
    return done === 'saved';
  }

  /** ⌘S with something unsaved, and Save All. */
  async saveAll(): Promise<boolean> {
    let all = true;
    for (const uri of this.dirtyUris()) all = (await this.save(uri)) && all;
    if (all) this.answer();
    return all;
  }

  /** Nothing to save: the file has no text here, as a picture. */
  private async saveFile(uri: UriDto): Promise<'saved' | 'not saved' | 'nothing to save'> {
    const key = uriKey(uri);
    const saved = await this.deps
      .host()
      ?.request<boolean>(HostMethods.docSave, { uri })
      .catch(() => false);
    if (saved) return 'saved';
    const holdsText = (view: OpenView) =>
      (view.kind === 'text' || view.dirty) && view.uri && uriKey(view.uri) === key;
    // Otherwise the person was told why, or left it as it is.
    if (saved !== false) return 'not saved';
    if (!this.views.some(holdsText)) return 'nothing to save';
    this.deps.notSaved(uri.path.split('/').pop() ?? uri.path);
    return 'not saved';
  }

  /** Typed on meanwhile, there is something unsaved again. */
  private answer(): void {
    if (this.dirtyUris().length === 0) this.deps.savedAsAsked?.();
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
    // Webview frames follow their panes.
    for (const view of this.views) {
      if (hasFrame(view)) this.deps.frames.place(view.id, view.pane, view === this.shown);
    }
    const host = this.deps.host();
    const state: TabsStateDto = {
      groups: [{ tabs: this.views.map(tabDto), activeTabId: this.shown?.id }],
      activeGroup: 0,
      focus: this.deps.focusState(),
    };
    host?.notify(HostMethods.tabsChanged, state);
    for (const view of this.views) {
      if (!hasFrame(view)) continue;
      const visible = view === this.shown;
      const viewState: WebviewViewStateParams = {
        id: view.id,
        visible,
        active: visible,
        group: 0,
      };
      if (this.viewStates.get(view.id) === String(visible)) continue;
      this.viewStates.set(view.id, String(visible));
      host?.notify(HostMethods.webviewViewState, viewState);
    }
    for (const [key, value] of Object.entries(viewContext(this.shown)))
      this.deps.context.set(key, value);
    this.deps.changed();
  }
}

/** Drawn by a webview's frame over its pane. */
const hasFrame = (view: OpenView) => view.kind === 'customEditor' || view.kind === 'webviewPanel';

const PLAIN_NOTES_KEY = 'palimtex.plainNotes';
function readPlainNotes(): boolean {
  try {
    return localStorage.getItem(PLAIN_NOTES_KEY) === 'true';
  } catch {
    return false;
  }
}

function tabDto(view: OpenView): TabDto {
  return {
    id: view.id,
    kind: view.kind,
    label: view.label,
    uri: view.uri,
    viewType: view.viewType,
    dirty: view.dirty,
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

/** VS Code's editor context keys for a view (or none). */
function viewContext(view: OpenView | undefined): Record<string, ContextValue> {
  const path = view?.uri?.path ?? '';
  const filename = path.split('/').pop() ?? '';
  const dot = filename.lastIndexOf('.');
  const extname = dot > 0 ? filename.slice(dot).toLowerCase() : '';
  const langId =
    view?.text?.languageId ?? LANG_BY_EXT[extname.slice(1)] ?? (view?.uri ? 'plaintext' : '');
  return {
    activeEditor: view
      ? view.kind === 'text'
        ? 'workbench.editors.files.textFileEditor'
        : (view.viewType ?? '')
      : '',
    activeCustomEditorId: view?.kind === 'customEditor' ? (view.viewType ?? '') : '',
    activeWebviewPanelId: view?.kind === 'webviewPanel' ? (view.viewType ?? '') : '',
    activeEditorIsDirty: view?.dirty ?? false,
    resource: view?.uri ? `${view.uri.scheme}://${view.uri.authority}${view.uri.path}` : '',
    resourceFilename: filename,
    resourceExtname: extname,
    resourceLangId: langId,
    editorLangId: view?.kind === 'text' ? langId : '',
  };
}
