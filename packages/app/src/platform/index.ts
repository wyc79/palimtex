/**
 * Everything that differs between operating systems, behind one interface (desktop app plan,
 * rule 1). Shared code asks `currentPlatform()` and never tests `process.platform` itself for
 * these jobs.
 */
import * as path from 'node:path';
import type { InstalledApp } from '../shared/open-with.js';
import { posixPlatform } from './posix.js';
import { win32Platform } from './win32.js';

export interface PlatformServices {
  readonly id: NodeJS.Platform;
  /**
   * The environment a terminal would have. Apps opened from the Finder or Dock get a minimal
   * PATH on macOS, so `latexmk`, `git` and the agent command would not be found otherwise.
   */
  resolveShellEnv(base: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv>;
  /** The shell the integrated terminal starts, with its arguments. */
  defaultShell(env: NodeJS.ProcessEnv): { file: string; args: string[] };
  /**
   * Folders added to PATH when missing: where TeX distributions put their programs and where
   * command-line agents usually install (`claude`, `codex`).
   */
  extraPathEntries(env: NodeJS.ProcessEnv): string[];
  /** BrowserWindow options for the title bar (Mac traffic lights inset, Windows overlay). */
  titleBarOptions(): {
    titleBarStyle: 'hiddenInset' | 'hidden' | 'default';
    titleBarOverlay?: { color: string; symbolColor: string; height: number };
    trafficLightPosition?: { x: number; y: number };
  };
  /** The apps here that open a file, the system's own choice first; none where it cannot say. */
  appsFor(file: string): Promise<InstalledApp[]>;
  openIn(file: string, app: string): Promise<void>;
  /** The system's own "Open with" question, where it has one. */
  askWhichApp?(file: string): Promise<void>;
}

export function platformFor(id: NodeJS.Platform): PlatformServices {
  return id === 'win32' ? win32Platform : posixPlatform(id);
}

export function currentPlatform(): PlatformServices {
  return platformFor(process.platform);
}

/** The app's own data folder, apart from core's records in `<appData>/PalimTeX` (rule 6). */
export function appDataFolder(electronAppData: string): string {
  return path.join(electronAppData, 'PalimTeX', 'desktop');
}

/**
 * Add folders to the end of a PATH value, skipping ones already there; `first` folders go
 * before everything (the packaged app's own `palimtex`, so its agents use the app's CLI).
 */
export function withPathEntries(
  env: NodeJS.ProcessEnv,
  entries: string[],
  delimiter: string,
  first: string[] = [],
): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  const parts = (env[key] ?? '').split(delimiter).filter((part) => part && !first.includes(part));
  const missing = entries.filter((entry) => !parts.includes(entry) && !first.includes(entry));
  return { ...env, [key]: [...first, ...parts, ...missing].join(delimiter) };
}
