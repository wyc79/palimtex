/**
 * The middle's header: the Document, PDF and Source switch, what is shown (a dot while it has
 * unsaved changes; a close button on anything that is not a view of the paper), and the
 * window's two actions, Settings and Send to Agent (KF D55).
 */
import type { Contributions } from '../shared/contributions.js';
import { PAPER_VIEWS, type PaperView } from '../shared/paper-views.js';
import type { CommandService, ContextKeys } from './commands.js';
import { h, iconButton } from './dom.js';
import type { OpenView } from './editors.js';
import { buttonLabel, headerCommands, SEND_COMMAND } from './title-actions.js';
import { paperViewOf, viewName } from './views.js';

export interface ViewHeaderDeps {
  commands: CommandService;
  context: ContextKeys;
  contributions(): Contributions | undefined;
  choose(view: PaperView): void;
  close(): void;
  /** A key's label on this platform. */
  shortcut(key: string): string;
}

export class ViewHeader {
  private readonly switchButtons = new Map<PaperView, HTMLButtonElement>();
  private readonly switchElement: HTMLDivElement;
  private readonly name: HTMLSpanElement;
  private readonly unsaved: HTMLSpanElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly actions: HTMLDivElement;
  private shownActions = '';

  constructor(
    title: HTMLElement,
    actions: HTMLElement,
    private readonly deps: ViewHeaderDeps,
  ) {
    this.switchElement = h('div', { class: 'view-switch', role: 'group', 'aria-label': 'View' });
    for (const view of PAPER_VIEWS) {
      const button = h(
        'button',
        {
          class: 'view-option',
          title: `${view.title} (${deps.shortcut(view.key)})`,
          'aria-pressed': 'false',
          onclick: () => deps.choose(view.id),
        },
        view.label,
      );
      this.switchButtons.set(view.id, button);
      this.switchElement.append(button);
    }
    this.name = h('span', { class: 'view-name' });
    this.unsaved = h('span', { class: 'unsaved-dot hidden', title: 'Unsaved changes' });
    this.closeButton = iconButton(
      'close',
      `Close and go back (${deps.shortcut('cmdorctrl+w')})`,
      () => deps.close(),
      'small hidden',
    );
    title.append(
      this.switchElement,
      h('div', { class: 'view-label' }, this.name, this.unsaved, this.closeButton),
    );
    this.actions = h('div', { class: 'header-actions' });
    actions.append(this.actions);
  }

  update(active: OpenView | undefined, unseen: readonly PaperView[], hasPaper: boolean): void {
    const shown = paperViewOf(active);
    this.switchElement.classList.toggle('hidden', !hasPaper);
    for (const [view, button] of this.switchButtons) {
      button.setAttribute('aria-pressed', String(view === shown));
      button.classList.toggle('unseen', unseen.includes(view));
    }
    this.name.textContent = active ? viewName(active.label) : '';
    this.name.title = active?.uri?.path ?? '';
    this.unsaved.classList.toggle('hidden', !active?.dirty);
    this.closeButton.classList.toggle('hidden', !active || shown !== undefined);
    this.renderActions();
  }

  private renderActions(): void {
    const commands = headerCommands(this.deps.contributions(), this.deps.context.lookup);
    const key = commands.map((command) => command.command).join(' ');
    if (key === this.shownActions) return;
    this.shownActions = key;
    this.actions.replaceChildren(
      ...commands.map(({ command, title }) =>
        h(
          'button',
          {
            class: command === SEND_COMMAND ? 'button primary' : 'button quiet',
            title: buttonLabel(title),
            onclick: () => void this.deps.commands.run(command),
          },
          buttonLabel(title),
        ),
      ),
    );
  }
}
