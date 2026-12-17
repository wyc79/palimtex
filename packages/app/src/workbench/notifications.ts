/**
 * Notifications in the bottom-right corner: `showInformationMessage` and its kin (with their
 * buttons), and `withProgress` (a bar, its message, Cancel when the task allows it). Modal
 * messages are native dialogs from the main process, not these.
 */
import type {
  MessageParams,
  ProgressReportParams,
  ProgressStartParams,
  Severity,
} from '../shared/protocol.js';
import { glyph, h } from './dom.js';

const AUTO_HIDE_MS = 10_000;
const SEVERITY_GLYPH: Record<Severity, string> = { info: 'ⓘ', warning: '⚠', error: '⊗' };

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
  private readonly statusItem: HTMLDivElement;

  constructor(parent: HTMLElement, status: HTMLElement) {
    this.container = h('div', { class: 'notifications', role: 'log', 'aria-live': 'polite' });
    parent.append(this.container);
    this.statusItem = h('div', { class: 'status-item status-progress hidden' });
    status.append(this.statusItem);
  }

  /** A message; resolves with the index of the button pressed, or undefined when closed. */
  show(params: MessageParams): Promise<number | undefined> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: number | undefined) => {
        if (settled) return;
        settled = true;
        toast.classList.add('leaving');
        setTimeout(() => toast.remove(), 150);
        resolve(value);
      };
      const buttons = params.items.map((item, index) =>
        h(
          'button',
          { class: index === 0 ? 'button primary' : 'button', onclick: () => finish(index) },
          item,
        ),
      );
      const toast = h(
        'div',
        { class: `toast ${params.severity}` },
        h(
          'div',
          { class: 'toast-main' },
          h('span', { class: `toast-icon ${params.severity}` }, SEVERITY_GLYPH[params.severity]),
          h(
            'div',
            { class: 'toast-text' },
            h('div', { class: 'toast-message' }, params.message),
            params.detail ? h('div', { class: 'toast-detail' }, params.detail) : null,
          ),
          h(
            'button',
            { class: 'toast-close', title: 'Close', onclick: () => finish(undefined) },
            glyph.close,
          ),
        ),
        buttons.length > 0 ? h('div', { class: 'toast-buttons' }, buttons) : null,
      );
      this.container.append(toast);
      if (params.items.length === 0 && params.severity === 'info') {
        setTimeout(() => finish(undefined), AUTO_HIDE_MS);
      }
    });
  }

  info(message: string): void {
    void this.show({ severity: 'info', message, items: [], modal: false });
  }

  error(message: string): void {
    void this.show({ severity: 'error', message, items: [], modal: false });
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
    this.updateStatus();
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
      (progress.bar.firstElementChild as HTMLElement).style.width = `${progress.done}%`;
    }
    this.updateStatus();
  }

  progressEnd(id: string): void {
    const progress = this.progresses.get(id);
    if (!progress) return;
    this.progresses.delete(id);
    progress.toast.remove();
    this.updateStatus();
  }

  private updateStatus(): void {
    const latest = [...this.progresses.values()].pop();
    this.statusItem.classList.toggle('hidden', !latest);
    this.statusItem.textContent = latest ? `⟳ ${latest.message.textContent ?? ''}` : '';
  }
}
