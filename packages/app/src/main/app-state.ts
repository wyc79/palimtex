/** What the app remembers between runs: recent folders and the last window size. */
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface AppState {
  recent: string[];
  bounds?: { x?: number; y?: number; width: number; height: number };
  /** Folders open when the app last quit, reopened at the next start. */
  openFolders: string[];
}

const MAX_RECENT = 12;

export class AppStateStore {
  private state: AppState;

  constructor(private readonly file: string) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<AppState>;
      this.state = {
        recent: Array.isArray(parsed.recent)
          ? parsed.recent.filter((p) => typeof p === 'string')
          : [],
        bounds: parsed.bounds,
        openFolders: Array.isArray(parsed.openFolders) ? parsed.openFolders : [],
      };
    } catch {
      this.state = { recent: [], openFolders: [] };
    }
  }

  get recent(): string[] {
    return this.state.recent.filter((folder) => fs.existsSync(folder));
  }

  get bounds(): AppState['bounds'] {
    return this.state.bounds;
  }

  get openFolders(): string[] {
    return this.state.openFolders.filter((folder) => fs.existsSync(folder));
  }

  addRecent(folder: string): void {
    this.state.recent = [folder, ...this.state.recent.filter((f) => f !== folder)].slice(
      0,
      MAX_RECENT,
    );
    this.save();
  }

  setBounds(bounds: AppState['bounds']): void {
    this.state.bounds = bounds;
    this.save();
  }

  setOpenFolders(folders: string[]): void {
    this.state.openFolders = folders;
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
