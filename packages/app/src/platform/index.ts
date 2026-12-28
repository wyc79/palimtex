/**
 * Everything that differs between operating systems, behind one interface (desktop app plan,
 * rule 1). Shared code asks `currentPlatform()` and never tests `process.platform` itself for
 * these jobs.
 */
import type { ChildProcessByStdio } from 'node:child_process';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import * as fs from 'node:fs';
import type { InstalledApp } from '../shared/open-with.js';
import type { TexDownload } from '../shared/protocol.js';
import { posixPlatform } from './posix.js';
import { win32Platform } from './win32.js';

export type RunningCommand = ChildProcessByStdio<null, Readable, Readable>;

/** The system's word on the microphone (Electron's `systemPreferences`). */
export interface MicrophoneQuestion {
  getMediaAccessStatus(what: 'microphone'): string;
  /** Asks the person, once; later it answers what they said. */
  askForMediaAccess(what: 'microphone'): Promise<boolean>;
}

export interface PlatformServices {
  readonly id: NodeJS.Platform;
  readonly microphone: {
    /** Whether the app may use it; the first time, the system may ask the person. */
    mayUse(system: MicrophoneQuestion): Promise<boolean>;
    /** Where the person allows it, in words, and the page of the system's settings if it has one. */
    readonly allowIn: string;
    readonly settingsUrl?: string;
  };
  /** An English word list the system comes with, one word a line. */
  readonly wordList?: string;
  /**
   * The environment a terminal would have. Apps opened from the Finder or Dock get a minimal
   * PATH on macOS, so `latexmk`, `git` and the agent command would not be found otherwise.
   */
  resolveShellEnv(base: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv>;
  /** The shell the integrated terminal starts, with its arguments. */
  defaultShell(env: NodeJS.ProcessEnv): { file: string; args: string[] };
  /** Run one command line as the person's terminal would; nothing can be typed into it. */
  startCommand(command: string, where: { cwd: string; env: NodeJS.ProcessEnv }): RunningCommand;
  /** End such a command and everything it started; `atOnce` without letting it tidy up. */
  endCommand(command: RunningCommand, atOnce?: boolean): void;
  /**
   * Folders added to PATH when missing: where TeX distributions put their programs and where
   * command-line agents usually install (`claude`, `codex`).
   */
  extraPathEntries(env: NodeJS.ProcessEnv): string[];
  /**
   * Copy a file over another with what the system keeps beside its content: permissions, on a Mac
   * also Finder tags, access lists and the day it was made. What a save writes to takes the file's
   * place.
   */
  copyWhole(from: string, to: string): Promise<void>;
  /** A file somebody has open can be replaced, and is still read by them. */
  readonly replacesOpenFiles: boolean;
  /** The TeX distribution to install here when `latexmk` is missing (KF D119). */
  readonly texDownload: TexDownload;
  /** BrowserWindow options for the title bar (Mac traffic lights inset, Windows overlay). */
  titleBarOptions(): {
    titleBarStyle: 'hiddenInset' | 'hidden' | 'default';
    titleBarOverlay?: { color: string; symbolColor: string; height: number };
    trafficLightPosition?: { x: number; y: number };
  };
  /** The apps here that open a file, the system's own choice first; none where it cannot say. */
  appsFor(file: string): Promise<InstalledApp[]>;
  openIn(file: string, app: string): Promise<void>;
  /** The pages of the system's own settings that PalimTeX sends a person to, by address. */
  readonly settingsPages: readonly string[];
  /** What to do when the system asks about the sign-ins it keeps for the app, where it asks. */
  readonly signInStoreHint?: string;
  /** The system's own "Open with" question, where it has one. */
  askWhichApp?(file: string): Promise<void>;
}

export function platformFor(id: NodeJS.Platform): PlatformServices {
  return id === 'win32' ? win32Platform : posixPlatform(id);
}

export function currentPlatform(): PlatformServices {
  return platformFor(process.platform);
}

/**
 * Whether an address a view asks to open is handed to the system: the web, mail, and the pages of
 * its settings PalimTeX knows. Any other could start any program.
 */
export function isForSystem(url: string, { settingsPages }: PlatformServices): boolean {
  return /^(https?|mailto):/i.test(url) || settingsPages.includes(url);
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

/**
 * The file a command name runs, looked up on PATH as a shell would: an executable file on
 * macOS and Linux, a file with one of PATHEXT's endings on Windows; none when it is not there.
 */
export function findProgram(
  name: string,
  env: NodeJS.ProcessEnv,
  id: NodeJS.Platform = process.platform,
): string | undefined {
  const key = Object.keys(env).find((each) => each.toUpperCase() === 'PATH') ?? 'PATH';
  const endings =
    id === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const dir of (env[key] ?? '').split(id === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    for (const ending of endings) {
      const file = path.join(dir, name + ending);
      try {
        if (!fs.statSync(file).isFile()) continue;
        if (id !== 'win32') fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/** Where to get TeX when PATH has no `latexmk`, which renders PDFs (KF D119); else none. */
export function texMissing(
  env: NodeJS.ProcessEnv,
  platform: PlatformServices,
): TexDownload | undefined {
  return findProgram('latexmk', env, platform.id) ? undefined : platform.texDownload;
}
