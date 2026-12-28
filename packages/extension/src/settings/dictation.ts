/**
 * The Settings page's Dictation section, host side: only the desktop app has it, and its own
 * commands do all of it (packages/app/src/host/dictation.ts). VS Code's page never shows it.
 */
import type * as vscode from 'vscode';
import { askApp } from '../review-prompts.js';
import type { SettingsDictation, SettingsDictationMessage } from './protocol.js';
import { SHOW_IN_OS } from './tidied-page.js';

const MESSAGES: ReadonlySet<string> = new Set<SettingsDictationMessage['type']>([
  'settings.dictation',
  'settings.speechModel',
  'settings.speechFolder',
]);

export const isDictationMessage = (msg: { type: string }): msg is SettingsDictationMessage =>
  MESSAGES.has(msg.type);

export class DictationSection {
  private now: SettingsDictation | undefined;
  private watching: vscode.Disposable | undefined;
  private closed = false;
  private reading: Promise<void> | undefined;
  private readAgain = false;

  /** `changed`: the page has to show the section again. */
  constructor(private readonly changed: () => void) {}

  /** What the section shows; nothing while it is not known, or outside the app. */
  state(): SettingsDictation | undefined {
    return this.now;
  }

  /** From the page's first look on; it hears of every change until it is closed. */
  async start(): Promise<void> {
    await this.read();
    if (!this.now || this.watching) return;
    const watching = await askApp<vscode.Disposable>(
      'palimtex.app.watchDictation',
      () => void this.read(),
    );
    if (this.closed) watching?.dispose();
    else this.watching = watching;
  }

  close(): void {
    this.closed = true;
    this.watching?.dispose();
  }

  /** Read once more after a change that comes meanwhile. */
  private read(): Promise<void> {
    if (this.reading) {
      this.readAgain = true;
      return this.reading;
    }
    this.reading = (async () => {
      do {
        this.readAgain = false;
        const now = await askApp<SettingsDictation>('palimtex.app.dictation');
        this.now = Array.isArray(now?.models) ? { ...now!, showLabel: SHOW_IN_OS } : undefined;
      } while (this.readAgain);
    })().finally(() => {
      this.reading = undefined;
    });
    return this.reading.then(() => {
      if (this.now && !this.closed) this.changed();
    });
  }

  async handle(msg: SettingsDictationMessage): Promise<void> {
    if (msg.type === 'settings.dictation') await askApp('palimtex.app.setDictation', msg.change);
    else if (msg.type === 'settings.speechModel')
      await askApp('palimtex.app.speechModel', msg.do, msg.id);
    else await askApp('palimtex.app.speechFolder');
    await this.read();
  }
}
