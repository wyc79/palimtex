/**
 * Quick input: the box at the top of the window for `showQuickPick`, `showInputBox`,
 * `createQuickPick` and `createInputBox` (driven by the host), and for the workbench's own
 * Command Palette and Go to File. Items are filtered here; indexes always refer to the
 * unfiltered list, as the host expects.
 */
import type { QuickInputState, QuickItemDto } from '../shared/protocol.js';
import { h, icon } from './dom.js';

export interface QuickController {
  /** `second`: what the second box says, where there is one. */
  accept(value: string, selected: number[], second?: string): void;
  value?(value: string, second?: string): void;
  active?(active: number[]): void;
  selection?(selected: number[]): void;
  button?(index: number): void;
  /** The person dismissed it (Escape, a click outside). */
  hide(): void;
}

interface Shown {
  state: QuickInputState;
  controller: QuickController;
  /** Indexes of the items shown, in order. */
  visible: number[];
  activePos: number;
  selected: Set<number>;
  lastValue: string;
}

/** Fuzzy match: the query's characters in order; contiguous and earlier matches score higher. */
export function matchScore(query: string, text: string): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return 1000 - direct;
  let score = 0;
  let from = 0;
  let previous = -2;
  for (const char of q) {
    if (char === ' ') continue;
    const at = t.indexOf(char, from);
    if (at < 0) return 0;
    score += at === previous + 1 ? 5 : 1;
    previous = at;
    from = at + 1;
  }
  return score;
}

/** Which items show for a query, best first (separators only when there is no query). */
export function filterItems(
  items: QuickItemDto[],
  query: string,
  options: { matchOnDescription?: boolean; matchOnDetail?: boolean } = {},
): number[] {
  if (!query.trim()) return items.map((_, index) => index);
  const scored: { index: number; score: number }[] = [];
  for (const [index, item] of items.entries()) {
    if (item.separator) continue;
    let score = matchScore(query.trim(), item.label);
    if (options.matchOnDescription && item.description) {
      score = Math.max(score, matchScore(query.trim(), item.description) / 2);
    }
    if (options.matchOnDetail && item.detail)
      score = Math.max(score, matchScore(query.trim(), item.detail) / 2);
    if (score > 0 || item.alwaysShow) scored.push({ index, score });
  }
  return scored.sort((a, b) => b.score - a.score || a.index - b.index).map((entry) => entry.index);
}

export class QuickInputWidget {
  private readonly element: HTMLDivElement;
  private readonly titleBar: HTMLDivElement;
  private readonly input: HTMLInputElement;
  /** The second box, with its name before it. */
  private readonly second: HTMLInputElement;
  private readonly secondLabel: HTMLSpanElement;
  private readonly secondRow: HTMLLabelElement;
  private readonly message: HTMLDivElement;
  private readonly list: HTMLDivElement;
  private readonly progress: HTMLDivElement;
  private shown: Shown | undefined;
  private previousFocus: Element | null = null;
  onVisibility: (visible: boolean) => void = () => undefined;

  constructor(parent: HTMLElement) {
    this.titleBar = h('div', { class: 'quick-title' });
    this.input = h('input', { class: 'quick-filter', type: 'text', spellcheck: false });
    this.second = h('input', { class: 'quick-filter', type: 'text', spellcheck: false });
    this.secondLabel = h('span', {});
    this.secondRow = h('label', { class: 'quick-second hidden' }, this.secondLabel, this.second);
    this.message = h('div', { class: 'quick-message' });
    this.progress = h('div', { class: 'quick-progress' });
    this.list = h('div', { class: 'quick-list', role: 'listbox' });
    this.element = h(
      'div',
      { class: 'quick-input hidden', role: 'dialog' },
      this.titleBar,
      this.input,
      this.secondRow,
      this.progress,
      this.message,
      this.list,
    );
    parent.append(this.element);
    for (const box of [this.input, this.second]) {
      box.addEventListener('input', () => this.onInput());
      box.addEventListener('keydown', (event) => this.onKey(event));
      box.addEventListener('blur', () => {
        setTimeout(() => {
          if (!this.shown || this.shown.state.ignoreFocusOut) return;
          if (this.element.contains(document.activeElement)) return;
          this.dismiss();
        }, 0);
      });
    }
    this.list.addEventListener('mousedown', (event) => event.preventDefault());
  }

