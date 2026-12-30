/**
 * The middle's header: the Document, PDF and Source switch, what is shown and whether it is saved
 * (KF D199; of the whole paper only while the left side is hidden; a close button on anything that
 * is not a view of the paper; Add to the paper on a .tex file no document reads, KF D83), and the
 * window's actions: Refresh, which says what it found (KF D130), Settings and Send to Agent
 * (KF D55), with how much waits to be sent (KF D87).
 */
import type { Contributions } from '../shared/contributions.js';
import { PAPER_VIEWS, type PaperView } from '../shared/paper-views.js';
import type { PaperDto, RefreshSaysDto, UriDto } from '../shared/protocol.js';
import type { CommandService, ContextKeys } from './commands.js';
import { h, iconButton } from './dom.js';
import type { OpenView } from './editors.js';
import { baseName } from './labels.js';
import { RefreshButton } from './refresh-button.js';
import { SavedMark } from './saved-mark.js';
import {
  buttonLabel,
  headerCommands,
  REFRESH_COMMAND,
  SEND_COMMAND,
  sendCount,
  sendTitle,
  waitingCount,
} from './title-actions.js';
import { paperViewOf, savedState, unsavedElsewhere, viewName } from './views.js';

/** Set by the extension: the comments and replies the next Send to Agent takes. */
const UNSENT_KEY = 'palimtex.unsent';
/** And the person's own changes it takes to be checked (KF D116). */
const TO_CHECK_KEY = 'palimtex.toCheck';

export type UnusedFile = PaperDto['unused'][number];

export interface ViewHeaderDeps {
  commands: CommandService;
  context: ContextKeys;
  contributions(): Contributions | undefined;
  choose(view: PaperView): void;
  close(): void;
  /** Suggest that the paper reads a .tex file, or show the suggestion that waits. */
  addToPaper(file: UnusedFile): void;
  /** A key's label on this platform. */
  shortcut(key: string): string;
}

export class ViewHeader {
  private readonly switchButtons = new Map<PaperView, HTMLButtonElement>();
  private readonly switchElement: HTMLDivElement;
  private readonly name: HTMLSpanElement;
  private readonly mark: SavedMark;
  private readonly unsavedBehind: HTMLSpanElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly addButton: HTMLButtonElement;
  private unused: UnusedFile | undefined;
  private readonly actions: HTMLDivElement;
  private readonly refresh: RefreshButton;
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
    this.mark = new SavedMark(`Unsaved changes: ${deps.shortcut('cmdorctrl+s')} saves them`);
    this.unsavedBehind = h('span', {
      class: 'unsaved-behind hidden',
      title: `Save with ${deps.shortcut('cmdorctrl+s')}`,
    });
    this.closeButton = iconButton(
      'close',
      `Close and go back (${deps.shortcut('cmdorctrl+w')})`,
      () => deps.close(),
      'small hidden',
    );
    this.addButton = h('button', {
      class: 'button small add-to-paper hidden',
      onclick: () => this.unused && deps.addToPaper(this.unused),
    });
    title.append(
      this.switchElement,
      h('div', { class: 'view-label' }, this.name, this.mark.element, this.closeButton),
      this.unsavedBehind,
      this.addButton,
    );
    this.actions = h('div', { class: 'header-actions' });
    this.refresh = new RefreshButton(
      () => void deps.commands.run(REFRESH_COMMAND),
      deps.shortcut('cmdorctrl+r'),
    );
    actions.append(this.refresh.said, this.mark.said, this.actions);
    deps.context.onChange((key) => {
      if (key === UNSENT_KEY || key === TO_CHECK_KEY) this.renderActions();
    });
  }

  /**
   * `unused`: what is shown, when it is a .tex file no document reads. `files`: this window's that
   * are not saved, whether a save takes long, and whether the paper's title is in sight.
   */
  update(
    active: OpenView | undefined,
    unseen: readonly PaperView[],
    hasPaper: boolean,
    unused: UnusedFile | undefined,
    files: { unsaved: readonly UriDto[]; isSaving: boolean; isTitleShown: boolean },
  ): void {
    const shown = paperViewOf(active);
    this.switchElement.classList.toggle('hidden', !hasPaper);
    for (const [view, button] of this.switchButtons) {
      button.setAttribute('aria-pressed', String(view === shown));
      button.classList.toggle('unseen', unseen.includes(view));
    }
    this.name.textContent = active ? viewName(active.label) : '';
    this.name.title = active?.uri?.path ?? '';
    this.mark.element.classList.toggle('hidden', !hasPaper);
    const state = savedState({ ...files, hasPaper, shown: active?.uri });
    this.mark.show(state, files.isSaving);
    const unsavedBehind = unsavedElsewhere(active?.uri, files.unsaved);
    this.unsavedBehind.textContent = unsavedBehind;
    this.unsavedBehind.classList.toggle('hidden', !unsavedBehind);
    this.closeButton.classList.toggle('hidden', !active || shown !== undefined);
    this.unused = unused;
    this.addButton.classList.toggle('hidden', !unused);
    if (unused) {
      const name = baseName(unused.file);
      this.addButton.textContent = unused.suggested
        ? `${unused.suggested} adds it`
        : 'Add to the paper';
      this.addButton.title = unused.suggested
        ? `Show the suggestion that puts ${name} in the paper`
        : `The paper does not read ${name} yet. This suggests the line that puts it in.`;
    }
    this.renderActions();
  }

  /** ⌘S is done: the check answers it, where it is here. */
  savedAsAsked(): void {
    this.mark.answer();
  }

  /** What Refresh does, or found. */
  refreshSays(says: RefreshSaysDto): void {
    this.refresh.show(says);
  }

  private renderActions(): void {
    const commands = headerCommands(this.deps.contributions(), this.deps.context.lookup);
    const waiting = this.deps.context.get(UNSENT_KEY);
    const toCheck = this.deps.context.get(TO_CHECK_KEY);
    const key = [
      waitingCount(waiting),
      waitingCount(toCheck),
      ...commands.map((command) => command.command),
    ].join(' ');
    if (key === this.shownActions) return;
    this.shownActions = key;
    this.actions.replaceChildren(
      ...commands.map(({ command, title }) => {
        if (command === REFRESH_COMMAND) return this.refresh.button;
        const label = buttonLabel(title);
        const send = command === SEND_COMMAND;
        const said = send ? sendTitle(label, waiting, toCheck) : label;
        const count = send ? sendCount(waiting, toCheck) : 0;
        return h(
          'button',
          {
            class: send ? 'button primary' : 'button quiet',
            title: said,
            'aria-label': said,
            onclick: () => void this.deps.commands.run(command),
          },
          label,
          ...(count > 0 ? [h('span', { class: 'waiting-count' }, String(count))] : []),
        );
      }),
    );
  }
}
