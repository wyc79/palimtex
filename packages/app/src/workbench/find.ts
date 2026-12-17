/**
 * Find in a webview (Document View, PDF View, the Review Threads page): a small bar at the top
 * right of the editor area, searching that one page (VS Code's webview find widget). Source
 * editors use CodeMirror's own search panel instead.
 */
import { glyph, h } from './dom.js';

export interface FindTarget {
  find(text: string, backwards: boolean): Promise<boolean>;
  stop(): void;
  focus(): void;
}

export class FindBar {
  private readonly element: HTMLDivElement;
  private readonly input: HTMLInputElement;
  private readonly status: HTMLSpanElement;
  private target: FindTarget | undefined;

  constructor(parent: HTMLElement) {
    this.input = h('input', {
      class: 'find-input',
      type: 'text',
      placeholder: 'Find',
      spellcheck: false,
    });
    this.status = h('span', { class: 'find-status' });
    this.element = h(
      'div',
      { class: 'find-bar hidden', role: 'search' },
      this.input,
      this.status,
      h(
        'button',
        {
          class: 'action-button icon',
          title: 'Previous Match (⇧Enter)',
          onclick: () => void this.next(true),
        },
        '↑',
      ),
      h(
        'button',
        {
          class: 'action-button icon',
          title: 'Next Match (Enter)',
          onclick: () => void this.next(false),
        },
        '↓',
      ),
      h(
        'button',
        { class: 'action-button icon', title: 'Close (Escape)', onclick: () => this.close() },
        glyph.close,
      ),
    );
    parent.append(this.element);
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') void this.next(event.shiftKey);
      else if (event.key === 'Escape') this.close();
      else return;
      event.preventDefault();
    });
    this.input.addEventListener('input', () => {
      this.status.textContent = '';
    });
  }

  get isOpen(): boolean {
    return !this.element.classList.contains('hidden');
  }

  open(target: FindTarget): void {
    if (this.target && this.target !== target) this.target.stop();
    this.target = target;
    this.element.classList.remove('hidden');
    this.input.focus();
    this.input.select();
  }

  private async next(backwards: boolean): Promise<void> {
    const text = this.input.value;
    if (!this.target || !text) return;
    const found = await this.target.find(text, backwards);
    this.status.textContent = found ? '' : 'No results';
    // `window.find` moves focus into the page; keep typing here.
    this.input.focus();
  }

  close(): void {
    if (!this.isOpen) return;
    this.element.classList.add('hidden');
    this.status.textContent = '';
    const target = this.target;
    this.target = undefined;
    target?.stop();
    target?.focus();
  }
}
