/**
 * Windows: apps get the user's full PATH from the registry, so the environment is used as is;
 * MiKTeX and TeX Live folders are added when PATH lacks them. Not shipped yet (phase C), but
 * kept compiling and unit-tested so the Mac work stays Windows-ready.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { askWindowsWhichApp, startWith } from './apps.js';
import type { PlatformServices } from './index.js';

/** TeX Live installs into `C:\texlive\<year>\bin\windows` (older: `win32`); newest year first. */
function texLiveBins(root: string): string[] {
  let years: string[];
  try {
    years = fs.readdirSync(root).filter((name) => /^\d{4}$/.test(name));
  } catch {
    return [];
  }
  return years
    .sort((a, b) => Number(b) - Number(a))
    .flatMap((year) => [
      path.win32.join(root, year, 'bin', 'windows'),
      path.win32.join(root, year, 'bin', 'win32'),
    ]);
}

export const win32Platform: PlatformServices = {
  id: 'win32',
  async resolveShellEnv(base) {
    return base;
  },
  defaultShell(env) {
    const systemRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    return {
      file: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoLogo'],
    };
  },
  extraPathEntries(env) {
    const local = env.LOCALAPPDATA ?? '';
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const candidates = [
      local && path.win32.join(local, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64'),
      path.win32.join(programFiles, 'MiKTeX', 'miktex', 'bin', 'x64'),
      ...texLiveBins('C:\\texlive'),
    ].filter(Boolean);
    return candidates.filter((dir) => {
      try {
        return fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
  },
  titleBarOptions() {
    return {
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000', symbolColor: '#888888', height: 52 },
    };
  },
  appsFor: () => Promise.resolve([]),
  openIn: startWith,
  askWhichApp: askWindowsWhichApp,
};
