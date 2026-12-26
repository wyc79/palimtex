/**
 * Webviews, webview panels and webview views. A webview's page lives in the workbench as an
 * iframe on its own origin; the host keeps the objects the extension holds and relays messages.
 */
import {
  WorkbenchMethods,
  type GroupTarget,
  type WebviewOptionsDto,
  type WebviewPlacement,
  type WebviewViewStateParams,
} from '../../shared/protocol.js';
import { WEBVIEW_SCHEME, webviewOrigin, webviewResourceUri } from '../../shared/webview-urls.js';
import { freshId, runtime } from './runtime.js';
import { EventEmitter, Uri, ViewColumn, type CancellationToken } from './types.js';

export interface WebviewOptions {
  enableScripts?: boolean;
  enableForms?: boolean;
  enableCommandUris?: boolean;
  localResourceRoots?: readonly Uri[];
}

export interface WebviewPanelOptions {
  enableFindWidget?: boolean;
  retainContextWhenHidden?: boolean;
}

function optionsDto(options: WebviewOptions & WebviewPanelOptions): WebviewOptionsDto {
  return {
    enableScripts: options.enableScripts ?? false,
    retainContextWhenHidden: options.retainContextWhenHidden ?? false,
    enableFindWidget: options.enableFindWidget ?? false,
    localResourceRoots: (options.localResourceRoots ?? [])
      .filter((uri) => uri.scheme === 'file')
      .map((uri) => uri.fsPath),
  };
}

/** VS Code's `ViewColumn` (or show options) as the workbench's group target. */
export function groupTargetOf(
  show: ViewColumn | { viewColumn?: ViewColumn; preserveFocus?: boolean } | undefined,
): { group: GroupTarget; preserveFocus: boolean } {
  const column = typeof show === 'object' ? show.viewColumn : show;
  const preserveFocus = typeof show === 'object' ? (show.preserveFocus ?? false) : false;
  if (column === undefined || column === ViewColumn.Active)
    return { group: 'active', preserveFocus };
  if (column === ViewColumn.Beside) return { group: 'beside', preserveFocus };
  return { group: Math.max(0, column - 1), preserveFocus };
}

export class WebviewImpl {
  private htmlValue = '';
  private optionsValue: WebviewOptions;
  private disposed = false;
  readonly messages = new EventEmitter<unknown>();
  readonly onDidReceiveMessage = this.messages.event;
  readonly cspSource: string;

  constructor(
    readonly id: string,
    options: WebviewOptions,
    private readonly panelOptions: WebviewPanelOptions,
  ) {
    this.optionsValue = options;
    this.cspSource = webviewOrigin(id);
  }

  get html(): string {
    return this.htmlValue;
  }

  set html(value: string) {
    this.htmlValue = value;
    if (this.disposed) return;
    runtime().workbench.notify(WorkbenchMethods.webviewHtml, {
      id: this.id,
      html: value,
      roots: this.dto().localResourceRoots,
    });
  }

  get options(): WebviewOptions {
    return this.optionsValue;
  }

  set options(value: WebviewOptions) {
    this.optionsValue = value;
    if (this.disposed) return;
    runtime().workbench.notify(WorkbenchMethods.webviewOptions, {
      id: this.id,
      options: this.dto(),
    });
  }

  dto(): WebviewOptionsDto {
    return optionsDto({ ...this.optionsValue, ...this.panelOptions });
  }

  asWebviewUri(uri: Uri): Uri {
    if (uri.scheme !== 'file') return uri;
    return webviewResourceUri(this.id, uri);
  }

  postMessage(message: unknown): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    runtime().workbench.notify(WorkbenchMethods.webviewPost, { id: this.id, message });
    return Promise.resolve(true);
  }

  markDisposed(): void {
    this.disposed = true;
    this.messages.dispose();
  }
}

export interface ViewStateChangeEvent {
  webviewPanel: WebviewPanelImpl;
}

export class WebviewPanelImpl {
  readonly webview: WebviewImpl;
  iconPath: unknown;
  viewColumn: ViewColumn | undefined;
  active = true;
  visible = true;
  private titleValue: string;
  private disposed = false;
  private readonly disposeEmitter = new EventEmitter<void>();
  private readonly viewStateEmitter = new EventEmitter<ViewStateChangeEvent>();
  readonly onDidDispose = this.disposeEmitter.event;
  readonly onDidChangeViewState = this.viewStateEmitter.event;

  constructor(
    private readonly service: WebviewService,
    readonly viewType: string,
    title: string,
    readonly options: WebviewPanelOptions,
    webviewOptions: WebviewOptions,
  ) {
    this.titleValue = title;
    this.webview = new WebviewImpl(freshId('wv'), webviewOptions, options);
  }

  get title(): string {
    return this.titleValue;
  }

  set title(value: string) {
    this.titleValue = value;
    if (!this.disposed) {
      runtime().workbench.notify(WorkbenchMethods.webviewTitle, {
        id: this.webview.id,
        title: value,
      });
    }
  }

  reveal(viewColumn?: ViewColumn, preserveFocus?: boolean): void {
    if (this.disposed) return;
    const target =
      viewColumn === undefined
        ? { group: undefined, preserveFocus: preserveFocus ?? false }
        : groupTargetOf(viewColumn);
    runtime().workbench.notify(WorkbenchMethods.webviewReveal, {
      id: this.webview.id,
      group: target.group,
      preserveFocus: preserveFocus ?? false,
    });
  }

