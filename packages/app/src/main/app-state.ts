/** What the app remembers between runs: the papers opened before and the last window size. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RecentPaper } from '../shared/protocol.js';

export interface AppState {
  recent: RecentPaper[];
  bounds?: { x?: number; y?: number; width: number; height: number };
  /** Folders open when the app last quit, reopened at the next start. */
  openFolders: string[];
  /** Where the last new paper was put. */
  newPapersIn?: string;
  /** The app a Markdown file was opened in last. */
  noteApp?: string;
}

const MAX_RECENT = 12;

/** A saved recent paper; an earlier version saved only its folder. */
function recentPaper(saved: unknown): RecentPaper[] {
  if (typeof saved === 'string') return [{ folder: saved }];
  const { folder, title, openedAt } = (saved ?? {}) as Partial<RecentPaper>;
  if (typeof folder !== 'string') return [];
  return [
    {
      folder,
      ...(typeof title === 'string' ? { title } : {}),
      ...(typeof openedAt === 'string' ? { openedAt } : {}),
    },
  ];
}

export class AppStateStore {
  private state: AppState;

  constructor(private readonly file: string) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<AppState>;
      this.state = {
        recent: Array.isArray(parsed.recent) ? parsed.recent.flatMap(recentPaper) : [],
        bounds: parsed.bounds,
        openFolders: Array.isArray(parsed.openFolders) ? parsed.openFolders : [],
        ...(typeof parsed.newPapersIn === 'string' ? { newPapersIn: parsed.newPapersIn } : {}),
        ...(typeof parsed.noteApp === 'string' ? { noteApp: parsed.noteApp } : {}),
      };
    } catch {
      this.state = { recent: [], openFolders: [] };
    }
  }

  /** Newest first, without those whose folder is gone. */
  get recent(): RecentPaper[] {
    return this.state.recent.filter((paper) => fs.existsSync(paper.folder));
  }

  get bounds(): AppState['bounds'] {
    return this.state.bounds;
  }

  get openFolders(): string[] {
    return this.state.openFolders.filter((folder) => fs.existsSync(folder));
  }

  addRecent(folder: string, openedAt = new Date()): void {
    const known = this.state.recent.find((paper) => paper.folder === folder);
    this.state.recent = [
      { ...known, folder, openedAt: openedAt.toISOString() },
      ...this.state.recent.filter((paper) => paper !== known),
    ].slice(0, MAX_RECENT);
    this.save();
  }

  /** The paper's title, once its window has read it; false when it was known already. */
  setTitle(folder: string, title: string): boolean {
    const paper = this.state.recent.find((candidate) => candidate.folder === folder);
    if (!paper || paper.title === title) return false;
    paper.title = title;
    this.save();
    return true;
  }

  setBounds(bounds: AppState['bounds']): void {
    this.state.bounds = bounds;
    this.save();
  }

  setOpenFolders(folders: string[]): void {
    this.state.openFolders = folders;
    this.save();
  }

  /** The folder new papers were last put in, while it is there. */
  get newPapersIn(): string | undefined {
    const folder = this.state.newPapersIn;
    return folder && fs.existsSync(folder) ? folder : undefined;
  }

  setNewPapersIn(folder: string): void {
    this.state.newPapersIn = folder;
    this.save();
  }

  /** The app a Markdown file was opened in last, while it is there. */
  get noteApp(): string | undefined {
    const app = this.state.noteApp;
    return app && fs.existsSync(app) ? app : undefined;
  }

  setNoteApp(app: string): void {
    this.state.noteApp = app;
    this.save();
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2), 'utf8');
    } catch {
      // Remembering is a convenience; never fail the app over it.
    }
  }
}
