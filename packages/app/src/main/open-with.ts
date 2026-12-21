/**
 * Open a paper's Markdown file in another app (KF D61): the apps on this computer for it, the
 * one used last first, and opening it in one of them. The page names a file and an app it was
 * offered; anything else is refused.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PlatformServices } from '../platform/index.js';
import { OTHER_APP, isMarkdown, type InstalledApp } from '../shared/open-with.js';
import { isInsideRoot } from './protocols.js';

export interface OpenWithDeps {
  platform: Pick<PlatformServices, 'id' | 'appsFor' | 'openIn' | 'askWhichApp'>;
  /** The app the person opened a note in last. */
  store: { noteApp: string | undefined; setNoteApp(app: string): void };
  log(line: string): void;
}

export class OpenWith {
  constructor(private readonly deps: OpenWithDeps) {}

  async appsFor(folder: string | undefined, relPath: string): Promise<InstalledApp[]> {
    const file = this.note(folder, relPath);
    let apps: InstalledApp[] = [];
    try {
      apps = await this.deps.platform.appsFor(file);
    } catch (error) {
      this.deps.log(`apps for a note: ${String(error)}`);
    }
    const last = this.deps.store.noteApp;
    if (!last) return apps;
    const known = apps.find((app) => app.id === last);
    const first = known ?? { id: last, name: path.basename(last, path.extname(last)) };
    return [first, ...apps.filter((app) => app !== known)];
  }

  /** `ask` is the question for an app that is not listed; nothing is opened without an answer. */
  async open(
    folder: string | undefined,
    relPath: string,
    app: string,
    ask: () => Promise<string | undefined>,
  ): Promise<void> {
    const file = this.note(folder, relPath);
    const { platform, store } = this.deps;
    let chosen: string | undefined = app;
    if (app === OTHER_APP) {
      if (platform.askWhichApp) return platform.askWhichApp(file);
      chosen = await ask();
      if (!chosen) return;
    } else if (!(await this.appsFor(folder, relPath)).some((known) => known.id === app)) {
      throw new Error('That app is not on this computer any more.');
    }
    await platform.openIn(file, chosen);
    store.setNoteApp(chosen);
  }

  /** A Markdown file inside the window's folder. */
  private note(folder: string | undefined, relPath: string): string {
    const file = folder && path.resolve(folder, relPath);
    if (
      !file ||
      !isMarkdown(file) ||
      !isInsideRoot(folder, file, this.deps.platform.id) ||
      !fs.existsSync(file)
    )
      throw new Error(`There is no note ${relPath} in this paper.`);
    return file;
  }
}