  dispose(): void {
    if (this.disposed) return;
    runtime().workbench.notify(WorkbenchMethods.webviewDispose, { id: this.webview.id });
    this.closed();
  }

  /** The tab was closed (by the person or by `dispose`). */
  closed(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
    this.visible = false;
    this.service.forget(this.webview.id);
    this.webview.markDisposed();
    this.disposeEmitter.fire();
    this.disposeEmitter.dispose();
    this.viewStateEmitter.dispose();
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  setViewState(state: WebviewViewStateParams): void {
    const changed = state.active !== this.active || state.visible !== this.visible;
    const column = (state.group + 1) as ViewColumn;
    const moved = column !== this.viewColumn;
    this.active = state.active;
    this.visible = state.visible;
    this.viewColumn = column;
    if (changed || moved) this.viewStateEmitter.fire({ webviewPanel: this });
  }
}

export class WebviewViewImpl {
  readonly webview: WebviewImpl;
  title: string | undefined;
  description: string | undefined;
  badge: unknown;
  visible = true;
  private readonly disposeEmitter = new EventEmitter<void>();
  private readonly visibilityEmitter = new EventEmitter<void>();
  readonly onDidDispose = this.disposeEmitter.event;
  readonly onDidChangeVisibility = this.visibilityEmitter.event;

  constructor(
    readonly viewType: string,
    options: WebviewPanelOptions,
  ) {
    this.webview = new WebviewImpl(freshId('wv'), {}, options);
  }

  show(preserveFocus?: boolean): void {
    void runtime().workbench.request(WorkbenchMethods.executeCommand, {
      id: 'palimtex.app.showView',
      args: [this.viewType, preserveFocus ?? false],
    });
  }

  setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    this.visibilityEmitter.fire();
  }

  closed(): void {
    this.webview.markDisposed();
    this.disposeEmitter.fire();
  }
}

export interface WebviewViewProvider {
  resolveWebviewView(
    view: WebviewViewImpl,
    context: { state: unknown },
    token: CancellationToken,
  ): void | Promise<void>;
}

/** Every live webview by id, to route the workbench's events to the right object. */
export class WebviewService {
  private readonly panels = new Map<string, WebviewPanelImpl>();
  private readonly views = new Map<string, WebviewViewImpl>();
  readonly viewProviders = new Map<
    string,
    { provider: WebviewViewProvider; options: WebviewPanelOptions }
  >();
  private readonly resolvedViews = new Map<string, WebviewViewImpl>();
  /** What a view sent, and when the extension is done with it. */
  readonly onDidSend = new EventEmitter<{ message: unknown; handled: Promise<unknown> }>();

  createPanel(
    viewType: string,
    title: string,
    placement: WebviewPlacement,
    options: WebviewOptions & WebviewPanelOptions,
  ): WebviewPanelImpl {
    const panel = new WebviewPanelImpl(
      this,
      viewType,
      title,
      {
        enableFindWidget: options.enableFindWidget,
        retainContextWhenHidden: options.retainContextWhenHidden,
      },
      options,
    );
    this.panels.set(panel.webview.id, panel);
    runtime().workbench.notify(WorkbenchMethods.webviewCreate, {
      id: panel.webview.id,
      viewType,
      title,
      options: panel.webview.dto(),
      placement,
    });
    return panel;
  }

  panel(id: string): WebviewPanelImpl | undefined {
    return this.panels.get(id);
  }

  allPanels(): WebviewPanelImpl[] {
    return [...this.panels.values()];
  }

  forget(id: string): void {
    this.panels.delete(id);
  }

  /** The workbench showed a view for the first time: create its webview and let its provider fill it. */
  async resolveView(viewId: string): Promise<string | undefined> {
    const existing = this.resolvedViews.get(viewId);
    if (existing) return existing.webview.id;
    const entry = this.viewProviders.get(viewId);
    if (!entry) return undefined;
    const view = new WebviewViewImpl(viewId, entry.options);
    this.resolvedViews.set(viewId, view);
    this.views.set(view.webview.id, view);
    runtime().workbench.notify(WorkbenchMethods.webviewCreate, {
      id: view.webview.id,
      viewType: viewId,
      title: '',
      options: view.webview.dto(),
      placement: { kind: 'view', viewId },
    });
    await entry.provider.resolveWebviewView(
      view,
      { state: undefined },
      {
        isCancellationRequested: false,
        onCancellationRequested: new EventEmitter<void>().event,
      },
    );
    return view.webview.id;
  }

  message(id: string, message: unknown): void {
    const webview = this.panels.get(id)?.webview ?? this.views.get(id)?.webview;
    const handled = Promise.allSettled(webview?.messages.fire(message) ?? []);
    this.onDidSend.fire({ message, handled });
  }

  closed(id: string): void {
    this.panels.get(id)?.closed();
  }

  viewState(state: WebviewViewStateParams): void {
    const panel = this.panels.get(state.id);
    if (panel) {
      panel.setViewState(state);
      return;
    }
    this.views.get(state.id)?.setVisible(state.visible);
  }
}

export { WEBVIEW_SCHEME };
