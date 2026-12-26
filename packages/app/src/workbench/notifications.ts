/**
 * Notifications at the bottom of the middle: `showInformationMessage` and its kin (with their
 * buttons), and `withProgress` (a bar, its message, Cancel when the task allows it). Modal
 * messages are native dialogs from the main process, not these.
 */
import type {
  MessageParams,
  ProgressReportParams,
  ProgressStartParams,
} from '../shared/protocol.js';
import { h, icon, iconButton } from './dom.js';

const AUTO_HIDE_MS = 10_000;

interface Progress {
  toast: HTMLDivElement;
  message: HTMLDivElement;
  bar: HTMLDivElement;
  done: number;
  title?: string;
}

export class Notifications {
  private readonly container: HTMLDivElement;
  private readonly progresses = new Map<string, Progress>();
  /** How to take away what is said of a file's unsaved text, by its path. */
  private readonly unsaved = new Map<string, Set<() => void>>();

  constructor(parent: HTMLElement) {
    this.container = h('div', { class: 'notifications', role: 'log', 'aria-live': 'polite' });
    parent.append(this.container);
  }

  /**
   * A message; resolves with the index of the button pressed, or undefined when closed. `brief`:
   * it goes by itself, though it has buttons.
   */
  show(params: MessageParams, brief = params.items.length === 0): Promise<number | undefined> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: number | undefined) => {
        if (settled) return;
        settled = true;
        toast.classList.add('leaving');
        setTimeout(() => toast.remove(), 150);
        about?.delete(close);
        resolve(value);
      };
      const close = () => finish(undefined);
      const about = params.unsaved && this.about(params.unsaved.path);
      about?.add(close);
      const buttons = params.items.map((item, index) =>
        h(
          'button',
          { class: index === 0 ? 'button' : 'button quiet', onclick: () => finish(index) },
          item,
        ),
      );
      const toast = h(
        'div',
        { class: `toast ${params.severity}` },
        h(
          'div',
          { class: 'toast-main' },
          h('span', { class: `toast-icon ${params.severity}` }, icon(params.severity)),
          h(
            'div',
            { class: 'toast-text' },
            h('div', { class: 'toast-message' }, params.message),
            params.detail ? h('div', { class: 'toast-detail' }, params.detail) : null,
          ),
          iconButton('close', 'Close', () => finish(undefined), 'small'),
        ),
        buttons.length > 0 ? h('div', { class: 'toast-buttons' }, buttons) : null,
      );
      this.container.append(toast);
      if (brief && params.severity === 'info') {
        setTimeout(() => finish(undefined), AUTO_HIDE_MS);
      }
    });
  }

  /** Nothing in this file is unsaved any more. */
  saved(path: string): void {
    for (const close of [...(this.unsaved.get(path) ?? [])]) close();
  }

  private about(path: string): Set<() => void> {
    const closes = this.unsaved.get(path) ?? new Set();
    this.unsaved.set(path, closes);
    return closes;
  }

  info(message: string): void {
    void this.show({ severity: 'info', message, items: [], modal: false });
  }

  error(message: string): void {
    void this.show({ severity: 'error', message, items: [], modal: false });
  }

  /** Something goes on; answers how to take the notice away. */
  busy(title: string): () => void {
    const id = `page:${title}`;
    this.progressStart({ id, title, cancellable: false }, () => undefined);
    return () => this.progressEnd(id);
  }

  progressStart(params: ProgressStartParams, cancel: () => void): void {
    const message = h('div', { class: 'toast-message' }, params.title ?? 'Working…');
    const bar = h(
      'div',
      { class: 'progress-bar indeterminate' },
      h('div', { class: 'progress-fill' }),
    );
    const toast = h(
      'div',
      { class: 'toast progress' },
      h('div', { class: 'toast-main' }, h('div', { class: 'toast-text' }, message)),
      bar,
      params.cancellable
        ? h(
            'div',
            { class: 'toast-buttons' },
            h('button', { class: 'button', onclick: cancel }, 'Cancel'),
          )
        : null,
    );
    this.container.append(toast);
    this.progresses.set(params.id, { toast, message, bar, done: 0, title: params.title });
  }

  progressReport(params: ProgressReportParams): void {
    const progress = this.progresses.get(params.id);
    if (!progress) return;
    if (params.message !== undefined) {
      progress.message.textContent = progress.title
        ? `${progress.title}: ${params.message}`
        : params.message;
    }
    if (params.increment !== undefined) {
      progress.done = Math.min(100, progress.done + params.increment);
      progress.bar.classList.remove('indeterminate');
      (progress.bar.firstElementChild as HTMLElement).style.transform =
        `scaleX(${progress.done / 100})`;
    }
  }

  progressEnd(id: string): void {
    const progress = this.progresses.get(id);
    if (!progress) return;
    this.progresses.delete(id);
    progress.toast.remove();
  }
}