  get visibleId(): string | undefined {
    return this.shown?.state.id;
  }

  /** Show a new quick input, or update the one showing when the id is the same. */
  show(state: QuickInputState, controller: QuickController): void {
    const same = this.shown?.state.id === state.id;
    if (!same) {
      if (this.shown) this.shown.controller.hide();
      const selected = new Set(
        state.selectedIndexes ??
          (state.items ?? []).flatMap((item, index) => (item.picked ? [index] : [])),
      );
      this.shown = { state, controller, visible: [], activePos: 0, selected, lastValue: '' };
      this.input.value = '';
      this.second.value = state.second?.value ?? '';
      this.previousFocus = document.activeElement;
    } else {
      const shown = this.shown!;
      shown.state = state;
      shown.controller = controller;
      if (state.selectedIndexes) shown.selected = new Set(state.selectedIndexes);
    }
    const shown = this.shown!;
    // The extension's value wins only when it set one (not our own echo).
    if (state.value !== undefined && state.value !== shown.lastValue) {
      this.input.value = state.value;
      shown.lastValue = state.value;
    }
    this.render(!same);
    if (!same) {
      this.element.classList.remove('hidden');
      this.onVisibility(true);
      this.input.focus();
      if (state.kind === 'input' && state.value) this.input.select();
    }
  }

  /** Hide without telling the controller (the host hid it). */
  hide(id?: string): void {
    if (!this.shown || (id !== undefined && this.shown.state.id !== id)) return;
    this.close();
  }

  private dismiss(): void {
    const shown = this.shown;
    if (!shown) return;
    this.close();
    shown.controller.hide();
  }

  private close(): void {
    this.shown = undefined;
    this.element.classList.add('hidden');
    this.onVisibility(false);
    const previous = this.previousFocus as HTMLElement | null;
    this.previousFocus = null;
    if (previous && previous !== document.body && previous.isConnected) previous.focus();
  }

  private render(reset: boolean): void {
    const shown = this.shown!;
    const { state } = shown;
    this.input.placeholder = state.placeholder ?? '';
    this.input.type = state.password ? 'password' : 'text';
    this.input.disabled = state.enabled === false;
    this.secondLabel.textContent = state.second?.label ?? '';
    this.second.placeholder = state.second?.placeholder ?? '';
    this.secondRow.classList.toggle('hidden', !state.second);
    this.progress.classList.toggle('busy', state.busy === true);
    const buttons = (state.buttons ?? []).map((button, index) =>
      h(
        'button',
        {
          class: button.back ? 'icon-button small' : 'button quiet small',
          title: button.tooltip ?? (button.back ? 'Back' : ''),
          onclick: () => shown.controller.button?.(index),
        },
        button.back ? icon('arrowLeft') : (button.tooltip ?? 'More'),
      ),
    );
    this.titleBar.replaceChildren(...buttons, h('span', {}, state.title ?? ''));
    this.titleBar.classList.toggle('hidden', !state.title && buttons.length === 0);
    const messageText =
      state.validationMessage ?? (state.kind === 'input' ? state.prompt : undefined);
    this.message.textContent = messageText ?? '';
    this.message.className = `quick-message ${state.validationMessage ? (state.validationSeverity ?? 'error') : ''}`;
    this.message.classList.toggle('hidden', !messageText);
    if (state.kind === 'pick') {
      this.filter(reset);
    } else {
      this.list.replaceChildren();
      this.list.classList.add('hidden');
    }
  }

  private filter(reset: boolean): void {
    const shown = this.shown!;
    const items = shown.state.items ?? [];
    const activeIndex = shown.visible[shown.activePos];
    shown.visible = filterItems(items, this.input.value, shown.state);
    if (reset || activeIndex === undefined || !shown.visible.includes(activeIndex)) {
      const requested = shown.state.activeIndexes?.[0];
      const pos = requested !== undefined ? shown.visible.indexOf(requested) : -1;
      shown.activePos =
        pos >= 0 ? pos : shown.visible.findIndex((index) => !items[index]?.separator);
    } else {
      shown.activePos = shown.visible.indexOf(activeIndex);
    }
    this.renderList();
    this.reportActive();
  }

