/**
 * The right panel's Review tab: the extension's webview view (`palimtex.reviewSidebar`, Review
 * & History). The host creates the view's webview the first time the tab is shown. Its title
 * actions (`view/title`) go in the panel's header, less those the app shows elsewhere (KF D55).
 */
import type { Contributions } from '../shared/contributions.js';
import { HostMethods } from '../shared/protocol.js';
import type { CommandService, ContextKeys } from './commands.js';
import { h } from './dom.js';
import { stripIcons } from './quick-input.js';
import type { SidePage, ToFind } from './side-panel.js';
import { buttonLabel, reviewTitleCommands } from './title-actions.js';
import type { WebviewFrames } from './webviews.js';

export class ReviewView implements SidePage {
  readonly body: HTMLDivElement;
  private actions: HTMLElement[] = [];
  private viewId: string | undefined;
  private webviewId: string | undefined;
  private resolving: Promise<void> | undefined;
  private visible = false;

  constructor(
    private readonly frames: WebviewFrames,
    private readonly commands: CommandService,
    private readonly context: ContextKeys,
  ) {
    this.body = h('div', { class: 'side-body webview-pane', dataset: { part: 'auxbar' } });
  }

  /** The extension's contributed view, once the host is ready. */
  configure(contributions: Contributions): void {
    const view = contributions.views[0];
    if (!view) return;
    this.viewId = view.id;
    this.actions = reviewTitleCommands(contributions, view.id, this.context.lookup).map((command) =>
      h(
        'button',
        {
          class: 'button quiet small',
          title: command.title,
          onclick: () => void this.commands.run(command.command),
        },
        stripIcons(buttonLabel(command.title)),
      ),
    );
  }

  toolbar(): HTMLElement[] {
    return this.actions;
  }

  /** The host created the view's webview. */
  attach(webviewId: string): void {
    this.webviewId = webviewId;
    this.frames.place(webviewId, this.body, this.visible);
  }

  owns(webviewId: string): boolean {
    return this.webviewId === webviewId;
  }

  find(): ToFind | undefined {
    const { webviewId: id } = this;
    return id === undefined
      ? undefined
      : { key: id, findIn: (tell) => this.frames.findIn(id, tell) };
  }

  get id(): string | undefined {
    return this.viewId;
  }

  /** The view's webview exists (the host is asked for it the first time the tab shows). */
  resolved(): Promise<void> {
    return this.resolving ?? Promise.resolve();
  }

  setShown(shown: boolean, focus: boolean): void {
    void this.setVisible(shown).then(() => {
      if (shown && focus) this.focus();
    });
  }

  /** The tab was shown or hidden. */
  async setVisible(visible: boolean): Promise<void> {
    this.visible = visible;
    if (visible && !this.webviewId && this.viewId) {
      this.resolving ??= this.commands
        .runHost<string>(HostMethods.resolveView, { viewId: this.viewId })
        .then(() => undefined);
      await this.resolving;
    }
    if (this.webviewId) {
      this.frames.place(this.webviewId, this.body, this.visible);
      this.commands.host?.notify(HostMethods.webviewViewState, {
        id: this.webviewId,
        visible: this.visible,
        active: this.visible,
        group: 0,
      });
    }
  }

  focus(): void {
    if (this.webviewId) this.frames.focus(this.webviewId);
  }
}
