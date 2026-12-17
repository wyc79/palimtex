/**
 * The Review part on the right: the extension's webview view (`palimtex.reviewSidebar`,
 * Review & History) with its title actions (`view/title`). The host creates the view's
 * webview the first time the part is shown.
 */
import type { Contributions } from '../shared/contributions.js';
import { HostMethods } from '../shared/protocol.js';
import { whenHolds } from '../shared/when.js';
import type { CommandService, ContextKeys } from './commands.js';
import { h } from './dom.js';
import { stripIcons } from './quick-input.js';
import type { WebviewFrames } from './webviews.js';

export class ReviewView {
  readonly element: HTMLDivElement;
  private readonly title: HTMLSpanElement;
  private readonly actions: HTMLDivElement;
  private readonly body: HTMLDivElement;
  private viewId: string | undefined;
  private webviewId: string | undefined;
  private resolving: Promise<void> | undefined;
  private visible = false;

  constructor(
    parent: HTMLElement,
    private readonly frames: WebviewFrames,
    private readonly commands: CommandService,
    private readonly context: ContextKeys,
  ) {
    this.title = h('span', { class: 'part-title' }, 'Review');
    this.actions = h('div', { class: 'part-actions' });
    this.body = h('div', { class: 'view-body webview-pane' });
    this.element = h(
      'div',
      { class: 'review-view' },
      h('div', { class: 'part-header' }, this.title, this.actions),
      this.body,
    );
    parent.append(this.element);
  }

  /** The extension's contributed view, once the host is ready. */
  configure(contributions: Contributions): void {
    const view = contributions.views[0];
    if (!view) return;
    this.viewId = view.id;
    this.title.textContent = view.name;
    const lookup = (key: string) => (key === 'view' ? view.id : this.context.lookup(key));
    const items = (contributions.menus['view/title'] ?? [])
      .filter((item) => item.command && whenHolds(item.when, lookup))
      .sort((a, b) => order(a.group) - order(b.group));
    this.actions.replaceChildren(
      ...items.flatMap((item) => {
        const command = contributions.commands.find((c) => c.command === item.command);
        if (!command) return [];
        return [
          h(
            'button',
            {
              class: 'action-button',
              title: command.title,
              onclick: () => void this.commands.run(command.command),
            },
            stripIcons(command.title.replace(/^PalimTeX:\s*/, '').replace(/…$/, '')),
          ),
        ];
      }),
    );
  }

  /** The host created the view's webview. */
  attach(webviewId: string): void {
    this.webviewId = webviewId;
    this.frames.place(webviewId, this.body, this.visible);
  }

  owns(webviewId: string): boolean {
    return this.webviewId === webviewId;
  }

  get id(): string | undefined {
    return this.viewId;
  }

  /** The part was shown or hidden. */
  async setVisible(visible: boolean): Promise<void> {
    this.visible = visible;
    if (visible && !this.webviewId && this.viewId) {
      this.resolving ??= this.commands
        .runHost<string>(HostMethods.resolveView, { viewId: this.viewId })
        .then(() => undefined);
      await this.resolving;
    }
    if (this.webviewId) {
      this.frames.place(this.webviewId, this.body, visible);
      this.commands.host?.notify(HostMethods.webviewViewState, {
        id: this.webviewId,
        visible,
        active: visible,
        group: 0,
      });
    }
  }

  focus(): void {
    if (this.webviewId) this.frames.focus(this.webviewId);
  }
}

function order(group: string | undefined): number {
  const at = group?.split('@')[1];
  return at ? Number(at) : 0;
}