  private renderList(): void {
    const shown = this.shown!;
    const items = shown.state.items ?? [];
    const rows = shown.visible.slice(0, 500).map((index, pos) => {
      const item = items[index]!;
      if (item.separator) return h('div', { class: 'quick-separator' }, item.label);
      const check = shown.state.canPickMany
        ? h('input', { type: 'checkbox', checked: shown.selected.has(index), tabindex: -1 })
        : null;
      const row = h(
        'div',
        { class: `quick-item${pos === shown.activePos ? ' active' : ''}`, role: 'option' },
        check,
        h(
          'div',
          { class: 'quick-item-text' },
          h(
            'div',
            { class: 'quick-item-main' },
            h('span', { class: 'quick-label' }, stripIcons(item.label)),
            item.description
              ? h('span', { class: 'quick-description' }, stripIcons(item.description))
              : null,
          ),
          item.detail ? h('div', { class: 'quick-detail' }, stripIcons(item.detail)) : null,
        ),
      );
      row.addEventListener('click', () => {
        shown.activePos = pos;
        if (shown.state.canPickMany) this.toggle(index);
        else this.accept();
      });
      return row;
    });
    this.list.replaceChildren(...rows);
    this.list.classList.toggle('hidden', rows.length === 0);
    this.list.querySelector('.quick-item.active')?.scrollIntoView({ block: 'nearest' });
  }

  private toggle(index: number): void {
    const shown = this.shown!;
    if (shown.selected.has(index)) shown.selected.delete(index);
    else shown.selected.add(index);
    shown.controller.selection?.([...shown.selected].sort((a, b) => a - b));
    this.renderList();
  }

  private reportActive(): void {
    const shown = this.shown!;
    const index = shown.visible[shown.activePos];
    shown.controller.active?.(index === undefined ? [] : [index]);
  }

  /** What the second box says, for a controller that asked for one. */
  private get typedSecond(): [string] | [] {
    return this.shown?.state.second ? [this.second.value] : [];
  }

  private onInput(): void {
    const shown = this.shown;
    if (!shown) return;
    shown.lastValue = this.input.value;
    shown.controller.value?.(this.input.value, ...this.typedSecond);
    if (shown.state.kind === 'pick') this.filter(false);
  }

  private move(step: number): void {
    const shown = this.shown!;
    const items = shown.state.items ?? [];
    const count = shown.visible.length;
    if (count === 0) return;
    let pos = shown.activePos;
    for (let tries = 0; tries < count; tries++) {
      pos = (pos + step + count) % count;
      if (!items[shown.visible[pos]!]?.separator) break;
    }
    shown.activePos = pos;
    this.renderList();
    this.reportActive();
  }

  private accept(): void {
    const shown = this.shown;
    if (!shown) return;
    if (shown.state.kind === 'input') {
      if (shown.state.validationMessage && (shown.state.validationSeverity ?? 'error') === 'error')
        return;
      shown.controller.accept(this.input.value, [], ...this.typedSecond);
      return;
    }
    const selected = shown.state.canPickMany
      ? [...shown.selected].sort((a, b) => a - b)
      : (() => {
          const index = shown.visible[shown.activePos];
          return index === undefined ? [] : [index];
        })();
    shown.controller.accept(this.input.value, selected);
  }

  private onKey(event: KeyboardEvent): void {
    if (!this.shown) return;
    switch (event.key) {
      case 'ArrowDown':
        this.move(1);
        break;
      case 'ArrowUp':
        this.move(-1);
        break;
      case 'PageDown':
        this.move(10);
        break;
      case 'PageUp':
        this.move(-10);
        break;
      case 'Enter':
        if (event.isComposing) return;
        this.accept();
        break;
      case 'Escape':
        this.dismiss();
        break;
      case ' ':
        if (!this.shown.state.canPickMany || !event.ctrlKey) return;
        {
          const index = this.shown.visible[this.shown.activePos];
          if (index !== undefined) this.toggle(index);
        }
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }
}

/** `$(icon)` names in labels; the workbench has no icon font. */
export function stripIcons(text: string): string {
  return text.replace(/\$\([a-z0-9-~]+\)\s*/gi, '').trim();
}
