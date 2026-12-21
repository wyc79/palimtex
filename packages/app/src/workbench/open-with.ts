/**
 * "Open in Typora": beside the name of a Markdown file shown in the middle, the app it was
 * opened in last (else the system's choice), and a menu: formatted or plain here (KF D75), and
 * the other apps (KF D61). What was typed
 * here is saved first; what the other app saves shows here by itself.
 */
import { OTHER_APP, type InstalledApp } from '../shared/open-with.js';
import type { MenuItemDto } from '../shared/protocol.js';
import { h, icon } from './dom.js';

/** Apps in the menu before Other…: the system lists every app that reads plain text. */
const APPS_LISTED = 8;

export function openLabel(apps: readonly InstalledApp[]): string {
  return apps[0] ? `Open in ${apps[0].name}` : 'Open in another app…';
}

/** How a note is shown here, in the same menu (KF D75). */
export const FORMATTED = 'show:formatted';
export const PLAIN = 'show:plain';

export function noteMenu(apps: readonly InstalledApp[], plain: boolean): MenuItemDto[] {
  return [
    { id: FORMATTED, label: 'Formatted', type: 'checkbox', checked: !plain },
    { id: PLAIN, label: 'Plain Markdown', type: 'checkbox', checked: plain },
    { type: 'separator' },
    ...appMenu(apps),
  ];
}

export function appMenu(apps: readonly InstalledApp[]): MenuItemDto[] {
  return [
    ...apps.slice(0, APPS_LISTED).map(({ id, name }) => ({ id, label: name })),
    { type: 'separator' },
    { id: OTHER_APP, label: 'Other…' },
  ];
}

export interface OpenWithDeps {
  appsFor(relPath: string): Promise<InstalledApp[]>;
  /** Why not, when it could not be opened. */
  openWith(relPath: string, app: string): Promise<string | undefined>;
  popupMenu(items: MenuItemDto[], x: number, y: number): Promise<string | undefined>;
  /** Whether notes are shown as plain text here, and changing it. */
  isPlain(): boolean;
  showPlain(plain: boolean): void;
  /** Save what was typed in the file shown; false when it could not be. */
  save(): Promise<boolean>;
  error(message: string): void;
}

export class OpenWithButton {
  readonly element: HTMLDivElement;
  private readonly open: HTMLButtonElement;
  private readonly others: HTMLButtonElement;
  private file: string | undefined;
  private apps: InstalledApp[] = [];

  constructor(private readonly deps: OpenWithDeps) {
    this.open = h('button', {
      class: 'button small',
      onclick: () => void this.openIn(this.apps[0]?.id ?? OTHER_APP),
    });
    this.others = h(
      'button',
      {
        class: 'button small',
        title: 'Plain Markdown, or another app',
        'aria-label': 'Plain Markdown, or another app',
        'aria-haspopup': 'menu',
        onclick: () => void this.choose(),
      },
      icon('chevronDown', 14),
    );
    this.element = h('div', { class: 'open-with hidden' }, this.open, this.others);
  }

  /** The Markdown file shown in the middle; undefined for anything else. */
  show(relPath: string | undefined): void {
    if (relPath === this.file) return;
    this.file = relPath;
    this.draw();
    if (relPath) void this.list(relPath);
  }

  private async list(relPath: string): Promise<void> {
    const apps = await this.deps.appsFor(relPath).catch(() => []);
    if (this.file !== relPath) return;
    this.apps = apps;
    this.draw();
  }

  private draw(): void {
    this.element.classList.toggle('hidden', !this.file);
    const label = openLabel(this.apps);
    this.open.textContent = label;
    this.open.title = label;
  }

  private async choose(): Promise<void> {
    const box = this.element.getBoundingClientRect();
    const { isPlain, showPlain, popupMenu } = this.deps;
    const chosen = await popupMenu(noteMenu(this.apps, isPlain()), box.left, box.bottom + 4);
    if (chosen === FORMATTED || chosen === PLAIN) showPlain(chosen === PLAIN);
    else if (chosen) await this.openIn(chosen);
  }

  private async openIn(app: string): Promise<void> {
    const { file } = this;
    if (!file || !(await this.deps.save())) return;
    const problem = await this.deps.openWith(file, app);
    if (problem) this.deps.error(problem);
    await this.list(file);
  }
}
