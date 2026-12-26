/**
 * The right panel's Output tab: the extension's output channels (PalimTeX's log, shown by a
 * notice's Show Log), one at a time, wrapped to the tab's width.
 */
import { PageFind } from '../shared/find-in-page.js';
import { h } from './dom.js';
import type { SidePage, ToFind } from './side-panel.js';

const MAX_OUTPUT_CHARS = 2_000_000;

export class OutputView implements SidePage {
  readonly body: HTMLDivElement;
  private readonly channels = new Map<string, { pre: HTMLPreElement; text: string }>();
  private channel: string | undefined;
  private readonly select: HTMLSelectElement;
  /** A channel was added (the toolbar shows the picker only for two or more). */
  onChanged: (() => void) | undefined;

  constructor() {
    this.body = h('div', {
      class: 'side-body output',
      tabIndex: -1,
      dataset: { part: 'panel' },
    });
    this.select = h('select', { class: 'panel-select', title: 'Output channel' });
    this.select.addEventListener('change', () => this.showChannel(this.select.value));
  }

  /** The tab's buttons: which channel, and clearing it. */
  toolbar(): HTMLElement[] {
    return [
      ...(this.channels.size > 1 ? [this.select] : []),
      h(
        'button',
        { class: 'button quiet small', title: 'Clear the output', onclick: () => this.clear() },
        'Clear',
      ),
    ];
  }

  private ensureChannel(name: string): { pre: HTMLPreElement; text: string } {
    let channel = this.channels.get(name);
    if (!channel) {
      channel = { pre: h('pre', { class: 'output-text hidden' }), text: '' };
      this.channels.set(name, channel);
      this.body.append(channel.pre);
      this.select.append(h('option', { value: name }, name));
      if (!this.channel) this.showChannel(name);
      this.onChanged?.();
    }
    return channel;
  }

  append(name: string, text: string): void {
    const channel = this.ensureChannel(name);
    channel.text += text;
    if (channel.text.length > MAX_OUTPUT_CHARS)
      channel.text = channel.text.slice(-MAX_OUTPUT_CHARS / 2);
    const atBottom = this.isAtBottom();
    channel.pre.textContent = channel.text;
    if (atBottom) this.body.scrollTop = this.body.scrollHeight;
  }

  replace(name: string, text: string): void {
    const channel = this.ensureChannel(name);
    channel.text = text;
    channel.pre.textContent = text;
  }

  find(): ToFind {
    return { key: 'output', findIn: (tell) => new PageFind(window, { page: this.body }, tell) };
  }

  setShown(shown: boolean): void {
    if (shown) this.body.scrollTop = this.body.scrollHeight;
  }

  /** Show a channel in the tab (the tab itself is shown by the right panel). */
  show(name: string): void {
    this.ensureChannel(name);
    this.showChannel(name);
  }

  private showChannel(name: string): void {
    this.channel = name;
    this.select.value = name;
    for (const [key, channel] of this.channels)
      channel.pre.classList.toggle('hidden', key !== name);
    this.body.scrollTop = this.body.scrollHeight;
  }

  private clear(): void {
    if (this.channel) this.replace(this.channel, '');
  }

  private isAtBottom(): boolean {
    return this.body.scrollHeight - this.body.scrollTop - this.body.clientHeight < 24;
  }
}
