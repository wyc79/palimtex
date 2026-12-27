/**
 * Where reference managers keep their PDFs on this computer, to be offered as shared folders. Only
 * the folder's usual place is known here: a program's settings and database are never read, and a
 * person who keeps it elsewhere chooses it by hand.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isContained } from '../util/paths.js';
import { realFolder } from '../util/this-computer.js';
import { sharedReferenceFolders } from './kept.js';

export type ReferenceProgram = 'zotero' | 'mendeley';

export interface ProgramFolder {
  program: ReferenceProgram;
  folder: string;
}

interface Computer {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
}

const thisComputer = (): Computer => ({
  platform: process.platform,
  home: os.homedir(),
  env: process.env,
});

const pathsOf = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix);

/** Every PDF attached in Zotero, also of group libraries, each in a folder of its own. */
export function zoteroFolder({ platform, home } = thisComputer()): string {
  return pathsOf(platform).join(home, 'Zotero', 'storage');
}

/**
 * The PDFs Mendeley Reference Manager has downloaded, also from groups. Seen on macOS. On Windows
 * and Linux it is where a program made with Electron, as this one is, keeps its files: not checked.
 */
export function mendeleyFolder({ platform, home, env } = thisComputer()): string {
  const { join } = pathsOf(platform);
  const programs =
    platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : platform === 'win32'
        ? env.APPDATA?.trim() || join(home, 'AppData', 'Roaming')
        : env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  return join(programs, 'Mendeley Reference Manager', 'userfiles');
}

/** Those that are on this computer and that no shared folder is, or holds, yet. */
export function programFoldersToOffer(computer = thisComputer()): ProgramFolder[] {
  const shared = sharedReferenceFolders();
  const all: ProgramFolder[] = [
    { program: 'zotero', folder: zoteroFolder(computer) },
    { program: 'mendeley', folder: mendeleyFolder(computer) },
  ];
  return all.filter(
    ({ folder }) =>
      isFolder(folder) &&
      !shared.some((one) => isContained(one, folder)) &&
      // By another way to it. Asked last: a shared folder can be on a drive that is slow to answer.
      !shared.some((one) => isContained(realFolder(one), realFolder(folder))),
  );
}

function isFolder(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}
